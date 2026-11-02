/* ============================================================================
   server/core/styles.mjs — ppt-master 的风格目录：14 套 style 变成可选的生成风格
   ----------------------------------------------------------------------------
   这一步对应 ppt-master 自己的「style 工作区」：风格不是模板（没有固定页面序列），
   也不是品牌（一套颜色定终身），而是**一套可复用的沟通方法 + 配套的视觉默认值**：
   论证怎么走、页面角色词汇、证据与数据的表达纪律、构图/密度/装饰/色彩/字体的倾向、
   图像与图标的用法、以及复核时看什么。

   为什么把它接进来：ppt-master 的效果不来自它的编译器（编译器只把 SVG 变成
   DrawingML），而来自**有人按同一套方法逐页写 SVG**。现在引擎里写 SVG 的是模型，
   提示词却只有「硬边界」（那些不违反就会编译失败的规定），没有「这套稿子应该
   长成什么样」的方法层。于是每页各自发挥 —— 观感随机。把 style 的方法层接进来，
   就是把 ppt-master 的那一半补上：不是给模板，而是给一套**贯穿全篇的品味**。

   颜色的优先级按 ppt-master 自己的规矩来（styles/README.md「Precedence」）：
     style 自带色板 → 品牌身份 → 风格方法里的色彩倾向（散文，不给色值）
   也就是说：
     · style 给了 Fallback Color Scheme，就用它（这是该风格的视觉身份）；
     · 没给，就沿用 WizDeck 的品牌色板（品牌身份覆盖 style 的 fallback），
       并在目录里标出来「本风格不带色板，沿用品牌配色」；
     · 散文里的色彩倾向（"one deep dominant carries titles…"）永远进提示词 ——
       它决定同一套稿子里颜色**怎么分工**，这比具体色值更影响观感。

   14 套风格一个都不少（用户要求「保留 ppt-master 生成 ppt 的所有风格」）；
   WizDeck 原有的 brand / aurora / night 三套品牌主题也留着（品牌测试钉住了它们）。
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'

const STYLES_REL = path.join(
  'vendor', 'ppt-master-main', 'skills', 'ppt-master', 'templates', 'styles',
)

/** 进程级缓存：风格文件读一次就够，改文件要重启服务。 */
let cache = null

/* ── 解析 ────────────────────────────────────────────────────────────────── */

