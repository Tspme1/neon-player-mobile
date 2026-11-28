// LX 音源 WebView 沙箱 — HTML 内容
// 在 WebView 中执行 jsjiami 混淆脚本, 绕过 Hermes 的 new Function 限制
// 支持按 sourceId 隔离多音源实例，彻底消除音源互踩与只调用 handlers[0] 的缺陷
// fetch 请求通过 postMessage 代理到 RN 端 (避免 CORS)

const CRYPTOJS_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/crypto-js/4.2.0/crypto-js.min.js';
const CRYPTOJS_CDN_BACKUP = 'https://cdn.bootcdn.net/ajax/libs/crypto-js/4.2.0/crypto-js.min.js';

const SANDBOX_HTML = `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<script src="${CRYPTOJS_CDN}"></script>
<script src="${CRYPTOJS_CDN_BACKUP}"></script>
<script>
// CryptoJS 加载检测: 如果两个 CDN 都失败, 通知 RN 端注入
window.addEventListener('load', function() {
  if (!window.CryptoJS) {
    window.ReactNativeWebView.postMessage(JSON.stringify({type:'cryptojs_missing'}));
  }
});
</script>
</head><body><script>
(function() {
  // 按 sourceId 隔离存储每个音源的 handler 与初始化状态
  var _sourceHandlers = {};
  var _sourceInited = {};
  var _fetchCallbacks = {};
  var _fetchCounter = 0;

  function getCryptoJS() {
    return window.CryptoJS || (typeof require === 'function' ? require('crypto-js') : null);
  }

  var baseCrypto = {
    MD5: function(s) { var C = getCryptoJS(); return C ? C.MD5(s).toString() : s; },
    SHA256: function(s) { var C = getCryptoJS(); return C ? C.SHA256(s).toString() : s; },
    createHash: function(alg) {
      return {
        update: function(data) {
          return {
            digest: function(enc) {
              var C = getCryptoJS(); if (!C) return '';
              if (alg === 'md5') return C.MD5(data).toString();
              if (alg === 'sha256') return C.SHA256(data).toString();
              return '';
            }
          };
        }
      };
    },
    createCipheriv: function(mode, key, iv) {
      var C = getCryptoJS();
      var keyStr = typeof key === 'string' ? key : (C ? C.enc.Utf8.parse(key) : key);
      var ivStr = iv ? (typeof iv === 'string' ? iv : (C ? C.enc.Utf8.parse(iv) : iv)) : null;
      return {
        update: function(data) {
          return {
            final: function() {
              if (!C) return '';
              try {
                var wordArray = typeof data === 'string' ? C.enc.Utf8.parse(data) : data;
                if (mode.includes('cbc')) {
                  var enc = C.AES.encrypt(wordArray, keyStr, { iv: ivStr, mode: C.mode.CBC });
                  return C.enc.Base64.parse(enc.toString());
                }
                return C.AES.encrypt(wordArray, keyStr, { mode: C.mode.ECB }).ciphertext;
              } catch(e) { return ''; }
            }
          };
        }
      };
    },
    publicEncrypt: function() { return ''; },
    constants: { RSA_PKCS1_PADDING: 1 },
    randomBytes: function(size) {
      var arr = [];
      for (var i = 0; i < size; i++) arr.push(Math.floor(Math.random() * 256));
      return arr;
    },
  };

  var baseBuffer = {
    from: function(data, enc) {
      if (typeof data === 'string') {
        if (enc === 'base64') { try { return atob(data); } catch(e) { return data; } }
        return data;
      }
      return data;
    },
    isBuffer: function(b) { return typeof b === 'object' && b !== null; },
    concat: function(list) { return list.join(''); },
    alloc: function(size) { return new Array(size).fill(0); },
  };

  var baseRequire = function(mod) {
    if (mod === 'crypto') return baseCrypto;
    if (mod === 'crypto-js') return getCryptoJS() || baseCrypto;
    if (mod === 'events') {
      var EE = function() {};
      EE.prototype.on = function() { return this; };
      EE.prototype.emit = function() { return this; };
      EE.prototype.once = function() { return this; };
      EE.prototype.off = function() { return this; };
      EE.prototype.removeListener = function() { return this; };
      EE.prototype.addListener = function() { return this; };
      EE.EventEmitter = EE; EE.Event = EE;
      return EE;
    }
    if (mod === 'zlib') return { deflate: function() { return ''; }, inflate: function() { return ''; } };
    return {};
  };

  function createIsolatedSandbox(sourceId) {
    var sb = {
      console: {
        log: function() {},
        warn: function() {},
        error: function() {
          try {
            var args = Array.prototype.slice.call(arguments).map(function(a) {
              return typeof a === 'object' ? JSON.stringify(a) : String(a);
            });
            window.ReactNativeWebView.postMessage(JSON.stringify({
              type: 'log', level: 'error', sourceId: sourceId, args: args.join(' ')
            }));
          } catch(e) {}
        },
        info: function() {}, debug: function() {}, group: function() {}, groupEnd: function() {},
        time: function() {}, timeEnd: function() {}, dir: function() {},
      },
      setTimeout: function(fn, ms) { return setTimeout(fn, Math.min(ms || 0, 5000)); },
      clearTimeout: clearTimeout,
      setInterval: function(fn, ms) { return setInterval(fn, ms); },
      clearInterval: clearInterval,
      JSON: JSON, Math: Math,
      parseInt: parseInt, parseFloat: parseFloat, isNaN: isNaN,
      encodeURIComponent: encodeURIComponent, decodeURIComponent: decodeURIComponent,
      Object: Object, Array: Array, String: String, Number: Number,
      Boolean: Boolean, RegExp: RegExp, Error: Error, Promise: Promise,
      Map: Map, Set: Set, Symbol: Symbol,
      atob: atob, btoa: btoa,
      Date: Date,
      crypto: baseCrypto,
      Buffer: baseBuffer,
      require: baseRequire,
      Event: function() {},
    };

    sb.lx = {
      EVENT_NAMES: { inited: 'inited', request: 'request', updateAlert: 'updateAlert', error: 'error' },
      send: function(event, data) {
        if (event === 'inited') {
          _sourceInited[sourceId] = true;
          window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'inited', sourceId: sourceId }));
        }
      },
      on: function(event, callback) {
        if (event === 'request' && typeof callback === 'function') {
          _sourceHandlers[sourceId] = callback;
        }
      },
      request: function(url, options, callback) {
        if (typeof options === 'function') {
          callback = options;
          options = {};
        }
        options = options || {};
        var reqId = 'fetch_' + (++_fetchCounter);
        _fetchCallbacks[reqId] = callback;
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'fetch',
          reqId: reqId,
          sourceId: sourceId,
          url: url,
          method: options.method || 'GET',
          headers: options.headers || {},
          body: options.body !== undefined ? options.body : null,
          form: options.form !== undefined ? options.form : null,
          timeout: options.timeout || 10000,
        }));
        return function cancel() {
          delete _fetchCallbacks[reqId];
        };
      },
      env: 'mobile',
      version: '2.10.0',
      currentScriptInfo: {
        name: sourceId,
        description: '',
        version: '1.0.0',
        author: '',
        homepage: '',
        rawScript: '',
      },
      utils: {
        buffer: {
          from: function(d, enc) { return baseBuffer.from(d, enc); },
          concat: function(list) { return baseBuffer.concat(list); },
          isBuffer: function(b) { return baseBuffer.isBuffer(b); },
          bufToString: function(b, enc) { return typeof b === 'string' ? b : String(b); },
        },
        crypto: baseCrypto,
        zlib: { deflate: function() { return ''; }, inflate: function() { return ''; } },
        MD5: baseCrypto.MD5,
        sha256: baseCrypto.SHA256,
        base64: {
          encode: function(s) { try { return btoa(s); } catch(e) { return ''; } },
          decode: function(s) { try { return atob(s); } catch(e) { return ''; } },
        },
        encryptStr: {
          aes: function(str, key, iv) {
            var C = getCryptoJS(); if (!C) return str;
            try {
              var keyWA = typeof key === 'string' ? C.enc.Utf8.parse(key) : key;
              var ivWA = iv ? (typeof iv === 'string' ? C.enc.Utf8.parse(iv) : iv) : null;
              return C.AES.encrypt(str, keyWA, { iv: ivWA, mode: C.mode.CBC }).toString();
            } catch(e) { return ''; }
          },
          rsa: function() { return ''; },
        },
      },
    };

    sb.globalThis = sb;
    sb.window = sb;
    sb.self = sb;
    return sb;
  }

  // ====== 按 sourceId 隔离执行音源脚本 ======
  window._lxExec = function(sourceId, code) {
    try {
      _sourceHandlers[sourceId] = null;
      _sourceInited[sourceId] = false;
      var sb = createIsolatedSandbox(sourceId);
      var keys = Object.keys(sb);
      var values = keys.map(function(k) { return sb[k]; });
      var fn = new Function(keys, code);
      fn.apply(null, values);
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'exec_done',
        sourceId: sourceId,
        inited: !!_sourceInited[sourceId],
        hasHandler: !!_sourceHandlers[sourceId],
      }));
    } catch(e) {
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'exec_error',
        sourceId: sourceId,
        error: e.message || String(e),
        stack: e.stack ? String(e.stack).slice(0, 400) : '',
      }));
    }
  };

  // ====== 按 sourceId 精准路由调用 handler ======
  window._lxRequest = function(reqId, sourceId, action, source, infoJson) {
    var handler = _sourceHandlers[sourceId];
    if (!handler) {
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'request_result', reqId: reqId, result: null, error: 'no handler for ' + sourceId
      }));
      return;
    }
    var info;
    try { info = JSON.parse(infoJson); } catch(e) { info = {}; }
    try {
      var handlerResult = handler({ source: source, action: action, info: info, requestId: reqId });
      Promise.resolve(handlerResult)
        .then(function(result) {
          var resultStr;
          try { resultStr = JSON.stringify(result); } catch(e) { resultStr = 'null'; }
          window.ReactNativeWebView.postMessage(JSON.stringify({
            type: 'request_result',
            reqId: reqId,
            result: resultStr ? JSON.parse(resultStr) : null,
          }));
        })
        .catch(function(err) {
          var errDetail = err ? (err.message || err.toString() || JSON.stringify(err)) : 'undefined';
          window.ReactNativeWebView.postMessage(JSON.stringify({
            type: 'log', level: 'error', sourceId: sourceId,
            args: '[LX handler error] ' + source + '/' + action + ': ' + errDetail
          }));
          window.ReactNativeWebView.postMessage(JSON.stringify({
            type: 'request_result', reqId: reqId, result: null, error: errDetail
          }));
        });
    } catch(e) {
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'log', level: 'error', sourceId: sourceId,
        args: '[LX handler throw] ' + source + '/' + action + ': ' + (e.message || String(e))
      }));
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'request_result', reqId: reqId, result: null, error: e.message || String(e)
      }));
    }
  };

  // ====== fetch 结果回调 ======
  window._lxFetchResult = function(reqId, error, body, status, headers) {
    var cb = _fetchCallbacks[reqId];
    if (cb) {
      delete _fetchCallbacks[reqId];
      try {
        var parsedBody = body;
        if (typeof body === 'string') {
          try { parsedBody = JSON.parse(body); } catch(e) {}
        }
        cb(error ? new Error(error) : null, {
          body: parsedBody,
          raw: body,
          status: status,
          statusCode: status,
          headers: headers || {},
        });
      } catch(e) {
        cb(e, { body: null, status: 500, statusCode: 500, headers: {} });
      }
    }
  };

  // 标记沙箱就绪
  window.ReactNativeWebView.postMessage(JSON.stringify({type:'ready'}));
})();
</script></body></html>`;

export { SANDBOX_HTML };
