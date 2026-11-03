/* ============================================================================
   server/core/native-objects.mjs — 让生成出来的稿子带**真表格 / 真图表**
   ----------------------------------------------------------------------------
   问题：ppt-master 的编译器能出原生表格与原生图表，但**没有人告诉生成方那件事
   怎么写**。合同 SVG 里，一个数据对象必须长这样：

       <g id="native-table-1" data-pptx-replace-with="table" data-pptx-bounds="…">
         …可见的兜底画法…
         <metadata type="application/json">{ …这才是对象本身… }</metadata>
       </g>

   之前的设计路线把 `native_objects` 关掉了（design.mjs 里写死 false），提示词
   也从不教模型写这个标记 —— 于是生成的稿子里表格页与图表页都只是**画出来的
   形状**，在 PowerPoint 里不可编辑。这正是「用原 ppt-master 生成原生 PPT」这条
   主线上最值钱、也最没用上的一段能力。

   为什么要由引擎注入，而不是让模型自己写 JSON：
     · 模型的 JSON 载荷容易少字段、少列、少系列，编译器直接拒（fail-closed）；
     · 数据本来就在**大纲**手里（模型第 1 阶段已经给过一次），第 2 阶段再让模型
       抄一遍，既多花 token 又多一个出错点；
     · 所以分工是：**模型决定版面（画在哪、多大、周围放什么），引擎保证原生性
       （把同一份数据换成真对象）**。

   采用 **JSON-first** 权威（`data-pptx-native-authority="json"`）：JSON 是权威，
   可见子图只是近似预览。这与仓库里既有的导出器（slides/src/svgexport.ts）同
   一套写法，也与 ppt-master 合同一致（见 vendor references/native-data-interface.md）。

   占位协议：模型在数据页画一个带约定 id 的槽位

       <g id="wizdeck-native-slot" data-pptx-bounds="120 260 1680 560"> … </g>

   引擎把它整组换成原生对象；模型没画槽位时按页型给一个默认框，并记账。
   ========================================================================== */

/** 槽位 id：模型用它标出「这一块要放真数据」。 */
export const SLOT_ID = 'wizdeck-native-slot'

const SVG_NS = 'http://www.w3.org/2000/svg'

/** XML 文本转义：metadata 里的 JSON 要经过它才是合法 XML。 */
function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const r2 = (v) => Math.round(Number(v) * 100) / 100

/** 色值统一大写：ppt-master 的检查器建议生成式 SVG 用大写 #RRGGBB。 */
function up(v) {
  const s = String(v ?? '')
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toUpperCase() : s
}

/** 调色板里的每个颜色值都大写。 */
function upPalette(p) {
  const out = {}
  for (const k of Object.keys(p || {})) {
    const v = p[k]
    out[k] = Array.isArray(v) ? v.map(up) : up(v)
  }
  return out
}

/** 属性串。 */
function attrs(obj) {
  let out = ''
  for (const k of Object.keys(obj)) {
    const v = obj[k]
    if (v === undefined || v === null || v === '') continue
    out += ` ${k}="${esc(String(v))}"`
  }
  return out
}

/* ── 槽位定位 ────────────────────────────────────────────────────────────── */

/**
 * 在 SVG 里找约定槽位。返回 {start, end, box, depth} 或 null。
 * start/end 是字符下标（end 不含），box 是 {x,y,w,h}，
 * depth 是槽位所在的外层组数（0 = 根级）。
 */
