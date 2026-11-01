/* ============================================================================
   server/core/build-deck.mjs — 大纲 → compact 课件（框架无关，纯函数）
   ----------------------------------------------------------------------------
   这一层不认识 HTTP、不认识密钥、不认识数据库：给一份大纲，还一份 compact
   文档（slides/src/compact.ts 的形状），由调用方决定落盘还是直接返回。所以
   TeacherWiz 的服务端可以直接 import 这里的 sanitizeDeck，而不必挂载整个
   WizDeck 的 HTTP 层。

   产出是 compact 文档，两条落位路线：
     · 文字页：每页只说 "layout"，每个元素只说 "role" + markdown 正文，坐标/
       字号/颜色一律不写，由运行时按内置版式落位。所以 LAYOUTS 必须和
       slides/src/model.ts 的 builtinLayouts 同步——那边改了这边不改，生成器
       就会写出没有槽位的 role，compact 会把这种元素降级到 body 槽。内置版式
       的每个槽位都会实例化（带着占位文案），所以**一页里每个槽位都必须填**：
       缺的补一个不换行空格（FILLER），宁可空白不可漏占位文案。
     · 数据页（stats / table / chart）：编辑器没有这些版式，模型编辑器里的
       表格和图表是独立元素（model.ts TableElement / ChartElement），compact
       允许「带 x y w h 的元素按给定画框放置」，所以这三种页由这里按
       GRID（1600×900 设计网格，再按 doc.size 缩放）算画框。坐标只在这一处
       产生，模型仍然一个坐标都不写。

   带图片的版式（Image left / Image right）故意不在词表里：image 槽需要一张
   真图，生成器没有图可给，宁可不出这个选项，也不要出一页空框。

   模型输出是**外部输入**：kind、版式 id、role、元素类型都只认词表，其余整条
   丢掉并记下原因（warnings 交给调用方转成响应字段）。外壳那侧还有一道
   untrusted 闸门（restoregate.ts）；这一层的职责不是安全，是别把「模型编出来
   的版式」带进编辑器变成一页怪东西。
   ========================================================================== */
import { AppError } from './errors.mjs'

/** 一份稿子最多几页；超过的整段丢弃并记 warning。 */
const MAX_SLIDES = 30;


/** 文字页的版式白名单：id 必须与 model.ts builtinLayouts 一致。 */
export const LAYOUTS = [
  { id: 'layout-title', name: 'Title', slots: ['title', 'subtitle'] },
  { id: 'layout-section', name: 'Section divider', slots: ['kicker', 'title'] },
  { id: 'layout-title-content', name: 'Title + content', slots: ['title', 'body'] },
  { id: 'layout-two-col', name: 'Two columns', slots: ['title', 'left', 'right'] },
  { id: 'layout-three-cards', name: 'Three cards', slots: ['title', 'card1', 'card2', 'card3'] },
  { id: 'layout-quote', name: 'Quote', slots: ['quote', 'attribution'] },
];

/**
 * 模型那一侧的十种页面（首屏工作台与 legacy Studio 同一套词表）。
 * kind → 落地方式：layout 路线（文字页）或显式画框（数据页）。
 */
export const KINDS = ['cover', 'section', 'bullets', 'two-col', 'cards', 'stats', 'table', 'chart', 'quote', 'closing'];

/**
 * 三套主题预设：落到 doc.theme 的 background/color/accent 三个槽。
 *
 * **它们是 TeacherWiz 的色板，不是另起一套。** 课件最终要挂在 TeacherWiz 里给
 * 学生看，如果一份稿子的蓝和壳子的蓝不是一个蓝，同屏就能看出是两个产品。
 * 三个值直接取自宿主的 tokens.css：
 *
 *   brand   白底 —— --surface 白 + --brand-500 主蓝 + --warm-500 暖橙
 *   aurora  --brand-050 #EAF2FD 浅蓝底 + --brand-700 深蓝（浅底上要够对比）
 *   night   --navy #16273E 深底 + --brand-300 亮蓝（深底上主蓝会糊）
 *
 * muted 是次级文字色：aurora 上用比 --text-2 再深一档的 #55657C，因为
 * #5A6B82 压在 #EAF2FD 上只有 4.4:1，差一点点到 AA。
 *
 * surface 是封面 / 章节 / 结尾的「深色面」：三套主题的内容页本来全是浅底，
 * 一份稿子从头白到尾就是用户说的「单调」。这三页改用深色面、正文由
 * resurfaceLayout() 重新取墨，翻开时有明暗节奏；night 的内容页本来就是深底，
 * surface 与 background 同值，不额外变化。
 */
