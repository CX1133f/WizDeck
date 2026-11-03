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
