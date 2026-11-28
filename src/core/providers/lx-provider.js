// LX 自定义音源与注册表管理 Provider
// 负责自定义音源脚本解析、注册表持久化（升级至 NeonKV + AsyncStorage 混合引擎）、导入更新及原生快速通道
import { NativeModules } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import crypto from 'crypto-js';
import { fetchText, withTimeout } from '../http/http-client';
import { KEYS, kvGetAsync, kvSetAsync, kvRemoveAsync } from '../storage';
import {
  isSandboxReady,
  waitForSandboxReady,
  getLxMusicUrlWebView,
  getLastLxSourceError,
  clearLastLxSourceError,
} from '../../services/lx-webview-manager';
import logger from '../logger';

// =====================================================================
// 原生层 LX 音源快速直连通道 (内置 5 分钟熔断器 + 单曲失败缓存，避免死接口反复卡顿)
// =====================================================================

const NATIVE_API_CIRCUIT_BREAKER_MS = 5 * 60 * 1000; // 5 分钟熔断冷却
const nativeApiTrippedUntil = new Map(); // apiIndex -> timestamp
const nativeLxFailedSongCache = new Map(); // cacheKey -> timestamp (30s 内同曲不重复请求)

export async function nativeLxMusicUrl(songId, platform = 'netease', quality = 'standard') {
  if (platform !== 'netease') {
    return null;
  }
  const failKey = `${platform}_${songId}`;
  const lastFailAt = nativeLxFailedSongCache.get(failKey);
  if (lastFailAt && (Date.now() - lastFailAt) < 30000) {
    return null;
  }

  const _t0 = Date.now();
  const _log = (label) => logger.info('LxProvider:nativeLx', `+${Date.now() - _t0}ms ${label}`);
  const src = 'netease';
  const brMap = { low: 128, standard: 320, high: 320, lossless: 320 };
  const br = brMap[quality] || 320;
  const apis = [
    `https://music-api.gdstudio.xyz/api.php?types=url&source=${src}&id=${songId}&br=${br}`,
    `https://api.cenguigui.cn/api/netease/music_v1.php?type=json&id=${songId}&level=standard`,
  ];

  const now = Date.now();
  const activeIndices = [];
  for (let i = 0; i < apis.length; i++) {
    const trippedUntil = nativeApiTrippedUntil.get(i) || 0;
    if (now >= trippedUntil) {
      activeIndices.push(i);
    }
  }
  if (activeIndices.length === 0) {
    _log('all native APIs circuit-broken, skip in 0ms');
    return null;
  }

  _log(`start songId=${songId} platform=${platform} quality=${quality} activeApis=${activeIndices.length}`);

  for (const i of activeIndices) {
    const apiUrl = apis[i];
    try {
      _log(`API ${i + 1}/${apis.length} start: ${apiUrl.substring(0, 80)}...`);
      if (!NativeModules.MediaModule || !NativeModules.MediaModule.nativeHttpGet) {
        _log('nativeHttpGet not available');
        break;
      }
      const headers = JSON.stringify({
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Referer': 'https://music.163.com/',
      });
      const responseText = await withTimeout(
        NativeModules.MediaModule.nativeHttpGet(apiUrl, headers),
        2000,
        `nativeLx-api-${i + 1}`
      );
      _log(`API ${i + 1} response: ${responseText ? responseText.substring(0, 120) : 'empty'}`);
      if (!responseText) {
        continue;
      }

      // 检测到 502/503/504 服务端宕机 HTML 页面，立即熔断 5 分钟
      if (/<title>\s*50[234]\b/i.test(responseText) || responseText.includes('Service Temporarily Unavailable')) {
        nativeApiTrippedUntil.set(i, Date.now() + NATIVE_API_CIRCUIT_BREAKER_MS);
        _log(`API ${i + 1} returned 5xx, circuit breaker tripped for 5min`);
        continue;
      }

      let data;
      try {
        data = JSON.parse(responseText);
      } catch {
        continue;
      }

      if (data.url && typeof data.url === 'string' && data.url.startsWith('http')) {
        _log(`API ${i + 1} OK: url found`);
        return data.url;
      }
      if (data.data && data.data.url) {
        _log(`API ${i + 1} OK: data.url found`);
        return data.data.url;
      }
      if (data.musicUrl) {
        _log(`API ${i + 1} OK: musicUrl found`);
        return data.musicUrl;
      }
    } catch (e) {
      _log(`API ${i + 1} error: ${e.message} -> circuit breaker tripped for 5min`);
      nativeApiTrippedUntil.set(i, Date.now() + NATIVE_API_CIRCUIT_BREAKER_MS);
    }
  }

  nativeLxFailedSongCache.set(failKey, Date.now());
  if (nativeLxFailedSongCache.size > 100) {
    const firstKey = nativeLxFailedSongCache.keys().next().value;
    if (firstKey) nativeLxFailedSongCache.delete(firstKey);
  }
  _log('all APIs exhausted, return null');
  return null;
}