export const THEMES = {
  brand: { background: '#FFFFFF', color: '#1E293B', accent: '#2F80ED', muted: '#5A6B82', surface: '#16273E' },
  aurora: { background: '#EAF2FD', color: '#1E293B', accent: '#1c5bab', muted: '#55657C', surface: '#1c5bab' },
  night: { background: '#16273E', color: '#EAF2FD', accent: '#8AB4F0', muted: '#A9BBD1', surface: '#16273E' },
};

/** 用深色面而不是内容页底色的三种页面：它们负责把一份稿子分段。 */
const SURFACE_KINDS = new Set(['cover', 'section', 'closing']);

/** 数据页画框的设计网格；实际画框按 doc.size 等比缩放。 */
const GRID = { w: 1600, h: 900 };

/** 槽位/字段上限。画框是死的，超了不会报错，只会溢出到页外。
    cell 比提示词里劝的 16 字松：单元格是换行渲染的（render.ts 的
    word-break），16 字砍下去会把正常内容腰斩，48 字才是画框真放不下的地方；
    真溢出了由外壳 validate() 的 table-overflow 说给用户听。 */
const LIMIT = {
  title: 40, subtitle: 60, kicker: 20, body: 900, left: 600, right: 600,
  card1: 320, card2: 320, card3: 320, quote: 280, attribution: 80,
  bullet: 160, cardTitle: 40, cardBody: 220,
  statValue: 20, statLabel: 40, insight: 220, cell: 48,
};
const COUNT = { bullets: 6, cards: 3, stats: 4, columns: 6, rows: 8, categories: 8, series: 3 };

/* 数据页的**成分门槛**：词表里写着「table 3-6 列 / 3-7 行、chart 3-8 个分类、
   stats 2-4 个数字」，裁剪器就按这个数收。
   为什么要有门槛：原来只拦「列 <2 或没有行」，模型给一张 2 列 1 行的表照样被
   渲染成表格页——看上去就是个表格图标，内容却撑不起一张表。这就是「不需要
   表格也硬出表格」。达不到成分的数据页不是表/图，是一段话：降级成要点页，
   内容转成文字保留，不丢信息。 */
const MIN = { tableCols: 3, tableRows: 3, chartCats: 3, stats: 2 };

const SLOT_SET = new Set(Object.keys(LIMIT));
const LAYOUT_SET = new Set(LAYOUTS.map((l) => l.id));

/** 内置版式的槽位会带占位文案实例化；缺的可选槽位补这个，页面看着是空的。 */
const FILLER = ' ';

