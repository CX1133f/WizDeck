/* ============================================================================
   server/core/brands.mjs — ppt-master 的 brand 工作区（21 家品牌身份）
   ----------------------------------------------------------------------------
   这一层补的是上游三层里**最上面**的那一层：

     brand（身份）  →  颜色 / 字体 / Logo / 语气 / 图标风格   ← 这一层
     style（方法）  →  论证纪律 / 页面角色 / 构图密度 / 装饰倾向  （styles.mjs）
     deck（这一稿）→  主题预设 / 页型 / 字号阶梯              （theme.mjs）

   上游自己的优先级写在 templates/styles/README.md：身份值由 **brand 覆盖 style 的
   fallback**；方法与证据纪律由 style 负责；style 永远不提供结构。
   宿主原来只接了 style（styles.mjs），品牌身份层是空的 —— 契约里那句
   「style 自带色板 → 品牌身份 → 风格方法里的色彩倾向」一直只有前两级落地。

   brand 工作区与 style 工作区**形状完全一样**（templates/<kind>/<id>/templates/
   design_spec.md，无 SVG 花名册），所以读法也几乎一样；但语义正交：
     · style 的 frontmatter 是 style_id / kind / summary / keywords
     · brand 的 frontmatter 是 brand_id / kind / summary / primary_color
   索引以 brands_index.json 为**唯一发现源**（上游 routing.md 的规矩：不扫目录）。
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'

const BRANDS_REL = path.join('vendor', 'ppt-master-main', 'skills', 'ppt-master', 'templates', 'brands')

/** 进程级缓存：品牌目录读一次就够（改了要重启服务，与 styles.mjs 同一口径）。 */
let cache = null

/* ── 解析小工具 ───────────────────────────────────────────────────────────── */

function parseFrontmatter(text) {
  const out = {}
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!m) return out
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line.trim())
    if (!kv) continue
    let value = kv[2].trim()
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1)
    out[kv[1]] = value
  }
  return out
}

