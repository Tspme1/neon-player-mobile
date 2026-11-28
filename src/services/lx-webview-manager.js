// LX 音源 WebView 沙箱管理器
// 在 React Native 中使用隐藏 WebView 执行混淆音源脚本
// 按 sourceId 隔离多音源实例：支持多音源常驻、真并发、零互踩
// 架构:
//   RN 端: 管理 WebView ref、fetch 代理（支持 JSON body / form 编码 / 原生 OkHttp 兜底）、超时控制
//   WebView: 按 sourceId 独立执行音源脚本、精准路由 handler

import { NativeModules } from 'react-native';
import { loadRegistry, readSourceCode } from '../core/providers/lx-provider';
import { patchAntiDebug } from './anti-debug-patch';
import logger from '../core/logger';

// ====== 单例与多音源隔离状态 ======
let _webViewRef = null;
let _ready = false;

const _initedSources = new Set();     // 已初始化完成的 sourceId 集合
const _initPromises = new Map();      // sourceId -> 正在进行中的 Promise<boolean>
const _initResolvers = new Map();     // sourceId -> resolve 函数
const _lastSourceErrors = new Map();  // sourceId -> 最近一次错误消息（供连通性检测透出真实原因）
const _requestCallbacks = {};         // reqId -> resolve 函数
let _callbackId = 0;

export function getLastLxSourceError(sourceId) {
  return _lastSourceErrors.get(sourceId) || '';
}

export function clearLastLxSourceError(sourceId) {
  _lastSourceErrors.delete(sourceId);
}

