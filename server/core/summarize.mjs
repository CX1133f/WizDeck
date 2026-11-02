/* ============================================================================
   server/core/summarize.mjs — 第 1 阶段：材料 → 摘要 + 页级大纲
   ----------------------------------------------------------------------------
   为什么单独一阶段，而不是让模型一次写出整份稿：
     · 长材料直接生成整份 JSON，模型会把注意力花在排版上，材料里的后半段被
       丢掉，而且用户看不到「它到底理解了什么」；
     · 大纲是一份**人能读、能改**的东西。改一页的标题比重新生成一份稿便宜得
       多，这也是「自动总结」这个能力真正的价值所在；
     · 第 2 阶段拿到的是结构化大纲，页数、页型、每页要点都已确定，模型只剩
       「把这一页写满」这一件事，输出更稳、也更省 token。

   这一层的输出仍然是外部输入（模型写的），所以 normalizeOutline() 会按词表
   裁剪：不认识的页型改成要点页、没标题的页丢掉、超出页数的截断 —— 全部记
   warning 回去，绝不静默改。
   ========================================================================== */
import { KINDS, isKnownKind } from './build-deck.mjs'
import { materialShape } from './material.mjs'

export const MAX_OUTLINE_PAGES = 30
export const MIN_OUTLINE_PAGES = 3

/** 第 1 阶段的系统提示词。词表与 build-deck.mjs 同源（KINDS）。 */
export function outlineSystemPrompt() {
  return [
    '你是一位演示文稿的内容编辑。你的任务分两步：先把材料读懂并总结，再为这份',
    '总结规划每一页讲什么。你不写版式、不写坐标、不写颜色 —— 那是排版引擎的事。',
    '',
    '## 输出',
    '只输出一个 JSON 对象。不要解释，不要 markdown 代码围栏，不要第二个对象。',
    '',
    '{',
    '  "title": "整套演示的标题（一行放得下）",',
    '  "summary": "对材料的总结，3-5 句，讲清它是什么、讲给谁、结论是什么",',
    '  "keyPoints": ["3-6 条最关键的结论，每条一句话"],',
    '  "outline": [',
    '    { "kind": "cover", "title": "封面标题", "points": [] },',
    '    { "kind": "bullets", "title": "这一页的标题", "points": ["要点一", "要点二"], "note": "可选：这一页的讲稿" },',
    '    { "kind": "table", "title": "对照表标题", "points": [],',
    '      "table": { "columns": ["列一","列二","列三"],',
    '                 "rows": [["甲","乙","丙"],["丁","戊","己"],["庚","辛","壬"]] } },',
    '    { "kind": "chart", "title": "图表标题", "points": [],',
    '      "chart": { "type": "column", "categories": ["一季度","二季度","三季度"],',
    '                 "series": [{ "name": "收入", "values": [120,148,173] }] } }',
    '  ]',
    '}',
    '',
    '## 页型（kind 只能取这十个）',
    'cover 封面 | section 章节过渡 | bullets 要点 | two-col 两栏对照 | cards 三张并列卡片',
    'stats 关键数字 | table 对比表格 | chart 数据图表 | quote 引用 | closing 结尾',
    '',
    '## 数据页要带数据',
    'table 页与 chart 页的内容**不在 points 里，而在数据里** —— points 留空数组：',
    '· table：columns 给 3-6 个表头，rows 给 3-7 行，每行与表头等长（字符串）。',
    '· chart：categories 给 3-8 个分类，series 给 1-3 个 {name, values}，',
    '  values 的长度必须与 categories 一样，值是数字。type 用 "column"（默认）、',
    '  "line" 或 "pie"。',
    '数据不够（列少于 3、行少于 3、分类少于 3）就别用这个页型，换成要点页 ——',
    '引擎会把撑不起来的表格/图表降级成要点，绝不会让半张表出现在稿子里。',
    '',
    '## 规划规则',
    '1. **先总结，再分页**。summary 必须真的概括材料，不是复述标题；outline 的每一页',
    '   都必须是 summary 里出现过的内容，不能引入材料里没有的东西。',
    '2. 页数按要求的数量给足，不要少给；第一页 cover，最后一页 closing。',
    '3. 页型要多变：相邻两页不要同一种页型；一份稿子至少用上四种页型。',
    '4. 数据页要克制：只有材料里**本身就有**一组可比数据时才用 stats / table /',
    '   chart。材料里没有数据就不要编 —— 宁可整篇没有表格，也不要造一张出来。',
    '   材料里的数字要原样保留，不要四舍五入成别的数。',
    '5. 每页 points 写 2-6 条，每条一句话、能在页面上放得下；不要写成段落。',
    '6. 标题短：一页的标题不超过 14 个中文字 / 5 个英文词。',
    '7. note 是可选的演讲备注，写给讲的人看，不是页面文字的复读。',
    '8. 语言跟材料一致；材料里没有明说语言时，跟主题的语言一致。',
  ].join('\n')
}

