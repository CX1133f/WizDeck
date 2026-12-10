/* ============================================================================
   server/core/icon-catalog.mjs — 上游图标库：选库、验名、清点页里用了哪些图标
   ----------------------------------------------------------------------------
   为什么单独一层：ppt-master 的页面为什么"满"？图标是一大半原因 —— 它的执行者
   可以写 `<use data-icon="tabler-filled/home" …/>`，finalize_svg 再把图标嵌进
   SVG，导出成原生形状。我们此前把 §VI 写成「不使用图标」，等于把这套画法词汇
   整个删掉了，页面只剩文字与方块。

   上游的规矩（templates/icons/README.md + shared-standards-core §1.3/§图标段）：
     · 一个项目**最多选一个**风格库（chunk-filled / tabler-filled / tabler-outline /
       phosphor-duotone）；`simple-icons` 是真实品牌标志，可以并存但不算风格库；
     · 图标名必须真的在库里 —— `icon_sync.py` 遇到不认识的名字直接非零退出；
     · 落进项目的方式是 `<project>/icons/<lib>/<name>.svg`，finalize 只解析这个池子。
   所以这一层负责：把库里的真实文件名当权威名单，越界的名字**在规划期就剔掉**，
   不让它活到导出阶段。
   ========================================================================= */
import fs from 'node:fs'
import path from 'node:path'

const ICONS_REL = path.join('vendor', 'ppt-master-main', 'skills', 'ppt-master', 'templates', 'icons')
/** 四个风格库（上游：一份稿最多选一个）。simple-icons 是品牌标志，另算。 */
export const STYLISTIC_LIBRARIES = ['chunk-filled', 'tabler-filled', 'tabler-outline', 'phosphor-duotone']
export const BRAND_LIBRARY = 'simple-icons'

const nameCache = new Map()

/** 某个库里的图标名（去 .svg）。进程内缓存一次，5000+ 文件也只读一遍。 */
export function iconNames(root, lib) {
  const key = `${root}::${lib}`
  if (nameCache.has(key)) return nameCache.get(key)
  const set = new Set()
  try {
    for (const f of fs.readdirSync(path.join(root, ICONS_REL, lib))) {
      if (f.endsWith('.svg')) set.add(f.slice(0, -4))
    }
  } catch { /* 库不存在 → 空集，调用方据此不启用图标 */ }
  nameCache.set(key, set)
  return set
}

export function iconLibraries(root) {
  return [...STYLISTIC_LIBRARIES, BRAND_LIBRARY]
    .map((lib) => ({ lib, count: iconNames(root, lib).size }))
    .filter((x) => x.count > 0)
}

/**
 * 校验一个引用：`tabler-filled/home` → { lib, name, ok }。
 * 允许宿主与模型给的杂写法（`icons/tabler-filled/home.svg`、多余空格）。
 */
export function normalizeIconRef(root, ref) {
  const raw = String(ref || '').trim().replace(/^\.?\/?(icons\/)?/, '').replace(/\.svg$/i, '')
  const slash = raw.indexOf('/')
  if (slash <= 0) return { lib: '', name: '', ok: false }
  const lib = raw.slice(0, slash).toLowerCase()
  const name = raw.slice(slash + 1)
  if (!/^[a-z0-9][a-z0-9+._-]*$/.test(name)) return { lib, name, ok: false }
  return { lib, name, ok: iconNames(root, lib).has(name) }
}

/** 一页 SVG 里用了哪些图标引用（导出前据此跑 icon_sync）。 */
export function usedIconRefs(svg) {
  const out = new Set()
  for (const m of String(svg || '').matchAll(/data-icon\s*=\s*"([^"]+)"/g)) out.add(m[1])
  return [...out]
}

/** 图标名 → 上游 icon_sync 需要的参数列表（去掉库里没有的）。 */
export function syncableRefs(root, refs) {
  const kept = []
  const dropped = []
  for (const ref of refs || []) {
    const hit = normalizeIconRef(root, ref)
    if (hit.ok) kept.push(`${hit.lib}/${hit.name}`)
    else dropped.push(ref)
  }
  return { kept, dropped }
}

