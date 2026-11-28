// 播放引擎 — 从 store/player.js 重构
// 管理单一 Audio.Sound 实例、播放队列、播放模式、漫游模式、切歌流程
// 通过 event-bus emit 状态变化，接收 media-session 控制事件
import { Audio } from 'expo-av';
import * as FileSystem from 'expo-file-system/legacy';
import { NativeModules, AppState } from 'react-native';
import logger from './logger';
import { EVENTS, emit, on } from './event-bus';
import { normalizeTrack, isSameTrack } from './models/track';
import { createAudioSound, isMedia3Supported, setMedia3MixWithOthers } from './audio/media3-sound';
import {
  detectPlatform,
  musicSongUrl,
  resolvePlayableUrlCascade,
  neteaseSongUrl,
  neteaseShuffleSongs,
  neteaseLyrics,
  neteaseSongPic,
  fetchOnlineSongPic,
} from './source-manager';
import { extractLocalCover } from '../utils/id3-cover';
import {
  getCachedUrl,
  setCachedUrl,
  loadVolume,
  saveVolume,
  loadSettings,
  saveSettings,
  isFavorited,
} from './storage';
import {
  generateRoamBatch,
  recordRoamHistory,
  recordRoamCompleteOrLongListen,
  recordRoamFavoriteBoost,
  recordRoamSkipPenalty,
  resetAllRoamPrefs,
} from './roam-engine';
import {
  getCachedFile,
  deleteCachedFile,
  downloadAndCache,
  enforceCacheLimit,
} from './cache-manager';
import { fetchLyrics, updateHighlight, resetLyrics } from './lyrics-engine';

// =====================================================================
// 内部状态
// =====================================================================

let soundObject = null;
let suppressAudioError = false;

// 播放队列
let playlist = [];
let currentIndex = -1;
let queueSource = null;
// "下一首播放"优先队列（顶部插入的待播曲目，按顶部顺序优先播放）
let nextUpQueue = [];

// 播放模式
let playMode = 'sequence'; // sequence | shuffle | repeat-one

// 漫游模式
let roamPlaylist = [];
let roamIndex = -1;
let isRoaming = false;
let isLoadingMoreRoam = false;
let roamTrackStartTime = 0;
let roamLongListenRecorded = false;
let roamCurrentTrack = null;

// 播放状态
let isPlaying = false;
let position = 0;
let duration = 0;
let isBuffering = false;
let isSeeking = false;
let currentPlaySessionId = 0;
let isInitialPlaybackStarted = false;
let isCurrentFileCached = false; // 当前音轨是否来自本地文件或完整缓存
let volume = 0.8;
let isMuted = false;
let userPaused = false; // true when user explicitly paused (not interrupted by other apps)
let lastNativeIsPlaying = false; // 底层原生 ExoPlayer 报告的真实播放状态
let bufferingStartTime = 0;      // 缓冲开始时间戳，用于防抖与看门狗超时监控
let isRecoveringStalledStream = false; // 是否正在进行流停滞自动恢复

// 当前在线歌曲信息
let currentOnlineSong = null;

// 收藏列表与自建歌单引用（由外部通过 setFavorites / setCustomPlaylists 设置）
let favorites = [];
let customPlaylists = [];

// 当前音源（由外部通过 setCurrentSource 设置）
let currentSource = 'netease';

// Toast 回调（由外部设置）
let toastCallback = null;

// =====================================================================
// 音频模式配置
// =====================================================================

let allowMixWithOthers = false;

export function setAllowMixWithOthers(value) {
  allowMixWithOthers = value;
  setMedia3MixWithOthers(value);
  setupAudio();
  // Notify native layer to skip audio focus acquisition
  try {
    NativeModules.MediaModule?.setSkipAudioFocus(value);
  } catch (e) {
    console.warn('[PlayerEngine] setSkipAudioFocus native call failed:', e);
  }
}

async function setupAudio() {
  try {
    await Audio.setAudioModeAsync({
      allowsRecordingIOS: false,
      staysActiveInBackground: true,
      playsInSilentModeIOS: true,
      shouldDuckAndroid: !allowMixWithOthers,
      playThroughEarpieceAndroid: false,
      // Android: when true, don't acquire audio focus → other apps keep playing
      // interruptionModeAndroid: 1=DO_NOT_MIX, 2=DUCK_OTHERS
      // When allowMixWithOthers, use DUCK_OTHERS (less aggressive)
      interruptionModeAndroid: allowMixWithOthers ? 2 : 1,
    });
  } catch (e) {
    console.error('[PlayerEngine] Audio mode setup error:', e);
  }
}

// =====================================================================
// 内部辅助函数
// =====================================================================

async function unloadSound() {
  cancelPreloadNextTrack();
  if (soundObject) {
    const oldSound = soundObject;
    soundObject = null;
    try {
      oldSound.setOnPlaybackStatusUpdate(null);
      try {
        await oldSound.pauseAsync();
      } catch {}
      await oldSound.unloadAsync();
    } catch {}
  }
}

function isRecentlyNoisy() {
  try {
    return !!NativeModules.MediaModule?.isRecentlyNoisy?.();
  } catch {
    return false;
  }
}

async function recoverStalledPlayback() {
  if (isRecoveringStalledStream || userPaused || !currentOnlineSong) return;
  isRecoveringStalledStream = true;
  const songId = currentOnlineSong.id || currentOnlineSong.songId;
  logger.warn('PlayerEngine', 'Stream stalled for >8s, attempting silent re-resolve & resume', {
    songId,
    position,
  });

  const savedPos = position;
  const song = currentOnlineSong;
  try {
    const settings = await loadSettings();
    const playSource = settings.playSource || 'official';
    const resolved = await resolvePlayableUrlCascade(song, playSource);
    if (resolved && resolved.url && soundObject) {
      logger.info('PlayerEngine', 'Stream recovered with new URL, resuming playback', {
        url: resolved.url.substring(0, 60),
      });
      const oldSound = soundObject;
      const { sound: newSound } = await Audio.Sound.createAsync(
        { uri: normalizeAudioUri(resolved.url) },
        {
          shouldPlay: true,
          positionMillis: savedPos > 0 ? savedPos : 0,
          progressUpdateIntervalMillis: 100,
          volume,
          isMuted,
          isLooping: playMode === 'repeat-one',
        },
        null,
        false
      );
      soundObject = newSound;
      setupPlaybackStatusUpdate();
      try {
        oldSound.setOnPlaybackStatusUpdate(null);
        await oldSound.unloadAsync();
      } catch {}
      isPlaying = true;
      lastNativeIsPlaying = true;
      bufferingStartTime = 0;
      emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: true, position: savedPos, duration });
      return;
    }
  } catch (e) {
    logger.error('PlayerEngine', 'Stream recovery failed', e);
  } finally {
    isRecoveringStalledStream = false;
  }
}

