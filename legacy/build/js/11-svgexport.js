/* ============================================================================
   11. SVG 导出：WizDeck 页面 → ppt-master 合同 SVG
   ----------------------------------------------------------------------------
   为什么要有这一层：
     · ppt-master 的 svg_to_pptx 把 SVG 转成**原生可编辑**的 PPTX
       （真表格 a:tbl、真图表 c:chart、真公式 m:oMath、custGeom 路径）；
     · 但它只认一份很窄的 SVG「合同」：每个可见根 <g id> 必须带
       data-pptx-bounds="x y w h"，表格 / 图表 / 公式用
       data-pptx-replace-with + <metadata type="application/json"> 声明语义；
       禁止 <style> / class / mask / foreignObject / textPath / <animate*>。
   所以导出器的职责不是「画一张像的图」，而是把编辑模型翻译成这份合同：
     · 文本框 → <text> + <tspan>（原生文本框）
     · 表格   → 语义表格 metadata（原生表格，行列可继续编辑）
     · 图表   → 图表 metadata（原生图表 + 内置工作簿）
     · 公式   → LaTeX metadata（原生公式）
     · 形状   → rect / ellipse / polyline / path（原生形状）
   几何一律以「浏览器实际渲染的盒子」为准（离屏 iframe 量测），
   与编辑器画布、PPTX 导出共用同一套坐标（1px = 9525 EMU）。
   ========================================================================== */