/* ── 库与名字的自洽 ────────────────────────────────────────────────────────
   上游 README 的硬规矩：**basenames are not portable across the four stylistic
   libraries** —— `alert-*` 在 tabler 两个库里有，phosphor 用 `warning-*`；
   `trending-*` 是 tabler-outline 的叫法。于是模型很容易「报了 A 库、给了 B 库
   的名字」：实测它照抄骨架里的 `tabler-filled`，却写了 `target`/`chart-bar`/
   `trending-up`/`users`/`rocket` 这些 **tabler-outline** 才有的名字 ——
   规划期一校验，十页的图标几乎被剔光。

   这一层做两件事：
     ① 校准：哪个库真能装下模型给的名字，就用哪个（最终仍然**只有一个**风格库，
        不违反上游「一份稿最多一个」的硬规矩 —— 这是消歧，不是混用）；
     ② 近名：同一个库里换个叫法（`lightbulb` → `bulb`），而不是把这一页的图标
        变成空位。 */

const MODIFIERS = ['light', 'brand', 'outline', 'filled', 'solid', 'stroke', 'duotone', 'bold', 'simple', 'icon']

/* ── 概念 → 可画对象 ──────────────────────────────────────────────────────
   上游 README 有一条硬规矩：**按「能画出来的东西」找图标，不按抽象概念找** ——
   这些库存的是 bulb / target / trending-up 这种画得出的东西，所以
   `idea` / `goal` / `growth` / `multiply` / `row` / `grid` 这类词**在库里
   根本不存在**（实测 multiply/row/grid 四个库全都没有）。

   模型偏偏爱写这些抽象词（用户截图里被剔掉的就是这三个）。上游给的唯一出路是
   「换个画法」，也就是把抽象概念落到一个**同一库里真有的可画对象**上。

   这张表就是那份翻译：每个抽象概念 → 若干个候选的真实图标名，**按库各自成立**
   （chunk-filled 有 grid 但没有 layout-grid；tabler-filled 有 layout-grid 但
   没有 grid —— 所以每个库要各给一份候选，不能跨库搬）。

   ★ 候选名都是**逐个核过库**的：resolveIconName 里会先查池子里有没有，
     没有就跳过，所以这张表写错一个名字不会让图标变成空位，只是这条候选失效。
   ★ 顺序即优先级：越靠前越贴近原意。
*/
const CONCEPT_ICONS = {
  multiply: ['x', 'multiplier-1x', 'math-x-plus-x'],
  row: ['rows', 'layout-rows', 'table-row', 'layout-list', 'list'],
  grid: ['grid', 'layout-grid', 'grid-four', 'grid-dots', 'grid-3x3'],
  idea: ['bulb', 'lightbulb'],
  goal: ['target', 'flag', 'trophy'],
  growth: ['trending-up', 'arrow-trend-up', 'growth'],
  warning: ['alert-triangle', 'alert-circle'],
  team: ['users', 'user'],
  money: ['coin', 'cash', 'currency-dollar'],
  time: ['clock', 'timer'],
  process: ['arrows-split', 'sitemap', 'steps'],
  column: ['columns', 'table-column'],
  table: ['table'],
  chart: ['chart-bar', 'chart-line', 'chart-pie'],
}

/** 这些抽象词在库里查不到（上游硬规矩的直接后果）。 */
export function isConceptName(name) {
  return Object.prototype.hasOwnProperty.call(CONCEPT_ICONS, String(name || '').trim().toLowerCase())
}

/**
 * 把一个抽象概念落到**同一个库里真有的**可画对象上。
 * @returns {{name:string, how:string}|null}
 */
