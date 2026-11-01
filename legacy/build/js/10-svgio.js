/* ============================================================================
   智演引擎 / WizDeck-PPT — SVG 互通层（导入）
   ──────────────────────────────────────────────────────────────────────────
   ppt-master 的产物是「一页一张 SVG」，标注约定见其 scripts/docs/svg-contract.md：
     · 根节点 viewBox 描述画布；
     · 每个可见的顶层 <g id data-pptx-bounds="x y w h"> 是一个语义组；
     · 表格 / 图表 / 公式用 data-pptx-replace-with + <metadata type="application/json">；
     · 其余是普通 SVG 图元（rect / path / text / image …）。
   本模块把它翻译成 WizDeck 的可编辑元素（data-wd-* 盒子），落地为幻灯片文档。

   设计取舍（与 docs/互操作.md 对应）：
     1. **几何靠浏览器量，不自己算矩阵**。把源 SVG 以最终尺寸挂进一个离屏舞台，
        逐节点 getBoundingClientRect —— 文本度量、<use> 展开、嵌套 transform 全由
        浏览器给出，避免自研 CTM 在高 DPI / 字体差异下漂移。
     2. **路径采样成顶点**（drawn / poly）。WizDeck 的顶点模型本来就可拖，曲线被
        采样成密折线后视觉无损，且天然可编辑；不引入新的元素类型。
     3. **解析不了就快照**：无法映射的节点（复杂滤镜、外部图标）序列化成内联
        SVG 图片，保证「看起来一样」优先于「结构完美」。
     4. 所有产物只写内联样式与 data-*，不依赖父页样式表 —— 幻灯片活在 iframe 里。
   ========================================================================== */
