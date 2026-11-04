/* ============================================================================
   server/core/theme.mjs — 设计契约：这份课件只准用这些值
   ----------------------------------------------------------------------------
   对应 ppt-master 的 spec_lock。区别在于时机：ppt-master 在**生成时**就把取值
   范围锁死，模型在系统内发挥；这里补的是同一件事 —— 生成前给出一份契约
   （色板 / 字号阶梯 / 每页页型），生成后审计并把越界值回喂给模型改写。

   为什么非做不可（实测，不是推演）：
     · 一份外部生成的 6 页课件用了 19 种颜色 / 16 档字号 —— 同一页的卡片顶边
       甚至有 2~3 种强调色，纯属随手写。
     · ppt-master 的样板是 12 种颜色 / 19 档字号，而且有 **71 个逻辑分组**、
       **20 条 custGeom**、**25 处矢量渐变**。后三项不是导出器的差异，是页面里
       本来就有 —— 它们来自「逐页手写的 SVG」。
   所以：契约锁住「用什么值」，页型与分组锁住「怎么摆」，两者都进提示词。
   ========================================================================== */

/**
 * 字体栈的 PPT 安全性。
 *
 * 为什么必须在规划期就管：上游检查器把「导出到 PPTX 后不安全的字面」判成**硬错**
 * （实测真实跑：`Font stack exports non-PPT-safe typeface(s) to PPTX (latin=Inter)`
 * —— 一整页 320 秒的生成因此重做，第二轮还是带着同一句错）。安全的名单是上游
 * `svg_to_pptx/drawingml/utils.py` 的 `PPT_SAFE_FONTS`，这里镜像其中常用的一部分：
 * 认不出的字面**换成 Arial**（宁可不个性，也不要让每一页都撞墙）。
 */
