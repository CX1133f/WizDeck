/* ============================================================================
   WizDeck-PPT · 生成入口（桥侧代理 AI）
   ----------------------------------------------------------------------------
   为什么 AI 调用放在桥里，而不是外壳里：
     · 这个项目的立身之本是「构建产物默认不联系任何外部服务」，而且
       scripts/test-offline.ts 会在构建期拦下 net.ts 之外的任何 fetch。上游
       请求留在桥里，构建出来的单文件仍然一个外部端点都不带。
     · 密钥因此只活在这个进程的环境变量里（或单次请求体里）：不落盘、不回显。
       连 /health 也只报 host 和 model，绝不报 key。
     · 外壳于是只跟 127.0.0.1 上的桥说话——和它的 PPTX 导入/导出完全同构。

   产出的是 compact 文档（slides/src/compact.ts），两条落位路线：
     · 文字页：每页只说 "layout"，每个元素只说 "role" + markdown 正文，坐标/
       字号/颜色一律不写，由运行时按内置版式落位。所以 LAYOUTS 必须和
       slides/src/model.ts 的 builtinLayouts（:1149）同步——那边改了这边不改，
       生成器就会写出没有槽位的 role，compact 会把这种元素降级到 body 槽。
       内置版式的每个槽位都会实例化（带着占位文案），所以**一页里每个槽位
       都必须填**：缺的补一个不换行空格（FILLER），宁可空白不可漏占位文案。
     · 数据页（stats / table / chart）：编辑器没有这些版式，模型编辑器里的
       表格和图表是独立元素（model.ts TableElement / ChartElement），compact
       允许「带 x y w h 的元素按给定画框放置」，所以这三种页由这里按
       GRID（1600×900 设计网格，再按 doc.size 缩放）算画框。坐标只在这一处
       产生，模型仍然一个坐标都不写。

   带图片的版式（Image left / Image right）故意不在词表里：image 槽需要一张
   真图，生成器没有图可给，宁可不出这个选项，也不要出一页空框。
   ========================================================================== */

const ENV_BASE = 'WIZDECK_AI_BASE_URL';
const ENV_KEY = 'WIZDECK_AI_API_KEY';
const ENV_MODEL = 'WIZDECK_AI_MODEL';
/* 一整份稿子的 JSON 由模型一次写完：带推理的模型（qwen3-max 这类）写九页
   常常超过两分钟，120 秒会把一次正在成功的生成拦腰砍掉。外壳那一侧的
   GENERATE_TIMEOUT_MS 必须比这里更长，否则先 abort 的是它。 */
const DEFAULT_TIMEOUT_MS = 300_000;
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

/** 三套主题预设：落到 doc.theme 的 background/color/accent 三个槽。 */
export const THEMES = {
  ink: { background: '#0A111E', color: '#F3F7FD', accent: '#5B8CFF', muted: '#9CAAC2' },
  dusk: { background: '#150F24', color: '#F8F3FF', accent: '#F0A35E', muted: '#B2A6CB' },
  paper: { background: '#F7F2E8', color: '#1C2330', accent: '#C4472F', muted: '#697183' },
};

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

/** 一个错误：code 给机器看，detail 给人看（已经是成句的中文）。
 *  raw 是上游的原话（可能几百字 JSON，还可能夹着别人的信息）：只进桥的
 *  日志，绝不进 detail —— 界面要的是「怎么办」，不是报文。 */
export class GenerateError extends Error {
  constructor(code, detail, raw) {
    super(detail);
    this.code = code;
    this.detail = detail;
    this.raw = raw || '';
  }
}

/**
 * 桥这一侧的 AI 配置（环境变量那份）。返回的对象**永不含密钥**——它会被
 * /health 直接序列化出去。密钥只在真正要调上游的那一刻就地读。
 */
export function aiConfig(env = process.env) {
  const out = { ok: false, host: '', endpoint: '', model: '', reason: '' };
  const raw = String(env[ENV_BASE] || '').trim().replace(/\/+$/, '');
  const model = String(env[ENV_MODEL] || '').trim();
  const key = String(env[ENV_KEY] || '').trim();
  if (!raw) {
    out.reason = `未配置 ${ENV_BASE}（例：https://api.openai.com/v1）`;
    return out;
  }
  const checked = checkEndpoint(raw);
  if (!checked.ok) {
    out.reason = `${ENV_BASE}：${checked.reason}`;
    return out;
  }
  if (!model) {
    out.reason = `未配置 ${ENV_MODEL}`;
    return out;
  }
  if (!key) {
    out.reason = `未配置 ${ENV_KEY}`;
    return out;
  }
  out.ok = true;
  out.host = checked.url.host;
  out.endpoint = `${raw}/chat/completions`;
  out.model = model;
  return out;
}