/** 系统提示词。十种页面与各自的字段、上限都写在这里，裁剪器与它同源。 */
export function systemPrompt() {
  return [
    '你在为 WizDeck 生成一份演示文稿。WizDeck 的文档是一段 JSON，你只写内容，',
    '排版与坐标由 WizDeck 负责——你不写任何坐标、字号、颜色。',
    '',
    '## 输出',
    '只输出一个 JSON 对象。不要解释，不要 markdown 代码围栏，不要第二个对象。',
    '',
    '{',
    '  "format": "wizdeck/slides",',
    '  "version": 1,',
    '  "compact": true,',
    '  "title": "整套稿的标题",',
    '  "slides": [ { "kind": "cover", "title": "…", "subtitle": "…" } ]',
    '}',
    '',
    '## 十种页面（kind 只能取这十个，字段照抄）',
    '1. cover    封面：{title, subtitle}',
    '2. section  章节页：{kicker, title}',
    '3. bullets  要点页：{title, bullets: [3-6 条字符串]}',
    '4. two-col  两栏对照：{title, left: 左栏一段文字, right: 右栏一段文字}',
    '5. cards    并列卡片：{title, cards: [恰好 3 张 {title, body}]}',
    '6. stats    关键数字：{title, stats: [2-4 个 {value, label}], insight}',
    '7. table    对比表格：{title, columns: [3-6 个表头], rows: [3-7 行，每行与表头等长]}',
    '8. chart    数据图表：{title, chartType: "column"|"line"|"pie",',
    '                       categories: [3-8 个], series: [1-3 个 {name, values: 与 categories 等长的数字}], insight}',
    '9. quote    引用页：{text, attribution}',
    '10. closing 结尾页：{title, subtitle}',
    '每页都可以再带 "notes"：这一页的讲稿，放映时演讲者看得见，不是页面文字的复读。',
    '',
    '## 规则',
    '1. 先规划再写：先想清楚每一页要讲的那**一件事**，再为它挑页型。不要按',
    '   cover → section → bullets → bullets → closing 这种固定顺序走。',
    '2. 页型要多变：相邻两页不要是同一种页型；同一种页型最多连续出现两页；',
    '   一份稿子至少用上四种页型。一份 9 页的稿子可以长这样（示范，不是模板）：',
    '   cover → section → bullets → two-col → cards → stats → chart → quote → closing',
    '3. 数据页要克制（最容易做错的一条）：',
    '   · stats / table / chart 只在**主题本身自带一组可比数据**时才用。主题里',
    '     没有数据就不要硬造——宁可整篇没有表格，也不要编一张表出来充数。',
    '   · 叙述里出现一两个数字，写进 bullets 或 cards 就行，不必单独开一页。',
    '   · table 至少 3 列 3 行、chart 至少 3 个分类、stats 至少 2 个数字；达不到',
    '     这个成分的数据页会被降级成要点页（内容不会丢，但会失去表格的样子）。',
    '   · 一份稿子里 stats + table + chart 合计不超过 3 页。',
    '4. 每种页型什么时候用：',
    '   · cover 封面 / closing 结尾 / section 章节过渡 / quote 一句值得停下来的话',
    '   · bullets 一段叙述（3-6 条）',
    '   · two-col 两条并行的内容：正反两面、做法与收益、现状与目标',
    '   · cards 恰好三个并列的概念',
    '   · stats 一组关键数字 / table 多个对象的横向对照 / chart 随时间或占比的变化',
    '5. 结构：第一页 cover，最后一页 closing；篇幅够就用 section 分段。',
    '6. 长度纪律：cards 恰好 3 张、table 每行与表头等长、chart 的 values 与',
    '   categories 等长——不齐的页会被整页丢弃。',
    '7. 字数上限（超了会被截断）：title ≤ 14 个中文字 / 5 个英文词，一行放得下；',
    '   subtitle ≤ 22 字；kicker ≤ 10 字；bullet ≤ 50 字；card body ≤ 70 字；',
    '   quote ≤ 60 字；attribution ≤ 20 字；单元格 ≤ 16 字；stat value ≤ 8 字；',
    '   insight ≤ 60 字；left / right ≤ 120 字。',
    '8. bullets / card body 里可以用 markdown：**加粗** 标重点。不要写 HTML、不要写图片语法。',
    '9. 内容要具体：给例子、给对比、给动作，不写「提升效率」「赋能业务」这类',
    '   没有信息量的话。每一页单独拿出来也要能读懂。但**没有依据的数字不要编**。',
    '10. 语言：跟主题一致；补充要求里另有指定的，以补充要求为准。',
  ].join('\n');
}

/** 用户那一侧的请求文本。密钥永远不会出现在这里。 */
export function userPrompt({ topic, pages, audience, tone, language, brief }) {
  const lines = [`主题：${topic}`, `页数：${pages} 页`];
  if (audience) lines.push(`目标听众：${audience}`);
  if (tone) lines.push(`语气：${tone}`);
  if (language) lines.push(`语言：${language}`);
  if (brief) lines.push(`补充要求：${brief}`);
  return lines.join('\n');
}

const clip = (v, n) => {
  const s = String(v == null ? '' : v).trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

/** 表格单元格是 html 字段：模型给的字符串按纯文本转义进去。 */
const esc = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const isLight = (hex) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return true;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (r * 299 + g * 587 + b * 114) / 1000 > 140;
};

/* ── 数据页画框 ──────────────────────────────────────────────────────────
   设计网格 GRID 上的矩形，按 doc.size 缩放。字号取小轴比例，和 model.ts
   scaleLayout 的口径一致：更方的画布上，受限的那一轴决定标题还放不放得下。 */
function scaler(size) {
  // 缺省按 newDoc() 的页面尺寸（model.ts :1354）：请求没带 size 时（老调用方、
  // 夹具）画框也不能超出画布。
  const w = Number(size && size.width) > 0 ? Number(size.width) : 1280;
  const h = Number(size && size.height) > 0 ? Number(size.height) : 720;
  const sx = w / GRID.w, sy = h / GRID.h, st = Math.min(sx, sy);
  const box = (x, y, bw, bh) => ({
    x: Math.round(x * sx), y: Math.round(y * sy),
    w: Math.round(bw * sx), h: Math.round(bh * sy),
  });
  const font = (px) => Math.max(8, Math.round(px * st));
  return { box, font };
}