function setupPlaybackStatusUpdate() {
  if (!soundObject) return;
  soundObject.setOnPlaybackStatusUpdate((status) => {
    try {
      if (status.isLoaded) {
        lastNativeIsPlaying = !!status.isPlaying;

        // 用户跳转拖动时，阻止底层滞后的旧进度刷新反冲 UI
        if (!isSeeking) {
          position = status.positionMillis || 0;
        }
        duration = status.durationMillis || 0;
        isBuffering = !!status.isBuffering;

        if (status.isPlaying) {
          isInitialPlaybackStarted = true;
          bufferingStartTime = 0;
          // 漫游模式真实完播/长听反馈：听满 30 秒记为正向偏好 (+1)
          if ((isRoaming || queueSource === 'roam') && roamCurrentTrack && !roamLongListenRecorded && (status.positionMillis || 0) >= 30000) {
            roamLongListenRecorded = true;
            recordRoamCompleteOrLongListen(roamCurrentTrack);
          }
        } else if (isBuffering) {
          if (bufferingStartTime === 0) {
            bufferingStartTime = Date.now();
          } else if (Date.now() - bufferingStartTime > 8000 && !userPaused && isInitialPlaybackStarted && !isCurrentFileCached) {
            // 连续缓冲超过 8 秒且无声音，触发流失效自动重连看门狗
            recoverStalledPlayback();
          }
        } else {
          bufferingStartTime = 0;
        }

        // 短暂缓冲(<4秒)或正在跳转(seek)时维持播放意图；超过4秒如实反映非播放状态，解除按钮假死
        const isTransientBuffering = isBuffering && (bufferingStartTime > 0 && Date.now() - bufferingStartTime < 4000);
        const effectivePlaying = (isTransientBuffering || isSeeking) ? isPlaying : status.isPlaying;
        const playingChanged = effectivePlaying !== isPlaying;
        if (playingChanged) {
          isPlaying = effectivePlaying;

          // If allowMixWithOthers and playing changed to false without user action,
          // it's an audio focus interruption from another app → resume immediately
          // 严格排除：缓冲中、seek中、尚未真正起播、曲目自然播放完毕、耳机拔出断开等情况
          if (!status.isPlaying && !status.isBuffering && !isSeeking && isInitialPlaybackStarted && !status.didJustFinish && allowMixWithOthers && !userPaused && !isRecentlyNoisy() && soundObject) {
            console.log('[PlayerEngine] Audio focus interrupted, resuming immediately');
            soundObject.playAsync().catch(e => {
              console.error('[PlayerEngine] Auto-resume failed:', e);
            });
            // 严禁在此处调用 Audio.setAudioModeAsync，避免重置原生 AudioTrack 导致音频打断与长暂停
          }
        }

        // 通知位置/时长更新（每次都发，UI 进度条需要）
        emit(EVENTS.PLAYBACK_STATE_CHANGE, {
          position: position,
          duration: duration,
          isPlaying,
          isBuffering,
        });

        // 更新歌词高亮（后台/锁屏时不进行歌词计算，极致省电）
        if (AppState.currentState !== 'background') {
          const currentTimeSec = (status.positionMillis || 0) / 1000;
          updateHighlight(currentTimeSec);
        }

        // 自动播放下一首或单曲循环
        if (status.didJustFinish) {
          if (playMode === 'repeat-one') {
            logger.info('PlayerEngine', 'repeat-one didJustFinish', { isLooping: !!status.isLooping, isCached: isCurrentFileCached });
            position = 0;
            isPlaying = true;
            emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: true, position: 0, duration });
            updateHighlight(0);

            // 核心修复：单曲循环平滑热迁移到本地文件
            // 如果当前曲目原本使用的是远程 URL（非本地缓存），检查此刻本地是否已完成下载
            if (!isCurrentFileCached && currentOnlineSong && soundObject) {
              const songId = currentOnlineSong.id || currentOnlineSong.songId;
              const platform = currentOnlineSong.platform || currentOnlineSong._platform || 'netease';
              (async () => {
                try {
                  const cachedPath = await getCachedFile(platform, songId);
                  if (cachedPath && soundObject) {
                    logger.info('PlayerEngine', `repeat-one: hot handover to local cache: ${cachedPath}`);
                    isCurrentFileCached = true;
                    const oldSound = soundObject;
                    const { sound: newSound } = await Audio.Sound.createAsync(
                      { uri: normalizeAudioUri(cachedPath) },
                      {
                        shouldPlay: true,
                        progressUpdateIntervalMillis: 100,
                        volume,
                        isMuted,
                        isLooping: true,
                      },
                      null,
                      false
                    );
                    soundObject = newSound;
                    setupPlaybackStatusUpdate();
                    try {
                      oldSound.setOnPlaybackStatusUpdate(null);
                      await oldSound.unloadAsync();
                    } catch {}
                    logger.info('PlayerEngine', 'repeat-one: hot handover to local cache SUCCESS');
                    return;
                  }
                } catch (handoverErr) {
                  logger.warn('PlayerEngine', 'repeat-one cache handover failed', handoverErr?.message);
                }

                // 若未能切成本地缓存，且原生未自循环，执行 replayAsync
                if (!status.isLooping && soundObject) {
                  soundObject.replayAsync().catch(e => {
                    logger.error('PlayerEngine', 'replayAsync error', e);
                  });
                }
              })();
            } else {
              // 底层 ExoPlayer 在 isLooping=true 时已由原生层无缝自动循环，严禁再调用 replayAsync()，避免开头重播两次
              if (!status.isLooping && soundObject) {
                soundObject.replayAsync().catch(e => {
                  logger.error('PlayerEngine', 'replayAsync error', e);
                });
              }
            }
          } else {
            if ((isRoaming || queueSource === 'roam') && roamCurrentTrack && !roamLongListenRecorded) {
              roamLongListenRecorded = true;
              recordRoamCompleteOrLongListen(roamCurrentTrack);
            }
            if (soundObject) {
              soundObject.setOnPlaybackStatusUpdate(null);
            }
            playNext(false);
          }
        }
      } else if (status.error) {
        logger.error('PlayerEngine', `Playback error: ${status.error}`);
        isPlaying = false;
        lastNativeIsPlaying = false;
        emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: false, position, duration });
        // 如果是远程流在后台出错且未被用户主动暂停，触发自动重连恢复
        if (!userPaused && currentOnlineSong && !isCurrentFileCached) {
          recoverStalledPlayback();
        } else {
          showToast('播放异常');
        }
      }
    } catch (statusErr) {
      logger.error('PlayerEngine', 'onPlaybackStatusUpdate error', statusErr);
    }
  });
}

function showToast(msg) {
  if (toastCallback) toastCallback(msg);
}

// =====================================================================
// 公开 API — 音量控制
// =====================================================================