// 安全序列化为可注入 WebView 的 JS 字面量（避免 \u2028/\u2029 与引号转义破坏脚本）
function safeJsLiteral(val) {
  return JSON.stringify(val ?? null)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

// ====== 注入 CryptoJS 到 WebView (CDN 失败时的备用方案) ======
function _injectCryptoJS() {
  if (!_webViewRef) return;
  const script = `
    if (!window.CryptoJS) {
      window.CryptoJS = {
        MD5: function(s) { return { toString: function() { return s; } }; },
        SHA256: function(s) { return { toString: function() { return s; } }; },
        enc: {
          Utf8: { parse: function(s) { return s; }, stringify: function(s) { return s; } },
          Base64: { parse: function(s) { return s; }, stringify: function(s) { return s; } },
          Hex: { parse: function(s) { return s; }, stringify: function(s) { return s; } },
        },
        AES: {
          encrypt: function(msg, key, opts) { return { ciphertext: msg, toString: function() { return msg; } }; },
          decrypt: function(ct, key, opts) { return { toString: function() { return ct; } }; },
        },
        mode: { CBC: {}, ECB: {}, CTR: {} },
        pad: { Pkcs7: {}, ZeroPadding: {} },
        HmacSHA256: function(msg, key) { return { toString: function() { return msg; } }; },
        HmacMD5: function(msg, key) { return { toString: function() { return msg; } }; },
        lib: { WordArray: { create: function(words, sigBytes) { return { words: words || [], sigBytes: sigBytes || 0 }; } } },
      };
    }
    true;
  `;
  _webViewRef.injectJavaScript(script);
}

// ====== 设置 WebView ref (由 React 组件调用) ======
export function setWebViewRef(ref) {
  _webViewRef = ref;
}

export function isSandboxReady() {
  return _ready;
}

export function waitForSandboxReady(timeoutMs = 8000) {
  if (_ready) return Promise.resolve(true);
  return new Promise((resolve) => {
    const start = Date.now();
    const check = setInterval(() => {
      if (_ready) {
        clearInterval(check);
        resolve(true);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(check);
        resolve(false);
      }
    }, 150);
  });
}

export function isSandboxInited(sourceId) {
  return sourceId ? _initedSources.has(sourceId) : _initedSources.size > 0;
}

// ====== 重置状态（可按单个 sourceId 失效，用于音源更新后热重载） ======
export function resetSandbox(sourceId = null) {
  if (sourceId) {
    _initedSources.delete(sourceId);
    _initPromises.delete(sourceId);
    _initResolvers.delete(sourceId);
    return;
  }
  _initedSources.clear();
  _initPromises.clear();
  _initResolvers.clear();
}

function _finishSourceInit(sourceId, ok) {
  if (ok) {
    _initedSources.add(sourceId);
  }
  const resolver = _initResolvers.get(sourceId);
  if (resolver) {
    _initResolvers.delete(sourceId);
    resolver(ok);
  }
  _initPromises.delete(sourceId);
}

// ====== 处理来自 WebView 的消息 ======
export function handleWebViewMessage(event) {
  let data;
  try {
    data = JSON.parse(event.nativeEvent.data);
  } catch (e) {
    return;
  }

  switch (data.type) {
    case 'ready':
      _ready = true;
      break;

    case 'inited':
      if (data.sourceId) {
        _finishSourceInit(data.sourceId, true);
      }
      break;

    case 'exec_done':
      if (data.sourceId) {
        if (data.inited || data.hasHandler) {
          // 部分脚本同步注册完 request handler 后异步或延迟 send('inited')，若已有 handler 即可立即就绪
          if (data.inited) {
            _finishSourceInit(data.sourceId, true);
          } else {
            setTimeout(() => {
              if (_initResolvers.has(data.sourceId)) {
                _finishSourceInit(data.sourceId, true);
              }
            }, 300);
          }
        } else {
          setTimeout(() => {
            if (_initResolvers.has(data.sourceId)) {
              _finishSourceInit(data.sourceId, _initedSources.has(data.sourceId));
            }
          }, 1500);
        }
      }
      break;

    case 'exec_error':
      logger.warn('LxSandbox', `exec_error [${data.sourceId}]: ${data.error}`);
      if (data.sourceId) {
        _lastSourceErrors.set(data.sourceId, data.error || '脚本执行异常');
        _finishSourceInit(data.sourceId, false);
      }
      break;

    case 'fetch':
      _handleFetchRequest(data);
      break;

    case 'request_result': {
      const cb = _requestCallbacks[data.reqId];
      if (data.error && data.sourceId) {
        _lastSourceErrors.set(data.sourceId, data.error);
      }
      if (cb) {
        cb(data.result);
        delete _requestCallbacks[data.reqId];
      }
      break;
    }

    case 'cryptojs_missing':
      _injectCryptoJS();
      break;

    case 'log':
      if (data.level === 'error') {
        logger.warn('LxSandbox', `[${data.sourceId || 'wv'}] ${data.args}`);
        if (data.sourceId && data.args) {
          const match = String(data.args).match(/:\s*(.+)$/);
          if (match && match[1] && match[1] !== 'Error') {
            _lastSourceErrors.set(data.sourceId, match[1].trim());
          }
        }
      }
      break;
  }
}

// ====== 处理 WebView 发来的 lx.request 网络代理（完整兼容 body 对象 & form 编码） ======
async function _handleFetchRequest(data) {
  const { reqId, url, method, headers, body, form } = data;
  const upperMethod = (method || 'GET').toUpperCase();
  const mergedHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    ...(headers || {}),
  };

  let requestBody = undefined;
  if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
    if (form && typeof form === 'object') {
      const pairs = Object.entries(form).map(
        ([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v == null ? '' : String(v))}`
      );
      requestBody = pairs.join('&');
      if (!Object.keys(mergedHeaders).some(k => k.toLowerCase() === 'content-type')) {
        mergedHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
      }
    } else if (body !== null && body !== undefined) {
      if (typeof body === 'object') {
        requestBody = JSON.stringify(body);
        if (!Object.keys(mergedHeaders).some(k => k.toLowerCase() === 'content-type')) {
          mergedHeaders['Content-Type'] = 'application/json';
        }
      } else {
        requestBody = String(body);
      }
    }
  }

  try {
    const opts = {
      method: upperMethod,
      headers: mergedHeaders,
    };
    if (requestBody !== undefined) opts.body = requestBody;

    const res = await fetch(url, opts);
    const text = await res.text();
    const status = res.status;
    const resHeaders = {};
    res.headers.forEach((v, k) => { resHeaders[k] = v; });

    const script = `window._lxFetchResult(${safeJsLiteral(reqId)}, null, ${safeJsLiteral(text)}, ${status}, ${safeJsLiteral(resHeaders)}); true;`;
    _webViewRef?.injectJavaScript(script);
  } catch (err) {
    // 后台 JS fetch 失败时，GET 请求回退至原生 OkHttp 兜底
    if (upperMethod === 'GET' && !requestBody && NativeModules.MediaModule?.nativeHttpGet) {
      try {
        const text = await NativeModules.MediaModule.nativeHttpGet(url, JSON.stringify(mergedHeaders));
        const script = `window._lxFetchResult(${safeJsLiteral(reqId)}, null, ${safeJsLiteral(text || '')}, 200, {}); true;`;
        _webViewRef?.injectJavaScript(script);
        return;
      } catch {}
    }
    const errMsg = err?.message || String(err);
    const script = `window._lxFetchResult(${safeJsLiteral(reqId)}, ${safeJsLiteral(errMsg)}, null, 500, {}); true;`;
    _webViewRef?.injectJavaScript(script);
  }
}

// ====== 按 sourceId 隔离初始化音源脚本（并发安全，不互踩） ======
export async function initLxSource(sourceId) {
  if (!sourceId) return false;
  if (_initedSources.has(sourceId)) {
    return true;
  }
  if (_initPromises.has(sourceId)) {
    return _initPromises.get(sourceId);
  }
  if (!_webViewRef || !_ready) {
    return false;
  }

  const initPromise = (async () => {
    try {
      const entries = await loadRegistry();
      const entry = entries.find(e => e.id === sourceId);
      if (!entry) {
        logger.warn('LxSandbox', `initLxSource: source not found in registry (${sourceId})`);
        return false;
      }

      const rawCode = await readSourceCode(sourceId);
      if (!rawCode) {
        logger.warn('LxSandbox', `initLxSource: source code missing (${sourceId})`);
        return false;
      }

      const jsCode = patchAntiDebug(rawCode);
      const codeBody = jsCode.replace(/^\/\*[\s\S]*?\*\//, '').trim();

      return await new Promise((resolve) => {
        _initResolvers.set(sourceId, resolve);

        const script = `window._lxExec(${safeJsLiteral(sourceId)}, ${safeJsLiteral(codeBody)}); true;`;
        _webViewRef?.injectJavaScript(script);

        setTimeout(() => {
          if (_initResolvers.has(sourceId)) {
            _finishSourceInit(sourceId, _initedSources.has(sourceId));
          }
        }, 8000);
      });
    } catch (e) {
      logger.warn('LxSandbox', `initLxSource error [${sourceId}]: ${e.message}`);
      _initPromises.delete(sourceId);
      _initResolvers.delete(sourceId);
      return false;
    }
  })();

  _initPromises.set(sourceId, initPromise);
  return initPromise;
}

// ====== 请求音乐 URL ======
export async function getLxMusicUrlWebView(sourceId, songId, quality = '128k', platform = 'netease', song = null) {
  if (!_initedSources.has(sourceId)) {
    const ok = await initLxSource(sourceId);
    if (!ok) return null;
  }

  const lxSourceMap = {
    netease: 'wy',
    tencent: 'tx',
    kuwo: 'kw',
    kugou: 'kg',
    migu: 'mg',
  };
  const lxSource = lxSourceMap[platform] || 'wy';

  const rawStr = String(songId || (song && (song.songId || song.id)) || '');
  const cleanHash = (rawStr.includes('|') ? rawStr.split('|')[0] : rawStr).toUpperCase();
  const cleanRid = rawStr.replace('MUSIC_', '');
  const rawAlbumId = (song && (song.albumId || song.AlbumID)) || (rawStr.includes('|') ? rawStr.split('|')[1] : '') || '';
  const songName = (song && (song.name || song.title)) || '';
  const songArtist = (song && (song.artist || (song.artists && song.artists.map(a => a.name).join(', ')))) || '';

  const musicInfo = {
    id: lxSource === 'kg' ? cleanHash : (lxSource === 'kw' ? cleanRid : rawStr),
    source: lxSource,
    meta: {
      songId: lxSource === 'kw' ? cleanRid : (lxSource === 'kg' ? cleanHash : rawStr),
      albumId: rawAlbumId,
      albumName: (song && (song.album || (song.al && song.al.name))) || '',
    },
    songmid: lxSource === 'kw' ? cleanRid : (lxSource === 'kg' ? cleanHash : rawStr),
    hash: lxSource === 'kg' ? cleanHash : rawStr,
    albumId: rawAlbumId,
    name: songName,
    singer: songArtist,
  };

  // 去重音质列表，避免相同音质重复请求两次
  const qualities = [...new Set([quality, '128k', '320k'])];
  for (const q of qualities) {
    try {
      const url = await _requestViaWebView(sourceId, 'musicUrl', musicInfo, lxSource, q);
      if (url && typeof url === 'string' && url.startsWith('http')) {
        return url;
      }
      if (url && typeof url === 'object' && url.url && String(url.url).startsWith('http')) {
        return url.url;
      }
    } catch {}
  }
  return null;
}

// ====== 校验是否是合法 LRC 歌词文本 ======
function isLrcContent(str) {
  if (!str || typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (/^https?:\/\//i.test(trimmed)) return false;
  if (!/\[\d{1,2}:\d{2}/.test(trimmed)) return false;
  return true;
}

// ====== 请求歌词 (LX 音源) ======
export async function getLxLyricWebView(sourceId, song, platform = 'netease') {
  if (!song) return null;
  const songId = song.songId || song.id || song.songmid || song.hash || '';

  if (!_initedSources.has(sourceId)) {
    const ok = await initLxSource(sourceId);
    if (!ok) return null;
  }

  const lxSourceMap = {
    netease: 'wy',
    tencent: 'tx',
    kuwo: 'kw',
    kugou: 'kg',
    migu: 'mg',
  };
  const lxSource = lxSourceMap[platform] || 'wy';

  try {
    const entries = await loadRegistry();
    const entry = entries.find(e => e.id === sourceId);
    if (entry && entry.sources && entry.sources[lxSource]) {
      const actions = entry.sources[lxSource].actions || [];
      if (actions.length > 0 && !actions.includes('lyric')) {
        return null;
      }
    }
  } catch {}

  const rawStr = String(songId || (song && (song.songId || song.id)) || '');
  const cleanHash = (rawStr.includes('|') ? rawStr.split('|')[0] : rawStr).toUpperCase();
  const cleanRid = rawStr.replace('MUSIC_', '');
  const songName = (song && (song.name || song.title)) || '';
  const songArtist = (song && (song.artist || (song.artists && song.artists.map(a => a.name).join(', ')))) || '';

  const musicInfo = {
    id: lxSource === 'kg' ? cleanHash : (lxSource === 'kw' ? cleanRid : rawStr),
    source: lxSource,
    meta: {
      songId: lxSource === 'kw' ? cleanRid : (lxSource === 'kg' ? cleanHash : rawStr),
      albumId: (song && song.albumId) || '',
      albumName: (song && (song.album || (song.al && song.al.name))) || '',
    },
    songmid: lxSource === 'kw' ? cleanRid : (lxSource === 'kg' ? cleanHash : rawStr),
    hash: lxSource === 'kg' ? cleanHash : rawStr,
    name: songName,
    singer: songArtist,
  };

  try {
    const result = await _requestViaWebView(sourceId, 'lyric', musicInfo, lxSource);
    if (result && typeof result === 'object') {
      const lrc = result.lyric || result.lrc || '';
      const tlyric = result.tlyric || '';
      const rlyric = result.rlyric || '';
      const lxlyric = result.lxlyric || '';
      if (isLrcContent(lrc)) {
        return { lrc, tlyric, rlyric, lxlyric };
      }
    } else if (typeof result === 'string' && isLrcContent(result)) {
      return { lrc: result, tlyric: '' };
    }
  } catch (e) {
    console.error('[LxWebViewManager] getLxLyricWebView error:', e.message);
  }
  return null;
}

// ====== 通过 WebView 按 sourceId 调用指定音源 handler ======
function _requestViaWebView(sourceId, action, musicInfo, source, quality = '128k') {
  return new Promise((resolve) => {
    const reqId = `req_${Date.now()}_${_callbackId++}`;
    _requestCallbacks[reqId] = resolve;

    const infoJson = JSON.stringify({ musicInfo, type: quality });
    const script = `window._lxRequest(${safeJsLiteral(reqId)}, ${safeJsLiteral(sourceId)}, ${safeJsLiteral(action)}, ${safeJsLiteral(source)}, ${safeJsLiteral(infoJson)}); true;`;
    _webViewRef?.injectJavaScript(script);

    setTimeout(() => {
      if (_requestCallbacks[reqId]) {
        _requestCallbacks[reqId](null);
        delete _requestCallbacks[reqId];
      }
    }, 10000);
  });
}

// ====== 清理 ======
export function clearSandbox() {
  resetSandbox();
  _webViewRef = null;
  _ready = false;
}
