/* ============================================================================
   服务端 SVG 渲染器 · 零依赖
   ----------------------------------------------------------------------------
   输入一份 deck（engine/deck.mjs 归一化后的结构），输出每页一张符合
   ppt-master flat 合同的 SVG（1920×1080）：

     · 普通版式  → 根级 <rect> / <ellipse> / <text>，平铺，互相不绑定；
     · 表格/图表 → 有界 <g data-pptx-bounds data-pptx-replace-with>，
                   <metadata type="application/json"> 是权威数据，
                   组内画一份视觉近似供浏览器预览；
     · 不使用 <style>/class/mask/foreignObject/渐变，颜色一律大写 #RRGGBB。

   排版全部由这里的版式函数决定：AI 只给内容，版式不会随模型发挥而崩。
   ========================================================================== */

import { THEME_NAMES } from './deck.mjs';

export const THEMES = {
  ink: {
    label: '墨蓝',
    bg: '#0A111E',
    surface: '#131E31',
    surfaceSoft: '#1B2A45',
    line: '#26354F',
    ink: '#F3F7FD',
    muted: '#9CAAC2',
    accent: '#5B8CFF',
    accent2: '#6FE3C1',
    accent3: '#F2B35C',
    headFill: '#1E3052',
    headText: '#EDF3FF',
    band: '#172439',
    bodyText: '#D8E2F1',
    tableBorder: '#2E405D',
    series: ['#5B8CFF', '#6FE3C1', '#F2B35C'],
    /* 科技/HUD 风：顶部通栏线 + 方角强调条 + 细线页脚 */
    font: 'Microsoft YaHei',
    fontTitle: 'Microsoft YaHei',
    skin: { header: 'bar', footer: 'rule', titleWeight: 700, titleTracking: 0 },
  },
  dusk: {
    label: '暮紫',
    bg: '#150F24',
    surface: '#211936',
    surfaceSoft: '#2C2246',
    line: '#3C2E5C',
    ink: '#F8F3FF',
    muted: '#B2A6CB',
    accent: '#F0A35E',
    accent2: '#C0A8FF',
    accent3: '#7EE0C3',
    headFill: '#3B2652',
    headText: '#FFF4E8',
    band: '#251B3C',
    bodyText: '#E8DFF6',
    tableBorder: '#4A3869',
    series: ['#F0A35E', '#C0A8FF', '#7EE0C3'],
    /* 展览/杂志风：左侧竖向导轨 + 幽灵页码，标题走轻盈字距 */
    font: 'Microsoft YaHei',
    fontTitle: 'Microsoft YaHei',
    skin: { header: 'rail', footer: 'ghost', titleWeight: 600, titleTracking: 2 },
  },
  paper: {
    label: '纸墨',
    bg: '#F7F2E8',
    surface: '#FFFDF8',
    surfaceSoft: '#EDE4D3',
    line: '#DCD2C1',
    ink: '#1C2330',
    muted: '#697183',
    accent: '#C4472F',
    accent2: '#1F6F63',
    accent3: '#B07A1B',
    headFill: '#253041',
    headText: '#FFF9EF',
    band: '#F1EADC',
    bodyText: '#29303F',
    tableBorder: '#D6CBB9',
    series: ['#C4472F', '#1F6F63', '#B07A1B'],
    /* 典籍/国风：双线书口 + 朱印方块 + 宋体标题 */
    font: 'Microsoft YaHei',
    fontTitle: 'SimSun',
    skin: { header: 'double', footer: 'center', titleWeight: 700, titleTracking: 1 },
  },
};

const W = 1920;
const H = 1080;
const M = 132;
const CW = W - M * 2;
const FONT = 'Microsoft YaHei';

/* ── XML 小工具 ───────────────────────────────────────────────────────── */

const r1 = (n) => {
  const v = Math.round(Number(n) * 10) / 10;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
};

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function attrs(obj) {
  return Object.keys(obj)
    .filter((k) => obj[k] !== undefined && obj[k] !== null && obj[k] !== '')
    .map((k) => ` ${k}="${esc(obj[k])}"`)
    .join('');
}

function rect(x, y, w, h, rx, fill, extra) {
  const a = { x: r1(x), y: r1(y), width: r1(w), height: r1(h), fill };
  if (rx > 0) a.rx = r1(rx);
  return `<rect${attrs(Object.assign(a, extra || {}))}/>`;
}

function ellipse(cx, cy, rx, ry, fill, extra) {
  return `<ellipse${attrs(Object.assign({ cx: r1(cx), cy: r1(cy), rx: r1(rx), ry: r1(ry), fill }, extra || {}))}/>`;
}

function textNode({ x, y, text, size, color, weight = 400, anchor = 'start', letterSpacing, opacity, family = FONT }) {
  const a = { 'font-family': family, 'font-size': r1(size), fill: color, x: r1(x), y: r1(y) };
  if (weight && weight !== 400) a['font-weight'] = String(weight);
  if (anchor !== 'start') a['text-anchor'] = anchor;
  if (letterSpacing) a['letter-spacing'] = r1(letterSpacing);
  if (opacity != null && opacity < 1) a['fill-opacity'] = r1(opacity);
  return `<text${attrs(a)}>${esc(text)}</text>`;
}

/* ── 文字度量与折行 ───────────────────────────────────────────────────────
   SVG 不会自动折行，PPT 也不该替我们猜。这里用字宽估算先折好，
   每行输出一个根级 <text> —— 与 WizDeck 导出器一致，PPT 里逐行可编辑。 */

function charWidth(ch, size, weight) {
  const code = ch.codePointAt(0);
  let w;
  if (code >= 0x2e80) w = 1;                 // CJK / 全角标点
  else if (ch === ' ') w = 0.3;
  else if (/[0-9]/.test(ch)) w = 0.56;
  else if (/[A-Z]/.test(ch)) w = 0.63;
  else if (/[a-z]/.test(ch)) w = 0.52;
  else if (/[.,:;'!|]/.test(ch)) w = 0.28;
  else w = 0.44;
  return w * size * (weight >= 600 ? 1.04 : 1);
}

function textWidth(str, size, weight) {
  let total = 0;
  for (const ch of String(str)) total += charWidth(ch, size, weight);
  return total;
}

function tokenize(str) {
  const out = [];
  const re = /([\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF])|([^\s\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]+)|(\s+)/g;
  let m;
  while ((m = re.exec(str))) {
    if (m[1]) out.push(m[1]);
    else if (m[2]) out.push(m[2]);
    else out.push(' ');
  }
  return out;
}

const NO_LINE_START = /^[、。，；：！？）》」』】…—·,.;:!?)\]]$/;