/** 数据页的标题/副标题/结语，与文字页的标题观感对齐（44px 标题 + 细分隔）。 */
function headTexts(s, sc, theme, warnings, kind) {
  const out = [];
  const title = clip(s.title, LIMIT.title);
  if (!title) {
    warnings.push(`${kind} 页没有标题，该页已丢弃`);
    return null;
  }
  out.push({ type: 'text', ...sc.box(120, 72, 1360, 84), md: title, fontSize: sc.font(44), fontWeight: 700, valign: 'middle' });
  const subtitle = clip(s.subtitle, LIMIT.subtitle);
  if (subtitle) {
    out.push({ type: 'text', ...sc.box(120, 168, 1360, 40), md: subtitle, fontSize: sc.font(22), color: theme.muted, valign: 'middle' });
  }
  return out;
}

const insightText = (s, sc, theme, y) => {
  const insight = clip(s.insight, LIMIT.insight);
  if (!insight) return null;
  return { type: 'text', ...sc.box(120, y, 1360, 48), md: insight, fontSize: sc.font(22), color: theme.muted, valign: 'middle' };
};

/**
 * 数据页降级成要点页：够不着一张表的成分时，内容转成文字，一行一条。
 * 内容不丢（表格的每一行都还在，只是变成了文字行），页型从「表格图标」
 * 变回普通要点页。转不出内容就返回 null —— 那才真的丢页。
 */
function degradeToBullets(s, kind, warnings) {
  const title = clip(s.title, LIMIT.title);
  if (!title) return null;
  const lines = [];
  const pushInsight = () => {
    const insight = clip(s.insight, LIMIT.insight);
    if (insight) lines.push(`- ${insight}`);
  };
  if (kind === 'stats') {
    for (const st of Array.isArray(s.stats) ? s.stats : []) {
      const v = clip(st && st.value, LIMIT.statValue);
      const l = clip(st && st.label, LIMIT.statLabel);
      if (!v && !l) continue;
      lines.push(v && l ? `- **${v}** ${l}` : `- ${v || l}`);
    }
    pushInsight();
  } else if (kind === 'table') {
    const cols = (Array.isArray(s.columns) ? s.columns : []).map((c) => clip(c, LIMIT.cell)).filter(Boolean);
    for (const row of Array.isArray(s.rows) ? s.rows : []) {
      if (!Array.isArray(row) || row.length !== cols.length) continue;
      const cells = row.map((c) => clip(c, LIMIT.cell)).filter((c) => c !== '');
      if (!cells.length) continue;
      lines.push(`- **${cells[0]}**${cells.length > 1 ? '：' + cells.slice(1).join(' · ') : ''}`);
    }
    pushInsight();
  } else if (kind === 'chart') {
    const cats = (Array.isArray(s.categories) ? s.categories : []).map((c) => clip(c, LIMIT.cell)).filter(Boolean);
    const series = (Array.isArray(s.series) ? s.series : []).filter((v) => v && Array.isArray(v.values));
    if (series[0]) {
      cats.forEach((c, i) => {
        const n = Number(series[0].values[i]);
        lines.push(`- **${c}**：${Number.isFinite(n) ? n : 0}`);
      });
    }
    pushInsight();
  }
  if (!lines.length) return null;
  return layoutSlide('layout-title-content', { title, body: lines.join('\n') }, warnings, kind);
}

/** stats：一排最多四个大数字。值是强调色，标签是次级色。 */
function statsSlide(s, sc, theme, warnings) {
  const head = headTexts(s, sc, theme, warnings, 'stats');
  if (!head) return null;
  let stats = Array.isArray(s.stats) ? s.stats.filter((v) => v && typeof v === 'object') : [];
  if (!stats.length) {
    warnings.push('stats 页没有任何数字，该页已丢弃');
    return null;
  }
  if (stats.length > COUNT.stats) {
    warnings.push(`stats 页给了 ${stats.length} 个数字，只保留前 ${COUNT.stats} 个`);
    stats = stats.slice(0, COUNT.stats);
  }
  if (stats.length < MIN.stats) {
    warnings.push(`stats 页只有 ${stats.length} 个数字，撑不起一页关键数字，已降级为要点页`);
    return degradeToBullets(s, 'stats', warnings);
  }
  const elements = [...head];
  const gap = 40;
  const bw = (GRID.w - 240 - gap * (stats.length - 1)) / stats.length;
  stats.forEach((st, i) => {
    const value = clip(st.value, LIMIT.statValue);
    const label = clip(st.label, LIMIT.statLabel);
    if (!value && !label) return;
    const x = 120 + i * (bw + gap);
    if (value) elements.push({ type: 'text', ...sc.box(x, 300, bw, 110), md: value, fontSize: sc.font(64), fontWeight: 800, color: theme.accent, valign: 'middle' });
    if (label) elements.push({ type: 'text', ...sc.box(x, 420, bw, 60), md: label, fontSize: sc.font(20), color: theme.muted, valign: 'top' });
  });
  const insight = insightText(s, sc, theme, 780);
  if (insight) elements.push(insight);
  return { elements };
}

