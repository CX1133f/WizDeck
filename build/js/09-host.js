/* ============================================================================
   智演引擎 / WizDeck — 宿主桥（host bridge）

   让「宿主页」能驱动这个引擎，而不是只能把引擎当独立工具用。
   典型宿主：TeacherWiz 的智演引擎工作台（把引擎嵌进 iframe，课件从云端取、
   编辑结果存回云端）。宿主不碰引擎内部状态，只走下面这套协议。

   协议：postMessage，两端都能跨源。
     宿主 → 引擎   { __wizdeck_host: 1, type, payload }
        hello            握手，回一条 ready
        load             载入 HTML / 工程文件  { text, name }
        request-meta     要一份状态摘要
        request-project  要无损工程文本（.wd.html）
        request-html     要重建的纯 HTML（<section class="slide"> 形式）
        set-notes        改某页备注            { index, text }
        export-pptx      触发浏览器下载 PPTX
        present          进入放映 / exit-present 退出放映
        set-panels       收放引擎左右栏        { sidebar?, inspector? }（true = 收起）
        set-zoom        缩放画布              { factor }（倍率：1.15 放大 / 0.87 缩小）
        request-layout   要一份当前布局（面板状态 + 画布缩放比）
     引擎 → 宿主   { __wizdeck: 1, type, payload }
        ready / deck / loaded / change / slide / dirty / notes / exported / error
        deck   = 模型里的文稿换了（载荷是状态摘要）
        loaded = 宿主那条 load 命令的结果（载荷含解析出的页数与方式）
        layout = 布局变了（面板收放 / 画布重新适配），载荷含面板状态与缩放比

   安全：只认来自 parent 窗口、且带正确标记的消息；回包目标源在收到第一条
   宿主消息后钉死为对方的 origin，不裸发 '*'（工程文本不该流向任意窗口）。
   独立打开（不在 iframe 里）时整套桥静默，不影响单机用法。
   ========================================================================== */