function wrapText(str, maxWidth, size, weight) {
  const tokens = tokenize(String(str || ''));
  const lines = [];
  let line = '';
  for (const token of tokens) {
    const candidate = line + (line && token !== ' ' ? '' : '') + token;
    const next = token === ' ' ? line + ' ' : candidate;
    if (!line || textWidth(next.trimEnd(), size, weight) <= maxWidth) {
      line = next;
      continue;
    }
    if (NO_LINE_START.test(token) && line) {
      line += token;                       // 标点不另起一行，宁可略微超出
      continue;
    }
    lines.push(line.trimEnd());
    line = token === ' ' ? '' : token;
    if (textWidth(line, size, weight) > maxWidth) {
      /* 单个超长英文词：按字符硬切 */
      let piece = '';
      for (const ch of line) {
        if (textWidth(piece + ch, size, weight) > maxWidth && piece) {
          lines.push(piece);
          piece = ch;
        } else {
          piece += ch;
        }
      }
      line = piece;
    }
  }
  if (line.trim()) lines.push(line.trimEnd());
  return lines.length ? lines : [''];
}

function truncateLine(line, maxWidth, size, weight) {
  if (textWidth(line, size, weight) <= maxWidth) return line;
  const chars = Array.from(line);
  let out = '';
  for (const ch of chars) {
    if (textWidth(out + ch + '…', size, weight) > maxWidth) break;
    out += ch;
  }
  return (out || chars.slice(0, 1).join('')) + '…';
}

function fitText(str, maxWidth, maxLines, sizes, weight) {
  let fallback = null;
  for (const size of sizes) {
    const lines = wrapText(str, maxWidth, size, weight);
    if (lines.length > maxLines) continue;
    /* 末行只剩一两个字会很难看：优先试更小字号，让断行落到完整词组上 */
    const orphan = lines.length > 1 && Array.from(lines[lines.length - 1]).length < 3;
    if (!orphan) return { size, lines };
    if (!fallback) fallback = { size, lines };
  }
  if (fallback) return fallback;
  const size = sizes[sizes.length - 1];
  const lines = wrapText(str, maxWidth, size, weight).slice(0, maxLines);
  lines[lines.length - 1] = truncateLine(lines[lines.length - 1], maxWidth, size, weight);
  return { size, lines };
}

function block({ x, y, w, text, sizes, maxLines = 2, color, weight = 400, lineHeight, align = 'left', opacity, family, tracking }) {
  const fit = fitText(String(text || ''), w, maxLines, sizes, weight);
  const size = fit.size;
  const lh = lineHeight || Math.round(size * 1.32);
  const anchorX = align === 'center' ? x + w / 2 : align === 'right' ? x + w : x;
  const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
  const nodes = fit.lines.map((line, i) => textNode({
    x: anchorX,
    y: y + size * 0.82 + i * lh,
    text: line,
    size,
    color,
    weight,
    anchor,
    opacity,
    family,
    letterSpacing: tracking,
  }));
  return {
    nodes,
    size,
    lineHeight: lh,
    lines: fit.lines.length,
    bottom: y + size * 0.82 + (fit.lines.length - 1) * lh + size * 0.25,
  };
}

/* ── 页眉 / 页脚 ─────────────────────────────────────────────────────── */

/* 朱印方块：纸墨皮肤专用，一枚强调色实心方 + 反白单字，像古籍藏章 */
function sealMark(t, x, y, glyph) {
  return rect(x, y, 60, 60, 4, t.accent) +
    textNode({
      x: x + 30, y: y + 43, size: 34, color: t.headText, weight: 700,
      anchor: 'middle', family: t.fontTitle, text: glyph,
    });
}

/* 页眉装饰：按皮肤画顶部形态，返回 { nodes, top }（top 为标题起始 y）。
   抽成共享函数，好让「要点左右分栏」这类自带版面的变体也走同一套皮肤，
   而不是把横条写死。 */
function headerDecor(t) {
  const skin = t.skin || {};
  if (skin.header === 'rail') {
    /* 展览/杂志风：左侧竖向强调导轨贯穿标题区，顶线取消 */
    return { nodes: [rect(M - 40, 96, 6, 196, 3, t.accent)], top: 148 };
  }
  if (skin.header === 'double') {
    /* 典籍/国风：书口双线（上粗下细）+ 朱印方块 */
    return {
      nodes: [
        rect(M, 70, CW, 6, 0, t.accent),
        rect(M, 84, CW, 1, 0, t.line),
        sealMark(t, M + CW - 60, 108, '印'),
      ],
      top: 150,
    };
  }
  /* 科技/HUD 风：顶部通栏细线 + 左端一段强调色 */
  return { nodes: [rect(M, 78, CW, 1, 0, t.line), rect(M, 75, 96, 7, 3, t.accent)], top: 148 };
}

function pageHeader(slide, ctx) {
  const t = ctx.t;
  const decor = headerDecor(t);
  const nodes = decor.nodes;
  let top = decor.top;
  const skin = t.skin || {};

  if (slide.eyebrow) {
    nodes.push(textNode({
      x: M + 1, y: top + 16, text: slide.eyebrow, size: 22,
      color: t.accent, weight: 600, letterSpacing: 3,
    }));
    top += 44;
  }
  const title = block({
    x: M, y: top, w: 1408, text: slide.title, sizes: [72, 64, 56, 48],
    maxLines: 2, color: t.ink, weight: skin.titleWeight || 700, lineHeight: 92,
    family: t.fontTitle, tracking: skin.titleTracking || 0,
  });
  nodes.push(...title.nodes);
  let bottom = title.bottom;
  if (slide.subtitle) {
    const sub = block({
      x: M, y: bottom + 14, w: 1500, text: slide.subtitle, sizes: [27, 24, 22],
      maxLines: 2, color: t.muted, family: t.font,
    });
    nodes.push(...sub.nodes);
    bottom = sub.bottom;
  }
  return { nodes, bottom };
}