/** 第 1 阶段的用户提示词。材料在这里，密钥永远不会出现在这里。 */
export function outlineUserPrompt(input) {
  const { topic, material, pages, audience, tone, language, brief } = input
  const shape = materialShape(material)
  const lines = []
  if (material) {
    lines.push('## 材料', material, '')
    lines.push(`（材料约 ${shape.chars} 字、${shape.lines} 个非空行、${shape.numbers} 处数字。）`)
  } else {
    lines.push('## 材料', '（没有材料，只有一个主题。请按这个主题自己规划内容。）')
  }
  lines.push('')
  lines.push('## 要求')
  lines.push(`- 页数：${pages} 页（含封面与结尾）`)
  if (topic) lines.push(`- 主题：${topic}`)
  if (audience) lines.push(`- 目标听众：${audience}`)
  if (tone) lines.push(`- 语气：${tone}`)
  if (language) lines.push(`- 语言：${language}`)
  if (brief) lines.push(`- 补充要求：${brief}`)
  lines.push('')
  lines.push('先总结材料，再给大纲。只输出 JSON。')
  return lines.join('\n')
}

const clip = (v, n) => {
  const s = String(v == null ? '' : v).trim()
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}

/** 模型可能把条目写成字符串、对象或数组；统一成字符串数组。 */
function toPoints(v, max = 6, each = 160) {
  let arr = []
  if (Array.isArray(v)) arr = v
  else if (typeof v === 'string') arr = v.split(/\n|；|;|、/).map((s) => s.replace(/^[-*•\d.\s]+/, ''))
  else if (v && typeof v === 'object') arr = Object.values(v)
  return arr
    .map((x) => clip(typeof x === 'string' ? x : (x && (x.text || x.point || x.title)) || '', each))
    .filter(Boolean)
    .slice(0, max)
}

/* ── 数据页的数据（table / chart） ────────────────────────────────────────────
   为什么在大纲阶段就要数据：第 2 阶段（逐页写版面）只画**版面**，不写数据。
   数据在这里给一次，引擎就能把它换成 PowerPoint 的真表格 / 真图表 ——
   模型只负责决定「这块放哪、多大、周围配什么」，不负责手写 JSON 载荷。
   门槛与 build-deck.mjs 同源（3 列 / 3 行 / 3 分类），撑不起来的数据页降级成
   要点页，内容一行不丢。 */

const DATA_MAX = { columns: 6, rows: 7, categories: 8, series: 3 }
const DATA_MIN = { tableCols: 3, tableRows: 3, chartCats: 3 }

/** 表格数据：表头与数据行。行必须与表头等长，否则整行丢弃。 */
export function parseTableData(raw) {
  const t = raw && typeof raw === 'object' ? raw : {}
  const columns = (Array.isArray(t.columns) ? t.columns : [])
    .map((c) => clip(c, 48)).filter(Boolean).slice(0, DATA_MAX.columns)
  const rows = []
  for (const r of (Array.isArray(t.rows) ? t.rows : [])) {
    if (!Array.isArray(r)) continue
    const cells = r.map((c) => clip(c, 48))
    if (cells.length !== columns.length) continue
    if (!cells.some(Boolean)) continue
    rows.push(cells)
  }
  return { columns, rows: rows.slice(0, DATA_MAX.rows) }
}

/** 图表数据：分类与系列。values 的长度必须与分类一致。 */
export function parseChartData(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const wanted = String(c.type || c.chartType || '').toLowerCase()
  const type = ['column', 'bar', 'line', 'area', 'pie'].includes(wanted) ? wanted : 'column'
  const categories = (Array.isArray(c.categories) ? c.categories : [])
    .map((x) => clip(x, 40)).filter(Boolean).slice(0, DATA_MAX.categories)
  const series = []
  for (const s of (Array.isArray(c.series) ? c.series : []).slice(0, DATA_MAX.series)) {
    if (!s || typeof s !== 'object') continue
    const values = (Array.isArray(s.values) ? s.values : [])
      .map((v) => Number(v)).filter((v) => Number.isFinite(v))
      .slice(0, categories.length)
    if (values.length < 2) continue
    series.push({ name: clip(s.name, 40) || '系列', values })
  }
  return { type, categories, series }
}

/** 撑不起来的数据页 → 要点页：数据转成文字，内容不丢。 */
function degradeDataPage(kind, title, data) {
  const points = []
  if (kind === 'table' && data) {
    for (const row of data.rows) points.push(row.join(' · '))
  } else if (kind === 'chart' && data) {
    for (const s of data.series) points.push(`${s.name}：${s.values.join(' / ')}`)
  }
  return { kind: 'bullets', title, points: points.slice(0, 6) }
}

/**
 * 把模型给的大纲裁进词表。
 * 返回 { title, summary, keyPoints, outline, warnings }。
 */
