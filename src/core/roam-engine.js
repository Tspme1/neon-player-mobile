/**
 * 智能私人漫游 2.0 推荐引擎 (Roam Engine)
 *
 * 核心策略：
 * 1. 动态种子提取：从「我喜欢的」「自建歌单」「漫游收藏/高完播偏好歌手」中随机抽取多组种子
 * 2. 7 : 2 : 1 多路并发召回：
 *    - 70% 相似深度召回（simiSong 单曲相似 + simiPlaylist 同好歌单深挖 + 偏好歌手代表作）
 *    - 20% 曲库唤醒重温（穿插久未听过的已收藏/自建歌单曲目，保持熟悉感锚点）
 *    - 10% 破圈新鲜探索（personalized/newsong + 高质量分类歌单 + 榜单深水区，冷启动同样生效）
 * 3. 双级去重引擎：
 *    - 单批严格去重（songId + 标准化歌名/歌手签名，杜绝 Live/重发版重复）
 *    - 跨批持久化 LRU 历史窗口（最近 300 首已漫游曲目自动过滤）+ 秒切负反馈黑名单（最近 100 首）
 * 4. 真实听歌行为反馈：
 *    - 听满 30 秒 / 完播 → 歌手权重 +1
 *    - 漫游中点击收藏 → 歌手权重 +3 并加入强种子库
 *    - 10 秒内手动秒切 → 歌手权重 -1 并记入近期不推荐池
 */

import logger from './logger';
import { normalizeTrack } from './models/track';
import { loadRoamPrefs, saveRoamPrefs, clearRoamPrefs } from './storage';
import {
  neteaseSimiSongs,
  neteaseSimiPlaylists,
  neteasePlaylistTracks,
  neteasePersonalizedNewsongs,
  neteaseHighQualityPlaylists,
  neteaseSearch,
  neteaseShuffleSongs,
} from './providers/netease-provider';

const MAX_RECENT_HISTORY = 300;
const MAX_DISLIKED_IDS = 100;
const MAX_LIKED_SEEDS = 50;

// 过滤伴奏、铃声、片段等低质量噪音曲目
const JUNK_TITLE_RE = /(伴奏|纯伴奏|消音|铃声|片段|DJ版|慢摇|卡点|喊麦|合集|串烧|伴唱|karaoke|instrumental)/i;

// =====================================================================
// 工具函数：标准化签名、洗牌、抽样
// =====================================================================

function normalizeTitleSig(name) {
  if (!name) return '';
  return String(name)
    .toLowerCase()
    .replace(/[\(（\[【][^\)）\]】]*[\)）\]】]/g, '') // 去除括号附注如 (Live) (翻唱)
    .replace(/[^\u4e00-\u9fa5a-z0-9]/g, '')
    .trim();
}

function normalizeArtistSig(artist) {
  if (!artist) return '';
  // 取主唱（第一个歌手），去除空格与标点
  const primary = String(artist).split(/[,/&、，]/)[0] || '';
  return primary.toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, '').trim();
}

export function getPrimaryArtist(artist) {
  if (!artist) return '';
  return String(artist).split(/[,/&、，]/)[0].trim();
}

export function getSongDedupKeys(track) {
  const keys = [];
  const songId = track?.songId || track?.id;
  if (songId) {
    const cleanId = String(songId).replace(/^online_/, '');
    keys.push(`id:${cleanId}`);
  }
  const titleSig = normalizeTitleSig(track?.name || track?.title);
  const artistSig = normalizeArtistSig(track?.artist);
  if (titleSig) {
    keys.push(`sig:${titleSig}_${artistSig}`);
  }
  return keys;
}

function isJunkTrack(track) {
  const name = track?.name || track?.title || '';
  if (!name) return true;
  if (JUNK_TITLE_RE.test(name)) return true;
  if (track.duration && track.duration > 0 && track.duration < 45) return true; // 短于45秒的片段/过场
  return false;
}