function pageFooter(ctx, opts = {}) {
  const t = ctx.t;
  const skin = t.skin || {};
  const nodes = [];
  if (opts.brand === false) return nodes;
  const pageNo = `${String(ctx.index + 1).padStart(2, '0')} / ${String(ctx.total).padStart(2, '0')}`;

  if (skin.footer === 'ghost') {
    /* 展览风：取消页脚线，右下角一枚大号幽灵页码 */
    nodes.push(textNode({
      x: M + CW, y: 1046, size: 92, color: t.line, weight: 700,
      anchor: 'end', family: t.fontTitle,
      text: `${String(ctx.index + 1).padStart(2, '0')}`,
    }));
    nodes.push(...block({
      x: M, y: 1024, w: 1100, text: ctx.deck.title, sizes: [18],
      maxLines: 1, color: t.muted, family: t.font,
    }).nodes);
    nodes.push(textNode({
      x: M + CW - 120, y: 1046, size: 18, color: t.muted, anchor: 'end',
      text: `/ ${String(ctx.total).padStart(2, '0')}`,
    }));
  } else if (skin.footer === 'center') {
    /* 典籍风：居中品牌，两侧各一段短线夹住，页码并入品牌 */
    const brand = `${ctx.deck.title}　·　${pageNo}`;
    const bw = textWidth(brand, 19, 400);
    const cx = M + CW / 2;
    nodes.push(rect(cx - bw / 2 - 76, 1030, 56, 1, 0, t.line));
    nodes.push(rect(cx + bw / 2 + 20, 1030, 56, 1, 0, t.line));
    nodes.push(textNode({
      x: cx, y: 1037, size: 19, color: t.muted, anchor: 'middle',
      family: t.fontTitle, text: brand,
    }));
  } else {
    /* 科技风：细线 + 左品牌 + 右页码 */
    nodes.push(rect(M, 1000, CW, 1, 0, t.line));
    nodes.push(...block({
      x: M, y: 1022, w: 1100, text: ctx.deck.title, sizes: [18],
      maxLines: 1, color: t.muted, family: t.font,
    }).nodes);
    nodes.push(textNode({
      x: M + CW, y: 1046, size: 18, color: t.muted, anchor: 'end',
      text: pageNo,
    }));
  }
  return nodes;
}

/* ── 版式 ─────────────────────────────────────────────────────────────── */

function layoutCover(slide, ctx) {
  const t = ctx.t;
  const nodes = [
    ellipse(1580, 330, 470, 470, t.surfaceSoft),
    ellipse(1740, 800, 250, 250, t.surface),
    rect(M, 322, 64, 8, 4, t.accent),
  ];
  let y = 372;
  if (slide.eyebrow) {
    nodes.push(textNode({
      x: M + 1, y: y + 10, text: slide.eyebrow, size: 24,
      color: t.accent, weight: 600, letterSpacing: 4,
    }));
    y += 54;
  }
  const title = block({
    x: M, y: y + 22, w: 1400, text: slide.title, sizes: [100, 92, 84, 76],
    maxLines: 3, color: t.ink, weight: (t.skin && t.skin.titleWeight) || 700,
    family: t.fontTitle, tracking: (t.skin && t.skin.titleTracking) || 0,
  });
  nodes.push(...title.nodes);
  let bottom = title.bottom;
  if (slide.subtitle) {
    const sub = block({
      x: M, y: bottom + 34, w: 1060, text: slide.subtitle, sizes: [31, 27, 24],
      maxLines: 2, color: t.muted, family: t.font,
    });
    nodes.push(...sub.nodes);
    bottom = sub.bottom;
  }
  nodes.push(rect(M, 934, 12, 12, 2, t.accent));
  nodes.push(textNode({
    x: M + 26, y: 948, size: 20, color: t.muted,
    text: 'WizDeck Studio · AI 生成 · 原生可编辑',
  }));
  return nodes;
}

function layoutSection(slide, ctx) {
  const t = ctx.t;
  const label = slide.index || String(ctx.index + 1).padStart(2, '0');

  /* 变体（隔页启用）：整页强调色满版，章节页与内容页之间形成强弱节奏 */
  if (ctx.index % 2 === 1) {
    const nodes = [rect(0, 0, W, H, 0, t.accent)];
    nodes.push(textNode({
      x: M + CW, y: 892, size: 380, color: t.bg, weight: 700, anchor: 'end',
      opacity: 0.35, text: label,
    }));
    nodes.push(rect(M, 336, 64, 8, 4, t.headText));
    const title = block({
      x: M, y: 426, w: 1240, text: slide.title, sizes: [92, 82, 70, 58],
      maxLines: 2, color: t.headText, weight: (t.skin && t.skin.titleWeight) || 700,
      family: t.fontTitle, tracking: (t.skin && t.skin.titleTracking) || 0,
    });
    nodes.push(...title.nodes);
    if (slide.subtitle) {
      const sub = block({
        x: M, y: title.bottom + 28, w: 1160, text: slide.subtitle, sizes: [29, 26, 23],
        maxLines: 3, color: t.headText, opacity: 0.85, lineHeight: 42, family: t.font,
      });
      nodes.push(...sub.nodes);
    }
    nodes.push(rect(M, 1000, CW, 1, 0, t.headText, { opacity: 0.45 }));
    nodes.push(textNode({
      x: M + CW, y: 1046, size: 18, color: t.headText, opacity: 0.85, anchor: 'end',
      text: `${String(ctx.index + 1).padStart(2, '0')} / ${String(ctx.total).padStart(2, '0')}`,
    }));
    return nodes;
  }

  const nodes = [
    textNode({ x: M + CW, y: 862, size: 360, color: t.surfaceSoft, weight: 700, anchor: 'end', text: label }),
    rect(M, 320, 56, 8, 4, t.accent),
  ];
  const title = block({
    x: M, y: 408, w: 1180, text: slide.title, sizes: [90, 80, 68, 56],
    maxLines: 2, color: t.ink, weight: (t.skin && t.skin.titleWeight) || 700,
    family: t.fontTitle, tracking: (t.skin && t.skin.titleTracking) || 0,
  });
  nodes.push(...title.nodes);
  if (slide.subtitle) {
    const sub = block({
      x: M, y: title.bottom + 26, w: 1120, text: slide.subtitle, sizes: [28, 25],
      maxLines: 3, color: t.muted, family: t.font,
    });
    nodes.push(...sub.nodes);
  }
  nodes.push(...pageFooter(ctx));
  return nodes;
}