// =====================================================================
// 元数据解析与协议处理
// =====================================================================

export function parseMetadata(jsCode) {
  if (jsCode.startsWith('\ufeff')) jsCode = jsCode.slice(1);
  const blockMatch = jsCode.match(/^\/\*[\s\S]+?\*\//);
  if (!blockMatch) return null;

  const blockText = blockMatch[0];
  const meta = { name: '', description: '', version: '', author: '', homepage: '' };
  const limits = { name: 24, description: 36, author: 56, homepage: 1024, version: 36 };

  const lineRegex = /^\s?\*\s?@(\w+)\s+(.+)$/gm;
  let match;
  while ((match = lineRegex.exec(blockText)) !== null) {
    const key = match[1];
    const val = match[2].trim();
    if (key in meta) {
      meta[key] = val.length > limits[key] ? val.slice(0, limits[key]) + '...' : val;
    }
  }

  if (!meta.name) {
    meta.name = `user_api_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
  }
  return meta;
}

export function generateSourceId(jsCode) {
  const hash = crypto.MD5(jsCode).toString();
  return `user_api_${hash.slice(0, 8)}_${Date.now()}`;
}

export function parseLxProtocol(raw) {
  if (raw.startsWith('lx-music://import/url/')) {
    const encoded = raw.slice('lx-music://import/url/'.length);
    try {
      const decoded = decodeURIComponent(encoded);
      if (decoded.startsWith('http')) return decoded;
    } catch {}
    try {
      const decoded = global.atob ? global.atob(encoded) : encoded;
      if (decoded.startsWith('http')) return decoded;
    } catch {}
  }
  return raw;
}

// =====================================================================
// 注册表与脚本代码持久化 (NeonKV 内存+原生极速缓存)
// =====================================================================

export async function loadRegistry() {
  try {
    const json = await kvGetAsync(KEYS.SOURCE_REGISTRY);
    return json ? JSON.parse(json) : [];
  } catch {
    return [];
  }
}

export async function saveRegistry(entries) {
  try {
    await kvSetAsync(KEYS.SOURCE_REGISTRY, JSON.stringify(entries));
  } catch (e) {
    console.error('[LxProvider] saveRegistry error:', e);
  }
}

export async function readSourceCode(sourceId) {
  try {
    return await kvGetAsync(KEYS.SOURCE_CODE_PREFIX + sourceId);
  } catch {
    return null;
  }
}

export async function writeSourceCode(sourceId, code) {
  try {
    await kvSetAsync(KEYS.SOURCE_CODE_PREFIX + sourceId, code);
  } catch (e) {
    console.error('[LxProvider] writeSourceCode error:', e);
  }
}

export async function deleteSourceCode(sourceId) {
  try {
    await kvRemoveAsync(KEYS.SOURCE_CODE_PREFIX + sourceId);
  } catch {}
}

// =====================================================================
// 音源导入 / 删除 / 启用 / 更新
// =====================================================================

export async function importFromUrl(url, onProgress) {
  try {
    onProgress?.('正在解析链接...');
    const realUrl = parseLxProtocol(url.trim());
    if (!realUrl.startsWith('http')) {
      return { success: false, error: '无效的 URL' };
    }

    onProgress?.('正在获取音源脚本...');
    const jsCode = await fetchText(realUrl);

    onProgress?.('正在解析音源信息...');
    const meta = parseMetadata(jsCode);
    if (!meta) return { success: false, error: '无效的音源文件（找不到头部注释块）' };

    onProgress?.('正在注册音源...');
    const srcId = generateSourceId(jsCode);
    const entries = await loadRegistry();
    if (entries.some(e => e.id === srcId)) {
      return { success: false, error: '该音源已存在' };
    }

    await writeSourceCode(srcId, jsCode);

    const entry = {
      id: srcId,
      name: meta.name,
      description: meta.description,
      version: meta.version,
      author: meta.author,
      homepage: meta.homepage,
      origin_url: realUrl,
      enabled: true,
      addedAt: Date.now(),
    };
    entries.push(entry);
    await saveRegistry(entries);
    return { success: true, entry };
  } catch (e) {
    console.error('[LxProvider] importFromUrl error:', e.message);
    return { success: false, error: e.message };
  }
}

export async function importFromFile(onProgress) {
  try {
    const result = await DocumentPicker.getDocumentAsync({
      type: 'application/javascript',
      copyToCacheDirectory: true,
    });
    if (result.canceled || !result.assets || result.assets.length === 0) {
      return { success: false, canceled: true };
    }

    onProgress?.('正在读取文件...');
    const file = result.assets[0];
    const response = await fetch(file.uri);
    const jsCode = await response.text();

    onProgress?.('正在解析音源信息...');
    const meta = parseMetadata(jsCode);
    if (!meta) return { success: false, error: '无效的音源文件（找不到头部注释块）' };

    onProgress?.('正在注册音源...');
    const srcId = generateSourceId(jsCode);
    const entries = await loadRegistry();
    if (entries.some(e => e.id === srcId)) {
      return { success: false, error: '该音源已存在' };
    }

    await writeSourceCode(srcId, jsCode);

    const entry = {
      id: srcId,
      name: meta.name,
      description: meta.description,
      version: meta.version,
      author: meta.author,
      homepage: meta.homepage,
      origin_url: '',
      enabled: true,
      addedAt: Date.now(),
    };
    entries.push(entry);
    await saveRegistry(entries);
    return { success: true, entry };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

export async function deleteSource(sourceId) {
  const entries = await loadRegistry();
  const idx = entries.findIndex(e => e.id === sourceId);
  if (idx >= 0) {
    await deleteSourceCode(sourceId);
    entries.splice(idx, 1);
    await saveRegistry(entries);
    return { success: true };
  }
  return { success: false, error: '音源不存在' };
}

export async function setSourceEnabled(sourceId, enabled) {
  const entries = await loadRegistry();
  const entry = entries.find(e => e.id === sourceId);
  if (entry) {
    entry.enabled = enabled;
    await saveRegistry(entries);
    return { success: true };
  }
  return { success: false, error: '音源不存在' };
}

export async function updateSource(sourceId) {
  try {
    const entries = await loadRegistry();
    const entry = entries.find(e => e.id === sourceId);
    if (!entry) return { success: false, error: '音源不存在' };
    if (!entry.origin_url) return { success: false, error: '该音源不是通过 URL 导入的，无法自动更新' };

    const jsCode = await fetchText(entry.origin_url);
    const meta = parseMetadata(jsCode);
    if (meta) {
      entry.name = meta.name || entry.name;
      entry.description = meta.description || entry.description;
      entry.version = meta.version || entry.version;
      entry.author = meta.author || entry.author;
      entry.homepage = meta.homepage || entry.homepage;
    }
    await writeSourceCode(sourceId, jsCode);
    await saveRegistry(entries);
    return { success: true, entry };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// =====================================================================
// LX 音源多策略智能竞速解析器 (resolveLxPlayUrl)
// =====================================================================

function raceFirstValidUrl(promiseFactories) {
  return new Promise((resolve) => {
    let pending = promiseFactories.length;
    let resolved = false;

    if (pending === 0) {
      resolve(null);
      return;
    }

    promiseFactories.forEach((factory) => {
      Promise.resolve()
        .then(() => factory())
        .then((url) => {
          if (resolved) return;
          if (url && typeof url === 'string' && url.startsWith('http')) {
            resolved = true;
            resolve(url);
          } else {
            pending--;
            if (pending === 0 && !resolved) {
              resolve(null);
            }
          }
        })
        .catch(() => {
          if (resolved) return;
          pending--;
          if (pending === 0 && !resolved) {
            resolve(null);
          }
        });
    });
  });
}

export async function resolveLxPlayUrl(sourceId, songId, platform = 'netease', song = null, quality = 'standard', getOfficialUrl = null, options = {}) {
  const _t0 = Date.now();
  const _log = (label) => logger.info('LxProvider:resolveLxPlayUrl', `+${Date.now() - _t0}ms ${label}`);
  const skipNativeLx = !!options.skipNativeLx;
  const sandboxTimeoutMs = options.sandboxTimeoutMs || 3000;
  try {
    let url = null;

    // 策略 1：网易云原生 API 与 WebView 沙箱智能并发竞速
    if (platform === 'netease') {
      if (isSandboxReady()) {
        if (skipNativeLx) {
          _log('LX: netease sandbox-only (skipNativeLx)');
          try {
            url = await withTimeout(
              getLxMusicUrlWebView(sourceId, songId, '128k', platform, song),
              sandboxTimeoutMs,
              'WebViewSandbox'
            );
          } catch (we) {
            _log(`LX: sandbox failed/timeout: ${we.message}`);
          }
        } else {
          _log('LX: netease detected, race nativeLxMusicUrl and WebView sandbox concurrently');
          url = await raceFirstValidUrl([
            () => nativeLxMusicUrl(songId, platform, quality),
            () => withTimeout(
              getLxMusicUrlWebView(sourceId, songId, '128k', platform, song),
              sandboxTimeoutMs,
              'WebViewSandbox'
            ),
          ]);
          _log(`LX: netease race result: ${url ? 'has url' : 'null'}`);
        }
      } else if (!skipNativeLx) {
        _log('LX: netease detected, sandbox not ready, try nativeLxMusicUrl');
        url = await nativeLxMusicUrl(songId, platform, quality);
        _log(`LX: nativeLxMusicUrl done: ${url ? 'has url' : 'null'}`);
      }
    }

    // 策略 2：非网易云（如 QQ/酷狗/酷我），或网易竞速后仍未获得 URL，沙箱已就绪则走沙箱
    if ((!url || typeof url !== 'string' || !url.startsWith('http')) && isSandboxReady() && platform !== 'netease') {
      _log('LX: sandbox ready, getLxMusicUrlWebView start');
      try {
        url = await withTimeout(
          getLxMusicUrlWebView(sourceId, songId, '128k', platform, song),
          sandboxTimeoutMs,
          'WebViewSandbox'
        );
        _log(`LX: getLxMusicUrlWebView done: ${url ? 'has url' : 'null'}`);
      } catch (we) {
        _log(`LX: getLxMusicUrlWebView failed/timeout: ${we.message}`);
      }
    }

    // 策略 3：若仍未获得 URL，且尚未尝试原生层（仅网易云有效，非网易云跳过）
    if ((!url || typeof url !== 'string' || !url.startsWith('http')) && !skipNativeLx && platform === 'netease' && !isSandboxReady()) {
      url = await nativeLxMusicUrl(songId, platform, quality);
    }

    // 策略 4：若仍未获得 URL，且沙箱尚未就绪（如应用刚启动），等待沙箱启动完成兜底
    if ((!url || typeof url !== 'string' || !url.startsWith('http')) && !isSandboxReady()) {
      _log('LX: waiting for sandbox ready (fallback)');
      const waited = await waitForSandboxReady(3000);
      if (waited) {
        url = await getLxMusicUrlWebView(sourceId, songId, '128k', platform, song);
        _log(`LX: getLxMusicUrlWebView done: ${url ? 'has url' : 'null'}`);
      }
    }

    if (url && typeof url === 'string' && url.startsWith('http')) {
      // 检测 QQ 音乐试听版 URL（RS02 开头，只有 30秒-1分钟）
      if (platform === 'tencent' && url.includes('/RS02') && typeof getOfficialUrl === 'function') {
        _log('LX: QQ music preview URL detected (RS02), fallback to official API');
        const officialUrl = await getOfficialUrl('tencent', songId, song, quality);
        if (officialUrl && officialUrl.url) {
          _log('LX: QQ music official API fallback success');
          return officialUrl;
        }
        _log('LX: QQ music official API fallback also failed');
      } else {
        return { url, isLocal: false };
      }
    }

    _log('LX: all methods failed, return null');
    return null;
  } catch (e) {
    logger.error('LxProvider', 'resolveLxPlayUrl error', e.message);
    return null;
  }
}

function formatConnectivityError(rawErr, anyTimeout) {
  const msg = String(rawErr || '').trim();
  if (msg.includes('停用') || msg.includes('更新')) return '已停用，请更新音源';
  if (msg.includes('Bind must be called') || msg.includes('not a function') || msg.includes('SyntaxError')) return '脚本不兼容';
  if (msg && msg !== 'Error' && msg.length <= 24) return msg;
  return anyTimeout ? '请求超时' : '全部平台不可用';
}

export async function testLxSourceConnectivity(sourceId, timeoutMs = 4000) {
  const t0 = Date.now();
  clearLastLxSourceError(sourceId);
  try {
    if (!isSandboxReady()) {
      const ready = await waitForSandboxReady(3000);
      if (!ready) {
        return { ok: false, latencyMs: Date.now() - t0, reason: '沙箱未就绪', platforms: [] };
      }
    }

    const probes = [
      {
        platform: 'netease',
        label: '网易',
        songId: '1901371647',
        song: { id: '1901371647', songId: '1901371647', name: '孤勇者', artist: '陈奕迅', album: '孤勇者', duration: 256, _platform: 'netease' },
      },
      {
        platform: 'kuwo',
        label: '酷我',
        songId: '433978525',
        song: { id: '433978525', songId: '433978525', name: '旅客', artist: '周深', album: '旅客', duration: 240, _platform: 'kuwo' },
      },
      {
        platform: 'kugou',
        label: '酷狗',
        songId: '983AE12A8168425886405F5A921F99A3|107790041',
        song: { id: '983AE12A8168425886405F5A921F99A3|107790041', songId: '983AE12A8168425886405F5A921F99A3|107790041', name: '旅客', artist: '周深', album: '旅客', duration: 240, _platform: 'kugou' },
      },
      {
        platform: 'tencent',
        label: 'QQ',
        songId: '002cMJ7E2keoIE',
        song: { id: '002cMJ7E2keoIE', songId: '002cMJ7E2keoIE', name: '旅客', artist: '周深', album: '旅客', duration: 240, _platform: 'tencent' },
      },
    ];

    let anyTimeout = false;
    const probeResults = await Promise.all(
      probes.map(async (p) => {
        const pt0 = Date.now();
        try {
          const url = await withTimeout(
            getLxMusicUrlWebView(sourceId, p.songId, '128k', p.platform, p.song),
            timeoutMs,
            `probe-${p.platform}`
          );
          if (url && typeof url === 'string' && url.startsWith('http')) {
            return { platform: p.platform, label: p.label, ok: true, latencyMs: Date.now() - pt0 };
          }
          return { platform: p.platform, label: p.label, ok: false, latencyMs: Date.now() - pt0 };
        } catch (e) {
          if (e && e.message && e.message.toLowerCase().includes('timeout')) {
            anyTimeout = true;
          }
          return { platform: p.platform, label: p.label, ok: false, latencyMs: Date.now() - pt0 };
        }
      })
    );

    const okPlatforms = probeResults.filter(r => r.ok);
    if (okPlatforms.length > 0) {
      const fastest = Math.min(...okPlatforms.map(r => r.latencyMs));
      return {
        ok: true,
        latencyMs: fastest,
        reason: '可用',
        platforms: okPlatforms,
      };
    }

    const lastErr = getLastLxSourceError(sourceId);
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      reason: formatConnectivityError(lastErr, anyTimeout),
      platforms: [],
    };
  } catch (e) {
    const latencyMs = Date.now() - t0;
    const lastErr = getLastLxSourceError(sourceId);
    const isTimeout = e && e.message && e.message.toLowerCase().includes('timeout');
    return {
      ok: false,
      latencyMs,
      reason: formatConnectivityError(lastErr, isTimeout),
      platforms: [],
    };
  }
}

export default {
  nativeLxMusicUrl,
  resolveLxPlayUrl,
  testLxSourceConnectivity,
  parseMetadata,
  generateSourceId,
  parseLxProtocol,
  loadRegistry,
  saveRegistry,
  readSourceCode,
  writeSourceCode,
  deleteSourceCode,
  importFromUrl,
  importFromFile,
  deleteSource,
  setSourceEnabled,
  updateSource,
};