export function findSlot(svg) {
  const text = String(svg || '')
  const idAttr = `id="${SLOT_ID}"`
  const at = text.indexOf(idAttr)
  if (at < 0) return null
  /* 往回退到 '<'，拿到标签起点 */
  const tagStart = text.lastIndexOf('<', at)
  if (tagStart < 0) return null
  const open = text.slice(tagStart)
  if (!/^<g\b/i.test(open)) return null
  /* 槽位所在的外层组数：数它前面开着的 <g>。
     槽位必须在**根级** —— 契约里表格 / 图表 / 公式是根级的组，嵌在别的组里
     编译器认不出来（实测：那样注入之后包里没有 <a:tbl>）。 */
  let depth = 0
  const before = /<g\b[^>]*?(\/?)>|<\/g>/gi
  let b
  while ((b = before.exec(text)) && b.index < tagStart) {
    if (b[0] === '</g>') depth = Math.max(0, depth - 1)
    else if (!b[1]) depth += 1
  }
  /* 配对 </g>：从槽位自己开始数开合，遇到 0 就是它。
     扫描必须**从槽位开始** —— 从文档开头数的话，前面任何一组 <g>…</g> 都会让
     深度先归零，于是拿到的框是别人的（实测踩过：槽位没被认出来，框却取到了
     页眉那一组）。 */
  let d = 0
  const re = /<g\b[^>]*?(\/?)>|<\/g>/gi
  re.lastIndex = tagStart
  let m
  while ((m = re.exec(text))) {
    const tok = m[0]
    if (tok === '</g>') {
      d -= 1
      if (d === 0) {
        const box = boundsOf(text.slice(tagStart, m.index))
        if (!box) return null
        return { start: tagStart, end: m.index + tok.length, box, depth }
      }
      continue
    }
    if (m[1]) continue                 /* 自闭合 <g/> 不进深度 */
    d += 1
  }
  return null
}

/** 从一段标签串里取 data-pptx-bounds；取不到就按 rect 的 x/y/width/height 推。 */
export function boundsOf(fragment) {
  const text = String(fragment || '')
  const b = /data-pptx-bounds\s*=\s*"(-?[\d.]+)\s+(-?[\d.]+)\s+([\d.]+)\s+([\d.]+)"/.exec(text)
  if (b) return { x: +b[1], y: +b[2], w: +b[3], h: +b[4] }
  const r = /<rect\b[^>]*\bx\s*=\s*"(-?[\d.]+)"[^>]*\by\s*=\s*"(-?[\d.]+)"[^>]*\bwidth\s*=\s*"([\d.]+)"[^>]*\bheight\s*=\s*"([\d.]+)"/.exec(text)
  if (r) return { x: +r[1], y: +r[2], w: +r[3], h: +r[4] }
  return null
}

/* ── 载荷构造 ────────────────────────────────────────────────────────────── */

/**
 * 把引擎自己算出来的字号落到锁的阶梯上。
 *
 * 为什么必须：上游终检按「**未声明的重复字号**」判违规（同一字号第 3 次出现即拒），
 * 而原生对象的兜底文字 / 轴标签是按框高算的 —— 实测算出 84px，七页就是 7 次，
 * 整份稿子的导出闸门被这一条关死。取「不超过算出值的最大那一档」，宁小不溢。
 */
export function snapToScale(px, sizes) {
  const n = Math.round(Number(px) || 0)
  const list = (sizes || []).map((s) => Math.round(Number(s) || 0)).filter((s) => s > 0)
  if (!list.length) return n
  const under = list.filter((s) => s <= n)
  return under.length ? Math.max(...under) : Math.min(...list)
}

/**
 * 列宽分配：按每列最长内容给权重，再把框宽**精确摊满**。
 *
 * 两处坑都是真实一稿的渲染图上看到的：
 *   · 旧写法把余数全补给最后一列 → 最后一列被挤成 24px，整列内容溢出裁切；
 *   · 各列分别向上取整 → 总宽超过框宽，PowerPoint 直接切掉右边那一截。
 * 这里用最大余数法：总宽恒等于框宽；最小列宽只在放得下时才保证。
 */
export function tableColumnWidths({ columns, rows, boxW, min = 24 }) {
  const cols = (columns || []).map((c) => String(c ?? '').trim()).filter(Boolean)
  const n = cols.length
  if (!n) return []
  const cellText = (v) => (v && typeof v === 'object' ? String(v.text ?? '') : String(v ?? ''))
  const body = (rows || []).map((r) => (Array.isArray(r) ? r : []))
  const weights = cols.map((c, i) => {
    const inBody = body.reduce((m, r) => Math.max(m, cellText(r[i]).trim().length), 0)
    return Math.max(1, Math.min(28, Math.max(c.length, inBody)))
  })
  const total = weights.reduce((a, b) => a + b, 0)
  const width = Math.max(n, Math.round(Number(boxW) || 0))
  const floorW = Math.min(min, Math.floor(width / n))
  const exact = weights.map((w) => (w / total) * width)
  const widths = exact.map((x) => Math.max(floorW, Math.floor(x)))
  let left = width - widths.reduce((a, b) => a + b, 0)
  const order = exact.map((x, i) => ({ i, frac: x - Math.floor(x) })).sort((a, b) => b.frac - a.frac)
  for (let k = 0; left > 0; k = (k + 1) % n, left--) widths[order[k].i] += 1
  while (left < 0) {
    const j = widths.indexOf(Math.max(...widths))
    if (j < 0 || widths[j] <= floorW) break
    widths[j] -= 1
    left += 1
  }
  return widths
}