function layoutBullets(slide, ctx) {
  const t = ctx.t;
  const n = slide.bullets.length;

  /* 变体（隔页启用）：左栏标题 + 右栏要点，与常规整宽列表交替，避免同构 */
  if (ctx.index % 2 === 1) {
    const leftW = 520;
    const gapX = 96;
    const rightX = M + leftW + gapX;
    const rightW = CW - leftW - gapX;
    const nodes = headerDecor(t).nodes;
    let top = 210;
    if (slide.eyebrow) {
      nodes.push(textNode({
        x: M + 1, y: top + 16, text: slide.eyebrow, size: 22,
        color: t.accent, weight: 600, letterSpacing: 3,
      }));
      top += 48;
    }
    const title = block({
      x: M, y: top, w: leftW, text: slide.title, sizes: [54, 48, 42, 37],
      maxLines: 3, color: t.ink, weight: (t.skin && t.skin.titleWeight) || 700, lineHeight: 70,
      family: t.fontTitle, tracking: (t.skin && t.skin.titleTracking) || 0,
    });
    nodes.push(...title.nodes);
    if (slide.subtitle) {
      const sub = block({
        x: M, y: title.bottom + 28, w: leftW, text: slide.subtitle, sizes: [25, 22, 20],
        maxLines: 4, color: t.muted, lineHeight: 38,
      });
      nodes.push(...sub.nodes);
    }
    const areaTop = 200;
    const areaBottom = 950;
    const rowH = Math.min(156, (areaBottom - areaTop) / n);
    const start = areaTop + Math.max(0, (areaBottom - areaTop - n * rowH) / 2);
    slide.bullets.forEach((bullet, i) => {
      const rowTop = start + i * rowH;
      const fit = fitText(bullet, rightW - 46, 3, [30, 27, 24], 400);
      const lh = Math.round(fit.size * 1.42);
      const textH = fit.size * 0.82 + (fit.lines.length - 1) * lh + fit.size * 0.25;
      const textTop = rowTop + Math.max(0, (rowH - textH) / 2);
      /* 方点与首行文字视觉居中对齐，而不是贴在行顶 */
      nodes.push(rect(rightX, textTop + fit.size * 0.46 - 7, 14, 14, 4, t.accent));
      nodes.push(...block({
        x: rightX + 46, y: textTop, w: rightW - 46, text: bullet,
        sizes: [fit.size], maxLines: 3, color: t.ink, lineHeight: lh,
      }).nodes);
      if (i < n - 1) nodes.push(rect(rightX, rowTop + rowH - 1, rightW, 1, 0, t.line));
    });
    nodes.push(...pageFooter(ctx));
    return nodes;
  }

  const hdr = pageHeader(slide, ctx);
  const nodes = hdr.nodes;
  const top = Math.max(352, hdr.bottom + 48);
  const sizes = [36, 33, 30, 27];
  const rowH = Math.min(124, (950 - top) / n);
  /* 行数少时整块垂直居中，别让正文堆在页面上半部 */
  const start = top + Math.max(0, (950 - top - n * rowH) / 2);
  slide.bullets.forEach((bullet, i) => {
    const rowTop = start + i * rowH;
    const fit = fitText(bullet, CW - 96, 2, sizes, 400);
    const lh = Math.round(fit.size * 1.36);
    const textH = fit.size * 0.82 + (fit.lines.length - 1) * lh + fit.size * 0.25;
    const textTop = rowTop + Math.max(0, (rowH - textH) / 2);
    const chipY = rowTop + (rowH - 48) / 2;
    nodes.push(rect(M, chipY, 48, 48, 14, t.surface));
    nodes.push(textNode({
      x: M + 24, y: chipY + 31, size: 19, color: t.accent, weight: 700, anchor: 'middle',
      text: String(i + 1).padStart(2, '0'),
    }));
    const body = block({
      x: M + 80, y: textTop, w: CW - 96, text: bullet, sizes: [fit.size],
      maxLines: 2, color: t.ink, lineHeight: lh,
    });
    nodes.push(...body.nodes);
    if (i < n - 1) nodes.push(rect(M + 80, rowTop + rowH - 1, CW - 80, 1, 0, t.line));
  });
  nodes.push(...pageFooter(ctx));
  return nodes;
}