export function resolveConceptIcon(root, lib, name) {
  const key = String(name || '').trim().toLowerCase()
  const candidates = CONCEPT_ICONS[key]
  if (!candidates) return null
  const pool = iconNames(root, lib)
  for (const cand of candidates) {
    if (pool.has(cand)) return { name: cand, how: `concept:${key}` }
  }
  return null
}

/**
 * 在**同一个库**里找一个名字（上游规矩：找不到就换同库的另一个画法，不要换库）。
 *
 * ★ 只认三种**有据可依**的变形，其余一律不猜（猜错比空着更糟，而猜出来的还会
 *   让「这个模型在胡说」的真幻觉名混过校验）：
 *   ① 精确命中；
 *   ② 去掉修饰前缀（`lightbulb` → `bulb`）：前缀是那几个已知修饰词，且剩下的
 *      词根 ≥ 3 个字符；
 *   ③ 形态还原（`column` → `columns`、`training` → `train`）：单数→复数，
 *      或去掉常见后缀（ing/s/es/ed/er/al/ly）后词根在库里。
 *   —— 绝不做「前缀包含」这种模糊匹配：那样 `not-a-real-icon-name` 会被配到
 *      单字母图标 `n` 上（实测踩过），模型在胡说都看不出来。
 *
 * @returns {{name:string, how:string}|null}
 */
export function resolveIconName(root, lib, name) {
  const pool = iconNames(root, lib)
  const raw = String(name || '').trim().toLowerCase()
  if (!raw) return null
  if (pool.has(raw)) return { name: raw, how: 'exact' }
  /* ② 去掉修饰前缀。前缀后面**可以没有连字符**（`lightbulb` 就是这么写的）。 */
  for (const mod of MODIFIERS) {
    const stems = raw.startsWith(`${mod}-`)
      ? [raw.slice(mod.length + 1)]
      : (raw.startsWith(mod) ? [raw.slice(mod.length)] : [])
    for (const stem of stems) {
      if (stem.length >= 3 && pool.has(stem)) return { name: stem, how: `near:${mod}` }
    }
  }
  /* ③a 单数 → 复数（tabler 的「列」那个图标叫 `columns`）。 */
  if (raw.length >= 3 && pool.has(`${raw}s`)) return { name: `${raw}s`, how: 'near:plural' }
  /* ③b 词干化：`training` → `train`、`users` → `user`。 */
  for (const suf of ['ings', 'ing', 'ers', 'er', 'ies', 'ied', 'es', 'ed', 'al', 'ly']) {
    if (!raw.endsWith(suf)) continue
    const stem = raw.slice(0, raw.length - suf.length)
    if (stem.length < 3) continue
    if (suf === 'ies') {
      if (pool.has(`${stem}y`)) return { name: `${stem}y`, how: 'near:stem' }
    } else if (pool.has(stem)) {
      return { name: stem, how: 'near:stem' }
    }
  }
  /* ④ 抽象概念 → 同库真有的可画对象（`multiply` → `x`、`grid` → `layout-grid`）。
     放在形态近名**之后**：形态近名保留原意（`columns` 就是 `column`），
     概念翻译是最后手段（换了画法，语义只能近似）。 */
  const concept = resolveConceptIcon(root, lib, raw)
  if (concept) return concept
  return null
}

/**
 * 把 SVG 里的**裸图标名**补成上游要的完整标识：`data-icon="chart-bar"` →
 * `data-icon="tabler-outline/chart-bar"`。
 * 上游的硬规则：data-icon 必须是「库/名字」的完整标识，裸名字一律拒
 * （报错原文：data-icon must be a complete project-local library/name identifier）。
 * 这是**纯元数据改动** —— 画面一个像素不动，却省掉一整页重问（几百秒）。
 *
 * ★ 补库名之前先**翻译**：模型写 `data-icon="multiply"` 时，这名字在库里
 *   根本不存在（上游的图标库存的是能画出来的东西）。补成
 *   `tabler-filled/multiply` 照样解析不了 —— 上游会报
 *   「Project-local icon not found」，整页打回。
 *   所以这里先落到**本库真有的可画对象**上（multiply → x），
 *   再补上库名：tabler-filled/x，一次成功，画面不变。
 *
 * @param {string} svg
 * @param {string} lib 本稿选定的风格库
 * @param {string} [root] 给了就能做概念翻译（核库需要它），并且**剔除**修不好的死引用
 */