export async function initVolume() {
  await setupAudio();
  const vol = await loadVolume();
  volume = vol;
  if (soundObject) {
    await soundObject.setVolumeAsync(vol);
  }
}

export async function setVolume(vol) {
  volume = vol;
  isMuted = vol === 0;
  if (soundObject) {
    await soundObject.setVolumeAsync(vol);
  }
  await saveVolume(vol);
}

export async function toggleMute() {
  if (isMuted || volume === 0) {
    const vol = volume > 0 ? volume : 0.8;
    isMuted = false;
    volume = vol;
    if (soundObject) await soundObject.setVolumeAsync(vol);
  } else {
    isMuted = true;
    if (soundObject) await soundObject.setVolumeAsync(0);
  }
}

export function getVolume() {
  return volume;
}

export function getIsMuted() {
  return isMuted;
}

// =====================================================================
// 公开 API — 队列管理
// =====================================================================

export function setQueue(source, sourceArray, startIndex = 0) {
  queueSource = source;
  playlist = sourceArray.map(t => normalizeTrack(t));
  currentIndex = startIndex;
  nextUpQueue = [];
  if (isRoaming || source === 'roam') {
    roamPlaylist = [...playlist];
    roamIndex = currentIndex;
  }
  emit(EVENTS.PLAYBACK_QUEUE_CHANGE, { playlist: [...playlist], currentIndex, queueSource: source });
}

export function appendToQueue(source, tracks) {
  for (const rawTrack of tracks) {
    const track = normalizeTrack(rawTrack);
    if (!playlist.some(t => isSameTrack(t, track))) {
      playlist.push(track);
    }
  }
  if (!queueSource) queueSource = source;
  if (isRoaming) roamPlaylist = [...playlist];
  emit(EVENTS.PLAYBACK_QUEUE_CHANGE, { playlist: [...playlist], currentIndex, queueSource });
}

/**
 * 插入到"下一首播放"（当前正在播放曲目的正下方 currentIndex + 1）并同步引擎内部队列状态
 */
export function insertNextInQueue(rawTrack) {
  if (!rawTrack) return { insertedIndex: -1, autoStarted: false };
  const track = normalizeTrack(rawTrack);

  // 若当前队列为空，直接加入并开始播放
  if (playlist.length === 0) {
    queueSource = queueSource || (track.type === 'local' ? 'local' : 'online');
    playlist = [track];
    currentIndex = 0;
    nextUpQueue = [];
    if (isRoaming) {
      roamPlaylist = [...playlist];
      roamIndex = 0;
    }
    emit(EVENTS.PLAYBACK_QUEUE_CHANGE, { playlist: [...playlist], currentIndex, queueSource });
    playTrack(0);
    return { insertedIndex: 0, autoStarted: true };
  }

  // 检查队列中是否已存在该曲目
  const existingIdx = playlist.findIndex(t => isSameTrack(t, track));
  if (existingIdx !== -1) {
    if (existingIdx === currentIndex) {
      // 已经在播放当前曲目，无需移动
      return { insertedIndex: currentIndex, autoStarted: false };
    }
    playlist.splice(existingIdx, 1);
    if (existingIdx < currentIndex) {
      currentIndex = Math.max(0, currentIndex - 1);
      if (isRoaming) roamIndex = currentIndex;
    }
  }

  const insertIdx = Math.min(Math.max(0, currentIndex + 1), playlist.length);
  playlist.splice(insertIdx, 0, track);
  if (isRoaming) roamPlaylist = [...playlist];

  // 登记到优先待播队列，确保随机播放模式下也能准确先播这一首
  nextUpQueue = [track, ...nextUpQueue.filter(t => !isSameTrack(t, track))];

  emit(EVENTS.PLAYBACK_QUEUE_CHANGE, { playlist: [...playlist], currentIndex, queueSource });
  schedulePreloadNextTrack();
  return { insertedIndex: insertIdx, autoStarted: false };
}

/**
 * 从当前播放队列移除指定索引的曲目并同步引擎内部队列状态
 */
export function removeFromQueue(index) {
  if (index < 0 || index >= playlist.length) return;
  const removedTrack = playlist[index];
  if (removedTrack && nextUpQueue.length > 0) {
    nextUpQueue = nextUpQueue.filter(t => !isSameTrack(t, removedTrack));
  }
  const wasCurrent = index === currentIndex;
  playlist.splice(index, 1);

  if (playlist.length === 0) {
    currentIndex = -1;
    roamIndex = -1;
    isPlaying = false;
    queueSource = null;
    unloadSound();
    emit(EVENTS.PLAYBACK_QUEUE_CHANGE, { playlist: [], currentIndex: -1, queueSource: null });
    emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: false, position: 0, duration: 0 });
    return;
  }

  if (index < currentIndex) {
    currentIndex -= 1;
    if (isRoaming) roamIndex = currentIndex;
  } else if (wasCurrent) {
    if (currentIndex >= playlist.length) currentIndex = 0;
    if (isRoaming) roamIndex = currentIndex;
    if (isRoaming) roamPlaylist = [...playlist];
    emit(EVENTS.PLAYBACK_QUEUE_CHANGE, { playlist: [...playlist], currentIndex, queueSource });
    playTrack(currentIndex);
    return;
  }

  if (isRoaming) roamPlaylist = [...playlist];
  emit(EVENTS.PLAYBACK_QUEUE_CHANGE, { playlist: [...playlist], currentIndex, queueSource });
  schedulePreloadNextTrack();
}

export function getPlaylist() {
  return playlist;
}

export function getCurrentIndex() {
  return currentIndex;
}

export function getQueueSource() {
  return queueSource;
}

// =====================================================================
// 内部辅助 — 本地音频路径解析与规范化
// =====================================================================

// === 规范化音频 URI（彻底杜绝 file:///file:/// 多重前缀与 /file:/ ENOENT 致命缺陷） ===
export function normalizeAudioUri(rawUri) {
  if (!rawUri || typeof rawUri !== 'string') return '';
  if (rawUri.startsWith('http://') || rawUri.startsWith('https://') || rawUri.startsWith('content://')) {
    return rawUri;
  }
  let clean = rawUri.replace(/\\/g, '/');
  while (clean.startsWith('file://')) clean = clean.slice(7);
  while (clean.startsWith('file:/')) clean = clean.slice(6);
  if (!clean.startsWith('/')) clean = '/' + clean;
  return 'file://' + clean;
}