function isPureVipTrack(track) {
  const fee = track?.fee || 0;
  return fee === 1 || fee === 4;
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function pickRandom(arr, count) {
  if (!Array.isArray(arr) || arr.length === 0) return [];
  return shuffleArray(arr).slice(0, count);
}

function ensureRoamTrackShape(raw) {
  const t = normalizeTrack(raw, raw?._platform || raw?._src || 'netease');
  const songId = String(t.songId || t.id || '').replace(/^online_/, '');
  return {
    ...t,
    id: songId || t.id,
    songId: songId || t.songId,
    type: 'online',
    _platform: t._platform || 'netease',
    _src: t._src || 'netease',
  };
}

function ensurePrefsShape(raw) {
  return {
    artists: (raw && typeof raw.artists === 'object' && raw.artists) || {},
    genres: (raw && typeof raw.genres === 'object' && raw.genres) || {},
    playCount: (raw && Number(raw.playCount)) || 0,
    likedSongs: Array.isArray(raw?.likedSongs) ? raw.likedSongs : [],
    recentHistory: Array.isArray(raw?.recentHistory) ? raw.recentHistory : [],
    dislikedIds: Array.isArray(raw?.dislikedIds) ? raw.dislikedIds : [],
  };
}

// =====================================================================
// 行为反馈与偏好读写
// =====================================================================

function pushLru(list, items, maxLen) {
  const next = [...list];
  for (const item of items) {
    if (!item) continue;
    const idx = next.indexOf(item);
    if (idx >= 0) next.splice(idx, 1);
    next.push(item);
  }
  if (next.length > maxLen) {
    return next.slice(next.length - maxLen);
  }
  return next;
}

function pruneArtistsMap(artists) {
  const entries = Object.entries(artists);
  if (entries.length <= 250) return artists;
  entries.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  return Object.fromEntries(entries.slice(0, 150));
}

/**
 * 记录已播放曲目到历史 LRU 窗口（无论听完还是切歌，近期不再重复推送）
 */
export async function recordRoamHistory(track) {
  if (!track) return;
  try {
    const prefs = ensurePrefsShape(await loadRoamPrefs());
    const keys = getSongDedupKeys(track);
    prefs.recentHistory = pushLru(prefs.recentHistory, keys, MAX_RECENT_HISTORY);
    await saveRoamPrefs(prefs);
  } catch {}
}

/**
 * 正面反馈：听满 30 秒或完整播完 → 歌手权重 +1
 */
export async function recordRoamCompleteOrLongListen(track) {
  if (!track) return;
  try {
    const prefs = ensurePrefsShape(await loadRoamPrefs());
    const artist = getPrimaryArtist(track.artist);
    if (artist) {
      prefs.artists[artist] = Math.min(50, (prefs.artists[artist] || 0) + 1);
      prefs.artists = pruneArtistsMap(prefs.artists);
    }
    prefs.playCount += 1;
    const keys = getSongDedupKeys(track);
    prefs.recentHistory = pushLru(prefs.recentHistory, keys, MAX_RECENT_HISTORY);
    await saveRoamPrefs(prefs);
    logger.info('RoamEngine', 'Positive listen recorded (+1)', { name: track.name, artist });
  } catch {}
}

/**
 * 强正面反馈：在漫游中点亮“喜欢” → 歌手权重 +3，并写入高优种子库
 */
export async function recordRoamFavoriteBoost(track) {
  if (!track) return;
  try {
    const prefs = ensurePrefsShape(await loadRoamPrefs());
    const artist = getPrimaryArtist(track.artist);
    if (artist) {
      prefs.artists[artist] = Math.min(50, (prefs.artists[artist] || 0) + 3);
      prefs.artists = pruneArtistsMap(prefs.artists);
    }
    const songId = String(track.songId || track.id || '').replace(/^online_/, '');
    if (songId && /^\d+$/.test(songId)) {
      const seedObj = { songId, name: track.name || '', artist: track.artist || '' };
      prefs.likedSongs = [
        seedObj,
        ...prefs.likedSongs.filter(s => String(s.songId) !== songId),
      ].slice(0, MAX_LIKED_SEEDS);
    }
    await saveRoamPrefs(prefs);
    logger.info('RoamEngine', 'Favorite boost recorded (+3)', { name: track.name, artist });
  } catch {}
}

/**
 * 负面反馈：起播 10 秒内手动切歌 → 歌手权重 -1，写入近期不推荐池
 */
export async function recordRoamSkipPenalty(track) {
  if (!track) return;
  try {
    const prefs = ensurePrefsShape(await loadRoamPrefs());
    const artist = getPrimaryArtist(track.artist);
    if (artist) {
      prefs.artists[artist] = Math.max(-10, (prefs.artists[artist] || 0) - 1);
      prefs.artists = pruneArtistsMap(prefs.artists);
    }
    const keys = getSongDedupKeys(track);
    prefs.dislikedIds = pushLru(prefs.dislikedIds, keys, MAX_DISLIKED_IDS);
    prefs.recentHistory = pushLru(prefs.recentHistory, keys, MAX_RECENT_HISTORY);
    await saveRoamPrefs(prefs);
    logger.info('RoamEngine', 'Skip penalty recorded (-1)', { name: track.name, artist });
  } catch {}
}

export async function resetAllRoamPrefs() {
  await clearRoamPrefs();
}

// =====================================================================
// 核心推荐管道：动态种子 -> 7:2:1 多路并发召回 -> 双级去重 -> 混排多样性控制
// =====================================================================

/**
 * 从用户收藏、自建歌单与历史偏好中提取高质量种子
 */
function extractSeeds(favorites = [], customPlaylists = [], prefs) {
  // 1. 汇集用户所有在线曲目（我喜欢的 + 自建歌单）
  const libraryOnline = [];
  const seenLib = new Set();

  const collectTrack = (t, weight = 1) => {
    if (!t || (t.type !== 'online' && !t.songId)) return;
    const shape = ensureRoamTrackShape(t);
    const idKey = `id:${shape.songId}`;
    if (!shape.songId || seenLib.has(idKey)) return;
    seenLib.add(idKey);
    libraryOnline.push({ ...shape, _seedWeight: weight });
  };

  for (const f of favorites) collectTrack(f, 2);
  for (const pl of customPlaylists) {
    if (Array.isArray(pl?.tracks)) {
      for (const t of pl.tracks) collectTrack(t, 1);
    }
  }

  // 2. 提取可用于网易云 simiSong/simiPlaylist 的纯数字网易云种子 ID
  const neteaseSeeds = [];
  const seenSeedIds = new Set();

  // 优先纳入漫游中刚点过红心的强种子
  for (const ls of (prefs.likedSongs || [])) {
    if (ls.songId && /^\d+$/.test(String(ls.songId)) && !seenSeedIds.has(String(ls.songId))) {
      seenSeedIds.add(String(ls.songId));
      neteaseSeeds.push({ songId: String(ls.songId), name: ls.name, artist: ls.artist, weight: 3 });
    }
  }

  for (const t of libraryOnline) {
    const isNetease = (!t._platform || t._platform === 'netease') && /^\d+$/.test(String(t.songId));
    if (isNetease && !seenSeedIds.has(String(t.songId))) {
      seenSeedIds.add(String(t.songId));
      neteaseSeeds.push({ songId: String(t.songId), name: t.name, artist: t.artist, weight: t._seedWeight });
    }
  }

  // 3. 汇总高权重歌手（曲库歌手频次 + 漫游行为打分，过滤负分歌手）
  const artistWeightMap = new Map();
  for (const t of libraryOnline) {
    const a = getPrimaryArtist(t.artist);
    if (a) artistWeightMap.set(a, (artistWeightMap.get(a) || 0) + t._seedWeight);
  }
  for (const [a, score] of Object.entries(prefs.artists || {})) {
    if (!a) continue;
    artistWeightMap.set(a, (artistWeightMap.get(a) || 0) + score);
  }

  const positiveArtists = Array.from(artistWeightMap.entries())
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name);

  const negativeArtists = new Set(
    Object.entries(prefs.artists || {})
      .filter(([, score]) => score <= -2)
      .map(([name]) => name)
  );

  return {
    libraryOnline,
    pickedNeteaseSeeds: pickRandom(neteaseSeeds, 4),
    pickedArtists: pickRandom(positiveArtists.slice(0, 20), 2),
    negativeArtists,
  };
}