function layoutCards(slide, ctx) {
  const t = ctx.t;
  const hdr = pageHeader(slide, ctx);
  const nodes = hdr.nodes;
  const n = slide.cards.length;

  /* 变体（隔页启用）：整行卡片，序号在左、标题正文分列，和网格卡片交替 */
  if (ctx.index % 2 === 1) {
    const gap = 22;
    const top = Math.max(336, hdr.bottom + 40);
    const availH = 950 - top;
    const rowH = Math.min(172, (availH - gap * (n - 1)) / n);
    const startY = top + Math.max(0, (availH - (rowH * n + gap * (n - 1))) / 2);
    const titleW = 340;
    const bodyW = CW - 168 - titleW - 56 - 48;
    slide.cards.forEach((card, i) => {
      const y = startY + i * (rowH + gap);
      const cy = y + rowH / 2;
      nodes.push(rect(M, y, CW, rowH, 20, t.surface));
      nodes.push(textNode({
        x: M + 46, y: cy + 18, size: 52, color: t.accent, weight: 700,
        text: String(i + 1).padStart(2, '0'),
      }));
      const cx = M + 168;
      const titleFit = fitText(card.title, titleW, 2, [30, 27, 24], 700);
      const titleLh = 38;
      const titleH = titleFit.size * 0.82 + (titleFit.lines.length - 1) * titleLh + titleFit.size * 0.25;
      const bodyFit = card.body ? fitText(card.body, bodyW, 3, [24, 22, 20]) : null;
      const bodyLh = bodyFit ? Math.round(bodyFit.size * 1.4) : 0;
      const bodyH = bodyFit
        ? bodyFit.size * 0.82 + (bodyFit.lines.length - 1) * bodyLh + bodyFit.size * 0.25
        : 0;
      nodes.push(...block({
        x: cx, y: cy - titleH / 2, w: titleW, text: card.title,
        sizes: [titleFit.size], maxLines: 2, color: t.ink, weight: 700, lineHeight: titleLh,
      }).nodes);
      if (bodyFit) {
        nodes.push(...block({
          x: cx + titleW + 56, y: cy - bodyH / 2, w: bodyW, text: card.body,
          sizes: [bodyFit.size], maxLines: 3, color: t.muted, lineHeight: bodyLh,
        }).nodes);
      }
    });
    nodes.push(...pageFooter(ctx));
    return nodes;
  }

  const cols = n <= 3 ? n : 2;
  const rows = Math.ceil(n / cols);
  const gap = 26;
  const top = Math.max(356, hdr.bottom + 44);
  const availH = 950 - top;
  const cardW = (CW - gap * (cols - 1)) / cols;
  const cardH = Math.min(420, (availH - gap * (rows - 1)) / rows);
  const startY = top + Math.max(0, (availH - (cardH * rows + gap * (rows - 1))) / 2);

  slide.cards.forEach((card, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = M + col * (cardW + gap);
    const y = startY + row * (cardH + gap);
    nodes.push(rect(x, y, cardW, cardH, 20, t.surface));

    const innerW = cardW - 60;
    const titleFit = fitText(card.title, innerW, 2, [30, 27, 24], 700);
    const titleLh = 40;
    const titleH = titleFit.size * 0.82 + (titleFit.lines.length - 1) * titleLh + titleFit.size * 0.25;
    const maxBodyLines = Math.max(1, Math.min(8, Math.floor((cardH - 98 - 28 - titleH - 18) / 32)));
    const bodyFit = card.body ? fitText(card.body, innerW, maxBodyLines, [23, 22, 21, 20], 400) : null;
    const bodyLh = bodyFit ? Math.round(bodyFit.size * 1.4) : 0;
    const bodyH = bodyFit
      ? bodyFit.size * 0.82 + (bodyFit.lines.length - 1) * bodyLh + bodyFit.size * 0.25
      : 0;
    const groupH = 28 + titleH + (bodyH ? 18 + bodyH : 0);
    const areaTop = y + 42;
    const areaBottom = y + cardH - 56;
    const groupTop = areaTop + Math.max(0, (areaBottom - areaTop - groupH) / 2);

    nodes.push(rect(x + 30, groupTop, 44, 4, 2, t.accent));
    nodes.push(...block({
      x: x + 30, y: groupTop + 28, w: innerW, text: card.title,
      sizes: [titleFit.size], maxLines: 2, color: t.ink, weight: 700, lineHeight: titleLh,
    }).nodes);
    if (bodyFit) {
      nodes.push(...block({
        x: x + 30, y: groupTop + 28 + titleH + 18, w: innerW, text: card.body,
        sizes: [bodyFit.size], maxLines: maxBodyLines, color: t.muted, lineHeight: bodyLh,
      }).nodes);
    }
    nodes.push(textNode({
      x: x + cardW - 30, y: y + cardH - 26, size: 17, color: t.muted,
      anchor: 'end', text: String(i + 1).padStart(2, '0'),
    }));
  });
  nodes.push(...pageFooter(ctx));
  return nodes;
}

function layoutStats(slide, ctx) {
  const t = ctx.t;
  const hdr = pageHeader(slide, ctx);
  const nodes = hdr.nodes;

  /* 变体（隔页启用）：数字放进一块浅色面板并居中排布，和裸排数字交替 */
  if (ctx.index % 2 === 1) {
    const n = slide.stats.length;
    const top = Math.max(392, hdr.bottom + 84);
    const panelH = 332;
    nodes.push(rect(M, top, CW, panelH, 24, t.surface));
    const colW = CW / n;
    slide.stats.forEach((stat, i) => {
      const x = M + i * colW;
      if (i > 0) nodes.push(rect(x - 0.5, top + 58, 1, panelH - 116, 0, t.line));
      const fit = fitText(stat.value, colW - 120, 1, [104, 92, 80, 68, 58], 700);
      nodes.push(...block({
        x: x + 60, y: top + 74, w: colW - 120, text: stat.value,
        sizes: [fit.size], maxLines: 1, color: t.accent, weight: 700,
        lineHeight: 120, align: 'center',
      }).nodes);
      if (stat.label) {
        nodes.push(...block({
          x: x + 44, y: top + 216, w: colW - 88, text: stat.label,
          sizes: [24, 22], maxLines: 2, color: t.muted, align: 'center', lineHeight: 34,
        }).nodes);
      }
    });
    if (slide.insight) {
      const y = top + panelH + 60;
      nodes.push(rect(M, y + 2, 6, 54, 3, t.accent2));
      const insight = block({
        x: M + 28, y, w: CW - 28, text: slide.insight, sizes: [29, 26, 23],
        maxLines: 2, color: t.ink, lineHeight: 44,
      });
      nodes.push(...insight.nodes);
    }
    nodes.push(...pageFooter(ctx));
    return nodes;
  }

  const n = slide.stats.length;
  const cols = n;
  const colW = CW / cols;
  const top = Math.max(400, hdr.bottom + 76);

  slide.stats.forEach((stat, i) => {
    const x = M + i * colW;
    if (i > 0) nodes.push(rect(x - 0.5, top, 1, 196, 0, t.line));
    const fit = fitText(stat.value, colW - 52, 1, [118, 104, 90, 76, 64], 700);
    nodes.push(...block({
      x: x + 4, y: top + 8, w: colW - 52, text: stat.value, sizes: [fit.size],
      maxLines: 1, color: t.accent, weight: 700, lineHeight: 140,
    }).nodes);
    if (stat.label) {
      const label = block({
        x: x + 4, y: top + 152, w: colW - 52, text: stat.label, sizes: [23, 21],
        maxLines: 2, color: t.muted,
      });
      nodes.push(...label.nodes);
    }
  });

  if (slide.insight) {
    const y = Math.max(top + 250, 790);
    nodes.push(rect(M, y + 2, 6, 54, 3, t.accent2));
    const insight = block({
      x: M + 28, y, w: CW - 28, text: slide.insight, sizes: [29, 26, 23],
      maxLines: 2, color: t.ink, lineHeight: 44,
    });
    nodes.push(...insight.nodes);
  }
  nodes.push(...pageFooter(ctx));
  return nodes;
}