/** #RRGGBB 的相对亮度（redmean 太贵，这里只要一个能分深浅的数）。 */
function luminance(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim())
  if (!m) return 1
  const n = parseInt(m[1], 16)
  const r = (n >> 16) & 255; const g = (n >> 8) & 255; const b = n & 255
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
}

/**
 * 表头字色跟着表头底色走。
 * 实测一稿：底色 #16273E（深藏青）配字色 #1E293B（深墨）—— 表头整行看不见。
 * 契约给的 preferred 只在对比度够的时候采纳，否则翻成浅字。
 */
export function headerTextColor(fill, preferred, light = '#FFFFFF') {
  const dark = luminance(fill) < 0.45
  if (!dark) return preferred || '#1E293B'
  return luminance(preferred) < 0.6 ? light : preferred
}

/** 表格：ppt-master 的 semantic-table.v2。 */
export function tablePayload({ columns, rows, box, palette, fontFamily, name, sizes }) {
  const cols = (columns || []).map((c) => String(c ?? '').trim()).filter(Boolean)
  const body = (rows || [])
    .map((r) => (Array.isArray(r) ? r : []).map((c) => String(c ?? '').trim()))
    .filter((r) => r.length === cols.length && r.some(Boolean))
  const widths = tableColumnWidths({ columns: cols, rows: body, boxW: box.w })
  const p = palette || {}
  /* 数值列右对齐（上游 native-data.md 的建议：数字列用 cell 对象 + align:"r"，
     `text-anchor="end"` 带不过去）。这里按「这一列的正文看起来全是数字」判定。 */
  const numericCol = cols.map((_, i) => body.length > 0 && body.every((r) => /^[+-]?[\d.,%]+$/.test(String(r[i] ?? '').trim())))
  const cellOf = (text, i) => (numericCol[i] ? { text, align: 'r' } : text)
  return {
    schema: 'ppt-master.semantic-table.v2',
    x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h),
    name: name || 'native-table',
    header_rows: 1,
    column_widths: widths,
    columns: cols,
    rows: body.map((r) => r.map((c, i) => cellOf(c, i))),
    style: {
      font_family: fontFamily || 'Microsoft YaHei',
      font_size: snapToScale(Math.max(12, Math.round((box.h || 300) / Math.max(4, body.length + 1) * 0.62)), sizes),
      band_row: true,
      border_color: p.border || '#D7DEE8',
      border_width: 1,
      /* 表头底色 / 表头字色 / 正文字色：上游的表格样式白名单里有这三个字段，
         不给的话表头会跟正文一样白。 */
      header_fill: p.headerBg || '#EEF2F7',
      header_text: headerTextColor(p.headerBg || '#EEF2F7', p.headerText || p.text || '#1E293B'),
      body_text: p.text || '#1E293B',
    },
  }
}

/** 图表：ppt-master 的 chart 载荷。 */
export function chartPayload({ type, categories, series, box, palette, title, fontFamily, name, sizes }) {
  const cats = (categories || []).map((c) => String(c ?? '').trim()).filter(Boolean)
  const s = (series || [])
    .map((x) => ({
      name: String((x && x.name) || '').trim() || '系列',
      values: ((x && x.values) || []).map((v) => (Number.isFinite(Number(v)) ? Number(v) : 0)),
    }))
    .filter((x) => x.values.length)
  const p = palette || {}
  const colors = (p.series && p.series.length ? p.series : ['#2F80ED', '#F2994A', '#27AE60', '#E05A64'])
  return {
    x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h),
    name: name || 'native-chart',
    type: type || 'column',
    title: title || '',
    categories: cats,
    series: s,
    style: {
      colors: colors.slice(0, Math.max(1, s.length)),
      font_family: fontFamily || 'Microsoft YaHei',
      axis_font_size: snapToScale(Math.max(11, Math.round((box.h || 300) * 0.045)), sizes),
      chart_area_fill: 'none',
      plot_area_fill: 'none',
      text_color: p.text || '#1E293B',
      axis_color: p.grid || '#D7DEE8',
      grid_color: p.grid || '#D7DEE8',
    },
  }
}