const LOOPBACK = /^(localhost|127(\.\d+){1,3}|\[::1\]|0\.0\.0\.0)$/i;

/**
 * 上游地址的门。为什么要有这一条：密钥改成从界面填之后，**任意**页面（包括
 * 别人发来的 .wizdeck.html）都能让本机桥去 fetch 一个它指定的地址，并把响应
 * 片段回显出来——那是一个现成的内网探测器。所以只认 https，http 仅放行本机
 * （Ollama / LM Studio 这类本地端点是真实需求）。
 */
function checkEndpoint(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: '不是合法 URL' };
  }
  if (url.protocol === 'https:') return { ok: true, url };
  if (url.protocol === 'http:' && LOOPBACK.test(url.hostname)) return { ok: true, url };
  if (url.protocol !== 'http:') {
    return { ok: false, reason: '只支持 http(s) 地址' };
  }
  return { ok: false, reason: 'http:// 只允许本机地址（127.0.0.1 / localhost），其余必须 https' };
}

/**
 * 这一次调用用哪份配置：请求里带的优先，其次环境变量。
 * 返回对象里的 `key` 是**唯一**持有它的地方，绝不进 /health、绝不进日志。
 */
export function resolveAi(override) {
  const fromEnv = aiConfig();
  const o = override && typeof override === 'object' ? override : {};
  const given = [o.baseUrl, o.apiKey, o.model].some((v) => String(v || '').trim());
  if (!given) {
    return { ...fromEnv, key: fromEnv.ok ? String(process.env[ENV_KEY] || '').trim() : '', source: fromEnv.ok ? 'env' : '' };
  }
  const base = String(o.baseUrl || '').trim().replace(/\/+$/, '');
  const model = String(o.model || '').trim();
  const key = String(o.apiKey || '').trim();
  const out = { ok: false, host: '', endpoint: '', model, reason: '', source: 'request', key };
  if (!base) { out.reason = '界面里填了模型设置，但地址是空的'; return out; }
  const checked = checkEndpoint(base);
  if (!checked.ok) { out.reason = `地址：${checked.reason}`; return out; }
  if (!model) { out.reason = '界面里没填模型名'; return out; }
  if (!key) { out.reason = '界面里没填密钥'; return out; }
  out.ok = true;
  out.host = checked.url.host;
  out.endpoint = `${base}/chat/completions`;
  return out;
}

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

/** 模型爱把 JSON 包在围栏或一段客套话里；这里把它捞出来。 */
export function extractJson(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new GenerateError('empty-response', '模型没有返回内容');
  }
  let s = text.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new GenerateError('not-json', '模型返回的不是 JSON');
  }
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    throw new GenerateError('bad-json', '模型返回的 JSON 解析不了');
  }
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
  if (!slidesIn.length) throw new GenerateError('no-slides', '模型没有返回任何页面');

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
    if (preset) out.background = preset.background;
    const notes = clip(slide.notes, 2000);
    if (notes) out.notes = notes;
    slides.push(out);
  }

  if (!slides.length) throw new GenerateError('all-dropped', '模型返回的页面全部不合格');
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

/**
 * 上游常见错误 → 一句能照着做的话 + 一个机器可读的码。
 *
 * 认得的就四种：额度、鉴权、模型名、限流。认不出的不猜 —— 但也不把上游
 * 那几百字 JSON 甩给界面：界面那行只有 400px 宽，甩报文的结果是用户只看到
 * 一堵英文墙，看不出该做什么（这就是「点了没反应」的真实成因）。
 * 上游原话照样出门，只是走日志（raw）。
 */
function classifyUpstream(status, text) {
  const s = String(text || '');
  if (/free quota exhausted|quota exceeded|insufficient_quota|insufficient balance|arrears|billing not enabled|exceeded your current quota|额度|欠费/i.test(s)) {
    return {
      code: 'ai-quota',
      say: '模型服务的额度用尽了 —— 在模型服务平台充值（或换成付费账号）后重试，也可以换一个还有免费额度的模型',
    };
  }
  if (status === 401 || status === 403 || /invalid_api_key|invalid api-key|incorrect api key|access denied|forbidden|unauthorized/i.test(s)) {
    return {
      code: 'ai-auth',
      say: '密钥被上游拒绝 —— 确认密钥与地址同地域/同业务空间，且首尾没有多拷空格',
    };
  }
  if (status === 404 || /model_not_found|model does not exist|does not exist/i.test(s)) {
    return {
      code: 'ai-model',
      say: '上游没有这个模型名 —— 填控制台里的模型代码，例如 qwen3-max',
    };
  }
  if (status === 429) {
    return { code: 'ai-rate', say: '上游限流了 —— 稍后重试，或到控制台看并发/配额' };
  }
  return { code: 'ai-status', say: '' };
}