/** 取一节（`## X.` 到下一个 `## `）。 */
function section(text, marker) {
  const i = text.indexOf(marker)
  if (i < 0) return ''
  const rest = text.slice(i + marker.length)
  const j = rest.search(/\n##\s/)
  return j < 0 ? rest : rest.slice(0, j)
}

/**
 * 取一节里的「键 → 值」。
 * 上游的品牌规格有两种写法：§I / §II / §III 是表格，§IV（Logo）/ §V（语气）/
 * §VI（图标）是 `- Key: value` 的列表 —— 两种都要认。
 */
function keyValueTable(text) {
  const out = {}
  for (const line of text.split(/\r?\n/)) {
    const row = /^\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|/.exec(line.trim())
    if (row) {
      const key = row[1].trim()
      const value = row[2].trim()
      if (!key || /^-+$/.test(key) || /^property$/i.test(key)) continue
      if (!value || /^-+$/.test(value)) continue
      if (!(key in out)) out[key] = value
      continue
    }
    const item = /^-\s+([^:：]+)\s*[:：]\s*(.+)$/.exec(line.trim())
    if (item) {
      const key = item[1].trim()
      const value = item[2].trim().replace(/^`|`$/g, '')
      if (!key || /^-+$/.test(key)) continue
      if (!(key in out)) out[key] = value
    }
  }
  return out
}

/** §II Color Scheme：role → {hex, provenance, notes}。 */
function colorScheme(text) {
  const sec = section(text, '## II.')
  const out = {}
  for (const line of sec.split(/\r?\n/)) {
    const m = /^\|\s*([^|]+?)\s*\|\s*`?(#[0-9A-Fa-f]{6})`?\s*\|\s*([^|]*?)\s*\|/.exec(line.trim())
    if (!m) continue
    const role = m[1].trim().toLowerCase()
    if (!role || role === 'role' || /^-+$/.test(role)) continue
    if (!(role in out)) {
      out[role] = { hex: m[2].toUpperCase(), provenance: m[3].trim(), notes: '' }
    }
  }
  return out
}

/** §III Typography：role → family（去掉反引号）。 */
function typography(text) {
  const sec = section(text, '## III.')
  const out = {}
  for (const line of sec.split(/\r?\n/)) {
    const m = /^\|\s*([^|]+?)\s*\|\s*`?([^|`]+?)`?\s*\|/.exec(line.trim())
    if (!m) continue
    const role = m[1].trim().toLowerCase()
    if (!role || role === 'role' || /^-+$/.test(role)) continue
    const family = m[2].trim()
    if (family && !(role in out)) out[role] = family
  }
  return out
}

/* ── 目录 ────────────────────────────────────────────────────────────────── */

/**
 * 品牌目录（读 brands_index.json —— 上游的规矩：索引是唯一发现源）。
 * 返回 [{id, summary, primaryColor}]。
 */
export function brandCatalog(root) {
  const file = path.join(root, BRANDS_REL, 'brands_index.json')
  if (!fs.existsSync(file)) return []
  let index = {}
  try {
    index = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return []
  }
  return Object.keys(index).map((id) => ({
    id,
    summary: String((index[id] && index[id].summary) || '').trim(),
    primaryColor: String((index[id] && index[id].primary_color) || '').trim().toUpperCase(),
  }))
}

/** 读并解析一套品牌的完整内容。 */
function readBrand(root, id) {
  const file = path.join(root, BRANDS_REL, id, 'templates', 'design_spec.md')
  if (!fs.existsSync(file)) return null
  const text = fs.readFileSync(file, 'utf8')
  const fm = parseFrontmatter(text)
  const colors = colorScheme(text)
  const overview = keyValueTable(section(text, '## I.'))
  const logo = keyValueTable(section(text, '## IV.'))
  const voice = keyValueTable(section(text, '## V.'))
  const icon = keyValueTable(section(text, '## VI.'))
  return {
    id,
    name: overview['Brand Name'] || id,
    summary: String(fm.summary || '').trim(),
    tone: overview.Tone || '',
    useCases: overview['Use Cases'] || '',
    primaryColor: String(fm.primary_color || (colors.primary && colors.primary.hex) || '').toUpperCase(),
    colors,
    typography: typography(text),
    logo: { file: logo.File || 'none', usage: logo.Usage || 'never' },
    voice,
    iconStyle: icon.Preference || '',
  }
}

/** 全部品牌的解析结果（进程内缓存）。 */
export function loadBrands(root) {
  if (cache && cache.root === root) return cache.brands
  const brands = []
  for (const item of brandCatalog(root)) {
    const parsed = readBrand(root, item.id)
    if (parsed) brands.push({ ...parsed, summary: parsed.summary || item.summary, primaryColor: parsed.primaryColor || item.primaryColor })
  }
  cache = { root, brands }
  return brands
}

/** 一套品牌；找不到返回 null。 */
export function getBrand(root, id) {
  const key = String(id || '').trim()
  if (!key) return null
  return loadBrands(root).find((b) => b.id === key.toLowerCase() || b.id === key) || null
}

/* ── 给提示词用的简报 ────────────────────────────────────────────────────── */

/**
 * 品牌简报：给模型看的那几行。
 * 只给**身份**（颜色分工、字体、语气、图标家族），不给方法 —— 方法是 style 的活。
 */
export function brandBrief(brand) {
  if (!brand) return ''
  const lines = []
  if (brand.name && brand.name !== brand.id) lines.push(`品牌：${brand.name}`)
  if (brand.tone) lines.push(`调性：${brand.tone}`)
  const roles = brand.colors || {}
  const colorBits = Object.entries(roles)
    .map(([role, v]) => `${role} ${v.hex}`)
    .filter(Boolean)
  if (colorBits.length) lines.push(`身份色板（按这个分工用，别自造颜色）：${colorBits.join(' / ')}`)
  if (roles.accent && roles.primary) {
    lines.push(`强调色（${roles.accent.hex}）要**稀有**：只标答案、关键数字或那一个结论，不要普通强调都用它`)
  }
  const fonts = brand.typography || {}
  if (fonts.title || fonts.body) {
    lines.push(`字体：标题 ${fonts.title || fonts.body || ''} / 正文 ${fonts.body || ''}`)
  }
  if (brand.voice && brand.voice.Formality) lines.push(`语气：${brand.voice.Formality}${brand.voice.Person ? `，人称 ${brand.voice.Person}` : ''}`)
  if (brand.voice && brand.voice.Emoji) lines.push(`Emoji：${brand.voice.Emoji}`)
  if (brand.iconStyle) lines.push(`图标风格：${brand.iconStyle}（一套图标家族贯穿全篇）`)
  if (brand.logo && brand.logo.file && brand.logo.file !== 'none') {
    lines.push(`Logo 资产：${brand.logo.file}（用法：${brand.logo.usage}）`)
  }
  return lines.join('\n')
}

/**
 * 品牌色板 → 宿主的契约色（theme.mjs 用）。
 * 上游优先级：brand 覆盖 style 的 fallback；style 自己没色板才用宿主主题色。
 * 这里只把 brand 认得的角色映射到宿主的角色名，其余交给 theme.mjs 兜底。
 */
export function brandPalette(brand) {
  if (!brand || !brand.colors) return null
  const c = brand.colors
  const hexes = []
  for (const v of Object.values(c)) {
    if (v && v.hex && !hexes.includes(v.hex)) hexes.push(v.hex)
  }
  return {
    hexes,
    roles: {
      field: c.bg ? c.bg.hex : '',
      surface: c.surface ? c.surface.hex : '',
      ink: c['muted-text'] ? c['muted-text'].hex : '',
      dominant: c.primary ? c.primary.hex : '',
      accent: c.accent ? c.accent.hex : '',
      accent2: c.border ? c.border.hex : '',
      muted: c.border ? c.border.hex : '',
    },
  }
}

/**
 * 品牌目录给前端用的一览（不含长文本，只给可展示的）。
 */
export function brandSummaries(root) {
  return loadBrands(root).map((b) => ({
    id: b.id,
    name: b.name || b.id,
    summary: String(b.summary || '').slice(0, 90),
    primaryColor: b.primaryColor || '',
    tone: b.tone || '',
    hasLogo: !!(b.logo && b.logo.file && b.logo.file !== 'none'),
  }))
}