/* ── 可见兜底（不是原生时页面仍然好看） ────────────────────────────────── */

function tableFallback(meta, palette) {
  const p = palette || {}
  const cols = meta.columns.length
  const rows = meta.rows.length + 1
  if (!cols) return ''
  const cw = meta.width / cols
  const rh = meta.height / Math.max(1, rows)
  const out = []
  out.push(`<rect${attrs({ x: r2(meta.x), y: r2(meta.y), width: r2(meta.width), height: r2(meta.height), fill: p.surface || '#FFFFFF' })}/>`)
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const text = r === 0 ? meta.columns[c] : (meta.rows[r - 1] || [])[c]
      const fill = r === 0 ? (p.headerBg || '#EEF2F7') : (p.surface || '#FFFFFF')
      out.push(`<rect${attrs({
        x: r2(meta.x + c * cw), y: r2(meta.y + r * rh), width: r2(cw), height: r2(rh),
        fill, stroke: p.border || '#D7DEE8', 'stroke-width': 1,
      })}/>`)
      if (text) {
        out.push(`<text${attrs({
          x: r2(meta.x + c * cw + 10), y: r2(meta.y + r * rh + rh / 2 + meta.style.font_size * 0.35),
          'font-size': meta.style.font_size, fill: r === 0 ? (meta.style.header_text || '#1E293B') : (meta.style.body_text || '#1E293B'),
          'font-weight': r === 0 ? 700 : 400,
        })}>${esc(text)}</text>`)
      }
    }
  }
  return out.join('')
}

function chartFallback(meta, palette) {
  const p = palette || {}
  const colors = (meta.style && meta.style.colors) || ['#2F80ED']
  const values = meta.series.flatMap((s) => s.values)
  const max = Math.max(1, ...values)
  const pad = 28
  const w = Math.max(10, meta.width - pad * 2)
  const h = Math.max(10, meta.height - pad * 2)
  const n = Math.max(1, (meta.categories || []).length)
  const out = [`<rect${attrs({ x: r2(meta.x), y: r2(meta.y), width: r2(meta.width), height: r2(meta.height), fill: p.surface || '#FFFFFF' })}/>`]
  if (meta.type === 'line') {
    meta.series.forEach((s, si) => {
      const d = s.values.map((v, i) => {
        const x = meta.x + pad + (w / Math.max(1, n - 1)) * i
        const y = meta.y + pad + h - (v / max) * h
        return `${i ? 'L' : 'M'}${r2(x)},${r2(y)}`
      }).join(' ')
      out.push(`<path${attrs({ d, fill: 'none', stroke: colors[si % colors.length], 'stroke-width': 3 })}/>`)
    })
    return out.join('')
  }
  if (meta.type === 'pie') {
    out.push(`<ellipse${attrs({
      cx: r2(meta.x + meta.width / 2), cy: r2(meta.y + meta.height / 2),
      rx: r2(h / 2), ry: r2(h / 2), fill: colors[0] || '#DBE4F3',
    })}/>`)
    return out.join('')
  }
  const bw = (w / n) / Math.max(1, meta.series.length) * 0.68
  meta.series.forEach((s, si) => {
    s.values.forEach((v, i) => {
      const x = meta.x + pad + (w / n) * i + ((w / n) * (si + 0.16)) / Math.max(1, meta.series.length)
      const bh = (v / max) * h
      out.push(`<rect${attrs({
        x: r2(x), y: r2(meta.y + pad + h - bh), width: r2(bw), height: r2(bh),
        fill: colors[si % colors.length],
      })}/>`)
    })
  })
  return out.join('')
}