/**
 * 过滤、去重并尽量避开纯 VIP 与负面歌手
 */
function filterAndDedup(candidates, blockedKeys, negativeArtists, allowVip = false) {
  const result = [];
  const localSeen = new Set();

  for (const raw of candidates) {
    if (!raw) continue;
    const track = ensureRoamTrackShape(raw);
    if (isJunkTrack(track)) continue;
    if (!allowVip && isPureVipTrack(track)) continue;

    const artist = getPrimaryArtist(track.artist);
    if (artist && negativeArtists.has(artist)) continue;

    const keys = getSongDedupKeys(track);
    if (keys.length === 0) continue;
    if (keys.some(k => blockedKeys.has(k) || localSeen.has(k))) continue;

    keys.forEach(k => localSeen.add(k));
    result.push(track);
  }
  return result;
}

/**
 * 防止相邻两首歌来自同一个歌手，提升听感多样性
 */
function spreadArtists(tracks) {
  const pool = [...tracks];
  const arranged = [];
  while (pool.length > 0) {
    const lastArtist = arranged.length > 0 ? getPrimaryArtist(arranged[arranged.length - 1].artist) : '';
    let pickIdx = pool.findIndex(t => {
      const a = getPrimaryArtist(t.artist);
      return !lastArtist || !a || a !== lastArtist;
    });
    if (pickIdx < 0) pickIdx = 0;
    arranged.push(pool.splice(pickIdx, 1)[0]);
  }
  return arranged;
}