/** 上游错误文本里可能夹着我们的密钥；出门前一律抹掉。 */
function scrub(text, key) {
  if (!key) return text;
  return text.split(key).join('***');
}

/**
 * 走一次 OpenAI 兼容的 chat/completions。
 * 只发 model + messages：temperature 会被部分新模型拒收，max_tokens 同理，
 * 少发一个字段就少一种 400 的姿势。
 */
export async function generateDeck(input, opts = {}) {
  const cfg = resolveAi(input && input.ai);
  if (!cfg.ok) throw new GenerateError('ai-missing', cfg.reason);
  const key = cfg.key;
  const topic = String(input && input.topic || '').trim().slice(0, 500);
  if (!topic) throw new GenerateError('no-topic', '需要一个主题');
  const pages = Math.max(3, Math.min(MAX_SLIDES, Number(input && input.pages) || 8));
  const brief = String(input && input.brief || '').trim().slice(0, 1000);
  const audience = String(input && input.audience || '').trim().slice(0, 120);
  const tone = String(input && input.tone || '').trim().slice(0, 60);
  const language = String(input && input.language || '').trim().slice(0, 40);
  const theme = String(input && input.theme || '').trim().toLowerCase();

  const ctl = AbortSignal.timeout(opts.timeoutMs || DEFAULT_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(cfg.endpoint, {
      method: 'POST',
      signal: ctl,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: 'system', content: systemPrompt() },
          { role: 'user', content: userPrompt({ topic, pages, audience, tone, language, brief }) },
        ],
      }),
    });
  } catch (e) {
    const why = e && e.name === 'TimeoutError' ? `超过 ${Math.round((opts.timeoutMs || DEFAULT_TIMEOUT_MS) / 1000)} 秒没有响应` : (e && e.message) || String(e);
    throw new GenerateError('ai-unreachable', `调用 ${cfg.host} 失败：${scrub(String(why), key).slice(0, 200)}`);
  }

  const text = await res.text().catch(() => '');
  if (!res.ok) {
    const kind = classifyUpstream(res.status, text);
    const raw = scrub(text, key);
    /* 认得的原因：一句话。认不出的：给一句压缩过的原文（140 字以内），
       至少不是一堵 JSON 墙。上游原话完整版走 raw（进桥的日志）。 */
    const tail = kind.say || (raw.replace(/\s+/g, ' ').trim().slice(0, 140) || '上游没有说原因');
    throw new GenerateError(kind.code, `${cfg.host} 返回 ${res.status}：${tail}`, raw.slice(0, 600));
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new GenerateError('ai-shape', `${cfg.host} 的响应不是 JSON`);
  }
  const choice = payload && payload.choices && payload.choices[0];
  const content = choice && choice.message && choice.message.content;
  // 有些兼容端点把正文放在 content 数组里（多段），拼起来
  const flat = Array.isArray(content)
    ? content.map((p) => (typeof p === 'string' ? p : (p && p.text) || '')).join('')
    : content;
  if (typeof flat !== 'string' || !flat.trim()) {
    throw new GenerateError('empty-response', `${cfg.host} 没有返回正文`);
  }
  /* finish_reason=length：模型被自己的长度上限截断，JSON 必然残缺。不点破的话
     用户只看到「JSON 解析不了」，以为地址坏了——减页数或换长输出模型才是解。 */
  const truncated = choice && choice.finish_reason === 'length';
  let parsed;
  try {
    parsed = extractJson(flat);
  } catch (e) {
    if (truncated && e instanceof GenerateError) {
      throw new GenerateError(e.code,
        `${cfg.host} 的回复被它自己的长度上限截断（finish_reason=length），JSON 残缺：把页数调小重试，或换输出更长的模型`);
    }
    throw e;
  }
  const out = sanitizeDeck(parsed, {
    pages, theme, topic,
    size: input && input.size && typeof input.size === 'object' ? input.size : undefined,
  });
  return { ...out, model: cfg.model, host: cfg.host };
}