/* ── 注入 ────────────────────────────────────────────────────────────────── */

/** 默认框：模型没画槽位时用。 */
function defaultBox(kind, size) {
  const w = size.width || 1920
  const h = size.height || 1080
  const top = Math.round(h * 0.24)
  const left = Math.round(w * 0.06)
  return { x: left, y: top, w: w - left * 2, h: Math.round(h * 0.52) }
}

/**
 * 把一页 SVG 里的数据槽位换成原生对象。
 *
 * @param {string} svg 一页的 SVG
 * @param {{kind: 'table'|'chart', data: object, size: {width,height}, palette?: object,
 *          fontFamily?: string, pageIndex?: number, key?: string}} opts
 * @returns {{svg: string, injected: object[], warnings: string[]}}
 */
export function injectNativeObjects(svg, opts) {
  const warnings = []
  const injected = []
  const kind = String(opts.kind || '')
  if (kind !== 'table' && kind !== 'chart') {
    return { svg: String(svg || ''), injected, warnings }
  }
  const size = { width: 1920, height: 1080, ...(opts.size || {}) }
  const palette = upPalette(opts.palette || {})
  const page = Math.max(1, Number(opts.pageIndex) || 1)
  /* 上游的规矩：Native-ready 的 key **就是** 标记组的 id 与 metadata 的 name
     （native-data-interface.md）。规划期把 key 定好，这里照用，别临时生成。 */
  const id = String(opts.key || `native-${kind}-${page}`)

  /* 数据不够就**不注入**：宁可不原生，也不要一个空的真表格。 */
  let meta = null
  if (kind === 'table') {
    const d = opts.data || {}
    const columns = d.columns || []
    const rows = d.rows || []
    if (columns.length < 2 || !rows.length) {
      warnings.push('这一页的表格数据不够，保留画出来的表格（没有换成原生表格）')
      return { svg: String(svg || ''), injected, warnings }
    }
    meta = tablePayload({ columns, rows, box: { x: 0, y: 0, w: 100, h: 100 }, palette, fontFamily: opts.fontFamily, sizes: opts.sizes })
  } else {
    const d = opts.data || {}
    const categories = d.categories || []
    const series = d.series || []
    if (categories.length < 2 || !series.length) {
      warnings.push('这一页的图表数据不够，保留画出来的图表（没有换成原生图表）')
      return { svg: String(svg || ''), injected, warnings }
    }
    meta = chartPayload({
      type: d.type || 'column', categories, series,
      box: { x: 0, y: 0, w: 100, h: 100 }, palette, title: d.title || '', fontFamily: opts.fontFamily, sizes: opts.sizes,
    })
  }

  const slot = findSlot(svg)
  const box = slot ? slot.box : defaultBox(kind, size)
  if (!slot) {
    warnings.push('这一页没有画数据槽位，原生对象放在了默认位置')
  }
  /* 载荷里的坐标要跟真实框一致。 */
  meta.x = r2(box.x); meta.y = r2(box.y)
  meta.width = r2(box.w); meta.height = r2(box.h)
  meta.name = id
  if (kind === 'table') {
    /* 列宽按**真实框宽 + 真实内容**重算：载荷是在占位框（100×100）上造的，
       拿占位宽度等比缩放会把最窄那一列挤成下限，右边整列被裁（实测踩过）。 */
    meta.column_widths = tableColumnWidths({ columns: meta.columns, rows: meta.rows, boxW: box.w })
  } else {
    meta.style.axis_font_size = snapToScale(Math.max(11, Math.round(box.h * 0.045)), opts.sizes)
  }

  const fallback = kind === 'table' ? tableFallback(meta, palette) : chartFallback(meta, palette)
  const group =
    `<g${attrs({
      id,
      'data-pptx-bounds': `${r2(box.x)} ${r2(box.y)} ${r2(box.w)} ${r2(box.h)}`,
      'data-pptx-replace-with': kind,
      'data-pptx-native-authority': 'json',
    })}>${fallback}<metadata type="application/json">${esc(JSON.stringify(meta))}</metadata></g>`

  let out = String(svg || '')
  if (slot && slot.depth === 0) {
    out = out.slice(0, slot.start) + group + out.slice(slot.end)
  } else {
    /* 槽位没画，或画在了别的组里（编译器只认根级的语义组）：
       把原生对象放到根级最后 —— 宁可层级变了，也不能丢掉原生对象。 */
    if (slot) {
      out = out.slice(0, slot.start) + out.slice(slot.end)
      warnings.push('数据区画在了别的组里，原生对象已移到页面根级')
    } else {
      warnings.push('这一页没有画数据槽位，原生对象放在了默认位置')
    }
    const at = out.lastIndexOf('</svg>')
    out = at < 0 ? out + group : out.slice(0, at) + group + out.slice(at)
  }
  injected.push({ kind, id, box, rows: kind === 'table' ? meta.rows.length : meta.series.length })
  return { svg: out, injected, warnings }
}