(function (global) {
  'use strict';

  var WD = global.WD = global.WD || {};
  var U = WD.util;
  var NS = 'http://www.w3.org/2000/svg';
  var XLINK = 'http://www.w3.org/1999/xlink';

  var TARGET_W = 1920;
  var TARGET_H = 1080;

  /* 不产生可见内容的容器标签 */
  var SKIP = {
    defs: 1, metadata: 1, title: 1, desc: 1, style: 1, clipPath: 1, mask: 1,
    pattern: 1, symbol: 1, marker: 1, filter: 1, linearGradient: 1, radialGradient: 1,
    stop: 1, script: 1, namedview: 1,
  };

  /* ── 取值小工具 ─────────────────────────────────────────────────────── */

  function name(node) {
    return (node.localName || node.nodeName || '').replace(/^.*:/, '');
  }

  function attr(node, key, dflt) {
    if (!node || !node.getAttribute) return dflt;
    var v = node.getAttribute(key);
    if (v == null && key === 'href') v = node.getAttributeNS(XLINK, 'href');
    return v == null ? dflt : v;
  }

  function num(v, dflt) {
    var n = parseFloat(v);
    return isFinite(n) ? n : (dflt == null ? 0 : dflt);
  }

  function esc(s) {
    return U.escapeHtml(String(s == null ? '' : s));
  }

  function r2(v) { return Math.round(v * 100) / 100; }

  /* CSS 颜色 + 透明度 → 统一输出。rgba() 直接保留，十六进制补 #。 */
  function paintCss(color, alpha) {
    if (!color) return '';
    var c = String(color).trim();
    if (!c || c === 'none' || c === 'transparent') return '';
    if (/^url\(/.test(c)) return '';
    var a = alpha == null ? 1 : Math.max(0, Math.min(1, alpha));
    if (a >= 0.999) return c;
    var rgba = U.parseColor(c);
    if (!rgba) return c;
    return 'rgba(' + rgba.r + ',' + rgba.g + ',' + rgba.b + ',' + r2(a * (rgba.a == null ? 1 : rgba.a)) + ')';
  }

  function scaleColorAlpha(css, k) {
    if (!css || k >= 0.999) return css;
    var c = U.parseColor(css);
    if (!c) return css;
    return 'rgba(' + c.r + ',' + c.g + ',' + c.b + ',' + r2((c.a == null ? 1 : c.a) * k) + ')';
  }

  /* ── 画布与舞台 ─────────────────────────────────────────────────────── */

  function readCanvas(svg) {
    var vb = (attr(svg, 'viewBox', '') || '').trim().split(/[\s,]+/).map(parseFloat);
    var w = num(attr(svg, 'width'), 0);
    var h = num(attr(svg, 'height'), 0);
    if (vb.length === 4 && vb.every(isFinite) && vb[2] > 0 && vb[3] > 0) {
      return { x: vb[0], y: vb[1], w: vb[2], h: vb[3] };
    }
    if (w > 0 && h > 0) return { x: 0, y: 0, w: w, h: h };
    return { x: 0, y: 0, w: TARGET_W, h: TARGET_H };
  }

  /* 把源 SVG 克隆到一个 1920×1080 的离屏舞台里量几何。
     stretch：铺满（与原引擎「一律 1920×1080」的约定一致）；
     contain：等比缩放居中（非 16:9 的稿子不被拉变形）。 */
  function buildStage(src, canvas, mode) {
    var host = document.createElement('div');
    host.setAttribute('data-wd-skip', '1');
    host.style.cssText = 'position:fixed;left:-30000px;top:0;width:' + TARGET_W + 'px;height:' + TARGET_H +
      'px;overflow:visible;visibility:hidden;pointer-events:none;z-index:-1;';
    var clone = document.importNode(src, true);
    clone.setAttribute('width', String(TARGET_W));
    clone.setAttribute('height', String(TARGET_H));
    clone.style.position = 'absolute';
    clone.style.left = '0';
    clone.style.top = '0';
    if (mode === 'contain') {
      clone.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    } else {
      clone.setAttribute('preserveAspectRatio', 'none');
    }
    host.appendChild(clone);
    (document.body || document.documentElement).appendChild(host);

    var hostRect = host.getBoundingClientRect();
    var ctm = clone.getScreenCTM ? clone.getScreenCTM() : null;
    var scale = ctm && ctm.a ? ctm.a : TARGET_W / canvas.w;

    return {
      host: host, svg: clone, canvas: canvas, scale: scale,
      hostRect: hostRect,
      /* 节点 → 舞台坐标（= 幻灯片 px） */
      box: function (node) {
        var r = node.getBoundingClientRect();
        return {
          x: r.left - hostRect.left, y: r.top - hostRect.top,
          w: r.width, h: r.height,
        };
      },
      /* 用户单位长度（字号、线宽）→ 舞台 px */
      len: function (v) { return v * scale; },
      destroy: function () { try { host.parentNode.removeChild(host); } catch (e) { /* ignore */ } },
    };
  }

  /* ── defs：渐变 / 阴影 ─────────────────────────────────────────────── */

  function collectDefs(svgDoc) {
    var out = { gradients: {}, filters: {} };
    function scan(root) {
      Array.prototype.forEach.call(root.querySelectorAll('linearGradient,radialGradient,filter'), function (n) {
        var id = attr(n, 'id', '');
        if (!id) return;
        var tag = name(n);
        if (tag === 'filter') out.filters[id] = n;
        else out.gradients[id] = n;
      });
    }
    scan(svgDoc);
    return out;
  }

  function gradientStops(node) {
    var stops = [];
    Array.prototype.forEach.call(node.querySelectorAll('stop'), function (s) {
      var color = s.getAttribute('stop-color') || (s.style && s.style.stopColor) || '#000';
      var op = s.getAttribute('stop-opacity');
      if (op == null && s.style && s.style.stopOpacity) op = s.style.stopOpacity;
      stops.push({ color: color, opacity: op == null ? 1 : num(op, 1), offset: attr(s, 'offset', '0') });
    });
    return stops;
  }

  /* linearGradient → CSS linear-gradient；角度由 x1,y1→x2,y2 推出 */
  function gradientCss(defs, id, alpha) {
    var g = defs.gradients[id];
    if (!g) return '';
    var stops = gradientStops(g);
    if (!stops.length) return '';
    var parts = stops.map(function (s) {
      var off = /%$/.test(s.offset) ? s.offset : (num(s.offset, 0) * 100) + '%';
      return paintCss(s.color, s.opacity * (alpha == null ? 1 : alpha)) + ' ' + off;
    });
    if (name(g) === 'radialGradient') {
      return 'radial-gradient(circle at 50% 50%, ' + parts.join(', ') + ')';
    }
    var x1 = num(attr(g, 'x1', '0').replace('%', ''), 0);
    var y1 = num(attr(g, 'y1', '0').replace('%', ''), 0);
    var x2 = num(attr(g, 'x2', '100').replace('%', ''), 100);
    var y2 = num(attr(g, 'y2', '0').replace('%', ''), 0);
    var deg = Math.round(Math.atan2(y2 - y1, x2 - x1) * 180 / Math.PI + 90);
    return 'linear-gradient(' + deg + 'deg, ' + parts.join(', ') + ')';
  }

  function urlId(value) {
    var m = /^url\(["']?#([^"')]+)["']?\)$/.exec(String(value || '').trim());
    return m ? m[1] : null;
  }

  /* 常见投影滤镜（feGaussianBlur + feOffset + feFlood）→ box-shadow。
     只认这一种「课件常用」配方，其余滤镜一律忽略并记警告。 */
  function shadowCss(defs, id, scale) {
    var f = defs.filters[id];
    if (!f) return '';
    var blur = f.querySelector('feGaussianBlur');
    var off = f.querySelector('feOffset');
    var flood = f.querySelector('feFlood');
    if (!blur || !off) return '';
    var dx = num(attr(off, 'dx', '0')) * scale;
    var dy = num(attr(off, 'dy', '0')) * scale;
    var dev = num(attr(blur, 'stdDeviation', '0')) * scale;
    var color = flood ? (attr(flood, 'flood-color', '#000')) : '#000';
    var alpha = flood ? num(attr(flood, 'flood-opacity', '0.25'), 0.25) : 0.25;
    return dx + 'px ' + dy + 'px ' + (dev * 1.6) + 'px ' + paintCss(color, alpha);
  }

  /* ── 元素构造 ───────────────────────────────────────────────────────── */

  function scratch() {
    return document;
  }

  function el(tag, style, attrs) {
    var d = scratch();
    var node = d.createElement(tag);
    if (style) node.style.cssText = style;
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (attrs[k] != null && attrs[k] !== '') node.setAttribute(k, attrs[k]);
    });
    return node;
  }

  function posStyle(box, extra) {
    return 'position:absolute;left:' + r2(box.x) + 'px;top:' + r2(box.y) + 'px;width:' +
      Math.max(1, r2(box.w)) + 'px;height:' + Math.max(1, r2(box.h)) + 'px;' + (extra || '');
  }

  function pushBox(out, node, box, z, inherit) {
    if (inherit && inherit.shadow) {
      var s = node.style.boxShadow;
      node.style.boxShadow = s ? (s + ', ' + inherit.shadow) : inherit.shadow;
    }
    if (inherit && inherit.opacity < 0.999) {
      var prev = parseFloat(node.style.opacity);
      node.style.opacity = String((isFinite(prev) ? prev : 1) * inherit.opacity);
    }
    var html = node.outerHTML;
    if (!html) return;
    out.push({ z: z, html: html });
  }

  /* 取节点的「填充 / 描边 / 透明度」，优先用计算样式（能解析 CSS 与继承） */
  function paintOf(node, ctx, inherit) {
    var cs = null;
    try { cs = node.ownerDocument.defaultView.getComputedStyle(node); } catch (e) { cs = null; }
    var fillRaw = attr(node, 'fill', null);
    var strokeRaw = attr(node, 'stroke', null);
    if (fillRaw == null) fillRaw = cs ? cs.fill : 'none';
    if (strokeRaw == null) strokeRaw = cs ? cs.stroke : 'none';

    var op = inherit && inherit.opacity < 1 ? inherit.opacity : 1;
    var fillOp = num(attr(node, 'fill-opacity', cs ? cs.fillOpacity : 1), 1) * op;
    var strokeOp = num(attr(node, 'stroke-opacity', cs ? cs.strokeOpacity : 1), 1) * op;

    var fill = '';
    var gid = urlId(fillRaw);
    if (gid) fill = gradientCss(ctx.defs, gid, fillOp);
    if (!fill) fill = paintCss(fillRaw, fillOp);

    var strokeId = urlId(strokeRaw);
    var stroke = strokeId ? '' : paintCss(strokeRaw, strokeOp);
    var sw = num(attr(node, 'stroke-width', cs ? cs.strokeWidth : 0), 0) * ctx.stage.scale;
    if (!(sw > 0)) sw = 0;

    return { fill: fill, stroke: stroke, strokeW: sw, opacity: op, fillRaw: fillRaw, strokeRaw: strokeRaw };
  }

  /* 矩形 / 圆 / 椭圆 → WizDeck 盒子 */
  function emitRectLike(node, ctx, out, inherit) {
    var tag = name(node);
    var box = ctx.stage.box(node);
    if (box.w < 0.5 || box.h < 0.5) return;
    var p = paintOf(node, ctx, inherit);
    var st = posStyle(box);
    if (p.fill) {
      st += /gradient\(/.test(p.fill) ? 'background:' + p.fill + ';' : 'background:' + p.fill + ';';
    }
    if (p.stroke && p.strokeW > 0) st += 'border:' + r2(p.strokeW) + 'px solid ' + p.stroke + ';box-sizing:border-box;';
    if (tag === 'circle' || tag === 'ellipse') st += 'border-radius:50%;';
    else {
      var rx = num(attr(node, 'rx', '0'));
      var ry = num(attr(node, 'ry', rx));
      var rad = Math.max(rx, ry) * ctx.stage.scale;
      if (rad > 0) st += 'border-radius:' + r2(Math.min(rad, Math.min(box.w, box.h) / 2)) + 'px;';
    }
    if (p.opacity < 0.999) st += 'opacity:' + r2(p.opacity) + ';';
    var box_ = el('div', st, { 'data-wd-added': 'svg-shape', 'data-wd-svg-tag': tag });
    pushBox(out, box_, box, ctx.z++, inherit);
  }

  /* 路径 → 顶点。返回舞台坐标下的点列。 */
  function samplePoints(node, ctx, maxPts) {
    var pts = [];
    var tag = name(node);
    try {
      if (tag === 'line') {
        var x1 = num(attr(node, 'x1')), y1 = num(attr(node, 'y1'));
        var x2 = num(attr(node, 'x2')), y2 = num(attr(node, 'y2'));
        var m = node.getScreenCTM();
        pts = [[x1, y1], [x2, y2]].map(function (p) {
          var q = m ? point(m, p[0], p[1]) : { x: p[0] + ctx.stage.canvas.x, y: p[1] };
          return [q.x, q.y];
        });
      } else if (tag === 'polygon' || tag === 'polyline') {
        var raw = (attr(node, 'points', '') || '').trim().split(/[\s,]+/).map(parseFloat);
        var mt = node.getScreenCTM();
        for (var i = 0; i + 1 < raw.length; i += 2) {
          var q2 = mt ? point(mt, raw[i], raw[i + 1]) : { x: raw[i], y: raw[i + 1] };
          pts.push([q2.x, q2.y]);
        }
      } else if (node.getTotalLength) {
        var len = node.getTotalLength();
        if (!(len > 0)) return pts;
        var n = Math.max(8, Math.min(maxPts || 180, Math.ceil(len * ctx.stage.scale / 7)));
        var mm = node.getScreenCTM();
        for (var k = 0; k <= n; k++) {
          var pt = node.getPointAtLength(len * k / n);
          var q3 = mm ? point(mm, pt.x, pt.y) : { x: pt.x, y: pt.y };
          pts.push([q3.x, q3.y]);
        }
      }
    } catch (e) { return []; }
    /* getScreenCTM / getPointAtLength 给的是**视口坐标**，
       必须减掉离屏舞台自身的偏移，否则整条路径会平移 -30000px。 */
    return pts.map(function (q) {
      return [q[0] - ctx.stage.hostRect.left, q[1] - ctx.stage.hostRect.top];
    });
  }

  function point(m, x, y) {
    return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f };
  }

  function isClosed(node, pts) {
    var tag = name(node);
    if (tag === 'polygon') return true;
    if (tag === 'line' || tag === 'polyline') return false;
    var d = attr(node, 'd', '');
    if (/[zZ]/.test(d)) return true;
    if (pts.length > 2) {
      var a = pts[0], b = pts[pts.length - 1];
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 1.5) return true;
    }
    return false;
  }

  function emitPath(node, ctx, out, inherit) {
    var p = paintOf(node, ctx, inherit);
    if (!p.fill && !(p.stroke && p.strokeW > 0)) return;
    var pts = samplePoints(node, ctx);
    if (pts.length < 2) return;

    /* 轴对齐的整块矩形没必要做成多边形（编辑体验差） */
    var closed = isClosed(node, pts);
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    pts.forEach(function (q) {
      if (q[0] < x0) x0 = q[0]; if (q[0] > x1) x1 = q[0];
      if (q[1] < y0) y0 = q[1]; if (q[1] > y1) y1 = q[1];
    });
    var bw = Math.max(1, x1 - x0), bh = Math.max(1, y1 - y0);

    var norm = pts.map(function (q) { return [r2((q[0] - x0) / bw * 100), r2((q[1] - y0) / bh * 100)]; });
    var kind = closed && p.fill ? 'poly' : 'drawn';
    var st = posStyle({ x: x0, y: y0, w: bw, h: bh }, 'background:transparent;');
    var attrs = {
      'data-wd-added': kind,
      'data-wd-points': JSON.stringify(norm),
      'data-wd-stroke': p.stroke || p.fill || '#3b6fd4',
      'data-wd-w': String(Math.max(0.5, r2(p.strokeW || 1))),
    };
    if (kind === 'poly' && p.fill) attrs['data-wd-fill'] = p.fill;
    var node2 = el('div', st, attrs);
    if (kind === 'drawn' && !p.stroke) node2.setAttribute('data-wd-stroke', p.fill);
    try { WD.elements.syncLine(node2); } catch (e) { /* 交给舞台重建 */ }
    pushBox(out, node2, { x: x0, y: y0, w: bw, h: bh }, ctx.z++, inherit);
  }

  /* 文本：一个 <text> → 一个可编辑文本框；多行 <tspan> 用 <br> 连接。 */
  function textLines(node, ctx) {
    var lines = [];
    var direct = Array.prototype.filter.call(node.childNodes, function (n) {
      return n.nodeType === 3 && String(n.nodeValue || '').trim() !== '';
    });
    var tspans = Array.prototype.filter.call(node.children || [], function (n) { return name(n) === 'tspan'; });

    if (tspans.length) {
      tspans.forEach(function (t) {
        var txt = String(t.textContent || '');
        if (!txt.trim()) return;
        lines.push({ node: t, text: txt });
      });
      if (!lines.length && String(node.textContent || '').trim()) {
        lines.push({ node: node, text: String(node.textContent || '') });
      }
    } else if (String(node.textContent || '').trim()) {
      lines.push({ node: node, text: String(node.textContent || '') });
    }
    return lines;
  }

  function fontMetricsOf(cs, scale) {
    return {
      size: num(cs.fontSize, 16) * scale,
      family: cs.fontFamily || '"Microsoft YaHei", sans-serif',
      weight: cs.fontWeight || '400',
      style: cs.fontStyle || 'normal',
      spacing: num(cs.letterSpacing, 0) * scale,
    };
  }

  function emitText(node, ctx, out, inherit) {
    var lines = textLines(node, ctx);
    if (!lines.length) return;
    var cs = null;
    try { cs = node.ownerDocument.defaultView.getComputedStyle(node); } catch (e) { return; }
    var fm = fontMetricsOf(cs, ctx.stage.scale);
    var p = paintOf(node, ctx, inherit);
    if (!p.fill || p.fill === 'none') p.fill = paintCss(cs.fill, 1) || '#111c2b';

    var rows = lines.map(function (ln) {
      var box = ctx.stage.box(ln.node);
      return { text: ln.text, box: box };
    }).filter(function (r) { return r.box.w > 0 || r.box.h > 0; });
    if (!rows.length) return;

    var left = Math.min.apply(null, rows.map(function (r) { return r.box.x; }));
    var top = Math.min.apply(null, rows.map(function (r) { return r.box.y; }));
    var right = Math.max.apply(null, rows.map(function (r) { return r.box.x + r.box.w; }));
    var bottom = Math.max.apply(null, rows.map(function (r) { return r.box.y + r.box.h; }));
    var lineH = rows.length > 1 ? (bottom - top) / rows.length : (bottom - top);

    var st = posStyle({ x: left, y: top, w: Math.max(4, right - left), h: Math.max(4, bottom - top) },
      'margin:0;padding:0;border:none;background:transparent;white-space:pre;overflow:visible;' +
      /* 行高必须带单位：font 简写里 `/60` 是「60 倍字号」，一行 45px 文字会变成 2700px 行高，
         字形被推到盒子外面，看上去就是「文字丢了」。 */
      'font:' + fm.style + ' ' + fm.weight + ' ' + r2(fm.size) + 'px/' + r2(Math.max(fm.size * 1.15, lineH)) + 'px ' + fm.family + ';' +
      'color:' + p.fill + ';' +
      (fm.spacing ? 'letter-spacing:' + r2(fm.spacing) + 'px;' : '') +
      (/underline/.test(cs.textDecoration || cs.textDecorationLine || '') ? 'text-decoration:underline;' : ''));
    if (p.opacity < 0.999) st += 'opacity:' + r2(p.opacity) + ';';

    var div = el('div', st, { 'data-wd-added': 'svg-text', 'data-wd-svg-tag': 'text' });
    div.innerHTML = rows.map(function (r) { return esc(r.text); }).join('<br>');
    pushBox(out, div, { x: left, y: top, w: right - left, h: bottom - top }, ctx.z++, inherit);
  }

  function emitImage(node, ctx, out, inherit) {
    var href = attr(node, 'href', '');
    if (!href) return;
    if (/^(\.|\/)/.test(href) && ctx.baseUrl) href = new URL(href, ctx.baseUrl).href;
    var box = ctx.stage.box(node);
    if (box.w < 0.5 || box.h < 0.5) return;
    var st = posStyle(box, 'object-fit:fill;display:block;');
    var img = el('img', st, { 'data-wd-added': 'image', src: href, alt: '' });
    pushBox(out, img, box, ctx.z++, inherit);
  }

  /* 兜底：节点整块序列化成内联 SVG 图片，保证视觉不丢 */
  function emitSnapshot(node, ctx, out, inherit) {
    var box = ctx.stage.box(node);
    if (box.w < 0.5 || box.h < 0.5) return;
    var cx = num(attr(node, 'x', '0'));
    var cy = num(attr(node, 'y', '0'));
    var vb = [cx, cy, Math.max(1, num(attr(node, 'width', '0')) || box.w / ctx.stage.scale),
      Math.max(1, num(attr(node, 'height', '0')) || box.h / ctx.stage.scale)];
    var clone = node.cloneNode(true);
    var defs = ctx.svgDoc.querySelector('defs');
    var svg = '<svg xmlns="' + NS + '" xmlns:xlink="' + XLINK + '" viewBox="' + vb.join(' ') +
      '" width="' + Math.round(box.w) + '" height="' + Math.round(box.h) + '">' +
      (defs ? defs.outerHTML : '') + clone.outerHTML + '</svg>';
    var src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    var st = posStyle(box, 'object-fit:fill;display:block;');
    var img = el('img', st, { 'data-wd-added': 'svg-snapshot', src: src, alt: '' });
    pushBox(out, img, box, ctx.z++, inherit);
  }

  /* ── 原生表格 / 图表 / 公式（data-pptx-replace-with） ──────────────── */

  function metaJson(node) {
    var meta = node.querySelector('metadata[type="application/json"]');
    if (!meta) return null;
    try { return JSON.parse(meta.textContent || 'null'); } catch (e) { return null; }
  }

  function markerFrame(node, meta, ctx) {
    var b = {
      x: num(attr(node, 'data-pptx-x', meta && meta.x)),
      y: num(attr(node, 'data-pptx-y', meta && meta.y)),
      w: num(attr(node, 'data-pptx-width', meta && meta.width)),
      h: num(attr(node, 'data-pptx-height', meta && meta.height)),
    };
    if (!(b.w > 0 && b.h > 0)) {
      var m = /^([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)$/.exec(attr(node, 'data-pptx-bounds', '') || '');
      if (m) { b = { x: +m[1], y: +m[2], w: +m[3], h: +m[4] }; }
    }
    if (!(b.w > 0 && b.h > 0)) {
      var mb = ctx.stage.box(node);
      b = { x: (mb.x - ctx.origin.x) / ctx.stage.scale, y: (mb.y - ctx.origin.y) / ctx.stage.scale,
        w: mb.w / ctx.stage.scale, h: mb.h / ctx.stage.scale };
    }
    return {
      x: ctx.origin.x + b.x * ctx.stage.scale,
      y: ctx.origin.y + b.y * ctx.stage.scale,
      w: b.w * ctx.stage.scale,
      h: b.h * ctx.stage.scale,
    };
  }

  function cellText(c) {
    if (c == null) return '';
    if (typeof c === 'string' || typeof c === 'number') return String(c);
    if (Array.isArray(c.paragraphs)) {
      return c.paragraphs.map(function (p) {
        if (p == null) return '';
        if (typeof p === 'string') return p;
        if (Array.isArray(p.runs)) return p.runs.map(function (r) { return r && r.text != null ? r.text : ''; }).join('');
        return p.text != null ? p.text : '';
      }).join('\n');
    }
    return c.text != null ? String(c.text) : '';
  }

  function emitTable(node, meta, ctx, out, inherit) {
    var f = markerFrame(node, meta, ctx);
    var columns = Array.isArray(meta.columns) ? meta.columns : [];
    var rows = Array.isArray(meta.rows) ? meta.rows : [];
    var bodyCols = rows.reduce(function (m, r) { return Math.max(m, Array.isArray(r) ? r.length : 0); }, 0);
    var cols = Math.max(1, columns.length, bodyCols);
    var total = (columns.length ? 1 : 0) + rows.length;
    if (!total) { emitSnapshot(node, ctx, out, inherit); return; }

    var t = WD.elements.buildTable(scratch(), total, cols, { w: f.w, rowH: f.h / total });
    t.style.left = r2(f.x) + 'px';
    t.style.top = r2(f.y) + 'px';
    t.style.width = r2(f.w) + 'px';
    t.style.height = r2(f.h) + 'px';
    t.style.background = 'transparent';
    t.setAttribute('data-wd-added', 'table');

    function fillCell(td, cell) {
      var txt = cellText(cell);
      td.textContent = txt;
      if (!cell || typeof cell !== 'object') return;
      if (cell.fill) td.style.background = cell.fill;
      if (cell.color) td.style.color = cell.color;
      if (cell.bold != null) td.style.fontWeight = cell.bold ? '700' : '400';
      if (cell.font_size) td.style.fontSize = r2(num(cell.font_size) * ctx.stage.scale) + 'px';
      if (cell.align === 'ctr' || cell.align === 'center') td.style.textAlign = 'center';
      else if (cell.align === 'r' || cell.align === 'right') td.style.textAlign = 'right';
      if (cell.valign === 'top') td.style.verticalAlign = 'top';
      else if (cell.valign === 'bottom') td.style.verticalAlign = 'bottom';
    }
    if (columns.length) {
      for (var c = 0; c < cols; c++) fillCell(t.rows[0].cells[c], columns[c]);
      t.rows[0].style.background = '';
    }
    rows.forEach(function (row, ri) {
      for (var ci = 0; ci < cols; ci++) fillCell(t.rows[ri + (columns.length ? 1 : 0)].cells[ci], row && row[ci]);
    });
    pushBox(out, t, { x: f.x, y: f.y, w: f.w, h: f.h }, ctx.z++, inherit);
  }

  var CHART_MAP = {
    column: 'bar', bar: 'bar', histogram: 'bar', waterfall: 'bar', funnel: 'bar', pareto: 'bar',
    line: 'chartline', area: 'chartline', scatter: 'chartline', radar: 'chartline',
    pie: 'pie', doughnut: 'pie', sunburst: 'pie', treemap: 'pie',
  };

  function emitChart(node, meta, ctx, out, inherit) {
    var f = markerFrame(node, meta, ctx);
    var kind = CHART_MAP[meta.type] || 'bar';
    var labels = (meta.categories || []).map(String);
    var palette = (meta.style && meta.style.colors) || [];
    var series = (meta.series || []).map(function (s, i) {
      var vals = s.values || s.y || s.data || [];
      var col = s.color || palette[i] || null;
      return { name: s.name == null ? '系列 ' + (i + 1) : String(s.name), color: col, fillColor: col, data: vals };
    }).filter(function (s) { return s.data && s.data.length; });
    if (!labels.length || !series.length) { emitSnapshot(node, ctx, out, inherit); return; }
    series.forEach(function (s, i) { if (!s.color) s.color = WD.elements.chartPalette()[i % 6]; if (!s.fillColor) s.fillColor = s.color; });

    var data = WD.elements.normalizeChartData({
      kind: kind, title: meta.title || '', showLegend: meta.show_legend !== false,
      showValues: !!(meta.data_labels), bgColor: '', labels: labels, series: series,
    }, kind);

    var cv = document.createElement('canvas');
    cv.width = 960; cv.height = 560;
    WD.elements.drawChart(kind, cv, data);
    var st = posStyle({ x: f.x, y: f.y, w: f.w, h: f.h }, 'display:block;object-fit:fill;');
    var img = el('img', st, {
      'data-wd-added': 'chart-' + kind,
      'data-wd-chart-kind': kind,
      'data-wd-chart': JSON.stringify(data),
      src: cv.toDataURL('image/png'),
      alt: '',
    });
    pushBox(out, img, { x: f.x, y: f.y, w: f.w, h: f.h }, ctx.z++, inherit);
  }

  function emitFormula(node, meta, ctx, out, inherit) {
    var f = markerFrame(node, meta, ctx);
    var latex = meta.latex || meta.tex || meta.formula || '';
    if (!latex) { emitSnapshot(node, ctx, out, inherit); return; }
    var st = posStyle(f, 'display:grid;place-items:center;background:transparent;border:none;overflow:visible;' +
      'color:#111c2b;font:400 ' + r2(Math.max(18, f.h * 0.42)) + 'px/1.3 "Cambria Math", Georgia, serif;');
    var div = el('div', st, { 'data-wd-added': 'formula', 'data-wd-latex': latex });
    try { div.innerHTML = WD.elements.latexToMathML(latex); } catch (e) { div.textContent = latex; }
    pushBox(out, div, f, ctx.z++, inherit);
  }

  /* ── 背景 ───────────────────────────────────────────────────────────── */

  function detectBackground(root, ctx) {
    var target = { x: ctx.origin.x, y: ctx.origin.y, w: ctx.canvas.w * ctx.stage.scale, h: ctx.canvas.h * ctx.stage.scale };
    var found = null;
    var candidates = Array.prototype.slice.call(root.childNodes).filter(function (n) { return n.nodeType === 1; });
    for (var i = 0; i < candidates.length; i++) {
      var n = candidates[i];
      if (name(n) !== 'rect') continue;
      var b = ctx.stage.box(n);
      if (b.x <= target.x + 2 && b.y <= target.y + 2 && b.w >= target.w - 4 && b.h >= target.h - 4) {
        var p = paintOf(n, ctx, { opacity: 1 });
        if (p.fill) { found = { node: n, fill: p.fill }; break; }
      }
    }
    return found;
  }

  /* ── 遍历 ───────────────────────────────────────────────────────────── */

  function walk(node, ctx, out, inherit) {
    var tag = name(node);
    if (SKIP[tag]) return;

    var op = inherit.opacity;
    var o = attr(node, 'opacity', null);
    if (o != null) op = op * num(o, 1);

    var sh = inherit.shadow;
    var f = attr(node, 'filter', null);
    if (f) {
      var fid = urlId(f);
      var s = fid ? shadowCss(ctx.defs, fid, ctx.stage.scale) : '';
      if (s) sh = sh ? (s + ', ' + sh) : s;
      else ctx.warn('unsupported-filter', '滤镜 ' + f + ' 已忽略');
    }
    var inh = { opacity: op, shadow: sh };

    var marker = attr(node, 'data-pptx-replace-with', '');
    if (marker) {
      var meta = metaJson(node);
      if (meta) {
        if (marker === 'table') return emitTable(node, meta, ctx, out, inh);
        if (marker === 'chart') return emitChart(node, meta, ctx, out, inh);
        if (marker === 'formula') return emitFormula(node, meta, ctx, out, inh);
      }
      /* 标记但没有元数据：按普通图形走（fallback 子节点本来就是可见内容） */
    }

    switch (tag) {
      case 'g':
      case 'svg':
      case 'a':
        Array.prototype.forEach.call(node.children || [], function (c) { walk(c, ctx, out, inh); });
        return;
      case 'rect':
      case 'circle':
      case 'ellipse':
        return emitRectLike(node, ctx, out, inh);
      case 'text':
        return emitText(node, ctx, out, inh);
      case 'image':
        return emitImage(node, ctx, out, inh);
      case 'line':
      case 'polyline':
      case 'polygon':
      case 'path':
        return emitPath(node, ctx, out, inh);
      case 'use': {
        /* data-icon 形式要外部图标库才能解析；有 href="#id" 时按符号快照 */
        var href = attr(node, 'href', '');
        if (href && href.charAt(0) === '#') {
          var sym = ctx.svgDoc.querySelector('symbol[id="' + href.slice(1) + '"],g[id="' + href.slice(1) + '"]');
          if (sym) return emitSnapshot(node, ctx, out, inh);
        }
        ctx.warn('unresolved-icon', '图标 ' + (attr(node, 'data-icon', '') || href || '(空)') + ' 未能解析');
        return;
      }
      default:
        return emitSnapshot(node, ctx, out, inh);
    }
  }

  /* ── 单页导入 ───────────────────────────────────────────────────────── */

  function importSvgText(svgText, opts) {
    opts = opts || {};
    var parsed;
    try { parsed = new DOMParser().parseFromString(svgText, 'image/svg+xml'); } catch (e) { parsed = null; }
    if (!parsed || parsed.querySelector('parsererror')) {
      throw new Error('不是合法的 SVG 文件');
    }
    var src = parsed.documentElement;
    if (!src || name(src) !== 'svg') throw new Error('根节点不是 <svg>');

    var canvasInfo = readCanvas(src);
    var stage = buildStage(src, canvasInfo, opts.fit || 'stretch');
    var hostRect = stage.host.getBoundingClientRect();
    var svgRect = stage.svg.getBoundingClientRect();

    var ctx = {
      svgDoc: stage.svg,
      stage: stage,
      canvas: canvasInfo,
      origin: { x: svgRect.left - hostRect.left, y: svgRect.top - hostRect.top },
      defs: collectDefs(stage.svg),
      z: 1,
      baseUrl: opts.baseUrl || '',
      warningMap: {},
      warn: function (code, msg) { (this.warningMap[code] = this.warningMap[code] || []).push(msg); },
    };

    var out = [];
    var bg = detectBackground(stage.svg, ctx);
    var bgCss = '';
    if (bg) {
      bgCss = bg.fill;
      /* 背景节点已量过，从遍历里排除（不能直接删，同页其它节点的布局不受影响） */
      bg.node.setAttribute('data-wd-skip-bg', '1');
    }

    Array.prototype.forEach.call(stage.svg.children || [], function (c) {
      if (c.getAttribute && c.getAttribute('data-wd-skip-bg')) return;
      walk(c, ctx, out, { opacity: 1, shadow: '' });
    });

    var body = '<div data-wd-root style="position:relative;width:' + TARGET_W + 'px;height:' + TARGET_H +
      'px;overflow:hidden;margin:0;padding:0;background:' + (bgCss || '#ffffff') + ';">' +
      out.map(function (p) { return p.html; }).join('\n') + '</div>';

    var warnings = Object.keys(ctx.warningMap).map(function (k) {
      return { code: k, count: ctx.warningMap[k].length, sample: ctx.warningMap[k][0] };
    });

    stage.destroy();

    return {
      doc: WD.parse.buildSlideDoc({ title: opts.title || '导入页', bodyHtml: body }),
      elements: out.length,
      canvas: canvasInfo,
      background: bgCss || '#ffffff',
      warnings: warnings,
    };
  }

  /* ── 多页 → deck ────────────────────────────────────────────────────── */

  function importSvgs(items, opts) {
    opts = opts || {};
    var slides = [];
    var warnings = [];
    items.forEach(function (it, i) {
      var r = importSvgText(it.svg, {
        title: it.name || ('第 ' + (i + 1) + ' 页'),
        fit: opts.fit,
        baseUrl: opts.baseUrl,
      });
      slides.push({
        id: U.uid('slide'),
        name: it.name || ('第 ' + (i + 1) + ' 页'),
        title: it.name || ('第 ' + (i + 1) + ' 页'),
        layout: 'title',
        notes: it.notes || '',
        doc: r.doc,
      });
      r.warnings.forEach(function (w) {
        if (!warnings.some(function (x) { return x.code === w.code; })) warnings.push(w);
      });
    });
    return {
      deck: {
        title: opts.title || (items[0] && items[0].name) || '导入的演示',
        slides: slides,
      },
      warnings: warnings,
    };
  }

  /* 供 06-ui.js / 宿主桥调用：直接载入舞台 */
  function loadSvgs(items, opts) {
    var r = importSvgs(items, opts);
    WD.app.loadDeck(r.deck, opts && opts.fileName);
    return { slides: r.deck.slides.length, warnings: r.warnings };
  }

  WD.svgio = {
    importSvgText: importSvgText,
    importSvgs: importSvgs,
    loadSvgs: loadSvgs,
    /* 暴露给自动化 / 宿主：扫描 SVG 文本的页级提示（不落地） */
    probe: function (svgText) {
      var parsed = new DOMParser().parseFromString(svgText, 'image/svg+xml');
      var src = parsed.documentElement;
      return {
        ok: !!src && name(src) === 'svg',
        canvas: src ? readCanvas(src) : null,
        groups: src ? src.querySelectorAll('[data-pptx-bounds]').length : 0,
        markers: src ? src.querySelectorAll('[data-pptx-replace-with]').length : 0,
      };
    },
  };

})(typeof window !== 'undefined' ? window : globalThis);
