/* ============================================================================
   智演引擎 / WizDeck — 工作台 UI 与编辑交互
   ========================================================================== */
(function (global) {
  'use strict';

  var WD = global.WD = global.WD || {};
  var U = WD.util;
  var store = WD.store;
  var W = U.CANVAS_W, H = U.CANVAS_H;

  /* 选中元素时浮在画布上的那条工具条已删除（它压住元素内容，5 个键又全有
     等价路径）。选择框与八向手柄仍用 offsetWidth 实测尺寸，不写死常量 —— 
     图标尺寸一改，写死的数字就会和 CSS 对不上。 */

  /* ══════════════════════════════════════════════════════════════════════
     0. 小工具
     ══════════════════════════════════════════════════════════════════════ */

  var $ = U.$, $$ = U.$$, el = U.el;

  /* 轻量诊断日志：只在开启时记录，平时零开销。
     编辑类问题往往「不报错但没生效」，没有日志只能靠猜，成本太高。 */
  var WD_DEBUG = false;
  try {
    WD_DEBUG = !!(global.localStorage && global.localStorage.getItem('wizdeck.debug')) ||
      /[?&]wddebug=1/.test(String(global.location && global.location.search || ''));
  } catch (e) { /* ignore */ }

  /* 嵌入模式（?embed=1）：引擎被站点嵌进自己的页面里。
     站点外壳的颜色由站点自己定，引擎再给一个「切主题」的入口，两层配色就各说各话了 ——
     所以这个模式下撤掉主题按钮（以及右键菜单里的主题项），并把主题值钉在浅色。
     配色统一（强调色换成站点品牌蓝）走 CSS：html[data-embed="1"]，见 styles.css。
     标记由 <head> 里那段小脚本打上（比等这里跑起来更早，首屏不闪）。 */
  var EMBED = false;
  try {
    EMBED = document.documentElement.getAttribute('data-embed') === '1' ||
      /[?&]embed=1/.test(String(global.location && global.location.search || ''));
  } catch (e) { /* ignore */ }
  function wdLog() {
    if (!WD_DEBUG) return;
    var args = Array.prototype.slice.call(arguments);
    global.__wdLog = global.__wdLog || [];
    global.__wdLog.push(args.join(' '));
    if (global.__wdLog.length > 300) global.__wdLog.shift();
  }

  function toast(message, kind, ms) {
    var host = $('toasts');
    if (!host) return;
    var icons = { ok: '✓', warn: '!', error: '✕', info: 'i' };
    var node = el('div', { class: 'toast ' + (kind || 'info') }, [
      el('span', { class: 't-ico', text: icons[kind] || 'i' }),
      el('span', { html: U.escapeHtml(message) })
    ]);
    host.appendChild(node);
    var life = ms || (kind === 'error' ? 6500 : 3200);
    setTimeout(function () {
      node.classList.add('out');
      setTimeout(function () { node.remove(); }, 220);
    }, life);
  }

  var busyCount = 0;
  function busy(title, sub) {
    busyCount++;
    var box = $('busy');
    $('busy-title').textContent = title || '处理中…';
    $('busy-sub').textContent = sub || '';
    box.hidden = false;
  }
  function busyUpdate(title, sub) {
    if (title !== undefined) $('busy-title').textContent = title;
    if (sub !== undefined) $('busy-sub').textContent = sub;
  }
  function busyDone() {
    busyCount = Math.max(0, busyCount - 1);
    if (!busyCount) $('busy').hidden = true;
  }

  var modalOnClose = null;
  function showModal(opts) {
    $('modal-title').textContent = opts.title || '';
    var body = $('modal-body');
    body.innerHTML = opts.html || '';
    var foot = $('modal-foot');
    foot.innerHTML = '';
    (opts.buttons || [{ label: '知道了', primary: true }]).forEach(function (b) {
      foot.appendChild(el('button', {
        class: 'btn' + (b.primary ? ' primary' : ''),
        text: b.label,
        onclick: function () {
          if (b.onClick) b.onClick();
          if (b.keepOpen !== true) hideModal();
        }
      }));
    });
    $('modal-card').classList.toggle('wide', !!opts.wide);
    $('modal').hidden = false;
    modalOnClose = opts.onClose || null;
  }
  function hideModal() {
    $('modal').hidden = true;
    if (modalOnClose) { var f = modalOnClose; modalOnClose = null; f(); }
  }

  /* ══════════════════════════════════════════════════════════════════════
     1. 编辑器状态
     ══════════════════════════════════════════════════════════════════════ */

  var E = {
    stage: null,
    selection: [],
    hover: null,
    editing: null,
    editingBackup: '',
    drag: null,
    toastEls: {}
  };

  function frameDoc() { return E.stage ? E.stage.getDoc() : null; }
  function frameWin() { return E.stage ? E.stage.getWin() : null; }
  function rootEl() {
    var doc = frameDoc();
    return doc ? WD.render.findRoot(doc) : null;
  }
  function selected() { return E.selection.length ? E.selection[0] : null; }
  function isSelected(node) { return E.selection.indexOf(node) >= 0; }

  /* ══════════════════════════════════════════════════════════════════════
     2. 清理编辑器痕迹 + 序列化
     ══════════════════════════════════════════════════════════════════════ */

  var ARTIFACT_ATTRS = ['contenteditable', 'data-wd-sel', 'data-wd-hover', 'data-wd-iso',
    'data-wd-orig-pos', 'data-wd-orig-display', 'data-wd-iso-shell', 'data-wd-editing',
    'spellcheck', 'autocorrect', 'autocapitalize'];

  function cleanupDoc(doc, win) {
    var nodes = doc.querySelectorAll('*');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      ARTIFACT_ATTRS.forEach(function (a) { n.removeAttribute(a); });
      if (n.style) {
        if (n.style.outline && /239|255, 0, 0|#ef/i.test(n.style.outline)) n.style.outline = '';
        n.style.removeProperty('caret-color');
        n.style.removeProperty('user-select');
        n.style.removeProperty('-webkit-user-select');
        n.style.removeProperty('cursor');
      }
      /* 去掉空 style 属性 */
      if (n.getAttribute && n.getAttribute('style') === '') n.removeAttribute('style');
    }
    /* 移除编辑器注入的辅助样式 */
    var holder = doc.querySelector('[data-wd-hold]');
    if (holder && holder.parentNode && !holder.children.length) holder.parentNode.removeChild(holder);
    /* 清掉选区高亮残留 */
    try { if (win && win.getSelection) win.getSelection().removeAllRanges(); } catch (e) { /* ignore */ }
    return doc;
  }

  function serializeSlideDoc() {
    var doc = frameDoc();
    /* 换页时 iframe 正处于 about:blank → 换 srcdoc 的中间态，
       contentDocument 拿得到但 documentElement 还是 null。
       这里必须挡住，否则会抛 "Cannot read properties of null (reading 'cloneNode')"。 */
    if (!doc || !doc.documentElement) return null;
    var clone = doc.documentElement.cloneNode(true);
    cleanupDoc(clone, null);
    var html = '<!DOCTYPE html>\n' + clone.outerHTML;
    return html;
  }

  /* 把当前舞台内容写回模型（不入历史，由调用方决定） */
  function syncSlideDoc() {
    var s = store.slide();
    if (!s) return;
    var html = serializeSlideDoc();
    if (!html) return;
    s.doc = html;
    WD.render.invalidateThumb(s.id);
  }

  /* 提交一次修改（入历史 + 标记脏 + 刷新左栏与缩略图）
     缩略图刷新统一由 renderRail() 内部触发；
     早前这里是 scheduleThumbs() + renderRail() 各触发一次，
     两批异步回调互相作废，反而留下一格格空图。 */
  function commit(label) {
    syncSlideDoc();
    store.commit(label);
    renderRail();
  }

  /* ══════════════════════════════════════════════════════════════════════
     3. 元素选择
     ══════════════════════════════════════════════════════════════════════ */

  function nodeVisible(node, win) {
    if (!U.isElement(node) || U.shouldSkip(node)) return false;
    if (node.hasAttribute('data-wd-iso')) return false;
    var cs;
    try { cs = win.getComputedStyle(node); } catch (e) { return false; }
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    if (parseFloat(cs.opacity) === 0) return false;
    var r = node.getBoundingClientRect();
    return r.width >= 0.8 && r.height >= 0.8;
  }

  function hasBlockChildren(node, win) {
    for (var i = 0; i < node.children.length; i++) {
      var c = node.children[i];
      if (U.shouldSkip(c)) continue;
      var ccs;
      try { ccs = win.getComputedStyle(c); } catch (e) { continue; }
      if (ccs.display === 'none' || ccs.visibility === 'hidden') continue;
      if (!/^(inline|ruby)/.test(ccs.display)) return true;
    }
    return false;
  }

  /* 元素是否自带裸文本（不含子元素里的文字）。
     像 <div class="formula">公式<small>注解</small></div> 这种写法，
     文字与行内子元素同处一行，双击时应当整体进入文字编辑，
     而不是只选到 <small> 那一小块。 */
  function hasOwnText(node) {
    for (var i = 0; i < node.childNodes.length; i++) {
      var n = node.childNodes[i];
      if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim()) return true;
    }
    return false;
  }

  /* 归一化文本，用于比较「文字量」 */
  function normText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function hasOwnPaint(node, win) {
    var cs;
    try { cs = win.getComputedStyle(node); } catch (e) { return false; }
    /* 箭头 / 双箭头的边框盒子本身是透明的（笔画是它里面的 SVG），
       但它显然「有绘制」，所以也要能被点中 —— 不然就是插进去选不动的死元素。 */
    return U.hasOwnPaint(cs) || node.tagName === 'IMG' || node.tagName === 'SVG' ||
      node.tagName === 'CANVAS' || !!(node.querySelector && node.querySelector('svg'));
  }

  /* 纯行内排版标签。它们只是文字的一部分，不是可以单独摆放的对象。
     对它们调用 getBoundingClientRect() 得到的是「所有行盒片段的并集」，
     而且一旦设 position:absolute，left/top 的参照会变成包含块的原点 ——
     实测 <em> 被 pin 之后整体平移了父元素的偏移量 (96, 353)。
     所以除非它自己带绘制（有底色/边框，看起来是个标签块），否则不给选中。 */
  var INLINE_TEXT_TAGS = {
    EM: 1, STRONG: 1, B: 1, I: 1, U: 1, S: 1, SMALL: 1, BIG: 1, MARK: 1, SUB: 1, SUP: 1,
    CODE: 1, KBD: 1, SAMP: 1, VAR: 1, ABBR: 1, CITE: 1, Q: 1, TIME: 1, SPAN: 1, A: 1,
    LABEL: 1, BDI: 1, BDO: 1, RUBY: 1, RT: 1, RP: 1, DEL: 1, INS: 1,
    /* MathML 也按「行内文字片段」处理：<mi><mo><mn> 等不能被当成一个可摆放的元素，
       它们的容器（公式 div / <math> 块）才是真正要选的对象。 */
    MI: 1, MO: 1, MN: 1, MS: 1, MTEXT: 1, MROW: 1, ANNOTATION: 1
  };

  function isInlineTextTag(node, win) {
    /* MathML / SVG 节点的 tagName 是小写（'mi' / 'tspan'），HTML 节点是大写。
       大小写都查，免得「MathML 公式点中 mi 元素」这种事发生。 */
    var tn = node.tagName;
    if (!INLINE_TEXT_TAGS[tn] && !INLINE_TEXT_TAGS[tn.toUpperCase()]) return false;
    if (hasOwnPaint(node, win)) return false;      // 有底色/边框 → 当成小标签块
    if (node.tagName === 'IMG' || node.tagName === 'SVG') return false;
    /* ⚠ 标签名不等于排版身份：flex / grid 会把子项**块化**，
       `<span style="display:inline">` 变成 display:block，
       于是它有了自己的矩形、自己的包含块 —— 那上面说的两个坑（rect 是多行片段的
       并集、absolutize 后 left/top 参照会漂）都不成立了，它就是个正经的排版单元。
       不看 display 就会误杀，实测
         <div class="f" style="display:flex"><span>1</span>×<span>1</span></div>
       这种公式行，点 21 个采样点**全部**返回 null —— 整个元素彻底点不中。
       保留 inline / inline-block / contents 三个值：
       contents 压根没有盒子，inline-block 仍然受上面两个坑影响。 */
    if (win && win.getComputedStyle) {
      var disp = '';
      try { disp = win.getComputedStyle(node).display; } catch (e) { disp = ''; }
      if (disp && disp !== 'inline' && disp !== 'inline-block' && disp !== 'contents') return false;
    }
    return true;
  }

  /* 元素内部有没有「值得单独选中的东西」。
     用来排除那种纯排版用的外层容器：整页 <section> 往往只是包了一堆卡片，
     自身没有底色也没有裸文本，点它等于选中一个 1920×1080 的大空盒子，
     用户会觉得「点哪都选中一大块」。 */
  function hasSelectableContent(node, win, depth) {
    depth = depth || 0;
    if (depth > 4) return false;
    if (hasOwnText(node) || hasOwnPaint(node, win)) return true;
    for (var i = 0; i < node.children.length; i++) {
      var c = node.children[i];
      if (U.shouldSkip(c)) continue;
      if (!nodeVisible(c, win)) continue;
      var ccs;
      try { ccs = win.getComputedStyle(c); } catch (e) { continue; }
      if (ccs.display === 'none' || ccs.visibility === 'hidden') continue;
      if (isInlineTextTag(c, win)) continue;
      if (hasSelectableContent(c, win, depth + 1)) return true;
    }
    return false;
  }

  /* 「整页底板」：这一页自己的包装元素（通常是 .slide / .page / section）。
     它当然有底色，但它不是用户想拖的对象 —— 点在页面空白处却选中一个
     铺满画布的大盒子，会觉得「点哪都选中一大块」。
     页面底色交给右侧「幻灯片属性 → 背景」去改，不靠画布点选。
     画布尺寸用字面量，避免在模块初始化顺序上依赖 WD.util。 */
  function isPageBackdrop(node, win) {
    var root = rootEl();
    if (!root || node.parentNode !== root) return false;
    if (!hasOwnPaint(node, win)) return false;
    var r = node.getBoundingClientRect();
    /* ① 铺满画布：最常见的写法 */
    if (r.width >= 1920 * 0.9 && r.height >= 1080 * 0.9) return true;
    /* ② root 下唯一那个元素，就是解析时烘出来的那一页本身。
        源文档不是 1920×1080 时它并没有铺满画布（比如 1280×720 会缩在左上角），
        只按尺寸判断的话它就变成了「唯一可选对象」——
        实测此时点画布上任何位置都选中整个 section，一碰就被 pin。
        所以这里补一条结构性判断，与页面尺寸无关。 */
    return root.children.length === 1;
  }

  /* 该元素是否值得被选中 */
  function isSelectable(node, win) {
    if (!nodeVisible(node, win)) return false;
    var root = rootEl();
    if (!root || node === root || node === node.ownerDocument.body ||
        node === node.ownerDocument.documentElement) return false;
    if (node.hasAttribute('data-wd-skip')) return false;
    /* 行内文字片段不单独选中，交给它所在的块级容器 */
    if (isInlineTextTag(node, win)) return false;
    /* 整页底板不参与点选 */
    if (isPageBackdrop(node, win)) return false;

    /* 公式是「内容=LaTeX 源」的独立对象：透明底也能点中编辑 */
    if (node.hasAttribute && node.getAttribute('data-wd-added') === 'formula') return true;

    if (!hasBlockChildren(node, win)) {
      /* 叶子：有文字、或者有绘制 */
      if ((node.textContent || '').trim()) return true;
      if (hasOwnPaint(node, win)) return true;
      return false;
    }
    /* 容器：必须**自身**有绘制（卡片、面板、色块）才算一个可摆放的对象。
       只是用来排版的外层壳子不该被选中，否则点在空白处就选中一个大盒子。
       这类壳子里的文字由 pickAt 的文本块回退负责命中。
       ⚠ 但「自身有裸文本」的容器要放行 —— 那不是排版壳子，那段文字就属于它。
       典型是公式行：<div class="f" style="display:flex"><span>1</span>×<span>1</span></div>
       容器自己没有任何底色边框，四个 span 又都被判成行内文字片段，
       两头一挡，这个元素整块点不中（实测 21 个采样点全 null）。
       hasOwnText 会 trim，纯排版壳子（子元素之间的换行缩进）不算。 */
    return hasOwnPaint(node, win) || hasOwnText(node);
  }

  /* 命中点位置上「最内层」的可选元素。
     注意不能只判断「祖先里有可选元素」：整个画布通常是一个带背景色的容器，
     它自身也算可选，于是任何点击都会命中最外层，永远选不到里面的卡片 / 标题。
     必须沿祖先链一路向上，取**最内层**那个。 */
  function deepestSelectable(node, win, stopAt) {
    var best = null, n = node, steps = 0;
    while (n && steps++ < 32) {
      if (n === stopAt) break;
      if (isSelectable(n, win)) best = n;
      n = n.parentElement;
    }
    return best;
  }

  /* 父页 client 坐标 → 帧内坐标 + 命中元素。
     舞台是 1920×1080 的 iframe 套 transform:scale，帧内 pointer 事件的
     clientX/clientY 本来就是帧内坐标（pickAt 的既有约定），只有右键这类
     **发生在父页**的事件才需要这次逆变换：(client - stageRect) / scale。
     缩放比沿用 E.stage.scale —— 与 normalizePoint()、框选桥接处同一套。 */
  function clientToFrame(clientX, clientY) {
    if (!E.stage || !E.stage.el || !E.stage.ready) return null;
    var s = E.stage.scale;
    if (!(s > 0)) return null;
    var r = E.stage.el.getBoundingClientRect();
    var x = (clientX - r.left) / s;
    var y = (clientY - r.top) / s;
    return { x: x, y: y, hit: pickAt(x, y) };
  }

  /* clientToFrame 的逆变换：帧内坐标 → 父页 client 坐标。
     菜单是父页里 position:fixed 的节点，只认父页 client 坐标。 */
  function frameToClient(fx, fy) {
    if (!E.stage || !E.stage.el || !E.stage.ready) return null;
    var r = E.stage.el.getBoundingClientRect();
    return { x: r.left + fx * E.stage.scale, y: r.top + fy * E.stage.scale };
  }

  /* 画布右键的统一收尾：先让选区跟上光标下的元素，再开菜单。
     关键在「跟上」——原来右键不改选区，于是右键另一张卡片后，菜单里的
     「编辑文字 / 删除 / 换图层」全都作用在**上一次选中**的元素上，
     用户看到的是"点了没反应 / 改错了对象"。
     规则：右键空白 → 清空选区（回到页面操作）；右键已选中的元素 → 保持选区
     （多选时对齐/分布仍然可用）；右键别的元素 → 只选它一个。 */
  function openCanvasContextMenu(hit, loc) {
    var keepMulti = !!(hit && isSelected(hit) && E.selection.length > 1);
    if (!hit) clearSelection();
    else if (!isSelected(hit)) setSelection([hit]);
    else refreshOverlay();
    openContextMenu({ x: loc.x, y: loc.y, forceMulti: keepMulti });
  }

  /* 从命中点向上找出最适合选中的元素 */
  function pickAt(x, y) {
    var doc = frameDoc(), win = frameWin();
    if (!doc || !win) return null;
    var hit;
    try { hit = doc.elementFromPoint(x, y); } catch (e) { return null; }
    if (!hit) return null;
    var root = rootEl();
    if (!root || !root.contains(hit)) return null;

    /* ① 首选：命中点上「最内层」的可选元素（卡片、标题、图片本身…） */
    var best = deepestSelectable(hit, win, root);

    /* ② 文本块回退：命中点是排版壳子（无底色的 <section> / 包装 div）时，
       deepestSelectable 找不到任何可选元素，这时要落到该处的文字上。
       判据放宽为「二者在同一条祖先链上」，因为壳子与文字互为祖先/后代都有可能。 */
    var textBlock = null;
    if (hit && !isInlineTextTag(hit, win)) {
      var caret = null;
      if (typeof doc.caretPositionFromPoint === 'function') {
        caret = doc.caretPositionFromPoint(x, y);
      } else if (typeof doc.caretRangeFromPoint === 'function') {
        var cr = doc.caretRangeFromPoint(x, y);
        if (cr) caret = { offsetNode: cr.startContainer };
      }
      if (caret && caret.offsetNode) {
        var tn = caret.offsetNode;
        var host = tn.nodeType === 3 ? tn.parentElement : tn;
        var guard = 0;
        while (host && guard++ < 16) {
          if (isSelectable(host, win) && (host.textContent || '').trim() &&
              !isInlineTextTag(host, win)) { textBlock = host; break; }
          if (host === root) break;
          host = host.parentElement;
        }
      }
    }

    /* 容器 vs 文字块：什么时候该放弃容器、选中里面的文字？
       不能只看「容器有没有底色」—— ppt 页面里到处是带底色的包装层，
       那样会把卡片、色块都让出去，用户就再也点不中卡片了。
       更可靠的信号是**文本量**：
         · 真正的文字元素，自己的文字就是它的全部（h1 的字 === h1 的文字）
         · 包装壳子会包含很多别的元素，文字量远大于该处那一段
       所以：容器的文字量明显多于这里这段文字 → 它是壳子，让位；
       再加上「文字块自身有绘制」这一条（标签块），两种都是明确要让位的情况。
       若容器自带裸文本（公式 + <small>），则必须整体选中。 */
    var blockText = best ? normText(best.textContent) : '';
    var pickText = textBlock ? normText(textBlock.textContent) : '';
    var yieldsToText = !!textBlock && best && best !== textBlock &&
      !(best.contains(textBlock) && hasOwnText(best)) &&
      (pickText.length === 0 || blockText.length > pickText.length * 1.5 + 6);
    var preferText = !!textBlock && (
      !best ||
      (best === textBlock) ||
      yieldsToText ||
      !hasOwnPaint(best, win)
    );
    if (preferText) best = textBlock;
    if (!best) best = textBlock;
    if (!best) return null;

    return best;
  }

  /* ══════════════════════════════════════════════════════════════════════
     4. 选择框绘制
     ══════════════════════════════════════════════════════════════════════ */

  /* 剔除已经不在当前舞台文档里的选区节点。
     撤销 / 重做 / 切页会重建 iframe 文档，旧的选区引用会变成游离节点：
     它们没有几何信息，继续留在 E.selection 里会让选择框错位或消失。 */
  function pruneSelection() {
    var doc = frameDoc();
    if (!doc || !E.selection.length) return;
    var alive = E.selection.filter(function (n) {
      return n && n.ownerDocument === doc && doc.contains(n);
    });
    if (alive.length !== E.selection.length) E.selection = alive;
  }

  /* ══════════════════════════════════════════════════════════════════════
     4. 选择框绘制

     ⚠ 坐标系（这是「编辑框不准」的头号根因，改这里之前务必读完）

     DOM 结构是：
         .stage            ← 宽高 1920×1080，带 transform: scale(zoom)
           iframe#stage-frame
           .guides          ← 在 .stage 内
           .overlay         ← 在 .stage 内
             #frame-box / #marquee

     也就是说 **.overlay 与 .guides 都在被缩放的 .stage 里面**，
     它们自身的 left/top/width/height 用的是「画布坐标」（1920×1080 的空间），
     浏览器最后会替你乘一次 zoom。

     如果这里再手动乘 zoom、再加舞台的屏幕偏移（sr.left / sr.top），
     缩放就被应用了两次：实测 zoom≈55% 时选择框只有正确尺寸的 30%，
     并且整体往右下偏出画布 —— 看起来就是「框和元素对不上」。
     所以本文件里所有写进 .overlay / .guides 的坐标，一律是**画布坐标**。
     ══════════════════════════════════════════════════════════════════════ */

  function refreshOverlay() {
    var box = $('frame-box');
    var label = $('ov-label');

    /* 选区可能指向上一份文档里的节点（撤销 / 重做 / 切页都会重建舞台文档）。
       这种游离节点 getBoundingClientRect() 全是 0，会让选择框缩成一点、
       或者干脆“消失”—— 先剔除掉，再决定是否显示。 */
    pruneSelection();

    if (!E.selection.length || E.editing) {
      box.hidden = true;
      updateStatusSel();
      return;
    }

    /* 编辑框几何来自 visualBox（= 元素自己的盒子）。
       和 pinElement 用同一套测量，所以框、拖动、缩放、检查器数值、
       导出的 PPTX 形状说的是同一个矩形。 */
    var vb = visualBox(E.selection[0]);

    box.hidden = false;
    box.style.left = U.round(vb.x, 2) + 'px';
    box.style.top = U.round(vb.y, 2) + 'px';
    box.style.width = Math.max(1, U.round(vb.w, 2)) + 'px';
    box.style.height = Math.max(1, U.round(vb.h, 2)) + 'px';

    var multi = E.selection.length > 1;
    box.classList.toggle('multi', multi);
    /* 一维线条只保留左右两个手柄：上下的手柄在它身上没有意义，
       露出来只会让人拖了没反应（而且以为拖坏了）。 */
    var dead = multi ? null : WD.elements.deadHandles(E.selection[0]);
    $$('.handle', box).forEach(function (h) {
      var name = (h.className.match(/\bh-([a-z]+)\b/) || [])[1] || '';
      h.style.display = (multi || (dead && dead.indexOf(name) >= 0)) ? 'none' : '';
    });

    label.textContent = multi
      ? ('已选 ' + E.selection.length + ' 个元素')
      : (U.describeElement(E.selection[0]) + '  ' + Math.round(vb.w) + '×' + Math.round(vb.h));

    /* 端点 / 拐点 / 切线 / 顶点手柄：随选中元素的种类切换。
       · 线条族（直线/箭头/曲线/连接线）→ 两个端点；
       · 连接线（肘形，有 bend 无 c1）→ 再多一个拐点手柄；
       · 曲线族（有 c1/c2 三次贝塞尔切线）→ 两端各一个切线手柄 + 指引线；
       · 多边形 → 每个顶点一个可拖手柄。
       位置一律用 toBox：比例点(0~100) × 当前盒子像素 —— 与 beginEndpointDrag
       的 toAbs 同一套换算，斜线 / 曲线端点才会各在其位。 */
    var epStart = box.querySelector('.h-ep-start');
    var epEnd = box.querySelector('.h-ep-end');
    var epBend = box.querySelector('.h-ep-bend');
    var epC1 = box.querySelector('.h-ep-c1');
    var epC2 = box.querySelector('.h-ep-c2');
    var tangentGuide = box.querySelector('.tangent-guide');
    var spoke1 = box.querySelector('.t-spoke-1');
    var spoke2 = box.querySelector('.t-spoke-2');
    var vtxLayer = box.querySelector('.vtx-layer');
    var selNode = E.selection[0];
    var kind = selNode && selNode.getAttribute && selNode.getAttribute('data-wd-added');
    /* 线条家族（直线/箭头/曲线/连接线）：只留端点，把包围盒那圈边框也去掉 ——
       对一个斜着画的细线条来说，一圈矩形边框既挡视线又没意义，拖端点才是它的操作。 */
    box.classList.toggle('box-line',
      !!(selNode && !multi && WD.elements.isLineKind && WD.elements.isLineKind(kind)));

    var toBox = function (p) { return { x: p[0] / 100 * vb.w, y: p[1] / 100 * vb.h }; };
    var place = function (el, p) {
      var s = toBox(p);
      el.style.left = s.x + 'px';
      el.style.top = s.y + 'px';
      return s;
    };
    var hideAll = function () {
      [epStart, epEnd, epBend, epC1, epC2].forEach(function (el) { if (el) el.classList.remove('shown'); });
      if (tangentGuide) tangentGuide.style.display = 'none';
      if (vtxLayer) vtxLayer.innerHTML = '';
    };

    var lp = (selNode && !multi && WD.elements.linePointsOf) ? WD.elements.linePointsOf(selNode) : null;
    if (lp && !multi) {
      place(epStart, lp.p1); epStart.classList.add('shown');
      place(epEnd, lp.p2); epEnd.classList.add('shown');
      /* 肘形连接线才有 bend 且没有切线手柄；曲线族改走 c1/c2，隐藏旧拐点。 */
      if (lp.bend && !lp.c1) {
        place(epBend, lp.bend); epBend.classList.add('shown');
      } else {
        epBend.classList.remove('shown');
      }
      /* 曲线族：两条切线手柄 + 从锚点连到手柄的指引线。 */
      if (lp.c1 && lp.c2 && tangentGuide) {
        var s1 = place(epC1, lp.c1); epC1.classList.add('shown');
        var s2 = place(epC2, lp.c2); epC2.classList.add('shown');
        var a1 = toBox(lp.p1), a2 = toBox(lp.p2);
        tangentGuide.style.display = 'block';
        tangentGuide.setAttribute('width', vb.w);
        tangentGuide.setAttribute('height', vb.h);
        tangentGuide.setAttribute('viewBox', '0 0 ' + vb.w + ' ' + vb.h);
        spoke1.setAttribute('x1', a1.x); spoke1.setAttribute('y1', a1.y);
        spoke1.setAttribute('x2', s1.x); spoke1.setAttribute('y2', s1.y);
        spoke2.setAttribute('x1', a2.x); spoke2.setAttribute('y1', a2.y);
        spoke2.setAttribute('x2', s2.x); spoke2.setAttribute('y2', s2.y);
        epBend.classList.remove('shown');
      } else {
        epC1.classList.remove('shown');
        epC2.classList.remove('shown');
        tangentGuide.style.display = 'none';
      }
      if (vtxLayer) vtxLayer.innerHTML = '';
    } else if (selNode && !multi && kind === 'poly' && WD.elements.verticesOf) {
      /* 多边形：逐顶点手柄。先清掉线条族那排手柄，再按顶点数填 .vtx-layer。 */
      hideAll();
      var verts = WD.elements.verticesOf(selNode);
      for (var vi = 0; vi < verts.length; vi++) {
        var vh = document.createElement('div');
        vh.className = 'handle h-vtx shown';
        vh.setAttribute('data-h', 'vtx-' + vi);
        vh.title = '顶点 ' + (vi + 1);
        place(vh, verts[vi]);
        vtxLayer.appendChild(vh);
      }
    } else {
      hideAll();
    }

    /* 箭头 / 双箭头是「按当前尺寸现算 path」的：拖完手柄、改完填充色、
       撤销重做，都要重画一次。refreshOverlay 恰好是这些时机都会经过的地方。 */
    E.selection.forEach(function (n) { WD.elements.syncLine(n); });

    updateStatusSel();
  }

  function updateStatusSel() {
    var sb = $('sb-sel');
    if (!sb) return;
    if (!E.selection.length) { sb.textContent = '未选中元素'; return; }
    if (E.selection.length > 1) { sb.textContent = '已选 ' + E.selection.length + ' 个元素'; return; }
    var n = E.selection[0];
    sb.textContent = U.elementLabel(n);
  }

  /* ═══ 选中即预览 ═══
     点中一个带入场动画的元素，就直接在画布上给它演一遍，不必再去右栏点「预览」。
     用户判断「这个框到底会不会动、怎么动」，是在**点中它的那一刻**，不是点完预览之后。

     几条必要的约束，少一条就会变成噪音：
     ① 延迟一拍再演（140ms）：框选、多选、图层里连点会连着触发好几次，
        直接播会演成烟花，最后一次把前面的全盖掉。
     ② 拖拽 / 框选过程中不演。
     ③ 只演**单个**选中元素：多选时各元素动画可能本来就不同，一起演没法看。
     ④ 认不出动画的元素直接跳过，不弹提示 —— 大部分元素本来就没有入场动画，
        每点一个都跳一次 toast 是纯粹的骚扰。
     ⑤ 元素尺寸可能为 0（比如刚插入还没布局完），那种情况播了也看不见，跳过。

     ★ 这里演的是**近似**，不是 PPT 里的最终样子：位移按元素尺寸放大、
       时长钳在 400–1200ms，让效果「看得清」优先于「量得准」。
       真正一比一的是放映态与导出的 PPTX。 */
  var autoPreviewTimer = null;
  function scheduleAutoPreview(nodes) {
    if (autoPreviewTimer) { clearTimeout(autoPreviewTimer); autoPreviewTimer = null; }
    var list = nodes || [];
    if (list.length !== 1) return;
    var node = list[0];
    autoPreviewTimer = setTimeout(function () {
      autoPreviewTimer = null;
      if (E.drag) return;
      if (!node || !node.isConnected) return;
      if (E.selection.length !== 1 || E.selection[0] !== node) return;
      var spec;
      try { spec = WD.pptx._internals.animationSpecOf(node); } catch (e) { return; }
      if (!spec) return;
      var w = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
      if (!w || w.width < 2 || w.height < 2) return;
      playPreview(node, spec, 0);
    }, 140);
  }

  function setSelection(nodes) {
    E.selection = (nodes || []).filter(Boolean);
    refreshOverlay();
    updateInspector();
    renderLayers();
    scheduleAutoPreview(E.selection);
  }

  function clearSelection() { setSelection([]); }

  /* ══════════════════════════════════════════════════════════════════════
     3.5 框选（rubber band）
     ══════════════════════════════════════════════════════════════════════ */

  var marqueeState = null;

  function startMarquee(ev) {
    if (E.editing) endTextEdit(true);
    marqueeState = {
      startX: ev.clientX, startY: ev.clientY,
      base: (ev.shiftKey || ev.ctrlKey || ev.metaKey) ? E.selection.slice() : [],
      additive: !!(ev.shiftKey || ev.ctrlKey || ev.metaKey),
      moved: false
    };
    /* 不要动 .stage-canvas 的 pointer-events：父元素一旦变成 none，
       子元素默认行为也跟着变，整个舞台就再也收不到鼠标事件了（踩过这个坑）。
       后续 pointermove / pointerup 由帧内监听转发过来，见 bindFrameEvents。 */
    window.addEventListener('pointermove', onMarqueeMove, true);
    window.addEventListener('pointerup', onMarqueeEnd, true);
    window.addEventListener('pointercancel', onMarqueeEnd, true);
    if (ev.preventDefault) ev.preventDefault();
  }

  /* 从帧内发起框选。
     画布几乎被 iframe 盖满，用户在空白处按下时事件是落在**帧文档**里的，
     父页的 stage-canvas 监听根本收不到 —— 所以必须由帧把起点换算成父页
     坐标后交给这里，框选才可能触发。 */
  function beginMarqueeFromFrame(ev) {
    var sr = E.stage.el.getBoundingClientRect();
    var s = E.stage.scale;
    startMarquee({
      clientX: sr.left + ev.clientX * s,
      clientY: sr.top + ev.clientY * s,
      shiftKey: ev.shiftKey, ctrlKey: ev.ctrlKey, metaKey: ev.metaKey,
      preventDefault: function () { if (ev.preventDefault) ev.preventDefault(); }
    });
  }

  /* 拖动中更新框选矩形。
     起点已经由 startMarquee 换算成父页 client 坐标，
     所以帧内转发过来的事件也必须先换算（见 bindFrameEvents 的转发）。 */
  function onMarqueeMove(ev) {
    var m = marqueeState;
    if (!m) return;
    var dx = ev.clientX - m.startX;
    var dy = ev.clientY - m.startY;
    if (!m.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
    m.moved = true;

    var box = $('marquee');
    var left = Math.min(m.startX, ev.clientX);
    var top = Math.min(m.startY, ev.clientY);
    var w = Math.abs(dx), h = Math.abs(dy);

    /* #marquee 在 .overlay 里，而 .overlay 在带 transform:scale() 的 .stage 内，
       所以写进去的必须是**画布坐标**。事件是父页 client 坐标，先换算。 */
    var sr = E.stage.el.getBoundingClientRect();
    var s = E.stage.scale || 1;
    var cx = (left - sr.left) / s;
    var cy = (top - sr.top) / s;
    var cw = w / s, ch = h / s;

    box.hidden = false;
    box.style.left = U.round(cx, 2) + 'px';
    box.style.top = U.round(cy, 2) + 'px';
    box.style.width = U.round(cw, 2) + 'px';
    box.style.height = U.round(ch, 2) + 'px';

    /* 命中测试直接用上面换算好的画布矩形 */
    m.canvas = { x: cx, y: cy, x2: cx + cw, y2: cy + ch };

    var picked = elementsInRect(m.canvas, ev.altKey);
    setSelection(m.additive ? uniqueNodes(m.base.concat(picked)) : picked);
  }

  function onMarqueeEnd() {
    var m = marqueeState;
    marqueeState = null;
    window.removeEventListener('pointermove', onMarqueeMove, true);
    window.removeEventListener('pointerup', onMarqueeEnd, true);
    window.removeEventListener('pointercancel', onMarqueeEnd, true);
    $('marquee').hidden = true;
    /* 没有真正拖动 → 视为空白处单击，取消选择 */
    if (m && !m.moved && !m.additive) clearSelection();
    refreshOverlay();
  }

  function uniqueNodes(list) {
    var seen = [];
    return list.filter(function (n) {
      if (!n || seen.indexOf(n) >= 0) return false;
      seen.push(n);
      return true;
    });
  }

  /* 与矩形相交的可选元素。
     默认只取画布的直接子元素（也就是「一张幻灯片上的各个块」），
     否则框一大片会把每个后代节点都选中，数量爆炸且没法用。
     按住 Alt 时下钻到任意深度，用于选中容器内部的元素。 */
  function elementsInRect(rect, allowNested) {
    var doc = frameDoc(), win = frameWin();
    var root = rootEl();
    if (!doc || !win || !root) return [];
    var out = [];
    var all = root.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var n = all[i];
      if (U.shouldSkip(n)) continue;
      if (!allowNested && n.parentElement !== root) continue;
      if (!nodeVisible(n, win)) continue;
      if (!isSelectable(n, win)) continue;
      var r = n.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      var intersects = !(r.right < rect.x || r.left > rect.x2 || r.bottom < rect.y || r.top > rect.y2);
      if (!intersects) continue;
      /* 已经收了某个祖先就不再收它的后代 */
      var covered = out.some(function (p) { return p !== n && p.contains(n); });
      if (covered) continue;
      out.push(n);
    }
    return out;
  }

  /* ══════════════════════════════════════════════════════════════════════
     5. 定位固化（把元素变成画布内的绝对定位，便于拖动）

     ⚠ left/top 是相对**包含块**解析的，不是相对根元素。
     包含块 = 最近的「position 不是 static」的祖先（transform / filter 也会）。
     课件里到处都是 `position:relative` 的卡片壳，所以一个元素的包含块
     经常不是 [data-wd-root]。早期这里一律按 root 的偏移写 left/top，
     实测在兜底分页（single-body，根里堆着整篇 body）上：
     17 个元素里 12 个一被 pin 就跳位，div.cell 偏 (120,110)、h3 偏 (240,226) ——
     正好差一个「包含块相对根的偏移」。
     所以所有帧内坐标 ↔ left/top 的换算都必须过 containingBlock()。
     ══════════════════════════════════════════════════════════════════════ */

  /* 元素当前（或即将成为）的包含块基准。
     用于 `画布坐标 → left/top`：
       left = (x - cb.left) / cb.scale + cb.bl
     说明：
       · 绝对定位相对包含块的 **padding box**，而 getBoundingClientRect() 给的是
         border box，所以要把 border 宽度加回去（本地单位，不参与缩放）。
       · 包含块带 `transform: scale()` 时，它的 client 坐标是**已缩放**的，
         而 left/top 要用子元素本地的（未缩放）坐标，所以要先除以缩放比。
         页面整体归一化到画布之后就会走到这条分支，不除就会整份跳位。 */
  function containingBlock(node) {
    var root = rootEl();
    var cb = node.offsetParent || root;
    if (!cb) return { left: 0, top: 0, bl: 0, bt: 0, scale: 1 };
    var b = cb.getBoundingClientRect();
    var bl = 0, bt = 0, scale = 1;
    var win = frameWin();
    if (win && cb !== root) {
      try {
        var cs = win.getComputedStyle(cb);
        bl = parseFloat(cs.borderLeftWidth) || 0;
        bt = parseFloat(cs.borderTopWidth) || 0;
        var m = /matrix\(([^)]+)\)/.exec(cs.transform || '');
        if (m) {
          var p = m[1].split(',').map(parseFloat);
          var mx = Math.sqrt(p[0] * p[0] + p[1] * p[1]);
          if (mx > 0.001) scale = mx;      /* 只处理等比缩放 */
        }
      } catch (e) { /* 拿不到就按 1 处理 */ }
    }
    return { left: b.left, top: b.top, bl: bl, bt: bt, scale: scale };
  }

  /* 画布坐标 → 该元素的 left/top（写入前把 left/top/top/right/bottom 清干净） */
  function applyCanvasPos(node, x, y) {
    var cb = containingBlock(node);
    node.style.left = U.round((x - cb.left) / cb.scale + cb.bl, 2) + 'px';
    node.style.top = U.round((y - cb.top) / cb.scale + cb.bt, 2) + 'px';
  }

  function pinElement(node) {
    if (node.hasAttribute('data-wd-orig-pos')) return;
    var win = frameWin();
    var cs = win.getComputedStyle(node);
    var vp = visualBox(node);
    /* 包含块要在改成 absolute **之前**取：offsetParent 依赖当前的 position */
    var cb = containingBlock(node);

    node.setAttribute('data-wd-orig-pos', cs.position);
    if (cs.position === 'static') node.setAttribute('data-wd-orig-static', '1');

    var st = node.style;
    st.position = 'absolute';
    applyCanvasPos(node, vp.x, vp.y);
    st.right = 'auto';
    st.bottom = 'auto';
    st.margin = '0';

    /* 宽度策略（这是「文本框定位不准」的关键）：
       · 计算宽度是 auto（文字块常见）→ **不要**写 width。
         绝对定位 + 无宽度 = 收缩包裹，文字正好贴在 left 上。
         若强行写死宽度，行盒被撑宽，居中/右对齐的文字会整体平移。
       · 计算宽度是具体值或百分比 → 写死相同的值，保持原样。
       高度同理：auto 时不写，避免多一行空白。 */
    var cw = cs.width || '';
    var ch = cs.height || '';
    if (!/%$/.test(cw) && cw && cw !== 'auto') {
      if (st.width === '' || /%$/.test(st.width)) st.width = U.round(vp.w, 2) + 'px';
    } else {
      st.removeProperty('width');                 // 让它收缩包裹
    }
    if (!/%$/.test(ch) && ch && ch !== 'auto') {
      if (st.height === '' || /%$/.test(st.height)) st.height = U.round(vp.h, 2) + 'px';
    } else {
      st.removeProperty('height');
    }
    st.maxWidth = 'none';
    st.boxSizing = 'border-box';
  }

  /* 编辑框用的几何：元素自己的边框盒（帧内坐标）。

     这里曾经尝试过「块级文字元素改用文字行盒的并集」，理由是 block 元素默认撑满
     整行、框会显得过大。实测下来这条路是错的，已移除，原因有三条：

     1. 判断条件从来没生效过。`getComputedStyle().width` 永远是**解析后**的像素值
        （例如 "1088px"），既不会是 "auto" 也不会是 "50%"，
        所以下面那个分支恒为真，"贴文字"的代码一次都没跑过。
     2. 就算让它生效，也会让系统自相矛盾。选择框用行盒、而 beginDrag 的拖动原点、
        缩放手柄的落点、右侧检查器的 X/Y/宽/高、以及导出到 PPTX 的形状框
        全都按元素盒子算 —— 只有框换成文字行盒，拖动时框就会和指针「错位」，
        拖角时手柄也会脱离内容。
     3. 基准本身也不对。`Range.getClientRects()` 返回的是字体 ascent/descent
        撑出来的行**内**盒，通常比元素的行盒更高（示例课件 h1：行盒 145px、
        字体盒 175px），拿它当「视觉范围」会让框上下都比元素大一截。

     结论：编辑框 = 元素盒子。这样选择框、拖动、缩放、检查器数值、PPTX 形状
     五者共用同一个几何来源，才是真正「准」。
     保留这个函数是为了让「框的几何来源」在全文件里只有一个入口。 */
  function visualBox(node) {
    var r = node.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }

  /* 把元素移到画布坐标 (x, y)。x/y 一律是**画布像素**（相对根元素左上角），
     这里负责换算成该元素包含块坐标系里的 left/top。 */
  function repositionElement(node, x, y) {
    pinElement(node);
    applyCanvasPos(node, x, y);
  }

  /* ══════════════════════════════════════════════════════════════════════
     6. 拖动 / 缩放 / 旋转

     关键：拖动通常从 iframe 内部开始（用户在画布上按住元素），而 iframe 是
     独立文档 —— 在里面派发的 pointermove / pointerup **不会冒泡到父页 window**。
     早期版本只在父 window 上监听，结果 pointerup 永远收不到，拖动无法收尾：
     E.drag 一直是激活状态，连带把键盘微调、Delete、Ctrl+D、Shift 多选全部堵死。

     现在的做法：起始点与后续事件都统一成「点」对象（frame 坐标系下的画布像素），
     并在父 window、iframe 自身、以及帧内 document/window 上都挂监听，
     任何一个来源到达都能正确推进 / 收尾。
     ══════════════════════════════════════════════════════════════════════ */

  /* 把任意来源的指针事件规范化成统一结构（坐标统一到「父页 client 像素」，
     同时给出画布内坐标，方便命中测试与几何计算）。 */
  function normalizePoint(ev) {
    var fromFrame = false;
    var win = frameWin();
    if (win && ev.view === win) fromFrame = true;
    var r = E.stage.el.getBoundingClientRect();
    var cx = ev.clientX;
    var cy = ev.clientY;
    if (fromFrame) {
      /* 帧内坐标（帧视口 == 1920×1080 画布）→ 父页 client 像素 */
      cx = r.left + ev.clientX * E.stage.scale;
      cy = r.top + ev.clientY * E.stage.scale;
    }
    return {
      fromFrame: fromFrame,
      clientX: cx,
      clientY: cy,
      /* 父页 client 像素 → 画布像素 */
      canvasX: (cx - r.left) / E.stage.scale,
      canvasY: (cy - r.top) / E.stage.scale,
      altKey: !!ev.altKey,
      shiftKey: !!ev.shiftKey,
      ctrlKey: !!ev.ctrlKey || !!ev.metaKey,
      target: ev.target,
      raw: ev
    };
  }

  function beginDrag(mode, ev) {
    if (E.editing) endTextEdit(true);
    var win = frameWin();
    if (!win || !E.selection.length) return;

    var s = E.stage.scale;
    /* 这里**不要** pinElement。
       pointerdown 就 pin 的话，一次「点一下不拖」也会把元素改成绝对定位，
       于是它脱离文档流 —— 父级若是 auto 高度就会当场塌掉：
       实测某份课件上连点三下，父容器高度 376 → 222 → 151，一层比一层矮，
       整页排版错乱。pin 推迟到 onDragMove 里真正发生位移时再由
       repositionElement / 缩放分支去做。 */
    var items = E.selection.map(function (node) {
      var r = node.getBoundingClientRect();
      return {
        node: node,
        startX: r.left, startY: r.top, startW: r.width, startH: r.height,
        nodeX: r.left, nodeY: r.top
      };
    });

    var pt = normalizePoint(ev);

    E.drag = {
      mode: mode,
      startPointer: { x: pt.clientX, y: pt.clientY },
      scale: s,
      items: items,
      handle: mode === 'resize' ? ev.target && ev.target.getAttribute
        ? ev.target.getAttribute('data-h') : null : null,
      dirty: false,
      alt: pt.altKey,
      shift: pt.shiftKey,
      duplicated: false,
      originalHtml: null
    };

    $('frame-box').classList.add('dragging');
    attachDragListeners();
    /* 记录「按键按下时指针仍处于按下状态」，供键盘分支判断拖动是否真的还在进行 */
    E.drag.pointerDown = true;
    document.body.style.cursor = dragCursor(mode);
    var fdoc = frameDoc();
    if (fdoc) fdoc.body.style.cursor = dragCursor(mode);
  }

  function dragCursor(mode) {
    if (mode === 'rotate') return 'grabbing';
    if (mode === 'resize') return 'nwse-resize';
    return 'grabbing';
  }

  /* 同时在父页与帧内监听：事件可能来自任意一边 */
  function attachDragListeners() {
    window.addEventListener('pointermove', onDragMove, true);
    window.addEventListener('pointerup', onDragEnd, true);
    window.addEventListener('pointercancel', onDragEnd, true);

    var doc = frameDoc();
    var win = frameWin();
    if (doc) {
      doc.addEventListener('pointermove', onDragMove, true);
      doc.addEventListener('pointerup', onDragEnd, true);
      doc.addEventListener('pointercancel', onDragEnd, true);
    }
    if (win) {
      win.addEventListener('pointerup', onDragEnd, true);
      win.addEventListener('blur', onDragEnd, true);
    }
    /* 兜底：鼠标在窗口外松开 / 焦点丢失时也要收尾，避免 E.drag 卡住 */
    window.addEventListener('blur', onDragEnd, true);
  }

  function detachDragListeners() {
    window.removeEventListener('pointermove', onDragMove, true);
    window.removeEventListener('pointerup', onDragEnd, true);
    window.removeEventListener('pointercancel', onDragEnd, true);
    window.removeEventListener('blur', onDragEnd, true);

    var doc = frameDoc();
    var win = frameWin();
    if (doc) {
      doc.removeEventListener('pointermove', onDragMove, true);
      doc.removeEventListener('pointerup', onDragEnd, true);
      doc.removeEventListener('pointercancel', onDragEnd, true);
    }
    if (win) {
      win.removeEventListener('pointerup', onDragEnd, true);
      win.removeEventListener('blur', onDragEnd, true);
    }
  }

  function onDragMove(ev) {
    var d = E.drag;
    if (!d) return;
    var pt = normalizePoint(ev);
    var dx = (pt.clientX - d.startPointer.x) / d.scale;
    var dy = (pt.clientY - d.startPointer.y) / d.scale;

    if (!d.dirty && (Math.abs(dx) > 0.6 || Math.abs(dy) > 0.6)) d.dirty = true;

    if (d.mode === 'move') {
      /* Alt 拖动 = 复制 */
      if (pt.altKey && !d.duplicated) {
        d.duplicated = true;
        var clones = E.selection.map(function (n) {
          var c = n.cloneNode(true);
          c.removeAttribute('data-wd-orig-pos');
          c.removeAttribute('data-wd-orig-static');
          n.parentNode.insertBefore(c, n.nextSibling);
          return c;
        });
        setSelection(clones);
        d.items = clones.map(function (node) {
          var r = node.getBoundingClientRect();
          pinElement(node);
          return { node: node, startX: r.left, startY: r.top, startW: r.width, startH: r.height };
        });
      }
      /* 吸附：把落点与其它元素 / 画布的边和中心对齐（按住 Alt 临时关闭） */
      var snap = { dx: 0, dy: 0, guides: [] };
      if (!pt.altKey) {
        var mb = {
          x: d.items[0].startX + dx,
          y: d.items[0].startY + dy,
          w: d.items[0].startW,
          h: d.items[0].startH
        };
        snap = computeSnap(E.selection, mb, false);
      }
      var fdx = dx + snap.dx;
      var fdy = dy + snap.dy;
      /* 真正越过阈值才算拖动：手抖一下不该把元素改成绝对定位 */
      if (d.dirty) {
        d.items.forEach(function (it) {
          repositionElement(it.node, it.startX + fdx, it.startY + fdy);
        });
      }
      drawGuides(snap.guides);
    } else if (d.mode === 'resize') {
      var h = d.handle || 'se';
      d.items.forEach(function (it) {
        var nx = it.startX, ny = it.startY, nw = it.startW, nh = it.startH;
        var minW = 6, minH = 6;
        if (h.indexOf('e') >= 0) nw = Math.max(minW, it.startW + dx);
        if (h.indexOf('s') >= 0) nh = Math.max(minH, it.startH + dy);
        if (h.indexOf('w') >= 0) { nw = Math.max(minW, it.startW - dx); nx = it.startX + (it.startW - nw); }
        if (h.indexOf('n') >= 0) { nh = Math.max(minH, it.startH - dy); ny = it.startY + (it.startH - nh); }
        /* ★ 形状约束：圆形锁宽高比，线条锁高度。
           这一步以前根本不存在，于是「拖一下角」能把圆形拖成椭圆、
           能把一条线拖成一块色板 —— 不是用户拖错，是代码里没有这个概念。 */
        var start = { x: it.startX, y: it.startY, w: it.startW, h: it.startH };
        var next = { x: nx, y: ny, w: nw, h: nh };
        WD.elements.applyConstraint(it.node, start, next, h);
        nx = next.x; ny = next.y; nw = next.w; nh = next.h;
        pinElement(it.node);
        it.node.style.width = U.round(nw, 2) + 'px';
        it.node.style.height = U.round(nh, 2) + 'px';
        if (h.indexOf('w') >= 0 || h.indexOf('n') >= 0) repositionElement(it.node, nx, ny);
      });
    } else if (d.mode === 'rotate') {
      d.items.forEach(function (it) {
        var cx = it.startX + it.startW / 2;
        var cy = it.startY + it.startH / 2;
        var angle = Math.atan2(pt.canvasY - cy, pt.canvasX - cx) * 180 / Math.PI + 90;
        if (pt.shiftKey) angle = Math.round(angle / 15) * 15;
        var cur = it.node.style.transform || '';
        var base = cur.replace(/\s*rotate\([^)]*\)/g, '').trim();
        it.node.style.transform = (base ? base + ' ' : '') + 'rotate(' + U.round(angle, 2) + 'deg)';
        it.node.style.transformOrigin = '50% 50%';
        d.dirty = true;
      });
    }

    /* 阻止帧内文字被拖选 */
    if (pt.raw && pt.raw.preventDefault) pt.raw.preventDefault();

    refreshOverlay();
    updateInspectorValues();
  }
  function onDragEnd() {
    var d = E.drag;
    if (!d) { detachDragListeners(); return; }
    E.drag = null;
    detachDragListeners();
    clearGuides();
    document.body.style.cursor = '';
    /* 帧内光标也要复位：拖动时被设成 grabbing，收尾后清掉并按下次悬停重算，
       否则会出现「松手了光标还是抓手」的错觉。 */
    var fdoc = frameDoc();
    if (fdoc) {
      fdoc.body.style.cursor = '';
      E.hover = null;
    }
    $('frame-box').classList.remove('dragging');
    if (d && d.dirty) {
      commit(d.mode === 'resize' ? '调整大小' : d.mode === 'rotate' ? '旋转元素' : '移动元素');
    }
    refreshOverlay();
  }

  /* ══════════════════════════════════════════════════════════════════════
     6.5 对齐参考线与吸附

     拖动时把「被拖元素的边/中心」与「其它元素的边/中心 + 画布中心/边缘」
     比对，接近就吸附并画一条参考线。这是让手排版「看起来是对齐的」
     最关键的一环 —— 没有吸附，用户永远靠眼估。
     ══════════════════════════════════════════════════════════════════════ */

  var SNAP_PX = 6;          /* 吸附阈值（画布像素） */
  var snapState = null;

  function clearGuides() {
    var host = $('guides');
    if (host) host.innerHTML = '';
    snapState = null;
  }

  function guideLine(orient, canvasPos) {
    var host = $('guides');
    if (!host) return;
    /* .guides 与 .overlay 一样挂在带 transform:scale() 的 .stage 内，
       坐标就是画布坐标 —— 这里再乘一次 zoom，参考线就会与吸附到的元素错开。 */
    var px = Math.round(canvasPos);
    var el = document.createElement('div');
    el.className = 'guide ' + (orient === 'v' ? 'v' : 'h');
    if (orient === 'v') el.style.left = px + 'px';
    else el.style.top = px + 'px';
    host.appendChild(el);
  }

  /* 收集所有吸附候选位置（画布坐标） */
  function snapTargets(excludeNodes) {
    var root = rootEl();
    if (!root) return { v: [], h: [] };
    var v = [], h = [];
    /* 画布自身：左右边、水平中心；上下边、垂直中心 */
    v.push(0, W / 2, W);
    h.push(0, H / 2, H);
    var kids = root.children;
    for (var i = 0; i < kids.length; i++) {
      var n = kids[i];
      if (excludeNodes.indexOf(n) >= 0) continue;
      if (U.shouldSkip(n)) continue;
      if (!nodeVisible(n, frameWin())) continue;
      var r = n.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      v.push(r.left, r.left + r.width / 2, r.left + r.width);
      h.push(r.top, r.top + r.height / 2, r.top + r.height);
    }
    return { v: v, h: h };
  }

  /* 给一组被拖元素算吸附偏移。movingBox 是「按当前鼠标位置算出的落点」。
     返回 {dx, dy, guides:[...]}，dx/dy 是需要追加的修正量。 */
  function computeSnap(nodes, movingBox, altKey) {
    if (altKey) return { dx: 0, dy: 0, guides: [] };
    var targets = snapTargets(nodes);
    var guides = [];
    var bestX = null, bestY = null;

    var edgesX = [movingBox.x, movingBox.x + movingBox.w / 2, movingBox.x + movingBox.w];
    var edgesY = [movingBox.y, movingBox.y + movingBox.h / 2, movingBox.y + movingBox.h];

    edgesX.forEach(function (ex) {
      targets.v.forEach(function (tx) {
        var d = tx - ex;
        if (Math.abs(d) <= SNAP_PX && (bestX === null || Math.abs(d) < Math.abs(bestX.d))) {
          bestX = { d: d, at: tx };
        }
      });
    });
    edgesY.forEach(function (ey) {
      targets.h.forEach(function (ty) {
        var d = ty - ey;
        if (Math.abs(d) <= SNAP_PX && (bestY === null || Math.abs(d) < Math.abs(bestY.d))) {
          bestY = { d: d, at: ty };
        }
      });
    });

    if (bestX) guides.push({ orient: 'v', pos: bestX.at });
    if (bestY) guides.push({ orient: 'h', pos: bestY.at });
    return { dx: bestX ? bestX.d : 0, dy: bestY ? bestY.d : 0, guides: guides };
  }

  function drawGuides(guides) {
    var host = $('guides');
    if (!host) return;
    host.innerHTML = '';
    (guides || []).forEach(function (g) { guideLine(g.orient, g.pos); });
  }

  /* ══════════════════════════════════════════════════════════════════════
     6.6 添加元素
     ══════════════════════════════════════════════════════════════════════ */

  var elementSeq = 0;

  function addElement(kind) {
    var root = rootEl();
    if (!root) { toast('请先打开一份 HTML 或新建页面', 'warn'); return null; }
    /* 图片 / 视频要先选文件，直接走各自的入口 */
    if (kind === 'image') { pickImageForElement(); return null; }
    if (kind === 'video') { pickVideoForElement(); return null; }
    /* 表格 / 公式 / 图表各有工厂，规格表里没有它们的静态形状 */
    if (kind === 'table') { openTableDialog(); return null; }
    if (kind === 'formula') { return insertFormula('a^2 + b^2 = c^2'); }
    if (kind === 'latex') { openLatexDialog(); return null; }
    if (kind === 'bar' || kind === 'chartline' || kind === 'pie') { return insertChart(kind); }

    var spec = ELEMENT_SPECS[kind];
    if (!spec) return null;
    var node = frameDoc().createElement(spec.tag);
    node.setAttribute('data-wd-added', kind);
    /* 让新元素可被选中：叶子需要文字或绘制样式 */
    var st = node.style;
    st.position = 'absolute';
    st.left = Math.round((W - spec.w) / 2) + 'px';
    st.top = Math.round((H - spec.h) / 2) + 'px';
    st.width = spec.w + 'px';
    st.height = spec.h + 'px';
    st.margin = '0';
    st.boxSizing = 'border-box';
    Object.keys(spec.style).forEach(function (k) { st[k] = spec.style[k]; });
    /* 规格表里的自定义数据属性（线条类的两个端点 / 自由绘制与多边形的点集）。
       写在 style 之后：syncLine 要读它们才能算出路径。 */
    if (spec.attrs) {
      Object.keys(spec.attrs).forEach(function (k) { node.setAttribute(k, spec.attrs[k]); });
    }
    /* 线条类把三个比例点**显式写出来**：读取时有默认值兜底，但写出来之后
       存档是自描述的（别人打开工程文件能直接看到几何），
       拖端点时也不必先判断「属性不存在」这一种情况。 */
    if (WD.elements.linePointsOf) {
      var lpDef = WD.elements.linePointsOf(node);
      if (lpDef && !node.getAttribute('data-wd-p1')) {
        node.setAttribute('data-wd-p1', JSON.stringify(lpDef.p1));
        node.setAttribute('data-wd-p2', JSON.stringify(lpDef.p2));
        if (lpDef.bend) node.setAttribute('data-wd-bend', JSON.stringify(lpDef.bend));
        if (lpDef.c1) node.setAttribute('data-wd-c1', JSON.stringify(lpDef.c1));
        if (lpDef.c2) node.setAttribute('data-wd-c2', JSON.stringify(lpDef.c2));
      }
    }
    node.textContent = spec.text || '';
    if (spec.html) node.innerHTML = spec.html;
    /* 线条类是自己画 SVG 的，边框盒子本身透明 */
    if (WD.elements.syncLine(node)) {
      st.overflow = 'visible';
    }

    node.style.zIndex = String(nextZ());
    root.appendChild(node);
    setSelection([node]);
    commit('添加' + spec.label);
    renderLayers();
    return node;
  }

  /* ── 画布绘制（自由绘制 / 多边形）的落地与桥 ──────────────────────────
     绘制流程在 08-draw.js：它只管采集点、画预览、判定闭合；
     落到文档里、进撤销栈、被选中，都是 UI 层的事，通过这个桥交出去。 */
  function createDrawnElement(opt) {
    opt = opt || {};
    var kind = opt.kind === 'poly' ? 'poly' : 'drawn';
    var root = rootEl();
    var doc = frameDoc();
    if (!root || !doc) return null;
    var w = Math.max(6, Math.round(opt.w || 100));
    var h = Math.max(6, Math.round(opt.h || 100));
    var node = doc.createElement('div');
    node.setAttribute('data-wd-added', kind);
    node.setAttribute('data-wd-points', JSON.stringify(opt.points || []));
    var st = node.style;
    st.position = 'absolute';
    st.left = Math.round(opt.x || 0) + 'px';
    st.top = Math.round(opt.y || 0) + 'px';
    st.width = w + 'px';
    st.height = h + 'px';
    st.margin = '0';
    st.boxSizing = 'border-box';
    /* 描边图形：底色透明，颜色/粗细放 data-wd-stroke / data-wd-w
       （与规格表里其它描边形状一致；盒子本身恒透明）。 */
    st.background = 'transparent';
    node.setAttribute('data-wd-stroke', '#3b6fd4');
    node.setAttribute('data-wd-w', '3');
    node.style.zIndex = String(nextZ());
    root.appendChild(node);
    WD.elements.syncLine(node);
    st.overflow = 'visible';
    setSelection([node]);
    commit(kind === 'poly' ? '绘制多边形' : '自由绘制');
    renderLayers();
    return node;
  }

  /* 把绘制工具需要的最小接口交出去。少给一点，绘制层就少一层耦合：
     它拿不到检查器 / 面板 / 撤销栈的内部状态，也就不会误用。 */
  function installDrawBridge() {
    if (!global.WD) return;
    global.WD.drawBridge = {
      size: function () { return { w: W, h: H }; },
      root: rootEl,
      doc: frameDoc,
      overlay: function () { return $('overlay'); },
      stage: function () { return E.stage; },
      isEditing: function () { return !!E.editing; },
      setCursor: function (c) {
        var d = frameDoc();
        if (d && d.body) d.body.style.cursor = c || '';
      },
      hint: function (text, tone, ms) { toast(text, tone || 'info', ms || 2200); },
      create: createDrawnElement,
    };
  }

  /* 元素规格表。
     形状的「拉伸约束」不在这里 —— 那是行为，由 WD.elements.constraintOf() 决定；
     这里只管长相和默认尺寸。
     圆形 circle 与椭圆 oval 是两种东西：circle 锁宽高比（怎么拖都是圆），
     oval 自由拉伸。 */
  var ELEMENT_SPECS = {
    /* 标题：四级 */
    title1: {
      tag: 'h1', label: '一级标题', w: 980, h: 140, text: '一级标题',
      style: { margin: '0', font: '800 92px/1.25 "Microsoft YaHei", "PingFang SC", system-ui, sans-serif', color: '#111c2b' },
    },
    title2: {
      tag: 'h2', label: '二级标题', w: 860, h: 118, text: '二级标题',
      style: { margin: '0', font: '700 68px/1.3 "Microsoft YaHei", "PingFang SC", system-ui, sans-serif', color: '#16233a' },
    },
    title3: {
      tag: 'h3', label: '三级标题', w: 760, h: 96, text: '三级标题',
      style: { margin: '0', font: '700 48px/1.35 "Microsoft YaHei", "PingFang SC", system-ui, sans-serif', color: '#1e2a3a' },
    },
    title4: {
      tag: 'h4', label: '四级标题', w: 680, h: 80, text: '四级标题',
      style: { margin: '0', font: '600 36px/1.4 "Microsoft YaHei", "PingFang SC", system-ui, sans-serif', color: '#33455e' },
    },
    /* 文本框：横向 / 竖向 */
    text: {
      tag: 'div', label: '横向文本框', w: 640, h: 90, text: '双击编辑文字',
      style: { font: '400 40px/1.4 "Microsoft YaHei", "PingFang SC", system-ui, sans-serif', color: '#1e2a3a' },
    },
    textv: {
      tag: 'div', label: '竖向文本框', w: 90, h: 460, text: '竖排文字',
      style: {
        font: '400 38px/1.5 "Microsoft YaHei", "PingFang SC", system-ui, sans-serif', color: '#1e2a3a',
        writingMode: 'vertical-rl', textOrientation: 'upright', letterSpacing: '4px',
      },
    },
    /* 基本形状 */
    rect: {
      tag: 'div', label: '矩形', w: 420, h: 260,
      style: { background: '#e8eef7', borderRadius: '0' },
    },
    round: {
      tag: 'div', label: '圆角矩形', w: 420, h: 260,
      style: { background: '#e8eef7', borderRadius: '20px' },
    },
    circle: {
      tag: 'div', label: '圆形', w: 260, h: 260,
      style: { background: '#dce7f5', borderRadius: '50%' },
    },
    oval: {
      tag: 'div', label: '椭圆', w: 340, h: 210,
      style: { background: '#dce7f5', borderRadius: '50%' },
    },
    triangle: {
      tag: 'div', label: '三角形', w: 320, h: 270,
      style: { background: '#dce7f5', clipPath: 'polygon(50% 0%, 100% 100%, 0% 100%)' },
    },
    para: {
      tag: 'div', label: '平行四边形', w: 400, h: 250,
      style: { background: '#dce7f5', clipPath: 'polygon(24% 0%, 100% 0%, 76% 100%, 0% 100%)' },
    },
    /* ── 线条类：两点头模型 ──────────────────────────────────────────
       几何由 data-wd-p1 / p2（/ bend）三个 0~100 的比例点决定，
       盒子只是这三点的包围盒 —— 所以斜线天然成立（原来是锁死高度的水平线）。
       颜色 / 粗细的真源是 data-wd-stroke / data-wd-w，**不是** CSS 盒子：
       盒子必须恒为透明（图形由里面的 SVG 画），CSS 上的颜色会被 syncLine 刷掉。
       选中后只露两个端点手柄 + 一个拐点手柄（不露 8 个盒手柄）——
       要改形状就拖点，而不是缩放盒子。
       自由绘制 / 多边形另走 data-wd-points（顶点集），由 WD.drawTool 采集。 */
    line: {
      tag: 'div', label: '直线', w: 620, h: 8,
      style: { background: 'transparent' },
      attrs: { 'data-wd-stroke': '#3b6fd4', 'data-wd-w': '3' },
    },
    arrow: {
      tag: 'div', label: '箭头', w: 620, h: 26,
      style: { background: 'transparent' },
      attrs: { 'data-wd-stroke': '#3b6fd4', 'data-wd-w': '3' },
    },
    dblarrow: {
      tag: 'div', label: '双向箭头', w: 620, h: 26,
      style: { background: 'transparent' },
      attrs: { 'data-wd-stroke': '#3b6fd4', 'data-wd-w': '3' },
    },
    curve: {
      tag: 'div', label: '曲线', w: 620, h: 150,
      style: { background: 'transparent' },
      attrs: { 'data-wd-stroke': '#3b6fd4', 'data-wd-w': '3' },
    },
    connector: {
      tag: 'div', label: '连接线', w: 620, h: 150,
      style: { background: 'transparent' },
      attrs: { 'data-wd-stroke': '#3b6fd4', 'data-wd-w': '3' },
    },
    connectorcurve: {
      tag: 'div', label: '曲线连接线', w: 620, h: 150,
      style: { background: 'transparent' },
      attrs: { 'data-wd-stroke': '#3b6fd4', 'data-wd-w': '3' },
    },
    /* 这两个的默认点集 = 一条斜线 / 一个六边形，够用户先看到「插进来的是什么」，
       真正的形状由画布上拖 / 点采集后覆盖。 */
    drawn: {
      tag: 'div', label: '自由绘制', w: 520, h: 300,
      style: { background: 'transparent' },
      attrs: {
        'data-wd-stroke': '#3b6fd4', 'data-wd-w': '3',
        'data-wd-points': '[[4,88],[26,44],[48,62],[70,22],[96,36]]',
      },
    },
    poly: {
      tag: 'div', label: '多边形', w: 420, h: 360,
      style: { background: 'transparent' },
      attrs: {
        'data-wd-stroke': '#3b6fd4', 'data-wd-w': '3',
        'data-wd-points': '[[50,2],[92,27],[92,73],[50,98],[8,73],[8,27]]',
      },
    },
    /* 表格 / 公式 / 图表走各自的工厂，不在规格表里 */
  };

  /* ══════════════════════════════════════════════════════════════════════
     5.5 表格 / 公式 / 图表
     ══════════════════════════════════════════════════════════════════════ */

  /* 选中元素落位：优先居中，避开已经放了很多东西的中线 */
  function placeAtCenter(node, w, h) {
    node.style.left = Math.round((W - w) / 2) + 'px';
    node.style.top = Math.round((H - h) / 2) + 'px';
  }

  function insertTable(rows, cols) {
    var root = rootEl();
    if (!root) { toast('请先打开一份 HTML 或新建页面', 'warn'); return null; }
    var node = WD.elements.buildTable(frameDoc(), rows, cols, { w: 1000 });
    placeAtCenter(node, 1000, 56 * rows);
    node.style.zIndex = String(nextZ());
    root.appendChild(node);
    setSelection([node]);
    commit('插入表格');
    renderLayers();
    return node;
  }

  function openTableDialog() {
    var R = '<input class="input num" id="tbl-r" value="3" min="1" max="40">';
    var C = '<input class="input num" id="tbl-c" value="3" min="1" max="20">';
    showModal({
      title: '插入表格',
      html: '<div class="form-row"><span class="form-lbl">行数</span>' + R + '</div>' +
            '<div class="form-row"><span class="form-lbl">列数</span>' + C + '</div>' +
            '<p class="form-tip">行 1–40，列 1–20。插入后仍可在右栏增删行列。</p>',
      buttons: [
        { label: '取消' },
        { label: '插入', primary: true, onClick: function () {
          var r = parseInt(($('tbl-r') || {}).value, 10);
          var c = parseInt(($('tbl-c') || {}).value, 10);
          insertTable(isNaN(r) ? 3 : r, isNaN(c) ? 3 : c);
        } },
      ],
    });
  }

  /* 公式：插入空公式占位，双击进编辑；LaTeX 源码实时重解析。

     公式就是**一个文本框**：不要底色、不要虚线框、不要圆角 ——
     套一层卡片壳之后，它在 PPT 页面上看起来就像一个贴上去的控件，而不是排版的一部分。
     要改底色时用检查器的「填充」，和任何文字元素一样。 */
  function insertFormula(src, atCenter) {
    var root = rootEl();
    if (!root) { toast('请先打开一份 HTML 或新建页面', 'warn'); return null; }
    var node = frameDoc().createElement('div');
    node.setAttribute('data-wd-added', 'formula');
    node.setAttribute('data-wd-latex', src || '');
    var st = node.style;
    st.position = 'absolute';
    st.width = '560px';
    st.height = '120px';
    st.display = 'grid';
    st.placeItems = 'center';
    st.background = 'transparent';
    st.border = 'none';
    st.color = '#111c2b';
    st.font = '400 34px/1.4 "Cambria Math", Georgia, serif';
    st.overflow = 'visible';
    placeAtCenter(node, 560, 120);
    node.style.zIndex = String(nextZ());
    node.innerHTML = WD.elements.latexToMathML(src || '');
    root.appendChild(node);
    setSelection([node]);
    commit('插入公式');
    renderLayers();
    return node;
  }

  /* LaTeX 公式：弹窗输入，带实时预览。
     既用于「插入 LaTeX」走 create 路径，也用于「编辑已有公式」走 update 路径。
     传入 existing 时弹窗标题换成「编辑公式」、默认填它的 LaTeX、OK 后就地更新
     （不是再插一个 —— 改公式不应该让画布多一张）。 */
  function openLatexDialog(preset, existing) {
    preset = preset || 'E = m c^2';
    var title = existing ? '编辑 LaTeX 公式' : '插入 LaTeX 公式';
    var okLabel = existing ? '更新' : '插入';
    showModal({
      title: title,
      html: '<div class="form-row"><span class="form-lbl">LaTeX</span>' +
            '<input class="input" id="tex-src" value="' + preset.replace(/"/g, '&quot;') +
            '" placeholder="例如 \\frac{a}{b} + \\sqrt{x}"></div>' +
            '<div class="tex-preview" id="tex-preview"></div>' +
            '<p class="form-tip">支持分数、上下标、根号、希腊字母、常用符号与 sin/log 等函数名。' +
            '解析在本地完成，不联网。</p>',
      buttons: [
        { label: '常用示例', onClick: function () {
          var i = $('tex-src');
          if (i) { i.value = '\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}'; refreshTexPreview(); }
        } },
        { label: '取消' },
        { label: okLabel, primary: true, keepOpen: false, onClick: function () {
          var v = ($('tex-src') || {}).value || '';
          if (!v.trim()) { toast('公式内容不能为空', 'warn'); return; }
          if (existing) { updateFormula(existing, v); }
          else { insertFormula(v); }
        } },
      ],
    });
    var src = $('tex-src');
    if (src) {
      src.addEventListener('input', refreshTexPreview);
      refreshTexPreview();
      src.focus();
      src.select();
    }
  }

  function updateFormula(node, src) {
    node.setAttribute('data-wd-latex', src);
    node.innerHTML = WD.elements.latexToMathML(src);
    commit('修改公式');
  }

  function refreshTexPreview() {
    var p = $('tex-preview');
    if (!p) return;
    var v = ($('tex-src') || {}).value || '';
    p.innerHTML = v.trim() ? WD.elements.latexToMathML(v) : '<span class="muted">预览</span>';
  }

  /* 图表：canvas 画好导出 PNG，按普通图片插入 —— 位置/尺寸照常可改，
     缩略图与 PPTX 导出都不用再单独适配一遍矢量。

     但它不是「一张烤死的图」：数据 JSON 存在 data-wd-chart 属性里，
     双击弹出数据表编辑器，改完立刻用同一套绘制逻辑重画。
     属性能存住，是因为同步进工程文件时整个 DOM 都会被序列化。 */
  function insertChart(kind) {
    var root = rootEl();
    if (!root) { toast('请先打开一份 HTML 或新建页面', 'warn'); return null; }
    var cv = document.createElement('canvas');
    cv.width = 960; cv.height = 560;
    var data = WD.elements.defaultChartData(kind);
    WD.elements.drawChart(kind, cv, data);
    var img = frameDoc().createElement('img');
    img.setAttribute('data-wd-added', 'chart-' + kind);
    img.setAttribute('data-wd-chart-kind', kind);
    img.setAttribute('data-wd-chart', JSON.stringify(data));
    img.src = cv.toDataURL('image/png');
    var st = img.style;
    st.position = 'absolute';
    st.width = '860px';
    st.height = '502px';
    placeAtCenter(img, 860, 502);
    st.zIndex = String(nextZ());
    root.appendChild(img);
    setSelection([img]);
    commit('插入图表');
    renderLayers();
    return img;
  }

  /* 重画一张图表：数据改了以后走这里，尺寸不变、位置不变。
     切类型（柱状 ↔ 折线 ↔ 饼状）时 kind 与原来不同，要连 data-wd-chart-kind
     一起改写 —— 只重画不记类型的话，下次再进这段又会读回旧类型。 */
  function repaintChart(img, data, kind) {
    if (!img) return;
    var prev = img.getAttribute('data-wd-chart-kind') || 'bar';
    var k = kind || prev;
    if (k !== prev) {
      img.setAttribute('data-wd-chart-kind', k);
      img.setAttribute('data-wd-added', 'chart-' + k);
    }
    var cv = document.createElement('canvas');
    cv.width = 960; cv.height = 560;
    var norm = WD.elements.normalizeChartData(data, k);
    WD.elements.drawChart(k, cv, norm);
    img.setAttribute('data-wd-chart', JSON.stringify(norm));
    img.src = cv.toDataURL('image/png');
  }

  /* ══════════════════════════════════════════════════════════════════════
     图表数据：右栏常驻段，改一下就重画
     ──────────────────────────────────────────────────────────────────────
     原来是「双击图表 → 居中模态框 → 填一堆框 → 点应用」。毛病有三：
       ① 模态框把画布盖住，改的时候看不到图；
       ② 不点「应用」就没有反馈，容易以为没生效；
       ③ 填错只能整个重来。
     现在这段随选区出现/消失（选中的是图表才显示），输入停手 0.4 秒
     自动重画并入撤销栈。分类与数值仍是逗号分隔的自由输入 ——
     一行一个系列，比表格控件快得多，真要正经填表再插一张新图不迟。

     两条实现要点：
     · 签名相同就不重建 DOM。打字过程中每次防抖都会带着新数据回来，
       若无脑重建，输入框会被换掉，焦点和光标全丢。
     · 真要重建时，把焦点和光标位置还回去 —— 换掉 DOM 是为了显示新值，
       不是为了打断正在输入的人。 */
  var chartPanelSig = '';
  /* 「自定义背景色」的回显：色板里没有这个颜色时要把它画在那一格上。
     存在模块级而不是 button 的 dataset 上 —— dataset 会把值写进 DOM，
     而这个值并不属于文档内容。 */
  var chartCustomBg = '';

  function chartDataOf(img) {
    if (!img || !img.getAttribute) return null;
    if (!img.hasAttribute('data-wd-chart')) return null;
    var raw = null;
    try { raw = JSON.parse(img.getAttribute('data-wd-chart') || 'null'); } catch (e) { raw = null; }
    var kind = img.getAttribute('data-wd-chart-kind') || 'bar';
    return { img: img, kind: kind, d: WD.elements.normalizeChartData(raw, kind) };
  }

  function renderChartPanel(node) {
    var sec = $('sec-chart');
    if (!sec) return;
    var info = chartDataOf(node);
    sec.hidden = !info;
    if (!info) { chartPanelSig = ''; return; }

    var d = info.d, kind = info.kind;
    /* 签名：结构与「哪些系列是哪个颜色」都算进去。
       只比 JSON.stringify(d) 会漏掉一种情况：点色板换了一个**别的系列已经在用**的
       颜色时，整排颜色其实被重排了，但数据看起来「没变」，签名相同于是不重建 ——
       色板上的选中态就停在旧颜色上。把 series 的颜色单独串进来就不会漏。 */
    var sig = kind + '|' + JSON.stringify(d) + '|' +
      d.series.map(function (s) { return s.color; }).join(',');
    if (sig === chartPanelSig) return;

    var act = document.activeElement;
    var keepId = (act && act.id && sec.contains(act)) ? act.id : '';
    var caret = keepId ? [act.selectionStart, act.selectionEnd] : null;

    $('chf-title').value = d.title;
    $('chf-legend').checked = !!d.showLegend;
    $('chf-values').checked = !!d.showValues;

    renderChartSeries(d);
    renderChartGrid(d);
    renderChartBg(d);

    chartPanelSig = sig;
    if (keepId) {
      var f = $(keepId);
      if (f) {
        /* 重建之后输入框位置也可能变了，先滚到视野里再聚焦 */
        if (f.scrollIntoView) { try { f.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 老浏览器 */ } }
        f.focus();
        if (caret && caret[0] != null) { try { f.setSelectionRange(caret[0], caret[1]); } catch (e) { /* number 类输入框不支持 */ } }
      }
    }
  }

  /* ── 系列行：名称 + 图表类型 + 颜色 + 删除 ──
     每行自带一个**图表类型**：同一张图里柱状与折线可以混（一个系列一种画法），
     这比在顶上放一个「整张图是什么类型」的分段控件更贴近实际用法 ——
     想「总量用柱、趋势用线」时，原来那个全局开关根本做不到。
     饼图只有一个系列（颜色即扇区轮转的起点），所以那一行不给类型也不给删除。 */
  var SERIES_TYPES = [
    { k: 'bar', txt: '柱状' },
    { k: 'chartline', txt: '折线' },
  ];

  function seriesKindOf(info, i) {
    if (info.kind === 'pie') return 'bar';   /* 饼图下这个值不参与绘制 */
    var k = info.d.seriesKind && info.d.seriesKind[i];
    return k === 'chartline' ? 'chartline' : 'bar';
  }

  function renderChartSeries(d) {
    var host = $('chf-series');
    if (!host) return;
    var isPie = d.kind === 'pie';
    var info = { kind: d.kind, d: d };
    var pal = WD.elements.chartPalette();
    var rows = d.series.map(function (s, i) {
      var row = el('div', { class: 'chart-row series-row' });
      /* data-si 是「这一行对应哪个系列」：删过系列之后编号会跳，
         不能再用行号当系列下标（读取时也靠它对齐）。 */
      row.setAttribute('data-si', String(i));
      var name = el('input', {
        class: 'input', id: 'chf-n' + i, value: s.name || '',
        placeholder: '系列名称', title: '系列名称'
      });
      name.setAttribute('data-si', String(i));
      name.setAttribute('data-f', 'name');
      row.appendChild(name);

      if (!isPie) {
        var sel = el('select', {
          class: 'input series-type', id: 'chf-t' + i, title: '这个系列的画法'
        });
        sel.setAttribute('data-si', String(i));
        sel.setAttribute('data-f', 'kind');
        SERIES_TYPES.forEach(function (t) {
          var o = document.createElement('option');
          o.value = t.k; o.textContent = t.txt;
          if (seriesKindOf(info, i) === t.k) o.selected = true;
          sel.appendChild(o);
        });
        row.appendChild(sel);
      }

      var sw = el('button', {
        class: 'sw sw-series', type: 'button', id: 'chf-c' + i,
        title: '描边 / 线条色：点一下开色盘（Alt+点 沿色板轮换）'
      });
      sw.setAttribute('data-si', String(i));
      sw.setAttribute('data-color', s.color || pal[i % pal.length]);
      sw.setAttribute('data-f', 'stroke');
      sw.style.background = s.color || pal[i % pal.length];
      row.appendChild(sw);

      /* 系列「填充色」：柱状 / 饼图 那个填实的色。
         折线族没意义，但保持同一控件不让用户奇怪。 */
      var fill = s.fillColor || s.color || pal[i % pal.length];
      var swFill = el('button', {
        class: 'sw sw-series sw-fill', type: 'button', id: 'chf-cf' + i,
        title: '填充色（柱体 / 饼图扇区）：点一下开色盘（Alt+点 沿色板轮换）'
      });
      swFill.setAttribute('data-si', String(i));
      swFill.setAttribute('data-color', fill);
      swFill.setAttribute('data-f', 'fill');
      swFill.style.background = fill;
      row.appendChild(swFill);

      /* 真正的取色器隐藏在背后：Shift+点色格 → 弹原生色盘 */
      var pick = el('input', {
        type: 'color', class: 'sw-pick', id: 'chf-cp' + i,
        value: (s.color || pal[i % pal.length]).slice(1),
        'data-si': String(i), title: '自定义颜色',
        'data-f': 'stroke'
      });
      row.appendChild(pick);
      var pickFill = el('input', {
        type: 'color', class: 'sw-pick', id: 'chf-fp' + i,
        value: fill.slice(1),
        'data-si': String(i), title: '自定义填充色',
        'data-f': 'fill'
      });
      row.appendChild(pickFill);

      /* 饼图只剩一个系列时也不给删除 —— 删空了这个控件就没意义了 */
      if (!isPie || d.series.length > 1) {
        row.appendChild(el('button', {
          class: 'icon-btn chart-del', type: 'button', id: 'chf-d' + i,
          title: '删除这个系列', 'data-si': String(i), text: '✕'
        }));
      }
      return row;
    });
    host.innerHTML = '';
    rows.forEach(function (r) { host.appendChild(r); });
  }

  /* ── 数据网格：行 = 分类，列 = 系列 ──
     以前是「一个输入框里塞一串逗号分隔的数值」。改成网格之后：
       · 每个数一个格子，改第 3 个数不用先在长串里数逗号；
       · 表头就是系列名，与上面「系列」段一一对应；
       · 分类名也在行首可编辑（原来是一个单独的分类输入框）。 */
  function renderChartGrid(d) {
    var host = $('chf-grid');
    if (!host) return;
    var n = d.series.length;
    /* 列宽：分类列弹性、每个系列列等宽、末列放删除。
       系列多的时候整块横向滚动（外面那层 overflow 见 CSS）。 */
    host.style.gridTemplateColumns = 'minmax(64px, 1fr) repeat(' + n + ', minmax(54px, 78px)) 22px';
    host.innerHTML = '';

    host.appendChild(el('div', { class: 'chart-grid-corner' }));
    d.series.forEach(function (s, si) {
      host.appendChild(el('div', {
        class: 'chart-grid-head', text: s.name || ('系列' + (si + 1)), title: s.name || ''
      }));
    });
    host.appendChild(el('div'));

    d.labels.forEach(function (lb, ri) {
      var key = el('input', {
        class: 'input grid-key', id: 'chf-cat' + ri, value: lb,
        'data-ri': String(ri), 'data-f': 'label', title: '分类名称'
      });
      host.appendChild(key);
      d.series.forEach(function (s, si) {
        var v = el('input', {
          class: 'input grid-val', id: 'chf-v' + ri + '_' + si, inputmode: 'decimal',
          value: s.data[ri] == null ? '' : String(s.data[ri]),
          'data-ri': String(ri), 'data-si': String(si), 'data-f': 'value',
          title: (s.name || '') + ' · ' + lb
        });
        host.appendChild(v);
      });
      host.appendChild(el('button', {
        class: 'icon-btn chart-del', type: 'button', id: 'chf-rd' + ri,
        'data-ri': String(ri), title: '删除这一行（分类）', text: '✕'
      }));
    });
  }

  /* ── 背景色 ──
     第一个色块是「无」（透明，斜线示意），后面是常用底色 + 一个自定义取色。
     默认无 —— 课件底板常见深色/渐变，烤成白底会变成一张贴上去的白纸。 */
  function renderChartBg(d) {
    var host = $('chf-bg');
    if (!host) return;
    host.innerHTML = '';
    var cur = d.bgColor || '';
    var none = el('button', {
      class: 'sw sw-none' + (cur ? '' : ' active'), type: 'button',
      id: 'chf-bg-none', title: '无背景（透明）'
    });
    host.appendChild(none);
    WD.elements.chartBackgrounds().forEach(function (c, i) {
      var b = el('button', {
        class: 'sw sw-bg' + (c === cur ? ' active' : ''), type: 'button',
        id: 'chf-bg' + i, 'data-color': c, title: '背景色：' + c
      });
      b.style.background = c;
      host.appendChild(b);
    });
    var pick = el('button', {
      class: 'sw sw-custom' + (cur && WD.elements.chartBackgrounds().indexOf(cur) < 0 ? ' active' : ''),
      type: 'button', id: 'chf-bg-pick', title: '自定义背景色'
    });
    chartCustomBg = cur;
    if (cur && WD.elements.chartBackgrounds().indexOf(cur) < 0) pick.style.background = cur;
    host.appendChild(pick);
  }

  /* ── 系列 / 分类的增删 ──
     这几种是**结构改动**，不能等 0.4 秒防抖：用户点了「＋ 添加系列」却半天没反应，
     只会以为按钮坏了。所以它们统一走 applyChartPanelNow()，并且先把面板当前值读回来
     （否则刚改的名字会被上一次画图的数据覆盖）。 */
  function chartAddSeries() {
    var info = chartDataOf(selected());
    if (!info) return;
    if (info.kind === 'pie') { toast('饼图只能有一个系列', 'warn'); return; }
    var list = liveChartSeries(info).map(function (s) { return s; });
    var pal = WD.elements.chartPalette();
    list.push({ name: '系列' + (list.length + 1), color: pal[list.length % pal.length], data: [] });
    /* 新系列先补满分类数，否则网格里这一列是空的、图上也没柱子 */
    var nCat = $$('#chf-grid .grid-key').length || info.d.labels.length;
    var last = list[list.length - 1];
    while (last.data.length < nCat) last.data.push(0);
    chartPanelSig = '';
    renderChartSeries({ kind: info.kind, series: list, seriesKind: list.map(function () { return 'bar'; }) });
    renderChartGrid({ labels: currentPanelLabels(info), series: list, seriesKind: [] });
    applyChartPanelNow();
  }

  function chartRemoveSeries(si) {
    var info = chartDataOf(selected());
    if (!info) return;
    if (info.kind === 'pie' || (info.d.series || []).length <= 1) {
      toast('至少要保留一个系列', 'warn');
      return;
    }
    var list = liveChartSeries(info);
    if (!(si >= 0) || si >= list.length) return;
    list.splice(si, 1);
    chartPanelSig = '';
    renderChartSeries({ kind: info.kind, series: list, seriesKind: list.map(function () { return 'bar'; }) });
    renderChartGrid({ labels: currentPanelLabels(info), series: list, seriesKind: [] });
    applyChartPanelNow();
  }

  function chartAddCategory() {
    var info = chartDataOf(selected());
    if (!info) return;
    var list = liveChartSeries(info);
    list.forEach(function (s) { s.data.push(0); });
    var labels = currentPanelLabels(info).concat(['分类' + (currentPanelLabels(info).length + 1)]);
    chartPanelSig = '';
    renderChartSeries({ kind: info.kind, series: list, seriesKind: list.map(function () { return 'bar'; }) });
    renderChartGrid({ labels: labels, series: list, seriesKind: [] });
    applyChartPanelNow();
  }

  function chartRemoveCategory(ri) {
    var info = chartDataOf(selected());
    if (!info) return;
    var labels = currentPanelLabels(info);
    if (labels.length <= 1) { toast('至少要保留一个分类', 'warn'); return; }
    labels.splice(ri, 1);
    var list = liveChartSeries(info);
    list.forEach(function (s) { s.data.splice(ri, 1); });
    chartPanelSig = '';
    renderChartSeries({ kind: info.kind, series: list, seriesKind: list.map(function () { return 'bar'; }) });
    renderChartGrid({ labels: labels, series: list, seriesKind: [] });
    applyChartPanelNow();
  }

  /* 面板里当前的分类名（用户可能刚改过行首，还没重画） */
  function currentPanelLabels(info) {
    var keys = $$('#chf-grid .grid-key');
    if (!keys.length) return (info.d.labels || []).slice();
    return keys.map(function (k, i) {
      var v = String(k.value == null ? '' : k.value).trim();
      return v || ('分类' + (i + 1));
    });
  }

  /* 背景色：'' = 无（透明） */
  function chartSetBg(color) {
    var info = chartDataOf(selected());
    if (!info) return;
    var d = JSON.parse(JSON.stringify(info.d));
    d.bgColor = color || '';
    chartCustomBg = d.bgColor;
    repaintChart(info.img, d, info.kind);
    commit('修改图表背景色');
    chartPanelSig = '';
    renderChartPanel(selected());
  }

  /* 把一枚平时隐藏的 <input type=color> 临时"停"到目标元素正上方再点它。
     原生色盘是贴着这个 input 自己的矩形弹出的：input 藏在文档末尾 / display:none
     时，色盘会弹到左上角或屏幕外，用户点「＋」却在别处弹出 —— 就是"着色器偏移"。
     把它定位到 anchor 的实际屏幕位置，色盘就正好从"＋"那里长出来。 */
  function openColorPickerAt(input, anchorEl, hex, onPick) {
    if (!input || !anchorEl) return;
    /* 有的取色 input 平时挂着 hidden / display:none（如 #chart-bg-input），
       那样它没有布局盒、.click() 也弹不出色盘。先让它可布局再定位。 */
    input.hidden = false;
    input.style.display = '';
    var r = anchorEl.getBoundingClientRect();
    input.style.position = 'fixed';
    input.style.left = Math.max(0, Math.round(r.left)) + 'px';
    input.style.top = Math.max(0, Math.round(r.top)) + 'px';
    input.style.width = Math.max(1, Math.round(r.width)) + 'px';
    input.style.height = Math.max(1, Math.round(r.height)) + 'px';
    input.style.margin = '0';
    input.style.opacity = '0';
    input.style.pointerEvents = 'none';
    /* 不要设 z-index:-1：Chrome 会把它当成被遮挡的元素、退回默认锚点，
       色盘就又弹回文档末尾（左下角）了。 */
    var m = /^#?([0-9a-fA-F]{6})$/.exec(hex || '');
    input.value = m ? '#' + m[1] : '#000000';
    /* 关键：强制一次同步回流，把上面改的 fixed 坐标真正落到布局里。
       原生色盘是**贴着 input 当前的布局矩形**弹出的；不 flush 就还是旧位置
       （文档末尾、左下角），点「＋」色盘却从别处冒出来 —— 就是"偏差过大"。 */
    void input.offsetWidth;
    var done = false;
    function restore() {
      if (done) return; done = true;
      input.onchange = null;
      /* 用完立刻藏回去，免得这枚透明 input 长期挂在屏幕上占层 */
      input.style.display = 'none';
      input.hidden = true;
    }
    input.onchange = function () {
      var v = input.value;
      restore();
      if (onPick) onPick(v);
    };
    input.click();
    /* 极少数浏览器取消选择时不派发 change：兜底把它藏回去（色盘关闭后触发） */
    input.addEventListener('blur', restore, { once: true });
  }

  function chartPickBg(anchor) {
    var input = $('chart-bg-input');
    if (!input) return;
    var cur = currentChartBg() || '#ffffff';
    openColorPickerAt(input, anchor || input, cur, function (hex) {
      chartSetBg(hex || '');
    });
  }

  /* 从右栏读回一份图表数据；分类为空则返回 null（不覆盖图上已有的）。
     改动点：分类名与数值都从网格读，系列的画法也逐行读。 */
  function readChartPanel(info, series) {
    series = series || info.d.series;
    /* 分类行数由网格决定（网格是「分类 × 系列」的真源） */
    var keyEls = $$('#chf-grid .grid-key');
    if (!keyEls.length) return null;
    var labels = [];
    keyEls.forEach(function (k) {
      var v = String(k.value == null ? '' : k.value).trim();
      labels.push(v || ('分类' + (labels.length + 1)));
    });

    var valEls = $$('#chf-grid .grid-val');
    var data = series.map(function () { return []; });
    valEls.forEach(function (v) {
      var ri = parseInt(v.getAttribute('data-ri'), 10);
      var si = parseInt(v.getAttribute('data-si'), 10);
      if (!(ri >= 0) || !(si >= 0) || !data[si]) return;
      data[si][ri] = v.value;
    });

    /* 系列行可能被删过（编号会跳），所以按行重新收集而不是按下标对齐 */
    var rowEls = $$('#chf-series .series-row');
    var out = rowEls.map(function (row, i) {
      var si = parseInt(row.getAttribute('data-si'), 10);
      if (!(si >= 0)) si = i;
      var nameEl = row.querySelector('[data-f="name"]');
      var kindEl = row.querySelector('[data-f="kind"]');
      var swStroke = row.querySelector('.sw-series[data-f="stroke"]');
      var swFill = row.querySelector('.sw-series[data-f="fill"]');
      var old = series[si] || {};
      var pal = WD.elements.chartPalette();
      return {
        name: ((nameEl || {}).value || '').trim() || old.name || ('系列' + (i + 1)),
        color: (swStroke && swStroke.getAttribute('data-color')) || old.color || pal[i % pal.length],
        fillColor: (swFill && swFill.getAttribute('data-color')) || old.fillColor || (swStroke && swStroke.getAttribute('data-color')) || old.color || pal[i % pal.length],
        kind: kindEl ? kindEl.value : (old.kind || 'bar'),
        data: data[si] || old.data || [],
      };
    });
    if (!out.length) return null;

    /* seriesKind 单独存一条平行数组：绘制层只关心「第 i 个系列怎么画」 */
    var kinds = out.map(function (s) { return s.kind === 'chartline' ? 'chartline' : 'bar'; });
    /* 整个图表的画法由系列决定：全是折线就是折线图，否则按柱/线混合画 */
    var allLine = kinds.length > 0 && kinds.every(function (k) { return k === 'chartline'; });
    var kind = info.kind === 'pie' ? 'pie' : (allLine ? 'chartline' : 'bar');

    return {
      kind: kind,
      title: (($('chf-title') || {}).value || '').trim(),
      labels: labels,
      series: out.map(function (s) { return { name: s.name, color: s.color, fillColor: s.fillColor, data: s.data }; }),
      seriesKind: kinds,
      bgColor: currentChartBg(),
      showLegend: !!($('chf-legend') || {}).checked,
      showValues: !!($('chf-values') || {}).checked,
    };
  }

  function currentChartBg() {
    var on = $('#chf-bg .sw-bg.active');
    if (on) return on.getAttribute('data-color') || '';
    /* 自定义色：色板里没有它，所以那一格 active 时用挂着的值 */
    if ($('#chf-bg .sw-custom.active')) return chartCustomBg || '';
    return '';
  }

  /* 系列结构变了但还没走防抖重画时，读回来的数据要基于**当前面板**里的系列，
     否则「加一个系列」会被上一版数据覆盖掉。 */
  function liveChartSeries(info) {
    var d = info.d;
    var rowEls = $$('#chf-series .series-row');
    if (!rowEls.length) return d.series;
    var pal = WD.elements.chartPalette();
    return rowEls.map(function (row, i) {
      var si = parseInt(row.getAttribute('data-si'), 10);
      var old = (si >= 0 && d.series[si]) ? d.series[si] : (d.series[i] || {});
      var sw = row.querySelector('.sw-series');
      return {
        name: ((row.querySelector('[data-f="name"]') || {}).value || '').trim() || old.name || ('系列' + (i + 1)),
        color: (sw && sw.getAttribute('data-color')) || old.color || pal[i % pal.length],
        data: old.data || [],
      };
    });
  }

  /* 立刻把当前面板写回图表（不防抖）。加/删系列与分类这种结构改动走它：
     结构变了却等 400ms 才重画，用户会以为按钮没反应。 */
  /* 立刻把当前面板写回图表（不防抖）。加/删系列与分类、换颜色、换类型
     这种**结构/样式**改动走它：结构变了却等 400ms 才重画，用户会以为按钮坏了。
     skipRender = true 时**不重建面板**：系列下拉这种**就地改值**的控件已经在
     新值上，再重建一次反而会让「连续改两个系列类型」时第二次点不到第二个 select ——
     第一次的 change 事件触发了重建，第二次循环时第二个 select 已经不是原来那个节点。 */
  function applyChartPanelNow(skipRender) {
    if (chartLiveTimer) { clearTimeout(chartLiveTimer); chartLiveTimer = null; }
    var info = chartDataOf(selected());
    if (!info) return;
    var next = readChartPanel(info, liveChartSeries(info));
    if (!next) { toast('至少要有一个分类', 'warn'); return; }
    repaintChart(info.img, next, next.kind);
    /* 类型改了 → data-wd-chart-kind 也要跟着变，否则下次进这段又读回旧类型。
       加/删系列 → 网格与系列行数量变了，**必须**重建面板（否则下拉 / 网格还停在旧版）。 */
    var kindChanged = next.kind !== info.kind;
    if (skipRender && !kindChanged) return;
    commit('修改图表数据');
    chartPanelSig = '';
    renderChartPanel(selected());
  }

  /* 输入停手 CHART_LIVE_MS 就重画。取 400ms：短了会在「输 1、输 0」之间
     就去画一次，白烧一次 canvas + dataURL；长了又不像「即时生效」。 */
  var CHART_LIVE_MS = 400;
  var chartLiveTimer = null;

  function scheduleChartLive() {
    var sec = $('sec-chart');
    if (!sec || sec.hidden) return;
    var info = chartDataOf(selected());
    if (!info) return;
    if (chartLiveTimer) clearTimeout(chartLiveTimer);
    chartLiveTimer = setTimeout(function () {
      chartLiveTimer = null;
      var cur = chartDataOf(selected());
      if (!cur) return;
      var next = readChartPanel(cur);
      if (!next) { toast('至少要有一个分类，图表数据没有改动', 'warn'); return; }
      var switched = next.kind && next.kind !== cur.kind;
      repaintChart(cur.img, next, next.kind);
      commit(switched ? '切换图表类型' : '修改图表数据');
      /* 用归一化后的数据回填输入框：比如用户多打了一个逗号、空格，
         normalize 之后已经清掉了，输入框里不该继续留着那些多余符号。
         renderChartPanel 会把焦点和光标还回去，打字不会被这段回填打断。 */
      renderChartPanel(selected());
    }, CHART_LIVE_MS);
  }

  /* 双击图表：不再弹框，而是把右栏那段唤到眼前（滚过去 + 闪一下 + 聚焦标题框）。
     用户的肌肉记忆是「双击 = 编辑这张图」，这里只是换了个不挡画布的落点。
     ★ 右栏改成选项卡之后，这一段只存在于「属性」页里：
       人停在「图层」页双击图表时，滚动与闪烁都作用在一个 hidden 的祖先下，
       等于什么都没发生（连标题框都聚焦不到）。
       所以先把右栏切过去，再滚、再闪。 */
  function focusChartPanel() {
    var sec = $('sec-chart');
    if (!sec || sec.hidden) return;
    if (typeof selectInspTab === 'function') selectInspTab('prop');
    if (sec.scrollIntoView) sec.scrollIntoView({ block: 'nearest' });
    sec.classList.remove('flash');
    void sec.offsetWidth;          /* 强制回流，让动画能重放 */
    sec.classList.add('flash');
    var first = $('chf-title');
    if (first) first.focus();
  }

  /* 插入图片：文件 → dataURL → 直接写进画布 */
  function pickImageForElement() {
    var input = $('image-input');
    if (!input) return;
    input.value = '';
    input.onchange = function () {
      var f = input.files && input.files[0];
      if (!f) return;
      var reader = new FileReader();
      reader.onload = function () {
        var root = rootEl();
        if (!root) return;
        var img = frameDoc().createElement('img');
        img.setAttribute('data-wd-added', 'image');
        img.src = String(reader.result);
        var st = img.style;
        st.position = 'absolute';
        st.left = '240px'; st.top = '240px';
        st.maxWidth = '1440px'; st.maxHeight = '800px';
        st.zIndex = String(nextZ());
        root.appendChild(img);
        setSelection([img]);
        commit('插入图片');
        renderLayers();
      };
      reader.readAsDataURL(f);
    };
    input.click();
  }

  /* 插入视频：文件 → objectURL 播放 + 抓一帧当封面。
     三点必须说清楚，否则会做出「看起来能用、存下来就废」的假功能：
     · 视频本体**不内嵌**进工程文件（动辄几十 MB，单文件 HTML 撑不住），
       工程里只留封面图。所以重新打开工程后视频播不了了，但版面和缩略图仍然正确。
     · 导出 PPTX 时它和「渐变 / 阴影 / 旋转」一样按**封面贴图**处理，不可再编辑。
       真正的可编辑视频需要写 OOXML 的 p:pic + 媒体关系与嵌入文件，不在当前范围内。
     · 封面不能「无脑抓第 0 帧」—— 见下面 shot() 里的注释。 */
  function pickVideoForElement() {
    var input = $('video-input');
    if (!input) return;
    input.value = '';
    input.onchange = function () {
      var f = input.files && input.files[0];
      if (!f) return;
      var root = rootEl();
      if (!root) return;
      var url = URL.createObjectURL(f);
      var v = frameDoc().createElement('video');
      v.setAttribute('data-wd-added', 'video');
      v.setAttribute('controls', '');
      v.setAttribute('preload', 'metadata');
      v.setAttribute('playsinline', '');
      v.src = url;
      var st = v.style;
      st.position = 'absolute';
      st.left = '240px'; st.top = '240px';
      st.width = '720px'; st.height = '405px';
      st.objectFit = 'cover';
      st.background = '#000';
      st.borderRadius = '8px';
      st.zIndex = String(nextZ());
      root.appendChild(v);
      setSelection([v]);
      renderLayers();
      /* 首帧抓成封面：画布、缩略图、PPTX 贴图都靠它。
         但**别无条件信第 0 帧**：实测 MediaRecorder 录出的 WebM、以及不少
         摄像头/转码流，解出来的第一帧整幅纯黑（非黑像素 0%），
         在那上面抓封面 = 画布、缩略图、导出的 PPTX 全变成黑块。
         所以先量再抓：缩到 32×18 抽样，非黑像素低于 2% 判为废帧，
         往后 seek 换时间点重抓；实在抓不到才认了。 */
      var shot = function () {
        try {
          var c = frameDoc().createElement('canvas');
          c.width = v.videoWidth || 720; c.height = v.videoHeight || 405;
          c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
          /* 抽样统计很便宜：缩到 32×18 再数，避免 4K 视频 getImageData 撑爆内存 */
          var t = frameDoc().createElement('canvas');
          t.width = 32; t.height = 18;
          var g2 = t.getContext('2d');
          g2.drawImage(c, 0, 0, 32, 18);
          var d = g2.getImageData(0, 0, 32, 18).data;
          var lit = 0;
          for (var i = 0; i < d.length; i += 4) {
            if (d[i] + d[i + 1] + d[i + 2] > 42) lit++;
          }
          if (lit / (32 * 18) < 0.02) return null;
          return c.toDataURL('image/jpeg', .82);
        } catch (e) { return null; }
      };
      var settled = false, bailTimer = null;
      var finish = function (poster) {
        if (settled) return;
        settled = true;
        if (bailTimer) clearTimeout(bailTimer);
        if (poster) v.setAttribute('poster', poster);
        v.removeAttribute('preload');
        commit('插入视频');
        scheduleThumbs();
      };
      /* OFFSETS[0] 是当前位置；第 i 轮是废帧就去 OFFSETS[i+1] 再抓。
         （别写成 if (!t) —— 0 会被当成假值，第一张废帧就白白放弃了。） */
      var OFFSETS = [0, 0.12, 0.3, 0.6];
      var attempt = function (i) {
        var url = shot();
        if (url) { finish(url); return; }
        if (i + 1 >= OFFSETS.length) { finish(null); return; }
        var t = OFFSETS[i + 1];
        var end = (v.seekable && v.seekable.length) ? v.seekable.end(v.seekable.length - 1) : 0;
        /* 极短视频 / 还在直播的源没有可 seek 的区间，别在这儿空等 */
        if (end <= t) { finish(null); return; }
        v.addEventListener('seeked', function () { attempt(i + 1); }, { once: true });
        try { v.currentTime = t; } catch (e) { finish(null); }
      };
      /* 兜底：seeked 万一不来，也别让这个元素永远缺封面、永远不提交 */
      bailTimer = setTimeout(function () { finish(shot() || null); }, 5000);
      if (v.readyState >= 2) attempt(0);
      else {
        v.addEventListener('loadeddata', function () { attempt(0); }, { once: true });
        v.addEventListener('error', function () { finish(null); }, { once: true });
      }
    };
    input.click();
  }

  /* ══════════════════════════════════════════════════════════════════════
     6.7 图层面板
     ══════════════════════════════════════════════════════════════════════ */

  var LAYER_ICONS = {
    IMG: '▣', SVG: '◆', CANVAS: '◆', H1: 'T', H2: 'T', H3: 'T', H4: 'T',
    P: '¶', UL: '≣', OL: '≣', TABLE: '▦', HR: '─', BUTTON: '▰', SPAN: '▰',
  };

  /* 自插元素用自己的图标（与形状下拉里那一套一致），
     否则图层面板里笔迹、多边形、曲线全是同一个「▢」，只能靠文字分辨。 */
  var ADDED_ICONS = {
    drawn: '✎', poly: '⬡', curve: '◜', connector: '⌐', connectorcurve: '∿',
    line: '╱', arrow: '⟶', dblarrow: '⟷',
    rect: '▭', round: '▢', circle: '◯', oval: '⬭', triangle: '△', para: '▱',
    table: '▦', formula: '√x', image: '▣', video: '▶',
    bar: '▊', chartline: '⟋', pie: '◔',
  };

  function layerIcon(node) {
    var added = node.getAttribute && node.getAttribute('data-wd-added');
    if (added && ADDED_ICONS[added]) return ADDED_ICONS[added];
    if (node.getAttribute && node.getAttribute('data-wd-chart-kind')) return '▊';
    return LAYER_ICONS[node.tagName] || '▢';
  }

  /* 按绘制顺序（先 DOM 后 z-index）列出画布的直接子元素 */
  function layerNodes() {
    var root = rootEl();
    if (!root) return [];
    var list = Array.prototype.filter.call(root.children, function (n) {
      return !U.shouldSkip(n);
    });
    return list.map(function (n, i) { return { node: n, domIndex: i }; })
      .sort(function (a, b) {
        var za = zOf(a.node), zb = zOf(b.node);
        if (za !== null && zb !== null && za !== zb) return za - zb;
        if (za !== null && zb === null) return 1;
        if (za === null && zb !== null) return -1;
        return a.domIndex - b.domIndex;
      })
      .map(function (x) { return x.node; });
  }

  /* 插入的元素优先报它自己的名字。
     自由绘制 / 多边形 / 曲线 / 连接线这些是空 div（没有文字），
     原来一律落到 map 里显示成「容器」—— 图层面板里一整列「容器」，
     根本分不出哪行是笔迹、哪行是多边形。 */
  var ADDED_LABELS = {
    drawn: '自由绘制', poly: '多边形',
    curve: '曲线', connector: '连接线', connectorcurve: '曲线连接线',
    line: '直线', arrow: '箭头', dblarrow: '双向箭头',
    rect: '矩形', round: '圆角矩形', circle: '圆形', oval: '椭圆',
    triangle: '三角形', para: '平行四边形',
    table: '表格', formula: '公式',
    bar: '柱状图', chartline: '折线图', pie: '饼状图',
    image: '图片', video: '视频',
    text: '文本框', textv: '竖向文本框',
    title1: '一级标题', title2: '二级标题', title3: '三级标题', title4: '四级标题',
  };

  function layerLabel(node) {
    var added = node.getAttribute && node.getAttribute('data-wd-added');
    if (added && ADDED_LABELS[added]) return ADDED_LABELS[added];
    var chart = node.getAttribute && node.getAttribute('data-wd-chart-kind');
    if (chart) return ({ bar: '柱状图', chartline: '折线图', pie: '饼状图' })[chart] || '图表';
    var txt = (node.textContent || '').replace(/\s+/g, ' ').trim();
    if (txt) return txt.slice(0, 22);
    var tag = node.tagName;
    var map = { DIV: '容器', IMG: '图片', SVG: '图形', P: '段落', H1: '标题', H2: '标题', SPAN: '标签' };
    return map[tag] || tag.toLowerCase();
  }

  function renderLayers() {
    var host = $('layer-list');
    if (!host) return;
    var nodes = layerNodes();
    var countEl = $('layers-count');
    if (countEl) countEl.textContent = nodes.length ? nodes.length + ' 个' : '';
    host.innerHTML = '';
    if (!nodes.length) return;

    /* 视觉上「上层在上」，所以倒序显示 */
    nodes.slice().reverse().forEach(function (n) {
      var row = el('div', {
        class: 'layer-item' + (isSelected(n) ? ' active' : '') +
          (n.style.display === 'none' ? ' hidden-layer' : ''),
        draggable: 'true',
        title: layerLabel(n),
      });
      row.appendChild(el('span', { class: 'layer-ico', text: layerIcon(n) }));
      row.appendChild(el('span', { class: 'layer-name', text: layerLabel(n) }));

      var lockBtn = el('button', {
        class: 'layer-btn' + (n.hasAttribute('data-wd-locked') ? ' on' : ''),
        title: n.hasAttribute('data-wd-locked') ? '解锁' : '锁定',
        text: n.hasAttribute('data-wd-locked') ? '🔒' : '🔓',
      });
      lockBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        setSelection([n]);
        toggleLockSelection();
        renderLayers();
      });
      row.appendChild(lockBtn);

      var eyeBtn = el('button', {
        class: 'layer-btn' + (n.style.display === 'none' ? '' : ' on'),
        title: n.style.display === 'none' ? '显示' : '隐藏',
        text: n.style.display === 'none' ? '◌' : '◉',
      });
      eyeBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        setSelection([n]);
        applyStyle({ display: n.style.display === 'none' ? '' : 'none' }, '切换可见性');
        renderLayers();
      });
      row.appendChild(eyeBtn);

      row.addEventListener('click', function (e) {
        if (e.shiftKey) {
          if (isSelected(n)) setSelection(E.selection.filter(function (x) { return x !== n; }));
          else setSelection(E.selection.concat([n]));
        } else {
          setSelection([n]);
        }
        renderLayers();
      });
      row.addEventListener('dblclick', function () {
        setSelection([n]);
        if ((n.textContent || '').trim()) beginTextEdit(n);
      });

      /* 拖动重排图层 */
      row.addEventListener('dragstart', function (e) {
        E.layerDrag = n;
        try { e.dataTransfer.setData('text/plain', 'wd-layer'); } catch (err) { /* ignore */ }
        e.dataTransfer.effectAllowed = 'move';
      });
      row.addEventListener('dragover', function (e) {
        if (!E.layerDrag || E.layerDrag === n) return;
        e.preventDefault();
        var r = row.getBoundingClientRect();
        var above = (e.clientY - r.top) < r.height / 2;
        row.classList.toggle('layer-drop-above', above);
        row.classList.toggle('layer-drop-below', !above);
      });
      row.addEventListener('dragleave', function () {
        row.classList.remove('layer-drop-above', 'layer-drop-below');
      });
      row.addEventListener('drop', function (e) {
        e.preventDefault();
        var src = E.layerDrag;
        E.layerDrag = null;
        row.classList.remove('layer-drop-above', 'layer-drop-below');
        if (!src || src === n) return;
        var r = row.getBoundingClientRect();
        var above = (e.clientY - r.top) < r.height / 2;
        reorderLayer(src, n, above);
      });

      host.appendChild(row);
    });
  }

  /* 把 src 放到 ref 的上方 / 下方（「上方」在绘制顺序里意味着更晚绘制） */
  function reorderLayer(src, ref, above) {
    var parent = ref.parentNode;
    if (src.parentNode !== parent) return;
    if (above) parent.insertBefore(src, ref.nextSibling);
    else parent.insertBefore(src, ref);
    refreshOverlay();
    renderLayers();
    commit('调整图层顺序');
  }

  /* ══════════════════════════════════════════════════════════════════════
     7. 文字编辑
     ══════════════════════════════════════════════════════════════════════ */

  var PLAIN_TEXT_OK = (function () {
    try {
      var d = document.createElement('div');
      d.setAttribute('contenteditable', 'plaintext-only');
      return d.contentEditable === 'plaintext-only';
    } catch (e) { return false; }
  })();

  /* 排版文字：找到该点上真正该编辑的那个块。
     坑：不能只认「双击命中的那个元素」。课件里的标题经常是
     `<h1>文字<em>强调</em></h1>` 这种中间夹着行内标签的写法，
     `pickAt` 会返回最内层的 <em>，而 <em> 是行内排版标签、根本不该单独选中，
     结果就是「双击标题进不去编辑」，用户只能反复双击试。
     所以这里从命中的节点往上找到最近的可编辑文字块。 */
  function textBlockFor(node, x, y) {
    var win = frameWin();
    var n = node;
    while (n && n !== rootEl()) {
      /* 表格单元格：不管有没有文字都算一个可编辑的块。
         下面那条「必须有文字」是为了防止误选容器，但对空单元格正好是反效果 ——
         空单元格没有文字 → 被跳过 → 往上落到整张表 → 表又有块级子元素 → 彻底找不到。 */
      if (n.tagName === 'TD' || n.tagName === 'TH') return n;
      if (isSelectable(n, win) && (n.textContent || '').trim() && !hasBlockChildren(n, win)) return n;
      n = n.parentElement;
    }
    /* 命中的元素自己就有块级子元素 → 往里找真正的那段文字 */
    if (node && x != null) {
      var inner = pickTextBlockInside(node, x, y);
      if (inner) return inner;
    }
    /* 兜底：容器自己带裸文本、块状子元素里又找不到可编辑块 → 就编辑容器本身。
       典型是 <div class="f" style="display:flex"><span>1</span>×<span>1</span></div>：
       那个「×」的宿主就是这个容器（不属于任何子元素），
       而 pickTextBlockInside 只遍历元素，找不到它 ——
       双击就退化成「选中了但进不去编辑」。 */
    if (node && hasOwnText(node)) return node;
    return null;
  }

  function beginTextEdit(node, caretXY) {
    if (!node) return;
    endTextEdit(true);
    E.editing = node;
    E.editingBackup = node.innerHTML;
    node.setAttribute('contenteditable', PLAIN_TEXT_OK ? 'plaintext-only' : 'true');
    node.setAttribute('spellcheck', 'false');
    node.setAttribute('data-wd-editing', '1');
    node.style.cursor = 'text';
    /* 显式放开选中：课件里常写了 user-select:none（为了做遮罩层），
       不覆盖掉的话双击选词、拖选整段全都失效 —— 就是「很难操作」的另一半。 */
    node.style.userSelect = 'text';
    node.style.webkitUserSelect = 'text';

    /* ⚠ 顺序很关键：必须**先 focus 再设选区**。
       反过来做（先 addRange 再 focus）时，focus 会把刚设的光标冲掉，
       表现为「双击进去了但光标乱跳 / 选不中想选的字」——非常难用。 */
    node.focus({ preventScroll: true });

    var sel = frameWin().getSelection();
    var range = frameDoc().createRange();
    if (caretXY) {
      /* 落在双击的那个词上，而不是每次都跳到末尾 */
      var r = caretPositionAt(node, caretXY.x, caretXY.y);
      if (r) { sel.removeAllRanges(); sel.addRange(r); }
      else { range.selectNodeContents(node); range.collapse(false); sel.removeAllRanges(); sel.addRange(range); }
    } else {
      range.selectNodeContents(node);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }

    node.addEventListener('keydown', onEditKeyDown, true);
    node.addEventListener('blur', onEditBlur, true);
    node.addEventListener('input', onEditInput, true);
    refreshOverlay();
    setStatusHint('编辑文字中：Enter 换行 · Esc 结束 · 点空白处也可结束');
  }

  /* 双击选词：按双击点定位到具体位置，失败则退回节点末尾 */
  function caretPositionAt(node, x, y) {
    var win = frameWin();
    var doc = frameDoc();
    try {
      if (win.caretPositionFromPoint) {
        var pos = win.caretPositionFromPoint(x, y);
        /* 只在命中子树之内才采信，否则会跳到无关的兄弟节点上 */
        if (pos && pos.offsetNode && node.contains(pos.offsetNode)) {
          var r = doc.createRange();
          r.setStart(pos.offsetNode, pos.offset);
          r.collapse(true);
          return r;
        }
      } else if (doc.caretRangeFromPoint) {
        var r2 = doc.caretRangeFromPoint(x, y);
        if (r2 && node.contains(r2.startContainer)) return r2;
      }
    } catch (e) { /* 拿不到就退回末尾 */ }
    return null;
  }

  function onEditInput() {
    if (!E.editing) return;
    store.setDirty(true);
    refreshOverlaySoon();
  }

  function onEditKeyDown(ev) {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      endTextEdit(true);
    } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      endTextEdit(true);
    }
    ev.stopPropagation();
  }

  function onEditBlur() {
    setTimeout(function () {
      if (E.editing) endTextEdit(true);
    }, 0);
  }

  function endTextEdit(apply) {
    var node = E.editing;
    if (!node) return;
    E.editing = null;
    node.removeEventListener('keydown', onEditKeyDown, true);
    node.removeEventListener('blur', onEditBlur, true);
    node.removeEventListener('input', onEditInput, true);
    node.removeAttribute('contenteditable');
    node.removeAttribute('data-wd-editing');
    node.removeAttribute('spellcheck');
    node.style.cursor = '';
    node.style.userSelect = '';
    node.style.webkitUserSelect = '';
    setStatusHint(null);

    if (apply) {
      if (node.innerHTML !== E.editingBackup) {
        commit('修改文字');
      } else {
        syncSlideDoc();
      }
    } else {
      node.innerHTML = E.editingBackup;
    }
    refreshOverlay();
  }

  /* ══════════════════════════════════════════════════════════════════════
     8. 键盘
     ══════════════════════════════════════════════════════════════════════ */

  /* 判断按键是否应该由「正在输入的输入框」吞掉。
     注意：不能用 ev.target —— 事件从 iframe 冒泡过来时 target 可能是 body 或帧里的元素，
     并不等于真正的焦点元素。以 document.activeElement 为准，并且只对
     真正需要输入的控件放行（复选框、按钮、颜色选择器不该吞掉 Delete / 方向键）。 */
  function isTypingTarget(ev) {
    var ae = document.activeElement;
    if (!ae) return false;
    var tag = ae.tagName;
    var type = (ae.getAttribute && ae.getAttribute('type') || '').toLowerCase();
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      return type === 'text' || type === 'number' || type === 'search' ||
             type === 'url' || type === 'email' || type === 'password' || type === '';
    }
    if (ae.isContentEditable) return true;
    if (ae === document.body) return false;
    /* 兜底：事件目标本身是文本输入控件 */
    var t = ev && ev.target;
    if (t && t.tagName === 'INPUT') {
      var tt = (t.getAttribute && t.getAttribute('type') || '').toLowerCase();
      return tt === 'text' || tt === 'number' || tt === 'search' || tt === '' || tt === undefined;
    }
    return false;
  }

  function onKeyDown(ev) {
    if (!$('modal').hidden || !$('present').hidden) return;
    var mod = ev.ctrlKey || ev.metaKey;

    /* 防御：正常情况下拖动结束会把 E.drag 清空。
       万一某条路径漏了收尾（指针在窗口外松开、焦点被抢走等），
      E.drag 会一直挂着，而下面大部分分支都以「不在拖动中」为前提 ——
      结果就是快捷键集体失灵。宁可丢掉一次拖动，也不能让编辑器卡死。 */
    if (E.drag && !E.drag.pointerDown) {
      onDragEnd();
    }

    /* 纯输入框：只有「不需要修饰键」的那批快捷键让路；
       Ctrl+S / Ctrl+E 这类全局快捷键仍然生效，否则用户在输入框里按 Ctrl+S 会毫无反应。 */
    if (isTypingTarget(ev) && !mod) {
      if (ev.key === 'Escape') { /* 允许 Esc 收起面板 */ }
      else return;
    }

    if (mod && ev.key.toLowerCase() === 'z') {
      ev.preventDefault();
      if (ev.shiftKey) doRedo(); else doUndo();
      return;
    }
    if (mod && ev.key.toLowerCase() === 'y') { ev.preventDefault(); doRedo(); return; }
    if (mod && ev.key.toLowerCase() === 's') { ev.preventDefault(); saveProject(); return; }
    if (mod && ev.key.toLowerCase() === 'o') { ev.preventDefault(); $('file-input').click(); return; }
    if (mod && ev.shiftKey && ev.key.toLowerCase() === 'e') { ev.preventDefault(); doExportNativePptx(); return; }
    if (mod && ev.key.toLowerCase() === 'e') { ev.preventDefault(); doExportPptx(); return; }
    if (mod && ev.key.toLowerCase() === 'a') {
      if (E.selection.length) { ev.preventDefault(); E.selection[0].focus(); }
      return;
    }
    if (mod && ev.key.toLowerCase() === 'd') {
      if (E.selection.length) { ev.preventDefault(); duplicateSelection(); }
      return;
    }
    if (mod && ev.key.toLowerCase() === 'c') {
      if (E.selection.length) { ev.preventDefault(); copySelection(); }
      return;
    }
    if (mod && ev.key.toLowerCase() === 'v') {
      if (E.clipboard) { ev.preventDefault(); pasteSelection(); }
      return;
    }
    /* 图层顺序：Ctrl+] 上移一层，Ctrl+[ 下移一层 */
    if (mod && (ev.key === ']' || ev.key === '}')) {
      if (E.selection.length) { ev.preventDefault(); layerAction('up'); }
      return;
    }
    if (mod && (ev.key === '[' || ev.key === '{')) {
      if (E.selection.length) { ev.preventDefault(); layerAction('down'); }
      return;
    }
    /* ? 打开快捷键一览（Shift+/ 也是 ?） */
    if (ev.key === '?' || (ev.shiftKey && ev.key === '/')) {
      ev.preventDefault();
      showShortcuts();
      return;
    }
    if (ev.key === 'Escape') {
      if (E.editing) { endTextEdit(true); return; }
      if (E.selection.length) { clearSelection(); return; }
      return;
    }
    if (ev.key === 'Delete' || ev.key === 'Backspace') {
      if (E.selection.length && !E.editing) { ev.preventDefault(); deleteSelection(); }
      return;
    }
    if (/^Arrow/.test(ev.key)) {
      if (!E.selection.length || E.editing) return;
      ev.preventDefault();
      var step = ev.shiftKey ? 10 : 1;
      var dx = ev.key === 'ArrowLeft' ? -step : ev.key === 'ArrowRight' ? step : 0;
      var dy = ev.key === 'ArrowUp' ? -step : ev.key === 'ArrowDown' ? step : 0;
      E.selection.forEach(function (n) {
        var r = n.getBoundingClientRect();
        repositionElement(n, r.left + dx, r.top + dy);
      });
      refreshOverlay();
      updateInspectorValues();
      nudgePending = true;
      debouncedNudgeCommit();
      return;
    }
    /* 页面导航 */
    if (ev.key === 'PageDown' || (mod && ev.key === 'ArrowDown')) { ev.preventDefault(); goSlide(store.current + 1); }
    if (ev.key === 'PageUp' || (mod && ev.key === 'ArrowUp')) { ev.preventDefault(); goSlide(store.current - 1); }
    if (mod && ev.key === '0') { ev.preventDefault(); E.stage.fit(); updateZoomLabel(); emitLayout(); }
    /* 顶栏的「面板」按钮已移除，一键显隐两侧改用 Ctrl+\ */
    if (mod && ev.key === '\\') { ev.preventDefault(); if (E.toggleBothPanels) E.toggleBothPanels(); }
    if (mod && (ev.key === '=' || ev.key === '+')) { ev.preventDefault(); zoomBy(1.15); }
    if (mod && ev.key === '-') { ev.preventDefault(); zoomBy(1 / 1.15); }
    if (ev.key === 'F5') { ev.preventDefault(); startPresent(); }
  }

  /* 微调的落库被延迟了 500ms（避免按住方向键时历史栈刷屏），
     但模型里的 slide.doc 在这 500ms 内还是旧的。
     用户若在这段时间里按 Ctrl+Z，`store.undo()` 会因为 `hIndex === 0` 直接返回 false，
     表现为「撤销没反应」；等 debounce 到点，又把**改动之后**的快照推进去，
     于是之后按撤销也回不到原位 —— 实测就是「怎么按都没用」。

     所以凡是**要读模型**的动作（撤销 / 重做 / 保存 / 导出）都必须先把待办的落库做掉。 */
  var nudgePending = false;
  var debouncedNudgeCommit = U.debounce(function () {
    if (!nudgePending) return;
    nudgePending = false;
    commit('微调位置');
  }, 500);

  function flushNudgeCommit() {
    if (!nudgePending) return;
    nudgePending = false;
    commit('微调位置');
  }

  /* ══════════════════════════════════════════════════════════════════════
     9. 元素操作
     ══════════════════════════════════════════════════════════════════════ */

  function deleteSelection() {
    if (!E.selection.length) return;
    E.selection.forEach(function (n) { if (n.parentNode) n.parentNode.removeChild(n); });
    clearSelection();
    commit('删除元素');
    toast('已删除元素', 'ok', 1600);
  }

  function duplicateSelection() {
    if (!E.selection.length) return;
    var clones = E.selection.map(function (n) {
      var c = n.cloneNode(true);
      c.removeAttribute('data-wd-orig-pos');
      c.removeAttribute('data-wd-orig-static');
      n.parentNode.insertBefore(c, n.nextSibling);
      var st = c.style;
      if (st.position === 'absolute') {
        st.left = (U.parsePx(st.left, 0) + 24) + 'px';
        st.top = (U.parsePx(st.top, 0) + 24) + 'px';
      }
      return c;
    });
    setSelection(clones);
    commit('复制元素');
  }

  var clip = null;
  function copySelection() { E.clipboard = E.selection.map(function (n) { return n.cloneNode(true); }); toast('已复制 ' + E.clipboard.length + ' 个元素', 'ok', 1600); }

  function pasteSelection() {
    if (!E.clipboard || !E.clipboard.length) return;
    var root = rootEl();
    var clones = E.clipboard.map(function (n) {
      var c = n.cloneNode(true);
      c.removeAttribute('data-wd-orig-pos');
      c.removeAttribute('data-wd-orig-static');
      var st = c.style;
      if (st.position === 'absolute') {
        st.left = (U.parsePx(st.left, 0) + 32) + 'px';
        st.top = (U.parsePx(st.top, 0) + 32) + 'px';
      }
      root.appendChild(c);
      return c;
    });
    setSelection(clones);
    commit('粘贴元素');
  }

  /* 图层顺序。
     早期版本只实现了 front/back，菜单里的「上移一层 / 下移一层」直接落空；
     而且它只改 z-index —— 对本来没有 z-index 的兄弟元素完全无效
     （z-index:auto 的元素按 DOM 顺序绘制，光设 z-index 不会赢过它们）。
     所以：先按绘制顺序做兄弟重排，再补一次 z-index 兜底。 */
  function paintedOrder(node) {
    var root = rootEl();
    if (!root) return [];
    return Array.prototype.filter.call(root.children, function (c) {
      return !U.shouldSkip(c) && isSelectable(c, frameWin());
    });
  }

  function zOf(node) {
    var z = parseInt(node.style.zIndex, 10);
    return isNaN(z) ? null : z;
  }

  function layerAction(kind) {
    if (!E.selection.length) return;
    var root = rootEl();
    if (!root) return;

    if (kind === 'front' || kind === 'back') {
      E.selection.forEach(function (n) {
        n.style.zIndex = String(kind === 'front' ? nextZ() : nextZ(true));
        if (kind === 'front') root.appendChild(n);
        else root.insertBefore(n, root.firstChild);
      });
      refreshOverlay();
      commit(kind === 'front' ? '置于顶层' : '置于底层');
      return;
    }

    /* up / down：与相邻的同级元素交换绘制顺序 */
    var moved = 0;
    E.selection.forEach(function (n) {
      var domSibs = Array.prototype.slice.call(n.parentNode.children);
      var domIdx = domSibs.indexOf(n);
      if (kind === 'up') {
        if (domIdx < 0 || domIdx >= domSibs.length - 1) return;
        var after = domSibs[domIdx + 1];
        n.parentNode.insertBefore(after, n);
        var zn = zOf(n), za = zOf(after);
        /* 两者都有显式 z-index 时，光换 DOM 顺序不够，z-index 也要交换 */
        if (zn !== null && za !== null && zn >= za) {
          n.style.zIndex = String(za);
          after.style.zIndex = String(zn);
        }
      } else {
        if (domIdx <= 0) return;
        var before = domSibs[domIdx - 1];
        n.parentNode.insertBefore(n, before);
        var zn2 = zOf(n), zb = zOf(before);
        if (zn2 !== null && zb !== null && zn2 <= zb) {
          n.style.zIndex = String(zb);
          before.style.zIndex = String(zn2);
        }
      }
      moved++;
    });
    if (!moved) { toast(kind === 'up' ? '已经在最上层了' : '已经在最下层了', 'info', 1500); return; }
    refreshOverlay();
    updateInspectorValues();
    commit(kind === 'up' ? '上移一层' : '下移一层');
  }

  var zCounter = 1000;
  function nextZ(back) { return back ? --zCounter - 1000 : ++zCounter; }

  /* 对齐 / 分布（多选时相对选区包围盒，单选时相对画布） */
  function alignAction(kind) {
    if (!E.selection.length) return;
    var s = E.stage.scale;
    var boxes = E.selection.map(function (n) {
      var r = n.getBoundingClientRect();
      return { node: n, x: r.left, y: r.top, w: r.width, h: r.height };
    });
    var bounds;
    if (boxes.length > 1) {
      bounds = boxes.reduce(function (a, b) {
        var x1 = Math.min(a.x, b.x), y1 = Math.min(a.y, b.y);
        var x2 = Math.max(a.x + a.w, b.x + b.w), y2 = Math.max(a.y + a.h, b.y + b.h);
        return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
      }, { x: Infinity, y: Infinity, w: 0, h: 0 });
    } else {
      bounds = { x: 0, y: 0, w: W, h: H };
    }

    if (kind === 'dist-h' || kind === 'dist-v') {
      if (boxes.length < 3) { toast('分布需要至少 3 个元素', 'warn'); return; }
      var horiz = kind === 'dist-h';
      /* 按位置排序后，用「第一个起点 → 最后一个终点」作为分布区间。
         不要用外接矩形：两者在正常数据下等价，但写清楚意图后
         不会因为 extents 计算方式变化而悄悄错位。 */
      boxes.sort(function (a, b) { return horiz ? a.x - b.x : a.y - b.y; });
      var first = boxes[0];
      var last = boxes[boxes.length - 1];
      var start = horiz ? first.x : first.y;
      var end = horiz ? (last.x + last.w) : (last.y + last.h);
      var total = boxes.reduce(function (n, b) { return n + (horiz ? b.w : b.h); }, 0);
      var gap = (end - start - total) / (boxes.length - 1);
      var cursor = start;
      boxes.forEach(function (b) {
        if (horiz) repositionElement(b.node, cursor, b.y);
        else repositionElement(b.node, b.x, cursor);
        cursor += (horiz ? b.w : b.h) + gap;
      });
    } else {
      boxes.forEach(function (b) {
        var nx = b.x, ny = b.y;
        if (kind === 'left') nx = bounds.x;
        else if (kind === 'hcenter') nx = bounds.x + (bounds.w - b.w) / 2;
        else if (kind === 'right') nx = bounds.x + bounds.w - b.w;
        else if (kind === 'top') ny = bounds.y;
        else if (kind === 'vcenter') ny = bounds.y + (bounds.h - b.h) / 2;
        else if (kind === 'bottom') ny = bounds.y + bounds.h - b.h;
        repositionElement(b.node, nx, ny);
      });
    }
    refreshOverlay();
    updateInspectorValues();
    commit('对齐元素');
  }

  /* ══════════════════════════════════════════════════════════════════════
     10. 缩略图轨
     ══════════════════════════════════════════════════════════════════════ */

  var thumbTimer = null;

  function scheduleThumbs() {
    if (thumbTimer) clearTimeout(thumbTimer);
    thumbTimer = setTimeout(function () { renderRailThumbs(); }, 220);
  }

  /* 重建左栏。
     这里原来每次都 `rail.innerHTML = ''` 再逐个重建，而缩略图是**异步**回填的：
     commit() 里 renderRail() 与 scheduleThumbs() 还会连着各触发一次。
     于是旧的那批 `.then` 回调会把 <img> 写进已经脱离文档的 .thumb-box，
     新建的盒子一个图都没有 —— 表现就是左栏「没渲染全」/闪一下才出来。
     现在：页数与页 id 都没变时**原地更新**，只动 active 态与标题；
     只有增删页 / 换文档时才整体重建。 */
  function renderRail() {
    var rail = $('rail');
    var empty = $('rail-empty');
    if (!store.model) {
      rail.innerHTML = '';
      empty.hidden = false;
      $('slide-count').textContent = '0';
      return;
    }
    empty.hidden = true;
    $('slide-count').textContent = String(store.count());

    var slides = store.model.slides;
    var items = $$('.rail-item', rail);
    var sameShape = items.length === slides.length &&
      items.every(function (it, i) { return it.getAttribute('data-id') === slides[i].id; });

    if (sameShape) {
      items.forEach(function (it, i) {
        it.classList.toggle('active', i === store.current);
        it.setAttribute('data-index', String(i));
        it.title = slides[i].title || slides[i].name;
        var num = it.querySelector('.rail-num');
        if (num) num.textContent = String(i + 1);
      });
    } else {
      rail.innerHTML = '';
      slides.forEach(function (slide, i) {
        rail.appendChild(buildRailItem(slide, i));
      });
    }

    /* 两条路径都要刷缩略图 —— 早前只在「全量重建」那条路上刷，
       于是「原地更新」之后左栏就不再更新缩略图了。 */
    scheduleThumbs();

    var active = rail.querySelector('.rail-item.active');
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
  }

  function buildRailItem(slide, i) {
    var box = el('div', { class: 'thumb-box' });
    var item = el('div', {
      class: 'rail-item' + (i === store.current ? ' active' : ''),
      'data-index': i,
      'data-id': slide.id,
      draggable: 'true',
      title: slide.title || slide.name,
      onclick: function (ev) {
        if (ev.target.closest('.rail-actions')) return;
        goSlide(i);
      }
    }, [
      box,
      el('span', { class: 'rail-num', text: String(i + 1) }),
      el('div', { class: 'rail-actions' }, [
        el('button', { class: 'mini-btn', title: '复制此页', text: '⧉', onclick: function (ev) { ev.stopPropagation(); duplicateSlide(i); } }),
        el('button', { class: 'mini-btn', title: '删除此页', text: '✕', onclick: function (ev) { ev.stopPropagation(); doDeleteSlide(i); } })
      ])
    ]);

    item.addEventListener('dragstart', function (ev) {
      ev.dataTransfer.effectAllowed = 'move';
      ev.dataTransfer.setData('text/plain', String(i));
      item.classList.add('drag-src');
    });
    item.addEventListener('dragend', function () {
      item.classList.remove('drag-src');
      $$('.rail-item').forEach(function (n) {
        n.classList.remove('drag-over-before', 'drag-over-after');
      });
    });
    item.addEventListener('dragover', function (ev) {
      ev.preventDefault();
      var r = item.getBoundingClientRect();
      var after = ev.clientY > r.top + r.height / 2;
      item.classList.toggle('drag-over-after', after);
      item.classList.toggle('drag-over-before', !after);
    });
    item.addEventListener('dragleave', function () {
      item.classList.remove('drag-over-before', 'drag-over-after');
    });
    item.addEventListener('drop', function (ev) {
      ev.preventDefault();
      var from = parseInt(ev.dataTransfer.getData('text/plain'), 10);
      if (isNaN(from)) return;
      var r = item.getBoundingClientRect();
      var after = ev.clientY > r.top + r.height / 2;
      var to = after ? i + 1 : i;
      if (from < to) to--;
      if (from === to) return;
      store.moveSlide(from, to);
      goSlide(store.current);
    });

    return item;
  }

  /* 缩略图异步回填。
     每次调用领一个 generation 号，回调落地时按当前真实状态判断这张图还能不能用：
       · generation 过期 → 左栏被重建过，这批作废（下一批会重新生成）
       · 生成时是「当前页」、落地时已经翻页 → 实时截图作废，**退回静态缩略图**
       · 盒子被换掉（重排 / 换文档）→ 作废
     关键：翻页这种「图本身还有效、只是来源不对」的情况要**换源重算**而不是直接丢弃 ——
     早前这里直接 return，结果上一页的缩略图永远空着（表现为「有页面没内容」）。 */
  var thumbGen = 0;
  function renderRailThumbs() {
    var rail = $('rail');
    if (!rail || !store.model) return;
    var gen = ++thumbGen;
    var items = $$('.rail-item', rail);
    items.forEach(function (item) {
      var i = parseInt(item.getAttribute('data-index'), 10);
      var slide = store.slideAt(i);
      if (!slide) return;
      var box = item.querySelector('.thumb-box');
      if (!box) return;

      function put(url) {
        if (!url) return;
        if (gen !== thumbGen) return;
        if (!item.parentNode || item.getAttribute('data-index') !== String(i)) return;
        var old = box.querySelector('.thumb-poster');
        if (old && old.parentNode) old.parentNode.removeChild(old);
        box.appendChild(el('img', { class: 'thumb-poster', src: url, alt: '' }));
      }

      var isCurrent = (i === store.current) && E.stage && E.stage.ready;
      var job = isCurrent ? liveStagePreview() : WD.render.thumbnail(slide);
      job.then(function (url) {
        /* 翻页了：这张实时截图不能用了，但这一格不能就这么空着 —— 退回静态缩略图 */
        if (isCurrent && i !== store.current) {
          WD.render.thumbnail(slide).then(put);
          return;
        }
        put(url);
      });
    });
  }

  /* 当前页直接用舞台里已经布局好的 DOM 生成缩略图，编辑时即时可见 */
  function liveStagePreview() {
    var root = E.stage.getRoot();
    var win = E.stage.getWin();
    if (!root || !win) return WD.render.thumbnail(store.slide());
    return WD.render.rasterizeRootSlice(root, win, WD.render.THUMB_WIDTH)
      .then(function (canvas) { return canvas ? canvas.toDataURL('image/png') : null; })
      .catch(function () { return WD.render.thumbnail(store.slide()); });
  }

  /* ══════════════════════════════════════════════════════════════════════
     11. 页面导航与舞台装载
     ══════════════════════════════════════════════════════════════════════ */

  var loadingToken = 0;

  /* 舞台当前显示的是**哪一页**。
     判重必须靠页 id，不能靠文档字符串 ——
     goSlide 开头那句 syncSlideDoc() 会把活的舞台 DOM 重新序列化回 slide.doc，
     同一份内容序列化出来的字符串可能与上次 setHtml 时用的那一份不同
     （属性顺序、注入的 data-wd-* 标记都会变）。
     拿字符串比，「没变」会被误判成「变了」，于是该跳过的重画照跑不误 ——
     实测正是这样：按下移修好了（1 → 0），上移仍是 1。 */
  var mountedSlideId = null;

  /* 装载完成之后要刷的那些界面。抽出来是因为下面有一条**不重载**的捷径，
     两条路径都得走同一套收尾，否则跳过重载就会漏刷新。 */
  function afterStageLoad() {
    bindFrameEvents();
    updateStatus();
    updateInspector();
    refreshOverlay();
    renderLayers();
    clearGuides();
  }

  /* force = true 表示「模型刚被重建，舞台里那份可能已经不准了」，
     一律重新装载。撤销 / 重做 / 删页 / 载入 / 增页 / 复制页走这条。 */
  function loadStage(force) {
    var slide = store.slide();
    if (!slide || !E.stage) return Promise.resolve();
    var token = ++loadingToken;
    clearSelection();
    E.editing = null;
    /* 换页即退出绘制态。
       绘制工具是挂在**帧文档**上的，切页会整份换掉帧文档：
       工具留着的话，用户在新的一页上随手一拖就会画出一条谁也没想要的笔迹
       （而且此时提示与十字光标都不在，没有任何「还在绘制态」的反馈）。
       宁可他再点一次菜单，也不要留下一个看不见的、会吃掉拖拽的模式。 */
    if (global.WD && global.WD.drawTool) global.WD.drawTool.stop();
    /* 有内容时要收起空状态遮罩，否则它盖在舞台上方 */
    $('stage-empty').hidden = true;
    /* 底部状态条的「放映」按钮同理：没有文档可放映时不出现 */
    $('btn-present').hidden = false;

    /* ★ 舞台显示的就是这一页 —— 别再 setHtml。
       这条捷径修的是「**上下切换幻灯片会二次渲染**」：
         「上移 / 下移」按钮和缩略图拖动重排走的是
         `store.moveSlide(...)` + `goSlide(store.current)`，
         moveSlide 只重排模型并把 current 挪到新位置，
         舞台里装的那份文档**一个字都没变** ——
         但 goSlide 里 store.goto 因为 next === current 直接 return，
         loadStage 却照跑不误，于是 iframe 重载、画面重画、
         入场动画再放一遍。用户看到的就是「动一下闪一下」。
       实测（1600×950，3 页素材，每页一个 fadeUp 入场）：
         切到别页             重画 1 次，画面变了   ← 本来就该重画
         点当前已激活的缩略图  重画 1 次，画面没变   ← 白重画
         「上移」当前页        重画 1 次，画面没变   ← 白重画
         「下移」当前页        重画 1 次，画面没变   ← 白重画
       修完上移/下移/点当前项都是 0 次，真换页仍是 1 次。 */
    if (!force && mountedSlideId === slide.id) {
      afterStageLoad();
      return Promise.resolve();
    }

    return E.stage.setHtml(slide.doc).then(function () {
      if (token !== loadingToken) return;
      mountedSlideId = slide.id;
      afterStageLoad();
    });
  }

  function goSlide(i) {
    if (!store.model) return;
    var n = store.count();
    if (i < 0 || i >= n) return;
    syncSlideDoc();
    store.goto(i);
    renderRail();
    loadStage().then(function () {
      /* 缩略图必须在**舞台装载完成之后**刷新。
         当前页的缩略图是拿活的舞台 DOM 栅格化的，
         在 loadStage() 之前刷会把上一页的画面当成这一页的缩略图。 */
      renderRailThumbs();
    });
  }

  function bindFrameEvents() {
    var doc = frameDoc();
    if (!doc || doc.__wdBound === E.stage.frame) return;
    doc.__wdBound = E.stage.frame;

    doc.addEventListener('pointerdown', onFramePointerDown, true);
    doc.addEventListener('pointermove', onFramePointerMove, true);
    doc.addEventListener('pointerleave', onFramePointerLeave, true);
    doc.addEventListener('dblclick', onFrameDblClick, true);

    /* 框选是在帧内起手的，后续 pointermove / pointerup 同样落在帧里，
       父页 window 收不到 —— 这里把它们换算成父页坐标后转交给框选逻辑。 */
    doc.addEventListener('pointermove', function (ev) {
      if (!marqueeState) return;
      var sr = E.stage.el.getBoundingClientRect();
      var s = E.stage.scale;
      onMarqueeMove({
        clientX: sr.left + ev.clientX * s,
        clientY: sr.top + ev.clientY * s,
        altKey: ev.altKey,
        preventDefault: function () { if (ev.preventDefault) ev.preventDefault(); }
      });
    }, true);
    doc.addEventListener('pointerup', function () {
      if (marqueeState) onMarqueeEnd();
    }, true);
    doc.addEventListener('pointercancel', function () {
      if (marqueeState) onMarqueeEnd();
    }, true);
    /* 右键菜单：**必须在帧内监听**。
       右键 MenuContext 不跨文档冒泡 —— 在帧内派发的 contextmenu 到不了父页的
       #stage-frame（实测 stage-frame / document 上的监听计数都是 0），
       所以画布上的右键只有这里收得到；父页那个监听只管帧外那一圈留白。
       坐标这里已经是**帧内坐标**（帧视口≈1920×1080 画布），正好就是 pickAt
       与 doc.elementFromPoint 认的那一套，不需要再换算。
       菜单本身仍按父页坐标定位：帧内坐标点 × scale + stageRect 即父页 client 坐标。 */
    doc.addEventListener('contextmenu', function (ev) {
      var loc = frameToClient(ev.clientX, ev.clientY);
      if (!loc) return;                 /* 舞台未就绪：保持浏览器默认菜单 */
      ev.preventDefault();
      openCanvasContextMenu(pickAt(ev.clientX, ev.clientY), loc);
    }, true);
    /* 阻止帧内链接跳转 */
    doc.addEventListener('click', function (ev) {
      var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
      if (a) { ev.preventDefault(); toast('编辑态下不会跳转链接：' + a.getAttribute('href'), 'info', 2200); }
    }, true);

    /* 键盘桥接：点进画布后焦点会落在 iframe 上，此时按键事件在**帧文档**里派发，
       父页 window 完全收不到 —— 表现就是「点一下画布之后 Delete / 方向键 / Ctrl+D 全部失灵」。
       把帧内的 keydown 转交给父页处理，保证快捷键不依赖于焦点落在哪一侧。 */
    doc.addEventListener('keydown', function (ev) {
      if (ev.__wdBridged) return;
      /* 文本编辑态交给 beginTextEdit 自己的处理器，避免重复处理 */
      if (E.editing) return;
      var clone = {
        key: ev.key, code: ev.code, ctrlKey: ev.ctrlKey, metaKey: ev.metaKey,
        shiftKey: ev.shiftKey, altKey: ev.altKey, target: ev.target,
        preventDefault: function () { ev.preventDefault(); },
        stopPropagation: function () { ev.stopPropagation(); },
        __wdBridged: true
      };
      onKeyDown(clone);
    }, true);
  }

  function onFramePointerDown(ev) {
    if (ev.button !== 0) return;
    /* 绘制态下整条画布事件归 WD.drawTool 管：选区不要动、框选不要起、
       拖动更不要开始 —— 这里和 capture 阶段抢在 drawTool 之前，
       早 return 才不会把绘制吞掉。 */
    if (global.WD && global.WD.drawTool && global.WD.drawTool.active()) return;
    var doc = frameDoc();
    if (E.editing && E.editing.contains(ev.target)) return;

    /* 格式刷优先：在改变选区之前套用样式 */
    if (painter) {
      var ptarget = pickAt(ev.clientX, ev.clientY);
      if (ptarget && tryPaint(ptarget)) {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
    }

    E.selectionBefore = E.selection.length;
    var hit = pickAt(ev.clientX, ev.clientY);
    if (!hit) {
      if (E.editing) endTextEdit(true);
      /* 空白处按下：不直接清空选区，而是开始框选。
         单击（没拖动）时由 onMarqueeEnd 收尾为「取消选择」，
         拖动则框选 —— 一处逻辑同时覆盖两种意图。 */
      beginMarqueeFromFrame(ev);
      return;
    }
    if (E.editing) {
      if (E.editing === hit) return;
      endTextEdit(true);
    }

    if (ev.shiftKey || ev.ctrlKey || ev.metaKey) {
      if (isSelected(hit)) setSelection(E.selection.filter(function (n) { return n !== hit; }));
      else setSelection(E.selection.concat([hit]));
    } else if (!isSelected(hit)) {
      setSelection([hit]);
    }

    ev.preventDefault();
    ev.stopPropagation();
    beginDrag('move', ev);
  }

  function onFramePointerMove(ev) {
    if (E.drag || E.editing) return;
    /* 绘制态下光标由 WD.drawTool 固定成十字线：
       这段是「悬停反馈」，它按命中结果改写 body.cursor，
       会把绘制光标覆盖掉（悬停到文字上就变 I 形，看起来像没进绘制态）。 */
    if (global.WD && global.WD.drawTool && global.WD.drawTool.active()) return;
    var doc = frameDoc();
    if (!doc) return;
    var hit = pickAt(ev.clientX, ev.clientY);
    /* 光标直接由本次命中结果决定，不做「变化才更新」的短路 ——
       空白处 pickAt 返回 null（假值），配合 hover 缓存很容易漏掉一次更新，
       结果就是「从元素移到空白，光标还停在 move」。 */
    E.hover = hit;
    /* 光标按「这里能做什么」来给：
       有文字 → text（双击就能改字），
       只是色块 / 图片 → move（拖得动），
       空白 → crosshair（可以拉框选）。 */
    doc.body.style.cursor = !hit ? 'crosshair' : hoverCursorFor(hit);
  }

  function hoverCursorFor(node) {
    if (!node) return 'crosshair';
    var locked = node.hasAttribute('data-wd-locked');
    if ((node.textContent || '').trim()) return 'text';
    return locked ? 'not-allowed' : 'move';
  }

  function onFramePointerLeave() {
    E.hover = null;
    var doc = frameDoc();
    if (doc && !E.drag) doc.body.style.cursor = '';
  }

  /* 命中的那个点所在的表格单元格（表格里点任何一格都算）。
     必须用 elementFromPoint 直接问，不能靠 pickAt —— pickAt 命中的是**整张表**
     （单击要选表才能拖动），而双击进编辑要的是「哪一格」。 */
  function cellAt(x, y) {
    var doc = frameDoc();
    if (!doc) return null;
    var hit;
    try { hit = doc.elementFromPoint(x, y); } catch (e) { return null; }
    var n = hit, guard = 0;
    while (n && guard++ < 8) {
      if (n.tagName === 'TD' || n.tagName === 'TH') return n;
      n = n.parentElement;
    }
    return null;
  }

  function onFrameDblClick(ev) {
    var hit = pickAt(ev.clientX, ev.clientY);
    if (!hit) return;
    ev.preventDefault();
    ev.stopPropagation();

    /* 图表：双击是「去右栏改数据」，不是弹框。
       选区一变，右栏那段就渲染好；双击只负责把它唤到眼前。 */
    if (hit.hasAttribute && hit.hasAttribute('data-wd-chart')) {
      setSelection([hit]);
      focusChartPanel();
      return;
    }

    /* 公式：双击直接打开 LaTeX 编辑弹窗（带上当前源码）。
       公式的「内容」是 LaTeX 源（存在 data-wd-latex），不是 DOM textContent —
       走 textBlockFor 会卡在空的 MathML 上什么也改不了。 */
    if (hit.getAttribute && hit.getAttribute('data-wd-added') === 'formula') {
      setSelection([hit]);
      openLatexDialog(hit.getAttribute('data-wd-latex') || '', hit);
      return;
    }

    /* 表格：双击落在**哪一格**就编辑哪一格。
       空单元格没有文字，原来那条「必须有文字才认」的规则会直接把它跳过，
       表现就是「只有第一行能填，后面全进不去」。 */
    var cell = cellAt(ev.clientX, ev.clientY);
    if (cell) {
      setSelection([cell]);
      beginTextEdit(cell, { x: ev.clientX, y: ev.clientY });
      return;
    }

    setSelection([hit]);
    /* 一律走 textBlockFor：不管 pickAt 命中的是标题本体、还是中间的 <em> 行内标签，
       都能落到真正可编辑的那块文字上；双击点带给 beginTextEdit 用来落光标。 */
    var block = textBlockFor(hit, ev.clientX, ev.clientY);
    if (block) {
      if (block !== hit) setSelection([block]);
      beginTextEdit(block, { x: ev.clientX, y: ev.clientY });
    } else {
      setStatusHint('这个元素没有可直接编辑的文字，先选中里面的子元素再双击');
    }
  }

  function pickTextBlockInside(node, x, y) {
    var win = frameWin();
    var walker = node.ownerDocument.createTreeWalker(node, NodeFilter.SHOW_ELEMENT, null);
    var n, best = null;
    while ((n = walker.nextNode())) {
      if (!isSelectable(n, win)) continue;
      if ((n.textContent || '').trim() && !hasBlockChildren(n, win)) {
        var r = n.getBoundingClientRect();
        if (x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2) {
          if (!best || n.contains(best)) best = n;
        }
      }
    }
    return best;
  }

  function updateStatus() {
    var slide = store.slide();
    $('sb-slide').textContent = slide ? ('第 ' + (store.current + 1) + ' / ' + store.count() + ' 页 · ' + (slide.title || '')) : '—';
    $('sb-size').textContent = W + ' × ' + H + ' px';
    updateZoomLabel();
  }

  function updateZoomLabel() {
    if (!E.stage) return;
    $('zoom-label').textContent = Math.round(E.stage.scale * 100) + '%';
  }

  /* 缩放：所有入口（Ctrl+±、底部的 − ＋、宿主桥的 set-zoom）都走这一条。
     缩放比变了要报一次布局 —— 宿主顶栏那个「画布 NN%」靠它更新。
     注意**不能**把 emitLayout 塞进 updateZoomLabel：那个函数在跟随动画里
     每帧都会被调（画布逐帧重新适配），塞进去就变成每帧一条 layout 回报。 */
  function zoomBy(factor) {
    if (!E.stage) return 0;
    var f = Number(factor);
    if (!isFinite(f) || f <= 0) return E.stage.scale;
    var s = E.stage.zoomBy(f);
    updateZoomLabel();
    emitLayout();
    return s;
  }

  /* 底部状态条的默认提示。保持短 —— 它在栏里只占一小截，
     太长会把左边的页码/尺寸挤到省略号里。 */
  var SB_HINT_DEFAULT = '双击编辑 · 拖动移动 · 角点缩放';
  function setStatusHint(text) {
    $('sb-hint').textContent = text || SB_HINT_DEFAULT;
  }

  var refreshOverlaySoon = (function () {
    var pending = false;
    return function () {
      if (pending) return;
      pending = true;
      U.raf(function () { pending = false; refreshOverlay(); });
    };
  })();

  /* ══════════════════════════════════════════════════════════════════════
     12. 属性检查器
     ══════════════════════════════════════════════════════════════════════ */

  var SWATCHES = [
    '#ffffff', '#f5f7fa', '#e3e8ef', '#8b95a4', '#5b6472', '#31445c', '#1e2a3a', '#10141a', '#000000',
    '#f2994a', '#f7a600', '#ef4444', '#c9302c', '#ec4899', '#a855f7', '#5b8def', '#2f80ed', '#0ea5e9',
    '#27ae60', '#84cc16', '#eab308', '#fde68a', '#fee2e2', '#dbeafe', '#d1fae5', '#f3e8ff', 'transparent'
  ];

  function initSwatches() {
    var host = $('swatches');
    if (!host) return;
    host.innerHTML = '';
    SWATCHES.forEach(function (c) {
      var b = el('button', {
        class: 'swatch',
        title: c,
        onclick: function () {
          if (c === 'transparent') {
            applyStyle({ backgroundColor: '' });
          } else {
            applyStyle({ backgroundColor: c });
          }
        }
      });
      if (c === 'transparent') {
        b.style.background = 'repeating-conic-gradient(#e3e8ef 0% 25%, #ffffff 0% 50%) 50% / 8px 8px';
      } else {
        b.style.backgroundColor = c;
      }
      host.appendChild(b);
    });
    /* 色板只给「常用的那些」，真要任意色还是得开色盘。
       这里复用检查器那个「填充」原生取色器（#f-fill）：点它等于点填充色格，
       input/change 已经有整套落样式 + 撤销的处理，颜色真源只有一处。 */
    var custom = el('button', {
      class: 'swatch swatch-pick', title: '自定义颜色…（开色盘）',
      onclick: function () {
        var pick = $('f-fill');
        if (pick) pick.click();
      }
    });
    custom.textContent = '+';
    host.appendChild(custom);
  }

  function initFontOptions() {
    var sel = $('f-font');
    if (!sel) return;
    sel.innerHTML = '';
    sel.appendChild(el('option', { value: '', text: '（继承）' }));
    var used = collectFonts();
    var list = used.concat(U.CJK_FONTS.filter(function (f) { return used.indexOf(f) < 0; }));
    list.forEach(function (f) {
      sel.appendChild(el('option', { value: f, text: f }));
    });
  }

  function collectFonts() {
    var doc = frameDoc();
    var out = [];
    if (!doc) return out;
    var seen = Object.create(null);
    var nodes = doc.querySelectorAll('*');
    for (var i = 0; i < nodes.length; i++) {
      var cs;
      try { cs = frameWin().getComputedStyle(nodes[i]); } catch (e) { continue; }
      var fam = U.primaryFamily(cs.fontFamily);
      if (fam && !seen[fam]) { seen[fam] = true; out.push(fam); }
      if (out.length > 14) break;
    }
    return out;
  }

  /* ══════════════════════════════════════════════════════════════════════
     动画面板（整页翻页效果 + 元素入场效果）

     两种模式共用一段：
       没选中元素 → 整页的翻页效果，值存在 slide.transition（三态）
       选中元素   → 该元素的入场，值存在节点属性 data-wd-anim-set（三态）

     为什么存成节点属性而不是「每页一个效果列表」：动画本来就是长在元素身上的。
     存成属性，序列化整个 DOM 时自动跟着走，撤销 / 复制页 / 存盘都不用额外维护；
     列表方案则要额外同步一份，加进来容易、删掉容易漏。

     三态和翻页效果是同一个坑：「自动」不是一个真的效果值，而是一种状态。
       属性缺省        = 自动（回退到读 HTML 里的 CSS 入场动画）
       {"k":"none"}    = 显式不要（哪怕 HTML 里有 CSS 动画）
       {"k":"fade",…}  = 用户指定
     直接把 'auto' 写进属性，导出会查不到效果表而**静默失效** —— 不报错，
     只是动画没了，最难查。所以属性里只放真值。 */
  var TRANSITION_LABELS = {
    fade: '淡入', dissolve: '溶解', cut: '瞬间切换',
    pushL: '自左推入', pushR: '自右推入', pushU: '自下推入', pushD: '自上推入',
    wipeL: '自左擦除', wipeR: '自右擦除', wipeU: '自下擦除', wipeD: '自上擦除',
    zoomIn: '缩放放大'
  };

  var EL_ANIM_LABELS = {
    none: '无', fade: '淡入', zoom: '缩放放大',
    'fly:up': '自下飞入', 'fly:down': '自上飞入',
    'fly:left': '自右飞入', 'fly:right': '自左飞入'
  };

  /* 「执行顺序」三态。值存进**独立**的节点属性 data-wd-anim-tr
     （不塞进 data-wd-anim-set —— 那个属性缺省就等于「自动」）。
     三个都是逐元素的 —— 同一页里 A 串在 B 后面、C 和 B 同时，都合法。
     缺省 with 就是加这个控件之前唯一的行为，所以老文件不受影响。 */
  var EL_TRIGGER_TIPS = {
    with: '与上一个同时开演',
    after: '紧接上一个演完再开演（自动接龙）',
    click: '等下一次单击才开演（自己占一次点击）'
  };

  /* 节点上的执行顺序；没有就是「与上方同时」 */
  function animTriggerOf(node) {
    if (!node || !node.getAttribute) return null;
    var t = node.getAttribute('data-wd-anim-tr');
    return (t === 'after' || t === 'click') ? t : (t === 'with' ? 'with' : null);
  }

  /* 读节点上的手动动画设置；null = 没设（自动） */
  function elAnimOf(node) {
    if (!node || !node.getAttribute) return null;
    var raw = node.getAttribute('data-wd-anim-set');
    if (!raw) return null;
    var o = null;
    try { o = JSON.parse(raw); } catch (e) { return null; }
    if (!o || !o.k) return null;
    return o;
  }

  /* 面板上显示的 effect 值：'auto' | 'none' | 'fade' | 'fly:up' | … */
  function elAnimEffectOf(o) {
    if (!o) return 'auto';
    if (o.k === 'fly') return 'fly:' + (o.dir || 'up');
    return o.k;
  }

  function clampDur(v, dflt, lo, hi) {
    var n = parseInt(v, 10);
    if (isNaN(n)) return dflt;
    return Math.max(lo, Math.min(hi, n));
  }

  /* 「动画」页里的元素入场段：选中元素时才出现。
     整页切换特效在另一个页签里（见 renderAnimBar），两段互不影响。 */
  function renderAnimPanel(hasModel, hasSel) {
    var secEl = $('sec-anim');
    if (secEl) secEl.hidden = !hasSel;

    if (!hasSel) return;

    /* 元素：入场效果。取选区第一个作为代表 —— 多选时各元素可能本来就不一样，
       显示第一个的值，改的时候一起改过去。 */
    var node = selected();
    var o = elAnimOf(node);
    var eff = elAnimEffectOf(o);
    var esel = $('f-el-anim');
    esel.value = eff;
    /* 执行顺序是**正交**的设定：效果可以停在「自动」（跟 HTML 走），
       同时照样指定它「在上一个之后演」。所以它单独存 data-wd-anim-tr，
       不塞进 data-wd-anim-set —— 那个属性缺省就等于「自动」，
       塞进去就得发明第四态，三态不可压扁的老坑会重新长出来。
       读取顺序：手动设置里的 tr 优先，其次独立属性，都没有就是 with。 */
    $('f-el-anim-trigger').value = (o && o.tr) || animTriggerOf(node) || 'with';
    $('f-el-anim-dur').value = o && o.dur ? o.dur : '';
    $('f-el-anim-delay').value = o && o.delay ? o.delay : '';
    $('f-el-anim-ease').value = (o && o.ease) || 'ease-out';

    var controlsEnabled = (eff !== 'auto' && eff !== 'none');
    /* ⚠ 执行顺序**不跟着效果一起禁用**。
       早先它和时长/延迟一起挂在 controlsEnabled 上，于是「自动」这个
       **默认**档位下它永远是灰的 —— 而「自动」恰恰是绝大多数元素的状态，
       等于这个新控件在真实素材上基本没法用。
       顺序对自动识别的动画同样有意义（"这个淡入要在上一个之后出来"）。 */
    $('f-el-anim-trigger').disabled = false;
    $('f-el-anim-dur').disabled = !controlsEnabled;
    $('f-el-anim-delay').disabled = !controlsEnabled;
    $('f-el-anim-ease').disabled = !controlsEnabled;

    var etip = $('el-anim-tip');
    var autoSpec = WD.pptx._internals.animationSpecOf(node);
    /* 预览按钮只看「有没有动画可播」，不看是不是手动设的。 */
    $('btn-anim-preview').disabled = !autoSpec;

    /* 「用识别到的」：auto 模式 + HTML 里识别出了东西时出现 —— 让用户
       一键把 CSS 识别的结果**固化**成手动设置（之后 dur/delay 才能改）。
       早先只有"留 auto"或"全手动填一遍"两条路，这条桥是断的。 */
    var mat = $('btn-anim-materialize');
    if (mat) {
      var showMat = (eff === 'auto') && !!autoSpec;
      mat.hidden = !showMat;
      if (showMat) mat.textContent = '用识别到的（' + presetNameOfSpec(autoSpec) + '）';
    }

    if (!etip) return;
    var trNow = $('f-el-anim-trigger').value || 'with';
    var trTxt = trNow === 'with' ? '' : ('；' + EL_TRIGGER_TIPS[trNow]);
    if (eff !== 'auto') {
      if (o && o.k === 'none') {
        etip.textContent = '这个元素导出时没有入场动画（即使 HTML 里有动画也不带）';
        return;
      }
      etip.textContent = ('导出为「' + (EL_ANIM_LABELS[eff] || eff) + '」，' +
        (o && o.dur ? (o.dur / 1000).toFixed(2) + ' 秒' : '默认时长') +
        (o && o.delay ? ('，延迟 ' + (o.delay / 1000).toFixed(2) + ' 秒') : '') + trTxt);
      return;
    }
    etip.textContent = (autoSpec
      ? ('跟随 HTML：识别为「' + (presetNameOfSpec(autoSpec)) + '」，' + autoSpec.dur + ' 毫秒')
      : 'HTML 里没识别到这个元素的入场动画，导出时不带动画') + trTxt;
  }

  /* 切换页的 chip 高亮 + 速度回填 + 顶栏「切换」按钮上的小蓝点。
     ★ 这组控件原来住在顶栏第三行（#anim-bar，默认 hidden，点「切换」才展开），
       现在是右栏「切换」页里的常驻内容 —— 所以这里**不能**再用 #anim-bar 的
       hidden 当总开关：那一页没被选中时整个 pane 是 hidden，
       但 chip 的高亮值必须照样跟着 slide.transition 走，
       否则切到那一页会看到一片没高亮的旧状态。
     id（anim-bar-spd / anim-bar-tip）与落进 slide.transition 的链路全部沿用，
     只有「按 data-row 分组找 chip」这一处因为分组容器换了而要同步。 */
  function renderAnimBar() {
    var slide = store.slide();
    var cur = (slide && (slide.transition === undefined || slide.transition === null))
      ? 'auto' : (slide ? slide.transition : 'auto');
    /* 切换速度 */
    var spd = $('anim-bar-spd');
    if (spd && slide) spd.value = slide.transitionSpd || '';
    /* chip 高亮：分成「基础 / 方向」两组，按 data-row 分组找 */
    $$('.anim-chips[data-row] .anim-chip').forEach(function (b) {
      b.classList.toggle('on', b.getAttribute('data-anim') === cur);
    });
    /* 顶栏「切换」按钮上的小蓝点：当前页设了「非默认」切换时亮起来。
       「默认」= auto（也就是跟着 HTML 走、没设过）—— 跟 chip 高亮的
       on 状态分开看，dot 是更广义的"本页动过这个设置"提示。 */
    var dot = $('btn-anim-slide-dot');
    if (dot) {
      var custom = (cur !== '' && cur !== 'auto');
      dot.hidden = !custom;
    }
    /* 顶端 tip：告诉用户「自动」会跟 HTML 走、其余直接生效 */
    var tip = $('anim-bar-tip');
    if (tip) {
      if (cur === 'auto') {
        var doc = null;
        try { doc = E.stage && E.stage.getDoc ? E.stage.getDoc() : null; } catch (e) { doc = null; }
        var auto = doc ? WD.pptx._internals.autoTransitionOf(doc) : null;
        tip.textContent = auto
          ? ('自动 → 跟着 HTML 根容器识别为「' + TRANSITION_LABELS[auto] + '」')
          : '点上方任一效果，会立即套用并演示';
      } else if (cur === '' || cur === 'cut') {
        tip.textContent = cur === '' ? '这一页不设切换' : '瞬间切换（无过渡）';
      } else {
        tip.textContent = '点上方任一效果，会立即套用并演示';
      }
    }
  }

  /* ── 动画窗格 ─────────────────────────────────────────────────────
     参照 PowerPoint 的「动画窗格」。右栏那一段管的是「**选中元素**怎么进场」，
     要看整页到底谁先谁后、谁在等单击，只能逐个点元素去猜；
     这里把整页这一串按**真实播放顺序**列出来，每行自带触发方式。

     ★ 顺序不是 DOM 顺序，是**播放顺序**。
       tr='click' 的单元自带一个点击闸门，整组都排在自动组**之后**；
       组内再按各自的 delay 升序。所以必须按 (闸门组号, delay) 复合排序，
       直接照 DOM 顺序列，界面上是 1-2-3、PPTX 里却是 2-1-3 —— 那就白做了。 */
  var AP_TRIGGER_META = {
    with:  { label: '与上一动画同时', short: '同时' },
    after: { label: '上一动画之后',   short: '之后' },
    click: { label: '单击时',         short: '单击' }
  };

  function animPaneItems() {
    var doc = null;
    try { doc = E.stage && E.stage.getDoc ? E.stage.getDoc() : null; } catch (e) { doc = null; }
    if (!doc) return [];
    var nodes = doc.querySelectorAll('[data-wd-anim], [data-wd-anim-set], [data-wd-anim-tr]');
    var tl = animTimeline(nodes, true);
    var gate = 0, out = [];
    tl.forEach(function (it) {
      if (it.tr === 'click') gate++;
      out.push({ node: it.node, spec: it.spec, tr: it.tr, at: it.at, gate: gate });
    });
    /* 稳定排序：同组同时刻保持 DOM 顺序（现代 V8 的 sort 是稳定的） */
    out.sort(function (a, b) { return (a.gate - b.gate) || (a.at - b.at); });
    return out;
  }

  function animTargetLabel(node) {
    var t = '';
    try { t = (node.textContent || '').replace(/\s+/g, ' ').trim(); } catch (e) { t = ''; }
    if (t) return t.length > 16 ? t.slice(0, 16) + '…' : t;
    var tag = '';
    try { tag = (node.tagName || '').toLowerCase(); } catch (e) { tag = ''; }
    return tag || '元素';
  }

  function animEffectLabel(node, spec) {
    var o = elAnimOf(node);
    var eff = elAnimEffectOf(o);
    if (eff === 'none') return '无';
    if (eff === 'auto') return presetNameOfSpec(spec);
    return EL_ANIM_LABELS[eff] || eff;
  }

  function renderAnimPane() {
    var pane = $('anim-pane');
    /* 早先这里是 `if (!pane || pane.hidden) return;` —— 动画窗格那时是浮层，
       默认 hidden，所以拿 hidden 当「没开就别画」的开关。
       现在它是「动画」页里的**常驻区块**，hidden 恒为 false，这条判断已经
       没有任何含义；留着反而会让人以为「不在动画页就不用刷新」——
       而那正是下面这条链路的病根：设置完入场效果、切到动画页看到的仍是旧清单。
       所以现在无条件重画：清单的代价只是几十行 DOM，换来「设完就出现」。 */
    if (!pane) return;
    var items = animPaneItems();
    var list = $('ap-list');
    var empty = $('ap-empty');
    var count = $('ap-count');
    var sel = E.selection[0] || null;
    var gates = 0, clicks = 0;
    items.forEach(function (it) { if (it.gate > gates) { gates = it.gate; clicks++; } });
    if (count) count.textContent = String(items.length);
    if (empty) empty.hidden = items.length > 0;
    var hint = $('ap-hint');
    if (hint) {
      hint.textContent = clicks
        ? (items.length + ' 条动画 · ' + (clicks + 1) + ' 次单击放完。' +
           '点一行 = 在画布上选中它；压暗的那几行是与上一条同时演出的。')
        : '点一行 = 在画布上选中它。列表顺序就是实际播放顺序。';
    }
    if (!list) return;
    while (list.firstChild) list.removeChild(list.firstChild);

    var prevGate = -1, prevAt = null;
    items.forEach(function (it, i) {
      /* ⚠ 必须把「分组」画出来，不能平铺成一行一个。
         「与上一动画同时」不是排下一条 —— 它和上一条**同一时刻**开演。
         用户把第 2 条设成「单击时」，第 3 条的「同时」就会跟着一起等那次单击
         （导出层的 splitTriggerGroups 就是这么归组的）。
         平铺的话界面读成 1 → 2 → 3，实际是 1 → (单击) → 2 和 3 一起 ——
         顺序对了但语义完全读错，比顺序错更坑。 */
      if (it.gate !== prevGate) {
        var div = document.createElement('div');
        div.className = 'ap-div';
        if (it.gate > 0) {
          var lbl = document.createElement('span');
          lbl.textContent = '第 ' + (it.gate + 1) + ' 次单击时';
          div.appendChild(lbl);
        }
        list.appendChild(div);
        prevGate = it.gate;
        prevAt = null;
      }
      var sameAsPrev = (prevAt !== null && it.at === prevAt);
      prevAt = it.at;

      var meta = AP_TRIGGER_META[it.tr] || AP_TRIGGER_META.with;
      var name = animEffectLabel(it.node, it.spec);
      var row = document.createElement('div');
      row.className = 'ap-row' + (sameAsPrev ? ' sim' : '') + (it.node === sel ? ' on' : '');
      row.setAttribute('data-ap-i', String(i));
      /* 触发方式交给 CSS 画小圆点用（不同系统下 emoji 字形/颜色都不一样） */
      row.setAttribute('data-ap-tr', it.tr);
      row.title = (i + 1) + '. ' + meta.label + ' · ' + name + ' · ' + animTargetLabel(it.node) +
                  (sameAsPrev ? '（与上一条同时）' : '');

      var num = document.createElement('span');
      num.className = 'ap-num'; num.textContent = String(i + 1);
      var ico = document.createElement('span');
      ico.className = 'ap-ico'; ico.title = meta.label;
      var eff = document.createElement('span');
      eff.className = 'ap-eff'; eff.textContent = name;
      var tgt = document.createElement('span');
      tgt.className = 'ap-tgt'; tgt.textContent = animTargetLabel(it.node);

      /* 行内的「开始」下拉：改这一行的执行顺序，不必切回右栏再找控件。
         下拉里只放**短词**（同时 / 之后 / 单击）—— 右栏只有 225px 宽，
         完整说法「与上一动画同时」会把整行撑破；完整说法留在 title 里。 */
      var tr = document.createElement('select');
      tr.className = 'ap-tr';
      tr.title = '开始：什么时候演这一条';
      ['with', 'after', 'click'].forEach(function (v) {
        var op = document.createElement('option');
        op.value = v;
        op.textContent = AP_TRIGGER_META[v].short;
        op.title = AP_TRIGGER_META[v].label;
        if (v === it.tr) op.selected = true;
        tr.appendChild(op);
      });
      /* stopPropagation 是必须的 —— 否则改下拉会顺带把「点行 = 选中」也触发。 */
      tr.addEventListener('click', function (e) { e.stopPropagation(); });
      tr.addEventListener('change', function () { applyTriggerTo(it.node, tr.value); });
      row.appendChild(num); row.appendChild(ico);
      row.appendChild(eff); row.appendChild(tgt); row.appendChild(tr);
      list.appendChild(row);
    });
  }

  /* 行内下拉改执行顺序。'with' 是缺省，写进去等于白占一个属性，直接删。 */
  function applyTriggerTo(node, v) {
    if (!node || !node.setAttribute) return;
    if (v === 'with') node.removeAttribute('data-wd-anim-tr');
    else node.setAttribute('data-wd-anim-tr', v);
    commit('修改动画顺序');
    /* 顺序变了，列表次序可能跟着变（click 组会整体后移）—— 必须重画 */
    renderAnimPane();
    renderAnimPanel(!!store.model, E.selection.length > 0);
  }

  /* 强制重画动画窗格清单。
     早先这里还兼着「浮层开合」，现在动画窗格是右栏「动画」页里的常驻区块
     （没有 hidden 可切），只剩「重画」这一件事 —— 名字从 toggle 改成 refresh，
     免得后来的人以为它还能关。 */
  function refreshAnimPane() {
    var pane = $('anim-pane');
    if (!pane) return;
    renderAnimPane();
  }

  function presetNameOfSpec(s) {
    if (!s) return '';
    if (s.scale) return '缩放放大';
    if (s.dy) return s.dy > 0 ? '自下飞入' : '自上飞入';
    if (s.dx) return s.dx > 0 ? '自右飞入' : '自左飞入';
    return '淡入';
  }

  /* 把下拉框上的选择写回节点。'auto' → 删属性（回退到 CSS 识别）。 */
  function applyElemAnim() {
    if (!E.selection.length) return;
    var eff = $('f-el-anim').value;
    /* 方向**只**从效果下拉框上取：fly:up / fly:down / fly:left / fly:right
       四个值本身就把方向编进去了。这里曾经还有一个独立的「飞入方向」框，
       而它拿到的是上一次残留的选择，写回去就把刚选的方向盖掉了 ——
       「自右飞入」点下去存下来还是自下飞入。方向框已删，这个覆盖也没了。 */
    var dir = eff.indexOf('fly:') === 0 ? eff.slice(4) : 'up';
    var tr = $('f-el-anim-trigger').value || 'with';
    var dur = clampDur($('f-el-anim-dur').value, 0, 120, 4000);
    var delay = clampDur($('f-el-anim-delay').value, 0, 0, 6000);
    var ease = $('f-el-anim-ease').value || 'ease-out';
    E.selection.forEach(function (n) {
      if (!n || !n.setAttribute) return;
      /* 顺序单独存 data-wd-anim-tr：效果停在「自动」时照样能指定顺序。
         'with' 就是缺省，写进去等于白占一个属性，直接删。 */
      if (tr === 'with') n.removeAttribute('data-wd-anim-tr');
      else n.setAttribute('data-wd-anim-tr', tr);
      if (eff === 'auto') { n.removeAttribute('data-wd-anim-set'); return; }
      var o;
      if (eff === 'none') o = { k: 'none' };
      else if (eff.indexOf('fly:') === 0) o = { k: 'fly', dir: dir };
      else o = { k: eff };
      if (o.k !== 'none') { o.dur = dur || 500; o.delay = delay; o.ease = ease; }
      n.setAttribute('data-wd-anim-set', JSON.stringify(o));
    });
    commit('修改元素动画');
    renderAnimPanel(true, true);
    /* ★ 必须立刻重画动画清单。
       「本页动画清单」是右栏里那块整页入场列表 —— 用户在上面的下拉里
       给元素设了入场效果，期望的是**当场**在清单里看到这一行。
       早先这里只调了 renderAnimPanel（管上面那段控件），漏了清单，
       于是「设完效果、清单还是空的」—— 行内改「开始」那条路（applyTriggerTo）
       反而刷了，两处行为不一致。
       凡是能改到「这个元素有没有入场动画」的入口，都得跟这一句。 */
    renderAnimPane();
  }

  /* 效果下拉框变了：立刻落盘并演一遍。
     选「自下飞入」和选「缩放」的区别，看一眼比读文字快得多。
     「无」不演 —— 那里根本没有动画可演，硬播一遍只会让人以为设置没生效。 */
  function onEffAnimChange() {
    var eff = this.value;
    applyElemAnim();
    if (eff !== 'none') scheduleAutoPreview(E.selection);
  }

  /* animationSpecOf() 给的是导出层的 spec：{kind, dur, delay, dx?, dy?, scale?}。
     反推成检查器上能选的 kind（与方向），方便「用识别到的」一键固化。

     符号约定必须和 manualSpecOf() 严格对齐（那边是正向：dir → dx/dy）：
       dir:'left'  = 自右往左 = 从右边飞入 → spec.dx = +D*W
       dir:'right' = 自左往右 = 从左边飞入 → spec.dx = -D*W
       dir:'up'    = 自下往上 = 从下边飞入 → spec.dy = +D*H
       dir:'down'  = 自上往下 = 从上边飞入 → spec.dy = -D*H
     这里横向早先写反了（dx>0 → 'right'），于是「从右边飞入」固化完变成
     从左边飞入 —— 界面上标签跟着一起错，实测 dx:+60 固化后成了 -384。 */
  function specToManual(spec) {
    if (!spec) return null;
    var o = { dur: spec.dur || 500, delay: spec.delay || 0, ease: 'ease-out' };
    if (spec.scale) { o.k = 'zoom'; return o; }
    if (spec.dx) { o.k = 'fly'; o.dir = spec.dx > 0 ? 'left' : 'right'; return o; }
    if (spec.dy) { o.k = 'fly'; o.dir = spec.dy > 0 ? 'up' : 'down'; return o; }
    o.k = 'fade';
    return o;
  }

  /* 画布预览：用 Web Animations API 播一遍。
     不用 CSS animation —— 编辑台的画面是「定格的终态」，
     往节点上挂 CSS 动画会被定帧逻辑立刻 currentTime=endTime + pause()，
     点了预览什么都不会动。WAAPI 的动画独立于样式表，定帧逻辑管不到它。

     预览的对象是 animationSpecOf() 的结果（手动优先于 CSS 识别），
     **不是只认手动设置** —— 「自动」是默认状态，也是真实素材的常态，
     早先把按钮在自动模式下直接禁用，等于大多数情况下根本没得预览。
     同理，无位移可选时给一个小的 zoom，让「淡入」之外的效果也看得出来。 */
  function previewElemAnim() {
    var node = selected();
    if (!node) return;
    var spec = WD.pptx._internals.animationSpecOf(node);
    if (!spec) { toast('这个元素没有入场动画可预览', 'warn'); return; }
    playPreview(node, spec, 0);
    toast('预览中（编辑器里只示意效果，PPTX 放映才是最终样子）');
  }

  /* 把一页的元素按「执行顺序」排成一条时间线。
     规则必须和导出层 timingXml 的分组一致 —— 那里才是最终放映的地方，
     两边算法不一致的话「预览看着对、导出来不对」又变成一句空话。
       with  = 与上方同时（留在当前波）
       after = 上一波最晚结束处起新波（每个效果时长不同，按最长的算接龙点）
       click = 自己一组
     splitClick=false（编辑台预览）时 click 当成「立即开演」：预览里根本没有
     「下一次单击」这个动作，硬等下去就是点了预览整页不动，用户只会以为设置坏了。
     splitClick=true（放映态 / 导出）时 click 另起一组，at 相对它自己那组算。

     返回的 extra 是「除自己 delay 之外还要额外等多久」——
     playPreview 内部会自己再加一次 spec.delay，所以这里要把那部分扣掉，
     否则每个效果都会被推迟一整个 spec.delay。 */
  function animTimeline(nodes, splitClick) {
    var out = [], waveStart = 0, waveEnd = 0;
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var spec = WD.pptx._internals.animationSpecOf(node);
      if (!spec) continue;
      var tr = spec.tr || 'with';
      if (tr === 'click' && splitClick) { waveStart = 0; waveEnd = 0; }
      /* 预览会把时长钳到 400–1200ms（见 playPreview），接龙点也得按钳完的算，
         否则「之后」的下一个会比时间线预期的早收一大截，接龙就断了。 */
      var dur = U.clamp(Math.round(spec.dur || 500), 400, 1200);
      var own = Math.max(0, Number(spec.delay) || 0);
      var at;
      if (tr === 'after') { at = waveEnd + own; waveStart = at; }
      else at = waveStart + own;
      if (at + dur > waveEnd) waveEnd = at + dur;
      out.push({ node: node, spec: spec, tr: tr, at: at, extra: at - own });
    }
    return out;
  }

  /* 整页预览：把本页所有带动画的元素按「执行顺序」排成一条时间线播一遍。
     「这一页动起来」比逐个点元素快得多，也是最常想确认的事。 */
  function previewSlideAnim() {
    var doc = null;
    try { doc = E.stage && E.stage.getDoc ? E.stage.getDoc() : null; } catch (e) { doc = null; }
    if (!doc) return;
    var nodes = doc.querySelectorAll('[data-wd-anim], [data-wd-anim-set], [data-wd-anim-tr]');
    var tl = animTimeline(nodes, false);
    var n = 0, nClick = 0;
    for (var i = 0; i < tl.length; i++) {
      playPreview(tl[i].node, tl[i].spec, tl[i].extra);
      n++;
      if (tl[i].tr === 'click') nClick++;
    }
    if (!n) { toast('这一页没有识别到入场动画', 'warn'); return; }
    toast('正在预览本页 ' + n + ' 个元素的入场动画' +
      (nClick ? '（其中 ' + nClick + ' 个「点击后」按立即开演处理，点击要等真的放映）' : ''));
  }

  function cancelPreview(node) {
    if (node.__wdPreview) { try { node.__wdPreview.cancel(); } catch (e) {} node.__wdPreview = null; }
    if (node.__wdPreviewTimer) { clearTimeout(node.__wdPreviewTimer); node.__wdPreviewTimer = null; }
  }

  /* 播一遍，播完停一小会儿再撤掉动画。
     不留那一下停顿的话，终态一闪而过，人还没看清就没了 ——
     「预览看不出来」有一半是这个原因。 */
  function playPreview(node, spec, extraDelay) {
    var frames = previewFramesOf(node, spec);
    if (!frames) return false;
    var dur = U.clamp(Math.round(spec.dur || 500), 400, 1200);
    try {
      cancelPreview(node);
      var a = node.animate(frames, {
        duration: dur,
        delay: (extraDelay || 0) + (spec.delay || 0),
        /* 缓动用 spec.ease（manual > 自动识别 > 默认 ease-out）。
           自动识别阶段没存缓动，spec.ease 可能是 undefined，落到 ease-out。 */
        easing: spec.ease || 'ease-out'
      });
      node.__wdPreview = a;
      a.onfinish = function () {
        node.__wdPreviewTimer = setTimeout(function () { node.__wdPreview = null; }, 350);
      };
      return true;
    } catch (e) { return false; }
  }

  /* 预览关键帧。位移按**元素自身尺寸**给，不用固定 70px：
     70px 在 1920×1080 的页面上只有 3.6%，小元素上很明显、整页元素上等于没动。
     方向沿用规格里的正负号，只把幅度放大到看得清。 */
  function previewFramesOf(node, spec) {
    var r = null;
    try { r = node.getBoundingClientRect(); } catch (e) { r = null; }
    var base = r ? Math.max(r.width, r.height) : 240;
    var off = U.clamp(Math.round(base * 0.22), 60, 360);
    if (spec.dx || spec.dy) {
      var dx = spec.dx > 0 ? off : (spec.dx < 0 ? -off : 0);
      var dy = spec.dy > 0 ? off : (spec.dy < 0 ? -off : 0);
      return [{ opacity: 0, transform: 'translate(' + dx + 'px,' + dy + 'px)' },
              { opacity: 1, transform: 'translate(0px,0px)' }];
    }
    if (spec.scale) {
      /* 缩放幅度同样抬到看得见的程度，但下限留在 0.9 —— 再大就不像同一个动画了 */
      var s = Math.min(0.9, Math.max(0.5, spec.scale));
      return [{ opacity: 0, transform: 'scale(' + s + ')' },
              { opacity: 1, transform: 'scale(1)' }];
    }
    return [{ opacity: 0 }, { opacity: 1 }];
  }

  function updateInspector() {
    var hasModel = !!store.model;
    var wasSlide = $('sec-slide').hidden;
    var wasEl = $('sec-element').hidden;
    var wasChart = $('sec-chart').hidden;
    $('sec-slide').hidden = !hasModel;
    var hasSel = E.selection.length > 0 && !E.editing;
    $('sec-element').hidden = !hasSel;
    $('sec-empty').hidden = hasSel || !hasModel;
    updateInspTitle();
    updateCtxBar(hasModel, hasSel);
    updateFormatBar();

    /* 分区「刚刚变为相关」时自动展开：选中元素就把元素段摊开，切到页面就把页面段摊开。
       已经相关的不重复展开（否则每次刷新都会覆盖用户的手动收起）。
       图层段永远相关，所以这里不碰它。 */
    if (wasSlide && hasModel) autoExpandSection('sec-slide');
    if (wasEl && hasSel) autoExpandSection('sec-element');

    /* 幻灯片区 */
    if (hasModel) {
      var slide = store.slide();
      var bg = slideBackground();
      var hex = bg ? U.toHex(bg) : '#ffffff';
      var st = $('f-slide-bg');
      if ($('f-slide-bg-text') !== document.activeElement) {
        st.value = /^#[0-9a-f]{6}$/i.test(hex) ? hex : '#ffffff';
        $('f-slide-bg-text').value = bg ? (U.isOpaque(bg) ? U.toHex(bg) : U.toHexA(bg)) : 'transparent';
      }
      $('f-notes').value = slide.notes || '';
      $('f-slide-layout').value = slide.layout || 'blank';
      $('btn-slide-del').disabled = store.count() <= 1;
      $('btn-slide-up').disabled = store.current === 0;
      $('btn-slide-down').disabled = store.current >= store.count() - 1;
    }

    /* 元素动画段（仅选中时出现）。 */
    renderAnimPanel(hasModel, hasSel);
      /* 切换页（chip 高亮、速度回填、tip）。 */
    renderAnimBar();
    /* 动画窗格清单：换页、换选区、改顺序都要跟着重画。 */
    renderAnimPane();

    if (hasSel) updateInspectorValues();
    /* 公式专属段：选中公式才显示。`f-formula-row` 的 hidden 跟着节点类型走，
       不走 sec-element 那一套「业务显隐」—— 公式段落要的是子切换，不是
       整个元素段切走。 */
    var node = hasSel ? selected() : null;
    var fRow = $('f-formula-row');
    if (fRow) {
      fRow.hidden = !(node && node.getAttribute('data-wd-added') === 'formula');
      if (node && node.getAttribute('data-wd-added') === 'formula') {
        if (document.activeElement !== $('f-formula-src')) {
          $('f-formula-src').value = node.getAttribute('data-wd-latex') || '';
        }
      }
    }
    /* 图表数据段：选中的不是图表就整段隐藏（renderChartPanel 负责 hidden 与内容）。
       必须放在 updateInspectorValues 之后 —— 它要把 sec-chart 的 hidden 状态
       纳入同一轮刷新，否则取消选中时这段会留在右栏上。 */
    renderChartPanel(hasSel ? selected() : null);
    /* 图表段同理：选中图表时它才刚变相关，这时替用户摊开一次。
       要放在 renderChartPanel 之后 —— 那一步才把 sec-chart 设为可见。 */
    if (wasChart && !$('sec-chart').hidden) autoExpandSection('sec-chart');
    /* 选中图表时把右栏带到属性页（图表数据在那一页）。
       放在 renderChartPanel 之后 —— 那一步才把 sec-chart 设为可见。 */
    if (wasChart && !$('sec-chart').hidden) ensureInspTab('prop');
    updateHistoryButtons();
  }

  /* 第二行上下文操作栏：跟着选区换内容。
     和右栏共用同一批控件节点，所以这里只管「显不显示」，不管「显示什么值」——
     值一律由 updateInspectorValues() 写，两边永远一致。 */
  function updateCtxBar(hasModel, hasSel) {
    var bar = $('ctx-bar');
    if (!bar) return;
    /* 整条栏跟着「有没有文档」走：没有文档时第二行没有任何可操作的东西，
       留一条空行只会把画布往下推。 */
    bar.hidden = !hasModel;
    $('ctx-slide').hidden = hasSel;
    $('ctx-el').hidden = !hasSel;
    if (!hasSel) return;
    /* 表格专属的行列增删：只有真的选中表格时才有意义 */
    var isTable = !!(E.selection[0] && E.selection[0].tagName === 'TABLE');
    var tt = $('tbl-tools');
    if (tt) tt.hidden = !isTable;
    var sep = $('ctx-sep-table');
    if (sep) sep.hidden = !isTable;
  }

  function slideBackground() {
    var root = rootEl();
    if (!root) return null;
    var cs = frameWin().getComputedStyle(root);
    return U.parseColor(cs.backgroundColor);
  }

  function updateHistoryButtons() {
    $('btn-undo').disabled = !store.canUndo();
    $('btn-redo').disabled = !store.canRedo();
    /* 未保存提示挂在文件名胶囊上（前面一个点），原先顶栏左侧的独立徽章已撤掉。
       点本身没有文字，得配个 title 才不至于让人猜它是什么意思。
       嵌入模式下胶囊已被撤掉（站点上层栏显示标题与未保存状态），这里判空返回。 */
    var chip = $('file-chip');
    if (!chip) return;
    chip.classList.toggle('dirty', store.dirty);
    chip.title = store.dirty ? '有未保存的修改' : '';
  }

  function updateInspectorValues() {
    var node = selected();
    if (!node) return;
    var win = frameWin();
    var cs = win.getComputedStyle(node);
    var r = node.getBoundingClientRect();
    var rootBox = rootEl().getBoundingClientRect();

    $('el-kind').textContent = U.describeElement(node);
    var tagEl = $('el-tag');
    tagEl.textContent = U.elementLabel(node);
    tagEl.title = tagEl.textContent;

    if (document.activeElement !== $('f-x')) $('f-x').value = Math.round(r.left - rootBox.left);
    if (document.activeElement !== $('f-y')) $('f-y').value = Math.round(r.top - rootBox.top);
    if (document.activeElement !== $('f-w')) $('f-w').value = Math.round(r.width);
    if (document.activeElement !== $('f-h')) $('f-h').value = Math.round(r.height);

    var rot = 0;
    if (cs.transform && cs.transform !== 'none') {
      var m = cs.transform.match(/matrix\(([^)]+)\)/);
      if (m) {
        var p = m[1].split(',').map(parseFloat);
        rot = U.round(Math.atan2(p[1], p[0]) * 180 / Math.PI, 1);
      }
    }
    if (document.activeElement !== $('f-rot')) $('f-rot').value = rot;

    var radius = U.parsePx(cs.borderTopLeftRadius, 0) || 0;
    if (document.activeElement !== $('f-radius')) $('f-radius').value = Math.round(radius);

    /* 线条类的颜色/粗细真源在 data-wd-stroke / data-wd-w（见 setStyleSmart），
       CSS 盒子恒为透明 —— 直接读 computed style 会永远显示「透明 / 0」，
       检查器就没法回显用户选过的颜色与粗细。 */
    var isLineShape = WD.elements.isLineKind && WD.elements.isLineKind(node.getAttribute('data-wd-added'));
    if (isLineShape) {
      var lineStroke = node.getAttribute('data-wd-stroke') || U.parseColor(cs.backgroundColor);
      setColorField('fill', lineStroke ? (typeof lineStroke === 'string' ? U.parseColor(lineStroke) : lineStroke) : null);
      if (document.activeElement !== $('f-border-w')) {
        $('f-border-w').value = parseFloat(node.getAttribute('data-wd-w')) || U.parsePx(cs.borderTopWidth, 0) || 0;
      }
      if (document.activeElement !== $('f-border-style')) $('f-border-style').value = 'solid';
    } else if (node.getAttribute('data-wd-added') === 'poly') {
      /* 多边形：填充=data-wd-fill，描边色=data-wd-stroke，粗细=data-wd-w。
         盒子恒透明，读 computed style 全是透明，必须回到这些属性上回显。 */
      var polyFill = node.getAttribute('data-wd-fill');
      setColorField('fill', polyFill ? U.parseColor(polyFill) : null);
      var polyStroke = node.getAttribute('data-wd-stroke');
      setColorField('border-color', polyStroke ? U.parseColor(polyStroke) : null);
      if (document.activeElement !== $('f-border-w')) {
        $('f-border-w').value = parseFloat(node.getAttribute('data-wd-w')) || 0;
      }
      if (document.activeElement !== $('f-border-style')) $('f-border-style').value = 'solid';
    } else {
      setColorField('fill', U.parseColor(cs.backgroundColor), cs.backgroundImage);
      setColorField('border-color', U.parseColor(cs.borderTopColor));
      if (document.activeElement !== $('f-border-w')) $('f-border-w').value = U.parsePx(cs.borderTopWidth, 0) || 0;
      if (document.activeElement !== $('f-border-style')) $('f-border-style').value = cs.borderTopStyle === 'none' ? 'none' : cs.borderTopStyle;
    }
    setColorField('color', U.parseColor(cs.color));

    var fam = U.primaryFamily(cs.fontFamily);
    var fsel = $('f-font');
    if (fam && !Array.prototype.some.call(fsel.options, function (o) { return o.value === fam; })) {
      fsel.appendChild(el('option', { value: fam, text: fam }));
    }
    if (document.activeElement !== fsel) fsel.value = fam || '';

    /* 字号不再回写右栏输入框：它已经并进第二行的 fmt 组，
       那里由 updateFormatBar() 写 #fmt-size-label。
       留着这行会直接读 null 的 .value，一进编辑器就抛。 */
    if (document.activeElement !== $('f-line-height')) {
      $('f-line-height').value = cs.lineHeight === 'normal' ? '' : U.round(U.parsePx(cs.lineHeight, 0) || 0, 1);
    }
    if (document.activeElement !== $('f-letter-spacing')) {
      var ls = U.parsePx(cs.letterSpacing, 0) || 0;
      $('f-letter-spacing').value = ls ? U.round(ls, 2) : '';
    }
    if (document.activeElement !== $('f-opacity')) {
      var op = Math.round((parseFloat(cs.opacity) || 1) * 100);
      $('f-opacity').value = op;
      $('opacity-val').textContent = op + '%';
    }

    markSeg('seg-weight', 'weight', String(U.parseFontWeight(cs.fontWeight)));
    /* 文字对齐的第二行按钮由 updateFormatBar() 负责点亮（那里已经读 textAlign） */
  }

  function setColorField(prefix, color, bgImage) {
    var input = $('f-' + prefix);
    var text = $('f-' + prefix + '-text');
    if (!input || !text) return;
    var val = color ? (U.isOpaque(color) ? U.toHex(color) : U.toHexA(color)) : '';
    var inputVal;
    if (bgImage && bgImage !== 'none' && prefix === 'fill') {
      val = val ? val + '  +  渐变/图片' : '渐变/图片';
      inputVal = color ? U.toHex(color) : '#ffffff';
    } else {
      inputVal = (color && color.a > 0.02) ? U.toHex(color) : '#ffffff';
    }
    /* 只在值真的变化时写，并挂起同步保护：
       程序化写 .value 会同步派发 input 事件，若不保护会回灌成一次「改样式」。 */
    syncColorPartner(input, inputVal);
    if (document.activeElement !== text) syncColorPartner(text, val);
  }

  function markSeg(segId, attr, value) {
    var host = $('#' + segId);
    if (!host) return;
    $$('.seg-btn', host).forEach(function (b) {
      var v = b.getAttribute('data-' + attr);
      b.classList.toggle('active', v === value);
    });
  }

  /* 简写属性覆盖哪些长写子属性（清理简写后需要用当前计算值把它们补回去） */
  var SUBPROPS = {
    'background': ['background-color', 'background-image', 'background-repeat',
      'background-position', 'background-size', 'background-attachment', 'background-clip', 'background-origin'],
    'border': ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
      'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
      'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'],
    'border-top': ['border-top-width', 'border-top-style', 'border-top-color'],
    'border-right': ['border-right-width', 'border-right-style', 'border-right-color'],
    'border-bottom': ['border-bottom-width', 'border-bottom-style', 'border-bottom-color'],
    'border-left': ['border-left-width', 'border-left-style', 'border-left-color'],
    'border-radius': ['border-top-left-radius', 'border-top-right-radius',
      'border-bottom-right-radius', 'border-bottom-left-radius'],
    'font': ['font-style', 'font-variant', 'font-weight', 'font-stretch', 'font-size',
      'line-height', 'font-family'],
    'padding': ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'],
    'margin': ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'],
    'color': []
  };

  /* 长写属性 vs 简写属性：内联样式里若已存在简写（例如规范器产出的
     `background: rgb(238,242,247)`），再 setProperty('background-color', …)
     是**完全无效**的 —— 简写层叠优先级更高，长写会被忽略。
     所以改颜色前必须先把对应的简写属性清掉。 */
  var SHORTHAND_FOR = {
    'background-color': ['background'],
    'background-image': ['background'],
    'background-size': ['background'],
    'background-position': ['background'],
    'background-repeat': ['background'],
    'border-color': ['border', 'border-top', 'border-right', 'border-bottom', 'border-left'],
    'border-width': ['border', 'border-top', 'border-right', 'border-bottom', 'border-left'],
    'border-style': ['border', 'border-top', 'border-right', 'border-bottom', 'border-left'],
    'font-size': ['font'],
    'font-family': ['font'],
    'font-weight': ['font'],
    'font-style': ['font'],
    'padding': ['padding'],
    'margin': ['margin'],
  };

  /* 设置内联样式，必要时先清掉会压住它的简写属性。
     简写清掉后要把其它子属性用当前计算值补回去，否则 background 一清，
     原先的图片 / 位置会一起消失。 */
  /* 统一把 camelCase 转成 CSS 的连字符写法。
     坑：style.setProperty('backgroundColor', …) 是**完全静默无效**的 ——
     setProperty 只认 CSS 属性名（background-color）。传错名字既不报错也不生效，
     表现就是「选了颜色没反应」。所有设置样式的入口都必须先过这一层。 */
  function toCssProp(prop) {
    if (!prop) return prop;
    if (prop.indexOf('-') >= 0) return prop;
    return prop.replace(/[A-Z]/g, function (ch) { return '-' + ch.toLowerCase(); });
  }

  function setStyleSmart(node, prop, value) {
    prop = toCssProp(prop);
    /* 线条类（line / arrow / dblarrow / curve / connector / connectorcurve）的
       「颜色 / 粗细」翻译到 data-wd-stroke / data-wd-w 上，不写 CSS 盒子：
       它们的盒子必须保持透明（图形是里面的 SVG 画的），而 syncLine 每帧都会
       把盒子刷成透明 —— 颜色若存在 background-color 上就会被那一步抹掉，
       表现为「改完颜色，再点一下画布就弹回默认蓝」。
       在这里统一翻译，检查器 / 格式刷 / 快捷色板所有入口一次覆盖。 */
    if (WD.elements.isLineKind && WD.elements.isLineKind(node.getAttribute('data-wd-added'))) {
      if (prop === 'background-color') {
        if (value === '' || value === null) node.removeAttribute('data-wd-stroke');
        else node.setAttribute('data-wd-stroke', value);
        return;
      }
      if (prop === 'border-width' || prop === 'border-top-width') {
        var wpx = parseFloat(value);
        if (value === '' || value === null || !(wpx > 0)) node.removeAttribute('data-wd-w');
        else node.setAttribute('data-wd-w', String(wpx));
        return;
      }
    }
    /* 多边形（poly）是**闭合**描边图形：盒子恒透明（syncLine 会抹掉 CSS 底色），
       所以「填充」的真源是 data-wd-fill、「描边颜色」是 data-wd-stroke、「粗细」是
       data-wd-w —— 都在这里翻译，检查器 / 色板 / 格式刷所有入口一次覆盖。 */
    if (node.getAttribute('data-wd-added') === 'poly') {
      if (prop === 'background-color') {
        if (value === '' || value === null) node.removeAttribute('data-wd-fill');
        else node.setAttribute('data-wd-fill', value);
        return;
      }
      if (prop === 'border-color' || prop === 'border-top-color') {
        if (value === '' || value === null) node.removeAttribute('data-wd-stroke');
        else node.setAttribute('data-wd-stroke', value);
        return;
      }
      if (prop === 'border-width' || prop === 'border-top-width') {
        var pw = parseFloat(value);
        if (value === '' || value === null || !(pw > 0)) node.removeAttribute('data-wd-w');
        else node.setAttribute('data-wd-w', String(pw));
        return;
      }
    }
    var style = node.style;
    var shorthands = SHORTHAND_FOR[prop];
    if (shorthands && shorthands.length) {
      try {
        var win = frameWin();
        var cs = win ? win.getComputedStyle(node) : null;
        var restore = {};
        shorthands.forEach(function (sh) {
          if (!style.getPropertyValue(sh)) return;
          if (cs && SUBPROPS[sh]) {
            SUBPROPS[sh].forEach(function (sub) {
              if (sub === prop) return;
              var v = cs.getPropertyValue(sub);
              if (v) restore[sub] = v;
            });
          }
          style.removeProperty(sh);
          wdLog('  清简写', sh);
        });
        Object.keys(restore).forEach(function (sub) {
          if (!style.getPropertyValue(sub)) style.setProperty(sub, restore[sub]);
        });
        wdLog('  补回子属性后', JSON.stringify(String(node.getAttribute('style')).slice(0, 80)));
      } catch (blockErr) {
        wdLog('  简写处理抛错', String(blockErr && blockErr.message));
        console.error('[wizdeck] 简写处理失败', blockErr);
      }
    }
    if (value === '' || value === null) style.removeProperty(prop);
    else style.setProperty(prop, value);
    wdLog('setStyleSmart', prop, '入参=' + JSON.stringify(value),
      '结果=' + JSON.stringify(style.getPropertyValue(prop)));
  }

  /* 应用一组内联样式到当前选区 */
  function applyStyle(styles, label) {
    if (!E.selection.length) return;
    E.selection.forEach(function (node) {
      Object.keys(styles).forEach(function (prop) {
        setStyleSmart(node, prop, styles[prop]);
      });
    });
    refreshOverlay();
    updateInspectorValues();
    commit(label || '修改样式');
  }

  function styleChanged(prop, value, label) {
    if (!E.selection.length) return;
    wdLog('styleChanged', prop, JSON.stringify(value), 'sel=' + E.selection.length);
    E.selection.forEach(function (node) {
      try {
        setStyleSmart(node, prop, value);
      } catch (err) {
        wdLog('styleChanged 异常', String(err && err.message));
        console.error('[wizdeck] 应用样式失败', err);
      }
    });
    refreshOverlay();
    updateInspectorValues();
    commit(label || '修改样式');
  }

  /* ══════════════════════════════════════════════════════════════════════
     13. 检查器事件绑定
     ══════════════════════════════════════════════════════════════════════ */

  function bindInspector() {
    /* 位置 / 尺寸 */
    [['f-x', 'left'], ['f-y', 'top']].forEach(function (pair) {
      $(pair[0]).addEventListener('change', function () {
        var node = selected();
        if (!node) return;
        var v = parseFloat(this.value);
        if (isNaN(v)) { updateInspectorValues(); return; }
        var r = node.getBoundingClientRect();
        var rootBox = rootEl().getBoundingClientRect();
        var nx = pair[1] === 'left' ? v + rootBox.left : r.left;
        var ny = pair[1] === 'top' ? v + rootBox.top : r.top;
        repositionElement(node, nx, ny);
        refreshOverlay();
        commit('修改位置');
      });
    });
    [['f-w', 'width'], ['f-h', 'height']].forEach(function (pair) {
      $(pair[0]).addEventListener('change', function () {
        var node = selected();
        if (!node) return;
        var v = parseFloat(this.value);
        if (isNaN(v) || v < 1) { updateInspectorValues(); return; }
        /* ★ 必须**先量后写**。
           原先这里先 node.style[pair[1]] = v 再去量 start，
           于是 start.w 已经是新值，锁比例时算出的是「用新宽除以新宽」的循环 ——
           圆形改成 500 宽，高度跟着变成 423，比例越改越歪。 */
        var r = node.getBoundingClientRect();
        var start = { x: r.left, y: r.top, w: r.width, h: r.height };
        pinElement(node);
        var next = { x: start.x, y: start.y, w: start.w, h: start.h };
        /* 注意键名：约束对象用的是短键 w / h，不是 CSS 的 width / height。
           直接 next[pair[1]] = v 会写到一个没人读的属性上，
           元素尺寸纹丝不动，而输入框还显示着 500 —— 看着像生效了，其实没有。 */
        var dim = pair[1] === 'width' ? 'w' : 'h';
        next[dim] = v;
        WD.elements.applyConstraint(node, start, next, dim === 'w' ? 'e' : 's');
        node.style.width = U.round(next.w, 2) + 'px';
        node.style.height = U.round(next.h, 2) + 'px';
        if (Math.abs(next.x - start.x) > 0.5 || Math.abs(next.y - start.y) > 0.5) {
          repositionElement(node, next.x, next.y);
        }
        refreshOverlay();
        commit('修改尺寸');
      });
    });
    $('f-rot').addEventListener('change', function () {
      var node = selected();
      if (!node) return;
      var v = parseFloat(this.value);
      if (isNaN(v)) { updateInspectorValues(); return; }
      var cur = node.style.transform || '';
      var base = cur.replace(/\s*rotate\([^)]*\)/g, '').trim();
      node.style.transformOrigin = '50% 50%';
      node.style.transform = (base ? base + ' ' : '') + 'rotate(' + v + 'deg)';
      refreshOverlay();
      commit('旋转元素');
    });
    $('f-radius').addEventListener('change', function () {
      var v = parseFloat(this.value);
      if (isNaN(v) || v < 0) return;
      styleChanged('border-radius', v + 'px', '修改圆角');
    });

    /* 表格行列：重建结构并把已有文字搬回去。
       用 replaceWith 而不是 innerHTML —— 后者会连节点身份一起换掉，
       选区里那个 TABLE 引用就变成游离节点了。 */
    var tblOps = {
      'tbl-add-row': [1, 0], 'tbl-del-row': [-1, 0],
      'tbl-add-col': [0, 1], 'tbl-del-col': [0, -1],
    };
    Object.keys(tblOps).forEach(function (id) {
      var b = $(id);
      if (!b) return;
      b.addEventListener('click', function () {
        var node = selected();
        if (!node || node.tagName !== 'TABLE') return;
        var sz = WD.elements.tableSize(node);
        var r = sz.rows + tblOps[id][0];
        var c = sz.cols + tblOps[id][1];
        if (r < 1 || c < 1) { toast('表格至少要保留 1 行 1 列', 'warn'); return; }
        if (r > 40 || c > 20) { toast('最多 40 行 20 列', 'warn'); return; }
        var fresh = WD.elements.resizeTable(frameDoc(), node, r, c);
        pinElement(node);
        node.parentNode.replaceChild(fresh, node);
        fresh.setAttribute('data-wd-added', 'table');
        /* 补回 addElement 之外的初始化样式 */
        fresh.style.position = 'absolute';
        fresh.style.left = node.style.left;
        fresh.style.top = node.style.top;
        fresh.style.zIndex = node.style.zIndex || '';
        setSelection([fresh]);
        commit('调整表格行列');
      });
    });

    /* 颜色 */
    bindColorPair('fill', 'background-color', '填充');
    bindColorPair('color', 'color', '文字色');
    bindColorPair('border-color', 'border-color', '边框颜色');

    $('f-border-w').addEventListener('change', function () {
      var v = parseFloat(this.value);
      if (isNaN(v)) return;
      if (v <= 0) styleChanged('border-style', 'none', '移除边框');
      else {
        if (!$('f-border-style').value || $('f-border-style').value === 'none') {
          $('f-border-style').value = 'solid';
          styleChanged('border-style', 'solid');
        }
        styleChanged('border-width', v + 'px', '修改边框');
      }
    });
    $('f-border-style').addEventListener('change', function () {
      styleChanged('border-style', this.value, '修改边框');
    });

    /* 字体 */
    $('f-font').addEventListener('change', function () {
      var fam = this.value;
      if (!fam) styleChanged('font-family', '', '恢复字体');
      else {
        var stack = '"' + fam + '", "Microsoft YaHei", "PingFang SC", sans-serif';
        styleChanged('font-family', stack, '修改字体');
      }
    });
    /* 字号 / 文字对齐 / 文字色已并入第二行的 fmt 组（原顶栏那一段），
       右栏不再重复一份 —— 两处同名控件意味着两套状态。 */

    $('f-line-height').addEventListener('change', function () {
      var v = parseFloat(this.value);
      if (isNaN(v) || v <= 0) styleChanged('line-height', '', '恢复行高');
      else styleChanged('line-height', v + 'px', '修改行高');
    });
    $('btn-lh-15').addEventListener('click', function () { styleChanged('line-height', '1.5', '修改行高'); updateInspectorValues(); });
    $('btn-lh-18').addEventListener('click', function () { styleChanged('line-height', '1.8', '修改行高'); updateInspectorValues(); });
    $('f-letter-spacing').addEventListener('change', function () {
      var v = parseFloat(this.value);
      if (isNaN(v) || v === 0) styleChanged('letter-spacing', '', '恢复字距');
      else styleChanged('letter-spacing', v + 'px', '修改字距');
    });

    $('f-opacity').addEventListener('input', function () {
      $('opacity-val').textContent = this.value + '%';
      if (!E.selection.length) return;
      E.selection.forEach(function (n) {
        var v = parseInt(this.value, 10) / 100;
        if (v >= 1) n.style.removeProperty('opacity');
        else n.style.setProperty('opacity', String(v));
      }, this);
      refreshOverlay();
    });
    $('f-opacity').addEventListener('change', function () { commit('修改透明度'); });

    /* 字重 */
    $$('#seg-weight .seg-btn').forEach(function (b) {
      b.addEventListener('click', function () {
        styleChanged('font-weight', b.getAttribute('data-weight'), '修改字重');
        updateInspectorValues();
      });
    });
    /* 对齐 / 分布 */
    $$('#seg-align .seg-btn').forEach(function (b) {
      b.addEventListener('click', function () { alignAction(b.getAttribute('data-align')); });
    });

    /* 清除按钮 */
    $$('[data-clear]').forEach(function (b) {
      b.addEventListener('click', function () {
        var kind = b.getAttribute('data-clear');
        if (kind === 'slideBg') clearSlideBackground();
        else if (kind === 'fill') styleChanged('background', '', '清除填充');
        /* 「清除文字色」那个按钮随文字色一起去到第二行 fmt 组了，
           文字色改由 fmt-color-input 直接取色，没有独立的「清空」动作。 */
      });
    });

    /* 元素操作 */
    $('btn-el-dup').addEventListener('click', duplicateSelection);
    $('btn-el-del').addEventListener('click', deleteSelection);
    /* 置顶 / 置底原在元素属性段里另有一份（#btn-el-front/back），
       与图层段的 #btn-layer-front/back 调用的是同一个 layerAction()。
       第二行只留图层这一份，免得同一条里出现两个「置顶」。 */
    $('btn-el-group').addEventListener('click', groupSelection);
    $('btn-el-ungroup').addEventListener('click', ungroupSelection);

    /* 自定义 CSS */
    $('btn-css-apply').addEventListener('click', applyCustomCss);

    /* 公式专属：在右栏里直接改 LaTeX 源（input 走防抖，弹窗版立即更新） */
    var fSrc = $('f-formula-src');
    if (fSrc) {
      var fTimer = null;
      fSrc.addEventListener('input', function () {
        var n = selected();
        if (!n || n.getAttribute('data-wd-added') !== 'formula') return;
        var src = fSrc.value;
        clearTimeout(fTimer);
        fTimer = setTimeout(function () { updateFormula(n, src); }, 350);
      });
    }
    var fEdit = $('f-formula-edit');
    if (fEdit) fEdit.addEventListener('click', function () {
      var n = selected();
      if (!n || n.getAttribute('data-wd-added') !== 'formula') return;
      openLatexDialog(n.getAttribute('data-wd-latex') || '', n);
    });
    var fReset = $('f-formula-reset');
    if (fReset) fReset.addEventListener('click', function () {
      var n = selected();
      if (!n || n.getAttribute('data-wd-added') !== 'formula') return;
      /* 公式本身是 absolute 定位的，把它「重置回默认」 = 居中 560×120
         （与 insertFormula 的初始尺寸一致），不涉及 LaTeX 改写。 */
      var s = frameDoc().defaultView.getComputedStyle(n);
      n.style.left = (parseInt(s.left, 10) || 0) + 'px';
      n.style.top = (parseInt(s.top, 10) || 0) + 'px';
      n.style.width = '560px';
      n.style.height = '120px';
      refreshOverlay();
    });

    /* 幻灯片属性 */
    $('f-notes').addEventListener('change', function () { store.setNotes(this.value); });
    $('f-notes').addEventListener('blur', function () { store.setNotes(this.value); });

    /* 「切换」顶栏的 chips：点了立即套用，并在画布上演一遍这个切换本身。
       「溶解」和「淡入」到底差在哪，光看 chip 上的四个字是判断不了的 ——
       必须让它在眼前过一遍。演示用的是与放映态**同一份**配方
       （veilAnims），所见即所得。
       「无 / 瞬间 / 自动」没有过渡画面可演，就明说原因，而不是让人以为点击没生效。 */
    $$('.anim-chips[data-row] .anim-chip').forEach(function (b) {
      b.addEventListener('click', function () {
        var v = b.getAttribute('data-anim');
        store.setTransition(v === 'auto' ? undefined : v);
        renderAnimBar();
        if (!previewTransition(v)) {
          toast(v === 'auto'
            ? '自动：跟着 HTML 根容器识别，切换画面由元素自己的入场动画带出来'
            : (v === '' ? '这一页不设切换' : '瞬间切换（没有过渡画面）'), 'info');
        }
      });
    });
    /* 整页元素入场重放：与 chip 的「切换演示」互补。 */
    $('btn-anim-replay').addEventListener('click', function () { previewSlideAnim(); });
    $('anim-bar-spd').addEventListener('change', function () {
      var s = store.slide();
      if (!s) return;
      s.transitionSpd = this.value;
      /* 同步给放映态的切换速度（runPresentTransition 读这个全局） */
      window.__presentSpeed = this.value;
      store.commit('修改切换速度');
      renderAnimBar();
    });

    /* 顶栏「切换」按钮：不再展开第三行（那一行已经搬进右栏的「切换」页），
       只负责把右栏切到那一页。 */
    $('btn-anim-slide').addEventListener('click', function () {
      selectInspTab('trans');
    });

    /* 元素入场效果。下拉框改的是「效果名」，时长/延迟改的是数字，
       两者都落进同一个 JSON —— 所以任何一个变化都重写整个属性，
       分开写会互相覆盖掉对方刚填的数。 */
    $('f-el-anim').addEventListener('change', onEffAnimChange);
    /* 执行顺序变了也当场演一遍 —— 「同时 / 之后 / 点击后」的差别在预览里
       看得出来（点击后在预览里按串行处理，见 previewSlideAnim 的说明）。
       时长、延迟、缓动**不**接自动预览 —— 那是输入框，每敲一下演一次太吵。 */
    $('f-el-anim-trigger').addEventListener('change', function () {
      applyElemAnim();
      scheduleAutoPreview(E.selection);
    });
    $('f-el-anim-dur').addEventListener('change', applyElemAnim);
    $('f-el-anim-delay').addEventListener('change', applyElemAnim);
    $('f-el-anim-ease').addEventListener('change', applyElemAnim);
    $('btn-anim-preview').addEventListener('click', previewElemAnim);

    /* ── 动画窗格 ──
       ★ 早先这里控制的是「一个盖住右栏的浮层」的开合；现在它是
         「动画」页签里的常驻区块，没有开合可言 ——
         顶栏「动画」按钮改成**切到那一页**。
         `toggleAnimPane` 保留下来是为了别处还能强制刷新（force 语义），
         但不再有任何地方用它切 visible。 */
    $('btn-anim-pane').addEventListener('click', function () {
      selectInspTab('anim');
      renderAnimPane();
    });
    $('btn-ap-replay').addEventListener('click', previewSlideAnim);
    /* 点一行 = 在画布上选中它，动画窗格和右栏「动画」段保持同一个对象。
       行内的下拉自己 stopPropagation 了，这里还要再挡一次 tagName === SELECT，
       免得事件从 select 的子 option 冒上来。 */
    $('ap-list').addEventListener('click', function (e) {
      if (e.target && e.target.tagName === 'SELECT') return;
      var row = e.target && e.target.closest ? e.target.closest('.ap-row') : null;
      if (!row) return;
      var i = Number(row.getAttribute('data-ap-i'));
      var items = animPaneItems();
      if (!items[i]) return;
      setSelection([items[i].node]);
    });
    $('btn-ap-del').addEventListener('click', function () {
      var node = E.selection[0];
      if (!node) { toast('先在动画窗格里点一行', 'warn'); return; }
      if (!node.removeAttribute) return;
      /* 两个属性都要清：效果那份是 data-wd-anim-set，顺序那份是 data-wd-anim-tr。
         只清一半的话，「效果没了但还占一次单击」这种残留会很难看出来。 */
      node.removeAttribute('data-wd-anim-set');
      node.removeAttribute('data-wd-anim-tr');
      commit('删除动画');
      renderAnimPane();
      renderAnimPanel(!!store.model, true);
    });
    $('btn-anim-clear').addEventListener('click', function () {
      if (!E.selection.length) return;
      E.selection.forEach(function (n) {
        if (!n || !n.removeAttribute) return;
        n.removeAttribute('data-wd-anim-set');
        /* 顺序是独立属性，清除动画也要一并清掉 —— 留着它的话
           「清除」之后这个元素还带着一条用户已经明确取消掉的设定。 */
        n.removeAttribute('data-wd-anim-tr');
      });
      commit('清除元素动画');
      renderAnimPanel(true, true);
      /* 清单要同步少掉这一行 */
      renderAnimPane();
    });
    /* 「用识别到的」：auto 模式下点一下，把 HTML 识别出来的 spec 固化成本节点
       的手动设置（这样就脱离 auto，dur/delay 也能改了）。 */
    $('btn-anim-materialize').addEventListener('click', function () {
      if (!E.selection.length) return;
      var node = selected();
      var spec = node && WD.pptx._internals.animationSpecOf(node);
      if (!spec) { toast('没有可固化的识别结果', 'warn'); return; }
      var o = specToManual(spec);
      if (!o) { toast('这个识别结果无法直接固化', 'warn'); return; }
      E.selection.forEach(function (n) {
        if (n && n.setAttribute) n.setAttribute('data-wd-anim-set', JSON.stringify(o));
      });
      commit('固化识别到的动画');
      renderAnimPanel(true, true);
      /* 固化后这个元素从「自动」变成「手动」，清单里要能看到它 */
      renderAnimPane();
    });
    $('f-slide-layout').addEventListener('change', function () {
      var s = store.slide();
      if (!s) return;
      /* 以前这里只改 s.layout 这个字段、**不换页面内容** ——
         下拉里选「标题页」，画面上还是原来那一页，等于一个假控件。
         现在走 applyLayoutTo：真的按版式重新生成这一页。
         页面上已经有用户加的内容时先确认，别直接冲掉。 */
      askApplyLayout(s, this.value);
      this.value = s.layout || 'blank';
    });
    $('f-slide-bg').addEventListener('input', function () {
      setSlideBackground(this.value, false);
    });
    $('f-slide-bg').addEventListener('change', function () {
      setSlideBackground(this.value, true);
    });
    $('f-slide-bg-text').addEventListener('change', function () {
      var v = this.value.trim();
      if (!v || v === 'transparent') clearSlideBackground();
      else setSlideBackground(v, true);
    });

    $('btn-slide-dup').addEventListener('click', function () { duplicateSlide(store.current); });
    $('btn-slide-del').addEventListener('click', function () { doDeleteSlide(store.current); });
    $('btn-slide-up').addEventListener('click', function () { store.moveSlide(store.current, store.current - 1); goSlide(store.current); });
    $('btn-slide-down').addEventListener('click', function () { store.moveSlide(store.current, store.current + 1); goSlide(store.current); });
    $('btn-slide-bgimg').addEventListener('click', pickSlideBackgroundImage);
    $('btn-slide-bgimg-clear').addEventListener('click', function () { setSlideBackgroundImage(''); });
  }

  /* 颜色输入由「取色器 + 文本」两个控件共同驱动，两者必须互相同步。
     坑：程序化写 `input.value` 会**同步**派发一次 input 事件，
     于是取色器会用它的旧值再调一次 styleChanged，把刚改好的颜色覆盖回旧值
     （文本改色「看起来没反应」就是这么来的）。
     因此同步另一个控件时要挂起监听，并只在值真的变化时才写。 */
  var colorSyncGuard = false;

  function syncColorPartner(node, value) {
    if (!node) return;
    if (node.value === value) return;
    colorSyncGuard = true;
    node.value = value;
    colorSyncGuard = false;
  }

  function bindColorPair(key, prop, label) {
    var input = $('f-' + key);
    var text = $('f-' + key + '-text');
    var inputTimer = null;

    if (input) {
      /* 取色器拖拽会连发 input，防抖后再改样式，避免刷爆撤销栈 */
      input.addEventListener('input', function () {
        if (colorSyncGuard) return;
        var v = this.value;
        syncColorPartner(text, v);
        if (inputTimer) clearTimeout(inputTimer);
        var self = this;
        inputTimer = setTimeout(function () {
          inputTimer = null;
          styleChanged(prop, v, label);
        }, 90);
      });
      /* 松开取色器立刻落一次，保证不丢最后一次改动 */
      input.addEventListener('change', function () {
        if (colorSyncGuard) return;
        if (inputTimer) { clearTimeout(inputTimer); inputTimer = null; }
        styleChanged(prop, this.value, label);
      });
    }

    if (text) {
      text.addEventListener('change', function () {
        if (colorSyncGuard) return;
        var v = this.value.trim();
        if (!v || v === 'transparent' || v === 'none') { styleChanged(prop, '', label); return; }
        var c = U.parseColor(v);
        if (!c) { toast('无法识别的颜色：' + v, 'warn'); updateInspectorValues(); return; }
        syncColorPartner(input, U.toHex(c));
        styleChanged(prop, U.toHexA(c) || v, label);
      });
      /* 回车直接提交，符合直觉 */
      text.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); this.blur(); this.dispatchEvent(new Event('change', { bubbles: true })); }
      });
    }
  }

  function nudgeFont(delta) {
    if (!E.selection.length) return;
    E.selection.forEach(function (node) {
      var cs = frameWin().getComputedStyle(node);
      var cur = U.parsePx(cs.fontSize, 16) || 16;
      node.style.fontSize = Math.max(4, cur + delta) + 'px';
    });
    refreshOverlay();
    updateInspectorValues();
    commit('修改字号');
  }

  function applyCustomCss() {
    var raw = $('f-css').value;
    if (!raw.trim() || !E.selection.length) return;
    var applied = 0;
    raw.split('\n').forEach(function (line) {
      var i = line.indexOf(':');
      if (i < 0) return;
      var prop = line.slice(0, i).trim();
      var val = line.slice(i + 1).trim().replace(/;$/, '');
      if (!prop || !val) return;
      E.selection.forEach(function (node) { node.style.setProperty(prop, val); });
      applied++;
    });
    if (!applied) { toast('没有解析到有效的 CSS 声明', 'warn'); return; }
    $('f-css').value = '';
    refreshOverlay();
    commit('自定义样式');
    toast('已应用 ' + applied + ' 条声明', 'ok', 1800);
  }

  function setSlideBackground(value, doCommit) {
    var root = rootEl();
    if (!root) return;
    root.style.backgroundColor = value;
    if (doCommit) {
      syncSlideDoc();
      commit('修改页面背景');
      updateInspector();
      renderRailThumbs();
    } else {
      store.setDirty(true);
      refreshOverlaySoon();
    }
  }

  function clearSlideBackground() {
    var root = rootEl();
    if (!root) return;
    root.style.removeProperty('background-color');
    commit('清除页面背景');
    updateInspector();
  }

  function pickSlideBackgroundImage() {
    var input = el('input', { type: 'file', accept: 'image/*', hidden: true });
    input.addEventListener('change', function () {
      var f = input.files && input.files[0];
      if (!f) return;
      var fr = new FileReader();
      fr.onload = function () { setSlideBackgroundImage(fr.result); };
      fr.readAsDataURL(f);
    });
    document.body.appendChild(input);
    input.click();
    setTimeout(function () { input.remove(); }, 1000);
  }

  function setSlideBackgroundImage(dataUrl) {
    var root = rootEl();
    if (!root) return;
    if (!dataUrl) {
      root.style.removeProperty('background-image');
      root.style.removeProperty('background-size');
      root.style.removeProperty('background-position');
    } else {
      root.style.backgroundImage = 'url("' + dataUrl + '")';
      root.style.backgroundSize = 'cover';
      root.style.backgroundPosition = 'center';
    }
    commit(dataUrl ? '设置页面背景图' : '移除页面背景图');
  }

  /* 组合：用一个 wrapper 把选中元素包起来 */
  function groupSelection() {
    if (E.selection.length < 2) { toast('请先选中至少 2 个元素再组合', 'warn'); return; }
    var root = rootEl();
    var boxes = E.selection.map(function (n) {
      var r = n.getBoundingClientRect();
      return { node: n, x: r.left, y: r.top, w: r.width, h: r.height };
    });
    var bounds = boxes.reduce(function (a, b) {
      var x1 = Math.min(a.x, b.x), y1 = Math.min(a.y, b.y);
      var x2 = Math.max(a.x + a.w, b.x + b.w), y2 = Math.max(a.y + a.h, b.y + b.h);
      return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    }, { x: Infinity, y: Infinity, w: 0, h: 0 });

    var rootBox = root.getBoundingClientRect();
    var wrap = el('div');
    wrap.setAttribute('data-wd-group', '1');
    wrap.style.cssText = 'position:absolute;left:' + U.round(bounds.x - rootBox.left, 2) + 'px;top:' +
      U.round(bounds.y - rootBox.top, 2) + 'px;width:' + U.round(bounds.w, 2) + 'px;height:' +
      U.round(bounds.h, 2) + 'px;';

    var first = boxes[0].node;
    first.parentNode.insertBefore(wrap, first);
    boxes.forEach(function (b) {
      wrap.appendChild(b.node);
      var st = b.node.style;
      st.position = 'absolute';
      st.left = U.round(b.x - bounds.x, 2) + 'px';
      st.top = U.round(b.y - bounds.y, 2) + 'px';
      st.right = 'auto';
      st.bottom = 'auto';
      st.margin = '0';
    });
    setSelection([wrap]);
    commit('组合元素');
    toast('已组合 ' + boxes.length + ' 个元素', 'ok');
  }

  function ungroupSelection() {
    var node = selected();
    if (!node || !node.hasAttribute('data-wd-group')) { toast('请选中一个组合', 'warn'); return; }
    var parent = node.parentNode;
    var items = Array.prototype.slice.call(node.children);
    var nr = node.getBoundingClientRect();
    items.forEach(function (child) {
      var st = child.style;
      var cx = U.parsePx(st.left, 0) || 0;
      var cy = U.parsePx(st.top, 0) || 0;
      parent.insertBefore(child, node);
      child.style.position = 'absolute';
      child.style.left = U.round(nr.left - parent.getBoundingClientRect().left + cx, 2) + 'px';
      child.style.top = U.round(nr.top - parent.getBoundingClientRect().top + cy, 2) + 'px';
    });
    node.remove();
    setSelection(items);
    commit('解组元素');
  }

  /* ══════════════════════════════════════════════════════════════════════
     13.5 顶栏文字格式工具条

     bento 的界面约定是「常用功能在上方、完整操作在右侧」。
     顶栏这条只在选中「有文字的块级元素」时出现，提供最高频的几项：
     加粗 / 斜体 / 下划线、字号增减、对齐、文字颜色。
     完整的字体、行高、字距等仍在右侧「元素属性」里。
     ══════════════════════════════════════════════════════════════════════ */

  /* 取当前文字元素上的某个字体相关计算值 */
  function textStyleOf(node, prop) {
    var win = frameWin();
    if (!win || !node) return '';
    try { return win.getComputedStyle(node)[prop] || ''; } catch (e) { return ''; }
  }

  function currentFontPx() {
    var n = selected();
    if (!n) return 16;
    return U.parsePx(textStyleOf(n, 'fontSize'), 16) || 16;
  }

  /* 选区里是否都是某种状态（用于按钮高亮） */
  function allHaveStyle(check) {
    if (!E.selection.length) return false;
    return E.selection.every(function (n) { return check(n); });
  }

  function updateFormatBar() {
    var group = $('fmt-group');
    if (!group) return;
    /* 只在单选 / 多选到有文字的元素时出现 */
    var show = E.selection.length > 0 && !E.editing && E.selection.some(function (n) {
      return (n.textContent || '').trim().length > 0;
    });
    group.hidden = !show;
    if (!show) return;

    var bold = allHaveStyle(function (n) {
      return U.isBoldWeight(U.parseFontWeight(textStyleOf(n, 'fontWeight')));
    });
    var italic = allHaveStyle(function (n) { return /italic|oblique/.test(textStyleOf(n, 'fontStyle')); });
    var under = allHaveStyle(function (n) {
      return /underline/.test(textStyleOf(n, 'textDecorationLine') || textStyleOf(n, 'textDecoration'));
    });
    var align = textStyleOf(E.selection[0], 'textAlign');

    $('fmt-bold').classList.toggle('on', bold);
    $('fmt-italic').classList.toggle('on', italic);
    $('fmt-underline').classList.toggle('on', under);
    $('fmt-align-left').classList.toggle('on', align === 'left' || align === 'start');
    $('fmt-align-center').classList.toggle('on', align === 'center');
    $('fmt-align-right').classList.toggle('on', align === 'right' || align === 'end');
    $('fmt-align-justify').classList.toggle('on', align === 'justify');

    var px = currentFontPx();
    $('fmt-size-label').textContent = Math.round(px) + 'px';

    var col = U.parseColor(textStyleOf(E.selection[0], 'color'));
    var ci = $('fmt-color-input');
    if (col && document.activeElement !== ci) ci.value = U.toHex(col);
    var bar = $('fmt-color-bar');
    if (bar) bar.style.background = col ? U.toHex(col) : 'currentColor';
  }

  function bindFormatBar() {
    if (!$('fmt-group')) return;

    /* 加粗：按当前状态取反 */
    $('fmt-bold').addEventListener('click', function () {
      var isBold = allHaveStyle(function (n) {
        return U.isBoldWeight(U.parseFontWeight(textStyleOf(n, 'fontWeight')));
      });
      styleChanged('font-weight', isBold ? '400' : '700', isBold ? '取消加粗' : '加粗');
      updateFormatBar();
    });

    $('fmt-italic').addEventListener('click', function () {
      var isIt = allHaveStyle(function (n) { return /italic|oblique/.test(textStyleOf(n, 'fontStyle')); });
      styleChanged('font-style', isIt ? '' : 'italic', isIt ? '取消斜体' : '斜体');
      updateFormatBar();
    });

    $('fmt-underline').addEventListener('click', function () {
      var isUn = allHaveStyle(function (n) {
        return /underline/.test(textStyleOf(n, 'textDecorationLine') || textStyleOf(n, 'textDecoration'));
      });
      styleChanged('text-decoration', isUn ? '' : 'underline', isUn ? '取消下划线' : '下划线');
      updateFormatBar();
    });

    $('fmt-size-dec').addEventListener('click', function () { nudgeFont(-2); updateFormatBar(); });
    $('fmt-size-inc').addEventListener('click', function () { nudgeFont(2); updateFormatBar(); });

    ['left', 'center', 'right', 'justify'].forEach(function (a) {
      $('fmt-align-' + a).addEventListener('click', function () {
        styleChanged('text-align', a, '对齐方式');
        updateFormatBar();
      });
    });

    /* 颜色：点按钮打开取色器 */
    $('fmt-color').addEventListener('click', function () { $('fmt-color-input').click(); });
    $('fmt-color-input').addEventListener('input', function () {
      styleChanged('color', this.value, '文字颜色');
      var bar = $('fmt-color-bar');
      if (bar) bar.style.background = this.value;
    });
  }

  /* ══════════════════════════════════════════════════════════════════════
     14. 文件操作
     ══════════════════════════════════════════════════════════════════════ */

  function doUndo() {
    flushNudgeCommit();            /* 待办的微调先落库，否则会「没有可撤销的操作」 */
    if (!store.undo()) { toast('没有可撤销的操作', 'info', 1500); return; }
    /* 撤销会重建整份页面文档，旧的选区引用全部失效，
       必须清掉再重载，否则选择框会指向游离节点而“消失”。 */
    clearSelection();
    loadStage(true).then(function () { renderRail(); updateHistoryButtons(); updateInspector(); });
  }

  function doRedo() {
    flushNudgeCommit();
    if (!store.redo()) { toast('没有可重做的操作', 'info', 1500); return; }
    clearSelection();
    loadStage(true).then(function () { renderRail(); updateHistoryButtons(); updateInspector(); });
  }

  function doDeleteSlide(i) {
    if (store.count() <= 1) { toast('至少要保留一页', 'warn'); return; }
    store.deleteSlide(i);
    loadStage(true).then(function () { renderRail(); updateInspector(); });
  }

  /* ══════════════════════════════════════════════════════════════════════
     新建页：选版式
     ──────────────────────────────────────────────────────────────────────
     四种版式的骨架（空白 / 标题 / 章节 / 内容）在 parse.blankSlideDoc 里
     早就有，但**没有入口**：顶栏「新建页」一律建空白页，
     右栏那个「版式」下拉又只改 s.layout 这个字段、**不换页面内容** ——
     等于一个假控件。
     现在两处都走同一条真链路：换版式 = 用该版式重新生成这一页的 doc。
     ══════════════════════════════════════════════════════════════════════ */

  var LAYOUTS = [
    { id: 'blank',   name: '空白页', desc: '只有背景，内容自己搭' },
    { id: 'title',   name: '标题页', desc: '主标题 + 副标题' },
    { id: 'section', name: '章节页', desc: '大号章节标题' },
    { id: 'content', name: '内容页', desc: '小节 + 标题 + 正文' }
  ];
  function layoutById(id) {
    for (var i = 0; i < LAYOUTS.length; i++) if (LAYOUTS[i].id === id) return LAYOUTS[i];
    return LAYOUTS[0];
  }

  /* 版式缩略示意：用几个绝对定位的条块画出大致布局。
     颜色写死（模拟纸面），不跟主题走 —— 这本来就是「纸的样子」。 */
  function layoutThumb(id) {
    if (id === 'title')   return '<i class="t-bar"></i><i class="t-h"></i><i class="t-p"></i>';
    if (id === 'section') return '<i class="s-h"></i>';
    if (id === 'content') return '<i class="c-k"></i><i class="c-h"></i><i class="c-l"></i>' +
                                  '<i class="c-p"></i><i class="c-p2"></i>';
    return '<i class="b-d"></i>';
  }

  function showNewSlidePicker() {
    var html = '<p style="margin:0 0 12px">选一个版式新建一页。骨架上的字直接双击就能改，' +
      '也可以在页内自由增删元素。</p><div class="lp-grid">' +
      LAYOUTS.map(function (L) {
        return '<button type="button" class="lp-card" data-layout="' + L.id + '">' +
          '<span class="lp-thumb lp-' + L.id + '">' + layoutThumb(L.id) + '</span>' +
          '<span class="lp-name">' + L.name + '</span>' +
          '<span class="lp-desc">' + L.desc + '</span></button>';
      }).join('') + '</div>';
    showModal({ title: '新建页面', html: html, buttons: [{ label: '取消' }] });
    var grid = $('modal-body').querySelector('.lp-grid');
    if (!grid) return;
    grid.addEventListener('click', function (e) {
      var card = e.target && e.target.closest ? e.target.closest('.lp-card') : null;
      if (!card) return;
      createSlideWithLayout(card.getAttribute('data-layout'));
      hideModal();
    });
  }

  function createSlideWithLayout(layout) {
    if (!store.model) { newDeck(); return; }
    /* ★ 顺序很重要：先把当前舞台内容写回它自己那一页，**再**建新页。
       反过来就会出事 ——
       addBlankSlide 内部已经把 store.current 挪到新页，而 goSlide / syncSlideDoc
       是按 store.current 找页的；此时舞台上装的还是**上一页**的画面，
       一同步就把上一页写进了新页，舞台重画后还是上一页（新页等于白建）。
       duplicateSlide 早就踩过这个坑（它的注释里写着），新建页这条路漏了。
       所以这里不调 goSlide：store 自己已经把 current 切到新页并 emit('slide')，
       我们只需要重画舞台 + 刷新左栏与右栏。 */
    syncSlideDoc();
    store.addBlankSlide(layout || 'blank');
    clearSelection();
    loadStage(true).then(function () { renderRail(); renderRailThumbs(); updateInspector(); });
  }

  /* 这一页还是不是「刚建出来时的原样」？
     判据：doc 与用同一版式重新生成的字符串完全一致。
     用户一旦加过元素 / 改过字，doc 会被重新序列化，就不再相等。 */
  function slideIsPristine(slide) {
    if (!slide) return true;
    try {
      var std = WD.parse.blankSlideDoc(store.model ? store.model.style : '', { layout: slide.layout || 'blank' });
      return slide.doc === std;
    } catch (e) { return false; }
  }

  /* 真换版式：重新生成这一页的 doc。
     id / name / notes / 切换效果 / 执行顺序都留着 —— 换的是版面，不是这一页的身份。 */
  function applyLayoutTo(slide, layout) {
    if (!slide) return;
    slide.layout = layout;
    slide.doc = WD.parse.blankSlideDoc(store.model ? store.model.style : '', { layout: layout });
    store.commit('修改版式');
    clearSelection();
    loadStage(true).then(function () { renderRail(); updateInspector(); });
  }

  /* 页面上已经有自己加的内容 → 先问一句，别把用户的活儿直接冲掉。 */
  function askApplyLayout(slide, layout) {
    if (slideIsPristine(slide)) { applyLayoutTo(slide, layout); return; }
    var name = layoutById(layout).name;
    showModal({
      title: '换版式会替换这一页的内容',
      html: '<p>这一页已经有你自己加的内容。换成「<b>' + name +
        '</b>」版式会把这些内容清掉，重新铺一份骨架。</p>' +
        '<p style="margin:0">想保留就先把内容复制走，或者取消这次修改。</p>',
      buttons: [
        { label: '仍然替换', primary: true, onClick: function () { applyLayoutTo(slide, layout); } },
        { label: '取消' }
      ]
    });
  }

  function newDeck() {
    var deck = {
      title: '未命名演示',
      slides: [
        {
          id: U.uid('slide'), name: '第 1 页', title: '标题页', layout: 'title', notes: '',
          doc: WD.parse.blankSlideDoc('', { layout: 'title' })
        },
        {
          id: U.uid('slide'), name: '第 2 页', title: '内容页', layout: 'content', notes: '',
          doc: WD.parse.blankSlideDoc('', { layout: 'content' })
        }
      ]
    };
    adoptDeck(deck, '');
    toast('已新建演示，可直接编辑或打开课件', 'ok');
  }

  function adoptDeck(deck, fileName) {
    WD.render.clearThumbs();
    store.load(deck, fileName);
    /* 换了文稿，旧选区指向的是上一份文档里的节点，必须丢弃 */
    E.selection = [];
    E.editing = null;
    E.drag = null;
    E.hover = null;
    /* 胶囊现在是 flex 布局（点 + 文件名），文件名要单独包一层才能省略号截断；
       用 createElement + textContent 而不是拼字符串，顺带避免文件名里的尖括号注入。
       嵌入模式下胶囊已被撤掉（站点上层栏显示标题），这里判空跳过。 */
    var chip = $('file-chip');
    if (chip) {
      chip.textContent = '';
      var chipName = fileName || deck.title || '';
      if (chipName) {
        var chipText = document.createElement('span');
        chipText.textContent = chipName;
        chip.appendChild(chipText);
      }
    }
    document.title = (deck.title || '未命名演示') + ' · 智演引擎 WizDeck';
    $('stage-empty').hidden = true;
    $('btn-present').hidden = false;
    renderRail();
    initFontOptions();
    loadStage(true).then(function () {
      updateStatus();
      updateInspector();
      updateHistoryButtons();
      refreshOverlay();
    });
  }

  /* 返回 Promise：宿主页（TeacherWiz 的智演引擎工作台）要等「载入完成」再回写/保存，
     失败时也要拿到原因。独立使用时忽略返回值即可，既有调用方不受影响。 */
  function importHtml(text, fileName) {
    return new Promise(function (resolve, reject) {
      /* 先看是不是 WizDeck 工程文件 */
      if (WD.parse.looksLikeProject(text)) {
        var project = WD.parse.parseProject(text);
        if (project) {
          adoptDeck(project, fileName);
          toast('已载入 WizDeck 工程：' + project.slides.length + ' 页', 'ok');
          resolve({ kind: 'project', slides: project.slides.length });
          return;
        }
        toast('工程文件解析失败，改为按普通 HTML 解析', 'warn');
      }

      /* 早期放映页：没有工程区块，但页数据在脚本里，先展开再走正常流程 */
      var legacy = WD.parse.parseLegacyViewer(text);
      if (legacy) {
        adoptDeck(legacy, fileName);
        toast('已按放映页兼容展开为 ' + legacy.slides.length + ' 页', 'ok', 4200);
        resolve({ kind: 'legacy', slides: legacy.slides.length });
        return;
      }

      busy('正在解析 HTML…', '定位幻灯片…');
      var t0 = performance.now();
      WD.parse.loadHtml(text, {
        baseUrl: (global.location && global.location.href) || 'about:blank',
        onProgress: function (msg, ratio) {
          busyUpdate('正在解析 HTML…', msg);
        },
        onAssetError: function (url, err) {
          console.warn('[wizdeck] 素材内联失败', url, err);
        }
      }).then(function (result) {
        var deck = {
          title: result.title || WD.util.safeFileName(fileName, '未命名演示'),
          style: result.style || '',
          slides: result.slides
        };
        adoptDeck(deck, fileName);
        busyDone();
        var ms = Math.round(performance.now() - t0);
        var msg = '解析完成：' + result.slides.length + ' 页（' + ms + ' ms）';
        if (result.missing) msg += '，' + result.missing + ' 个外部素材无法内联';
        toast(msg, result.missing ? 'warn' : 'ok', 5200);
        if (result.plan && result.plan.confidence === 'low') {
          toast('未识别到明确的分页结构，已按整篇 1 页处理；可在左侧复制页面后手工拆分。', 'warn', 8000);
        }
        resolve({ kind: 'html', slides: result.slides.length, missing: result.missing || 0 });
      }).catch(function (e) {
        busyDone();
        console.error(e);
        showModal({
          title: '解析失败',
          html: '<p>无法把这个 HTML 解析成幻灯片：</p><pre>' + U.escapeHtml(e && e.message ? e.message : String(e)) +
            '</pre><p>可以尝试：</p><ul><li>确认文件是完整的 HTML（含 <code>&lt;body&gt;</code>）</li>' +
            '<li>把页面尺寸设为 1920 × 1080，或用 <code>&lt;section class="slide"&gt;</code> 标记每一页</li>' +
            '<li>先用示例课件验证编辑器是否正常</li></ul>'
        });
        reject(e);
      });
    });
  }

  function readFile(file) {
    if (/\.pptx$/i.test(file.name)) { importPptxViaBridge(file); return; }
    if (/\.svg$/i.test(file.name)) { readSvgFiles([file]); return; }
    var fr = new FileReader();
    fr.onload = function () { importHtml(String(fr.result), file.name); };
    fr.onerror = function () { toast('读取文件失败：' + file.name, 'error'); };
    fr.readAsText(file, 'utf-8');
  }

  /* 一批 SVG = 一份多页演示：按文件名自然序排页（slide_1, slide_2, slide_10）。 */
  function readSvgFiles(files) {
    var list = Array.prototype.slice.call(files || []).filter(function (f) { return /\.svg$/i.test(f.name); });
    if (!list.length) return false;
    list.sort(function (a, b) { return a.name.localeCompare(b.name, 'zh-CN', { numeric: true }); });
    var pending = list.length;
    var items = new Array(list.length);
    var done = function () {
      if (--pending > 0) return;
      var got = items.filter(Boolean);
      if (!got.length) { toast('SVG 读取失败', 'error'); return; }
      try {
        var r = WD.svgio.loadSvgs(got, { fileName: list[0].name, title: got[0].name });
        var warn = r.warnings.length
          ? '（' + r.warnings.map(function (x) { return x.sample + ' ×' + x.count; }).join('；') + '）'
          : '';
        toast('已导入 ' + r.slides + ' 页 SVG' + warn, 'ok', 5200);
      } catch (e) {
        toast('SVG 解析失败：' + ((e && e.message) || e), 'error', 6000);
      }
    };
    list.forEach(function (f, i) {
      var fr = new FileReader();
      fr.onload = function () {
        items[i] = { name: f.name.replace(/\.svg$/i, ''), svg: String(fr.result) };
        done();
      };
      fr.onerror = done;
      fr.readAsText(f, 'utf-8');
    });
    return true;
  }

  function saveProject() {
    if (!store.model) { toast('还没有可保存的内容', 'warn'); return; }
    flushNudgeCommit();          /* 待办的微调先落库，否则存出去的是旧状态 */
    syncSlideDoc();
    var html = WD.parse.serializeProject(store.model);
    try {
      localStorage.setItem('wizdeck.model', html);
      store.setDirty(false);
      updateHistoryButtons();
      var kb = (html.length / 1024).toFixed(1);
      toast('已保存到浏览器（' + kb + ' KB）', 'ok', 3000);
    } catch (e) {
      /* QuotaExceededError / SecurityError：常见于隐身模式或被禁用 */
      toast('保存失败：浏览器本地存储不可用（' + (e && e.name ? e.name : '未知错误') + '）', 'error', 6000);
    }
  }

  /* ══════════════════════════════════════════════════════════════════════
     15. PPTX 导出
     ══════════════════════════════════════════════════════════════════════ */

  function doExportPptx() {
    if (!store.model) { toast('还没有可导出的内容', 'warn'); return; }
    endTextEdit(true);
    flushNudgeCommit();          /* 同上：导出读的是模型，必须先落库 */
    syncSlideDoc();
    var t0 = performance.now();
    busy('正在生成 PPTX…', '准备中…');
    WD.pptx.exportPptx(store.model, {
      onProgress: function (msg, ratio, i, n) {
        busyUpdate('正在生成 PPTX…', msg);
      }
    }).then(function (r) {
      busyDone();
      var name = U.safeFileName(store.fileName || store.model.title, 'wizdeck');
      U.downloadBytes(r.bytes, name + '.pptx',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation');
      var ms = Math.round(performance.now() - t0);
      var size = (r.bytes.length / 1048576).toFixed(2);
      toast('PPTX 已生成：' + r.slides + ' 页 · ' + size + ' MB · ' + ms + ' ms' +
        (r.media ? '（含 ' + r.media + ' 张图片素材）' : ''), 'ok', 6000);
      if (r.warnings && r.warnings.length) {
        toast(r.warnings.length + ' 处降级处理：' + r.warnings.slice(0, 2).join('；'), 'warn', 7000);
      }
    }).catch(function (e) {
      busyDone();
      console.error(e);
      showModal({
        title: '导出失败',
        html: '<p>生成 PPTX 时出错：</p><pre>' + U.escapeHtml(e && e.message ? e.message : String(e)) + '</pre>' +
          '<p>可以先试试「保存工程」，避免编辑内容丢失。</p>'
      });
    });
  }

  /* ── 原生 PPTX（需要本地桥） ───────────────────────────────────────────
     内置导出（05-pptx.js）能用，但表格/图表/公式是近似画出来的；
     本地桥调用 ppt-master 的编译器，产出 PowerPoint 原生对象。
     桥不在线时给出启动说明，并把 Ctrl+E 的内置导出当作退路。 */

  function showBridgeHelp(intro) {
    showModal({
      title: '需要启动本地桥',
      wide: true,
      html: '<p>' + U.escapeHtml(intro || '原生 PPTX 导出 / 导入需要本机的 Python 编译器。') + '</p>' +
        '<ol><li>在项目目录打开终端，运行 <code>node bridge/serve.mjs</code></li>' +
        '<li>用 <code>http://127.0.0.1:4177/</code> 打开本页面（也可直接点下面的按钮）</li></ol>' +
        '<p>桥只监听 127.0.0.1，文件不会离开这台电脑。找不到 Python 时，用环境变量 <code>WIZDECK_PYTHON</code> 指定解释器。</p>' +
        '<p>不想启动桥时，<span class="kbd">Ctrl</span>+<span class="kbd">E</span> 仍可用内置导出（表格/图表为近似形状）。</p>',
      buttons: [
        { label: '知道了' },
        {
          label: '打开桥地址', primary: true,
          onClick: function () {
            var url = (WD.bridge && WD.bridge.baseUrl && WD.bridge.baseUrl()) || 'http://127.0.0.1:4177/';
            window.open(url, '_blank', 'noopener');
          }
        }
      ]
    });
  }

  function bridgeErrorModal(title, e, hint) {
    showModal({
      title: title,
      wide: true,
      html: '<p>' + U.escapeHtml(hint || '本地桥没有完成这次操作。') + '</p>' +
        '<pre>' + U.escapeHtml(e && e.message ? e.message : String(e)) + '</pre>' +
        '<p>可以改用 <span class="kbd">Ctrl</span>+<span class="kbd">E</span> 走内置导出（不需要 Python）。</p>'
    });
  }

  function doExportNativePptx() {
    if (!store.model) { toast('还没有可导出的内容', 'warn'); return; }
    endTextEdit(true);
    flushNudgeCommit();
    syncSlideDoc();
    if (!WD.bridge) { showBridgeHelp(); return; }
    WD.bridge.exportPptx({ nativeObjects: true }).catch(function (e) {
      console.error(e);
      if (e && (e.code === 'bridge-unreachable' || e.code === 'bridge-timeout')) {
        showBridgeHelp();
      } else if (e && e.code === 'python-missing') {
        showBridgeHelp('本地桥在运行，但没找到装有 python-pptx 的 Python。');
      } else {
        bridgeErrorModal('原生导出失败', e, '编译原生 PPTX 时出错。');
      }
    });
  }

  function importPptxViaBridge(file) {
    if (!WD.bridge) { showBridgeHelp('PPTX 导入要先把 OOXML 还原成 SVG，需要本地桥。'); return; }
    WD.bridge.importPptx(file).catch(function (e) {
      console.error(e);
      if (e && (e.code === 'bridge-unreachable' || e.code === 'bridge-timeout')) {
        showBridgeHelp('PPTX 导入需要本地桥：浏览器不能直接解析 OOXML。');
      } else if (e && e.code === 'python-missing') {
        showBridgeHelp('本地桥在运行，但没找到装有 python-pptx 的 Python。');
      } else {
        bridgeErrorModal('导入失败', e, '这份 PPTX 没有导入成功。');
      }
    });
  }

  /* ══════════════════════════════════════════════════════════════════════
     16. 放映
     ══════════════════════════════════════════════════════════════════════ */

  var presentIndex = 0;
  var prevBtn = null, nextBtn = null, fsBtn = null;
  /* 「自动」这一档在放映态里识别出来的切换效果。
     每次 showPresentSlide 装载当前页时重算，goPresent 离开这一页时取走。 */
  var presentAutoTr = null;
  /* 本页里「鼠标点击后」的入场元素，等下一次单击才放出来（见 runPendingClickAnims） */
  var presentPendingClicks = [];

  /* HUD 自动隐藏：演示时画面右下角不该有条控制栏，
     但它又必须「一挪鼠标就出现」—— 这是演示软件的通行做法。 */
  var hudTimer = null;
  function showHud() {
    var h = document.querySelector('.present-hud');
    if (!h || $('present').hidden) return;
    h.classList.add('show');
    if (hudTimer) clearTimeout(hudTimer);
    hudTimer = setTimeout(function () { h.classList.remove('show'); }, 2500);
  }

  function startPresent() {
    if (!store.model) { toast('还没有可放映的内容', 'warn'); return; }
    endTextEdit(true);
    syncSlideDoc();
    presentIndex = store.current;
    /* 把当前页的切换速度拉到放映态下，runPresentTransition 直接读 */
    var sp0 = store.slideAt(presentIndex);
    window.__presentSpeed = (sp0 && sp0.transitionSpd) || '';
    $('present').hidden = false;
    /* 进放映前先确保切换用的下层是干净的 —— 上一次放映留下的白底 iframe
       要是还开着，第一页就会从底下透出来。 */
    cancelAnims(presentAnims);
    presentAnims = [];
    clearPresentPrev();
    /* 第一次进入不放切换（没有上一页），只播本页元素的入场。 */
    showPresentSlide(presentIndex, { skipTransition: true });
    scalePresent();
    showHud();
    window.addEventListener('resize', scalePresent);
    window.addEventListener('keydown', onPresentKey, true);
    $('present').addEventListener('mousemove', showHud);
  }

  /* 放映用的 HTML：把编辑态的「静止」痕迹从**字符串层面**摘掉。
     ──────────────────────────────────────────────────────────────────
     为什么必须在字符串里摘，而不是 load 之后再删元素：

     编辑态给每页盖章 `html[data-wd-still]` + `<style id="wd-still">`
     （animation-play-state:paused）。srcdoc 落地后浏览器会先按这个状态
     **画一帧**再触发 load；而多数入场关键帧没有 backwards 填充，暂停在
     currentTime=0 时显示的是元素的**基础样式**（也就是完全渲染好的样子）。
     于是用户先看到「整页已经出现」，随后我们在 load 里删样式、又把
     currentTime 拨回 0 —— 元素退回透明态再演一遍。

     **这就是「初现后会再次渲染」**：一帧终态 + 一次重放。

     在字符串里就把两处痕迹摘掉，文档一落地就是活的，首帧即动画起点，
     中间那个「已渲染」的态根本不存在。 */
  function presentHtmlOf(html) {
    var s = String(html || '');
    /* <style id="wd-still">…</style>（stillDoc 注入的那段） */
    s = s.replace(/<style[^>]*\bid\s*=\s*["']wd-still["'][^>]*>[\s\S]*?<\/style>/gi, '');
    /* <html data-wd-still> / <html data-wd-still=""> / <html data-wd-still> */
    s = s.replace(/(<html\b[^>]*?)\s+data-wd-still(?:=(?:"[^"]*"|'[^']*'|[^\s>]*))?/gi, '$1');
    return s;
  }

  function showPresentSlide(i, opts) {
    opts = opts || {};
    var slide = store.slideAt(i);
    if (!slide) return;
    var frame = $('present-frame');
    frame.addEventListener('load', function once() {
      frame.removeEventListener('load', once);
      var doc = frame.contentDocument;
      if (!doc) return;

      /* 兜底：万一 presentHtmlOf 没摘干净（自定义样式块写法不标准之类），
         这里再删一次。正常路径下这两步都是空操作，不会造成二次渲染。 */
      if (doc.documentElement && doc.documentElement.hasAttribute('data-wd-still')) {
        doc.documentElement.removeAttribute('data-wd-still');
      }
      var still = doc.getElementById('wd-still');
      if (still) still.remove();

      /* 先把这一页的动画元数据采下来（只写 data-wd-anim，不动时间轴），
         才能认出「根容器自己有一个进场动画」= 「自动」该放的切换。 */
      try { WD.render.harvestAnimMeta(doc); } catch (e) { /* 采不到就当没有自动 */ }
      presentAutoTr = WD.pptx._internals.autoTransitionOf(doc) || null;

      /* 次序跟 PPT 一致：先换页，再走该页的元素动画。
         ★ 有切换时必须**先把这一页的动画按住**（freeze），等切换演完再放。
         只删静止样式不按，动画会从 load 那一刻自己跑起来，切换演完再
         playPresentAnims 又把它拨回 0 —— 又是一次「重放」。 */
      if (opts.transitionTo && opts.outgoingDoc) {
        /* 先按住，再开演 —— 次序反过来会有一小段动画自己先跑掉。 */
        freezePresentAnims(doc);
        var started = runPresentTransition(opts.transitionTo, opts.outgoingDoc, function () {
          /* 切换演完，**被 freeze 按住的 CSS 动画也要放开** —— 不放就永远停在
             透明度 0，新页是一张空白。resetCss=true 让 currentTime=0 再 play()，
             对 freeze 期间就停在 0 的动画来说等于"接着从 0 演"，没有重放。 */
          releasePresentAnims(doc, true);
        });
        if (started) return;
        /* 切换没真的开演（'cut' / 'auto' 没识别出来 / 缺下层）——
           那就当场放开，别把这一页按死在那儿。 */
        releasePresentAnims(doc, true);
        return;
      }
      /* 没有切换：动画从首帧就在跑（presentHtmlOf 已摘掉静止样式），
         这里只需要补上「手动 spec」与「点击后」的账，**不要**再动 CSS 时间轴。 */
      releasePresentAnims(doc);
    }, { once: false });
    /* 换页期间这一页的自动识别结果还不成立，先清空，
       免得快速连翻时把上一页的 key 记到新页头上。
       「鼠标点击后」的队列同理：load 还没回来就翻页的话，
       旧队列里的元素已经不在这一页文档里了。 */
    presentAutoTr = null;
    presentPendingClicks = [];
    frame.srcdoc = presentHtmlOf(slide.doc);
    $('present-pos').textContent = (i + 1) + ' / ' + store.count();
    $('present-notes').textContent = slide.notes || '（本页没有备注）';
    if (prevBtn) prevBtn.disabled = i <= 0;
    if (nextBtn) nextBtn.disabled = i >= store.count() - 1;
    scalePresent();
  }

  /* 把这一页自己的 CSS 动画按住（停在 0 且暂停），等切换演完再放。
     顺便把「鼠标点击后」的元素先藏起来 —— 它们本来就要等一次单击才上场，
     切换期间露一次脸、演完又被藏回去，又是一次可见的闪。 */
  function freezePresentAnims(doc) {
    if (!doc) return;
    if (doc.getAnimations) {
      var anims;
      try { anims = doc.getAnimations(); } catch (e) { anims = []; }
      for (var i = 0; i < anims.length; i++) {
        try { anims[i].currentTime = 0; anims[i].pause(); } catch (e) {}
      }
    }
    playPresentSpecs(doc, true);
  }

  /* 放开这一页：CSS 动画从 0 播，手动 spec 按时间线摆，
     「鼠标点击后」的元素先藏起来等单击。
     resetCss=false 时不动 CSS 时间轴 —— 因为文档是「活」着落地的，
     动画本来就在 0 处跑着，再 set currentTime=0 就是一次可见的重放。 */
  function releasePresentAnims(doc, resetCss) {
    if (!doc) return;
    if (resetCss && doc.getAnimations) {
      var anims;
      try { anims = doc.getAnimations(); } catch (e) { anims = []; }
      anims.forEach(function (a) {
        try { a.currentTime = 0; a.play(); } catch (e) {}
      });
    }
    playPresentSpecs(doc, false);
  }

  /* 把帧文档里所有入场动画从头放一遍（编辑态预览那条路径仍用它）。
       ① CSS 动画：拨 currentTime=0 再 play()；
       ② 手动 spec：element.animate() 演一遍。 */
  function playPresentAnims(doc) {
    if (!doc) return;
    if (doc.getAnimations) {
      var anims;
      try { anims = doc.getAnimations(); } catch (e) { anims = []; }
      anims.forEach(function (a) {
        try { a.currentTime = 0; a.play(); } catch (e) {}
      });
    }
    playPresentSpecs(doc, false);
  }

  /* 手动 spec 那一路（②）。hideOnly=true 时只把「点击后」的元素藏起来、
     不播任何东西 —— 切换期间要用这个，免得元素先演一次再被重置。 */
  function playPresentSpecs(doc, hideOnly) {
    if (!doc) return;
    /* 每个有 data-wd-anim / data-wd-anim-set 的元素跑一遍。
       按「执行顺序」排时间线 —— 「在上方之后」在这里是真的一个接一个，
       和导出的 p:timing 同一套算法（见 animTimeline）。 */
    var nodes = doc.querySelectorAll('[data-wd-anim], [data-wd-anim-set], [data-wd-anim-tr]');
    presentPendingClicks = [];
    var tl = animTimeline(nodes, true);
    for (var i = 0; i < tl.length; i++) {
      var it = tl[i];
      /* 「鼠标点击后」在放映态要真的等一次单击，先藏起来。 */
      if (it.tr === 'click') { hideForClick(it.node); presentPendingClicks.push(it); continue; }
      if (hideOnly) continue;
      playPreview(it.node, it.spec, it.extra);
    }
  }

  /* 把帧文档里所有入场动画从头放一遍。两类：
       ① CSS 动画（用户在 HTML 里写的 @keyframes）：getAnimations() 拿得到，
          拨 currentTime=0 调 play() 即可。
       ② 手动 spec（data-wd-anim-set / data-wd-anim）：它们没有真实的 CSS 动画，
          只能由 element.animate() 用代码「演一遍」—— 否则 PPTX 导出会有动画、
          放映态没有，是个对照错误。 */
  function playPresentAnims(doc) {
    if (!doc) return;
    /* ① CSS */
    if (doc.getAnimations) {
      var anims;
      try { anims = doc.getAnimations(); } catch (e) { anims = []; }
      anims.forEach(function (a) {
        try { a.currentTime = 0; a.play(); } catch (e) {}
      });
    }
    /* ② 手动 spec：每个有 data-wd-anim / data-wd-anim-set 的元素跑一遍。
       按「执行顺序」排时间线 —— 「在上方之后」在这里是真的一个接一个，
       和导出的 p:timing 同一套算法（见 animTimeline）。 */
    var nodes = doc.querySelectorAll('[data-wd-anim], [data-wd-anim-set], [data-wd-anim-tr]');
    presentPendingClicks = [];
    var tl = animTimeline(nodes, true);
    for (var i = 0; i < tl.length; i++) {
      var it = tl[i];
      /* 「鼠标点击后」在放映态要真的等一次单击，先藏起来。 */
      if (it.tr === 'click') { hideForClick(it.node); presentPendingClicks.push(it); continue; }
      playPreview(it.node, it.spec, it.extra);
    }
  }

  /* 「鼠标点击后」的元素在放映态是藏着的，点一下才放出来。
     用 visibility 而不是 opacity 来藏：WAAPI 动画不放 fill，播完内联样式会
     重新露出来 —— 用 opacity 藏的话，元素会在演完之后又凭空消失一次。
     同理，播之前必须先把 visibility 清掉。 */
  function hideForClick(node) {
    try { node.style.visibility = 'hidden'; } catch (e) {}
  }
  function showForClick(node) {
    try { node.style.visibility = ''; } catch (e) {}
  }

  /* 结「鼠标点击后」的账。返回 true = 这次单击被动画用掉了，不该翻页。
     调用点放在 goPresent 里：键盘、按钮、点击三条翻页入口都收敛到那儿，
     挂在那儿才不会漏掉某一条路径。 */
  function runPendingClickAnims() {
    if (!presentPendingClicks.length) return false;
    var q = presentPendingClicks;
    presentPendingClicks = [];
    for (var i = 0; i < q.length; i++) {
      showForClick(q[i].node);
      playPreview(q[i].node, q[i].spec, q[i].extra);
    }
    return true;
  }

  /* 「切换」的视觉配方：给定遮罩元素与 kind，返回一组 WAAPI 动画。
     放映态（遮罩盖在放映帧里）和编辑态预览（盖在舞台上）必须用**同一份** ——
     两边演出不一样的话，预览就是在骗人，用户按预览选出来的效果跟放映不一样。 */
/* 切换时**一层要移多远**（元素自身坐标系里的像素，不是屏上像素）。
   ★ 这里必须算，不能直接写 '100%'。
     独立 transform 属性 translate 的百分比是按元素**自身未缩放的边框盒**
     （1920px）解析的，而 transform: scale(s) 在它**之后**才乘上去 ——
     也就是这个位移发生在**父页坐标系**里，不会被缩放。
     结果：幻灯片在屏上只有 W*s ≈ 1584px，translate:100% 却让它走 1920px，
     两层各走 1920px，中间永久裂开一道 (1920-1584)=336px 的缝，
     露出 .present 的深色底 —— 看起来就是「左半浅色、右半深蓝」的一道竖界。
     实测（1600px 视口、pushR）：主层 x 1928 → 8，下层 x 8 → -1912，
     两层边界间距恒为 336px，与 1920-1584 严丝合缝。

   ★★ 但**纵向不能沿用横向那个值**。早先这里只返回一个数，
     push 分支不分轴：pushU/pushD 也拿 W*s 当纵向位移。
     屏上高度只有 H*s ≈ 891px，位移却给了 1584px ——
     旧页上移 1584、新页从下方 1584 进，两层都走过头，
     中间露出 .present 的深色底 #0b0f14，**这就是放映时的「屏闪」**。
     像素取证：1600×950 视口下 pushU 的暗像素占比冲到 77.8%，
     其余七种切换全部 ≤0.07%（zoomIn 1.46% 是缩放边正常露出，可接受）。

     所以必须**按轴**给：横向走宽、纵向走高，各自刚好等于该轴的屏上尺寸，
     两层首尾相接、严丝合缝。 */
function presentTravelPx() {
  return {
    x: Math.round(W * (presentScaleV || 1)),
    y: Math.round(H * (presentScaleV || 1))
  };
}

/* ── 幻灯片切换的视觉配方（放映态与编辑态预览共用） ──────────────────────
   ★ 真正的切换必须是**两层同时在场**：旧页退场 + 新页进场。
     早先的写法是「硬切 + 在新页上盖一层黑遮罩淡出」——
     旧页在 t=0 就没了，那根本不叫切换，只是一道糊在新页上的重影；
     而且新页的入场动画和遮罩同时开跑，两件事叠在一起就更像重影。

   ★ 只动 CSS 的**独立属性** translate / scale / opacity / clip-path，绝不动 transform。
     放映层靠 `transform: translate(-50%,-50%) scale(s)` 做居中与缩放（见坑位 123），
     动画一旦去写 transform，居中就没了 —— 画布会贴到左上角去。

   ★ pushU / pushD 必须按**纵向**推。早先它们落进 `/^push/` 分支只算了 translateX，
     于是「从下侧推入」「从上侧推入」实际上一动不动，只是盖了层黑纱。 */
function layerAnims(inEl, outEl, kind, speed, travelPx) {
  var d = Math.round(speed * 1000);
  var list = [];
  function add(el, kf, over) {
    if (!el || typeof el.animate !== 'function') return;
    var o = { duration: d, easing: 'ease-in-out', fill: 'both' };
    if (over) for (var k in over) o[k] = over[k];
    list.push(el.animate(kf, o));
  }
  if (kind === 'fade') {
    add(inEl, [{ opacity: 0 }, { opacity: 1 }]);
    add(outEl, [{ opacity: 1 }, { opacity: 0 }]);
  } else if (kind === 'dissolve') {
    add(inEl, [{ opacity: 0, filter: 'blur(10px)' }, { opacity: 1, filter: 'blur(0px)' }], { easing: 'ease-out' });
    add(outEl, [{ opacity: 1, filter: 'blur(0px)' }, { opacity: 0, filter: 'blur(10px)' }], { easing: 'ease-in' });
  } else if (kind === 'zoomIn') {
    add(inEl, [{ opacity: 0, scale: '0.62' }, { opacity: 1, scale: '1' }]);
    add(outEl, [{ opacity: 1, scale: '1' }, { opacity: 0, scale: '1.28' }]);
  } else if (/^push/.test(kind)) {
    /* 位移量用**元素自身坐标系的像素**，不用百分比 —— 见 presentTravelPx 的坑。
       ★ 按轴取：pushL/pushR 走横向，pushU/pushD 走纵向。
         16:9 下 W=1920、H=1080，纵向位移比横向小 44%，拿横向的值去推会推过头，
         两层之间裂开一道缝露出深色底（就是屏闪）。 */
    var tv = travelPx || { x: W, y: H };
    var tx = (tv.x === undefined ? W : tv.x);
    var ty = (tv.y === undefined ? H : tv.y);
    var from = { pushL: [-tx, 0], pushR: [tx, 0], pushU: [0, ty], pushD: [0, -ty] }[kind] || [-tx, 0];
    var away = { pushL: [tx, 0], pushR: [-tx, 0], pushU: [0, -ty], pushD: [0, ty] }[kind] || [tx, 0];
    add(inEl, [{ translate: from[0] + 'px ' + from[1] + 'px' }, { translate: '0px 0px' }]);
    add(outEl, [{ translate: '0px 0px' }, { translate: away[0] + 'px ' + away[1] + 'px' }]);
  } else if (/^wipe/.test(kind)) {
    /* 自哪一侧擦，inset 就从那一侧收成 0：inset(0 100% 0 0) = 只剩左边缘，
       可见区从左往右长出来，也就是「自左擦除」。 */
    var inset = {
      wipeL: 'inset(0 100% 0 0)',
      wipeR: 'inset(0 0 0 100%)',
      wipeU: 'inset(100% 0 0 0)',
      wipeD: 'inset(0 0 100% 0)'
    }[kind] || 'inset(0 100% 0 0)';
    add(inEl, [{ clipPath: inset }, { clipPath: 'inset(0)' }]);
    /* 旧页不动 —— 擦除是「新页盖住旧页」，旧页没有出场动作。 */
  } else {
    add(inEl, [{ opacity: 0 }, { opacity: 1 }]);
    add(outEl, [{ opacity: 1 }, { opacity: 0 }]);
  }
  return list;
}

/* 动画要活到**最后一段**结束才收尾。
   早先写的是 `if (anims[0] && anims[0].onfinish) anims[0].onfinish = cleanup;`
   —— onfinish 是拿来**赋值**的属性，赋值前恒为 null，条件永远不成立，
   于是从来只走 setTimeout 兜底；而 anims[0] 在多段动画里只是前半程，
   就算条件写对了也会提前收尾。改用 finished promise，取数组最后一个。 */
function onAnimsDone(anims, cleanup, guardMs) {
  var last = null;
  for (var i = anims.length - 1; i >= 0; i--) { if (anims[i]) { last = anims[i]; break; } }
  var fired = false;
  function done() {
    if (fired) return;
    fired = true;
    clearTimeout(guard);
    cleanup();
  }
  var guard = setTimeout(done, guardMs || 2400);   /* 动画被取消时也得收尾 */
  if (!last) return;
  if (last.finished) last.finished.then(done, done);
}

/* 收尾时要把动画 cancel 掉：fill:'both' 会把末帧样式**留在元素上**，
   下一轮切换再叠一组新动画时，这些残留会参与层叠。 */
function cancelAnims(anims) {
  for (var i = 0; i < anims.length; i++) { try { if (anims[i]) anims[i].cancel(); } catch (e) {} }
}

/* 切换速度：slow / 正常 / fast 映射到秒。编辑态预览与放映态共用，免得两边快慢不一。 */
function presentSpeedSec() {
  if (window.__presentSpeed === 'slow') return 0.6;
  if (window.__presentSpeed === 'fast') return 0.2;
  return 0.35;
}

/* 「不演」的：没设('')、瞬间(cut)、自动(auto)、以及压根没有值。 */
function noTransitionKind(k) {
  return !k || k === 'cut' || k === 'auto';
}

/* ── 放映态：真正的双层切换 ───────────────────────────────────────────
   旧页留在下层（#present-frame-prev），新页在上层（#present-frame），
   两层一起动。演完把下层撤掉，并把**新页的入场动画留到切换演完之后**再放 ——
   跟 PPT 的次序一致（先换页，再走该页的元素动画）；
   两件事同时开跑正是「重影」的另一个来源。 */
var presentAnims = [];

function clearPresentPrev() {
  var p = $('present-frame-prev');
  if (!p) return;
  try { p.srcdoc = ''; } catch (e) {}
  p.style.opacity = ''; p.style.translate = ''; p.style.scale = '';
  p.style.clipPath = ''; p.style.filter = '';
  /* 撤场后必须**藏起来**：srcdoc 清空后它只剩一张白底 iframe，
     留在那儿虽然被主层压着，但主页一旦有透明区域就会从底下透出来。 */
  p.style.display = 'none';
}

function runPresentTransition(kind, outgoingDoc, onDone) {
  var inEl = $('present-frame');
  var outEl = $('present-frame-prev');
  if (!inEl || !outEl || noTransitionKind(kind) || !outgoingDoc) return null;
  cancelAnims(presentAnims);
  presentAnims = [];
  outEl.style.display = '';
  outEl.style.opacity = ''; outEl.style.translate = ''; outEl.style.scale = '';
  outEl.style.clipPath = ''; outEl.style.filter = '';
  var speed = presentSpeedSec();

  /* 旧页是「刚看过的那一页」：必须**停在终态**，绝不能再放一遍入场动画。
     ────────────────────────────────────────────────────────────────
     这里曾经直接 `outEl.srcdoc = outgoingDoc`（带着编辑态的 data-wd-still）。
     静止样式把每个 CSS 动画暂停在 currentTime=0，而入场关键帧多是
     `animation: … both`（from 是 opacity:0）—— 于是**下层是空的**：
     推入/擦除时看到的是「一张空白页滑走」，露出深色底，像屏闪。

     正确做法：同样用 presentHtmlOf 把静止痕迹摘掉（让动画是活的），
     落地后立刻把所有动画**拨到 endTime 再 pause**，定格成「已经播完」。
     新旧两页都准备好了才开演，否则会先演一帧空白下层。 */
  var started = false;
  function go() {
    if (started) return;
    started = true;
    freezeAnimsAtEnd(outEl.contentDocument);
    var anims = layerAnims(inEl, outEl, kind, speed, presentTravelPx());
    presentAnims = anims;
    onAnimsDone(anims, function () {
      cancelAnims(anims);
      presentAnims = [];
      clearPresentPrev();
      if (onDone) onDone();
    }, speed * 2600);
  }
  outEl.addEventListener('load', function onl() {
    outEl.removeEventListener('load', onl);
    go();
  }, { once: true });
  try { outEl.srcdoc = presentHtmlOf(outgoingDoc); } catch (e) { go(); }
  /* 兜底：load 迟迟不来（文档损坏 / 极端情况）也别把整场放映卡住。 */
  setTimeout(go, 260);
  return speed;
}

/* 把一页里的所有 CSS 动画定格在**末帧**。
   用给「旧页/预览层」——它们代表"上一页已经渲染完的样子"。
   Infinity 的迭代（无限循环动画）没有 endTime，退回 0 让它保持原样。 */
function freezeAnimsAtEnd(doc) {
  if (!doc || !doc.getAnimations) return;
  var anims;
  try { anims = doc.getAnimations(); } catch (e) { return; }
  for (var i = 0; i < anims.length; i++) {
    var a = anims[i];
    try {
      var ct = a.effect && a.effect.getComputedTiming ? a.effect.getComputedTiming() : null;
      var end = ct && ct.endTime;
      if (end != null && isFinite(end)) a.currentTime = end;
      a.pause();
    } catch (e) {}
  }
}

/* ── 编辑态预览：把**下一页真的摆出来**，推入/擦除/淡入都有真实的两页 ────
   画布上只有一页，所以「旧页退场」这部分演不出来（舞台不能动，一动就毁掉编辑状态）；
   演的是「下一页进场」这一半，用的是与放映态同一份 layerAnims。 */
var previewLayer = null;

function clearPreviewLayer() {
  if (previewLayer && previewLayer.parentNode) previewLayer.parentNode.removeChild(previewLayer);
  previewLayer = null;
}

function previewTransition(kind) {
  var host = $('stage-canvas');
  var slideEl = E.stage && E.stage.el;
  if (!host || !slideEl || !store.model) return false;
  if (noTransitionKind(kind)) { clearPreviewLayer(); return false; }
  clearPreviewLayer();

  /* 拿另一页来演：优先下一页，没有就退回上一页。
     再没有（整篇只有一页）就用本页自己顶上 —— 宁可让用户看到一个方向正确的
     位移，也不要点了 chip 什么都没发生、还以为按钮坏了。 */
  var n = store.count();
  var other = (store.current + 1 < n) ? store.slideAt(store.current + 1)
            : (store.current - 1 >= 0) ? store.slideAt(store.current - 1)
            : store.slideAt(store.current);
  if (!other) { clearPreviewLayer(); return false; }

  /* 覆盖到舞台上那张幻灯片的可见矩形上。
     iframe 内容是 1920×1080，所以元素本身按 1920×1080 摆，再用 transform 缩到
     屏幕上的实际大小 —— 直接按矩形设 width/height 会让内容被裁而不是被缩。 */
  var sr = slideEl.getBoundingClientRect();
  var hr = host.getBoundingClientRect();
  var f = document.createElement('iframe');
  f.className = 'wd-tp-layer';
  f.setAttribute('scrolling', 'no');
  f.setAttribute('sandbox', 'allow-same-origin');
  f.setAttribute('data-wd-skip', '');
  var k = sr.width / W;
  f.style.left = (sr.left - hr.left) + 'px';
  f.style.top = (sr.top - hr.top) + 'px';
  f.style.width = W + 'px';
  f.style.height = H + 'px';
  f.style.transformOrigin = 'top left';
  f.style.transform = 'scale(' + k + ')';
  host.appendChild(f);
  previewLayer = f;
  /* 和放映态同一套处理：摘掉编辑态的静止痕迹（否则 `animation-play-state:paused`
     会把这一页按在 from 关键帧 —— 整层是空白），落地后再定格到末帧，
     让它是「一页已经渲染好的样子」滑进来。 */
  f.srcdoc = presentHtmlOf(other.doc);

  /* 等它画完再动，否则会先闪一下空白 —— 那比硬切还难看 */
  var tries = 0;
  (function waitReady() {
    var d = null;
    try { d = f.contentDocument; } catch (e) { d = null; }
    if (!d || !d.body || d.readyState !== 'complete') {
      if (++tries < 90) { setTimeout(waitReady, 16); return; }
    }
    /* 定格到终态：预览演的是「下一页进场」，它应该是**完整渲染**的一页，
       不是透明的一页。早先这里调 playPresentAnims，但静止样式里的
       `animation-play-state:paused !important` 会压住 WAAPI 的 play()，
       结果是整层空白滑过去。 */
    try { if (d) freezeAnimsAtEnd(d); } catch (e) {}
    var speed = presentSpeedSec();
    /* 位移量传**屏上实际尺寸**（sr.width = W × k、sr.height = H × k）。
       这里同样不能写 100%：独立 translate 属性的百分比按未缩放的 1920px 解析，
       会把这一层推过头。纵向也必须单独给 sr.height —— 拿 sr.width 去推
       pushU/pushD 会推过头，裂开一道缝（见 presentTravelPx 的坑）。 */
    var anims = layerAnims(f, null, kind, speed, { x: Math.round(sr.width), y: Math.round(sr.height) });
    onAnimsDone(anims, function () {
      cancelAnims(anims);
      clearPreviewLayer();
    }, speed * 2600);
  })();
  return true;
}

  /* 翻页收敛到一处：键盘、按钮、点击全屏，三条路径共用，
     边界钳位与按钮置灰不会在某个入口漏掉。 */
  function goPresent(delta) {
    /* 往下翻之前先结「鼠标点击后」的账：它们各自占一次单击，
       和 PowerPoint 里「单击时」的动画一个意思。
       往回翻不拦 —— 回退是导航，不是推进。 */
    if (delta > 0 && runPendingClickAnims()) return;
    var next = Math.max(0, Math.min(store.count() - 1, presentIndex + delta));
    if (next === presentIndex) return;
    /* 「从当前页切到下一页」的特效：当前页（=上一页）的 slide.transition。
       切到第一页时不存在上一页，不放切换。 */
    var prev = store.slideAt(presentIndex);
    /* 「本页切到下一页」用哪一档：手动值优先；没设过就是「自动」，
       而「自动」不是「什么都不做」—— 它和右栏提示、和 PPTX 导出说的是同一件事：
       认这一页根容器自己的进场动画。早先这里直接传 'auto'，
       下面 noTransitionKind('auto') 又把它判成「不演」，于是编辑态告诉你
       「自动 → 识别为淡入」、导出也真的写了 <p:fade/>，唯独放映什么都不放。
       识别结果在装载这一页时就已经算好放在 presentAutoTr 里。 */
    var manual = prev && prev.transition !== undefined && prev.transition !== null;
    var prevTr = manual ? prev.transition : (presentAutoTr || '');
    /* 切换速度同样跟着「离开的那一页」走，不然整场放映用的都是起始页的速度 */
    window.__presentSpeed = (prev && prev.transitionSpd) || '';
    presentIndex = next;
    /* outgoingDoc = **离开的那一页**的内容。双层切换要靠它把旧页留在下层；
       只给一个 kind 是不够的 —— 旧页不在场就又变成「硬切 + 遮罩」了。 */
    showPresentSlide(presentIndex, { transitionTo: prevTr, outgoingDoc: prev && prev.doc });
  }

  /* 放映时的安全边距：留一点呼吸位，同时兜住浏览器自身可能吃掉的一两像素
     （Windows 任务栏自动隐藏的动画、macOS 刘海、缩放取整）。
     8px 视觉上几乎看不出来，但能保证「整页都在屏幕内」是硬保证而不是概率。 */
  var PRESENT_PAD = 8;
  /* 切换动画要按**屏上实际宽度**算位移，而屏上宽度 = W × 这个系数。
     所以每次 scalePresent 都得把它记下来 —— 见 presentTravelPx。 */
  var presentScaleV = 1;

  function scalePresent() {
    var frame = $('present-frame');
    if (!frame) return;
    var notes = $('present-notes');
    /* 备注面板是从底部盖上来的（max-height 26vh）。不把它算进可用高度，
       备注一展开就压住幻灯片底部 —— 演示时那几行字根本看不见。
       面板是 hidden 时 offsetHeight 为 0，正好当「没占位」处理。 */
    var notesH = (notes && !notes.hidden) ? notes.offsetHeight : 0;
    var availW = Math.max(80, window.innerWidth - PRESENT_PAD * 2);
    var availH = Math.max(60, window.innerHeight - PRESENT_PAD * 2 - notesH);
    var s = Math.min(availW / W, availH / H);
    /* 居中 + 缩放合成一个 transform：CSS 里是 translate(-50%,-50%) scale(1)，
       这里只改 scale 的系数。顺序不能反 —— 先缩放再平移会让位移量也跟着缩。 */
    var tf = 'translate(-50%, -50%) scale(' + s + ')';
    frame.style.transform = tf;
    presentScaleV = s;
    /* ★ 光缩不放是不行的：可用高度变了，可**中心**也得跟着变。
       只缩不挪的话画布仍然按整屏居中，底部照样压在备注面板上
       （实测备注高 51px 时，缩对了却仍被压住 18px）。
       垂直中心 = (视口高 - 备注高) / 2 —— 两边的 PRESENT_PAD 正好抵消。
       left 保持 50% 不动，横向不受备注影响。 */
    var top = ((window.innerHeight - notesH) / 2) + 'px';
    frame.style.top = top;
    /* 切换用的下层（旧页）必须跟主层**逐像素重合**，否则两层一错位就露馅。
       凡是改主层几何的地方，这里都要跟着改。 */
    var prev = $('present-frame-prev');
    if (prev) { prev.style.transform = tf; prev.style.top = top; }
  }

  /* 备注显隐会改变可用高度，必须重算，否则画布不会让位 */
  function togglePresentNotes() {
    var n = $('present-notes');
    if (!n) return;
    n.hidden = !n.hidden;
    scalePresent();
  }

  /* 全屏：之前整份代码里一次 requestFullscreen 都没有，
     所谓「放映」只是把幻灯片缩放进浏览器窗口 ——
     标签栏、地址栏、书签栏、任务栏全都还占着地方。
     演示时真正要的是「屏幕上只有这一页」。 */
  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
  }

  function toggleFullscreen() {
    try {
      if (isFullscreen()) {
        var exit = document.exitFullscreen || document.webkitExitFullscreen;
        if (exit) {
          var p = exit.call(document);
          /* 这两个 API 返回 Promise，拒绝时（比如无用户手势、被策略拒绝）
             若不接住就会变成未处理的 Promise 拒绝 ——
             表现是控制台一条 Uncaught，而功能其实「按设计就是不进全屏」。 */
          if (p && p.catch) p.catch(function () {});
        }
      } else {
        var req = document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen;
        if (req) {
          var q = req.call(document.documentElement);
          if (q && q.catch) q.catch(function () {});
        }
      }
    } catch (e) { /* 某些环境（无手势、iframe 内）会抛，忽略即可 */ }
  }

  /* 进出全屏都要重量一次：视口尺寸变了，缩放系数和垂直中心都跟着变。 */
  document.addEventListener('fullscreenchange', function () {
    if ($('present').hidden) return;
    scalePresent();
    if (fsBtn) {
      var on = isFullscreen();
      fsBtn.textContent = on ? '退出全屏' : '全屏';
      fsBtn.classList.toggle('on', on);
    }
  });

  function onPresentKey(ev) {
    if ($('present').hidden) return;
    /* Esc 分两级：先退全屏，再按一次才退放映。
       浏览器在全屏下会自己吞掉 Esc（规范如此），所以这里要判断当前是不是全屏 ——
       否则用户在全屏里按 Esc 会「什么都没发生」，得等浏览器先退全屏、
       再按一次才退放映，中间没有提示，像是卡住了。 */
    if (ev.key === 'Escape') {
      if (isFullscreen()) { toggleFullscreen(); ev.preventDefault(); return; }
      stopPresent(); ev.preventDefault(); return;
    }
    if (ev.key === 'ArrowRight' || ev.key === 'PageDown' || ev.key === ' ') {
      goPresent(1); ev.preventDefault();
    } else if (ev.key === 'ArrowLeft' || ev.key === 'PageUp') {
      goPresent(-1); ev.preventDefault();
    } else if (ev.key === 'Home') {
      goPresent(-store.count()); ev.preventDefault();
    } else if (ev.key === 'End') {
      goPresent(store.count()); ev.preventDefault();
    } else if (ev.key === 'n' || ev.key === 'N') {
      togglePresentNotes();
    } else if (ev.key === 'f' || ev.key === 'F') {
      toggleFullscreen(); ev.preventDefault();
    }
  }

  function stopPresent() {
    /* 退出放映时必须把全屏一起退掉：不然用户会留在一个「全屏的浏览器」里，
       面前只有黑色背景，工作台被藏在全屏层后面 —— 看起来像应用崩了。
       fullscreenchange 里已经处理了「present 隐藏时不重量」，所以这里安全。 */
    if (isFullscreen()) toggleFullscreen();
    $('present').hidden = true;
    if (hudTimer) { clearTimeout(hudTimer); hudTimer = null; }
    window.removeEventListener('resize', scalePresent);
    window.removeEventListener('keydown', onPresentKey, true);
    $('present').removeEventListener('mousemove', showHud);
    $('present-frame').src = 'about:blank';
    if (fsBtn) { fsBtn.textContent = '全屏'; fsBtn.classList.remove('on'); }
  }

  /* ══════════════════════════════════════════════════════════════════════
     16.5 右栏竖排选项卡
     ──────────────────────────────────────────────────────────────────────
     右栏原本是「一长条全堆着」：图层、页面、图表数据、元素属性、动画、空状态
     六个 section 按选中上下文互斥显示，靠分组折叠缓解长度。
     照 PowerPoint 右侧那列竖排选项卡改成四页：属性 / 动画 / 页面 / 图层，
     点哪个显示哪一页 —— 常用项一次就能点到，不必先滚到位。

     ★ 定位用 absolute，不插进布局流（与 .anim-pane 同一招，见坑位 186）：
       插进流会让内容区窄一截，而 panel-test 钉着
       「内容块宽度 == 面板宽度」这条不变量（它用来防「锁死宽度不跟随折叠」）。
       padding-right 给它留位，absolute 本身不占宽，两边都不受影响。

     ★ 绝不在「选中元素」时把人拽回属性页：
       用户正在图层页挑对象，一选中就被弹走，等于选项卡没法用。
       只在**当前页没有任何可见内容**时才跳（见 ensureInspTab）。 */
  var INSP_TAB_KEY = 'wizdeck.insp.tab';
  var inspTab = 'prop';

  function inspTabs() { return $$('.insp-tab'); }

  function selectInspTab(id, silent) {
    var tabs = inspTabs();
    if (!tabs.length) return;
    var hit = null;
    tabs.forEach(function (t) {
      var on = t.getAttribute('data-pane') === id;
      t.classList.toggle('is-on', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on) hit = t;
    });
    var pane = $('pane-' + id);
    if (pane) pane.hidden = false;
    /* 其余页一律藏掉：靠 hidden 属性而不是 class，
       .insp-pane[hidden]{display:none} 保证 display:flex 不会盖掉它。 */
    tabs.forEach(function (t) {
      var key = t.getAttribute('data-pane');
      if (key === id) return;
      var p = $('pane-' + key);
      if (p) p.hidden = true;
    });
    if (!hit) return;
    inspTab = id;
    if (!silent) { try { localStorage.setItem(INSP_TAB_KEY, id); } catch (e) { /* 隐身模式 */ } }
    updateInspTitle();
  }

  /* 面板头的标题：只有一个写入点。
     早先 updateInspector 里直接写「元素属性 / 幻灯片属性」，
     加了选项卡之后又要在切页时写「动画 / 页面 / 图层」——
     两处都写，谁后跑谁说了算（updateInspector 每次选中变化都跑，
     于是切到「动画」页后一动画元素，标题就被改回「元素属性」，
     标题和内容对不上）。现在两边都调这一个函数。 */
  function updateInspTitle() {
    var title = $('insp-title');
    if (!title) return;
    title.textContent = ({
      prop: (E.selection.length && !E.editing) ? '元素属性' : '幻灯片属性',
      anim: '动画', trans: '切换', page: '页面', layers: '图层'
    })[inspTab] || '幻灯片属性';
  }

  /* 当前页有没有东西可看。
     ★ 动画页现在同时装着「选中元素的入场设置」与「整页动画清单」，
       清单是常驻的 —— 所以**没选中元素时这一页也不是空的**，
       不能拿「没选中元素」判它为空把人弹走。
     属性页的三段（元素 / 图表 / 空状态）互斥，没选中元素时给的是提示段。 */
  function inspPaneHasContent(id) {
    return true;
  }

  /* 只在「当前页空着」时才换页。绝大多数刷新（改样式、拖元素、切页）
     都不动当前页，所以用户点开动画页之后不会被系统一直弹回属性页。 */
  function ensureInspTab(prefer) {
    if (prefer && inspTabs().some(function (t) { return t.getAttribute('data-pane') === prefer; })) {
      selectInspTab(prefer, true);
      return;
    }
    if (inspPaneHasContent(inspTab)) return;
    for (var i = 0; i < inspTabs().length; i++) {
      var id = inspTabs()[i].getAttribute('data-pane');
      if (inspPaneHasContent(id)) { selectInspTab(id, true); return; }
    }
  }

  function bindInspTabs() {
    inspTabs().forEach(function (t) {
      t.addEventListener('click', function () { selectInspTab(t.getAttribute('data-pane')); });
    });
    var saved = '';
    try { saved = localStorage.getItem(INSP_TAB_KEY) || ''; } catch (e) { saved = ''; }
    selectInspTab(saved || 'prop', true);
  }

  /* ══════════════════════════════════════════════════════════════════════
     16.6 右栏分区折叠
     ──────────────────────────────────────────────────────────────────────
     右栏越长越难用：想改的那一项常常要滚半天才找到。照 Bento 的做法把每个
     分区做成可折叠 —— 标题可点、箭头指示开合、状态记在 localStorage 里，
     刷新之后还是你离开时的样子。

     与 sec.hidden 的关系（唯一容易做错的地方）：
       sec.hidden        = **业务**决定这一段现在相不相关（选中图表才有图表数据）
       secBodies[id].hidden = **用户**决定这一段收起来了
     两者互不覆盖：一个分区可以既「相关」又被用户收起。
     自动展开只在「分区刚刚变相关、且用户没手动开合过它」时发生 ——
     否则用户手动收起之后，每点一次画布它就自己弹开。
     ══════════════════════════════════════════════════════════════════════ */

  var SEC_KEY = 'wizdeck.insp.sections';
  var secBodies = {};        /* id → 内容容器 */
  var secClosed = {};        /* id → 是否收起（用户意图） */
  var secManual = {};        /* id → 用户是否亲手开合过（自动展开要避开） */

  function saveSecState() {
    try { localStorage.setItem(SEC_KEY, JSON.stringify(secClosed)); } catch (e) { /* 隐身模式等 */ }
  }

  /* keepOpen：本次是自动展开，别把「程序开合」记成用户的意图 */
  function setSectionClosed(id, closed, keepOpen) {
    secClosed[id] = !!closed;
    var body = secBodies[id];
    if (body) body.hidden = !!closed;
    var sec = $(id);
    var head = sec ? sec.querySelector('.sec-head') : null;
    if (head) {
      head.setAttribute('aria-expanded', closed ? 'false' : 'true');
      head.title = closed ? '展开这一段' : '收起这一段';
    }
    if (!keepOpen) { secManual[id] = true; saveSecState(); }
  }

  function toggleSection(id) { setSectionClosed(id, !secClosed[id], false); }

  /* 分区变相关了就自动展开，但用户亲手收起过的分区不碰 */
  function autoExpandSection(id) {
    if (!secClosed[id] || secManual[id]) return;
    setSectionClosed(id, false, true);
  }

  /* 把现有的每个 .insp-sec 改造成「可点标题 + 可收起内容」。
     只动 DOM 结构，不动里面的控件与 id，所以绑定代码一行都不用改。 */
  function buildInspSections() {
    var saved = {};
    try { saved = JSON.parse(localStorage.getItem(SEC_KEY) || '{}') || {}; } catch (e) { saved = {}; }
    $$('.insp-sec').forEach(function (sec) {
      var id = sec.id;
      if (!id) return;
      var title = sec.querySelector(':scope > .sec-title');
      if (!title) return;
      /* 内容整段包一层 .sec-body 才能一起收起。
         注意**不含** .sec-title —— 标题要留在外面当折叠把手。 */
      var body = document.createElement('div');
      body.className = 'sec-body';
      body.id = id + '-body';
      Array.prototype.slice.call(sec.children).forEach(function (c) {
        if (c !== title) body.appendChild(c);
      });

      /* 标题从 <div> 换成 <button>：可点、可聚焦、键盘 Enter/Space 都能开合。
         沿用原来的 class，样式不必重写。 */
      var head = document.createElement('button');
      head.type = 'button';
      head.className = title.className + ' sec-head';
      head.setAttribute('aria-controls', id + '-body');
      head.innerHTML = title.innerHTML;
      sec.replaceChild(head, title);
      sec.appendChild(body);

      secBodies[id] = body;
      secClosed[id] = !!saved[id];
      body.hidden = !!secClosed[id];
      head.setAttribute('aria-expanded', secClosed[id] ? 'false' : 'true');
      head.title = secClosed[id] ? '展开这一段' : '收起这一段';
      head.addEventListener('click', function () { toggleSection(id); });
    });
  }

  /* ══════════════════════════════════════════════════════════════════════
     17. 示例与帮助
     ══════════════════════════════════════════════════════════════════════ */

  var SAMPLE_DOC = null;

  function loadSample() {
    if (SAMPLE_DOC) { importHtml(SAMPLE_DOC, '示例课件.html'); return; }
    busy('正在准备示例…', '载入内置课件');
    var xhr = new XMLHttpRequest();
    xhr.open('GET', 'samples/sample-fractions.html', true);
    xhr.onload = function () {
      busyDone();
      if (xhr.status === 0 || (xhr.status >= 200 && xhr.status < 300)) {
        SAMPLE_DOC = xhr.responseText;
        importHtml(SAMPLE_DOC, '示例课件.html');
      } else {
        toast('示例文件读取失败，请用「打开」选择本地文件', 'warn');
      }
    };
    xhr.onerror = function () {
      busyDone();
      toast('示例文件读取失败（离线环境下示例需要与 WizDeck.html 放在一起）', 'warn', 6000);
    };
    xhr.send();
  }

  function showHelp() {
    showModal({
      wide: true,
      title: '智演引擎 WizDeck · 使用说明',
      html: [
        '<h4>它是什么</h4>',
        '<p>把任意 1920×1080 的课件解析成幻灯片，在可视化工作台里直接编辑版式与文字，再导出成<b>真正可编辑的 .pptx</b>。全部处理都在本机浏览器内完成，不联网、不上传。</p>',
        '<h4>三步上手</h4>',
        '<ol><li><b>打开课件</b>：把课件文件拖进窗口，或按 <span class="kbd">Ctrl</span>+<span class="kbd">O</span> 选择文件。</li>',
        '<li><b>编辑</b>：左栏切页/排序；画布上拖动、缩放、双击改字；右栏改颜色、字号、圆角。</li>',
        '<li><b>导出 PPTX</b>：按 <span class="kbd">Ctrl</span>+<span class="kbd">E</span> 即可下载 .pptx；嵌在站点里时用站点顶栏的「导出 PPTX」。</li></ol>',
        '<h4>原生导出与 PPTX 导入（需要本地桥）</h4>',
        '<p>内置导出不依赖任何外部程序；若要让表格 / 图表 / 公式在 PowerPoint 里成为<b>可继续编辑的原生对象</b>，先在项目目录运行 <code>node bridge/serve.mjs</code>，再点顶栏「原生导出」（<span class="kbd">Ctrl</span>+<span class="kbd">Shift</span>+<span class="kbd">E</span>）。</p>',
        '<p>同一个桥也负责导入：把 .pptx 拖进窗口（或 <span class="kbd">Ctrl</span>+<span class="kbd">O</span> 选择），会先还原成每页 SVG，再解析成可拖动的元素。桥只监听 127.0.0.1，文件不离开本机。</p>',
        '<h4>快捷键</h4>',
        '<ul>',
        '<li><span class="kbd">Ctrl</span>+<span class="kbd">Z</span> / <span class="kbd">Ctrl</span>+<span class="kbd">Shift</span>+<span class="kbd">Z</span> 撤销 / 重做</li>',
        '<li><span class="kbd">Ctrl</span>+<span class="kbd">O</span> 打开课件（也可直接把文件拖进窗口）</li>',
        '<li><span class="kbd">Ctrl</span>+<span class="kbd">S</span> 保存工程 · <span class="kbd">Ctrl</span>+<span class="kbd">E</span> 导出 PPTX · <span class="kbd">Ctrl</span>+<span class="kbd">Shift</span>+<span class="kbd">E</span> 原生导出</li>',
        '<li><span class="kbd">Ctrl</span>+<span class="kbd">F</span> 查找文字（<span class="kbd">Enter</span> 下一个 / <span class="kbd">Shift</span>+<span class="kbd">Enter</span> 上一个）</li>',
        '<li><span class="kbd">Ctrl</span>+<span class="kbd">C</span>/<span class="kbd">V</span>/<span class="kbd">D</span> 复制 / 粘贴 / 就地复制元素</li>',
        '<li>方向键微调 1px，<span class="kbd">Shift</span>+方向键 10px</li>',
        '<li><span class="kbd">Alt</span>+拖动 复制元素 · <span class="kbd">Shift</span>+点击 多选 · <span class="kbd">Delete</span> 删除</li>',
        '<li><span class="kbd">F5</span> 放映 · <span class="kbd">Esc</span> 退出</li>',
        '<li><span class="kbd">Ctrl</span>+<span class="kbd">0</span> 适合窗口（也可点底部的百分比） · <span class="kbd">Ctrl</span>+<span class="kbd">+</span>/<span class="kbd">-</span> 缩放</li>',
        '<li><span class="kbd">Ctrl</span>+<span class="kbd">\\</span> 一键显示 / 隐藏两侧面板（也可以拖卡片边缘的拉手单独收起）</li>',
        '</ul>',
        '<h4>导出的 PPTX 里什么是矢量的</h4>',
        '<ul>',
        '<li><b>文字</b> → 真文本框，可改字、改字号、改颜色；断行位置与浏览器一致。</li>',
        '<li><b>纯色块、边框、圆角矩形</b> → 真形状，可改填充与轮廓。</li>',
        '<li><b>图片</b> → 真图片对象。</li>',
        '<li><b>渐变、外阴影、滤镜、旋转、SVG、半透明</b> → 浏览器渲染后作为贴图插入，视觉 100% 一致，但这一层不可再编辑文字。</li>',
        '<li>若某个贴图元素盖住了文字，被盖住的部分会一起进入贴图，保证导出与画布完全一致。</li>',
        '<li>页面底部预览的<b>演讲备注</b>会写进 PPTX 的备注页。</li>',
        '</ul>',
        '<h4>写 HTML 时的分页约定（可选）</h4>',
        '<p>引擎会自动识别常见的分页写法；如果要 100% 确定，用下面任意一种：</p>',
        '<pre>&lt;section class="slide"&gt; … &lt;/section&gt;\n' +
        '&lt;div data-wd-slide&gt; … &lt;/div&gt;\n' +
        '&lt;div class="slides"&gt;&lt;section&gt;…&lt;/section&gt;&lt;/div&gt;   &lt;!-- reveal.js --&gt;</pre>',
        '<p>页面尺寸建议 <code>1920 × 1080</code>，字体用系统字体（如 PingFang SC / Microsoft YaHei），并在页面里使用绝对定位，这样还原度最高。</p>',
        '<h4>已知限制</h4>',
        '<ul>',
        '<li>跨域图片 / 跨域字体读不到内容，会被跳过（本地文件与 data URI 不受影响）。</li>',
        '<li>文字依赖演示电脑上已安装的字体；引擎已为中文单独声明 <code>eastAsia</code> 字体以降低回退风险。</li>',
        '<li>自定义 <code>@font-face</code> 不会嵌入 PPTX，如需保真请改用系统字体或把该处做成图片。</li>',
        '</ul>'
      ].join(''),
      buttons: [{ label: '开始使用', primary: true }]
    });
  }

  /* ══════════════════════════════════════════════════════════════════════
     17.5 右键菜单
     选中元素时给出元素操作，未选中时给出页面操作 —— 这是「顺手编辑」
     的关键一环：层级、对齐、复制、删除都不该逼用户去顶栏找按钮。
     ══════════════════════════════════════════════════════════════════════ */

  function closeContextMenu() {
    var m = $('ctxmenu');
    if (m) m.hidden = true;
  }

  function buildContextItems(ctx, forceMulti) {
    ctx = ctx || {};
    var onSlide = ctx.slideIndex !== undefined && ctx.slideIndex !== null;
    var slideIndex = onSlide ? ctx.slideIndex : store.current;
    var hasSel = E.selection.length > 0;
    var multi = forceMulti !== undefined && forceMulti !== null
      ? !!forceMulti
      : E.selection.length > 1;

    if (onSlide) {
      return [
        { ico: '＋', text: '在上方插入一页', run: function () { insertSlideAt(slideIndex); } },
        { ico: '＋', text: '在下方插入一页', run: function () { insertSlideAt(slideIndex + 1); } },
        { sep: true },
        { ico: '⧉', text: '复制此页', run: function () { duplicateSlide(slideIndex); } },
        { ico: '✕', text: '删除此页', danger: true, run: function () { doDeleteSlide(slideIndex); } },
        { sep: true },
        { ico: '?', text: '快捷键一览', run: showShortcuts },
      ];
    }

    if (!hasSel) {
      var pageItems = [
        { ico: '▣', text: '全选本页元素', run: selectAllOnSlide },
        { sep: true },
        { ico: '＋', text: '新建一页', run: function () { insertSlideAt(store.count()); } },
        { ico: '⧉', text: '复制当前页', run: function () { duplicateSlide(store.current); } },
        { sep: true },
        { ico: '?', text: '快捷键一览', run: showShortcuts },
      ];
      /* 嵌入模式没有主题切换入口（顶栏那个按钮已撤），这里也一并撤掉 */
      if (!EMBED) pageItems.push({ ico: '◐', text: '切换深色 / 浅色', run: toggleTheme });
      return pageItems;
    }

    var items = [
      { ico: '✎', text: '编辑文字', run: function () {
        var n = E.selection[0];
        if ((n.textContent || '').trim()) beginTextEdit(n);
        else toast('这个元素没有可编辑的文字', 'info', 1800);
      } },
      { sep: true },
      { ico: '⧉', text: '复制', hint: 'Ctrl+C', run: copySelection },
      { ico: '⎘', text: '再制', hint: 'Ctrl+D', run: duplicateSelection },
      { ico: '🗑', text: '删除', hint: 'Del', danger: true, run: deleteSelection },
      { sep: true },
      { ico: '⬆', text: '上移一层', hint: 'Ctrl+]', run: function () { layerAction('up'); } },
      { ico: '⬇', text: '下移一层', hint: 'Ctrl+[', run: function () { layerAction('down'); } },
      { ico: '⤒', text: '置于顶层', run: function () { layerAction('front'); } },
      { ico: '⤓', text: '置于底层', run: function () { layerAction('back'); } },
      { sep: true },
      { ico: '⊡', text: '锁定 / 解锁', run: toggleLockSelection },
    ];

    if (multi) {
      items = items.concat([
        { sep: true },
        { ico: '⬅', text: '左对齐', run: function () { alignAction('left'); } },
        { ico: '↔', text: '水平居中', run: function () { alignAction('hcenter'); } },
        { ico: '➡', text: '右对齐', run: function () { alignAction('right'); } },
        { ico: '⬆', text: '顶对齐', run: function () { alignAction('top'); } },
        { ico: '↕', text: '垂直居中', run: function () { alignAction('vcenter'); } },
        { ico: '⬇', text: '底对齐', run: function () { alignAction('bottom'); } },
        { ico: '⇔', text: '水平等距', run: function () { alignAction('dist-h'); } },
        { ico: '⇕', text: '垂直等距', run: function () { alignAction('dist-v'); } },
      ]);
    }

    items.push({ sep: true });
    items.push({ ico: '?', text: '快捷键一览', run: showShortcuts });
    return items;
  }

  /* 右键菜单定位。
     坐标统一收口成**父页 client 坐标**：菜单是 position:fixed 的顶层节点，
     只有父页坐标能直接落到 left/top 上。以前画布那次传的是帧内坐标，
     两者差一个 stageRect 偏移，菜单就落在帧左上角附近而不是鼠标处。
     末端再做一次视口钳制：靠近右/下边缘时整体回推，不允许溢出屏幕。
     菜单比视口还高时把 top 压回 6px（而不是 Math.max(6, 负数) 之外再叠加），
     保证顶部始终可见 —— 否则顶部条目会被推出视口，菜单看起来"缺了一截"。 */
  function openContextMenu(opts) {
    opts = opts || {};
    var x = opts.x, y = opts.y;
    var menu = $('ctxmenu');
    if (!menu) return;
    menu.innerHTML = '';
    buildContextItems(opts.ctx, opts.forceMulti).forEach(function (it) {
      if (it.sep) { menu.appendChild(el('div', { class: 'ctx-sep' })); return; }
      var btn = el('button', {
        class: 'ctx-item' + (it.danger ? ' danger' : ''), type: 'button'
      });
      btn.appendChild(el('span', { class: 'ctx-ico', text: it.ico || '' }));
      btn.appendChild(el('span', { class: 'ctx-txt', text: it.text }));
      if (it.hint) btn.appendChild(el('span', { class: 'ctx-hint', text: it.hint }));
      btn.addEventListener('click', function () { closeContextMenu(); it.run(); });
      menu.appendChild(btn);
    });

    /* 必须先显示再量：offsetWidth/Height 在 display:none 时是 0，
       钳制会算成「菜单是 0×0」，于是永远不加偏移 */
    menu.hidden = false;
    var w = menu.offsetWidth, h = menu.offsetHeight;
    var gap = 6;
    menu.style.left = Math.max(gap, Math.min(x, window.innerWidth - w - gap)) + 'px';
    menu.style.top = Math.max(gap, Math.min(y, window.innerHeight - h - gap)) + 'px';
  }

  function insertSlideAt(index) {
    /* addBlankSlide(layout, index) 会把新页插到 index 处并切过去 */
    var at = Math.max(0, Math.min(store.count(), index));
    store.addBlankSlide('blank', at);
    loadStage(true).then(function () { renderRail(); updateInspector(); });
  }

  function duplicateSlide(index) {
    var i = (index === undefined) ? store.current : index;
    /* 先把当前舞台内容写回它自己那一页（此刻 current 仍等于正在显示页，安全）。
       随后走 loadStage 而不是 goSlide —— goSlide 开头会再 syncSlideDoc 一次，
       但那时 store.duplicateSlide 已把 current 挪到了副本上，会把「上一页」的画面
       误写进副本，于是复制出来的不是被复制的那一页。 */
    syncSlideDoc();
    store.duplicateSlide(i);
    loadStage(true).then(function () { renderRail(); renderRailThumbs(); updateInspector(); });
  }

  function selectAllOnSlide() {
    var doc = frameDoc();
    var root = WD.render.findRoot(doc);
    if (!root) return;
    var win = frameWin();
    var picked = [];
    for (var i = 0; i < root.children.length; i++) {
      if (U.shouldSkip(root.children[i])) continue;
      if (isSelectable(root.children[i], win)) picked.push(root.children[i]);
    }
    if (!picked.length) { toast('本页没有可选择的元素', 'info', 1600); return; }
    setSelection(picked);
  }

  function toggleLockSelection() {
    var anyUnlocked = E.selection.some(function (n) { return !n.hasAttribute('data-wd-locked'); });
    E.selection.forEach(function (n) {
      if (anyUnlocked) n.setAttribute('data-wd-locked', '1');
      else n.removeAttribute('data-wd-locked');
    });
    refreshOverlay();
    commit(anyUnlocked ? '锁定元素' : '解锁元素');
    toast(anyUnlocked ? '已锁定所选元素' : '已解锁所选元素', 'ok', 1800);
  }

  function showShortcuts() {
    var rows = [
      ['选择', '单击选中 · Shift+单击多选 · 空白处拖动框选 · Esc 取消'],
      ['移动', '拖动元素 · 方向键 1px · Shift+方向键 10px'],
      ['缩放 / 旋转', '拖四角手柄 · 拖顶部圆点旋转（按住 Shift 吸附 15°）'],
      ['改文字', '双击元素直接编辑 · Esc 或 Ctrl+Enter 退出'],
      ['复制删除', 'Ctrl+C 复制 · Ctrl+V 粘贴 · Ctrl+D 再制 · Delete 删除'],
      ['层级', 'Ctrl+] 上移一层 · Ctrl+[ 下移一层 · 右栏图层段有置顶/置底'],
      ['历史', 'Ctrl+Z 撤销 · Ctrl+Shift+Z 重做'],
      ['对齐', '多选后用右键菜单对齐、分布'],
      ['图表', '选中图表后在右栏「图表数据」里改标题、分类、系列，改完自动生效（双击图表会把那段唤到眼前）'],
      ['插入', '顶栏「文本框 / 标题 / 形状 / 图片 / 视频」'],
      ['查找', 'Ctrl+F 查找文字 · Enter 下一个 · Esc 关闭'],
      ['样式搬运', '顶栏格式刷：选中源元素后点它，再点目标元素'],
      ['面板', 'Ctrl+\\ 一键显隐两侧 · 也可以拖卡片边缘的拉手单独收起'],
      ['放映', 'F5 进入 · ← → 或空格翻页 · Home/End 跳首页尾页 · N 备注 · F 全屏 · Esc 退全屏、再按退放映'],
      ['其他', 'Ctrl+O 打开课件 · Ctrl+S 保存工程 · Ctrl+E 导出 PPTX · Ctrl+0 适合窗口'],
    ];
    var html = '<table class="shortcuts"><tbody>' + rows.map(function (r) {
      return '<tr><th>' + U.escapeHtml(r[0]) + '</th><td>' + U.escapeHtml(r[1]) + '</td></tr>';
    }).join('') + '</tbody></table>';
    showModal({ title: '快捷键一览', html: html });
  }

  /* ══════════════════════════════════════════════════════════════════════
     18. 初始化
     ══════════════════════════════════════════════════════════════════════ */

  function initTheme() {
    /* 嵌入模式：固定浅色，且**不写回** localStorage ——
       那是单机工作台自己的偏好，嵌进来的引擎不该替它改。 */
    if (EMBED) {
      store.theme = 'light';
      document.documentElement.setAttribute('data-theme', 'light');
      return;
    }
    var saved = null;
    try { saved = localStorage.getItem('wizdeck.theme'); } catch (e) { /* ignore */ }
    applyTheme(saved || 'light');
  }

  function applyTheme(theme) {
    store.theme = theme;
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('wizdeck.theme', theme); } catch (e) { /* ignore */ }
  }

  function toggleTheme() {
    applyTheme(store.theme === 'dark' ? 'light' : 'dark');
  }

  /* 面板折叠 / 展开时让舞台缩放**逐帧跟随** CSS 宽度过渡。
     坑：以前 measure() 只在过渡开始前跑一次 + transitionend 收尾一次，
     中间态画布始终停在旧尺寸；一旦过渡被 ResizeObserver 打断又补一次
     measure，就会出现「先跳一半、再跳到底」的两段式抖动，用户主观感受
     就是"PPT 放大不流畅"。改成 rAF 每帧重读 canvas rect,画布就跟着
     面板同一条 cubic-bezier 曲线连续变化，视觉上是一次平滑的贴合。 */
  var FOLLOW_MS = 260;           /* 覆盖 220ms 过渡 + 一点余量 */
  var followRaf = 0;
  var settleTimer = null;

  function stopFollow() {
    if (followRaf) { cancelAnimationFrame(followRaf); followRaf = 0; }
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
    if (E.stage) E.stage._animLock = false;
    if (E.stage && E.stage.el) E.stage.el.classList.remove('stage-following');
  }

  function settleStage() {
    stopFollow();
    if (!E.stage) return;
    var avail = E.stage.canvasEl.getBoundingClientRect();
    E.stage._applyScale(avail.width, avail.height);
    updateZoomLabel();
    refreshOverlay();
    /* 画布尺寸定下来了，宿主那边该知道现在能放下多大的版面 */
    emitLayout();
  }

  function armSettleFallback() {
    /* 兜底：后台标签页 rAF 会被挂起 / 浏览器没派发 transitionend 时
       不能让画布永远停在中间态。340ms 覆盖 260ms 主动画 + 富余。 */
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(settleStage, 340);
  }

  function startFollow() {
    if (!E.stage) return;
    if (followRaf) cancelAnimationFrame(followRaf);
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
    E.stage._animLock = true;
    E.stage.el.classList.add('stage-following');
    var start = performance.now();
    function tick(now) {
      if (!E.stage) { followRaf = 0; return; }
      var avail = E.stage.canvasEl.getBoundingClientRect();
      E.stage._applyScale(avail.width, avail.height);
      updateZoomLabel();
      if (now - start < FOLLOW_MS) {
        followRaf = requestAnimationFrame(tick);
      } else {
        followRaf = 0;
        E.stage._animLock = false;
        E.stage.el.classList.remove('stage-following');
        /* 收尾再对齐一次,吃掉 CSS 过渡最后几帧的舍入误差 */
        var r2 = E.stage.canvasEl.getBoundingClientRect();
        E.stage._applyScale(r2.width, r2.height);
        updateZoomLabel();
        refreshOverlay();
        emitLayout();
      }
    }
    followRaf = requestAnimationFrame(tick);
    armSettleFallback();
  }

  /* transitionend 只在 rAF 循环没跑起来时才作为兜底收尾。
     循环自己会在 FOLLOW_MS 后干净结束,不需要额外触发。 */
  document.addEventListener('transitionend', function (e) {
    if (e.propertyName !== 'width') return;
    if (e.target !== $('sidebar') && e.target !== $('inspector')) return;
    if (followRaf) return;         /* 循环正在跑, 别抢 */
    settleStage();
  });

  /* 折叠 / 展开左右面板，并同步浮动拉手与顶栏按钮的状态 */
  function setPanelCollapsed(which, collapsed) {
    var panel = $(which === 'sidebar' ? 'sidebar' : 'inspector');
    if (!panel) return;
    panel.classList.toggle('collapsed', !!collapsed);

    var tab = $(which === 'sidebar' ? 'btn-rail-open' : 'btn-insp-open');
    var head = $(which === 'sidebar' ? 'btn-rail-collapse' : 'btn-insp-collapse');
    if (tab) tab.hidden = !collapsed;
    if (head) head.textContent = collapsed
      ? (which === 'sidebar' ? '⟩' : '⟨')
      : (which === 'sidebar' ? '⟨' : '⟩');

    startFollow();
  }

  /* ── 布局状态回报（宿主桥用）──────────────────────────────────────────
     宿主要把画布放大，就得知道引擎这边还占着多少地方：左右面板收没收、
     画布现在缩放到多少。宿主不能直接改引擎的 DOM —— 面板收放要走
     setPanelCollapsed（它负责起跟随动画并让画布在动画结束后重新适配），
     所以这条通道必须由引擎自己开。 */
  function panelState() {
    var sb = $('sidebar'), ins = $('inspector');
    return {
      /* true = 展开着 */
      sidebar: !!(sb && !sb.classList.contains('collapsed')),
      inspector: !!(ins && !ins.classList.contains('collapsed')),
      /* 画布当前缩放比（1920px 设计稿缩成了几成） */
      scale: E.stage ? E.stage.scale : 0
    };
  }

  var layoutHooks = [];
  function onLayoutChange(fn) { if (typeof fn === 'function') layoutHooks.push(fn); }
  function emitLayout() {
    if (!layoutHooks.length) return;
    var st = panelState();
    for (var i = 0; i < layoutHooks.length; i++) {
      try { layoutHooks[i](st); } catch (e) { /* 单个订阅者出错不影响别的 */ }
    }
  }

  function init() {
    initTheme();
    initSwatches();

    E.stage = new WD.render.Stage({
      el: $('stage'),
      frame: $('stage-frame'),
      canvas: $('stage-canvas'),
      onReady: function () {
        updateZoomLabel();
        refreshOverlay();
      }
    });

    /* 顶栏 */
    /* 顶栏**不再有**「打开」按钮：站点把引擎嵌进自己的页面后，文件级操作
       （打开 / 保存 / 导出）由站点顶栏统一提供，引擎顶栏只管编辑本身。
       空状态那一处的「打开课件文件」大按钮此前也已按站点要求删掉。
       所以打开本地课件只剩两条路：Ctrl+O 与把文件拖进窗口 ——
       两条路都落到下面这个 file-input 上，它必须留着。 */
    $('file-input').addEventListener('change', function () {
      var f = this.files && this.files[0];
      if (f) readFile(f);
      this.value = '';
    });
    /* 「示例」按钮与「载入示例课件」按钮都已按要求移除。
       loadSample 仍然保留为可编程入口（自动化测试与 localStorage 自动载入用）。 */
    var sampleBtn = $('btn-sample'); if (sampleBtn) sampleBtn.addEventListener('click', loadSample);
    var sampleBtn2 = $('btn-sample-2'); if (sampleBtn2) sampleBtn2.addEventListener('click', loadSample);
    $('btn-undo').addEventListener('click', doUndo);
    $('btn-redo').addEventListener('click', doRedo);
    $('btn-add-slide').addEventListener('click', function () {
      if (!store.model) { newDeck(); return; }
      /* 新建页可以选版式：空白页 / 标题页 / 章节页 / 内容页。
         以前这里只有一条「一律空白页」的路径 —— 想用现成骨架只能自己去画。 */
      showNewSlidePicker();
    });
    /* 「适合窗口」按钮已移除，Ctrl+0 与底部百分比点击仍可唤起 */
    $('btn-zoom-in').addEventListener('click', function () { zoomBy(1.15); });
    $('btn-zoom-out').addEventListener('click', function () { zoomBy(1 / 1.15); });
    $('zoom-label').addEventListener('click', function () {
      if (E.stage.zoom === 1) E.stage.fit(); else E.stage.setZoom(1);
      updateZoomLabel();
      emitLayout();
    });
    $('btn-present').addEventListener('click', startPresent);
    /* 嵌入模式：撤掉「主题」按钮。站点的外壳有自己的配色，引擎再挂一个切主题的
       入口，两层随时可能各走各的（实测：站点浅色外壳 + 引擎深色画布，很难看）。
       撤的是按钮本身，不动 $('btn-theme') 的其它引用 —— 它在非嵌入模式下照旧。 */
    if (EMBED) {
      var themeBtn = $('btn-theme');
      if (themeBtn && themeBtn.parentNode) themeBtn.parentNode.removeChild(themeBtn);
      /* 文件名胶囊（文件名 + 「有未保存修改」的点）也一并撤：站点上层栏已经
         显示课件标题了，引擎顶栏再来一份是重复。胶囊上那颗点表示的「有未保存
         修改」由站点上层栏显示（宿主桥本来就有 dirty 事件），所以撤掉不丢信息。
         顺带把胶囊后面那条分隔线也去掉，不然右边会留一根孤零零的竖线。 */
      var fileChip = $('file-chip');
      if (fileChip && fileChip.parentNode) fileChip.parentNode.removeChild(fileChip);
      var tbSep = document.querySelector('.tb-right > .tb-sep');
      if (tbSep && tbSep.parentNode) tbSep.parentNode.removeChild(tbSep);
    } else {
      $('btn-theme').addEventListener('click', toggleTheme);
    }
    $('btn-help').addEventListener('click', showHelp);
    var nativeBtn = $('btn-export-native');
    if (nativeBtn) nativeBtn.addEventListener('click', doExportNativePptx);

    /* 插入组：文本框 / 标题 / 形状 / 表格 / 公式 / 图表 走各自的子菜单，
       图片 / 视频与表格是直插（图片视频弹文件选择器，表格弹行列对话框）。 */
    $('btn-insert-image').addEventListener('click', function () { addElement('image'); });
    $('btn-insert-video').addEventListener('click', function () { addElement('video'); });
    $('btn-insert-table').addEventListener('click', function () { addElement('table'); });
    bindInsertMenu();
    /* 格式刷与查找 */
    bindPainter();
    bindFind();

    /* 画布绘制工具（自由绘制 / 多边形）的桥。
       绘制流程本身在 08-draw.js 里自己管监听与预览，但它不该知道
       检查器、撤销栈、选中态这些 UI 内部事 —— 这里只把需要的几件事交出去。
       桥必须在 bindInsertMenu 之后、用户可能点菜单之前就位。 */
    installDrawBridge();

    /* 面板折叠
       坑：原来的展开按钮就在面板的 .panel-head 里，而 .panel-head 在折叠时
       是 display:none —— 收起之后按钮跟着消失，再也点不回来。
       现在改成：折叠后由「贴边的浮动拉手」负责展开，顶栏也有总开关。 */
    $('btn-rail-collapse').addEventListener('click', function () {
      setPanelCollapsed('sidebar', !$('sidebar').classList.contains('collapsed'));
    });
    $('btn-insp-collapse').addEventListener('click', function () {
      setPanelCollapsed('inspector', !$('inspector').classList.contains('collapsed'));
    });
    $('btn-rail-open').addEventListener('click', function () { setPanelCollapsed('sidebar', false); });
    $('btn-insp-open').addEventListener('click', function () { setPanelCollapsed('inspector', false); });
    /* 顶栏的「面板」总开关按钮已按要求移除。
       一键显隐两侧改绑到 Ctrl+\ —— 单侧仍然由卡片边缘的拉手控制，
       所以并没有丢失操作路径。 */
    var toggleBothPanels = function () {
      var anyOpen = !$('sidebar').classList.contains('collapsed') ||
                    !$('inspector').classList.contains('collapsed');
      setPanelCollapsed('sidebar', anyOpen);
      setPanelCollapsed('inspector', anyOpen);
    };
    E.toggleBothPanels = toggleBothPanels;

    /* 添加元素已上移到顶栏的「文本框 / 标题 / 形状」插入组 */

    /* 图层操作按钮 */
    var layerBtn = function (id, kind) {
      var b = $(id);
      if (!b) return;
      b.addEventListener('click', function () {
        if (!E.selection.length) { toast('请先选中一个元素', 'warn', 1600); return; }
        layerAction(kind);
        renderLayers();
      });
    };
    layerBtn('btn-layer-up', 'up');
    layerBtn('btn-layer-down', 'down');
    layerBtn('btn-layer-front', 'front');
    layerBtn('btn-layer-back', 'back');

    /* 图表数据段（右栏）：改一下就重画，没有「应用」按钮。
       用 input 事件而不是 change —— change 只在失焦时触发，
       那就退回成「改完点别处才生效」，即时编辑的意义全没了。
       change 仍然再绑一份，让勾选框这类控件在部分浏览器上也能兜住。 */
    var chartSec = $('sec-chart');
    if (chartSec) {
      ['input', 'change'].forEach(function (t) {
        chartSec.addEventListener(t, function (ev) {
          var el = ev.target;
          if (!el || !el.id) return;
          if (el.id === 'chf-reset') return;
          /* 系列下拉是「就地改值」：它决定这个系列按柱还是按线画。
             走防抖会等 400ms 才变，而重建面板反而会让循环里下一次点不到
             下一个 select —— 所以**就地**重画，不重建。 */
          if (el.getAttribute && el.getAttribute('data-f') === 'kind') {
            applyChartPanelNow(true);
            return;
          }
          scheduleChartLive();
        });
      });
      /* 按钮类（加/删系列与分类、换色、背景色）走 click、不进上面那个 input 委托 ——
         它们不是输入控件，而且点一下该立刻重画，不该受「停手 0.4 秒」那条防抖约束
         （用户点完就在等图变，等一下反而像没生效）。 */
      chartSec.addEventListener('click', function (ev) {
        var t = ev.target;
        if (!t || !t.closest) return;
        /* 注意：这里**不能**无条件 ev.preventDefault()。以前那一句会把
           同一次点击的默认动作一并取消 —— 结果 ① 勾选框「显示图例 / 显示数值」
           永远打不上勾（checkbox 的切换就是 click 的默认动作），
           ② 程序 picks[k].click() 触发的原生色盘也被这句挡死。
           按钮都是 type="button"，本就没有需要阻止的默认行为，直接去掉。 */

        /* 加一个系列：基于面板当前状态追加，再立即落地 */
        if (t.closest('#chf-add-series')) { chartAddSeries(); return; }
        /* 加一个分类：给每个系列补一行空值 */
        if (t.closest('#chf-add-cat')) { chartAddCategory(); return; }

        var delSeries = t.closest('.series-row .chart-del');
        if (delSeries) { chartRemoveSeries(parseInt(delSeries.getAttribute('data-si'), 10)); return; }

        var delRow = t.closest('#chf-grid .chart-del');
        if (delRow) { chartRemoveCategory(parseInt(delRow.getAttribute('data-ri'), 10)); return; }

        /* 系列颜色格 */
        var sw = t.closest('.sw-series');
        if (sw) {
          /* 点一下 → 直接开**原生色盘**（渐变着色区 + 吸管 + 色相条 + HEX/RGB），
             色盘贴着这格弹出。选色由下面 .sw-pick 的 input 监听实时刷图。
             想快速沿色板轮换（挑一组明显不同的颜色）就 Alt+点。 */
          var which = sw.getAttribute('data-f') || 'stroke';
          var picks = sw.parentNode.querySelectorAll('.sw-pick');
          if (!ev.altKey) {
            for (var k = 0; k < picks.length; k++) {
              if ((picks[k].getAttribute('data-f') || 'stroke') !== which) continue;
              /* 先把色盘对准当前颜色，否则打开时停在旧色上 */
              var cur0 = sw.getAttribute('data-color') || '';
              if (/^#[0-9a-f]{3}$/i.test(cur0)) {
                cur0 = '#' + cur0[1] + cur0[1] + cur0[2] + cur0[2] + cur0[3] + cur0[3];
              }
              openColorPickerAt(picks[k], sw, cur0, null);
              break;
            }
            return;
          }
          var pal = WD.elements.chartPalette();
          var cur = sw.getAttribute('data-color') || '';
          var idx = pal.indexOf(cur);
          var next = pal[(idx + 1 + pal.length) % pal.length];
          sw.setAttribute('data-color', next);
          sw.style.background = next;
          applyChartPanelNow();
          return;
        }

        /* 背景色：无 / 预设 / 自定义 */
        if (t.closest('#chf-bg-none')) { chartSetBg(''); return; }
        var bg = t.closest('#chf-bg .sw-bg');
        if (bg) { chartSetBg(bg.getAttribute('data-color') || ''); return; }
        if (t.closest('#chf-bg-pick')) { chartPickBg(t.closest('#chf-bg-pick')); return; }
      });

      /* 原生取色器（色盘）选了色 → 立刻刷图，不走防抖。
         input 事件在色盘拖动过程中持续触发，所以这一路不被防抖管。 */
      chartSec.addEventListener('input', function (ev) {
        var pick = ev.target && ev.target.closest && ev.target.closest('.sw-pick');
        if (!pick) return;
        var which = pick.getAttribute('data-f') || 'stroke';
        /* 同一个 si 下两个 swatch + 两个 picker，按 data-f 找对应的那个 */
        var sels = pick.parentNode.querySelectorAll('.sw-series');
        var match = null;
        for (var i = 0; i < sels.length; i++) {
          if ((sels[i].getAttribute('data-f') || 'stroke') === which) { match = sels[i]; break; }
        }
        if (!match) return;
        /* input[type=color].value 永远是 #rrggbb，不要再叠一层 # */
        var hex = pick.value || '#000000';
        if (hex.charAt(0) !== '#') hex = '#' + hex;
        match.setAttribute('data-color', hex);
        match.style.background = hex;
        applyChartPanelNow();
      });
      $('chf-reset').addEventListener('click', function () {
        var info = chartDataOf(selected());
        if (!info) { toast('先选中一张图表', 'warn'); return; }
        if (chartLiveTimer) { clearTimeout(chartLiveTimer); chartLiveTimer = null; }
        repaintChart(info.img, WD.elements.defaultChartData(info.kind));
        commit('恢复示例图表');
        /* 数据已经变了，但签名相同的话 renderChartPanel 会直接返回、
           输入框里还留着旧值 —— 这里手动作废签名强制重建。 */
        chartPanelSig = '';
        renderChartPanel(selected());
        toast('已恢复为示例数据', 'ok');
      });
    }

    /* 选择框交互 */
    var frameBox = $('frame-box');
    frameBox.addEventListener('pointerdown', function (ev) {
      if (ev.target.classList.contains('handle')) return;
      if (E.selection.length && (ev.shiftKey || ev.ctrlKey || ev.metaKey)) {
        setSelection(E.selection.slice(1));
        return;
      }
      beginDrag('move', ev);
      ev.preventDefault();
    });
    /* 手柄指针：用**事件委托**统一处理 —— 多边形的顶点手柄是动态生成的，
       一次性 forEach 绑不到后来才插入的节点。data-h 决定走哪种拖拽。 */
    frameBox.addEventListener('pointerdown', function (ev) {
      var h = ev.target && ev.target.closest && ev.target.closest('.handle');
      if (!h || !frameBox.contains(h)) return;
      var kind = h.getAttribute('data-h') || '';
      if (kind === 'rot') beginDrag('rotate', ev);
      else if (kind === 'ep-start' || kind === 'ep-end' || kind === 'ep-bend'
            || kind === 'ep-c1' || kind === 'ep-c2') {
        beginEndpointDrag(kind, ev);
      } else if (kind.indexOf('vtx-') === 0) {
        beginVertexDrag(parseInt(kind.slice(4), 10), ev);
      } else {
        beginDrag('resize', ev);
      }
      ev.preventDefault();
      ev.stopPropagation();
    });
    /* 短元素（一行文字）在小缩放下几乎整块都被手柄 24px 的抓取范围盖住：
       双击的第二下落在父页手柄上，帧里收不到 dblclick ——「双击改字」永远进不去。
       把「双击手柄」等价回双击元素本身。 */
    frameBox.addEventListener('dblclick', function (ev) {
      var h = ev.target && ev.target.closest && ev.target.closest('.handle');
      if (!h || !frameBox.contains(h)) return;
      var el = E.selection[0];
      if (!el) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (el.hasAttribute('data-wd-chart')) { focusChartPanel(); return; }
      if (el.getAttribute('data-wd-added') === 'formula') {
        openLatexDialog(el.getAttribute('data-wd-latex') || '', el);
        return;
      }
      var block = textBlockFor(el);
      if (block) {
        if (block !== el) setSelection([block]);
        beginTextEdit(block);
      } else {
        setStatusHint('这个元素没有可直接编辑的文字，先选中里面的子元素再双击');
      }
    });

    /* 端点拖动：两点头模型的核心交互。
       拖起点 / 终点 / 拐点 → 改那个点在**画布上的绝对位置**，
       然后按三点重新求包围盒、写回元素的位置与尺寸，最后把三点重新归一化成比例。
       因为盒子是「推」出来的，所以拖出来的是任意角度的斜线 ——
       这正是「两点为主、可以任意拖动」想要的行为。 */
    var MIN_LINE_BOX = 8;   /* 包围盒下限：水平线高度为 0 的话手柄会叠在一起没法拖 */

    function beginEndpointDrag(handleKind, ev) {
      if (E.drag) return;
      var el = E.selection[0];
      if (!el) return;
      var lp = WD.elements.linePointsOf(el);
      if (!lp) return;
      var s = E.stage.scale;
      var startMx = ev.clientX, startMy = ev.clientY;
      /* 起手时把三点**一次性**换算成画布绝对坐标，后面都在绝对坐标里算 */
      var box = {
        x: parseFloat(el.style.left) || 0,
        y: parseFloat(el.style.top) || 0,
        w: parseFloat(el.style.width) || el.getBoundingClientRect().width,
        h: parseFloat(el.style.height) || el.getBoundingClientRect().height,
      };
      var toAbs = function (p) { return [box.x + p[0] / 100 * box.w, box.y + p[1] / 100 * box.h]; };
      var startPts = {
        p1: toAbs(lp.p1),
        p2: toAbs(lp.p2),
        bend: lp.bend ? toAbs(lp.bend) : null,
        c1: lp.c1 ? toAbs(lp.c1) : null,
        c2: lp.c2 ? toAbs(lp.c2) : null,
      };
      var key = handleKind === 'ep-start' ? 'p1'
        : handleKind === 'ep-end' ? 'p2'
        : handleKind === 'ep-c1' ? 'c1'
        : handleKind === 'ep-c2' ? 'c2'
        : 'bend';
      if (!startPts[key]) return;

      E.drag = { mode: 'endpoint', handle: handleKind };
      ev.preventDefault();
      ev.stopPropagation();

      function move(e) {
        /* 事件可能来自父页（手柄本身）或帧文档（指针滑到画布上方之后）。
           帧内的 clientX/Y 是**帧视口坐标**，要换算回父页坐标再算位移，
           否则鼠标一进画布，端点就会瞬移。 */
        var nx = e.clientX, ny = e.clientY;
        var fw = frameWin();
        if (fw && e.view === fw) {
          var sr = E.stage.el.getBoundingClientRect();
          nx = sr.left + e.clientX * s;
          ny = sr.top + e.clientY * s;
        }
        var dx = (nx - startMx) / s;
        var dy = (ny - startMy) / s;
        var pts = {
          p1: [startPts.p1[0], startPts.p1[1]],
          p2: [startPts.p2[0], startPts.p2[1]],
          bend: startPts.bend ? [startPts.bend[0], startPts.bend[1]] : null,
          c1: startPts.c1 ? [startPts.c1[0], startPts.c1[1]] : null,
          c2: startPts.c2 ? [startPts.c2[0], startPts.c2[1]] : null,
        };
        pts[key][0] += dx;
        pts[key][1] += dy;

        /* 包围盒只由「锚点 + 肘部拐点」决定：拖切线手柄只改弯曲、不改元素大小。 */
        var all = [pts.p1, pts.p2];
        if (pts.bend) all.push(pts.bend);
        var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        all.forEach(function (p) {
          if (p[0] < minX) minX = p[0];
          if (p[0] > maxX) maxX = p[0];
          if (p[1] < minY) minY = p[1];
          if (p[1] > maxY) maxY = p[1];
        });
        /* 太扁就居中撑到下限，否则手柄会叠成一点、拖不回来 */
        if (maxX - minX < MIN_LINE_BOX) {
          var mxc = (minX + maxX) / 2;
          minX = mxc - MIN_LINE_BOX / 2; maxX = mxc + MIN_LINE_BOX / 2;
        }
        if (maxY - minY < MIN_LINE_BOX) {
          var myc = (minY + maxY) / 2;
          minY = myc - MIN_LINE_BOX / 2; maxY = myc + MIN_LINE_BOX / 2;
        }
        var bw = maxX - minX, bh = maxY - minY;

        el.style.left = Math.round(minX) + 'px';
        el.style.top = Math.round(minY) + 'px';
        el.style.width = Math.round(bw) + 'px';
        el.style.height = Math.round(bh) + 'px';

        /* 绝对 → 比例（0~100）。用 round2 收敛浮点噪声，
           否则来回拖几次比例点会攒出一串 33.333333333 之类的小数。 */
        var r2 = function (v) { return Math.round(v * 100) / 100; };
        var norm = function (p) { return [r2((p[0] - minX) / bw * 100), r2((p[1] - minY) / bh * 100)]; };
        el.setAttribute('data-wd-p1', JSON.stringify(norm(pts.p1)));
        el.setAttribute('data-wd-p2', JSON.stringify(norm(pts.p2)));
        if (pts.bend) el.setAttribute('data-wd-bend', JSON.stringify(norm(pts.bend)));
        if (pts.c1) el.setAttribute('data-wd-c1', JSON.stringify(norm(pts.c1)));
        if (pts.c2) el.setAttribute('data-wd-c2', JSON.stringify(norm(pts.c2)));

        refreshOverlay();
      }
      function up() {
        window.removeEventListener('pointermove', move, true);
        window.removeEventListener('pointerup', up, true);
        window.removeEventListener('pointercancel', up, true);
        window.removeEventListener('blur', up, true);
        var d = frameDoc();
        if (d) {
          d.removeEventListener('pointermove', move, true);
          d.removeEventListener('pointerup', up, true);
          d.removeEventListener('pointercancel', up, true);
        }
        var w = frameWin();
        if (w) { w.removeEventListener('pointerup', up, true); w.removeEventListener('blur', up, true); }
        E.drag = null;
        var commitLabel = handleKind === 'ep-start' ? '调整起点'
          : handleKind === 'ep-end' ? '调整终点'
          : handleKind === 'ep-bend' ? '调整拐点'
          : handleKind === 'ep-c1' ? '调整起点切线'
          : handleKind === 'ep-c2' ? '调整终点切线'
          : '调整端点';
        commit(commitLabel);
      }
      /* ★ 必须同时在**父页和帧内**监听。
         端点手柄在父页，但拖动过程中手柄本身会跟着刷新、移走；
         松手时指针底下很可能已经是 iframe 了 —— 那一刻 pointerup 落在
         **帧文档**里，父页 window 根本收不到，于是 E.drag 永远清不掉，
         表现为「第一次拖有效，之后再拖就完全没反应」（beginEndpointDrag
         开头有 if (E.drag) return）。拖到窗口外松手也一样，所以补 blur 兜底。 */
      window.addEventListener('pointermove', move, true);
      window.addEventListener('pointerup', up, true);
      window.addEventListener('pointercancel', up, true);
      window.addEventListener('blur', up, true);
      var fd = frameDoc();
      if (fd) {
        fd.addEventListener('pointermove', move, true);
        fd.addEventListener('pointerup', up, true);
        fd.addEventListener('pointercancel', up, true);
      }
      var fw = frameWin();
      if (fw) { fw.addEventListener('pointerup', up, true); fw.addEventListener('blur', up, true); }
    }

    /* 顶点拖动：多边形闭合后逐个改形状。
       与端点拖动同一套「绝对坐标里搬一个点 → 重算包围盒 → 全部点重新归一化」的模型，
       区别只是点是任意多个（存 data-wd-points），且拖的是第 index 个顶点。
       非拖动点保持画布位置不变，所以拖动某个顶点时其余顶点原地不动、只有包围盒跟着胀缩。 */
    function beginVertexDrag(index, ev) {
      if (E.drag || !(index >= 0)) return;
      var el = E.selection[0];
      if (!el || !WD.elements.verticesOf) return;
      var verts = WD.elements.verticesOf(el);
      if (!verts.length || index >= verts.length) return;
      var s = E.stage.scale;
      var startMx = ev.clientX, startMy = ev.clientY;
      var box = {
        x: parseFloat(el.style.left) || 0,
        y: parseFloat(el.style.top) || 0,
        w: parseFloat(el.style.width) || el.getBoundingClientRect().width,
        h: parseFloat(el.style.height) || el.getBoundingClientRect().height,
      };
      var toAbs = function (p) { return [box.x + p[0] / 100 * box.w, box.y + p[1] / 100 * box.h]; };
      var startAbs = verts.map(toAbs);

      E.drag = { mode: 'vertex', index: index };
      ev.preventDefault();
      ev.stopPropagation();

      function move(e) {
        var nx = e.clientX, ny = e.clientY;
        var fw = frameWin();
        if (fw && e.view === fw) {
          var sr = E.stage.el.getBoundingClientRect();
          nx = sr.left + e.clientX * s;
          ny = sr.top + e.clientY * s;
        }
        var dx = (nx - startMx) / s;
        var dy = (ny - startMy) / s;
        var abs = startAbs.map(function (p) { return [p[0], p[1]]; });
        abs[index][0] += dx;
        abs[index][1] += dy;

        var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        abs.forEach(function (p) {
          if (p[0] < minX) minX = p[0];
          if (p[0] > maxX) maxX = p[0];
          if (p[1] < minY) minY = p[1];
          if (p[1] > maxY) maxY = p[1];
        });
        if (maxX - minX < MIN_LINE_BOX) {
          var mxc = (minX + maxX) / 2;
          minX = mxc - MIN_LINE_BOX / 2; maxX = mxc + MIN_LINE_BOX / 2;
        }
        if (maxY - minY < MIN_LINE_BOX) {
          var myc = (minY + maxY) / 2;
          minY = myc - MIN_LINE_BOX / 2; maxY = myc + MIN_LINE_BOX / 2;
        }
        var bw = maxX - minX, bh = maxY - minY;

        el.style.left = Math.round(minX) + 'px';
        el.style.top = Math.round(minY) + 'px';
        el.style.width = Math.round(bw) + 'px';
        el.style.height = Math.round(bh) + 'px';

        var r2 = function (v) { return Math.round(v * 100) / 100; };
        var norm = function (p) { return [r2((p[0] - minX) / bw * 100), r2((p[1] - minY) / bh * 100)]; };
        el.setAttribute('data-wd-points', JSON.stringify(abs.map(norm)));
        WD.elements.syncLine(el);
        refreshOverlay();
      }
      function up() {
        window.removeEventListener('pointermove', move, true);
        window.removeEventListener('pointerup', up, true);
        window.removeEventListener('pointercancel', up, true);
        window.removeEventListener('blur', up, true);
        var d = frameDoc();
        if (d) {
          d.removeEventListener('pointermove', move, true);
          d.removeEventListener('pointerup', up, true);
          d.removeEventListener('pointercancel', up, true);
        }
        var w = frameWin();
        if (w) { w.removeEventListener('pointerup', up, true); w.removeEventListener('blur', up, true); }
        E.drag = null;
        commit('调整顶点 ' + (index + 1));
      }
      window.addEventListener('pointermove', move, true);
      window.addEventListener('pointerup', up, true);
      window.addEventListener('pointercancel', up, true);
      window.addEventListener('blur', up, true);
      var fd = frameDoc();
      if (fd) {
        fd.addEventListener('pointermove', move, true);
        fd.addEventListener('pointerup', up, true);
        fd.addEventListener('pointercancel', up, true);
      }
      var fw2 = frameWin();
      if (fw2) { fw2.addEventListener('pointerup', up, true); fw2.addEventListener('blur', up, true); }
    }

    /* ══ 右键菜单：画布与左栏缩略图都可唤起 ══
       画布上的右键实际由**帧内**监听接住（见 bindFrameEvents —— 右键事件不跨文档
       冒泡），这一段负责帧外那一圈留白，以及左栏缩略图。两处最终都落到
       openCanvasContextMenu()，保证菜单内容与"右键的那个对象"永远一致。 */
    $('stage-frame').addEventListener('contextmenu', function (ev) {
      var p = clientToFrame(ev.clientX, ev.clientY);
      ev.preventDefault();
      /* 舞台还没就绪时没有帧内坐标可用，退化成纯位置菜单（不碰选区） */
      openCanvasContextMenu(p ? p.hit : null, { x: ev.clientX, y: ev.clientY });
    });
    $('rail').addEventListener('contextmenu', function (ev) {
      var item = ev.target.closest ? ev.target.closest('.rail-item') : null;
      if (!item) return;
      ev.preventDefault();
      var idx = Number(item.getAttribute('data-index'));
      /* 左栏同理：菜单描述的必须是右键那一页，所以先把舞台切过去 */
      if (isFinite(idx) && idx !== store.current) goSlide(idx);
      openContextMenu({ x: ev.clientX, y: ev.clientY, ctx: { slideIndex: idx } });
    });

    /* 模态 / 放映关闭 */
    $('modal-close').addEventListener('click', hideModal);
    $('modal').addEventListener('click', function (ev) { if (ev.target === $('modal')) hideModal(); });
    $('present-exit').addEventListener('click', stopPresent);
    $('present-notes-btn').addEventListener('click', togglePresentNotes);
    prevBtn = $('present-prev');
    nextBtn = $('present-next');
    fsBtn = $('present-fs');
    if (prevBtn) prevBtn.addEventListener('click', function () { goPresent(-1); });
    if (nextBtn) nextBtn.addEventListener('click', function () { goPresent(1); });
    if (fsBtn) fsBtn.addEventListener('click', toggleFullscreen);
    $('present').addEventListener('click', function (ev) {
      if (ev.target === $('present') || ev.target === $('present-frame')) {
        goPresent(1);
      }
    });

    /* ══ 舞台空白区：点击取消选择，拖动则框选 ══
       #marquee 的元素与样式一直存在，但从未接过逻辑 —— 框选其实是缺失的。
       难点：空白区上方盖着 iframe，指针事件会落到帧里；一旦帧收到 pointerdown
       还会把它当成「拖动元素」。所以进入框选时先关掉舞台的 pointer-events，
       让事件全部回到父页，由 window 监听统一处理。 */
    $('stage-canvas').addEventListener('pointerdown', function (ev) {
      var t = ev.target;
      if (t !== $('stage-canvas') && t !== $('stage') && t !== $('stage-frame')) return;
      if (ev.button !== 0) return;
      startMarquee(ev);
    });

    /* 窗口缩放 */
    var onResize = U.debounce(function () {
      E.stage.measure();
      updateZoomLabel();
      refreshOverlay();
    }, 120);
    window.addEventListener('resize', onResize);
    if (global.ResizeObserver) {
      new ResizeObserver(onResize).observe($('stage-canvas'));
    }

    /* 右键菜单的关闭时机：任意点击 / 滚动 / 缩放 / Esc 都应收起 */
    window.addEventListener('pointerdown', function (ev) {
      var menu = $('ctxmenu');
      if (!menu || menu.hidden) return;
      if (ev.target === menu || (ev.target.closest && ev.target.closest('#ctxmenu'))) return;
      closeContextMenu();
    }, true);
    window.addEventListener('wheel', closeContextMenu, { passive: true });
    window.addEventListener('resize', closeContextMenu);
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') closeContextMenu();
    }, true);

    /* 拖放文件 */
    var dragDepth = 0;
    window.addEventListener('dragenter', function (ev) {
      if (!ev.dataTransfer || Array.prototype.indexOf.call(ev.dataTransfer.types || [], 'Files') < 0) return;
      dragDepth++;
      document.body.classList.add('dragging-file');
    });
    window.addEventListener('dragover', function (ev) { ev.preventDefault(); });
    window.addEventListener('dragleave', function () {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) document.body.classList.remove('dragging-file');
    });
    window.addEventListener('drop', function (ev) {
      ev.preventDefault();
      dragDepth = 0;
      document.body.classList.remove('dragging-file');
      var files = ev.dataTransfer && ev.dataTransfer.files;
      if (!files || !files.length) return;
      /* 一批 SVG 拖进来 = 多页导入 */
      var svgs = Array.prototype.filter.call(files, function (f) { return /\.svg$/i.test(f.name); });
      if (svgs.length) { readSvgFiles(svgs); return; }
      var f = files[0];
      if (/\.pptx$/i.test(f.name)) { readFile(f); return; }
      if (!/\.(html?|wd\.html)$/i.test(f.name)) {
        toast('请拖入课件文件（.html / .htm / .wd.html）、.pptx 或 SVG', 'warn');
        return;
      }
      readFile(f);
    });

    /* 全局键盘 */
    window.addEventListener('keydown', onKeyDown);

    /* 离开前提醒 */
    window.addEventListener('beforeunload', function (ev) {
      if (store.dirty) { ev.preventDefault(); ev.returnValue = ''; return ''; }
    });

    /* 状态订阅 */
    store.on('change', function () { updateHistoryButtons(); });
    store.on('dirty', function () { updateHistoryButtons(); });
    store.on('history', function () { updateHistoryButtons(); });
    store.on('slide', function () { updateStatus(); });

    bindInspector();
    bindFormatBar();
    /* 分区折叠的 DOM 改造要在 bindInspector 之后做：
       那一步只搬节点、不重建控件，已经绑好的事件处理器跟着节点一起搬家，不会失效。
       放在这里也保证了首次 updateInspector 之前分区结构已经就位。 */
    buildInspSections();
    bindInspTabs();
    setStatusHint(null);
    updateZoomLabel();
    updateHistoryButtons();

    /* 自动尝试载入示例（仅在通过 http/file 且存在示例时） */
    tryLoadAutostart();
  }

  function tryLoadAutostart() {
    var wantSample = false;
    try {
      if (localStorage.getItem('wizdeck.autosample') === '1') wantSample = true;
    } catch (e) { /* ignore */ }
    if (wantSample) loadSample();
  }

  /* 暴露给外部调试与自动化校验 */
    /* ══════════════════════════════════════════════════════════════════════
     19. 顶栏新组件：下拉菜单 / 插入组 / 格式刷 / 查找
     ══════════════════════════════════════════════════════════════════════ */

  /* 通用下拉：点外面或按 Esc 关闭。菜单用 JS 填充，方便按状态动态生成。 */
  var openMenu = null;
  function closeMenus(except) {
    if (!openMenu || openMenu === except) { openMenu = null; return; }
    openMenu.menu.hidden = true;
    if (openMenu.trigger) openMenu.trigger.setAttribute('aria-expanded', 'false');
    /* 必须置空。曾经这里漏了 openMenu = null，于是：
       点一次打开 → 再点一次收起 → 第三次再也打不开。
       因为 toggle 逻辑判断的是 openMenu.menu === menu，
       而 openMenu 一直指着那个「已经 hidden」的菜单，每次都误判成「本来就开着」。 */
    openMenu = null;
  }
  function showMenu(trigger, menu, build) {
    /* 判断「这次是开还是关」只能看菜单自己的 hidden ——
       不能看 openMenu，因为 openMenu 会被全局兜底逻辑提前改动。 */
    var wasOpen = !menu.hidden;
    closeMenus();
    if (wasOpen) return;
    menu.innerHTML = '';
    build(menu);
    menu.hidden = false;
    positionMenu(trigger, menu);
    trigger.setAttribute('aria-expanded', 'true');
    openMenu = { menu: menu, trigger: trigger };
  }

  /* 菜单用 fixed 定位，坐标每次现算。
     为什么不用 absolute：顶栏改成了横向滚动容器（按钮都变成「图标 + 文字」，
     宽度装不下时必须能滚），而 absolute 的后代会被祖先的 overflow 直接裁掉 ——
     下拉一展开就只剩一条边。fixed 的包含块是视口，不受滚动容器裁剪影响。 */
  function positionMenu(trigger, menu) {
    var r = trigger.getBoundingClientRect();
    var w = menu.offsetWidth || 200;
    var h = menu.offsetHeight || 120;
    /* 两边都要夹。以前只夹了左边：菜单是「触发按钮右缘 - 菜单宽」定位的，
       一旦触发按钮本身被顶栏横向滚动推出了视口（插入组变宽 + 文字格式条出现
       就会这样），菜单就会整块落在屏幕右边看不见的地方。
       顶栏本来就装不下而要滚动，所以「按钮可能不在视野内」是常态，不是意外。 */
    var left = r.right - w;
    if (left + w > window.innerWidth - 10) left = window.innerWidth - 10 - w;
    if (left < 10) left = 10;
    var top = r.bottom + 6;
    if (top + h > window.innerHeight - 10) top = Math.max(10, window.innerHeight - 10 - h);
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
  }

  /* 「保存与导出」下拉已随顶栏按钮一起下线：文件级操作由站点顶栏统一提供
     （导出 PPTX / 保存到云端 / 从课件库取件），引擎顶栏只管编辑本身。
     保留下来的能力与入口：
       保存到浏览器  Ctrl+S                            -> saveProject()
       导出 PPTX     Ctrl+E / 站点宿主桥 export-pptx   -> doExportPptx()
       打开本地课件  Ctrl+O / 拖拽                     -> file-input
     原本只在菜单里的「导出为 HTML（放映页）」与「导出为 HTML（工程文件）」
     随菜单一起下线（那两个函数没有别的调用方，留着就是死代码）。 */

  /* 插入组：「形状」下拉。图标是 Unicode 几何符号 ——
     它们只占 16px 的一格，右边还有文字说明，不需要自己画一套 SVG。 */
  /* 形状下拉。分组用 menu-sep 隔开（几何 → 一维 → 曲线族），
     顺序与 PowerPoint / Bento 一致：先基本形状，再线条，最后是曲线与自由形状。
     线条与曲线族的图标刻意选成「看得出来是哪种线」的：
     曲线是弧、连接线是折角、曲线连接线是 S、自由绘制是随手一笔、多边形是六边形。 */
  var SHAPE_KINDS = [
    { k: 'rect', ico: '▭', txt: '矩形' },
    { k: 'round', ico: '▢', txt: '圆角矩形' },
    { k: 'circle', ico: '◯', txt: '圆形' },
    { k: 'oval', ico: '⬭', txt: '椭圆' },
    { k: 'triangle', ico: '△', txt: '三角形' },
    { k: 'para', ico: '▱', txt: '平行四边形' },
    { k: 'poly', ico: '⬡', txt: '多边形', draw: true },
    { sep: true },
    { k: 'line', ico: '╱', txt: '直线' },
    { k: 'arrow', ico: '⟶', txt: '箭头' },
    { k: 'dblarrow', ico: '⟷', txt: '双向箭头' },
    { sep: true },
    { k: 'curve', ico: '◜', txt: '曲线' },
    { k: 'connector', ico: '⌐', txt: '连接线' },
    { k: 'connectorcurve', ico: '∿', txt: '曲线连接线' },
    { k: 'drawn', ico: '✎', txt: '自由绘制', draw: true },
    /* 图片 / 视频不混在这里 —— 它们要弹文件选择器、是「独立能力」而不是「形状」，
       混在形状里既容易被误点，也让这个下拉名不副实。已上移为顶栏两个按钮。 */
  ];

  /* 标题：一到四级。图标写 H1~H4 —— 四个一模一样的「H」并排放着，
     光看图标根本分不出级别，只能把鼠标一个个停上去等 tooltip。 */
  var TITLE_KINDS = [
    { k: 'title1', ico: 'H1', txt: '一级标题' },
    { k: 'title2', ico: 'H2', txt: '二级标题' },
    { k: 'title3', ico: 'H3', txt: '三级标题' },
    { k: 'title4', ico: 'H4', txt: '四级标题' },
  ];

  /* 文本框：横排 / 竖排 */
  var TEXT_KINDS = [
    { k: 'text', ico: '↔', txt: '横向文本框' },
    { k: 'textv', ico: '↕', txt: '竖向文本框' },
  ];

  /* 公式：直接插入 / LaTeX 弹窗（自动解析）。
     文案照 PowerPoint 的「插入公式 / 插入 LaTeX」来：那个图标本身就在讲
     「这是公式 / 这是 LaTeX」，用户不需要先读懂文字再决定点哪个。 */
  var FORMULA_KINDS = [
    { k: 'formula', ico: '√x', txt: '插入公式' },
    { k: 'latex', ico: 'TeX', txt: '插入 LaTeX' },
  ];

  /* 图表 */
  var CHART_KINDS = [
    { k: 'bar', ico: '▊', txt: '柱状图' },
    { k: 'chartline', ico: '⟋', txt: '折线图' },
    { k: 'pie', ico: '◔', txt: '饼状图' },
  ];

  /* 插入组的通用下拉：文本框 / 标题 / 形状 / 公式 / 图表。
     条目样式是 **左边图标、右边文字**。
     以前这里是一排只有符号的方块：四个「H」并排放在一起，
     哪个是一级哪个是四级全靠猜；中文标签被藏在 title 里，得把鼠标停上去等一秒才读得到。

     kinds 里 { sep:true } 是分组分隔线；{ draw:true } 表示这个形状要在画布上
     拖 / 点着画（自由绘制、多边形），点它只切换到绘制态，元素由 WD.drawTool 落地。 */
  function bindKindMenu(triggerId, menuId, kinds) {
    var trigger = $(triggerId);
    var menu = $(menuId);
    if (!trigger || !menu) return;
    trigger.addEventListener('click', function (ev) {
      ev.stopPropagation();
      showMenu(trigger, menu, function (m) {
        var row = el('div', { class: 'shape-row' });
        kinds.forEach(function (s) {
          if (s.sep) { row.appendChild(el('div', { class: 'menu-sep' })); return; }
          var b = el('button', { class: 'menu-item', type: 'button', title: s.txt });
          b.appendChild(el('span', { class: 'mi-ico', text: s.ico }));
          b.appendChild(el('span', { class: 'mi-txt', text: s.txt }));
          if (s.draw) b.appendChild(el('span', { class: 'mi-hint', text: '画布上拖/点' }));
          b.addEventListener('click', function () {
            closeMenus();
            if (s.draw && WD.drawTool) WD.drawTool.start(s.k);
            else addElement(s.k);
          });
          row.appendChild(b);
        });
        m.appendChild(row);
      });
    });
  }

  function bindInsertMenu() {
    bindKindMenu('btn-insert-shape', 'menu-insert', SHAPE_KINDS);
    bindKindMenu('btn-insert-title', 'menu-title', TITLE_KINDS);
    bindKindMenu('btn-insert-text', 'menu-text', TEXT_KINDS);
    bindKindMenu('btn-insert-formula', 'menu-formula', FORMULA_KINDS);
    bindKindMenu('btn-insert-chart', 'menu-chart', CHART_KINDS);
  }

  /* ── 格式刷：把源元素的「视觉相关」内联样式复制到目标元素 ──
     只搬视觉属性，不搬定位/尺寸 —— 否则会把目标的版面整个顶掉。 */
  var PAINT_PROPS = [
    'color', 'background-color', 'background-image', 'background-size', 'background-position',
    'background-repeat', 'border', 'border-top', 'border-right', 'border-bottom', 'border-left',
    'border-width', 'border-style', 'border-color', 'border-radius', 'box-shadow',
    'font-family', 'font-size', 'font-weight', 'font-style', 'text-align', 'text-decoration',
    'line-height', 'letter-spacing', 'text-transform', 'opacity', 'filter', 'mix-blend-mode',
  ];
  var painter = null;   /* { source: 节点, styles: {} } */

  function capturePaint(node) {
    var out = {};
    var cs = frameWin().getComputedStyle(node);
    PAINT_PROPS.forEach(function (p) {
      var v = cs.getPropertyValue(p);
      if (v && v !== 'normal' && v !== 'none' && v !== 'auto' && v !== '0px' && v !== 'rgba(0, 0, 0, 0)') {
        out[p] = v;
      }
    });
    return out;
  }

  function setPainterActive(on) {
    var b = $('btn-painter');
    if (b) b.classList.toggle('on', !!on);
  }

  function bindPainter() {
    var btn = $('btn-painter');
    if (!btn) return;
    btn.addEventListener('click', function () {
      if (painter) { painter = null; setPainterActive(false); setStatusHint('格式刷已取消'); return; }
      var src = E.selection[0];
      if (!src) { toast('先选中一个元素，再点格式刷', 'warn'); return; }
      painter = { styles: capturePaint(src), name: U.elementLabel(src) };
      setPainterActive(true);
      setStatusHint('格式刷已就绪：点另一个元素套用 · 再点一次按钮取消');
    });
  }

  /* 格式刷生效点：挂在画布 pointerdown 的最前面（E.selection 变化之前） */
  function tryPaint(target) {
    if (!painter || !target) return false;
    var styles = painter.styles;
    Object.keys(styles).forEach(function (p) { setStyleSmart(target, p, styles[p]); });
    refreshOverlay();
    updateInspectorValues();
    commit('格式刷');
    /* 一次性：用完即失效，避免误连点把整页刷成一样 */
    painter = null;
    setPainterActive(false);
    setStatusHint('已套用格式 · 需要继续请再点一次格式刷');
    return true;
  }

  /* ── 查找 ── */
  var findState = { hits: [], idx: -1, nodes: [] };

  function clearFindMarks() {
    var doc = frameDoc();
    if (!doc) return;
    doc.querySelectorAll('[data-wd-find-hit]').forEach(function (n) { n.removeAttribute('data-wd-find-hit'); });
  }

  function runFind(q, dir) {
    clearFindMarks();
    findState.hits = []; findState.nodes = []; findState.idx = -1;
    var cnt = $('find-count');
    if (!q) { if (cnt) cnt.textContent = ''; return; }

    /* 搜当前页全部文本节点；命中后把所属的可选元素标出来 */
    var doc = frameDoc();
    var win = frameWin();
    if (!doc) return;
    var walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, null);
    var n;
    while ((n = walker.nextNode())) {
      if (!n.nodeValue || n.nodeValue.toLowerCase().indexOf(q.toLowerCase()) < 0) continue;
      var host = n.parentElement;
      while (host && !isSelectable(host, win)) host = host.parentElement;
      if (!host) continue;
      if (findState.nodes.indexOf(host) < 0) findState.nodes.push(host);
    }

    findState.nodes.forEach(function (el) {
      el.setAttribute('data-wd-find-hit', '1');
      findState.hits.push(el);
    });

    if (!findState.hits.length) {
      if (cnt) cnt.textContent = '无结果';
      setStatusHint('没有找到「' + q + '」');
      return;
    }
    findState.idx = dir < 0 ? findState.hits.length - 1 : 0;
    focusFindHit();
  }

  function focusFindHit() {
    var n = findState.hits[findState.idx];
    var cnt = $('find-count');
    if (cnt && n) cnt.textContent = (findState.idx + 1) + ' / ' + findState.hits.length;
    if (!n) return;
    clearSelection();
    setSelection([n]);
    var doc = frameDoc();
    var root = rootEl();
    if (!root) return;
    var nr = n.getBoundingClientRect(), rr = root.getBoundingClientRect();
    /* 滚到可视范围内（帧里 scrolling=no，用 scrollTop 挪） */
    try {
      if (nr.top - rr.top < 60 || nr.bottom - rr.top > H - 60) {
        doc.documentElement.scrollTop = Math.max(0, nr.top - rr.top - H / 2);
      }
    } catch (e) { /* 忽略 */ }
    refreshOverlay();
  }

  function stepFind(dir) {
    if (!findState.hits.length) return;
    findState.idx = (findState.idx + dir + findState.hits.length) % findState.hits.length;
    focusFindHit();
  }

  function toggleFind(force) {
    var bar = $('find-bar');
    var btn = $('btn-find');
    if (!bar) return;
    var show = force === undefined ? bar.hidden : force;
    bar.hidden = !show;
    if (btn) btn.setAttribute('aria-expanded', String(show));
    if (show) {
      var input = $('find-input');
      if (input) { input.focus(); input.select(); }
    } else {
      clearFindMarks();
      findState.hits = []; findState.nodes = []; findState.idx = -1;
      var cnt = $('find-count'); if (cnt) cnt.textContent = '';
    }
  }

  function bindFind() {
    var input = $('find-input');
    if (!input) return;
    var timer = null;
    input.addEventListener('input', function () {
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { runFind(input.value.trim(), 1); }, 180);
    });
    input.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') { ev.preventDefault(); stepFind(ev.shiftKey ? -1 : 1); }
      else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); toggleFind(false); }
    });
    $('find-next').addEventListener('click', function () { stepFind(1); });
    $('find-prev').addEventListener('click', function () { stepFind(-1); });
    $('find-close').addEventListener('click', function () { toggleFind(false); });
    $('btn-find').addEventListener('click', function (ev) { ev.stopPropagation(); toggleFind(); });
  }

  /* 关闭菜单 / 查找的全局兜底。
     注意这里是**冒泡**而不是捕获：捕获阶段会先于按钮自己的 handler 执行，
     于是「点一下打开、再点一下收起」的第二次点击会先被这里关掉，
     紧接着按钮又把它打开 —— 下拉就成了「只能下拉一次」。
     冒泡阶段里触发按钮已经 stopPropagation，走不到这里；
     再补一个 contains 判断兜住将来别的触发器。 */
  document.addEventListener('click', function (ev) {
    if (openMenu && openMenu.trigger && openMenu.trigger.contains(ev.target)) return;
    closeMenus();
  });
  /* 菜单是 fixed 定位的：顶栏一旦横向滚动，菜单就会和它的按钮脱节，
     所以滚动时直接收起来（也是 Office 那套 ribbon 的行为）。 */
  document.addEventListener('scroll', function (ev) {
    if (ev.target && ev.target.classList && ev.target.classList.contains('topbar')) closeMenus();
  }, true);
  window.addEventListener('resize', function () { closeMenus(); });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') closeMenus();
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'f') {
      ev.preventDefault();
      toggleFind();
    }
  });

  WD.app = {
    E: E, store: store, init: init, importHtml: importHtml, loadSample: loadSample,
    toast: toast, busy: busy, busyUpdate: busyUpdate, busyDone: busyDone, commit: commit,
    newDeck: newDeck, showHelp: showHelp, doExportPptx: doExportPptx,
    doExportNativePptx: doExportNativePptx,
    /* 直接载入一份现有模型（供脚本 / 自动化使用，跳过文件选择对话框） */
    loadDeck: function (deck, fileName) {
      adoptDeck(deck, fileName || (deck && deck.title) || '');
      return { slides: store.count() };
    },
    /* 重新装载当前舞台（模型被外部改动后调用） */
    reload: function () {
      renderRail();
      initFontOptions();
      return loadStage(true).then(function () { updateInspector(); updateHistoryButtons(); });
    },
  /* 内部函数暴露给自动化测试（真实用户不会用到） */
    _internal: {
      applyStyle: applyStyle,
      styleChanged: styleChanged,
      setStyleSmart: setStyleSmart,
      beginDrag: beginDrag,
      onDragMove: onDragMove,
      onDragEnd: onDragEnd,
      onKeyDown: onKeyDown,
      isTypingTarget: isTypingTarget,
      pickAt: pickAt,
      isSelectable: isSelectable,
      isInlineTextTag: isInlineTextTag,
      isPageBackdrop: isPageBackdrop,
      hasOwnPaint: hasOwnPaint,
      visualBox: visualBox,
      pinElement: pinElement,
      repositionElement: repositionElement,
      normalizePoint: normalizePoint,
      deleteSelection: deleteSelection,
      duplicateSelection: duplicateSelection,
      alignAction: alignAction,
      layerAction: layerAction,
      refreshOverlay: refreshOverlay,
      updateInspector: updateInspector,
      updateInspectorValues: updateInspectorValues,
      previewElemAnim: previewElemAnim,
      previewSlideAnim: previewSlideAnim,
      onFramePointerDown: onFramePointerDown,
      pickAt: pickAt,
      endTextEdit: endTextEdit,
      beginTextEdit: beginTextEdit,
      textBlockFor: textBlockFor,
      onFrameDblClick: onFrameDblClick,
      caretPositionAt: caretPositionAt,
      elementsInRect: elementsInRect,
      startMarquee: startMarquee,
      beginMarqueeFromFrame: beginMarqueeFromFrame,
      onMarqueeMove: onMarqueeMove,
      onMarqueeEnd: onMarqueeEnd,
      selectAllOnSlide: selectAllOnSlide,
      toggleLockSelection: toggleLockSelection,
      insertSlideAt: insertSlideAt,
      goSlide: goSlide,
      duplicateSlide: duplicateSlide,
      buildContextItems: buildContextItems,
      openContextMenu: openContextMenu,
      closeContextMenu: closeContextMenu,
      zOf: zOf,
      paintedOrder: paintedOrder,
      setSelection: setSelection,
      clearSelection: clearSelection,
      selected: selected,
      marqueeState: function () { return marqueeState; },
      addElement: addElement,
      elementSpecs: function () { return Object.keys(ELEMENT_SPECS); },
      renderLayers: renderLayers,
      layerNodes: layerNodes,
      reorderLayer: reorderLayer,
      computeSnap: computeSnap,
      snapTargets: snapTargets,
      drawGuides: drawGuides,
      clearGuides: clearGuides,
      guidesDom: function () { return ($('guides') || {}).innerHTML || ''; },
      /* 宿主桥（09-host.js）需要的几件内部工具：
         读取模型前必须先把待办的微调与当前页 DOM 落回模型，否则存出去的是旧状态。 */
      syncSlideDoc: syncSlideDoc,
      flushNudgeCommit: flushNudgeCommit,
      startPresent: startPresent,
      stopPresent: stopPresent,
      /* 面板显隐与布局回报：宿主把引擎嵌进自己的页面时，
         要能按「宿主能给多大地方」来收放引擎自己的左右栏，
         并知道收放之后画布缩放到了几成。
         setPanels({sidebar:true, inspector:false}) 里的 true 表示「收起」。 */
      setPanels: function (state) {
        state = state || {};
        if (typeof state.sidebar === 'boolean') setPanelCollapsed('sidebar', state.sidebar);
        if (typeof state.inspector === 'boolean') setPanelCollapsed('inspector', state.inspector);
        return panelState();
      },
      panelState: panelState,
      onLayoutChange: onLayoutChange,
      /* 缩放：宿主在自己的界面上放「放大 / 缩小」按钮时用（引擎自己的缩放控件
         在底部状态条上，站点那边够不着）。factor 是倍率：1.15 放大、1/1.15 缩小。
         改完必须 emitLayout —— 宿主顶栏那个「画布 NN%」靠这条事件更新。 */
      zoomBy: function (factor) {
        return zoomBy(factor);
      },
    },
    debug: {
      on: function () { WD_DEBUG = true; global.__wdLog = []; },
      off: function () { WD_DEBUG = false; },
      log: function () { return global.__wdLog || []; },
      clear: function () { global.__wdLog = []; },
    },
    /* 把每一页按浏览器渲染结果栅格化，返回 PNG dataURL 数组（用于导出保真度比对） */
    renderSlidePngs: function (width) {
      var out = [];
      var list = store.model ? store.model.slides : [];
      return list.reduce(function (p, slide, i) {
        return p.then(function () {
          return WD.render.mountFrame(slide.doc, { timeout: 20000 }).then(function (m) {
            var root = WD.render.findRoot(m.doc);
            return WD.render.rasterizeRootSlice(root, m.win, width || W).then(function (canvas) {
              out.push(canvas ? canvas.toDataURL('image/png') : null);
              m.frame.remove();
            });
          });
        });
      }, Promise.resolve()).then(function () { return out; });
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})(typeof window !== 'undefined' ? window : globalThis);