async function resolveLocalAudioUri(track) {
  if (!track) return null;
  const rawPath = track.path || track.uri || track.cachedPath || '';
  if (!rawPath) return null;

  // 1. content:// 协议直接使用
  if (rawPath.startsWith('content://')) {
    return rawPath;
  }

  // 2. 剥离 file:// 得到纯本地路径
  let cleanPath = rawPath;
  if (cleanPath.startsWith('file://')) {
    cleanPath = cleanPath.slice(7);
  }
  cleanPath = cleanPath.replace(/\\/g, '/');

  // 3. 检查原路径是否存在
  try {
    const info = await FileSystem.getInfoAsync('file://' + cleanPath);
    if (info.exists) {
      return normalizeAudioUri(cleanPath);
    }
  } catch {}

  // 4. 从文件名去 documentDirectory 和 cacheDirectory 搜索
  const fileName = cleanPath.split('/').pop();
  if (fileName) {
    const docPath = (FileSystem.documentDirectory || '') + 'local-music/' + fileName;
    try {
      const docInfo = await FileSystem.getInfoAsync(docPath);
      if (docInfo.exists) return normalizeAudioUri(docPath);
    } catch {}

    const cachePath = (FileSystem.cacheDirectory || '') + 'local-music/' + fileName;
    try {
      const cacheInfo = await FileSystem.getInfoAsync(cachePath);
      if (cacheInfo.exists) return normalizeAudioUri(cachePath);
    } catch {}
  }

  // 5. 回退使用原始 URI
  if (track.originalUri) {
    return track.originalUri;
  }

  return normalizeAudioUri(rawPath);
}

// =====================================================================
// 公开 API — 播放控制
// =====================================================================

export async function togglePlay() {
  if (currentIndex === -1 && playlist.length > 0) {
    logger.info('PlayerEngine', 'togglePlay: start from index 0');
    await playTrack(0);
    return;
  }

  const wasPlaying = isPlaying;
  userPaused = wasPlaying; // track user intent
  logger.info('PlayerEngine', 'togglePlay intent', { wasPlaying, currentIndex });
  try {
    if (soundObject) {
      if (wasPlaying) {
        await soundObject.pauseAsync();
        isPlaying = false;
      } else {
        userPaused = false;
        try { NativeModules.MediaModule?.resetNoisy?.(); } catch {}
        await soundObject.playAsync();
        isPlaying = true;
      }
    } else if (currentIndex >= 0 && currentIndex < playlist.length) {
      // 当前没有 soundObject（例如之前加载失败或未初始化），用户点击播放时重试当前歌曲
      userPaused = false;
      try { NativeModules.MediaModule?.resetNoisy?.(); } catch {}
      await playTrack(currentIndex);
      return;
    }
  } catch (e) {
    logger.error('PlayerEngine', 'togglePlay error', e);
    // 若 playAsync 失败（如音频已被系统中断卸载），尝试重新加载该曲目
    if (!wasPlaying && currentIndex >= 0 && currentIndex < playlist.length) {
      try {
        userPaused = false;
        await playTrack(currentIndex);
        return;
      } catch {}
    }
    isPlaying = false;
  }
  emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying, position, duration });
}

export async function pause() {
  userPaused = true;
  isPlaying = false;
  logger.info('PlayerEngine', 'pause requested', { currentIndex });
  try {
    if (soundObject) {
      await soundObject.pauseAsync();
    }
  } catch (e) {
    logger.error('PlayerEngine', 'pause error', e);
  } finally {
    emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: false, position, duration });
  }
}

// =====================================================================
// 封面管道 — 切歌时先发已知封面（搜索直出 picUrl），缺失则异步补拉
// 补拉来源：网易 → song/detail 接口；本地 → ID3v2/FLAC/M4A 内嵌图提取
// 永不阻塞播放；切歌竞态由 key 校验保护
// =====================================================================

function _coverKey(t) {
  return (t && (t.songId || t.id || t.path)) || null;
}

function notifyTrackCover(track) {
  if (!track) return;
  const trackKey = _coverKey(track);

  // 1. 同步段：已知封面立即广播（含空值，用于清掉上一首的封面）
  const immediate = track.picUrl || track.cover || '';
  emit(EVENTS.COVER_UPDATE, { url: immediate, key: trackKey });
  if (immediate) return;

  // 2. 异步段：补拉（不 await，不影响播放主流程）
  (async () => {
    try {
      let url = '';
      if (track.type === 'local' || (!track.type && track.path)) {
        // 本地歌曲：先解析可用 URI，再提取内嵌封面
        const uri = await resolveLocalAudioUri(track);
        if (uri) url = await extractLocalCover(uri) || '';
      } else {
        // 在线歌曲：全平台补拉入口（包含网易云、QQ音乐、酷狗、同名兜底）
        url = await fetchOnlineSongPic(track);
      }
      if (!url) return;

      // 3. 竞态校验：补拉完成时用户可能已切到下一首
      const cur = playlist[currentIndex];
      if (_coverKey(cur) !== trackKey) return;

      // 4. 写回 track（供播放列表持久化与收藏流程复用）并广播
      track.picUrl = url;
      emit(EVENTS.COVER_UPDATE, { url, key: trackKey });
    } catch (e) {
      console.log('[PlayerEngine] cover resolve error:', e && e.message);
    }
  })();
}

// =====================================================================
// 下一曲智能静默预载（Gapless Next-Song Preloading）
// 播放开始 6 秒后（网络带宽空闲、歌词与封面已拉取完毕），在后台静默预先解析并缓存下一曲
// 用户切歌或自然播完时，下一曲 100% 命中本地文件，50ms 闪电起播
// =====================================================================

let preloadTimer = null;

function cancelPreloadNextTrack() {
  if (preloadTimer) {
    clearTimeout(preloadTimer);
    preloadTimer = null;
  }
}

function schedulePreloadNextTrack() {
  cancelPreloadNextTrack();
  preloadTimer = setTimeout(async () => {
    preloadTimer = null;
    try {
      if (!isPlaying || playlist.length <= 1) return;
      if (playMode === 'repeat-one') return;

      let nextIndex = -1;
      if (nextUpQueue.length > 0) {
        nextIndex = playlist.findIndex(t => isSameTrack(t, nextUpQueue[0]));
      }
      if (nextIndex < 0) {
        if (playMode === 'shuffle') return;
        nextIndex = (currentIndex + 1) % playlist.length;
      }
      if (nextIndex < 0 || nextIndex >= playlist.length) return;
      const nextTrack = playlist[nextIndex];
      if (!nextTrack || nextTrack.type !== 'online') return;

      const nextSongId = nextTrack.songId || nextTrack.id;
      if (!nextSongId) return;
      const nextPlatform = detectPlatform(nextTrack);

      // 1. 检查下一首是否已经有文件缓存（毫秒级内存 Set 判定）
      const existing = await getCachedFile(nextPlatform, nextSongId);
      if (existing) {
        logger.info('PlayerEngine', `[Preload] Next track already cached: "${nextTrack.title || nextTrack.name || nextSongId}"`);
        return;
      }

      logger.info('PlayerEngine', `[Preload] Background preloading next track: "${nextTrack.title || nextTrack.name || nextSongId}" (${nextPlatform})`);
      const settings = await loadSettings();
      const playSource = settings.playSource || 'official';
      const quality = settings.musicQuality || 'standard';

      const res = await resolvePlayableUrlCascade(
        { ...nextTrack, songId: nextSongId, _platform: nextPlatform },
        playSource,
        quality
      );

      if (res && res.url && !res.isLocal) {
        logger.info('PlayerEngine', `[Preload] Next track URL resolved, caching to disk in background...`);
        const cachedPath = await downloadAndCache(nextPlatform, nextSongId, res.url);
        if (cachedPath) {
          logger.info('PlayerEngine', `[Preload] Next track successfully cached to disk: ${cachedPath}`);
        }
      }
    } catch (e) {
      logger.info('PlayerEngine', `[Preload] Next track preload skipped: ${e.message}`);
    }
  }, 6000);
}

