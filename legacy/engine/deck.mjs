/* ============================================================================
   演示大纲模型（deck）· 零依赖
   ----------------------------------------------------------------------------
   一份 deck 只有一层结构：
     { title, subtitle, slides: [ { layout, ...字段, notes } ] }
   渲染器按 layout 排版，AI 只负责产出这份 JSON —— 排版永远由代码决定，
   这样版式不会因为模型的一次随机发挥而崩掉。

   归一化（normalizeDeck）做三件事：
     1. 字段类型与长度收口（模型偶尔会返回数字、缺字段、超长段落）；
     2. 版式推断（模型写了未知 layout 时按内容猜一个）；
     3. 结构兜底（补封面/结尾、保证数组非空）。
   ========================================================================== */

export const LAYOUTS = [
  'cover', 'section', 'bullets', 'cards',
  'stats', 'table', 'chart', 'quote', 'closing',
];

export const THEME_NAMES = ['ink', 'dusk', 'paper'];

const LIMITS = {
  title: 80,
  subtitle: 180,
  eyebrow: 40,
  bullets: 6,
  bulletText: 160,
  cards: 4,
  cardTitle: 40,
  cardBody: 220,
  stats: 4,
  statValue: 20,
  statLabel: 40,
  columns: 6,
  rows: 8,
  cell: 48,
  categories: 8,
  series: 3,
  insight: 220,
  quote: 300,
  attribution: 80,
  notes: 900,
};

const CJK_PUNCT = /^[、。，；：！？）》」』】…—·]+$/;