(function (global) {
  var WD = global.WD = global.WD || {};
  var X = WD.svgexport = WD.svgexport || {};

  var CANVAS_W = 1920, CANVAS_H = 1080;
  var NS = 'http://www.w3.org/2000/svg';

  function r2(v) { return Math.round(v * 100) / 100; }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function num(v, d) { var n = parseFloat(v); return isFinite(n) ? n : (d || 0); }

  /* ── 离屏量测：把一页 doc 装进隐藏 iframe，等字体就绪后再读几何 ────── */
  function openStage(docHtml) {
    return new Promise(function (resolve, reject) {
      var frame = document.createElement('iframe');
      frame.setAttribute('aria-hidden', 'true');
      frame.style.cssText = 'position:fixed;left:-30000px;top:0;width:' + CANVAS_W + 'px;height:' +
        CANVAS_H + 'px;border:0;visibility:hidden;pointer-events:none;';
      var timer = setTimeout(function () { done(new Error('页面装载超时')); }, 15000);
      var settled = false;
      function done(err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) { try { frame.remove(); } catch (e) {} reject(err); return; }
        var win = frame.contentWindow, doc = frame.contentDocument;
        var root = doc.querySelector('[data-wd-root]');
        if (!root) { frame.remove(); reject(new Error('页面里没有 [data-wd-root]')); return; }
        resolve({
          win: win, doc: doc, root: root, frame: frame,
          rootRect: root.getBoundingClientRect(),
          destroy: function () { try { frame.remove(); } catch (e) {} }
        });
      }
      frame.onload = function () {
        var win = frame.contentWindow, doc = frame.contentDocument;
        var ready = doc && doc.fonts && doc.fonts.ready ? doc.fonts.ready : Promise.resolve();
        ready.then(function () {
          /* 字体替换会改变行盒，再等一帧才量 */
          (win.requestAnimationFrame || function (cb) { setTimeout(cb, 16); })(function () {
            setTimeout(function () { done(null); }, 30);
          });
        }).catch(function () { done(null); });
      };
      frame.srcdoc = docHtml;
      document.body.appendChild(frame);
    });
  }

  /* ── 样式读取 ─────────────────────────────────────────────────────── */
  /* 颜色统一成 #RRGGBB + 独立透明度：ppt-master 的转换器对 rgb()/rgba()
     虽然兼容，但生成物约定用十六进制，且 alpha 必须拆成 fill-opacity。 */
  function cssColorInfo(v) {
    if (!v) return null;
    var s = String(v).trim();
    if (!s || s === 'transparent' || s === 'rgba(0, 0, 0, 0)') return null;
    var m = /^rgba?\(([^)]+)\)$/i.exec(s);
    if (!m) return { color: s, opacity: null };
    var parts = m[1].split(',').map(function (x) { return parseFloat(x); });
    if (parts.length < 3 || parts.some(function (n) { return !isFinite(n); })) {
      return { color: s, opacity: null };
    }
    var hex = '#' + parts.slice(0, 3).map(function (n) {
      var h = Math.max(0, Math.min(255, Math.round(n))).toString(16).toUpperCase();
      return h.length === 1 ? '0' + h : h;
    }).join('');
    var a = parts.length > 3 ? parts[3] : 1;
    return { color: hex, opacity: a < 0.999 ? r2(a) : null };
  }

  function solidFill(cs) {
    return cssColorInfo(cs.backgroundColor);
  }

  /* 只解析最常见的一路：linear-gradient(<angle>, c1, c2[, ...])。
     其它（conic / radial / 多层）整块交给快照兜底，不硬猜。 */
  function parseLinearGradient(cs) {
    var img = cs.backgroundImage || '';
    var m = /^linear-gradient\(\s*([-\d.]+deg)\s*,(.+)\)$/i.exec(img.trim());
    if (!m) return null;
    var angle = parseFloat(m[1]);
    var stops = m[2].split(/,(?![^(]*\))/).map(function (s) { return s.trim(); });
    if (stops.length < 2) return null;
    var cols = [];
    for (var i = 0; i < stops.length; i++) {
      var cm = /^(#[0-9a-f]{3,8}|rgba?\([^)]*\))/i.exec(stops[i]);
      if (!cm) return null;
      var info = cssColorInfo(cm[1]);
      cols.push(info ? info.color : cm[1]);
    }
    return { angle: angle, stops: cols };
  }

  /* 角度 → 渐变两端点（SVG 默认 x1=0 y1=0 x2=1 y2=0 是 90°） */
  function gradientAttrs(angle) {
    var rad = (angle - 90) * Math.PI / 180;
    var cx = 0.5, cy = 0.5, half = 0.5 / Math.max(Math.abs(Math.cos(rad)), Math.abs(Math.sin(rad)), 0.5);
    var dx = Math.cos(rad) * half, dy = Math.sin(rad) * half;
    return {
      x1: r2(cx - dx), y1: r2(cy - dy), x2: r2(cx + dx), y2: r2(cy + dy)
    };
  }

  function strokeOf(cs) {
    var w = num(cs.borderTopWidth, 0);
    if (!(w > 0) || cs.borderTopStyle === 'none' || cs.borderTopStyle === 'hidden') return null;
    var info = cssColorInfo(cs.borderTopColor);
    if (!info) return null;
    return { color: info.color, width: w, opacity: info.opacity };
  }

  /* 字体族只取第一个可用名：OOXML 一个 run 只能有一个字体 */
  function firstFamily(cs) {
    var f = (cs.fontFamily || '').split(',')[0].trim();
    return f.replace(/^["']|["']$/g, '') || 'Microsoft YaHei';
  }

  function fontAttrs(cs) {
    var out = {
      'font-family': firstFamily(cs),
      'font-size': r2(num(cs.fontSize, 16))
    };
    var w = num(cs.fontWeight, 400);
    if (w && w !== 400) out['font-weight'] = String(w);
    if (/italic/.test(cs.fontStyle || '')) out['font-style'] = 'italic';
    var ls = cs.letterSpacing;
    if (ls && ls !== 'normal') {
      var lv = num(ls, 0);
      if (lv) out['letter-spacing'] = r2(lv);
    }
    return out;
  }

  function attrStr(obj) {
    return Object.keys(obj).map(function (k) {
      return ' ' + k + '="' + esc(obj[k]) + '"';
    }).join('');
  }

  /* ── 文字：把元素的文本节点量成若干行盒 ────────────────────────────── */
  function textLines(el, stage) {
    var doc = el.ownerDocument, win = stage.win;
    var walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
    var lines = [], n;
    while ((n = walker.nextNode())) {
      var value = n.nodeValue;
      if (!value || !value.trim()) continue;
      var range = doc.createRange();
      range.selectNodeContents(n);
      var rects = Array.prototype.slice.call(range.getClientRects())
        .filter(function (r) { return r.width > 0.5 && r.height > 0.5; });
      if (!rects.length) continue;
      /* 同一文本节点被折行时会有多段：合成一个行盒（保守做法，不猜换行位置） */
      var left = Math.min.apply(null, rects.map(function (r) { return r.left; }));
      var right = Math.max.apply(null, rects.map(function (r) { return r.right; }));
      var top = Math.min.apply(null, rects.map(function (r) { return r.top; }));
      var bottom = Math.max.apply(null, rects.map(function (r) { return r.bottom; }));
      var cs = win.getComputedStyle(n.parentElement || el);
      lines.push({
        text: value.replace(/\s+/g, ' ').trim(),
        left: left, right: right, top: top, bottom: bottom,
        height: bottom - top,
        cs: cs
      });
    }
    return lines;
  }

  function textIsPlain(el) {
    var kids = el.querySelectorAll('*');
    for (var i = 0; i < kids.length; i++) {
      var k = kids[i];
      var tag = k.tagName;
      if (tag === 'BR' || tag === 'B' || tag === 'STRONG' || tag === 'I' || tag === 'EM' ||
          tag === 'SPAN' || tag === 'A' || tag === 'U' || tag === 'SMALL' || tag === 'SUP' ||
          tag === 'SUB' || tag === 'MARK' || tag === 'CODE' || tag === 'FONT') continue;
      return false;
    }
    return !!(el.textContent || '').trim();
  }

  function emitText(el, box, out, ctx) {
    var lines = textLines(el, ctx.stage);
    if (!lines.length) return false;
    lines.forEach(function (line) {
      var cs = line.cs;
      var align = cs.textAlign;
      var anchor = 'start', x = line.left;
      if (align === 'center') { anchor = 'middle'; x = (line.left + line.right) / 2; }
      else if (align === 'right' || align === 'end') { anchor = 'end'; x = line.right; }
      var fs = num(cs.fontSize, 16);
      var lh = line.height || num(cs.lineHeight, fs * 1.2);
      /* 行盒 → 基线：半行距 + 约 0.8 字号的升部（对中文/西文都够用） */
      var baseline = line.top + (lh - fs) / 2 + fs * 0.8;
      var attrs = fontAttrs(cs);
      attrs.x = r2(x);
      attrs.y = r2(baseline);
      var ci = cssColorInfo(cs.color);
      attrs.fill = (ci && ci.color) || '#1F2937';
      if (ci && ci.opacity != null) attrs['fill-opacity'] = ci.opacity;
      if (anchor !== 'start') attrs['text-anchor'] = anchor;
      out.push('<text' + attrStr(attrs) + '>' + esc(line.text) + '</text>');
    });
    return true;
  }

  function cssColor(v) {
    var info = cssColorInfo(v);
    return info ? info.color : '';
  }

  /* ── 形状 ─────────────────────────────────────────────────────────── */
  function emitBoxShape(el, box, out, ctx) {
    var cs = ctx.stage.win.getComputedStyle(el);
    var kind = el.getAttribute('data-wd-added') || '';
    var svgTag = el.getAttribute('data-wd-svg-tag') || '';
    var fillInfo = solidFill(cs);
    var grad = fillInfo ? null : parseLinearGradient(cs);
    var stroke = strokeOf(cs);
    var attrs = { x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h) };
    if (grad) {
      var gid = 'grad-' + (ctx.gradId++);
      attrs.fill = 'url(#' + gid + ')';
      var ga = gradientAttrs(grad.angle);
      var stopXml = grad.stops.map(function (c, i) {
        var off = grad.stops.length === 1 ? 0 : i / (grad.stops.length - 1);
        return '<stop offset="' + r2(off) + '" stop-color="' + esc(c) + '"/>';
      }).join('');
      ctx.defs.push('<linearGradient id="' + gid + '"' + attrStr(ga) + '>' + stopXml + '</linearGradient>');
    } else {
      attrs.fill = fillInfo ? fillInfo.color : 'none';
      if (fillInfo && fillInfo.opacity != null) attrs['fill-opacity'] = fillInfo.opacity;
    }
    if (stroke) {
      attrs.stroke = stroke.color;
      attrs['stroke-width'] = r2(stroke.width);
      if (stroke.opacity != null) attrs['stroke-opacity'] = stroke.opacity;
    }
    if (cs.opacity && num(cs.opacity, 1) < 0.999) attrs.opacity = r2(num(cs.opacity, 1));

    var isRound = svgTag === 'circle' || svgTag === 'ellipse' || kind === 'circle' || kind === 'oval';
    if (isRound) {
      var ea = {
        cx: r2(box.x + box.w / 2), cy: r2(box.y + box.h / 2),
        rx: r2(box.w / 2), ry: r2(box.h / 2),
        fill: attrs.fill
      };
      if (attrs['fill-opacity'] != null) ea['fill-opacity'] = attrs['fill-opacity'];
      if (stroke) {
        ea.stroke = stroke.color;
        ea['stroke-width'] = r2(stroke.width);
        if (stroke.opacity != null) ea['stroke-opacity'] = stroke.opacity;
      }
      if (attrs.opacity != null) ea.opacity = attrs.opacity;
      out.push('<ellipse' + attrStr(ea) + '/>');
      return;
    }
    var rad = num(cs.borderTopLeftRadius, 0);
    if (rad > 0) {
      attrs.rx = r2(Math.min(rad, Math.min(box.w, box.h) / 2));
      attrs.ry = attrs.rx;
    }
    out.push('<rect' + attrStr(attrs) + '/>');
  }

  /* 比例点 → 页面绝对坐标 */
  function pointsToAbs(el, box, raw) {
    var arr = raw;
    if (typeof raw === 'string') {
      try { arr = JSON.parse(raw); } catch (e) { arr = []; }
    }
    if (!Array.isArray(arr)) return [];
    return arr.map(function (p) {
      var x = Array.isArray(p) ? p[0] : (p && p.x);
      var y = Array.isArray(p) ? p[1] : (p && p.y);
      x = isFinite(x) ? x : 0; y = isFinite(y) ? y : 0;
      return [box.x + (x / 100) * box.w, box.y + (y / 100) * box.h];
    });
  }

  function strokeStyleOf(el, cs) {
    var raw = el.getAttribute('data-wd-stroke') || '';
    var info = cssColorInfo(raw);
    var opacity = info ? info.opacity : null;
    var color = info ? info.color : '';
    if (!color) {
      var s = strokeOf(cs);
      color = s ? s.color : '#3B6FD4';
      if (s && s.opacity != null) opacity = s.opacity;
    }
    var w = num(el.getAttribute('data-wd-w'), 0);
    if (!(w > 0)) {
      var s2 = strokeOf(cs);
      w = s2 ? s2.width : 3;
    }
    return { color: color, width: w, opacity: opacity };
  }

  function withStroke(st, attrs) {
    attrs.stroke = st.color;
    attrs['stroke-width'] = r2(st.width);
    if (st.opacity != null) attrs['stroke-opacity'] = st.opacity;
    return attrs;
  }

  function emitLine(el, box, out, ctx) {
    var cs = ctx.stage.win.getComputedStyle(el);
    var kind = el.getAttribute('data-wd-added') || '';
    var st = strokeStyleOf(el, cs);
    var rawPts = el.getAttribute('data-wd-points');

    if (kind === 'drawn' || kind === 'poly' || (rawPts && !el.getAttribute('data-wd-p1'))) {
      var pts = pointsToAbs(el, box, rawPts);
      if (pts.length < 2) return false;
      var d = 'M' + pts.map(function (p) { return r2(p[0]) + ',' + r2(p[1]); }).join(' L');
      if (kind === 'poly') d += ' Z';
      out.push('<path d="' + d + '"' + attrStr(withStroke(st, {
        fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
      })) + '/>');
      return true;
    }

    var lp = WD.elements && WD.elements.linePointsOf ? WD.elements.linePointsOf(el) : null;
    if (!lp) return false;
    var a = pointsToAbs(el, box, [lp.p1, lp.p2]);
    var p1 = a[0], p2 = a[1];
    if (kind === 'curve' || kind === 'connectorcurve') {
      var c = pointsToAbs(el, box, [lp.c1 || lp.bend || [50, 30], lp.c2 || lp.bend || [50, 30]]);
      out.push('<path d="M' + r2(p1[0]) + ',' + r2(p1[1]) + ' C' + r2(c[0][0]) + ',' + r2(c[0][1]) +
        ' ' + r2(c[1][0]) + ',' + r2(c[1][1]) + ' ' + r2(p2[0]) + ',' + r2(p2[1]) + '"' +
        attrStr(withStroke(st, { fill: 'none', 'stroke-linecap': 'round' })) + '/>');
    } else if (kind === 'connector') {
      var b = pointsToAbs(el, box, [lp.bend || [50, 90]])[0] || p1;
      out.push('<polyline points="' + r2(p1[0]) + ',' + r2(p1[1]) + ' ' + r2(b[0]) + ',' + r2(b[1]) +
        ' ' + r2(p2[0]) + ',' + r2(p2[1]) + '"' +
        attrStr(withStroke(st, { fill: 'none' })) + '/>');
    } else {
      out.push('<line x1="' + r2(p1[0]) + '" y1="' + r2(p1[1]) + '" x2="' + r2(p2[0]) + '" y2="' + r2(p2[1]) + '"' +
        attrStr(withStroke(st, {})) + '/>');
    }
    return true;
  }

  /* ── 语义对象：表格 / 图表 / 公式 ──────────────────────────────────── */
  function cssOrEmpty(v) {
    return cssColor(v);
  }

  function tableMeta(el, box, ctx) {
    var win = ctx.stage.win;
    var rows = Array.prototype.slice.call(el.rows || []);
    if (!rows.length) return null;
    var columns = [], body = [];
    rows.forEach(function (tr, ri) {
      var cells = Array.prototype.slice.call(tr.cells || []);
      var outRow = cells.map(function (td) {
        var cs = win.getComputedStyle(td);
        var cell = {
          text: (td.textContent || '').replace(/\s+/g, ' ').trim(),
          fill: cssOrEmpty(cs.backgroundColor),
          color: cssColor(cs.color),
          bold: num(cs.fontWeight, 400) >= 600,
          font_size: r2(num(cs.fontSize, 16)),
          align: cs.textAlign === 'center' ? 'ctr' : (cs.textAlign === 'right' ? 'r' : 'l'),
          valign: cs.verticalAlign === 'top' ? 'top' : (cs.verticalAlign === 'bottom' ? 'bottom' : 'middle')
        };
        if (td.colSpan > 1) cell.col_span = td.colSpan;
        if (td.rowSpan > 1) cell.row_span = td.rowSpan;
        return cell;
      });
      if (ri === 0) columns = outRow; else body.push(outRow);
    });
    return {
      schema: 'ppt-master.semantic-table.v2',
      x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h),
      columns: columns, rows: body
    };
  }

  var CHART_TYPE = { bar: 'column', chartline: 'line', pie: 'pie' };

  function chartMeta(el, box) {
    var raw;
    try { raw = JSON.parse(el.getAttribute('data-wd-chart') || '{}'); } catch (e) { return null; }
    var kind = el.getAttribute('data-wd-chart-kind') || raw.kind || 'bar';
    var labels = Array.isArray(raw.labels) ? raw.labels : [];
    var series = (Array.isArray(raw.series) ? raw.series : []).map(function (s) {
      return {
        name: String(s && s.name != null ? s.name : ''),
        values: Array.isArray(s && s.data) ? s.data.map(function (v) { var n = parseFloat(v); return isFinite(n) ? n : 0; }) : []
      };
    });
    if (!labels.length || !series.length) return null;
    return {
      x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h),
      name: (el.getAttribute('alt') || '图表'),
      type: CHART_TYPE[kind] || 'column',
      categories: labels.map(String),
      series: series
    };
  }

  /* ── 兜底：foreignObject 栅格化（合同不允许 foreignObject，但允许 <image>） ── */
  function rasterize(el, box, ctx) {
    return new Promise(function (resolve) {
      try {
        var clone = el.cloneNode(true);
        clone.removeAttribute('id');
        var W = Math.max(1, Math.round(box.w)), H = Math.max(1, Math.round(box.h));
        /* 克隆节点保留内联样式；放在同尺寸的 xhtml 容器里，按元素自身左上角对齐 */
        var wrap = '<div xmlns="http://www.w3.org/1999/xhtml" style="width:' + W + 'px;height:' + H +
          'px;overflow:hidden;position:relative;">' +
          '<div style="position:absolute;left:' + (-box.x) + 'px;top:' + (-box.y) + 'px;width:' +
          ctx.canvasW + 'px;height:' + ctx.canvasH + 'px;">' + clone.outerHTML + '</div></div>';
        var svg = '<svg xmlns="' + NS + '" width="' + W + '" height="' + H + '"><foreignObject x="0" y="0" width="' +
          W + '" height="' + H + '">' + wrap + '</foreignObject></svg>';
        var img = new Image();
        img.onload = function () {
          try {
            var cv = document.createElement('canvas');
            var scale = 2;
            cv.width = W * scale; cv.height = H * scale;
            var cx = cv.getContext('2d');
            cx.scale(scale, scale);
            cx.drawImage(img, 0, 0, W, H);
            resolve(cv.toDataURL('image/png'));
          } catch (e) { resolve(''); }
        };
        img.onerror = function () { resolve(''); };
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      } catch (e) { resolve(''); }
    });
  }

  /* ── 根级图元：给裸节点补一个稳定 id（便于定位/回放） ──────────────── */
  function withId(xml, id) {
    if (!xml || !id) return xml;
    var m = /^<([A-Za-z][\w:-]*)/.exec(xml);
    if (!m) return xml;
    return '<' + m[1] + ' id="' + esc(id) + '"' + xml.slice(m[0].length);
  }

  /* 语义替换组：只有表格 / 图表 / 公式需要 <g data-pptx-bounds>。
     普通图形与文字一律平铺为根级图元——ppt-master 的 flat page 就是这种写法，
     裸 <rect>/<text> 不参与「模块边界」校验，也不会互相判重叠。 */
  function markerGroup(kind, meta, box, idx, approxXml) {
    var attrs = {
      id: 'el-' + idx,
      'data-pptx-bounds': [r2(box.x), r2(box.y), r2(box.w), r2(box.h)].join(' '),
      'data-pptx-replace-with': kind
    };
    if (kind === 'formula') {
      attrs['data-pptx-x'] = r2(box.x);
      attrs['data-pptx-y'] = r2(box.y);
      attrs['data-pptx-width'] = r2(box.w);
      attrs['data-pptx-height'] = r2(box.h);
    } else {
      /* 元数据与可见近似由同一份编辑模型生成，JSON 才是权威；
         不录 SVG 回退哈希，否则原生导出会因「预览和基线不一致」拒绝替换。 */
      attrs['data-pptx-native-authority'] = 'json';
    }
    return '<g' + attrStr(attrs) + '>' + (approxXml || '') +
      '<metadata type="application/json">' + esc(JSON.stringify(meta)) + '</metadata></g>';
  }

  function imageNode(box, src, id, extra) {
    var attrs = {
      x: box.x, y: box.y, width: box.w, height: box.h,
      preserveAspectRatio: 'none', href: src
    };
    if (extra) Object.keys(extra).forEach(function (k) { attrs[k] = extra[k]; });
    return withId('<image' + attrStr(attrs) + '/>', id);
  }

  /* 单个元素 → 零到多个根级节点（保持原 z 序） */
  async function elementNodes(el, box, ctx, warnings, idx) {
    var stage = ctx.stage;
    var added = el.getAttribute('data-wd-added') || '';
    var nodes = [];

    if (el.tagName === 'TABLE' && el.hasAttribute('data-wd-added')) {
      var tMeta = tableMeta(el, box, ctx);
      if (tMeta) return [markerGroup('table', tMeta, box, idx, drawTableApprox(tMeta))];
    } else if (el.tagName === 'IMG' && el.hasAttribute('data-wd-chart')) {
      var cMeta = chartMeta(el, box);
      if (cMeta) return [markerGroup('chart', cMeta, box, idx, drawChartApprox(cMeta, box))];
    } else if (added === 'formula') {
      var csF = stage.win.getComputedStyle(el);
      var fMeta = {
        latex: el.getAttribute('data-wd-latex') || '',
        display: 'block',
        font_size: 28,
        color: cssColor(csF.color) || '#111C2B',
        align: 'left'
      };
      return [markerGroup('formula', fMeta, box, idx, drawFormulaApprox(fMeta, box, el))];
    } else if (el.tagName === 'IMG' || el.tagName === 'VIDEO') {
      var src = el.tagName === 'VIDEO'
        ? (el.getAttribute('poster') || '')
        : (el.getAttribute('src') || '');
      if (src) nodes.push(imageNode(box, src, 'el-' + idx));
      else warnings.push({ code: 'empty-media', el: added || el.tagName });
      return nodes;
    } else if (added === 'drawn' || added === 'poly' ||
               (WD.elements && WD.elements.isLineKind && WD.elements.isLineKind(added))) {
      var lineOut = [];
      if (emitLine(el, box, lineOut, ctx)) nodes.push(withId(lineOut[0], 'el-' + idx));
      else warnings.push({ code: 'empty-line', el: added });
      return nodes;
    } else if (el.querySelector && el.querySelector('svg') && el.children.length === 0) {
      /* 兼容：元素里直接放了 <svg>（极少见），整块快照 */
      var png0 = await rasterize(el, box, ctx);
      if (png0) nodes.push(imageNode(box, png0, 'el-' + idx));
      else warnings.push({ code: 'unsupported-node', el: added || el.tagName });
      return nodes;
    } else if (textIsPlain(el)) {
      /* 带底色的文字块（卡片标题等）：底色与文字各自成平铺图元，
         PPTX 里就是「一个矩形 + 一个文本框」，都能单独继续编辑。 */
      var csT = stage.win.getComputedStyle(el);
      if (solidFill(csT) || parseLinearGradient(csT) || strokeOf(csT)) {
        var shapeOut = [];
        emitBoxShape(el, box, shapeOut, ctx);
        if (shapeOut.length) nodes.push(withId(shapeOut[0], 'el-' + idx + '-bg'));
      }
      var textOut = [];
      if (emitText(el, box, textOut, ctx)) {
        textOut.forEach(function (t, k) {
          nodes.push(withId(t, 'el-' + idx + (textOut.length > 1 ? '-t' + (k + 1) : '')));
        });
      } else if (!nodes.length) {
        warnings.push({ code: 'empty-text', el: added || el.tagName });
      }
      return nodes;
    } else if (added || el.getAttribute('data-wd-svg-tag')) {
      var sOut = [];
      emitBoxShape(el, box, sOut, ctx);
      return sOut.map(function (s) { return withId(s, 'el-' + idx); });
    }

    /* 未知结构：栅格化成 <image>，宁可不可编辑也不丢画面 */
    var png = await rasterize(el, box, ctx);
    if (png) nodes.push(imageNode(box, png, 'el-' + idx));
    else warnings.push({ code: 'unsupported-node', el: el.tagName });
    return nodes;
  }

  /* ── 单页导出 ─────────────────────────────────────────────────────── */
  async function slideToSvg(docHtml, opts) {
    opts = opts || {};
    var stage = await openStage(docHtml);
    var warnings = [];
    try {
      var ctx = {
        stage: stage,
        canvasW: num(opts.width, CANVAS_W),
        canvasH: num(opts.height, CANVAS_H),
        defs: [],
        gradId: 0
      };
      var rootRect = stage.rootRect;
      var bg = stage.win.getComputedStyle(stage.root);
      var body = [];
      var els = Array.prototype.slice.call(stage.root.children);
      var idx = 0;

      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        if (el.hasAttribute('data-wd-hidden')) continue;
        if (el.getAttribute('aria-hidden') === 'true') continue;
        var r = el.getBoundingClientRect();
        var box = {
          x: r2(r.left - rootRect.left), y: r2(r.top - rootRect.top),
          w: r2(r.width), h: r2(r.height)
        };
        if (box.w < 0.5 || box.h < 0.5) continue;
        idx += 1;
        var nodes = await elementNodes(el, box, ctx, warnings, idx);
        for (var k = 0; k < nodes.length; k++) body.push(nodes[k]);
      }

      /* 背景：纯色或线性渐变都落到最底层一整块 rect（裸根节点，不占模块边界） */
      var bgFill = solidFill(bg);
      var bgGrad = bgFill ? null : parseLinearGradient(bg);
      var bgXml = '';
      if (bgFill) {
        bgXml = '<rect width="' + ctx.canvasW + '" height="' + ctx.canvasH + '" fill="' + esc(bgFill.color) + '"' +
          (bgFill.opacity != null ? ' fill-opacity="' + bgFill.opacity + '"' : '') + '/>';
      } else if (bgGrad) {
        var gid2 = 'grad-' + (ctx.gradId++);
        var ga2 = gradientAttrs(bgGrad.angle);
        ctx.defs.push('<linearGradient id="' + gid2 + '"' + attrStr(ga2) + '>' +
          bgGrad.stops.map(function (c, i) {
            return '<stop offset="' + r2(i / Math.max(1, bgGrad.stops.length - 1)) + '" stop-color="' + esc(c) + '"/>';
          }).join('') + '</linearGradient>');
        bgXml = '<rect width="' + ctx.canvasW + '" height="' + ctx.canvasH + '" fill="url(#' + gid2 + ')"/>';
      }

      var svg = '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<svg xmlns="' + NS + '" xmlns:xlink="http://www.w3.org/1999/xlink" width="' + ctx.canvasW +
        '" height="' + ctx.canvasH + '" viewBox="0 0 ' + ctx.canvasW + ' ' + ctx.canvasH + '">\n' +
        (ctx.defs.length ? '<defs>' + ctx.defs.join('') + '</defs>\n' : '') +
        (bgXml ? bgXml + '\n' : '') +
        body.join('\n') + '\n</svg>\n';

      return { svg: svg, warnings: warnings, elements: idx };
    } finally {
      stage.destroy();
    }
  }

  /* 语义对象的视觉近似：表格画网格 + 文本；图表画柱/折线；公式画原文。
     它们只是给「不替换」的查看器兜底，真正转 PPTX 时会被 metadata 顶掉。 */
  function drawTableApprox(meta) {
    var cols = meta.columns || [];
    var rows = meta.rows || [];
    var all = [cols].concat(rows);
    var cw = meta.width / Math.max(1, cols.length);
    var rh = meta.height / Math.max(1, all.length);
    var out = [];
    all.forEach(function (row, ri) {
      for (var ci = 0; ci < cols.length; ci++) {
        var cell = row[ci] || {};
        var x = meta.x + ci * cw, y = meta.y + ri * rh;
        out.push('<rect x="' + r2(x) + '" y="' + r2(y) + '" width="' + r2(cw) + '" height="' + r2(rh) +
          '" fill="' + esc(cell.fill || (ri === 0 ? '#F1F5F9' : '#FFFFFF')) + '" stroke="#D7DEE8" stroke-width="1"/>');
        if (cell.text) {
          var anchor = cell.align === 'ctr' ? 'middle' : (cell.align === 'r' ? 'end' : 'start');
          var tx = cell.align === 'ctr' ? x + cw / 2 : (cell.align === 'r' ? x + cw - 8 : x + 8);
          out.push('<text x="' + r2(tx) + '" y="' + r2(y + rh / 2 + num(cell.font_size, 16) * 0.35) + '"' +
            attrStr({ 'font-size': num(cell.font_size, 16), fill: cell.color || '#1F2937', 'text-anchor': anchor }) +
            (cell.bold ? ' font-weight="700"' : '') + '>' + esc(cell.text) + '</text>');
        }
      }
    });
    return out.join('');
  }

  function drawChartApprox(meta, box) {
    var pad = 34;
    var w = box.w - pad * 2, h = box.h - pad * 2;
    var vals = [];
    (meta.series || []).forEach(function (s) { vals = vals.concat(s.values || []); });
    var max = Math.max.apply(null, vals.concat([1]));
    var n = (meta.categories || []).length || 1;
    var out = [
      '<rect x="' + box.x + '" y="' + box.y + '" width="' + box.w + '" height="' + box.h + '" fill="#FFFFFF"/>'];
    if (meta.type === 'pie') {
      out.push('<ellipse cx="' + (box.x + box.w / 2) + '" cy="' + (box.y + box.h / 2) + '" rx="' + (h / 2) +
        '" ry="' + (h / 2) + '" fill="#DBE4F3"/>');
    } else if (meta.type === 'line') {
      (meta.series || []).forEach(function (s, si) {
        var d = (s.values || []).map(function (v, i) {
          var x = box.x + pad + (w / Math.max(1, n - 1)) * i;
          var y = box.y + pad + h - (v / max) * h;
          return (i ? 'L' : 'M') + r2(x) + ',' + r2(y);
        }).join(' ');
        out.push('<path d="' + d + '" fill="none" stroke="' + ['#3B6FD4', '#F7A600', '#10B981'][si % 3] + '" stroke-width="4"/>');
      });
    } else {
      var bw = w / n / Math.max(1, (meta.series || []).length) * 0.7;
      (meta.series || []).forEach(function (s, si) {
        (s.values || []).forEach(function (v, i) {
          var x = box.x + pad + (w / n) * i + (w / n) * (si + 0.15) / Math.max(1, meta.series.length);
          var bh = (v / max) * h;
          out.push('<rect x="' + r2(x) + '" y="' + r2(box.y + pad + h - bh) + '" width="' + r2(bw) +
            '" height="' + r2(bh) + '" fill="' + ['#3B6FD4', '#F7A600', '#10B981'][si % 3] + '"/>');
        });
      });
    }
    return out.join('');
  }

  /* 公式的可见近似**不能是原始 LaTeX**（合同明令禁止）：
     优先用编辑器里渲染出来的 MathML 纯文本，没有就留一个中性占位。 */
  function drawFormulaApprox(meta, box, el) {
    var preview = (el && el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!preview) preview = '公式';
    return '<text x="' + r2(box.x + 4) + '" y="' + r2(box.y + box.h / 2 + num(meta.font_size, 28) * 0.35) +
      '" font-size="' + num(meta.font_size, 28) + '" fill="' + esc(meta.color || '#111C2B') +
      '">' + esc(preview) + '</text>';
  }

  /* ── 整份 deck ────────────────────────────────────────────────────── */
  async function deckToSvgs(deck, opts) {
    opts = opts || {};
    var slides = (deck && deck.slides) || [];
    var out = [], warnings = [];
    for (var i = 0; i < slides.length; i++) {
      var s = slides[i];
      try {
        var r = await slideToSvg(s.doc, opts);
        out.push({
          index: i + 1,
          name: String(i + 1).padStart(2, '0') + '_' + safeName(s.title || s.name || ('slide-' + (i + 1))),
          svg: r.svg
        });
        if (r.warnings && r.warnings.length) {
          r.warnings.forEach(function (w) { warnings.push('第 ' + (i + 1) + ' 页：' + w.code + (w.el ? '（' + w.el + '）' : '')); });
        }
      } catch (e) {
        warnings.push('第 ' + (i + 1) + ' 页导出失败：' + (e && e.message ? e.message : e));
      }
      if (typeof opts.onProgress === 'function') opts.onProgress(i + 1, slides.length);
    }
    return { slides: out, warnings: warnings };
  }

  function safeName(s) {
    return String(s || '').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'slide';
  }

  X.slideToSvg = slideToSvg;
  X.deckToSvgs = deckToSvgs;
  X.safeName = safeName;

  /* 供宿主桥 / 自动化调用：把当前 deck 导成 SVG 文本数组 */
  X.exportDeck = function (deck) {
    return deckToSvgs(deck || (global.WD.app && WD.app.store && WD.app.store.model), {});
  };
})(typeof window !== 'undefined' ? window : this);