export async function playTrack(index) {
  userPaused = false;
  if (index < 0 || index >= playlist.length) return;
  if (isRoaming && queueSource !== 'roam') stopRoam();

  const track = playlist[index];
  if (track && nextUpQueue.length > 0) {
    nextUpQueue = nextUpQueue.filter(t => !isSameTrack(t, track));
  }
  currentIndex = index;
  if (isRoaming) roamIndex = index;
  logger.info('PlayerEngine', 'playTrack start', { index, title: track?.title, artist: track?.artist, type: track?.type });

  const sessionId = ++currentPlaySessionId;
  isInitialPlaybackStarted = false;

  // 立即 emit TRACK_CHANGE 和 STATE_CHANGE，让 UI 即时显示新曲目信息并置为暂停等待
  isPlaying = false;
  resetLyrics();
  emit(EVENTS.PLAYBACK_TRACK_CHANGE, { track, index, isPlaying: false, isRoaming });
  notifyTrackCover(track);
  emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: false, position: 0, duration: track.duration || 0 });

  // 立即停止并卸载上一首音乐，音乐立马暂停等待下一首
  await unloadSound();
  if (sessionId !== currentPlaySessionId) return;

  if (track.type === 'online') {
    await playOnlineSong(track, index);
    return;
  }

  // Local track
  try {
    const playUri = await resolveLocalAudioUri(track);
    if (sessionId !== currentPlaySessionId) return;
    if (!playUri) {
      logger.warn('PlayerEngine', 'resolveLocalAudioUri failed for local track', { path: track.path });
      showToast('本地文件不存在或无法访问');
      isPlaying = false;
      emit(EVENTS.PLAYBACK_TRACK_CHANGE, { track, index, isPlaying: false, isRoaming });
      emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: false, position: 0, duration: 0 });
      return;
    }
    const newSound = createAudioSound();
    soundObject = newSound;
    await newSound.loadAsync(
      { uri: normalizeAudioUri(playUri) },
      { isLooping: playMode === 'repeat-one', progressUpdateIntervalMillis: 200 }
    );
    if (sessionId !== currentPlaySessionId) {
      try { newSound.unloadAsync(); } catch {}
      if (soundObject === newSound) soundObject = null;
      return;
    }
    await newSound.setVolumeAsync(volume);
    isCurrentFileCached = true;
    setupPlaybackStatusUpdate();
    await newSound.playAsync();
    if (sessionId !== currentPlaySessionId) {
      try { newSound.pauseAsync(); newSound.unloadAsync(); } catch {}
      if (soundObject === newSound) soundObject = null;
      return;
    }
    isInitialPlaybackStarted = true;
    isPlaying = true;
    currentOnlineSong = null;
    logger.info('PlayerEngine', 'local track playing', { title: track.title, uri: playUri });
    emit(EVENTS.PLAYBACK_TRACK_CHANGE, { track, index, isPlaying: true, isRoaming });
    emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: true, position: 0, duration: track.duration || 0 });

    // 获取本地音乐歌词（读取同名 .lrc 或跨源搜索同名歌词兜底）
    fetchLyrics(track);

    // 启动下一曲智能静默预加载
    schedulePreloadNextTrack();
  } catch (e) {
    if (sessionId !== currentPlaySessionId) return;
    logger.error('PlayerEngine', 'playTrack error', e);
    showToast('播放失败');
    isPlaying = false;
    emit(EVENTS.PLAYBACK_TRACK_CHANGE, { track, index, isPlaying: false, isRoaming });
    emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: false, position: 0, duration: 0 });
  }
}