/* 表格：元数据是权威，组内画逐格矩形 + 文本供预览 */
function tableModel(slide, ctx, box) {
  const t = ctx.t;
  const headerH = 86;
  const n = Math.max(1, slide.rows.length);
  const rowH = Math.max(58, Math.min(88, Math.floor((box.h - headerH) / n)));
  const maxRows = Math.max(1, Math.min(slide.rows.length, Math.floor((box.h - headerH) / rowH)));
  const rows = slide.rows.slice(0, maxRows);
  const height = headerH + rows.length * rowH;
  /* 行数少时整表垂直居中，避免表格贴在标题下方、下半页空荡 */
  const top = box.y + Math.max(0, (box.h - height) / 2);

  const weights = slide.columns.map((col, ci) => {
    const cells = [col].concat(rows.map((r) => r[ci] || ''));
    const longest = Math.max(...cells.map((c) => textWidth(c, 24, 400)));
    return Math.max(1, Math.min(3.2, longest / 140));
  });
  const sum = weights.reduce((a, b) => a + b, 0);
  let acc = 0;
  const widths = weights.map((wt) => {
    const px = Math.round((wt / sum) * box.w);
    acc += px;
    return px;
  });
  widths[widths.length - 1] += box.w - acc;

  const isNumeric = slide.columns.map((_, ci) => {
    if (ci === 0) return false;
    return rows.some((r) => (r[ci] || '').trim())
      && rows.every((r) => {
        const v = (r[ci] || '').trim();
        return !v || /^[-+¥$€%()0-9.,\s万千亿×xX/+]*$/.test(v);
      });
  });

  const headerCells = slide.columns.map((name, ci) => ({
    text: name,
    fill: t.headFill,
    color: t.headText,
    bold: true,
    font_size: 26,
    align: isNumeric[ci] ? 'r' : 'l',
    valign: 'middle',
  }));
  const bodyCells = rows.map((row, ri) => slide.columns.map((_, ci) => ({
    text: row[ci] || '',
    fill: ri % 2 === 0 ? t.surface : t.band,
    color: t.bodyText,
    bold: false,
    font_size: 24,
    align: isNumeric[ci] ? 'r' : 'l',
    valign: 'middle',
  })));

  const meta = {
    schema: 'ppt-master.semantic-table.v2',
    name: slide.title || '表格',
    x: +r1(box.x),
    y: +r1(top),
    width: +r1(box.w),
    height: +r1(height),
    strict_grid: true,
    header_rows: 1,
    column_widths: widths,
    row_heights: [headerH].concat(rows.map(() => rowH)),
    style: {
      font_family: FONT,
      font_size: 24,
      header_font_size: 26,
      header_fill: t.headFill,
      header_text: t.headText,
      body_fill: t.surface,
      body_text: t.bodyText,
      band_fill: t.band,
      border_color: t.tableBorder,
      border_width: 1,
      padding: 16,
      valign: 'middle',
      lang: 'zh-CN',
    },
    columns: headerCells,
    rows: bodyCells,
  };
  return { meta, width: box.w, height, headerH, rowH, widths, rows, headerCells, bodyCells };
}

function tableFallback(t, box, model) {
  const out = [];
  const all = [model.headerCells].concat(model.bodyCells);
  let y = box.y;
  all.forEach((row, ri) => {
    const rh = ri === 0 ? model.headerH : model.rowH;
    let x = box.x;
    row.forEach((cell, ci) => {
      const cw = model.widths[ci];
      out.push(rect(x, y, cw, rh, 0, cell.fill, { stroke: t.tableBorder, 'stroke-width': 1 }));
      if (cell.text) {
        const anchor = cell.align === 'ctr' || cell.align === 'center' ? 'middle'
          : cell.align === 'r' ? 'end' : 'start';
        const tx = anchor === 'middle' ? x + cw / 2 : anchor === 'end' ? x + cw - 16 : x + 16;
        out.push(textNode({
          x: tx,
          y: y + rh / 2 + cell.font_size * 0.35,
          text: cell.text,
          size: cell.font_size,
          color: cell.color,
          weight: cell.bold ? 700 : 400,
          anchor,
        }));
      }
      x += cw;
    });
    y += rh;
  });
  return out.join('');
}

function layoutTable(slide, ctx) {
  const t = ctx.t;
  const hdr = pageHeader(slide, ctx);
  const nodes = hdr.nodes;
  const top = Math.max(348, hdr.bottom + 40);
  const box = { x: M, y: top, w: CW, h: 950 - top };
  const model = tableModel(slide, ctx, box);
  const bounds = [r1(model.meta.x), r1(model.meta.y), r1(box.w), r1(model.height)].join(' ');
  nodes.push(
    `<g${attrs({
      id: 'table-1',
      'data-pptx-bounds': bounds,
      'data-pptx-replace-with': 'table',
      'data-pptx-native-authority': 'json',
    })}>${tableFallback(t, { ...box, y: model.meta.y }, model)}<metadata type="application/json">${esc(JSON.stringify(model.meta))}</metadata></g>`
  );
  nodes.push(...pageFooter(ctx));
  return nodes;
}

/* 图表：同样用元数据做权威，组内画一份可读的近似图 */
function chartModel(slide, box, t) {
  return {
    x: +r1(box.x),
    y: +r1(box.y),
    width: +r1(box.w),
    height: +r1(box.h),
    name: slide.title || '图表',
    type: slide.chartType || 'column',
    categories: slide.categories.slice(),
    series: slide.series.map((s) => ({ name: s.name, values: s.values.slice() })),
    show_legend: true,
    legend_position: 'top',
    /* 字号用 px，编译器按 1pt = 2px 换算；和图内预览保持一致 */
    style: {
      font_family: FONT,
      font_size: 22,
      axis_font_size: 22,
      legend_font_size: 22,
      colors: t.series.slice(),
    },
  };
}