export function qualifyIconRefs(svg, lib, root) {
  const src = String(svg || '')
  if (!lib) return { svg: src, renamed: [], dropped: [] }
  const renamed = []
  let out = src.replace(/data-icon\s*=\s*"([^"]+)"/g, (m, ref) => {
    const raw = String(ref || '').trim()
    if (!raw) return m
    /* ★ 带库名的引用也要翻译：模型常写 `data-icon="tabler-outline/multiply"`
       —— 库名对，名字是抽象词（库里没有）。上游会报
       「Project-local icon not found」整页打回。
       这里落到**本稿选定库**里真有的可画对象上（multiply → x）。 */
    if (raw.includes('/')) {
      if (!root) return m
      const slash = raw.indexOf('/')
      const refLib = raw.slice(0, slash).toLowerCase()
      const refName = raw.slice(slash + 1)
      /* 本来就存在 → 不动（上游 icon_sync 认这个）。 */
      if (normalizeIconRef(root, raw).ok) return m
      const hit = resolveIconName(root, lib, refName)
      if (!hit) return m
      const next = `${lib}/${hit.name}`
      renamed.push(`${raw} → ${next}`)
      return `data-icon="${next}"`
    }
    /* 裸名 → 本库真名 → 补库名。翻译不了就按原样补（留给上游报错，
       至少比裸名好：上游的报错会指名道姓说缺哪个名字）。 */
    let name = raw
    if (root) {
      const hit = resolveIconName(root, lib, raw)
      if (hit && hit.name !== raw) name = hit.name
    }
    const next = `${lib}/${name}`
    renamed.push(name === raw ? `${raw} → ${next}` : `${raw} → ${name} → ${next}`)
    return `data-icon="${next}"`
  })
  /* ★ 保险：补完库名仍然解析不了的（如模型把库名本身当图标写的
     `tabler-filled/tabler-filled`），整段 `<use/>` 就地剔除。留着它，
     icon_sync 认不出、finalize 会把**整稿**编译打挂（实测 compile-failed），
     而它本来就画不出任何东西 —— 删掉只是丢一个坏图标，页面其余不动。 */
  const dropped = []
  if (root) {
    out = out.replace(/<use\b[^>]*data-icon\s*=\s*"([^"]+)"[^>]*\/>/gi, (m0, ref) => {
      if (normalizeIconRef(root, ref).ok) return m0
      dropped.push(ref)
      return ''
    })
  }
  return { svg: out, renamed, dropped }
}

/**
 * 校准图标库：模型自己报的库，和它给的名字，可能互相矛盾。
 * 判据是「哪个库真能装下这些名字」。
 * @returns {{lib:string, switched:boolean, hits:number, total:number, best:string}}
 */
export function pickIconLibrary(root, wantedLib, wantedNames) {
  const names = [...new Set((wantedNames || []).map((n) => String(n || '').trim()).filter(Boolean))]
  const total = names.length
  const libs = STYLISTIC_LIBRARIES.filter((l) => iconNames(root, l).size > 0)
  const score = (lib) => {
    let exact = 0
    let near = 0
    for (const name of names) {
      const hit = resolveIconName(root, lib, name)
      if (!hit) continue
      if (hit.how === 'exact') exact += 1
      else near += 1
    }
    return { lib, exact, near, hits: exact + near, size: iconNames(root, lib).size }
  }
  const scored = libs.map(score)
  /* 排序：先看能装下几个（精确 + 近名），再比**精确命中**的个数，
     最后比库的大小。并列时挑更全的那个（tabler-outline 5138 > chunk-filled 641）。 */
  const best = scored.slice().sort((a, b) => (b.hits - a.hits) || (b.exact - a.exact) || (b.size - a.size))[0] || { lib: '', hits: 0, exact: 0 }
  const wanted = wantedLib && libs.includes(wantedLib) ? wantedLib : ''
  const wantedHits = wanted ? (scored.find((s) => s.lib === wanted) || { hits: 0 }).hits : 0
  /* 只在「另一个库明显更能装下这些名字」时才换：
     命中相同不换（模型选的库也是对的），一个都装不下也不换（换谁都一样）。 */
  if (wanted && best.hits > wantedHits) {
    return { lib: best.lib, switched: true, hits: best.hits, total, best: wanted }
  }
  return { lib: wanted, switched: false, hits: wantedHits, total, best: wanted || best.lib }
}