export function normalizeOutline(raw, { pages = 9 } = {}) {
  const warnings = []
  let obj = raw
  for (const key of ['deck', 'presentation', 'ppt', 'result']) {
    if (obj && typeof obj === 'object' && obj[key] && typeof obj[key] === 'object') obj = obj[key]
  }
  const want = Math.max(MIN_OUTLINE_PAGES, Math.min(MAX_OUTLINE_PAGES, Number(pages) || 9))
  const raws = Array.isArray(obj && obj.outline) ? obj.outline : Array.isArray(obj && obj.slides) ? obj.slides : []
  if (!raws.length) {
    throw new Error('模型没有给出任何大纲页')
  }

  const summary = clip(obj.summary || obj.abstract || obj.overview, 1200)
  const title = clip(obj.title || obj.name, 120)
  const keyPoints = toPoints(obj.keyPoints || obj.keypoints || obj.points, 8, 160)

  const outline = []
  for (const item of raws) {
    if (!item || typeof item !== 'object') continue
    const rawKind = String(item.kind || item.type || item.layout || '').toLowerCase()
    const kind = isKnownKind(rawKind) ? rawKind : 'bullets'
    if (rawKind && rawKind !== kind) {
      warnings.push(`大纲里有一页的页型「${rawKind}」不在词表里，已按要点页处理`)
    }
    const pageTitle = clip(item.title || item.heading || item.topic || item.name, 60)
    const points = toPoints(item.points || item.bullets || item.items || item.content, 6)
    if (!pageTitle) {
      warnings.push('大纲里有一页没有标题，该页已丢弃')
      continue
    }
    /* 数据页：内容在数据里，points 本来就是空的 —— 不按「没要点」丢页。 */
    if (kind === 'table' || kind === 'chart') {
      const raw = item.table || item.chart || item.data || {}
      const data = kind === 'table' ? parseTableData(raw) : parseChartData(raw)
      const ok = kind === 'table'
        ? (data.columns.length >= DATA_MIN.tableCols && data.rows.length >= DATA_MIN.tableRows)
        : (data.categories.length >= DATA_MIN.chartCats && data.series.length >= 1)
      if (!ok) {
        const got = kind === 'table'
          ? `${data.columns.length} 列 × ${data.rows.length} 行`
          : `${data.categories.length} 个分类 / ${data.series.length} 个系列`
        warnings.push(`「${pageTitle}」的数据撑不起一张${kind === 'table' ? '表' : '图'}（${got}），已按要点页处理`)
        const degraded = degradeDataPage(kind, pageTitle, data)
        if (!degraded.points.length) continue          /* 一点内容都没有 → 丢页 */
        outline.push(degraded)
        continue
      }
      const page = kind === 'table'
        ? { kind, title: pageTitle, points: [], table: data }
        : { kind, title: pageTitle, points: [], chart: data }
      const note = clip(item.note || item.notes || item.speakerNotes, 600)
      if (note) page.note = note
      outline.push(page)
      continue
    }
    if (!points.length && !['cover', 'section', 'quote', 'closing'].includes(kind)) {
      warnings.push(`大纲页「${pageTitle}」没有要点，该页已丢弃`)
      continue
    }
    const page = { kind, title: pageTitle, points }
    const note = clip(item.note || item.notes || item.speakerNotes, 600)
    if (note) page.note = note
    outline.push(page)
  }

  if (!outline.length) throw new Error('大纲里没有任何可用的一页')

  /* 首尾页型：结构是硬要求（一份稿不能没有封面），缺了就补，并且说出来。 */
  if (outline[0].kind !== 'cover') {
    outline.unshift({ kind: 'cover', title: title || outline[0].title, points: [] })
    warnings.push('大纲缺封面，已按整套标题补了一页封面')
  }
  if (outline[outline.length - 1].kind !== 'closing') {
    outline.push({ kind: 'closing', title: title || '谢谢', points: [] })
    warnings.push('大纲缺结尾，已补了一页结尾')
  }

  if (outline.length > want) {
    /* 保留封面与结尾，从中间开始砍，砍掉的页要让人知道。 */
    const head = outline.slice(0, 1)
    const tail = outline.slice(-1)
    const middle = outline.slice(1, -1).slice(0, Math.max(0, want - 2))
    warnings.push(`大纲有 ${outline.length} 页，超过要求的 ${want} 页，后面的已丢弃`)
    outline.splice(0, outline.length, ...head, ...middle, ...tail)
  } else if (outline.length < want) {
    warnings.push(`要求 ${want} 页，大纲只有 ${outline.length} 页`)
  }

  return {
    title: title || outline[0].title,
    summary: summary || keyPoints.join('；'),
    keyPoints,
    outline,
    warnings,
  }
}

/** 没有材料、只有一个主题时，值得跑一轮总结吗？不值得就直接给骨架。 */
export function needsSummary(text) {
  return String(text || '').trim().length >= 400
}

/** 两阶段共用的 KINDS 再导出，前端可以据此渲染页型下拉框（值只有这一份）。 */
export { KINDS }
