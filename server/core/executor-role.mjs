/* ============================================================================
   server/core/executor-role.mjs — 把上游 Executor 的角色文件**原文**装进提示词
   ----------------------------------------------------------------------------
   为什么要读原文件而不是我们复述：ppt-master 的效果来自那几份角色文档里的规定
   （§4.3 的模块区与重叠、§2.1 的每页重读执行锁、节奏三态、图标与图表模板的继承
   方式……）。我们此前把它压缩成 8 条硬边界，产物能过编译，但**版式判断**没有被
   约束 —— 这正是「结构对了、看着还是不像」的地方。压缩版是兜底，原文才是还原。

   读取集合与上游 SKILL/generate-pptx 的要求一致：
     executor-base.md + shared-standards-core.md + semantic-svg.md
     + modes/<mode>.md + visual-styles/<style>.md（存在才加）
     + 按需的 executor-table.md / executor-chart.md / executor-structure.md
   文件都在 `vendor/ppt-master-main/skills/ppt-master/references/` 下，进程内缓存
   一次（同一次生成里逐页复用，不再重复读盘）。
   ========================================================================= */
import fs from 'node:fs'
import path from 'node:path'

import { skillPaths } from './pm-project.mjs'

const cache = new Map()
const readDoc = (file) => {
  if (cache.has(file)) return cache.get(file)
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { text = '' }
  cache.set(file, text)
  return text
}

/** 从执行锁里取出某一节的某个 key（`- key: value`）。 */
export function lockValue(lock, section, key) {
  const sec = new RegExp(`^## ${section}$([\\s\\S]*?)(?=^## |$)`, 'm').exec(String(lock || ''))
  if (!sec) return ''
  const m = new RegExp(`^- ${key}:\\s*(.+)$`, 'm').exec(sec[1])
  return m ? m[1].trim() : ''
}

/** 执行锁里的图标声明：库 + 已验过名的清单。library 为 none 时本页没有图标画法。 */
export function lockIcons(lock) {
  const library = (lockValue(lock, 'icons', 'library') || '').trim()
  if (!library || library === 'none') return { library: '', inventory: [], strokeWidth: '' }
  const inventory = (lockValue(lock, 'icons', 'inventory') || '')
    .split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
  const strokeWidth = (lockValue(lock, 'icons', 'stroke_width') || '').trim()
  return { library, inventory, strokeWidth }
}

/**
 * 图标的写法（上游 templates/icons/README.md 的占位约定）。
 * 执行者写占位符，`icon_sync.py` 把选中的图标落进项目的 icons/ 池子，
 * `finalize_svg.py` 再嵌入 —— 导出时它们是原生形状，不是图片。
 */
export function iconGuidance(icons) {
  if (!icons || !icons.library) return ''
  return [
    `## 图标（上游画法）`,
    `本次的图标库：**${icons.library}**（一份稿只用这一个库，不准混用别的库）。`,
    `写法是占位符，finalize 会把它嵌成原生形状：`,
    `<use data-icon="${icons.library}/home" x="108" y="163" width="44" height="44" fill="#2F80ED"/>`,
    `· 只能用这些名字：${icons.inventory.join(' / ') || '（本次没有可用图标）'}；名字写错会被剔掉，等于没画。`,
    `· \`x/y/width/height\` 必须是正数单位值；\`fill\` 用色板里的值${icons.strokeWidth ? `；这一库是线框图标，描边宽度按 ${icons.strokeWidth}` : ''}。`,
    `· 图标只服务语义：一个要点配一个，别为了填满角落硬塞。`,
  ].join('\n')
}

/**
 * 组装这一稿的 Executor 角色提示词。
 *
 * @param {{root:string, lock:string, kinds?:string[], styleBrief?:string}} input
 * @returns {{system:string, files:string[], missing:string[]}}  files 为实际读到的文档
 */