export async function playOnlineSong(song, queueIndex = -1) {
  const sessionId = ++currentPlaySessionId;
  isInitialPlaybackStarted = false;
  userPaused = false;
  if (isRoaming && queueSource !== 'roam') stopRoam();

  const songId = song.songId || song.id;
  if (!songId) {
    logger.warn('PlayerEngine', 'playOnlineSong aborted: missing songId', song);
    showToast('无法播放:缺少歌曲ID');
    return;
  }

  // 智能识别平台（彻底摆脱 source 为 lx: 时被误判为 netease）
  const platform = detectPlatform(song);

  let targetIndex = queueIndex;
  if (targetIndex < 0) {
    targetIndex = playlist.findIndex(t => t.type === 'online' && (t.songId === songId || t.id === songId));
  }
  if (targetIndex >= 0) {
    currentIndex = targetIndex;
    if (isRoaming) roamIndex = targetIndex;
  }

  // ===== [DBG] 播放链路计时 =====
  const _dbgT0 = Date.now();
  const _dbgLog = (label) => {
    const elapsed = Date.now() - _dbgT0;
    logger.info('PlayerEngine', `+${elapsed}ms [s:${sessionId}] ${label}`);
  };

  try {
    // 双轴模式：从 settings 获取 playSource，决定用哪个音源获取 URL
    const settings = await loadSettings();
    if (sessionId !== currentPlaySessionId) return;

    const playSource = settings.playSource || 'official';
    _dbgLog(`playOnlineSong start: songId=${songId} platform=${platform} playSource=${playSource}`);

    // 立即停止并卸载当前音频（与获取 URL 并行，首次播放时 unloadSound 是空操作）
    isPlaying = false;
    resetLyrics(); // 清空上一首歌词
    emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: false, position: 0, duration: 0 });

    _dbgLog('unloadSound start');
    await unloadSound();
    _dbgLog('unloadSound done');

    if (sessionId !== currentPlaySessionId) return;

    const cacheKey = `${platform}_${songId}`;
    let songUrlData = null;

    // 1. 优先检查本地音频文件缓存（毫秒级直接起播，彻底跳过漫长的网络级联解析与沙箱）
    const cachedFilePath = await getCachedFile(platform, songId);
    if (cachedFilePath) {
      _dbgLog(`File cache hit: ${cachedFilePath} (instant play)`);
      songUrlData = { url: cachedFilePath, isLocal: true };
    } else {
      // 2. 检查 URL 内存缓存（用 platform 做 key）
      songUrlData = getCachedUrl(cacheKey);
      if (songUrlData) _dbgLog('URL cache hit');
    }

    if (sessionId !== currentPlaySessionId) return;

    // 3. 仅当文件缓存与 URL 缓存均未命中时，才发起网络级联解析
    let urlPromise = null;
    if (!songUrlData) {
      showToast('正在获取歌曲链接...');
      _dbgLog('resolvePlayableUrlCascade start');
      const quality = settings.musicQuality || 'standard';
      urlPromise = resolvePlayableUrlCascade(
        { ...song, songId, _platform: platform },
        playSource,
        quality
      );
    }

    if (urlPromise) {
      const cascadeResult = await urlPromise;
      if (sessionId !== currentPlaySessionId) return;

      if (cascadeResult && cascadeResult.url) {
        songUrlData = { url: cascadeResult.url, isLocal: cascadeResult.isLocal || false };
        if (cascadeResult.switched) {
          showToast(`已自动切换至「${cascadeResult.sourceName || '备用音源'}」播放`);
        }
      } else {
        songUrlData = null;
      }
    }
    if (sessionId !== currentPlaySessionId) return;

    if (!songUrlData || !songUrlData.url) {
      const fee = song.fee || 0;
      showToast(fee === 1 || fee === 4 ? '此歌曲为 VIP 专享，所有音源均无法播放' : '当前音源及备用音源均无法播放此歌曲');
      _dbgLog('ABORT: all sources cascade failed');
      isPlaying = false;
      emit(EVENTS.PLAYBACK_TRACK_CHANGE, { track: song, index: targetIndex, isPlaying: false, isRoaming: isRoaming || queueSource === 'roam' });
      notifyTrackCover(song);
      emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: false, position: 0, duration: 0 });
      return;
    }
    // 关键防毒：仅当来自原选定音源（未发生跨平台偷换/降级）时才写入长期 URL 缓存
    // 避免一次偶发降级将伴奏/改版等错误曲目固化在缓存中长达 20 分钟
    if (!songUrlData.switched) {
      setCachedUrl(cacheKey, songUrlData);
    }

    if (sessionId !== currentPlaySessionId) return;

    let newSound = null;
    newSound = createAudioSound();
    soundObject = newSound;

    // 优先使用文件缓存（复用前面已查过的 cachedFilePath，避免重复 I/O）
    let playUri = songUrlData.url;
    isCurrentFileCached = false;
    if (!songUrlData.isLocal && cachedFilePath) {
      playUri = cachedFilePath;
      isCurrentFileCached = true;
    } else if (songUrlData.isLocal) {
      isCurrentFileCached = true;
    }

    // 前后台差异化策略：Media3 原生引擎支持 WAKE_MODE_NETWORK 与 OkHttpDataSource，前后台均可毫秒级直接流式起播
    const isBackground = AppState.currentState === 'background';
    _dbgLog(`AppState: ${isBackground ? 'background' : 'active'}, engine: ${isMedia3Supported() ? 'Media3' : 'expo-av'}, playUri: ${playUri === songUrlData.url ? 'remote' : 'local'}`);
    if (!songUrlData.isLocal && !isCurrentFileCached) {
      if (isBackground && !isMedia3Supported()) {
        // 仅当回退至旧版 expo-av 且处于后台时：先下载到本地再播放
        _dbgLog('BG: downloadAndCache start');
        try {
          const downloadedPath = await downloadAndCache(platform, songId, songUrlData.url);
          _dbgLog(`BG: downloadAndCache done: ${downloadedPath ? 'ok' : 'null'}`);
          if (downloadedPath) {
            playUri = downloadedPath;
            isCurrentFileCached = true;
          }
        } catch (e) {
          _dbgLog(`BG: downloadAndCache error: ${e.message}`);
        }
      } else {
        // Media3 原生流式起播（800ms 极速缓冲出声），同时后台静默落盘缓存供下次 0ms 播放
        downloadAndCache(platform, songId, songUrlData.url).then((cachedPath) => {
          if (cachedPath && currentOnlineSong && currentOnlineSong.id === songId) {
            isCurrentFileCached = true;
          }
          loadSettings().then(s => {
            enforceCacheLimit(s.cacheLimitMB || 500);
          });
        }).catch(() => {});
      }
    }

    if (sessionId !== currentPlaySessionId) {
      try { newSound.unloadAsync(); } catch {}
      if (soundObject === newSound) soundObject = null;
      return;
    }

    const uri = normalizeAudioUri(playUri || songUrlData.url);

    const isRepeatOne = playMode === 'repeat-one';
    const loadStart = Date.now();
    _dbgLog('loadAsync start');
    try {
      const status = await newSound.loadAsync(
        { uri },
        { isLooping: isRepeatOne, progressUpdateIntervalMillis: 200 }
      );
      _dbgLog(`loadAsync done: ${Date.now() - loadStart}ms`);
      // 检测酷我官方等接口返回的 11 秒假音频（防盗/VIP语音提示音频）
      if (status && status.isLoaded && status.durationMillis) {
        const expectedSec = parseInt(song.duration || 0);
        if (status.durationMillis <= 15000 && expectedSec > 30) {
          logger.warn('PlayerEngine', `Detected fake promo audio (${status.durationMillis}ms vs expected ${expectedSec}s)`);
          await newSound.unloadAsync();
          if (soundObject === newSound) soundObject = null;
          throw new Error('检测到假试听音频');
        }
      }
    } catch (loadErr) {
      if (sessionId !== currentPlaySessionId) {
        try { newSound.unloadAsync(); } catch {}
        if (soundObject === newSound) soundObject = null;
        return;
      }
      // 文件缓存可能损坏，删除后重新通过网络级联拉取远端 URL 重试
      if (isCurrentFileCached && !loadErr.message?.includes('假试听音频')) {
        logger.warn('PlayerEngine', `Local file cache failed to load, purging and resolving online URL: ${loadErr.message}`);
        isCurrentFileCached = false;
        await deleteCachedFile(platform, songId);
        await newSound.unloadAsync();
        newSound = createAudioSound();
        soundObject = newSound;

        let remoteUrl = songUrlData.url;
        if (songUrlData.isLocal) {
          const quality = settings.musicQuality || 'standard';
          const cascadeRes = await resolvePlayableUrlCascade(
            { ...song, songId, _platform: platform },
            playSource,
            quality
          );
          if (cascadeRes && cascadeRes.url) {
            remoteUrl = cascadeRes.url;
          } else {
            throw new Error('本地缓存损坏且网络级联解析失败');
          }
        }

        const status = await newSound.loadAsync(
          { uri: normalizeAudioUri(remoteUrl) },
          { isLooping: isRepeatOne, progressUpdateIntervalMillis: 200 }
        );
        if (status && status.isLoaded && status.durationMillis && status.durationMillis <= 15000 && parseInt(song.duration || 0) > 30) {
          logger.warn('PlayerEngine', `Detected fake promo audio on fallback (${status.durationMillis}ms)`);
          await newSound.unloadAsync();
          if (soundObject === newSound) soundObject = null;
          throw new Error('检测到假试听音频');
        }
      } else {
        throw loadErr;
      }
    }

    if (sessionId !== currentPlaySessionId) {
      try { newSound.unloadAsync(); } catch {}
      if (soundObject === newSound) soundObject = null;
      return;
    }

    // 先播放出声，再设置音量（音量已被 initVolume 设好，不阻塞播放启动）
    setupPlaybackStatusUpdate();
    _dbgLog('playAsync start');
    await newSound.playAsync();
    _dbgLog(`playAsync done: +${Date.now() - _dbgT0}ms total`);
    await newSound.setVolumeAsync(volume);

    if (sessionId !== currentPlaySessionId) {
      try { newSound.pauseAsync(); newSound.unloadAsync(); } catch {}
      if (soundObject === newSound) soundObject = null;
      return;
    }

    isInitialPlaybackStarted = true;
    isPlaying = true;
    currentOnlineSong = { id: songId, name: song.name, artist: song.artist };

    // 漫游模式：记录播放历史与起播时间（听满 30s 记正向反馈，10s 内手动秒切记负向惩罚），并检测是否触发无限续流
    if (queueSource === 'roam' || isRoaming) {
      roamCurrentTrack = song;
      roamTrackStartTime = Date.now();
      roamLongListenRecorded = false;
      recordRoamHistory(song);
      maybeLoadMoreRoamSongs();
    }

    emit(EVENTS.PLAYBACK_TRACK_CHANGE, { track: song, index: targetIndex, isPlaying: true, isRoaming: isRoaming || queueSource === 'roam' });
    notifyTrackCover(song);
    emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: true, position: 0, duration: song.duration || 0 });

    // Fetch lyrics（支持全平台、LX音源及同名兜底）
    fetchLyrics({ ...song, songId, _platform: platform });

    // 启动下一曲智能静默预加载
    schedulePreloadNextTrack();

    // 已有文件缓存时，检查缓存限额
    if (!songUrlData.isLocal && isCurrentFileCached) {
      // 已有文件缓存，检查缓存限额
      loadSettings().then(s => {
        enforceCacheLimit(s.cacheLimitMB || 500);
      });
    }
  } catch (e) {
    if (sessionId !== currentPlaySessionId) return;
    logger.error('PlayerEngine', 'playOnlineSong error', e);
    showToast(e.message?.includes('假试听音频') ? '检测到试听或防盗音频，跳过播放' : '播放失败: ' + (e.message || '未知错误'));
    isPlaying = false;
    emit(EVENTS.PLAYBACK_TRACK_CHANGE, { track: song, index: targetIndex, isPlaying: false, isRoaming: isRoaming || queueSource === 'roam' });
    notifyTrackCover(song);
    emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: false, position: 0, duration: 0 });
  }
}