export const PPT_SAFE_FACES = new Set([
  'microsoft yahei', 'simhei', 'simsun', 'kaiti', 'fangsong', 'dengxian',
  'microsoft jhenghei', 'microsoft jhenghei ui', 'pmingliu', 'mingliu', 'heiti sc',
  'songti sc', 'stsong', 'pingfang sc', 'pingfang tc', 'pingfang hk', 'heiti tc',
  'songti tc', 'kaiti tc', 'yu gothic', 'yu gothic ui', 'yu mincho', 'meiryo',
  'meiryo ui', 'ms gothic', 'ms mincho', 'malgun gothic', 'gulim', 'dotum', 'batang',
  'nirmala ui', 'mangal', 'leelawadee ui', 'arial', 'arial black', 'calibri',
  'segoe ui', 'verdana', 'helvetica', 'helvetica neue', 'tahoma', 'trebuchet ms',
  'times new roman', 'times', 'georgia', 'cambria', 'palatino', 'garamond',
  'book antiqua', 'consolas', 'courier new', 'menlo', 'monaco', 'impact',
])
const GENERIC_KEYWORDS = new Set(['sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'system-ui'])
export const FONT_FALLBACK_FACE = 'Arial'

/** 引号里的字面名 → 规范小写。 */
const faceName = (raw) => String(raw || '').trim().replace(/^["']|["']$/g, '').toLowerCase()

/**
 * @param {string} stack CSS 风格的字体栈
 * @returns {{stack: string, replaced: string[]}} 换掉了哪些不安全字面
 */
export function safeFontStack(stack) {
  const replaced = []
  const parts = String(stack || '').split(',').map((s) => s.trim()).filter(Boolean)
  const out = []
  for (const part of parts) {
    const name = faceName(part)
    if (GENERIC_KEYWORDS.has(name) || PPT_SAFE_FACES.has(name)) {
      out.push(part)
      continue
    }
    replaced.push(name)
    if (!out.some((x) => faceName(x) === FONT_FALLBACK_FACE)) out.push(`"${FONT_FALLBACK_FACE}"`)
  }
  if (!out.length) out.push(`"${FONT_FALLBACK_FACE}"`, 'sans-serif')
  return { stack: out.join(', '), replaced }
}

/** 契约里允许几种颜色（背景 / 文字 / 主色 / 次要色 / 深面 / 暖橙强调）。 */
export const PALETTE_SIZE = 6
/** 契约里允许几档字号。 */
export const SCALE_SIZE = 5

/* ── 颜色工具（服务端没有 DOM 侧的 util，这里自带一份最小实现）─────────── */

const NAMED = {
  white: '#ffffff', black: '#000000', red: '#ff0000', green: '#008000',
  blue: '#0000ff', gray: '#808080', grey: '#808080', silver: '#c0c0c0',
  orange: '#ffa500', navy: '#000080', teal: '#008080', yellow: '#ffff00',
  purple: '#800080', pink: '#ffc0cb', brown: '#a52a2a', lime: '#00ff00',
  maroon: '#800000', olive: '#808000', aqua: '#00ffff', fuchsia: '#ff00ff',
}

/** → {r,g,b,a}；认不出来返回 null。 */
export function parseColor(input) {
  if (!input) return null
  const s = String(input).trim().toLowerCase()
  if (!s || s === 'none') return null
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
  if (NAMED[s]) return parseColor(NAMED[s])
  if (s[0] === '#') {
    let h = s.slice(1)
    if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('')
    if (h.length !== 6 && h.length !== 8) return null
    const n = parseInt(h.slice(0, 6), 16)
    if (Number.isNaN(n)) return null
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a }
  }
  const m = s.match(/^(?:rgb|rgba|hsl|hsla)\(([^)]*)\)$/)
  if (!m) return null
  const parts = m[1].split(/[,\s/]+/).filter((x) => x !== '')
  if (parts.length < 3) return null
  const ch = (v) => {
    v = String(v).trim()
    if (v.slice(-1) === '%') return Math.round((parseFloat(v) / 100) * 255)
    return parseInt(v, 10)
  }
  if (/^hsl/.test(s)) {
    const hh = parseFloat(parts[0]) / 360, ss = parseFloat(parts[1]) / 100, ll = parseFloat(parts[2]) / 100
    if ([hh, ss, ll].some((v) => Number.isNaN(v))) return null
    const aa = parts.length > 3 ? (String(parts[3]).endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3])) : 1
    return { ...hslToRgb(hh, ss, ll), a: Number.isNaN(aa) ? 1 : aa }
  }
  const r = ch(parts[0]), g = ch(parts[1]), b = ch(parts[2])
  if ([r, g, b].some((v) => Number.isNaN(v))) return null
  const al = parts.length > 3 ? (String(parts[3]).endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3])) : 1
  return { r: Math.max(0, Math.min(255, r)), g: Math.max(0, Math.min(255, g)), b: Math.max(0, Math.min(255, b)), a: Number.isNaN(al) ? 1 : al }
}

function hslToRgb(h, s, l) {
  const f = (n) => {
    const k = (n + h * 12) % 12
    const a = s * Math.min(l, 1 - l)
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))))
  }
  return { r: f(0), g: f(8), b: f(4) }
}