function text(value, max) {
  if (value == null) return '';
  const s = String(value).replace(/\u0000/g, '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max - 1).join('').trimEnd() + '…' : s;
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function num(value, fallback = 0) {
  const n = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
}

/* 去掉模型自己加的 "1." "-" "·" 前缀，渲染器统一画序号 */
function stripBulletPrefix(s) {
  return s.replace(/^\s*(?:[-*·•‣▪]|\d{1,2}[.、)）]|[（(]\d{1,2}[)）])\s*/, '');
}

function inferLayout(slide, index, total) {
  const s = slide && typeof slide === 'object' ? slide : {};
  if (Array.isArray(s.columns) && Array.isArray(s.rows)) return 'table';
  if (Array.isArray(s.series) && s.series.length) return 'chart';
  if (Array.isArray(s.stats) && s.stats.length) return 'stats';
  if (Array.isArray(s.cards) && s.cards.length) return 'cards';
  if (Array.isArray(s.bullets) && s.bullets.length) return 'bullets';
  if (s.attribution && s.text) return 'quote';
  if (index === 0) return 'cover';
  if (index === total - 1) return 'closing';
  return 'bullets';
}

function normalizeCover(s) {
  const title = text(s.title, LIMITS.title);
  if (!title) return null;
  return {
    layout: 'cover',
    eyebrow: text(s.eyebrow || s.kicker, LIMITS.eyebrow),
    title,
    subtitle: text(s.subtitle || s.description, LIMITS.subtitle),
    notes: '',
  };
}

function normalizeSection(s) {
  const title = text(s.title, LIMITS.title);
  if (!title) return null;
  return {
    layout: 'section',
    index: text(s.index || s.number, 8),
    title,
    subtitle: text(s.subtitle || s.description, LIMITS.subtitle),
    notes: '',
  };
}

function normalizeBullets(s) {
  const title = text(s.title, LIMITS.title);
  let bullets = list(s.bullets).map((b) => {
    if (b && typeof b === 'object') {
      return text([b.title || b.heading || '', b.body || b.text || ''].filter(Boolean).join('：'), LIMITS.bulletText);
    }
    return text(stripBulletPrefix(String(b == null ? '' : b)), LIMITS.bulletText);
  }).filter(Boolean).slice(0, LIMITS.bullets);
  if (!bullets.length) return null;
  return {
    layout: 'bullets',
    title: title || '',
    subtitle: text(s.subtitle, LIMITS.subtitle),
    bullets,
    notes: '',
  };
}

function normalizeCards(s) {
  const title = text(s.title, LIMITS.title);
  const cards = list(s.cards).map((c) => {
    if (!c || typeof c !== 'object') {
      const t = text(c, LIMITS.cardTitle);
      return t ? { title: t, body: '' } : null;
    }
    return {
      title: text(c.title || c.heading || c.name, LIMITS.cardTitle),
      body: text(c.body || c.text || c.description, LIMITS.cardBody),
    };
  }).filter((c) => c && (c.title || c.body)).slice(0, LIMITS.cards);
  if (!cards.length) return null;
  return {
    layout: 'cards',
    title: title || '',
    subtitle: text(s.subtitle, LIMITS.subtitle),
    cards,
    notes: '',
  };
}

function normalizeStats(s) {
  const title = text(s.title, LIMITS.title);
  const stats = list(s.stats).map((st) => {
    if (!st || typeof st !== 'object') return null;
    const value = text(st.value != null ? st.value : st.number, LIMITS.statValue);
    const label = text(st.label || st.name || st.unit, LIMITS.statLabel);
    return value || label ? { value: value || '—', label } : null;
  }).filter(Boolean).slice(0, LIMITS.stats);
  if (!stats.length) return null;
  return {
    layout: 'stats',
    title: title || '',
    subtitle: text(s.subtitle, LIMITS.subtitle),
    stats,
    insight: text(s.insight || s.note, LIMITS.insight),
    notes: '',
  };
}

function normalizeTable(s) {
  const title = text(s.title, LIMITS.title);
  const columns = list(s.columns).map((c) => text(c, LIMITS.cell)).slice(0, LIMITS.columns);
  const rows = list(s.rows)
    .map((r) => list(r).map((c) => text(c, LIMITS.cell)).slice(0, columns.length))
    .filter((r) => r.some(Boolean))
    .slice(0, LIMITS.rows);
  if (columns.length < 2 || !rows.length) return null;
  for (const row of rows) {
    while (row.length < columns.length) row.push('');
  }
  return {
    layout: 'table',
    title: title || '',
    subtitle: text(s.subtitle, LIMITS.subtitle),
    columns,
    rows,
    notes: '',
  };
}

function normalizeChart(s) {
  const title = text(s.title, LIMITS.title);
  const rawType = String(s.chartType || s.chart_type || s.type || 'column').toLowerCase();
  const type = rawType === 'bar' || rawType === 'column' ? 'column'
    : rawType === 'line' ? 'line'
      : rawType === 'pie' ? 'pie' : 'column';
  const categories = list(s.categories || s.labels).map((c) => text(c, 20)).slice(0, LIMITS.categories);
  const series = list(s.series).map((se) => {
    if (!se || typeof se !== 'object') return null;
    const name = text(se.name, 30) || '系列';
    const source = list(se.values || se.data);
    const values = source.slice(0, categories.length).map((v) => num(v, 0));
    while (values.length < categories.length) values.push(0);
    return { name, values };
  }).filter(Boolean).slice(0, LIMITS.series);
  if (categories.length < 2 || !series.length) return null;
  return {
    layout: 'chart',
    chartType: type,
    title: title || '',
    subtitle: text(s.subtitle, LIMITS.subtitle),
    categories,
    series,
    insight: text(s.insight || s.note, LIMITS.insight),
    notes: '',
  };
}

function normalizeQuote(s) {
  const quote = text(s.text || s.quote, LIMITS.quote);
  if (!quote) return null;
  return {
    layout: 'quote',
    text: quote,
    attribution: text(s.attribution || s.author || s.source, LIMITS.attribution),
    notes: '',
  };
}

function normalizeClosing(s) {
  const title = text(s.title, LIMITS.title);
  const subtitle = text(s.subtitle || s.description, LIMITS.subtitle);
  if (!title && !subtitle) return null;
  return {
    layout: 'closing',
    title: title || '谢谢',
    subtitle,
    notes: '',
  };
}

const NORMALIZERS = {
  cover: normalizeCover,
  section: normalizeSection,
  bullets: normalizeBullets,
  cards: normalizeCards,
  stats: normalizeStats,
  table: normalizeTable,
  chart: normalizeChart,
  quote: normalizeQuote,
  closing: normalizeClosing,
};

export function normalizeSlide(raw, index, total) {
  const s = raw && typeof raw === 'object' ? raw : {};
  let layout = String(s.layout || '').toLowerCase();
  if (!NORMALIZERS[layout]) layout = inferLayout(s, index, total);
  const slide = NORMALIZERS[layout](s);
  if (!slide) return null;
  slide.notes = text(s.notes || s.speaker_notes, LIMITS.notes);
  return slide;
}

/* 模型偶尔把整份 deck 包在 { deck: ... } / { presentation: ... } 里 */
function unwrap(raw) {
  if (!raw || typeof raw !== 'object') return {};
  for (const key of ['deck', 'presentation', 'ppt']) {
    if (raw[key] && typeof raw[key] === 'object' && Array.isArray(raw[key].slides)) return raw[key];
  }
  return raw;
}

export function normalizeDeck(raw, opts = {}) {
  const src = unwrap(raw);
  const topic = text(opts.topic || src.topic, LIMITS.title);
  const slidesIn = list(src.slides);
  if (!slidesIn.length) throw new Error('AI 返回的内容里没有 slides 数组');

  let slides = slidesIn
    .slice(0, 20)
    .map((s, i) => normalizeSlide(s, i, slidesIn.length))
    .filter(Boolean);
  if (!slides.length) throw new Error('AI 返回的页面都不含可排版内容');

  const deckTitle = text(src.title, LIMITS.title) || slides.find((s) => s.title)?.title || topic || '未命名演示';
  const deckSubtitle = text(src.subtitle, LIMITS.subtitle);

  if (slides[0].layout !== 'cover') {
    slides.unshift({
      layout: 'cover',
      eyebrow: text(opts.audience, LIMITS.eyebrow),
      title: deckTitle,
      subtitle: deckSubtitle || topic,
      notes: '',
    });
  }
  if (slides[slides.length - 1].layout !== 'closing') {
    slides.push({
      layout: 'closing',
      title: '谢谢',
      subtitle: text(opts.topic, LIMITS.subtitle),
      notes: '',
    });
  }
  slides = slides.slice(0, 24);

  return {
    title: deckTitle,
    subtitle: deckSubtitle,
    theme: THEME_NAMES.includes(opts.theme) ? opts.theme : 'ink',
    slides,
  };
}

/* ── AI 提示词 ────────────────────────────────────────────────────────── */

const LAYOUT_HELP = `
可用版式（layout）与字段：
1. cover   封面：{eyebrow, title, subtitle}
2. section 章节页：{index, title, subtitle}
3. bullets 要点页：{title, subtitle, bullets: [string, 3-5 条]}
4. cards   并列卡片：{title, subtitle, cards: [{title, body}, 2-4 张]}
5. stats   关键数字：{title, subtitle, stats: [{value, label}, 2-4 个], insight}
6. table   对比表格：{title, subtitle, columns: [4-6 个表头], rows: [[...], 3-7 行]}
7. chart   数据图表：{title, subtitle, chartType: "column"|"line"|"pie", categories: [4-7 个], series: [{name, values: [数字]}], insight}
8. quote   引用页：{text, attribution}
9. closing 结尾页：{title, subtitle}`;

export function buildMessages(input = {}) {
  const topic = text(input.topic, 400);
  if (!topic) throw new Error('主题不能为空');
  const audience = text(input.audience, 120) || '通用商务听众';
  const count = Math.min(18, Math.max(3, Math.round(num(input.slides, 10))));
  const tone = text(input.tone, 60) || '专业、克制、有说服力';
  const language = text(input.language, 40) || '简体中文';

  const system = [
    '你是资深演示设计师兼信息架构师。你要把用户给的主题写成一份可以直接放映的演示大纲。',
    '只输出一个合法 JSON 对象，不要 Markdown 代码块，不要解释文字。',
    '',
    'JSON 结构：',
    '{',
    '  "title": "整份演示的标题（≤ 30 字）",',
    '  "subtitle": "一句话副标题（可空）",',
    '  "slides": [ { "layout": "cover", ... }, ... ]',
    '}',
    '',
    LAYOUT_HELP,
    '',
    '每一页都可以额外带 "notes"：给演讲者的口播稿，40-120 字，口语化，不要复述页面上的字。',
    '',
    '硬性要求：',
    `- 总页数必须正好是 ${count} 页（含封面与结尾）。`,
    '- 第一页必须是 cover，最后一页必须是 closing，中间根据内容选择最合适的版式，避免连续三页同一版式。',
    '- 所有文字使用' + language + '；语气：' + tone + '。',
    '- 内容必须具体：写真实可讲的论点、数字与结论，禁止出现「此处填写」「XXX」「待补充」这类占位符。',
    '- 同一份演示里的数字要前后自洽；没有可靠数据时，用合理的示例值并在 insight 里说明口径。',
    '- table 的单元格 ≤ 18 字；chart 的数值必须是数字（不是字符串），categories 与每个 series 的 values 等长。',
    '- stats 的 value 是短字符串（如 "38%"、"2.4×"、"¥1200 万"）。',
    '- 不要输出 Markdown 语法、HTML 或换行符转义（\\n）。',
  ].join('\n');

  const user = [
    `主题：${topic}`,
    `目标听众：${audience}`,
    `页数：${count}`,
    '请直接输出 JSON。',
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/* 从模型回复里挖出 JSON：容忍代码围栏、前后说明、BOM */
export function parseModelJson(content) {
  let s = String(content == null ? '' : content).replace(/^\uFEFF/, '').trim();
  if (!s) throw new Error('AI 返回了空内容');
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence && fence[1]) s = fence[1].trim();
  try {
    return JSON.parse(s);
  } catch { /* keep digging */ }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const body = s.slice(start, end + 1);
    try {
      return JSON.parse(body);
    } catch { /* fall through */ }
    try {
      return JSON.parse(body.replace(/,\s*([}\]])/g, '$1'));
    } catch { /* fall through */ }
  }
  throw new Error('AI 返回的内容不是合法 JSON');
}

export function slideSummary(slide) {
  const label = {
    cover: '封面', section: '章节', bullets: '要点', cards: '卡片',
    stats: '数字', table: '表格', chart: '图表', quote: '引用', closing: '结尾',
  }[slide.layout] || slide.layout;
  const title = slide.title || slide.text || (slide.cards && slide.cards[0] && slide.cards[0].title) || '';
  return `${label} · ${text(title, 24)}`;
}

export { LIMITS };