function arcPath(cx, cy, r, a0, a1) {
  const x0 = cx + r * Math.cos(a0);
  const y0 = cy + r * Math.sin(a0);
  const x1 = cx + r * Math.cos(a1);
  const y1 = cy + r * Math.sin(a1);
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${r1(cx)},${r1(cy)} L${r1(x0)},${r1(y0)} A${r1(r)},${r1(r)} 0 ${large} 1 ${r1(x1)},${r1(y1)} Z`;
}

function chartFallback(slide, box, t) {
  const out = [rect(box.x, box.y, box.w, box.h, 18, t.surface)];
  const padL = box.w < 1200 ? 92 : 112;
  const padR = 46;
  const padT = 82;
  const isPie = slide.chartType === 'pie';
  /* 饼图底部不画类目标签，不必留出刻度文字的位置 */
  const padB = isPie ? 48 : 84;
  const x0 = box.x + padL;
  const y0 = box.y + padT;
  const pw = box.w - padL - padR;
  const ph = box.h - padT - padB;
  const categories = slide.categories;
  const series = slide.series;
  const values = series.flatMap((s) => s.values);
  const max = Math.max(1, ...values);

  const legendItems = isPie
    ? categories.map((name, i) => ({ name, color: t.series[i % t.series.length] }))
    : series.map((s, i) => ({ name: s.name, color: t.series[i % t.series.length] }));
  let lx = box.x + 38;
  legendItems.slice(0, 6).forEach((item) => {
    const label = String(item.name || '');
    out.push(rect(lx, box.y + 31, 14, 14, 3, item.color));
    out.push(textNode({ x: lx + 24, y: box.y + 45, size: 22, color: t.muted, text: label }));
    lx += 38 + textWidth(label, 22, 400);
  });

  if (isPie) {
    const total = series[0] ? series[0].values.reduce((a, b) => a + Math.max(0, b), 0) : 0;
    const cx = x0 + pw / 2;
    const cy = y0 + ph / 2;
    const radius = Math.min(ph / 2, 220);
    let angle = -Math.PI / 2;
    const safeTotal = total > 0 ? total : 1;
    (series[0] ? series[0].values : []).forEach((value, i) => {
      const slice = (Math.max(0, value) / safeTotal) * Math.PI * 2;
      if (slice <= 0.0001) return;
      out.push(`<path d="${arcPath(cx, cy, radius, angle, angle + slice)}" fill="${t.series[i % t.series.length]}"/>`);
      angle += slice;
    });
    return out.join('');
  }

  for (let i = 0; i <= 4; i++) {
    const gy = y0 + ph - (ph * i) / 4;
    out.push(rect(x0, gy, pw, 1, 0, t.line));
    out.push(textNode({
      x: x0 - 18, y: gy + 8, size: 22, color: t.muted, anchor: 'end',
      text: i === 0 ? '0' : String(Math.round((max * i) / 4)),
    }));
  }

  const step = pw / categories.length;
  categories.forEach((name, i) => {
    out.push(textNode({
      x: x0 + step * (i + 0.5),
      y: y0 + ph + 42,
      size: 22,
      color: t.muted,
      anchor: 'middle',
      text: truncateLine(name, step - 8, 22, 400),
    }));
  });

  if (slide.chartType === 'line') {
    series.forEach((s, si) => {
      const color = t.series[si % t.series.length];
      const pts = (s.values || []).map((v, i) => [
        x0 + step * (i + 0.5),
        y0 + ph - (Math.max(0, v) / max) * ph,
      ]);
      if (!pts.length) return;
      out.push(`<path d="M${pts.map((p) => `${r1(p[0])},${r1(p[1])}`).join(' L')}" fill="none" stroke="${color}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`);
      pts.forEach((p) => out.push(ellipse(p[0], p[1], 6, 6, color)));
    });
    return out.join('');
  }

  const groupW = step * 0.7;
  const barW = Math.min(44, groupW / Math.max(1, series.length));
  series.forEach((s, si) => {
    const color = t.series[si % t.series.length];
    (s.values || []).forEach((v, i) => {
      const bx = x0 + step * (i + 0.5) - (barW * series.length) / 2 + si * barW;
      const bh = Math.max(2, (Math.max(0, v) / max) * ph);
      out.push(rect(bx, y0 + ph - bh, Math.max(6, barW - 6), bh, 4, color));
    });
  });
  return out.join('');
}

function layoutChart(slide, ctx) {
  const t = ctx.t;
  const hdr = pageHeader(slide, ctx);
  const nodes = hdr.nodes;
  const top = Math.max(356, hdr.bottom + 42);
  const hasInsight = !!slide.insight;
  /* 变体（隔页启用）：图表缩到左侧 62%，右侧配一块洞察面板 */
  const split = ctx.index % 2 === 1 && hasInsight;
  const chartW = split ? Math.round(CW * 0.62) : CW;
  const bottom = split ? 950 : hasInsight ? 902 : 950;
  const box = { x: M, y: top, w: chartW, h: Math.max(300, bottom - top) };
  nodes.push(
    `<g${attrs({
      id: 'chart-1',
      'data-pptx-bounds': [r1(box.x), r1(box.y), r1(box.w), r1(box.h)].join(' '),
      'data-pptx-replace-with': 'chart',
      'data-pptx-native-authority': 'json',
    })}>${chartFallback(slide, box, t)}<metadata type="application/json">${esc(JSON.stringify(chartModel(slide, box, t)))}</metadata></g>`
  );
  if (split) {
    const px = M + chartW + 28;
    const pw = CW - chartW - 28;
    nodes.push(rect(px, top, pw, box.h, 18, t.surface));
    nodes.push(textNode({
      x: px + 36, y: top + 54, size: 20, color: t.accent2,
      weight: 700, letterSpacing: 4, text: '洞察',
    }));
    nodes.push(rect(px + 36, top + 70, 44, 4, 2, t.accent2));
    const fit = fitText(slide.insight, pw - 72, 8, [28, 25, 22], 400);
    const lh = 46;
    const textH = fit.size * 0.82 + (fit.lines.length - 1) * lh + fit.size * 0.25;
    nodes.push(...block({
      x: px + 36, y: top + Math.max(108, (box.h - textH) / 2), w: pw - 72, text: slide.insight,
      sizes: [fit.size], maxLines: 8, color: t.ink, lineHeight: lh,
    }).nodes);
  } else if (hasInsight) {
    nodes.push(rect(M, 930, 6, 42, 3, t.accent2));
    const insight = block({
      x: M + 26, y: 926, w: CW - 26, text: slide.insight, sizes: [25, 22],
      maxLines: 1, color: t.ink,
    });
    nodes.push(...insight.nodes);
  }
  nodes.push(...pageFooter(ctx));
  return nodes;
}