export function executorRole(input) {
  const p = skillPaths(input.root)
  const refs = p.references
  const mode = (lockValue(input.lock, 'mode', 'mode') || '').toLowerCase()
  const style = (lockValue(input.lock, 'visual_style', 'visual_style') || '').toLowerCase()
  const kinds = input.kinds || []
  const wanted = [
    'executor-base.md',
    'shared-standards-core.md',
    'semantic-svg.md',
  ]
  if (mode) wanted.push(path.join('modes', `${mode}.md`))
  if (style) wanted.push(path.join('visual-styles', `${style}.md`))
  /* 上游按页面内容分册：有表格页才读 executor-table.md，有图表页才读
     executor-chart.md —— 与它的「按需惰性加载」一致，也省 token。 */
  if (kinds.includes('table')) wanted.push('executor-table.md')
  if (kinds.includes('chart')) wanted.push('executor-chart.md')

  const files = []
  const missing = []
  for (const rel of wanted) {
    const abs = path.join(refs, rel)
    const text = readDoc(abs)
    if (text) files.push({ rel, text })
    else missing.push(rel)
  }

  const head = [
    `# 你的角色：ppt-master 的 Executor（执行者）`,
    `下面这几份是**上游原文的角色规范**，本次生成以它们为准；与你的习惯冲突时按规范来。`,
    files.map((f) => `§${f.rel}`).join(' / '),
    ``,
  ]
  const body = files.map((f) => `--- 角色规范：${f.rel} ---\n${f.text.trim()}\n`).join('\n\n')
  const tail = [
    ``,
    ...(input.styleBrief ? [
      `# 本次的风格方法（ppt-master 的 style 工作区：论证怎么走、页面角色、构图与密度习惯）`,
      input.styleBrief,
      `★ 风格是**全篇一致**的：同样的角色、同样的构图习惯、同样的颜色分工，换页不要换脾气。`,
      ``,
    ] : []),
    iconGuidance(lockIcons(input.lock)),
    ``,
    `# 宿主的执行约定（这几条是这条产品链特有的）`,
    `1. **一次只出一页**：用户提示里给定了这一页的任务与页序，只输出**这一页的完整 SVG**，不要 markdown 围栏、不要解释、不要第二页。`,
    `2. 根元素必须带 \`data-pptx-page-role\`（封面 cover / 章节 section / 内容 content / 收尾 ending），\`viewBox\` 与执行锁的 canvas 一致。`,
    `3. 颜色、字体、字号**只从用户提示里附上的 spec_lock.md 取**（上游 §2.1：每页生成前必须重读执行锁）。`,
    `4. 数据页（表格 / 图表）**不要自己画表格或图表**：留一个约定 id 的数据区组，引擎会把它换成 PowerPoint 的真表格 / 真图表。`,
    `   数据区的写法见用户提示中的槽位协议。四个坐标要与数据区实际位置一致。`,
    `5. 每个可见的根级 \`<g>\` 带 \`data-pptx-bounds="x y w h"\`，根组互不重叠。`,
    missing.length ? `（注意：本次没有读到这些规范文件：${missing.join('、')} —— 按其余规范执行。）` : '',
  ].filter(Boolean)

  return { system: [...head, body, ...tail].join('\n'), files: files.map((f) => f.rel), missing }
}

/**
 * 宿主侧的补充说明里，数据区槽位协议这一段（协议本身是宿主的，不是上游的）。
 *
 * 占位框的填充与描边**必须取自契约色板**。
 *
 * 为什么：这里原来写死了 `#F4F7FB` / `#9AA3AD`，而这两个值**不在锁的色板里**
 * （锁里的是 background #FFFFFF / divider #5A6B82）。模型照着示例抄，审计就判
 * 「颜色 #f4f7fb 不在色板里，请改用 #FFFFFF」—— 每一张数据页都要因此**重做一遍**
 * （实测：一次真实跑里这一条就吃掉了一整页 320 秒的生成时间）。
 * 也就是说，宿主自己的示例保证了每个数据页被打回一次。
 *
 * 所以占位框改用色板里的颜色：浅的当填充、深的当描边。
 */
export function slotProtocol(slotId, colors = {}) {
  const fill = String(colors.fill || '#FFFFFF').toUpperCase()
  const stroke = String(colors.stroke || '#5A6B82').toUpperCase()
  return [
    `## 数据区槽位协议（宿主）`,
    `在这一页里留出一块数据区，固定写法：`,
    `<g id="${slotId}" data-pptx-bounds="x y w h">`,
    `  <rect x="x" y="y" width="w" height="h" fill="${fill}" stroke="${stroke}" stroke-dasharray="10 8"/>`,
    `</g>`,
    `- 引擎把这块换成**真表格 / 真图表**（在 PowerPoint 里可编辑、可改数），所以你只画版面：这块放哪、多大、四周配什么。`,
    `- 不要画表格线、格子、数字、柱子 —— 那是引擎的事。`,
    `- 占位框的填充与描边已经用的是**色板里的值**，照抄即可，不要自创颜色。`,
  ].join('\n')
}