/** table：真表格元素。第一行数据做表头（header: true），列宽均分。 */
function tableSlide(s, sc, theme, warnings) {
  const head = headTexts(s, sc, theme, warnings, 'table');
  if (!head) return null;
  let columns = Array.isArray(s.columns) ? s.columns.map((c) => clip(c, LIMIT.cell)).filter(Boolean) : [];
  let rows = Array.isArray(s.rows) ? s.rows.filter((r) => Array.isArray(r)) : [];
  if (columns.length < 2 || !rows.length) {
    warnings.push('table 页的表头或数据行不可用，该页已丢弃');
    return null;
  }
  if (columns.length > COUNT.columns) {
    warnings.push(`table 页给了 ${columns.length} 列，只保留前 ${COUNT.columns} 列`);
    columns = columns.slice(0, COUNT.columns);
  }
  if (rows.length > COUNT.rows) {
    warnings.push(`table 页给了 ${rows.length} 行，只保留前 ${COUNT.rows} 行`);
    rows = rows.slice(0, COUNT.rows);
  }
  const wide = rows.some((r) => r.length !== columns.length);
  if (wide) warnings.push('table 页有行与表头不等长，这些行已丢弃');
  rows = rows.filter((r) => r.length === columns.length);
  if (!rows.length) {
    warnings.push('table 页过滤后没有完整的数据行，该页已丢弃');
    return null;
  }
  const clipped = rows.map((r) => r.map((c) => {
    const v = clip(c, LIMIT.cell);
    if (String(c == null ? '' : c).trim().length > LIMIT.cell) warnings.push(`table 单元格超出 ${LIMIT.cell} 字，已截断`);
    return v;
  }));
  // 成分门槛（与词表同数）：不够一张表的，不出表格页，改成要点页。
  if (columns.length < MIN.tableCols || clipped.length < MIN.tableRows) {
    warnings.push(`table 页只有 ${columns.length} 列 × ${clipped.length} 行，撑不起一张表，已降级为要点页`);
    return degradeToBullets(s, 'table', warnings);
  }
  const top = s.subtitle ? 232 : 200;
  const elements = [...head, {
    type: 'table',
    ...sc.box(120, top, 1360, Math.max(200, GRID.h - top - 80)),
    header: true,
    columns: columns.map(() => ({ w: 1 })),
    rows: [columns, ...clipped].map((r) => ({ cells: r.map((c) => ({ html: esc(c) })) })),
  }];
  return { elements };
}

/** chart：真图表元素（ECharts option 形状，kernel/src/charts.ts 读它）。 */
function chartSlide(s, sc, theme, warnings) {
  const head = headTexts(s, sc, theme, warnings, 'chart');
  if (!head) return null;
  const kind = s.chartType === 'line' ? 'line' : s.chartType === 'pie' ? 'pie' : 'column';
  let categories = Array.isArray(s.categories) ? s.categories.map((c) => clip(c, LIMIT.cell)).filter(Boolean) : [];
  let series = Array.isArray(s.series) ? s.series.filter((v) => v && typeof v === 'object' && Array.isArray(v.values)) : [];
  if (categories.length < 2 || !series.length) {
    warnings.push('chart 页的分类或系列不可用，该页已丢弃');
    return null;
  }
  if (categories.length > COUNT.categories) {
    warnings.push(`chart 页给了 ${categories.length} 个分类，只保留前 ${COUNT.categories} 个`);
    categories = categories.slice(0, COUNT.categories);
  }
  if (series.length > COUNT.series) {
    warnings.push(`chart 页给了 ${series.length} 个系列，只保留前 ${COUNT.series} 个`);
    series = series.slice(0, COUNT.series);
  }
  // 成分门槛（与词表同数）：两个分类的饼图不是图表，改成要点页。
  if (categories.length < MIN.chartCats) {
    warnings.push(`chart 页只有 ${categories.length} 个分类，撑不起一张图，已降级为要点页`);
    return degradeToBullets(s, 'chart', warnings);
  }
  const nums = series.map((se) => {
    const vals = se.values.slice(0, categories.length).map((v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    });
    while (vals.length < categories.length) vals.push(0);
    if (se.values.length !== categories.length) warnings.push('chart 页有系列的数值与分类不等长，已对齐到分类数');
    return { name: clip(se.name, 40) || 'Series', data: vals };
  });
  const option = kind === 'pie'
    ? { series: [{ type: 'pie', name: nums[0].name, data: categories.map((c, i) => ({ name: c, value: nums[0].data[i] })) }] }
    : {
      xAxis: { type: 'category', data: categories },
      series: nums.map((n) => ({ type: kind === 'line' ? 'line' : 'bar', name: n.name, data: n.data })),
    };
  const top = s.subtitle ? 232 : 200;
  const bottom = s.insight ? 760 : 820;
  const elements = [...head, {
    type: 'chart',
    ...sc.box(120, top, 1360, Math.max(240, bottom - top)),
    preset: kind === 'column' ? 'bar' : kind,
    option,
  }];
  const insight = insightText(s, sc, theme, 780);
  if (insight) elements.push(insight);
  return { elements };
}

