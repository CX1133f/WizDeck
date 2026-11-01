/* ============================================================================
   12. 本地桥客户端：原生 PPTX 导出 / PPTX 导入
   ----------------------------------------------------------------------------
   浏览器本身只能生成「近似」的 OOXML（05-pptx.js 那套），而 ppt-master 的
   svg_to_pptx 编译器能写出真表格 / 真图表 / 真公式 / 真文本框。那段代码是
   Python，只能由本机的小服务代跑（bridge/serve.mjs）。

   所以这一层只做三件事：
     · 探测桥是否在线（/health）；
     · 导出：当前 deck → 合同 SVG（11-svgexport.js）→ 桥编译 → 下载 .pptx；
     · 导入：.pptx 字节 → 桥转成每页自包含 SVG → 10-svgio.js 落成可编辑元素。

   桥不在线时导出自动落到内置的 05-pptx.js（Ctrl+E），不阻塞单机使用。
   ========================================================================== */
(function (global) {
  'use strict';

  var WD = global.WD = global.WD || {};
  var U = WD.util;
  var B = WD.bridge = WD.bridge || {};

  var DEFAULT_URL = 'http://127.0.0.1:4177';
  var HEALTH_TTL = 15000;
  var state = {
    url: '',
    health: null,
    at: 0,
    inflight: null,
  };

  function toast(msg, kind, ms) {
    if (WD.app && WD.app.toast) WD.app.toast(msg, kind, ms);
  }

  /* ── 地址解析 ────────────────────────────────────────────────────────
     同源优先：由桥托管的页面直接访问 location.origin；
     双击打开的 file:// 页面退回本机默认端口；
     需要换端口时用 ?bridge=http://127.0.0.1:5000 或 localStorage。 */
  function baseUrl() {
    if (state.url) return state.url;
    var explicit = '';
    try { explicit = new URLSearchParams(location.search).get('bridge') || ''; } catch (e) { /* ignore */ }
    if (!explicit) {
      try { explicit = localStorage.getItem('wizdeck.bridgeUrl') || ''; } catch (e) { /* ignore */ }
    }
    if (explicit) return explicit.replace(/\/+$/, '');
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      return location.origin;
    }
    return DEFAULT_URL;
  }

  function setUrl(url) {
    state.url = String(url || '').replace(/\/+$/, '');
    state.health = null;
    state.at = 0;
    try { localStorage.setItem('wizdeck.bridgeUrl', state.url); } catch (e) { /* ignore */ }
  }

  function bridgeError(code, message, extra) {
    var err = new Error(message);
    err.code = code;
    if (extra) Object.keys(extra).forEach(function (k) { err[k] = extra[k]; });
    return err;
  }

  function withTimeout(ms) {
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, ms);
    return { signal: ctl ? ctl.signal : undefined, done: function () { clearTimeout(timer); } };
  }

  async function request(pathname, opts, timeoutMs) {
    var url = baseUrl() + pathname;
    var t = withTimeout(timeoutMs || 30000);
    var res;
    try {
      res = await fetch(url, Object.assign({ cache: 'no-store' }, opts, { signal: t.signal }));
    } catch (e) {
      var aborted = e && (e.name === 'AbortError');
      throw bridgeError(aborted ? 'bridge-timeout' : 'bridge-unreachable',
        aborted ? '本地桥响应超时' : '连接不上本地桥', { url: url, cause: e });
    } finally {
      t.done();
    }
    var text = await res.text();
    var data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON */ }
    if (!res.ok) {
      var detail = (data && (data.detail || data.error)) || text.slice(0, 400) || ('HTTP ' + res.status);
      throw bridgeError((data && data.error) || 'bridge-http', detail, { status: res.status, url: url });
    }
    if (!data) throw bridgeError('bridge-bad-response', '本地桥返回了无法解析的内容', { url: url });
    return data;
  }

  /* ── 健康检查 ──────────────────────────────────────────────────────── */

  async function detect(force) {
    var url = baseUrl();
    if (!force && state.health && state.url === url && Date.now() - state.at < HEALTH_TTL) {
      return state.health;
    }
    if (state.inflight && !force) return state.inflight;
    state.inflight = request('/health', { method: 'GET' }, 4500).then(function (h) {
      state.url = url;
      state.health = h;
      state.at = Date.now();
      syncButton(h);
      return h;
    }).catch(function () {
      state.health = null;
      state.at = Date.now();
      syncButton(null);
      return null;
    }).finally(function () {
      state.inflight = null;
    });
    return state.inflight;
  }

  /* 让顶栏按钮的提示语反映桥的状态，而不是等用户点了才解释 */
  function syncButton(health) {
    if (typeof document === 'undefined') return;
    var btn = document.getElementById('btn-export-native');
    if (!btn) return;
    var ready = !!(health && health.ok && health.features && health.features.compileSvg);
    btn.title = ready
      ? '导出原生 PPTX：真表格 / 真图表 / 真公式（本地桥已连接）'
      : '原生导出需要本地桥：在项目目录运行 node bridge/serve.mjs';
    btn.classList.toggle('is-bridge-off', !ready);
  }

  function available() {
    return !!(state.health && state.health.ok && state.health.features && state.health.features.compileSvg);
  }

  function requireBridge(feature) {
    return detect().then(function (h) {
      if (!h || !h.ok) throw bridgeError('bridge-unreachable', '本地桥没有运行');
      if (feature && h.features && !h.features[feature]) {
        throw bridgeError('bridge-unsupported', '本地桥不支持该功能');
      }
      if (h.python && !h.python.ok) {
        throw bridgeError('python-missing', '本地桥找不到可用的 Python');
      }
      return h;
    });
  }

  /* ── 导出：deck → 原生 PPTX ───────────────────────────────────────── */

  async function exportPptx(opts) {
    opts = opts || {};
    if (!WD.store.model) throw bridgeError('no-model', '还没有可导出的内容');
    var app = WD.app || {};
    var health = await requireBridge('compileSvg');
    if (health.python && health.python.ok === false) {
      throw bridgeError('python-missing', '本地桥没有找到装有 python-pptx 的 Python');
    }

    if (app.busy) app.busy('正在导出原生 PPTX…', '第一步：把每页转换成 ppt-master 合同 SVG');
    var exported;
    try {
      exported = await WD.svgexport.deckToSvgs(WD.store.model, {
        onProgress: function (i, n) {
          if (app.busyUpdate) app.busyUpdate('正在导出原生 PPTX…', '正在转换第 ' + i + ' / ' + n + ' 页');
        },
      });
    } finally {
      if (app.busyDone) app.busyDone();
    }
    if (!exported.slides.length) {
      throw bridgeError('no-slides', '没有可编译的页面');
    }

    var payload = {
      title: U.safeFileName((WD.store.fileName || WD.store.model.title), 'wizdeck'),
      svgs: exported.slides.map(function (s) { return { name: s.name, svg: s.svg }; }),
      nativeObjects: opts.nativeObjects !== false,
      transition: opts.transition || 'none',
      width: U.CANVAS_W || 1920,
      height: U.CANVAS_H || 1080,
    };

    if (app.busy) app.busy('正在编译原生幻灯片…', '真表格 / 真图表 / 真公式，可能需要几秒');
    var result;
    try {
      result = await request('/compile-svg', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }, 240000);
    } finally {
      if (app.busyDone) app.busyDone();
    }

    var bytes = null;
    if (result.pptxBase64) {
      bytes = U.base64ToBytes(result.pptxBase64);
    } else if (result.downloadUrl) {
      var url = baseUrl() + result.downloadUrl;
      var t = withTimeout(60000);
      try {
        var res = await fetch(url, { cache: 'no-store', signal: t.signal });
        if (!res.ok) throw bridgeError('download-failed', '下载编译结果失败（HTTP ' + res.status + '）');
        bytes = new Uint8Array(await res.arrayBuffer());
      } catch (e) {
        if (e && e.code) throw e;
        throw bridgeError('download-failed', '下载编译结果失败', { cause: e });
      } finally {
        t.done();
      }
    }
    if (!bytes || !bytes.length) throw bridgeError('download-empty', '编译结果为空');

    var fileName = result.fileName || (payload.title + '.pptx');
    U.downloadBytes(bytes, fileName,
      'application/vnd.openxmlformats-officedocument.presentationml.presentation');
    var suffix = result.slides ? (' · ' + result.slides + ' 页') : '';
    toast('原生 PPTX 已生成' + suffix + '（' + (bytes.length / 1048576).toFixed(2) + ' MB）', 'ok', 6000);
    return result;
  }

  /* ── 导入：PPTX → 可编辑 deck ─────────────────────────────────────── */

  async function importPptx(file) {
    if (!file) throw bridgeError('no-file', '没有选择文件');
    if (!/\.pptx$/i.test(file.name || '')) {
      throw bridgeError('bad-file', '只支持 .pptx（不支持旧版 .ppt）');
    }
    var app = WD.app || {};
    await requireBridge('decompilePptx');

    if (app.busy) app.busy('正在导入 PPTX…', '读取 OOXML 并还原成每页 SVG');
    var result;
    try {
      result = await request('/decompile-pptx', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        },
        body: file,
      }, 240000);
    } catch (e) {
      if (e && e.code === 'bridge-http' && e.status === 413) {
        throw bridgeError('file-too-large', 'PPTX 体积超出桥的上限');
      }
      throw e;
    } finally {
      if (app.busyDone) app.busyDone();
    }

    var slides = (result.slides || []).map(function (s, i) {
      return {
        name: s.name || ('第 ' + (i + 1) + ' 页'),
        svg: s.svg,
        notes: (result.notes && result.notes[i]) || '',
      };
    });
    if (!slides.length) throw bridgeError('empty-deck', '这份 PPTX 里没有可导入的页面');

    var loaded = WD.svgio.loadSvgs(slides, {
      fileName: file.name,
      title: U.safeFileName(file.name, '导入的演示'),
    });
    var warn = '';
    if (loaded.warnings && loaded.warnings.length) {
      warn = '（' + loaded.warnings.map(function (w) { return w.sample + ' ×' + w.count; }).join('；') + '）';
    }
    toast('已导入 ' + loaded.slides + ' 页 PPTX' + warn, 'ok', 5600);
    return loaded;
  }

  B.baseUrl = baseUrl;
  B.setUrl = setUrl;
  B.detect = detect;
  B.available = available;
  B.exportPptx = exportPptx;
  B.importPptx = importPptx;

  /* 页面载入后静默探一次，让入口按钮能反映「桥在不在」 */
  if (typeof document !== 'undefined') {
    (function () {
      var kick = function () { detect().catch(function () { /* ignore */ }); };
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', kick);
      } else {
        setTimeout(kick, 0);
      }
    })();
  }
})(typeof window !== 'undefined' ? window : globalThis);