/* 讲稿里常见的语义词 —— 用来给每个库生成一份「真实存在的名字」样本，
   好让模型照着挑，而不是凭记忆写一个别的库的叫法。 */
const SEMANTIC_SEEDS = [
  'target', 'users', 'user', 'rocket', 'trending-up', 'chart-bar', 'chart-pie', 'chart-line',
  'bulb', 'clock', 'calendar', 'check', 'alert-triangle', 'home', 'building', 'briefcase',
  'map', 'phone', 'mail', 'message', 'search', 'settings', 'star', 'heart', 'flag',
  'trophy', 'award', 'coin', 'cash', 'file', 'folder', 'download', 'upload', 'link',
  'lock', 'shield', 'tool', 'wrench', 'server', 'cloud', 'database', 'code', 'book',
  'school', 'activity', 'shopping-cart', 'truck', 'plane', 'car', 'scale', 'puzzle',
  'pencil', 'bell', 'key', 'world', 'certificate', 'report', 'presentation',
]

/**
 * 每个风格库一份「真实存在的名字」样本（给提示词做词汇表）。
 * 上游说「不要加载整个目录」，所以这里给的是**一小份**，作用是让模型知道
 * 这个库的叫法长什么样 —— 不是让它穷举。
 * @returns {Array<{lib:string, count:number, sample:string[]}>}
 */
export function iconVocabulary(root, limit = 26) {
  const out = []
  for (const lib of STYLISTIC_LIBRARIES) {
    const pool = iconNames(root, lib)
    if (!pool.size) continue
    const sample = []
    for (const seed of SEMANTIC_SEEDS) {
      if (sample.length >= limit) break
      const hit = resolveIconName(root, lib, seed)
      if (hit && !sample.includes(hit.name)) sample.push(hit.name)
    }
    out.push({ lib, count: pool.size, sample })
  }
  return out
}

/**
 * 每个风格库一份「抽象词 → 本库真名」的对照表。
 *
 * 为什么单独给一张表（而不是只靠宿主事后翻译）：上游 README 的硬规矩是
 * 「按能画出来的东西找图标，不按抽象概念找」—— `multiply` / `row` / `grid`
 * 这些词**在四个库里都不存在**（实测逐个核过）。模型凭记忆写这些词，
 * 宿主只能在规划期把它换成近似的可画对象（换了画法，语义只能近似）；
 * 而模型**直接拿到对照表**就能一次写对 —— 画法本来就是模型要的东西。
 *
 * 形状：{ lib, pairs: [{concept, name}] } —— 每个概念只给这个库里**真有的**
 * 第一个候选（逐个核过库），所以提示词里的每一对都是真的。
 *
 * @returns {Array<{lib:string, pairs:Array<{concept:string,name:string}>}>}
 */
export function iconConceptTable(root) {
  const out = []
  for (const lib of STYLISTIC_LIBRARIES) {
    const pool = iconNames(root, lib)
    if (!pool.size) continue
    const pairs = []
    for (const concept of Object.keys(CONCEPT_ICONS)) {
      const hit = resolveConceptIcon(root, lib, concept)
      if (hit) pairs.push({ concept, name: hit.name })
    }
    if (pairs.length) out.push({ lib, pairs })
  }
  return out
}