/* ── 文字页：layout + role ─────────────────────────────────────────────── */

/** 取一个必填标题；空则记 warning 返回 null（整页丢弃）。 */
const needTitle = (s, warnings, kind) => {
  const t = clip(s.title, LIMIT.title);
  if (!t) warnings.push(`${kind} 页没有标题，该页已丢弃`);
  return t || null;
};

/** 文字页：layout 的每个槽位都填上，缺的可选槽位补 FILLER（占位文案不能漏）。 */
function layoutSlide(layoutId, filled, warnings, kind) {
  const layout = LAYOUTS.find((l) => l.id === layoutId);
  const elements = [];
  for (const slot of layout.slots) {
    const md = filled[slot];
    if (md === undefined || md === null) { elements.push({ type: 'text', role: slot, md: FILLER }); continue; }
    const limit = LIMIT[slot];
    const kept = clip(md, limit);
    if (String(md).trim().length > limit) warnings.push(`${kind} 页的 ${slot} 超出 ${limit} 字，已截断`);
    elements.push({ type: 'text', role: slot, md: kept || FILLER });
  }
  return { layout: layoutId, elements };
}

function textKindSlide(kind, s, warnings, topic) {
  switch (kind) {
    case 'cover': {
      const title = needTitle(s, warnings, kind);
      if (!title) return null;
      return layoutSlide('layout-title', { title, subtitle: clip(s.subtitle, LIMIT.subtitle) || FILLER }, warnings, kind);
    }
    case 'closing': {
      const title = needTitle(s, warnings, kind);
      if (!title) return null;
      return layoutSlide('layout-title', { title, subtitle: clip(s.subtitle, LIMIT.subtitle) || clip(topic, LIMIT.subtitle) || FILLER }, warnings, kind);
    }
    case 'section': {
      const title = needTitle(s, warnings, kind);
      if (!title) return null;
      return layoutSlide('layout-section', { kicker: clip(s.kicker, LIMIT.kicker) || FILLER, title }, warnings, kind);
    }
    case 'bullets': {
      const title = needTitle(s, warnings, kind);
      if (!title) return null;
      let bullets = Array.isArray(s.bullets) ? s.bullets.map((b) => clip(b, LIMIT.bullet)).filter(Boolean) : [];
      if (!bullets.length) {
        warnings.push('bullets 页没有任何要点，该页已丢弃');
        return null;
      }
      if (bullets.length > COUNT.bullets) {
        warnings.push(`bullets 页给了 ${bullets.length} 条要点，只保留前 ${COUNT.bullets} 条`);
        bullets = bullets.slice(0, COUNT.bullets);
      }
      return layoutSlide('layout-title-content', { title, body: bullets.map((b) => `- ${b}`).join('\n') }, warnings, kind);
    }
    case 'two-col': {
      const title = needTitle(s, warnings, kind);
      if (!title) return null;
      const left = clip(s.left, LIMIT.left);
      const right = clip(s.right, LIMIT.right);
      if (!left || !right) {
        // 两栏页少一栏就是半页空白：把还在的那栏变成要点页，不出空栏。
        const only = left || right;
        warnings.push(`two-col 页只有 ${left ? '左' : '右'}栏，已降级为要点页`);
        return layoutSlide('layout-title-content', { title, body: only }, warnings, kind);
      }
      return layoutSlide('layout-two-col', { title, left, right }, warnings, kind);
    }
    case 'cards': {
      const title = needTitle(s, warnings, kind);
      if (!title) return null;
      let cards = Array.isArray(s.cards) ? s.cards.filter((c) => c && typeof c === 'object') : [];
      if (cards.length !== COUNT.cards) {
        // 三卡版式的三块底板总会实例化；凑不齐三张就会留下一块空底板。
        // 宁可降级成要点页，也不出一页空卡片。
        warnings.push(`cards 页给了 ${cards.length} 张卡片（需要恰好 3 张），已降级为要点页`);
        const bullets = cards.slice(0, COUNT.bullets).map((c) => {
          const t = clip(c.title, LIMIT.cardTitle);
          const b = clip(c.body, LIMIT.cardBody);
          return t && b ? `**${t}** ${b}` : (t || b);
        }).filter(Boolean);
        if (!bullets.length) {
          warnings.push('降级后的要点页没有任何内容，该页已丢弃');
          return null;
        }
        return layoutSlide('layout-title-content', { title, body: bullets.map((b) => `- ${b}`).join('\n') }, warnings, kind);
      }
      const filled = { title };
      cards.forEach((c, i) => {
        const t = clip(c.title, LIMIT.cardTitle);
        const b = clip(c.body, LIMIT.cardBody);
        filled[`card${i + 1}`] = [t, b].filter(Boolean).join('\n\n') || FILLER;
      });
      return layoutSlide('layout-three-cards', filled, warnings, kind);
    }
    case 'quote': {
      const q = clip(s.text != null ? s.text : s.quote, LIMIT.quote);
      if (!q) {
        warnings.push('quote 页没有引文，该页已丢弃');
        return null;
      }
      return layoutSlide('layout-quote', { quote: q, attribution: clip(s.attribution, LIMIT.attribution) || FILLER }, warnings, kind);
    }
    default:
      return null;
  }
}