/**
 * 生成一批智能漫游歌曲（默认 25 首）
 *
 * @param {object} options
 * @param {Array} options.favorites - 用户「我喜欢的」列表
 * @param {Array} options.customPlaylists - 用户自建歌单列表
 * @param {Array} options.existingTracks - 当前漫游队列中已有的歌曲（用于无限续流防重）
 * @param {number} options.batchSize - 本批期望数量（默认 25）
 * @returns {Promise<Array>}
 */
export async function generateRoamBatch({
  favorites = [],
  customPlaylists = [],
  existingTracks = [],
  batchSize = 25,
} = {}) {
  const t0 = Date.now();
  const prefs = ensurePrefsShape(await loadRoamPrefs());
  const { libraryOnline, pickedNeteaseSeeds, pickedArtists, negativeArtists } = extractSeeds(
    favorites,
    customPlaylists,
    prefs
  );

  // 构建全局屏蔽键集合（当前队列已有 + 最近 300 首历史 + 秒切不推荐池）
  const existingQueueKeys = new Set();
  for (const t of existingTracks) {
    getSongDedupKeys(t).forEach(k => existingQueueKeys.add(k));
  }

  const strictBlocked = new Set([
    ...existingQueueKeys,
    ...(prefs.recentHistory || []),
    ...(prefs.dislikedIds || []),
  ]);

  const hasUserLibrary = pickedNeteaseSeeds.length > 0 || pickedArtists.length > 0;
  logger.info('RoamEngine', 'generateRoamBatch start', {
    hasUserLibrary,
    seedCount: pickedNeteaseSeeds.length,
    artistSeeds: pickedArtists,
    historySize: prefs.recentHistory.length,
    dislikedSize: prefs.dislikedIds.length,
  });

  // =================================================================
  // 并发多路召回（70% 相似深度 + 20% 曲库唤醒 + 10% 破圈探索）
  // =================================================================
  const similarRaw = [];
  const exploreRaw = [];

  const tasks = [];

  // 通道 A：单曲相似歌曲 (simiSong) —— 最精准的协同过滤
  for (const seed of pickedNeteaseSeeds) {
    tasks.push(
      neteaseSimiSongs(seed.songId, 15)
        .then(list => { similarRaw.push(...list); })
        .catch(() => {})
    );
  }

  // 通道 B：同好相似歌单深挖 (simiPlaylist -> playlist tracks)
  const playlistSeedSongs = pickedNeteaseSeeds.slice(0, 2);
  for (const seed of playlistSeedSongs) {
    tasks.push(
      neteaseSimiPlaylists(seed.songId, 4)
        .then(async playlists => {
          const chosen = pickRandom(playlists, 1)[0];
          if (chosen && chosen.id) {
            const tracks = await neteasePlaylistTracks(chosen.id, 60);
            similarRaw.push(...pickRandom(tracks, 18));
          }
        })
        .catch(() => {})
    );
  }

  // 通道 C：偏好歌手代表作补充
  for (const artist of pickedArtists) {
    tasks.push(
      neteaseSearch(artist, 0, 15)
        .then(list => { similarRaw.push(...pickRandom(list, 8)); })
        .catch(() => {})
    );
  }

  // 通道 D：破圈探索（新歌推荐 + 高质量精选歌单）
  tasks.push(
    neteasePersonalizedNewsongs(25)
      .then(list => { exploreRaw.push(...list); })
      .catch(() => {})
  );

  // 冷启动或丰富探索池：从高质量精选歌单随机抽 1~2 个深挖
  tasks.push(
    neteaseHighQualityPlaylists(15)
      .then(async playlists => {
        const pickCount = hasUserLibrary ? 1 : 2;
        const chosenList = pickRandom(playlists, pickCount);
        await Promise.all(
          chosenList.map(async pl => {
            const tracks = await neteasePlaylistTracks(pl.id, 60);
            exploreRaw.push(...pickRandom(tracks, 20));
          })
        );
      })
      .catch(() => {})
  );

  await Promise.all(tasks);

  // 若外网波动导致上述召回均为空，兜底深水榜单（已剔除前15首头部热歌）
  if (similarRaw.length + exploreRaw.length < 10) {
    const fallback = await neteaseShuffleSongs();
    exploreRaw.push(...fallback);
  }

  // =================================================================
  // 双级去重与 7 : 2 : 1 黄金配比混排
  // =================================================================
  // 目标配额
  const targetRediscovery = libraryOnline.length >= 5 ? Math.max(2, Math.round(batchSize * 0.2)) : 0;
  const targetExplore = Math.max(2, Math.round(batchSize * 0.1));
  const targetSimilar = Math.max(1, batchSize - targetRediscovery - targetExplore);

  // 1) 过滤相似桶（70%）
  let similarPool = shuffleArray(filterAndDedup(similarRaw, strictBlocked, negativeArtists, false));
  // 2) 过滤探索桶（10%）
  let explorePool = shuffleArray(filterAndDedup(exploreRaw, strictBlocked, negativeArtists, false));
  // 3) 曲库唤醒桶（20%，仅排除当前漫游队列与最近 30 首刚播过的，确保能唤起老歌）
  const recentShortBlocked = new Set([
    ...existingQueueKeys,
    ...(prefs.recentHistory || []).slice(-30),
  ]);
  let rediscoveryPool = shuffleArray(
    filterAndDedup(libraryOnline, recentShortBlocked, negativeArtists, true)
  );

  // 若严格过滤后候选不足，逐级放宽（先放宽 VIP 过滤，再放宽较早的历史记录）
  if (similarPool.length + explorePool.length < batchSize) {
    const relaxedBlocked = new Set([
      ...existingQueueKeys,
      ...(prefs.recentHistory || []).slice(-60),
      ...(prefs.dislikedIds || []),
    ]);
    if (similarPool.length < targetSimilar) {
      similarPool = shuffleArray(filterAndDedup(similarRaw, relaxedBlocked, negativeArtists, true));
    }
    if (explorePool.length < targetExplore) {
      explorePool = shuffleArray(filterAndDedup(exploreRaw, relaxedBlocked, negativeArtists, true));
    }
  }

  // 按配额抽取并确保三桶之间互不重复
  const finalSelected = [];
  const finalKeys = new Set([...existingQueueKeys]);

  const takeFromPool = (pool, limit, tag) => {
    let taken = 0;
    for (const track of pool) {
      if (taken >= limit) break;
      const keys = getSongDedupKeys(track);
      if (keys.some(k => finalKeys.has(k))) continue;
      keys.forEach(k => finalKeys.add(k));
      finalSelected.push({ ...track, _roamChannel: tag });
      taken++;
    }
    return taken;
  };

  const similarTaken = takeFromPool(similarPool, targetSimilar, 'similar');
  const rediscoveryTaken = takeFromPool(rediscoveryPool, targetRediscovery, 'rediscovery');
  const exploreTaken = takeFromPool(explorePool, targetExplore, 'explore');

  // 若某桶不足，用其余桶补齐至 batchSize
  if (finalSelected.length < batchSize) {
    takeFromPool(similarPool, batchSize - finalSelected.length, 'similar');
  }
  if (finalSelected.length < batchSize) {
    takeFromPool(explorePool, batchSize - finalSelected.length, 'explore');
  }
  if (finalSelected.length < batchSize) {
    takeFromPool(rediscoveryPool, batchSize - finalSelected.length, 'rediscovery');
  }

  // 均匀打散并执行歌手防扎堆排列（相邻不连播同一歌手）
  const arranged = spreadArtists(shuffleArray(finalSelected));

  logger.info('RoamEngine', `generateRoamBatch done in ${Date.now() - t0}ms`, {
    total: arranged.length,
    similarTaken,
    rediscoveryTaken,
    exploreTaken,
  });

  return arranged;
}

export default {
  generateRoamBatch,
  recordRoamHistory,
  recordRoamCompleteOrLongListen,
  recordRoamFavoriteBoost,
  recordRoamSkipPenalty,
  resetAllRoamPrefs,
};