function layoutQuote(slide, ctx) {
  const t = ctx.t;

  /* 变体（隔页启用）：居中大字引用，与左对齐的引用页交替 */
  if (ctx.index % 2 === 1) {
    const nodes = [ellipse(960, 560, 430, 430, t.surfaceSoft)];
    nodes.push(rect(960 - 32, 404, 64, 8, 4, t.accent));
    const quote = block({
      x: M + 140, y: 466, w: CW - 280, text: slide.text, sizes: [64, 56, 50, 44],
      maxLines: 4, color: t.ink, weight: 500, lineHeight: 90, align: 'center',
      family: t.fontTitle, tracking: (t.skin && t.skin.titleTracking) || 0,
    });
    nodes.push(...quote.nodes);
    if (slide.attribution) {
      nodes.push(textNode({
        x: 960, y: quote.bottom + 64, size: 26, color: t.muted, anchor: 'middle',
        family: t.font, text: `—— ${slide.attribution}`,
      }));
    }
    nodes.push(...pageFooter(ctx));
    return nodes;
  }

  const nodes = [
    ellipse(1500, 640, 520, 520, t.surfaceSoft),
    textNode({ x: M - 14, y: 420, size: 240, color: t.accent, weight: 700, opacity: 0.4, text: '“' }),
    rect(M, 470, 6, 320, 3, t.accent),
  ];
  const quote = block({
    x: M + 62, y: 434, w: 1280, text: slide.text, sizes: [62, 54, 48, 42],
    maxLines: 4, color: t.ink, weight: 500, lineHeight: 84,
    family: t.fontTitle, tracking: (t.skin && t.skin.titleTracking) || 0,
  });
  nodes.push(...quote.nodes);
  if (slide.attribution) {
    nodes.push(textNode({
      x: M + 64, y: quote.bottom + 54, size: 26, color: t.muted,
      family: t.font, text: `—— ${slide.attribution}`,
    }));
  }
  nodes.push(...pageFooter(ctx));
  return nodes;
}

function layoutClosing(slide, ctx) {
  const t = ctx.t;
  const nodes = [
    ellipse(1640, 210, 380, 380, t.surfaceSoft),
    ellipse(250, 930, 300, 300, t.surface),
    rect(M + CW / 2 - 32, 316, 64, 8, 4, t.accent),
  ];
  const title = block({
    x: M, y: 388, w: CW, text: slide.title, sizes: [96, 84, 72],
    maxLines: 2, color: t.ink, weight: (t.skin && t.skin.titleWeight) || 700, align: 'center',
    family: t.fontTitle, tracking: (t.skin && t.skin.titleTracking) || 0,
  });
  nodes.push(...title.nodes);
  if (slide.subtitle) {
    const sub = block({
      x: M, y: title.bottom + 28, w: CW, text: slide.subtitle, sizes: [30, 27],
      maxLines: 2, color: t.muted, align: 'center', family: t.font,
    });
    nodes.push(...sub.nodes);
  }
  nodes.push(rect(M + CW / 2 - 180, 946, 360, 1, 0, t.line));
  nodes.push(textNode({
    x: M + CW / 2, y: 990, size: 19, color: t.muted, anchor: 'middle',
    text: ctx.deck.title,
  }));
  return nodes;
}

const LAYOUTS = {
  cover: layoutCover,
  section: layoutSection,
  bullets: layoutBullets,
  cards: layoutCards,
  stats: layoutStats,
  table: layoutTable,
  chart: layoutChart,
  quote: layoutQuote,
  closing: layoutClosing,
};

/* ── 备注 ─────────────────────────────────────────────────────────────── */

function autoNotes(slide) {
  switch (slide.layout) {
    case 'cover':
      return `开场：介绍主题「${slide.title}」和今天的分享范围。`;
    case 'section':
      return `过渡到本章节：${slide.title}。${slide.subtitle || ''}`;
    case 'bullets':
      return `依次讲解：${slide.bullets.join('；')}。`;
    case 'cards':
      return `逐个展开：${slide.cards.map((c) => c.title).filter(Boolean).join('、')}。`;
    case 'stats':
      return `重点记住这几个数字：${slide.stats.map((s) => `${s.value} ${s.label}`).join('；')}。`;
    case 'table':
      return `带着听众逐列对比这张表，强调最关键的差异。`;
    case 'chart':
      return `先读趋势，再给结论：${slide.insight || ''}`;
    case 'quote':
      return `读出这段引用，然后停顿一拍，再解释它和主题的关系。`;
    case 'closing':
      return `收束全篇，回顾三件事，并邀请提问。`;
    default:
      return '';
  }
}

/* ── 单页 / 整份 deck ─────────────────────────────────────────────────── */

function wrapSvg(body) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">\n` +
    body.join('\n') +
    '\n</svg>\n';
}

function background(t) {
  /* 每个主题一层纯色底；装饰形状都画在版式里，这里保持合同最简形态 */
  return rect(0, 0, W, H, 0, t.bg);
}

export function renderSlide(slide, index, deck, themeName = 'ink') {
  const theme = THEMES[themeName] || THEMES.ink;
  const ctx = { t: theme, deck, index, total: deck.slides.length };
  const layout = LAYOUTS[slide.layout] || layoutBullets;
  const body = [background(theme)].concat(layout(slide, ctx));
  return wrapSvg(body);
}

export function renderDeck(deck, opts = {}) {
  const themeName = THEME_NAMES.includes(opts.theme) ? opts.theme
    : THEME_NAMES.includes(deck.theme) ? deck.theme : 'ink';
  const slides = deck.slides.map((slide, index) => ({
    index: index + 1,
    name: slide.layout,
    layout: slide.layout,
    title: slide.title || slide.text || (slide.cards && slide.cards[0] && slide.cards[0].title) || '',
    notes: (slide.notes || '').trim() || autoNotes(slide),
    svg: renderSlide(slide, index, deck, themeName),
  }));
  return { theme: themeName, slides };
}

export { W as CANVAS_WIDTH, H as CANVAS_HEIGHT };