/**
 * 白名单裁剪。模型输出是**外部输入**：kind、版式 id、role、元素类型都只认
 * 词表，其余整条丢掉并记下原因。外壳那侧还有 untrusted 闸门（restoregate.ts），
 * 这一层的作用不是安全，是别把「模型编出来的版式」带进编辑器变成一页怪东西。
 */
export function sanitizeDeck(raw, { pages, theme, size, topic }) {
  let obj = raw;
  // 模型爱把整份稿包在 {deck:…}/{presentation:…} 里，先剥掉这层壳
  for (const key of ['deck', 'presentation', 'ppt']) {
    if (obj && typeof obj === 'object' && obj[key] && typeof obj[key] === 'object') obj = obj[key];
  }
  const warnings = [];
  const slidesIn = Array.isArray(obj && obj.slides) ? obj.slides : [];
  if (!slidesIn.length) throw new AppError(422, 'no-slides', '模型没有返回任何页面');

  const preset = theme && THEMES[theme] ? THEMES[theme] : null;
  const sc = scaler(size);
  /* No preset chosen → the app's own accent. This used to be the old Bento
     amber #F7A600, which is the one old-brand colour still in the tree. The
     three presets above stay as they are: those are three moods a generated
     deck can pick, not brand colours. */
  const themed = { muted: preset ? preset.muted : '#586A80', accent: preset ? preset.accent : '#2F80ED' };

  const slides = [];
  for (const slide of slidesIn) {
    if (slides.length >= MAX_SLIDES) {
      warnings.push(`页数超过 ${MAX_SLIDES}，后面的已丢弃`);
      break;
    }
    if (!slide || typeof slide !== 'object') continue;

    let out = null;
    const kind = typeof slide.kind === 'string' ? slide.kind.toLowerCase() : '';
    if (KINDS.includes(kind)) {
      if (kind === 'stats') out = statsSlide(slide, sc, themed, warnings);
      else if (kind === 'table') out = tableSlide(slide, sc, themed, warnings);
      else if (kind === 'chart') out = chartSlide(slide, sc, themed, warnings);
      else out = textKindSlide(kind, slide, warnings, topic);
    } else if (LAYOUT_SET.has(typeof slide.layout === 'string' ? slide.layout : '')) {
      out = legacyLayoutSlide(slide, warnings);
    } else {
      warnings.push(`页面 kind「${kind || slide.layout || '(缺)'}」不在词表里，该页已丢弃`);
      continue;
    }
    if (!out) continue;
    /* 封面 / 章节 / 结尾落在深色面上，其余页落主题底色。原来这里把主题底
       一律盖到每一页，连 section 版式自带的深底也刷成白色 —— 一份稿子从
       头白到尾，章节页的白色标题还要靠 resurfaceLayout 再救一次。 */
    if (preset) out.background = SURFACE_KINDS.has(kind) ? preset.surface : preset.background;
    const notes = clip(slide.notes, 2000);
    if (notes) out.notes = notes;
    slides.push(out);
  }

  if (!slides.length) throw new AppError(422, 'all-dropped', '模型返回的页面全部不合格');
  if (slides.length < pages) warnings.push(`请求 ${pages} 页，实际得到 ${slides.length} 页`);

  const doc = {
    format: 'wizdeck/slides',
    version: 1,
    compact: true,
    title: clip(obj.title, 120) || '未命名演示',
    slides,
  };
  if (preset) doc.theme = { background: preset.background, color: preset.color, accent: preset.accent };
  return { doc, warnings, slides: slides.length };
}