export async function playPrevious() {
  userPaused = false;
  if (playlist.length === 0) return;
  let prev;
  if (playMode === 'shuffle') {
    prev = Math.floor(Math.random() * playlist.length);
  } else {
    prev = (currentIndex - 1 + playlist.length) % playlist.length;
  }
  await playTrack(prev);
}

export async function playNext(isManualSkip = true) {
  userPaused = false;
  if (playlist.length === 0) return;

  // 漫游模式秒切负反馈：起播后 10 秒内手动切歌 → 歌手降权 -1 并加入近期不推荐池
  if (
    isManualSkip &&
    (isRoaming || queueSource === 'roam') &&
    roamCurrentTrack &&
    !roamLongListenRecorded &&
    roamTrackStartTime > 0 &&
    (Date.now() - roamTrackStartTime) < 10000 &&
    position < 10000
  ) {
    recordRoamSkipPenalty(roamCurrentTrack);
    roamCurrentTrack = null;
  }

  // 优先消费通过"下一首播放"插入到列表顶部的待播曲目
  while (nextUpQueue.length > 0) {
    const nextTrack = nextUpQueue.shift();
    const queuedIdx = playlist.findIndex(t => isSameTrack(t, nextTrack));
    if (queuedIdx >= 0 && queuedIdx !== currentIndex) {
      await playTrack(queuedIdx);
      return;
    }
  }

  let next;
  if (playMode === 'shuffle') {
    do {
      next = Math.floor(Math.random() * playlist.length);
    } while (next === currentIndex && playlist.length > 1);
  } else {
    next = currentIndex + 1;
    if (next >= playlist.length) {
      if (queueSource === 'roam' || isRoaming) {
        // 若后台续流尚未完成，主动拉取新一轮漫游歌曲
        await startRoam();
        return;
      }
      next = 0; // 顺序播放循环
    }
  }
  await playTrack(next);
}

export function cyclePlayMode() {
  const modes = ['sequence', 'shuffle', 'repeat-one'];
  const labels = { 'sequence': '顺序播放', 'shuffle': '随机播放', 'repeat-one': '单曲循环' };
  const currentIdx = modes.indexOf(playMode);
  playMode = modes[(currentIdx + 1) % modes.length];
  showToast(labels[playMode]);
  if (soundObject) {
    soundObject.setIsLoopingAsync(playMode === 'repeat-one').catch(() => {});
  }
  loadSettings().then(settings => {
    settings.playMode = playMode;
    saveSettings(settings);
  }).catch(() => {});
  return playMode;
}

export function getPlayMode() {
  return playMode;
}

export function setPlayMode(mode) {
  playMode = mode;
  if (soundObject) {
    soundObject.setIsLoopingAsync(playMode === 'repeat-one').catch(() => {});
  }
}

// =====================================================================
// 公开 API — 智能私人漫游 2.0
// =====================================================================

export async function startRoam() {
  showToast('正在根据你的听歌口味生成漫游...');
  isLoadingMoreRoam = true;
  try {
    const songs = await generateRoamBatch({
      favorites,
      customPlaylists,
      existingTracks: [],
      batchSize: 25,
    });
    if (!songs || songs.length === 0) {
      showToast('无法获取漫游歌曲，请稍后重试');
      return;
    }

    roamPlaylist = songs;
    isRoaming = true;
    roamIndex = 0;
    roamCurrentTrack = null;
    roamTrackStartTime = 0;
    roamLongListenRecorded = false;
    setQueue('roam', roamPlaylist, 0);
    await playTrack(0);
  } catch (e) {
    logger.error('PlayerEngine', 'startRoam error', e);
    showToast('启动漫游失败，请稍后重试');
  } finally {
    isLoadingMoreRoam = false;
  }
}

/**
 * 无感无限续流：当漫游列表剩余 <= 3 首时，后台静默拉取下一批相似歌曲并追加到队尾
 */