/** frontmatter：`---` 之间的 key: value。 */
function parseFrontmatter(text) {
  const out = {}
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!m) return out
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line.trim())
    if (!kv) continue
    const [, key, raw] = kv
    let value = raw.trim()
    if (value.startsWith('[') && value.endsWith(']')) {
      value = value.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
    } else {
      value = value.replace(/^["']|["']$/g, '')
    }
    out[key] = value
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

/** 一节里形如 `- **Key**: value` 的条目。 */
function bullets(text) {
  const out = {}
  const re = /^- \*\*([^*]+)\*\*\s*:\s*([\s\S]*?)(?=\n- \*\*[^*]+\*\*\s*:|\n###|\n##\s|$)/gm
  let m
  while ((m = re.exec(text))) {
    const key = m[1].trim()
    const value = m[2].replace(/\s*\n\s*/g, ' ').trim()
    if (value) out[key] = value
  }
  return out
}

/** 「### Fallback Color Scheme」后面的表格：角色 → HEX。 */
function fallbackPalette(text) {
  const sec = section(text, '### Fallback Color Scheme')
  const roles = {}
  const hexes = []
  if (!sec) return { roles, hexes }
  const re = /^\|\s*([^|]+?)\s*\|\s*(#[0-9A-Fa-f]{6})\s*\|/gm
  let m
  while ((m = re.exec(sec))) {
    const role = m[1].trim()
    const hex = m[2].toUpperCase()
    if (role && !roles[role]) roles[role] = hex
    if (!hexes.includes(hex)) hexes.push(hex)
  }
  return { roles, hexes }
}

/** 「### Fallback Typography」里的字体族。 */
function fallbackFonts(text) {
  const sec = section(text, '### Fallback Typography')
  if (!sec) return []
  const out = []
  const re = /^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/gm
  let m
  let first = true
  while ((m = re.exec(sec))) {
    if (first) { first = false; continue }   /* 表头 */
    const primary = m[2].trim()
    if (primary && !out.includes(primary)) out.push(primary)
  }
  return out
}

/** §III 的页面角色词汇：表格第一列。 */
function roleVocabulary(text) {
  const sec = section(text, '## III.')
  if (!sec) return []
  const out = []
  for (const line of sec.split(/\r?\n/)) {
    const m = /^\|\s*([^|]+?)\s*\|/.exec(line)
    if (!m) continue
    const role = m[1].trim()
    if (!role || /^-{2,}$/.test(role) || /^Role$/i.test(role)) continue
    out.push(role)
  }
  return out
}

/** §IV 证据与数据表达的条目（取每条的第一句）。 */
function evidenceLines(text) {
  const sec = section(text, '## IV.')
  if (!sec) return []
  const out = []
  for (const line of sec.split(/\r?\n/)) {
    const m = /^-\s+(.+)$/.exec(line.trim())
    if (!m) continue
    const v = m[1].replace(/\*\*/g, '').replace(/\s+/g, ' ').trim()
    if (v) out.push(v)
  }
  return out
}

/** 截断到 n 个字符（按句号优先断开）。 */
function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  if (t.length <= n) return t
  const cut = t.slice(0, n)
  const at = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('. '), cut.lastIndexOf('; '))
  return (at > n * 0.5 ? cut.slice(0, at + 1) : cut).trim() + '…'
}

/* ── 目录 ────────────────────────────────────────────────────────────────── */

/**
 * 读全部风格。返回 [{id, summary, keywords, path}]。
 * 目录文件不在时不报错 —— 返回空数组，调用方回落到品牌主题。
 */
export function styleCatalog(root) {
  const dir = path.join(root, STYLES_REL)
  const indexPath = path.join(dir, 'styles_index.json')
  if (!fs.existsSync(indexPath)) return []
  let index = {}
  try {
    index = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
  } catch {
    return []
  }
  return Object.keys(index).map((id) => ({
    id,
    summary: String((index[id] && index[id].summary) || '').trim(),
    keywords: Array.isArray(index[id] && index[id].keywords) ? index[id].keywords : [],
  }))
}

/** 读并解析一套风格的完整内容。 */
function readStyle(root, id) {
  const file = path.join(root, STYLES_REL, id, 'templates', 'design_spec.md')
  if (!fs.existsSync(file)) return null
  const text = fs.readFileSync(file, 'utf8')
  const fm = parseFrontmatter(text)
  const method = bullets(section(text, '## II.'))
  const visual = bullets(section(text, '## V.'))
  const palette = fallbackPalette(text)
  return {
    id,
    summary: String(fm.summary || '').trim(),
    keywords: Array.isArray(fm.keywords) ? fm.keywords : [],
    mode: method['Preferred Mode'] || '',
    argumentFlow: method['Argument Flow'] || '',
    pageMessage: method['Page Message Discipline'] || '',
    claim: method['Claim Discipline'] || '',
    roles: roleVocabulary(text),
    evidence: evidenceLines(text),
    visualStyle: visual['Preferred Visual Style'] || '',
    visualStyleRefs: visual['Visual Style References'] || '',
    visualStyleBehavior: visual['Visual Style Behavior'] || '',
    composition: visual['Composition'] || '',
    density: visual['Density'] || '',
    decoration: visual['Decoration'] || '',
    colorBehavior: visual['Color Behavior'] || '',
    typography: visual['Typography Character'] || '',
    palette: palette.hexes,
    paletteRoles: palette.roles,
    fonts: fallbackFonts(text),
  }
}

/** 全部风格的解析结果（进程内缓存）。 */
export function loadStyles(root) {
  if (cache && cache.root === root) return cache.styles
  const styles = []
  for (const item of styleCatalog(root)) {
    const parsed = readStyle(root, item.id)
    if (parsed) styles.push({ ...parsed, summary: parsed.summary || item.summary, keywords: parsed.keywords.length ? parsed.keywords : item.keywords })
  }
  cache = { root, styles }
  return styles
}

/** 一套风格；找不到返回 null。 */
export function getStyle(root, id) {
  const key = String(id || '').trim().toLowerCase()
  if (!key) return null
  return loadStyles(root).find((s) => s.id === key) || null
}

/* ── 给提示词用的简报 ────────────────────────────────────────────────────── */

/**
 * 风格简报：给模型看的那几行。
 * 只给「会改变页面长相」的部分（构图/密度/装饰/色彩分工/字体性格/论证纪律），
 * 不给身份性的东西（颜色值由契约单独给）。
 */
export function styleBrief(style) {
  if (!style) return ''
  const lines = []
  if (style.mode) lines.push(`叙事模式：${style.mode}`)
  if (style.pageMessage) lines.push(`页面命题纪律：${clip(style.pageMessage, 200)}`)
  if (style.argumentFlow) lines.push(`论证走向：${clip(style.argumentFlow, 200)}`)
  if (style.roles.length) {
    lines.push(`页面角色词汇（挑合适的用，不要全用）：${style.roles.slice(0, 8).join(' / ')}`)
  }
  if (style.evidence.length) lines.push(`证据与数据表达：${clip(style.evidence[0], 180)}`)
  if (style.visualStyle) lines.push(`视觉风格：${style.visualStyle}${style.visualStyleRefs ? `（${style.visualStyleRefs}）` : ''}`)
  if (style.visualStyleBehavior) lines.push(`页面构成习惯：${clip(style.visualStyleBehavior, 220)}`)
  if (style.composition) lines.push(`构图：${clip(style.composition, 200)}`)
  if (style.density) lines.push(`信息密度：${clip(style.density, 200)}`)
  if (style.decoration) lines.push(`装饰：${clip(style.decoration, 160)}`)
  if (style.colorBehavior) lines.push(`颜色分工：${clip(style.colorBehavior, 200)}`)
  if (style.typography) lines.push(`字体性格：${clip(style.typography, 160)}`)
  return lines.join('\n')
}

/**
 * 风格目录给前端用的一览（不含长文本，只给可展示的）。
 * @param {{root: string, fallback: Array<{id:string,name:string,summary?:string}>}} opts
 */
export function styleSummaries(root, fallback = []) {
  const styles = loadStyles(root)
  if (!styles.length) return fallback
  return styles.map((s) => ({
    id: s.id,
    name: s.id,
    summary: clip(s.summary, 90),
    keywords: s.keywords.slice(0, 4),
    palette: s.palette.slice(0, 6),
    hasPalette: s.palette.length > 0,
    mode: s.mode,
  }))
}