/** 旧契约（layout + role 直出）仍然接受：夹具与老调用方走这条路。 */
function legacyLayoutSlide(slide, warnings) {
  const layoutId = slide.layout;
  const allowed = new Set(LAYOUTS.find((l) => l.id === layoutId).slots);
  const used = new Set();
  const elements = [];
  for (const el of Array.isArray(slide.elements) ? slide.elements : []) {
    if (!el || typeof el !== 'object') continue;
    if (el.type !== 'text') {
      warnings.push(`版式 ${layoutId} 上的 ${el.type || '(无类型)'} 元素已丢弃（文字页只出文字）`);
      continue;
    }
    const role = String(el.role || '');
    if (!SLOT_SET.has(role) || !allowed.has(role)) {
      warnings.push(`版式 ${layoutId} 没有 ${role || '(空)'} 槽位，该元素已丢弃`);
      continue;
    }
    if (used.has(role)) {
      // 同名 role 重复：body 会互相堆叠，其余槽位只保留第一个
      if (role !== 'body') {
        warnings.push(`版式 ${layoutId} 的 ${role} 槽位重复，后一个已丢弃`);
        continue;
      }
    } else used.add(role);
    const md = String(el.md != null ? el.md : el.html || '').trim();
    const limit = LIMIT[role];
    if (md.length > limit) warnings.push(`版式 ${layoutId} 的 ${role} 超出 ${limit} 字，已截断`);
    const kept = clip(md, limit);
    if (!kept) continue;
    elements.push({ type: 'text', role, md: kept });
  }
  if (!elements.length) {
    warnings.push('有一页没有任何可用内容，已丢弃');
    return null;
  }
  return { layout: layoutId, elements };
}

/* ── 第 2 阶段：大纲 → 内容 ──────────────────────────────────────────────
   第 1 阶段（server/core/summarize.mjs）已经把材料总结成「每页讲什么」。
   这一阶段的提示词不再要求它规划，只要求它**照大纲写满**，并且仍然守词表。 */

/** 大纲 → 用户提示词（第 2 阶段）。密钥永远不会出现在这里。 */
export function deckUserPrompt({ topic, title, summary, outline }) {
  const rows = (Array.isArray(outline) ? outline : []).map((s, i) => {
    const kind = KINDS.includes(s && s.kind) ? s.kind : 'bullets';
    const points = Array.isArray(s && s.points) ? s.points.filter(Boolean) : [];
    const lines = [`${i + 1}. [${kind}] ${String((s && s.title) || '').trim()}`];
    for (const p of points) lines.push(`   - ${String(p).trim()}`);
    if (s && s.note) lines.push(`   演讲备注：${String(s.note).trim()}`);
    return lines.join('\n');
  });
  const head = [
    '下面这份大纲已经定稿，逐页把它写成内容。',
    '页型以方括号里的为准；如果你判断某一页用另一种页型明显更好，最多改两页，',
    '并在该页 notes 里写一句为什么。不要增加页、不要删页、不要改主题。',
    '',
    `整套标题：${title || topic || ''}`,
    topic ? `主题：${topic}` : '',
    summary ? `内容摘要（写内容时的依据，不要原样抄进页面）：\n${summary}` : '',
    '',
    '## 大纲',
    rows.join('\n\n'),
  ].filter((x) => x !== '');
  return head.join('\n');
}

/** 一页大纲的形状校验（第 1 阶段的输出也是外部输入）。 */
export function isKnownKind(kind) {
  return KINDS.includes(String(kind || '').toLowerCase());
}