async function maybeLoadMoreRoamSongs() {
  if (isLoadingMoreRoam || (!isRoaming && queueSource !== 'roam')) return;
  const remaining = playlist.length - 1 - currentIndex;
  if (remaining > 3) return;

  isLoadingMoreRoam = true;
  logger.info('PlayerEngine', `Roam infinite stream triggered (remaining=${remaining})`);
  try {
    const moreSongs = await generateRoamBatch({
      favorites,
      customPlaylists,
      existingTracks: playlist,
      batchSize: 20,
    });
    if (moreSongs && moreSongs.length > 0 && (isRoaming || queueSource === 'roam')) {
      playlist = [...playlist, ...moreSongs];
      roamPlaylist = [...playlist];
      emit(EVENTS.PLAYBACK_QUEUE_CHANGE, { playlist: [...playlist], currentIndex, queueSource: 'roam' });
      logger.info('PlayerEngine', `Roam infinite stream appended ${moreSongs.length} songs (total=${playlist.length})`);
    }
  } catch (e) {
    logger.warn('PlayerEngine', 'Roam infinite stream error', e?.message);
  } finally {
    isLoadingMoreRoam = false;
  }
}

export function stopRoam() {
  isRoaming = false;
  isLoadingMoreRoam = false;
  roamCurrentTrack = null;
  roamTrackStartTime = 0;
  roamLongListenRecorded = false;
  if (queueSource === 'roam') {
    queueSource = null;
    playlist = [];
    currentIndex = -1;
  }
  roamPlaylist = [];
  roamIndex = -1;
  currentOnlineSong = null;
  isPlaying = false;
  unloadSound();
  emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: false, position: 0, duration: 0 });
  emit(EVENTS.PLAYBACK_QUEUE_CHANGE, { playlist: [], currentIndex: -1, queueSource: null });
}

export async function resetRoamPrefs() {
  await resetAllRoamPrefs();
  showToast('漫游偏好与历史记录已重置');
}

export function notifyRoamFavorite(track) {
  if ((isRoaming || queueSource === 'roam') && track) {
    recordRoamFavoriteBoost(track);
  }
}

export async function playRoamSong(index) {
  if (index < 0 || index >= playlist.length) return;
  roamIndex = index;
  await playTrack(index);
}

export function playRoamNext() {
  playNext();
}

export function getIsRoaming() {
  return isRoaming || queueSource === 'roam';
}

export function getRoamPlaylist() {
  return (isRoaming || queueSource === 'roam') ? playlist : roamPlaylist;
}

export function getRoamIndex() {
  return (isRoaming || queueSource === 'roam') ? currentIndex : roamIndex;
}

// =====================================================================
// 公开 API — Seek
// =====================================================================

export async function seekTo(positionMs) {
  logger.info('PlayerEngine', 'seekTo', { positionMs });
  position = positionMs;
  isSeeking = true;
  // 主动立即更新歌词高亮与状态广播（乐观更新，UI 进度条无缝对齐）
  updateHighlight(positionMs / 1000);
  emit(EVENTS.PLAYBACK_STATE_CHANGE, { position: positionMs, duration, isPlaying, isBuffering: true });

  if (soundObject) {
    try {
      await soundObject.setPositionAsync(positionMs);
    } catch (e) {
      logger.error('PlayerEngine', 'seekTo error', e);
    } finally {
      // 延迟微小时间释放 isSeeking，确保 ExoPlayer 底层状态完全平稳
      setTimeout(() => {
        isSeeking = false;
      }, 150);
    }
  } else {
    isSeeking = false;
  }
}

// =====================================================================
// 公开 API — 状态查询
// =====================================================================

export function getIsPlaying() {
  return isPlaying;
}

export function getPosition() {
  return position;
}

export function getDuration() {
  return duration;
}

export function getCurrentOnlineSong() {
  return currentOnlineSong;
}

// =====================================================================
// 公开 API — 外部引用注入
// =====================================================================

/**
 * 设置收藏列表引用（用于通知栏更新喜欢状态与漫游种子提取）
 */
export function setFavorites(favs) {
  favorites = favs || [];
}

/**
 * 设置自建歌单引用（用于漫游种子提取）
 */
export function setCustomPlaylists(playlists) {
  customPlaylists = playlists || [];
}

/**
 * 设置当前音源
 */
export function setCurrentSource(src) {
  currentSource = src || 'netease';
}

/**
 * 设置 Toast 回调
 */
export function setToastCallback(cb) {
  toastCallback = cb;
}

// =====================================================================
// 媒体控制事件订阅（来自 media-session）
// =====================================================================

let controlUnsub = null;

/**
 * 初始化播放引擎，订阅控制事件
 */
export function initPlayerEngine() {
  if (controlUnsub) return;
  controlUnsub = on(EVENTS.PLAYBACK_CONTROL, (data) => {
    const { action } = data;
    logger.info('PlayerEngine', 'control action received', { action });
    switch (action) {
      case 'play':
        // 若当前未播放，或底层 soundObject 未在发声，强制唤醒播放
        if (!isPlaying || !soundObject || !lastNativeIsPlaying) {
          togglePlay();
        }
        break;
      case 'noisy_pause':
      case 'pause':
        pause();
        break;
      case 'next':
        playNext();
        break;
      case 'prev':
        playPrevious();
        break;
      case 'stop':
        stopRoam();
        unloadSound();
        isPlaying = false;
        emit(EVENTS.PLAYBACK_STATE_CHANGE, { isPlaying: false, position: 0, duration: 0 });
        break;
      case 'favorite': {
        const track = isRoaming ? roamPlaylist[roamIndex] : playlist[currentIndex];
        if (track) emit(EVENTS.FAVORITE_TOGGLE, { track });
        break;
      }
      default:
        if (action && typeof action === 'string' && action.startsWith('seek:')) {
          const seekPos = parseFloat(action.slice(5));
          if (!isNaN(seekPos) && seekPos >= 0) {
            seekTo(seekPos);
          }
        }
        break;
    }
  });
}

/**
 * 清理播放引擎
 */
export async function cleanup() {
  if (controlUnsub) {
    controlUnsub();
    controlUnsub = null;
  }
  await unloadSound();
}

export default {
  initVolume,
  setVolume,
  toggleMute,
  setQueue,
  appendToQueue,
  insertNextInQueue,
  removeFromQueue,
  togglePlay,
  playTrack,
  playOnlineSong,
  playPrevious,
  playNext,
  cyclePlayMode,
  seekTo,
  startRoam,
  stopRoam,
  resetRoamPrefs,
  playRoamSong,
  playRoamNext,
  cleanup,
  initPlayerEngine,
  setFavorites,
  setCustomPlaylists,
  notifyRoamFavorite,
  setCurrentSource,
  setToastCallback,
  getPlaylist,
  getCurrentIndex,
  getIsPlaying,
  getPosition,
  getDuration,
  getPlayMode,
  setPlayMode,
  getIsRoaming,
  getRoamPlaylist,
  getRoamIndex,
  getCurrentOnlineSong,
  getVolume,
  getIsMuted,
  getQueueSource,
};