/* ── 审计 ────────────────────────────────────────────────────────────────── */

/**
 * 看一页里有哪些原生对象、载荷完不完整。
 * 「完整」= 编译器不会拒：表格有表头与数据行、图表有分类与系列、坐标齐。
 */
export function auditNativeObjects(svg) {
  const text = String(svg || '')
  const out = { objects: [], errors: [], warnings: [] }
  const re = /<g\b([^>]*data-pptx-replace-with="([^"]+)"[^>]*)>([\s\S]*?)<\/g>/g
  let m
  while ((m = re.exec(text))) {
    const attrsText = m[1]
    const kind = m[2]
    const body = m[3]
    const id = (/id="([^"]+)"/.exec(attrsText) || [])[1] || ''
    const b = boundsOf(attrsText)
    const metaMatch = /<metadata type="application\/json">([\s\S]*?)<\/metadata>/.exec(body)
    let meta = null
    if (metaMatch) {
      try { meta = JSON.parse(metaMatch[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')) }
      catch { out.errors.push(`${id || kind}：元数据不是合法 JSON`) }
    }
    const item = { id, kind, bounds: b, hasMeta: !!meta }
    if (!meta) {
      out.errors.push(`${id || kind}：缺少 JSON 元数据`)
    } else {
      if (!Number.isFinite(meta.x) || !Number.isFinite(meta.y) || !Number.isFinite(meta.width) || !Number.isFinite(meta.height)) {
        out.errors.push(`${id || kind}：缺少完整坐标（x/y/width/height）`)
      }
      if (kind === 'table') {
        const cols = (meta.columns || []).length
        const rows = (meta.rows || []).length
        if (cols < 2) out.errors.push(`${id}：表格列数不足`)
        if (rows < 1) out.errors.push(`${id}：表格没有数据行`)
        if (meta.schema !== 'ppt-master.semantic-table.v2') out.errors.push(`${id}：表格 schema 不对`)
        item.columns = cols
        item.rows = rows
      } else if (kind === 'chart') {
        const cats = (meta.categories || []).length
        const ss = (meta.series || []).length
        if (cats < 2) out.errors.push(`${id}：图表分类不足`)
        if (ss < 1) out.errors.push(`${id}：图表没有系列`)
        for (const s of meta.series || []) {
          if ((s.values || []).length !== (meta.categories || []).length) {
            out.errors.push(`${id}：系列「${s.name}」的值与分类数量不等`)
          }
        }
        item.categories = cats
        item.series = ss
      }
    }
    out.objects.push(item)
  }
  return out
}

/** 造一个空的槽位（给提示词与测试用）。 */
export function slotXml(box, label) {
  return `<g id="${SLOT_ID}"${attrs({
    'data-pptx-bounds': `${r2(box.x)} ${r2(box.y)} ${r2(box.w)} ${r2(box.h)}`,
  })}>` +
    `<rect${attrs({
      x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h),
      fill: '#F4F7FB', stroke: '#9AA3AD', 'stroke-width': 1, 'stroke-dasharray': '10 8',
    })}/>` +
    (label ? `<text${attrs({ x: r2(box.x + 16), y: r2(box.y + 34), 'font-size': 22, fill: '#5A6B82' })}>${esc(label)}</text>` : '') +
    `</g>`
}

export { SVG_NS }