(function (global) {
  'use strict';

  var WD = global.WD = global.WD || {};
  var U = WD.util;

  var VERSION = 1;
  var HOST_FLAG = '__wizdeck_host';
  var ENGINE_FLAG = '__wizdeck';

  /* 宿主的 origin：收到第一条宿主消息后钉死，之后回包只发回这个源。 */
  var parentOrigin = '';

  function embedded() {
    try { return !!global.parent && global.parent !== global; } catch (e) { return false; }
  }

  function post(type, payload) {
    if (!embedded()) return;
    var target = parentOrigin || '*';
    try {
      global.parent.postMessage({ __wizdeck: VERSION, type: type, payload: payload === undefined ? null : payload }, target);
    } catch (e) {
      console.warn('[wizdeck] postMessage 失败：', e);
    }
  }

  /* ── 读取模型前的落库 ──────────────────────────────────────────────────
     引擎里的微调（方向键挪 1px）是延迟提交的，当前页 DOM 也可能还没写回模型。
     任何要读模型的动作（存工程 / 导 HTML）都得先把这两件事做掉，
     否则存出去的是旧状态。 */
  function flush() {
    var it = WD.app && WD.app._internal;
    if (!it) return;
    try { if (it.flushNudgeCommit) it.flushNudgeCommit(); } catch (e) { /* ignore */ }
    try { if (it.syncSlideDoc) it.syncSlideDoc(); } catch (e) { /* ignore */ }
  }

  /* ── 单页正文 → 纯 HTML ───────────────────────────────────────────────
     模型里每一页存的是一份自包含文档（<div data-wd-root> 包住这一页）。
     回写给课件记录时要的是 <section class="slide"> 结构 —— 页数口径是数
     <section> 个数，多包一层就会被数成两倍。 */
  function slideInner(docHtml) {
    var doc;
    try {
      doc = new DOMParser().parseFromString(String(docHtml || ''), 'text/html');
    } catch (e) {
      return '';
    }
    var root = doc.querySelector('[data-wd-root]');
    if (!root) return doc.body ? doc.body.innerHTML : '';
    var kids = [];
    for (var i = 0; i < root.children.length; i++) {
      var n = root.children[i];
      if (!n.tagName) continue;
      var tag = n.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style') continue;
      kids.push(n);
    }
    /* 作者原本就用 <section> 包页：解开它，由我们统一包一层 .slide */
    if (kids.length === 1 && kids[0].tagName.toLowerCase() === 'section') return kids[0].innerHTML;
    return root.innerHTML;
  }

  function getHtml() {
    var model = WD.store.model;
    if (!model) return '';
    flush();
    model = WD.store.model;
    var W = U.CANVAS_W || 1920;
    var H = U.CANVAS_H || 1080;
    var sections = model.slides.map(function (s, i) {
      return '<section class="slide" data-wd-index="' + (i + 1) + '"' +
        ' style="position:relative;width:' + W + 'px;height:' + H + 'px;box-sizing:border-box;overflow:hidden;">' +
        slideInner(s.doc || '') + '</section>';
    });
    return '<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="UTF-8">\n' +
      '<title>' + U.escapeHtml(model.title || '未命名演示') + '</title>\n' +
      '<style>\n' + (model.style || '') + '\n</style>\n</head>\n<body>\n' +
      sections.join('\n') +
      '\n</body>\n</html>';
  }

  function getMeta() {
    var model = WD.store.model;
    return {
      title: model ? (model.title || '') : '',
      slideCount: model ? model.slides.length : 0,
      current: WD.store.current,
      dirty: !!WD.store.dirty,
      fileName: WD.store.fileName || '',
      notes: model ? model.slides.map(function (s) { return s.notes || ''; }) : [],
      transitions: model ? model.slides.map(function (s) {
        return s.transition === undefined ? null : s.transition;
      }) : []
    };
  }

  /* 改任意一页的备注：直接改模型里的那一页，不动当前页
     （绕开当前页会引发换页重绘，用户会看到画布闪一下）。 */
  function setNotes(index, text) {
    var model = WD.store.model;
    if (!model) return false;
    var i = Number(index);
    if (!isFinite(i) || i < 0 || i >= model.slides.length) return false;
    var s = model.slides[i];
    var v = String(text === undefined || text === null ? '' : text);
    if (s.notes === v) return true;
    s.notes = v;
    WD.store.commit('修改备注');
    /* 右栏「演讲备注」要跟着刷新，否则宿主改完备注，引擎里显示的还是旧字 ——
       用户转头在引擎里改同一页，就会拿旧字覆盖刚改的内容。 */
    if (i === WD.store.current) {
      var it = WD.app && WD.app._internal;
      if (it && it.updateInspector) {
        try { it.updateInspector(); } catch (e) { /* 刷新失败不影响备注已入库 */ }
      }
    }
    return true;
  }

  var Host = {
    version: VERSION,
    protocol: 'wizdeck',

    /** 宿主能力总览（宿主可以先问一句再决定怎么用） */
    capabilities: ['load', 'meta', 'project', 'html', 'notes', 'pptx', 'present', 'panels', 'zoom'],

    /** 载入一份 HTML 或 WizDeck 工程文件 */
    load: function (text, name) {
      return WD.app.importHtml(String(text || ''), name || '');
    },

    /** 无损工程文本（.wd.html）：动画、切换、备注都在里面，存服务器用这个 */
    getProject: function () {
      if (!WD.store.model) return '';
      flush();
      return WD.parse.serializeProject(WD.store.model);
    },

    /** 重建的纯 HTML（<section class="slide">）：回写课件记录用 */
    getHtml: getHtml,

    /** 状态摘要 */
    getMeta: getMeta,

    /** 改某页备注 */
    setNotes: setNotes,

    /** 触发浏览器下载 PPTX（引擎原生导出，文字是真文本框） */
    exportPptx: function () {
      if (!WD.store.model) { post('error', { message: '还没有可导出的内容' }); return; }
      WD.app.doExportPptx();
      post('exported', { format: 'pptx', title: WD.store.model.title || '' });
    },

    /** 进入 / 退出放映 */
    present: function () {
      var it = WD.app && WD.app._internal;
      if (!it || !it.startPresent) return;
      it.startPresent();
      post('presented', { on: true });
    },
    exitPresent: function () {
      var it = WD.app && WD.app._internal;
      if (!it || !it.stopPresent) return;
      it.stopPresent();
      post('presented', { on: false });
    },

    /* ── 面板与布局 ──────────────────────────────────────────────────────
       宿主把引擎嵌进自己的页面后，引擎的左右栏（缩略图 / 属性栏）会从宿主
       给的宽度里各切走一块，画布于是被压小。宿主要放大画布，就得能收放
       这两块 —— 但不能自己去改引擎的 DOM：面板收放要走引擎自己的
       setPanelCollapsed（它负责起跟随动画，并在动画结束后让画布重新适配），
       所以这里只暴露一个命令，由引擎自己执行。 */
    setPanels: function (state) {
      var it = WD.app && WD.app._internal;
      if (!it || !it.setPanels) return null;
      return it.setPanels(state || {});
    },

    /** 当前布局：左右面板开合状态 + 画布缩放比 */
    getLayout: function () {
      var it = WD.app && WD.app._internal;
      if (it && it.panelState) return it.panelState();
      return { sidebar: true, inspector: true, scale: 0 };
    },

    /** 缩放画布：宿主在自己界面上放「放大 / 缩小」按钮时用。
        factor 是倍率（1.15 放大、1/1.15 缩小），走引擎自己的 zoomBy，
        这样读数与缩放口径跟引擎内部完全一致。 */
    setZoom: function (factor) {
      var it = WD.app && WD.app._internal;
      if (!it || !it.zoomBy) return 0;
      return it.zoomBy(factor);
    },

    isDirty: function () { return !!WD.store.dirty; },
    flush: flush
  };

  WD.host = Host;

  /* 布局变化的持续回报：面板收放是带动画的，动画结束后画布才会落到最终缩放。
     引擎在收敛的那一刻回调一次，宿主据此刷新「画布 NN%」，
     不然宿主只能看到动画中途的中间值。 */
  (function () {
    var it = WD.app && WD.app._internal;
    if (!it || !it.onLayoutChange) return;
    it.onLayoutChange(function (st) { post('layout', st); });
  })();

  /* ── 引擎 → 宿主 ─────────────────────────────────────────────────────── */

  /* 'deck' = 模型里的文稿换了（载入完成 / 换文档），载荷是状态摘要；
     'loaded' = 宿主那条 load 命令的**结果**（含解析出的页数与方式）。
     两者曾用同一个名字，宿主会拿到形状不同的载荷 —— 现在分开。 */
  WD.store.on('loaded', function () { post('deck', getMeta()); });
  WD.store.on('change', function (label) {
    post('change', { label: label || '', dirty: !!WD.store.dirty, current: WD.store.current });
  });
  WD.store.on('slide', function (i) {
    var model = WD.store.model;
    var s = model ? model.slides[i] : null;
    post('slide', { current: i, notes: s ? (s.notes || '') : '', title: s ? (s.title || '') : '' });
  });
  WD.store.on('dirty', function (d) { post('dirty', { dirty: !!d }); });

  /* ── 宿主 → 引擎 ─────────────────────────────────────────────────────── */

  global.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d[HOST_FLAG] !== VERSION) return;
    /* 只认父窗口 —— 别的窗口即使知道协议也拿不到引擎 */
    try { if (ev.source !== global.parent) return; } catch (e) { return; }
    if (!parentOrigin) {
      /* file:// 打开时 origin 是 "null"（不透明来源），不能拿它当 targetOrigin
         —— Chrome 会当成非法目标源抛错。这种场景退回 '*'。 */
      var o = ev.origin;
      parentOrigin = (!o || o === 'null') ? '*' : o;
    }

    var type = d.type;
    var p = d.payload || {};
    switch (type) {
      case 'hello':
        post('ready', { version: VERSION, embedded: true });
        break;
      case 'load':
        Host.load(p.text, p.name).then(function (r) {
          post('loaded', { kind: r && r.kind, slides: r && r.slides, meta: getMeta() });
        }).catch(function (e) {
          post('error', { message: String((e && e.message) || e) });
        });
        break;
      case 'request-meta':
        post('meta', getMeta());
        break;
      case 'request-project':
        post('project', { project: Host.getProject(), meta: getMeta() });
        break;
      case 'request-html':
        post('html', { html: Host.getHtml(), meta: getMeta() });
        break;
      case 'set-notes':
        if (Host.setNotes(p.index, p.text)) post('notes', { index: p.index, text: String(p.text || '') });
        break;
      case 'export-pptx':
        Host.exportPptx();
        break;
      case 'present':
        Host.present();
        break;
      case 'exit-present':
        Host.exitPresent();
        break;
      case 'set-panels':
        Host.setPanels(p);
        /* 面板收放会起一段跟随动画，动画结束后的最终缩放由 layout 事件回报 */
        post('layout', Host.getLayout());
        break;
      case 'set-zoom':
        /* 缩放完立刻回一份布局：宿主顶栏的「画布 NN%」要马上跟上 */
        Host.setZoom(p.factor);
        post('layout', Host.getLayout());
        break;
      case 'request-layout':
        post('layout', Host.getLayout());
        break;
      default:
        break;
    }
  });

  /* 就绪广播：宿主可能先于引擎起来，所以引擎上线时主动报一次，
     宿主也会再发一条 hello，两边谁后到都能对上。 */
  function announceReady() {
    post('ready', { version: VERSION, embedded: embedded() });
  }
  if (document.readyState === 'complete') {
    setTimeout(announceReady, 0);
  } else {
    global.addEventListener('load', function () { setTimeout(announceReady, 0); });
  }

})(typeof window !== 'undefined' ? window : globalThis);