export function toHex(c) {
  if (!c) return ''
  const h = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`
}

/** redmean 加权距离：比欧氏距离贴近人眼，0~441。 */
export function colorDistance(a, b) {
  if (!a || !b) return Infinity
  const rm = (a.r + b.r) / 2
  const dr = a.r - b.r, dg = a.g - b.g, db = a.b - b.b
  const t = (2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db
  return Math.sqrt(Math.max(0, t / 2))
}

/* ── 契约 ──────────────────────────────────────────────────────────────── */

/**
 * 字号阶梯。正文不小于画布高的 2.4%（实测 22px 正文在 1920 宽的画布上只有
 * 13pt，是「廉价感」的直接来源），往上按 ~1.55 倍递进到展示级。
 *
 * 另有**下限 20px**：画布 1280×720 时 2.4% 只有 17px，低于 ppt-master 对
 * 16:9 画布给出的正文区间（18~24）。宁可字号大一点也不让正文小到读不清。
 */
/* 阶梯每一档的**语义角色名**。上游检查器按「字号必须落在某个声明过的角色锚点
   ±2px 内，否则第 3 次出现即判违规」执行（实测报错：undeclared font-size 28
   (5 occurrences) exceeds the sparse-display limit of 2），所以锁里必须把阶梯
   的**每一档都声明成角色**，只声明 body/title 四档会把展示级数字打回去。 */
export const SCALE_ROLES = ['body', 'subtitle', 'title', 'heading', 'display']

/**
 * 每一档的**用途**（中文）。
 *
 * 为什么把用途写进提示词：模型被要求「自己按倍数推字号」时，推出来的值往往
 * **不在阶梯里** —— 正文 20px 的 1.8~2.6 倍是 36~52px，而阶梯是 20/30/46/80/220，
 * 一个都对不上。模型照着「倍数」这条规则做，就等于保证每一页都被打回重做一次
 * （实测一次真实调用 ≈300 秒）。把「哪一档干什么」直接告诉它，它照抄即可。
 */
export const SCALE_ROLE_LABELS = {
  body: '正文',
  subtitle: '小标题、次级说明',
  title: '页面标题',
  heading: '大标题、分区标题',
  display: '展示级数字（退到背景层）',
}

/** 阶梯 → 每一档的「档位 / 角色 / 用途」。 */
export function scaleRolePairs(sizes) {
  return (sizes || []).map((px, i) => {
    const role = SCALE_ROLES[i] || `step${i + 1}`
    return { px, role, label: SCALE_ROLE_LABELS[role] || role }
  })
}

/** 阶梯 → 「档位 = 用途」的一行字（提示词里直接用这一行）。 */
export function scaleRoleText(sizes) {
  return scaleRolePairs(sizes).map((p) => `${p.px}px=${p.label}`).join(' / ')
}

export function typeScale(height, opts = {}) {
  const body = Math.max(20, Math.round(height * (opts.bodyRatio || 0.024)))
  /* 阶梯要能容下展示级数字：实测模型会画 260px 的大号分数（第一个版本没有这一档，
     于是它被回喂了两次仍然超标）。末档 ~11 倍正文 ≈ 286px，与 ppt-master 样板的
     22/32/52/104/300 基本同构。 */
  const steps = [1, 1.5, 2.3, 4, 11]
  return steps.map((k) => Math.round(body * k))
}

/** 阶梯 → 角色锚点表（`{body: 26, subtitle: 39, …}`）。 */
export function scaleRoles(sizes) {
  const out = {}
  ;(sizes || []).forEach((px, i) => { out[SCALE_ROLES[i] || `step${i + 1}`] = px })
  return out
}

/**
 * 由主题预设 + 大纲生成一份设计契约。
 *
 * 颜色有两个来源，优先级与 ppt-master 自己的规矩一致（styles/README.md）：
 *   1. 风格自带色板（ppt-master style 的 Fallback Color Scheme）—— 那是该风格的
 *      视觉身份，用它；
 *   2. 风格没有自带色板 → 用主题预设（品牌色）—— 品牌身份覆盖 style 的 fallback。
 *
 * @param {{theme: object, outline: Array, height: number, kinds?: string[],
 *          palette?: string[], style?: string}} input
 */
export function buildContract(input) {
  const theme = input.theme || {}
  const colors = []
  const push = (hex) => {
    const c = parseColor(hex)
    if (!c) return
    /* 保留原始大小写：检查器建议大写 hex（"should prefer fill=\"#1E293B\""），
       契约里给什么就用什么，免得模型照抄后被提一条建议。 */
    const raw = String(hex).trim()
    const h = /^#[0-9a-fA-F]{6}$/.test(raw) ? raw : toHex(c)
    if (!colors.includes(h)) colors.push(h)
  }
  const stylePalette = Array.isArray(input.palette) ? input.palette.filter(Boolean) : []
  const styleRoles = input.paletteRoles && typeof input.paletteRoles === 'object' ? input.paletteRoles : null
  let roles
  if (stylePalette.length) {
    for (const hex of stylePalette) push(hex)
    const r = styleRoles || {}
    roles = {
      field: r.Field || r['Page field'] || stylePalette[0],
      ink: r.Body || r.Text || stylePalette[Math.min(4, stylePalette.length - 1)],
      dominant: r.Dominant || r.Body || stylePalette[1] || stylePalette[0],
      accent: r.Accent || stylePalette[2] || stylePalette[0],
      accent2: r['Accent tint'] || r.Accent || stylePalette[3] || stylePalette[0],
      muted: r.Muted || r.Hairline || stylePalette[Math.min(5, stylePalette.length - 1)],
      surface: r.Surface || r.Grid || stylePalette[Math.min(4, stylePalette.length - 1)],
      border: r.Hairline || r.Grid || r.Muted || stylePalette[Math.min(5, stylePalette.length - 1)],
    }
  } else {
    push(theme.background)
    push(theme.color)
    push(theme.accent)
    push(theme.muted)
    push(theme.surface)
    push('#F2994A')                      /* 品牌暖橙：与主蓝配对的强调色 */
    roles = {
      field: theme.background || '#FFFFFF',
      ink: theme.color || '#1E293B',
      dominant: theme.color || '#1E293B',
      accent: theme.accent || '#2F80ED',
      accent2: '#F2994A',
      muted: theme.muted || '#5A6B82',
      surface: theme.surface || '#EEF2F7',
      border: theme.muted || '#5A6B82',
    }
  }
  /* 品牌身份覆盖 style 的 fallback（上游 templates/styles/README.md 的优先级：
     「Exact identity values | Brand, then Deck; both override overlapping Style
     fallbacks」）。品牌色板在 styles.mjs 的 style 色板**之上**。 */
  const brand = input.brand && typeof input.brand === 'object' ? input.brand : null
  if (brand) {
    for (const hex of (brand.hexes || [])) push(hex)
    const br = brand.roles || {}
    const take = (key, fallback) => (br[key] && /^#[0-9A-Fa-f]{6}$/.test(br[key]) ? br[key] : fallback)
    roles = {
      field: take('field', roles.field),
      ink: take('ink', roles.ink),
      dominant: take('dominant', roles.dominant),
      accent: take('accent', roles.accent),
      accent2: take('accent2', roles.accent2),
      muted: take('muted', roles.muted),
      surface: take('surface', roles.surface),
      border: take('border', roles.border),
    }
  }
  return {
    colors: colors.slice(0, PALETTE_SIZE),
    sizes: typeScale(input.height || 1080),
    kinds: (input.outline || []).map((p, i) => (p && p.kind) || (i === 0 ? 'cover' : 'bullets')),
    theme: theme.name || '',
    style: input.style || '',
    paletteSource: brand ? 'brand' : (stylePalette.length ? 'style' : 'theme'),
    roles,
  }
}

/* ── 页面清点与审计 ────────────────────────────────────────────────────── */

const FILL_RE = /(?:fill|stroke|stop-color)\s*=\s*"([^"]+)"/gi
/* 属性写法可能带 px（font-size="22px"）—— 上游的 SVG 里很常见，
   清点时必须一起认，否则带 px 的越界字号会漏检（审不出来 = 漏掉一次修正机会）。 */
const FONT_RE = /font-size\s*=\s*"(\d+(?:\.\d+)?)(?:px)?"/gi
const FONT_STYLE_RE = /font-size\s*:\s*(\d+(?:\.\d+)?)px/gi

/** 一页 SVG 里实际用了哪些颜色与字号。 */
export function inventorySvg(svg) {
  const text = String(svg || '')
  const colors = new Map()
  const sizes = new Map()
  let m
  FILL_RE.lastIndex = 0
  while ((m = FILL_RE.exec(text))) {
    const c = parseColor(m[1])
    if (!c || c.a < 0.995) continue        /* 半透明遮罩不参与一致性 */
    const h = toHex(c)
    colors.set(h, (colors.get(h) || 0) + 1)
  }
  FONT_RE.lastIndex = 0
  while ((m = FONT_RE.exec(text))) {
    const px = Math.round(parseFloat(m[1]))
    sizes.set(px, (sizes.get(px) || 0) + 1)
  }
  FONT_STYLE_RE.lastIndex = 0
  while ((m = FONT_STYLE_RE.exec(text))) {
    const px = Math.round(parseFloat(m[1]))
    sizes.set(px, (sizes.get(px) || 0) + 1)
  }
  return { colors: [...colors.entries()].map(([hex, count]) => ({ hex, count })), sizes: [...sizes.entries()].map(([px, count]) => ({ px, count })) }
}

/** 契约里最接近这个颜色的是哪个。 */
export function nearestColor(hex, palette) {
  const c = parseColor(hex)
  let best = null
  let bestD = Infinity
  for (const v of palette || []) {
    const d = colorDistance(c, parseColor(v))
    if (d < bestD) { bestD = d; best = v }
  }
  return { value: best, distance: bestD }
}

/**
 * 审一页 SVG 有没有超出契约。
 * 返回的每一项都带「最近该用的值」，可以直接回喂给模型让它自己改 —— 这比事后
 * 统一替换安全：模型知道自己在哪越界了，能把那个元素改成合适的颜色，而不是
 * 被机械地替换成另一个可能不合适的颜色。
 */
export function auditSvg(svg, contract, opts = {}) {
  const colorTol = opts.colorTolerance === undefined ? 26 : opts.colorTolerance
  const sizeTol = opts.sizeTolerance === undefined ? 0.16 : opts.sizeTolerance
  const inv = inventorySvg(svg)
  const out = { colors: [], sizes: [], offCount: 0 }
  /* 契约里的色值保留了大写（检查器建议大写），清点出来的是小写 —— 比较不区分大小写 */
  const palette = (contract.colors || []).map((c) => String(c).toLowerCase())
  for (const c of inv.colors) {
    if (palette.includes(c.hex.toLowerCase())) continue
    const n = nearestColor(c.hex, contract.colors || [])
    const close = n.distance <= colorTol
    out.colors.push({ value: c.hex, count: c.count, nearest: n.value, distance: Math.round(n.distance * 10) / 10, close })
    out.offCount += c.count
  }
  for (const s of inv.sizes) {
    if ((contract.sizes || []).includes(s.px)) continue
    let best = null, bestD = Infinity
    for (const v of contract.sizes || []) {
      const d = Math.abs(v - s.px) / Math.max(v, s.px)
      if (d < bestD) { bestD = d; best = v }
    }
    const close = bestD <= sizeTol
    out.sizes.push({ value: s.px, count: s.count, nearest: best, ratio: Math.round(bestD * 1000) / 10, close })
    out.offCount += s.count
  }
  return out
}

/**
 * 就地修掉「差一点」的越界值。
 *
 * 为什么要有这一步：**越界要回喂给模型重问一遍**，而第 2 阶段每页一次模型调用
 * 实测 100~300 秒 —— 一次重问就是几百秒。实测最常见的越界恰恰是**差一点点**的：
 * 模型照着执行锁写也会写偏（#f4f7fb → 该用 #FFFFFF；22px → 该用 20px）。
 * 这种值机械地换成最近的合法值，不改变版面意图，却省掉整页重问 ——
 * 这是这一阶段最划算的一笔。
 *
 * 只修「近」的：差得远的（比如把强调色写成纯红）不是笔误，换色会改掉意思，
 * 那种仍然回喂给模型自己改（见 design.mjs 的回喂分支）。
 *
 * 另外顺手删掉**上游没登记的 font-* / text-* 属性**（text-rendering 就是一列）：
 * 上游的检查器报「native PPTX export would ignore it」—— 也就是说它在导出里
 * 根本没作用，却会让整页被打回重问。删掉既不改变产物，也省掉那几百秒。
 *
 * @returns {{svg: string, repairs: Array<{kind:string, from:string|number, to?:string|number}>}}
 */
export function repairSvg(svg, contract, opts = {}) {
  const colorTol = opts.colorTolerance === undefined ? 26 : opts.colorTolerance
  const sizeTol = opts.sizeTolerance === undefined ? 0.16 : opts.sizeTolerance
  const palette = (contract.colors || []).map(String).filter(Boolean)
  const sizes = (contract.sizes || []).map(Number).filter(Number.isFinite)
  const repairs = []
  let out = String(svg || '')
  if (!out) return { svg: out, repairs }

  const onPalette = (hex) => palette.some((p) => p.toLowerCase() === hex.toLowerCase())
  const nearestSize = (px) => {
    let best = null, bestD = Infinity
    for (const v of sizes) {
      const d = Math.abs(v - px) / Math.max(v, px)
      if (d < bestD) { bestD = d; best = v }
    }
    return { value: best, ratio: bestD }
  }

  /* 颜色：fill / stroke / stop-color 的属性值。 */
  out = out.replace(/\b(fill|stroke|stop-color)\s*=\s*"([^"]*)"/gi, (full, attr, value) => {
    const c = parseColor(value)
    if (!c || c.a < 0.995) return full          /* none / 半透明遮罩不参与 */
    const hex = toHex(c)
    if (onPalette(hex)) return full
    const n = nearestColor(hex, palette)
    if (!n.value || n.distance > colorTol) return full
    repairs.push({ kind: 'color', from: hex, to: n.value })
    return `${attr}="${n.value}"`
  })

  /* 字号：属性与内联样式两种写法，属性上还可能带 px。
     **只换数字部分**，原来的写法与单位原样保留：
     font-size="22" → font-size="20"；font-size="22px" → font-size="20px"；
     style 里 font-size:22px → font-size:20px。上游的检查器两种写法都认，
     而改写法会动到模型原样产出的东西 —— 越少动越好。 */
  const snapSize = (raw) => {
    const num = parseFloat(raw)
    if (!Number.isFinite(num)) return null
    const px = Math.round(num)
    if (px === num && sizes.includes(px)) return null
    const n = nearestSize(px)
    if (!n.value || n.ratio > sizeTol) return null
    return { px, value: n.value }
  }
  out = out.replace(/(font-size\s*=\s*")(\d+(?:\.\d+)?)(px)?(")/gi, (full, head, raw, unit, tail) => {
    const s = snapSize(raw)
    if (!s) return full
    repairs.push({ kind: 'size', from: s.px, to: s.value })
    return `${head}${s.value}${unit || ''}${tail}`
  })
  out = out.replace(/(font-size\s*:\s*)(\d+(?:\.\d+)?)(px)/gi, (full, head, raw, unit) => {
    const s = snapSize(raw)
    if (!s) return full
    repairs.push({ kind: 'size', from: s.px, to: s.value })
    return `${head}${s.value}${unit}`
  })

  /* 上游登记过的字体/文字属性只有这几个；其余 font-* / text-* 一律删掉。 */
  const REGISTERED = new Set([
    'font-weight', 'font-style', 'font-family', 'font-size',
    'text-anchor', 'letter-spacing', 'text-decoration', 'baseline-shift',
  ])
  const stripUnregistered = (decls, sep) => decls
    .filter((decl) => {
      const name = decl.split(':')[0].trim().toLowerCase()
      if (REGISTERED.has(name)) return true
      if (!/^(font-|text-)/.test(name)) return true
      repairs.push({ kind: 'property', from: name })
      return false
    })
    .join(sep)
  out = out.replace(/\s(text-[a-z-]+|font-[a-z-]+)\s*=\s*"[^"]*"/gi, (full, prop) => {
    const name = String(prop).toLowerCase()
    if (REGISTERED.has(name)) return full
    if (!/^(font-|text-)/.test(name)) return full
    repairs.push({ kind: 'property', from: name })
    return ''
  })
  out = out.replace(/\sstyle\s*=\s*"([^"]*)"/gi, (full, decls) => {
    const kept = stripUnregistered(String(decls).split(';'), ';')
    return ` style="${kept}"`
  })

  return { svg: out, repairs }
}

/** 把契约写成给模型看的几行字。 */
export function contractLines(contract) {
  const lines = []
  if (contract.style) {
    lines.push(`本次风格：${contract.style}${contract.paletteSource === 'style' ? '（色板取自该风格自带定义）' : '（该风格不带色板，沿用品牌配色）'}`)
  }
  if (contract.colors && contract.colors.length) {
    lines.push(`本次课件的色板（只用这些，不要引入别的颜色）：${contract.colors.join(' ')}`)
  }
  if (contract.sizes && contract.sizes.length) {
    /* 「正文取第二档」原来写错了（正文是第一档），而且只给数字不给用途 ——
       模型就自己去推倍数，推出来的值不在阶梯里。用途直接写出来。 */
    lines.push(`字号阶梯（只能用这几档，用途已定好，不要自己算倍数）：${scaleRoleText(contract.sizes)}`)
  }
  if (contract.kinds && contract.kinds.length) {
    lines.push(`每页的页型（决定这一页怎么排）：${contract.kinds.map((k, i) => `${i + 1}.${k}`).join('  ')}`)
  }
  return lines.join('\n')
}
