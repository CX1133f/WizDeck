/* ============================================================================
   server/core/design.mjs — 把设计交给模型：逐页产出 ppt-master 合同 SVG
   ----------------------------------------------------------------------------
   为什么要有这一步：产品原来的生成链是「模型只填槽位，版式由 expandDoc 确定性
   排出来」，所以产物结构上是原生的、观感上是模板的（实测一份生成稿：卡片文字
   填充率 8%~27%、正文 13pt、同级强调色随机）。ppt-master 的效果来自模型逐页写
   绝对坐标 SVG，而它的编译器本来就 vendored 在这里 —— 缺的只是「谁来写 SVG」。

   闭环（已实测，见 scripts/test-design-route.mjs）：
     模型 → 合同 SVG →（引擎注入原生对象）→ native.compile（ppt-master）→ .pptx
          → convertPptx（TS 转换器回读）→ bento 可编辑文档
   回读保住的东西：位置 / 字号 / 字族 / 字重 / 颜色 / 对齐 / groupId（分组不丢）。

   这一层现在多干两件事，都是「让 ppt-master 当生成器」的关键：

     1. **风格**（styles.mjs）：ppt-master 的 style 工作区 —— 一套沟通方法 +
        视觉默认值。方法层进提示词（论证纪律、页面角色、构图/密度/装饰/颜色
        分工），色板进契约。没有这一层，每页各自发挥，观感就随机。
     2. **原生对象**（native-objects.mjs）：模型只画版面（留一个约定 id 的
        数据区），引擎拿大纲里的数据把它换成 PowerPoint 的**真表格 / 真图表**
        （`data-pptx-replace-with` + JSON 载荷）。分工是：模型决定版面，引擎
        保证原生性 —— 模型不写 JSON 载荷（缺字段会被编译器直接拒）。

   提示词只带**硬边界**，不带技巧清单：契约本身是 fail-closed 的封闭语法，
   完整语法在 vendor 的 scripts/docs/svg-contract.md，这里复述的是模型一定会
   踩的那几条 —— 每条都对应一次真实的编译拒绝或 §1/§4.3 的原文规定。
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'

import { AppError } from './errors.mjs'
import { THEMES } from './build-deck.mjs'
import { thinkingBody } from './ai.mjs'
import { auditSvg, buildContract, contractLines, inventorySvg, parseColor, repairSvg, scaleRolePairs } from './theme.mjs'
import { createQuality, formatForCanvas } from './quality.mjs'
import { getStyle, styleBrief } from './styles.mjs'
import { auditNativeObjects, injectNativeObjects, SLOT_ID } from './native-objects.mjs'
import { expandModuleBounds, parseOverflowErrors, rootGroups } from './svg-bounds.mjs'
import { inspectPptx } from './pptx-inspect.mjs'
import { createPmProject, skillPaths } from './pm-project.mjs'
import { applyOutlineEdits, buildArtifacts } from './strategist.mjs'
import { executorRole, lockValue, slotProtocol } from './executor-role.mjs'
import { syncableRefs, usedIconRefs, qualifyIconRefs } from './icon-catalog.mjs'
import { brandBrief, brandPalette, getBrand } from './brands.mjs'
import {
  acquireImages, collectImageFiles, imageBrief, normalizeImageMode, patchImageSection, patchLockImages,
  poolForPage, validateImageRefs,
} from './images.mjs'
import { narrationCapability } from './narration.mjs'

/** 默认画布：与 compile_svg.py 的 expected_viewbox 对齐（1920×1080）。 */
export const DEFAULT_SIZE = { width: 1920, height: 1080 }

/**
 * 逐页并发的默认档位。
 *
 * 为什么是 9：这一阶段每页一次模型调用，实测 94~230 秒，而各页之间没有依赖 ——
 * 并发是最直接的提速手段。
 *
 * ★ 实测（api.xiaomimimo.com · mimo-v2.6-flash · 同一份逐页提示词）：
 *     并发 1 → 9 页要跑九趟；并发 3 → 三趟；并发 6 → 两趟；并发 9 → 一趟。
 *   这个端点**扛得住**：并发拉到 9 也没有出现 429/5xx，单页耗时只从
 *   215 秒涨到 275 秒（多了一点点排队），墙钟省下的是整整两趟。
 *   早先写「再高会限流」是保守估计，实测没有发生 —— 所以默认从 3 提到 9。
 *
 * ★ 为什么不是「越高越好」：同一个 MaaS 端点的并发会排队，排队久了会触发
 *   传输层重试，反而更慢。9 是实测没有排队失控的那一档。
 *   实际并发还会被页数夹住（下面 min(档位, 页数)），3 页的稿子只跑 3 路。
 *   部署方可以用 WIZDECK_DESIGN_CONCURRENCY 调（1~12）。
 */
export const DEFAULT_PAGE_CONCURRENCY = 9

/**
 * 数据区占位框该用哪两个颜色 —— **取自契约色板**。
 *
 * 为什么不能写死：宿主自己给的示例如果不在色板里，模型照抄就**一定**会被审计
 * 判越界（实测：「颜色 #f4f7fb 不在色板里，请改用 #FFFFFF」—— 每个数据页都要
 * 因此重做一遍，一整页 320 秒）。也就是说，宿主自己的示例保证了每个数据页被打回。
 *
 * 取法：填充用**页面底色**（占位框就该看着像一块空地），描边用**分隔线色**；
 * 两者不在色板里就退回色板里最浅的当填充、最深的当描边。
 */
function slotColors(contract) {
  const roles = (contract && contract.roles) || {}
  const list = ((contract && contract.colors) || [])
    .map((c) => String(c || '').trim().toUpperCase())
    .filter((h) => /^#[0-9A-F]{6}$/.test(h))
  const pick = (want, fallback) => {
    const w = String(want || '').trim().toUpperCase()
    return /^#[0-9A-F]{6}$/.test(w) && list.includes(w) ? w : fallback
  }
  const lum = (hex) => {
    const c = parseColor(hex)
    return c ? (0.299 * c.r + 0.587 * c.g + 0.114 * c.b) : 255
  }
  const sorted = list.slice().sort((a, b) => lum(b) - lum(a))   // 亮 → 暗
  return {
    fill: pick(roles.field, sorted[0] || '#FFFFFF'),
    stroke: pick(roles.border, pick(roles.muted, sorted[sorted.length - 1] || '#5A6B82')),
  }
}

/**
 * 全篇级锚点：每一页都拿到的**同一份**配色分工与字号阶梯。
 *
 * 为什么需要它：逐页改成并发之后，「上一页用了什么」这条链就不存在了 ——
 * 第 N 页完全可能在第 N-1 页画完之前就动笔。串行版靠那条链维持跨页一致，
 * 并发版要靠**同一份真值**：每页都对齐契约里的语义角色分工。
 *
 * 为什么这比链式更稳：链式会把第一页的漂移一路传下去（第 1 页把强调色用错 →
 * 第 2 页照着错色画 → 全篇都错）；锚点是每页各自对齐同一份真值，漂移没有传播
 * 路径。而且上游自己的规矩也是「按锁画」（§2.1：每页生成前重读执行锁），
 * 不是「按上一页画」。
 */
export function deckAnchor(contract) {
  const r = (contract && contract.roles) || {}
  const roles = [
    ['底色', 'field'], ['正文', 'ink'], ['次要文字', 'muted'],
    ['强调', 'accent'], ['次强调', 'accent2'], ['分区底', 'surface'], ['分隔线', 'border'],
  ]
  const parts = []
  for (const [label, key] of roles) {
    const v = r[key]
    if (v && /^#[0-9A-Fa-f]{6}$/.test(String(v))) parts.push(`${label} ${String(v).toUpperCase()}`)
  }
  const sizes = (contract && contract.sizes) || []
  return [
    parts.length ? `全篇配色分工（每一页都用这一套，不要换）：${parts.join('；')}` : '',
    sizes.length ? `字号只用这几档：${sizes.join(' / ')}px` : '',
  ].filter(Boolean).join('。')
}

/**
 * 一页的**强调色**：这一页用得最多的、且不是中性色的那个颜色。
 *
 * 中性色怎么认：① 契约里明确是中性分工的（底 / 正文 / 次要文字 / 分隔线）；
 * ② 极亮或极暗的（近白与近黑 —— 那是背景与标题带，不是强调）。
 * 剩下的才是「这一页在强调什么」。
 */
export function emphasisColor(svg, contract) {
  const r = (contract && contract.roles) || {}
  const neutral = new Set([r.field, r.surface, r.ink, r.muted, r.border, r.dominant]
    .filter(Boolean).map((c) => String(c).toUpperCase()))
  const inv = inventorySvg(svg)
  let best = ''
  let bestN = 0
  for (const c of inv.colors) {
    const hex = String(c.hex).toUpperCase()
    if (neutral.has(hex)) continue
    const col = parseColor(hex)
    if (!col) continue
    const lum = (0.299 * col.r + 0.587 * col.g + 0.114 * col.b) / 255
    if (lum >= 0.88 || lum <= 0.18) continue        /* 近白 / 近黑 = 背景与标题带 */
    if (c.count > bestN) { best = hex; bestN = c.count }
  }
  return best
}

/**
 * 全篇强调色漂移检测 —— 并发化之后补的那道闸门。
 *
 * 串行版靠「把上一页用的颜色告诉下一页」维持一致；并发版改成全篇锚点，锚点是
 * **建议**不是强制 —— 模型仍可能把强调色用错（这一页拿橙、别的页拿蓝）。
 * 这里把这种漂移**查出来**并说清楚，而不是默默放过去。
 *
 * 判据保守：只有「少数派明显是少数派」才报（少数派 × 3 ≤ 主流）。两边一样多
 * 说明是各有道理的分歧，不报 —— 宁可漏报也不要给用户添一条假警报。
 *
 * @param {Array<{page:number, emphasis:string}>} entries 每页的强调色
 * @returns {Array<{page:number, color:string, consensus:string}>}
 */
export function deckColorDrift(entries) {
  const withColor = (entries || []).filter((e) => e && e.emphasis)
  if (withColor.length < 2) return []
  const count = new Map()
  for (const e of withColor) count.set(e.emphasis, (count.get(e.emphasis) || 0) + 1)
  let consensus = ''
  let bestN = 0
  for (const [c, n] of count) if (n > bestN) { consensus = c; bestN = n }
  /* 少数派的规模：只看**不是**主流色那几个颜色的最大页数。
     （这里要按颜色排除，不能按数值排除 —— 否则主流色自己那一份也会被算进去。） */
  const rest = [...count.entries()].filter(([c]) => c !== consensus).map(([, n]) => n)
  const second = rest.length ? Math.max(...rest) : 0
  if (second * 3 > bestN) return []                 /* 分歧不够明显，不报 */
  return withColor.filter((e) => e.emphasis !== consensus)
    .map((e) => ({ page: e.page, color: e.emphasis, consensus }))
}

/**
 * 系统提示词。规则来源逐条标注，避免日后有人「凭感觉」加约束。
 * §1.0 / §4.3 = vendor references/shared-standards-core.md 的章节号。
 * 实测 = 本仓库跑 compile_svg.py 时被拒的真实报错。
 *
 * @param {{width:number,height:number}} size 画布
 * @param {object} contract 设计契约（色板 / 字号阶梯 / 页型）
 * @param {object} [style] ppt-master 风格（方法 + 视觉默认值）
 */
export function contractPrompt(size, contract, style, opts = {}) {
  const { width, height } = size
  const slot = slotColors(contract)
  return [
    `你是一名演示版面设计师。为给定的一页产出**一份完整、可独立解析的 SVG**，画布 ${width}×${height}。`,
    `只输出 SVG 本身：不要 markdown 代码围栏，不要解释文字，不要 <html>/<body> 包裹。`,
    ``,
    `## 本次课件的设计契约（先照它做，再谈你的发挥）`,
    contract ? contractLines(contract) : '（本次没有预设契约，请自行保持全篇一致）',
    ``,
    ...(style ? [
      `## 本次课件的叙事与视觉风格（ppt-master 的风格方法，整篇都要像它）`,
      styleBrief(style),
      `★ 风格是**全篇一致**的：同样的角色、同样的构图习惯、同样的颜色分工，换页不要换脾气。`,
      ``,
    ] : []),
    `## 必须（违反即编译失败）`,
    `1. 根元素：\`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">\``,
    `1b. 根元素上还要声明这一页的角色：\`data-pptx-page-role="cover|toc|section|content|ending"\``,
    `   （上游 semantic-svg.md 的硬规则：flat 版式必须声明页面角色，编译器据此决定`,
    `   母版/版式之外的行为。缺了它，上游检查器会判「page SVG is missing root`,
    `   data-pptx-page-role」。每页该用哪个角色会写在用户提示里。）`,
    `2. SVG 是严格 XML（§1.0）：破折号、©、®、→、·、省略号、全角标点等**一律写原生 Unicode 字符**（— – © ® → · …）；`,
    `   禁止 HTML 命名实体（&mdash; &ndash; &copy; &rarr; &nbsp; &hellip; &bull; 等）。`,
    `   \`&\` \`<\` \`>\` 只能以 XML 实体出现：&amp; &lt; &gt; &quot; &apos;（例：R&amp;D、error &lt; 5%）。`,
    `3. 每个可见的**根级** \`<g>\` 必须声明 \`data-pptx-bounds="x y w h"\`（正数，根坐标系），`,
    `   它是这一格的版面模块区。根组之间**重叠不得超过 1px**（§4.3，超过即 fail）。`,
    `4. 一个逻辑单元一个根 \`<g id="...">\`：卡片 = 底板 + 图标 + 标题 + 正文；页面标题单独成组。`,
    `   背景图、整幅压色/装饰矩形可以留在根上，但要给稳定 id 与 \`data-pptx-role="background"\`/\`"decoration"\`。`,
    `5. 文字不得溢出它的模块区超过 5%（超过即 fail）。按字号估算行数再决定框高，不要靠裁切。`,
    `   ★ 更要紧的是：检查器连**文字比 bounds 高出 1.6px**（0.8%）都会拒，`,
    `   所以 data-pptx-bounds 要比文字实际占的地方**宽一圈**，四周各留 10% 余量。`,
    `5b. ★ **同一段的多行怎么写**：各写一个并列的 \`<text>\`（x 相同、y 按行距递增），`,
    `   上游的 flatten_tspan 会把它们自动合并成一段（它只会给一句建议，不是错误）。`,
    `   ★ **不要用 \`<tspan>\`**：带 x/y/dy 的 tspan 必须是 \`<text>\` 的直接子元素，`,
    `   一旦写成 tspan 套 tspan，上游直接判「contains a nested <tspan> with x」，整页重问。`,
    `   语义上独立的文字框（标题 / 注解 / 另一个卡片）本来就该各写各的 \`<text>\`。`,
    `6. 禁止：\`@font-face\`；\`<style>\` 里的外部字体；\`<foreignObject>\`；\`<script>\`；外链 \`<image href="http..."\`。`,
    ...(opts.images ? [
      `6b. 这一稿**有配图**：只能用本页提示里列出的图片文件，写法固定为`,
      `    \`<image href="../images/<文件名>" x="…" y="…" width="…" height="…" preserveAspectRatio="xMidYMid slice"/>\``,
      `    —— \`width\` / \`height\` 必须显式为正数；\`preserveAspectRatio\` 用 \`xMidYMid slice\`（铺满裁切）`,
      `    或 \`xMidYMid meet\`（完整显示）。外链、绝对路径、不在清单里的文件名一律不行。`,
    ] : []),
    `7. \`filter\`（阴影/模糊）只能挂在 rect / circle / image / path / polygon / text 上，`,
    `   **不能挂在 \`<g>\` 上**（实测报错：supported native targets are rect, circle, image, path, polygon, text…）。`,
    `8. 渐变（\`objectBoundingBox\` 语义）**不含描边宽度**：不要给零高度的 \`<line>\` 挂渐变描边`,
    `   （实测报错：has zero intrinsic height ... will not render）。要渐变条就写有高度的填充矩形或 path。`,
    ``,
    `## 数据页（表格 / 图表）：留出数据区，**不要自己画表**`,
    `这一页是**表格页**（或图表页）时，版面上要留出一块数据区，固定写法：`,
    `<g id="${SLOT_ID}" data-pptx-bounds="x y w h">`,
    `  <rect x="x" y="y" width="w" height="h" fill="${slot.fill}" stroke="${slot.stroke}" stroke-dasharray="10 8"/>`,
    `</g>`,
    `- 引擎会把这块换成 PowerPoint 的**真表格 / 真图表**（在 PowerPoint 里可编辑、可改数）。`,
    `- 所以你**不要**画表格线、格子、数字、柱子 —— 那是引擎的事；`,
    `- 你负责的是**版面**：这块放哪、多大、四周配什么（标题、结论句、注解、来源）。`,
    `- 四个坐标要与数据区实际占的位置**一致**（引擎照它放真对象），`,
    `  并且数据区不能与其它根组重叠（根组之间重叠超过 1px 即编译失败）。`,
    `- 数据区要占页面主要面积，不要塞在角落；它与页面标题分开成组。`,
    ``,
    `## 版面判断（这是你该做的部分，不是模板给的）`,
    `- 每页先定一个视觉重心，再决定其余元素如何退让；不要「每页都是等分卡片网格」。`,
    `- ★ 一页只说一件事：最多 8 个元素（标题 / 要点 / 装饰合计）。`,
    `  这不是限制艺术性，而是让这一页真的能被一眼扫完 —— 页一多、元素一密，读者就放弃了。`,
    `- ★ SVG 要紧凑：不要写注释、不要为了换行而换行、id 取短名、不要写用不上的属性。`,
    `  同样的画面，输出短一半，上游就能快一倍。`,
    ...(contract && contract.sizes && contract.sizes.length ? [
      /* ★ 这里只给「哪一档干什么」，**不给「标题该几倍」**这种要模型自己算的规则。
         自算出来的值不在阶梯里：正文 20px 的 1.8~2.6 倍是 36~52px，阶梯是
         20/30/46/80/220，一个都对不上。模型照着倍数做，就等于保证每一页都被
         打回重做一次（实测一次真实调用 ≈300 秒）。
         同样地，这里**不举任何越界的数字做反例** —— 提示词里出现的每一个字号
         都会被模型当成可用值照抄。 */
      `- ★ **字号只能取下面这几档，用途已经定好，照抄就行，不要自己算倍数**：`,
      ...scaleRolePairs(contract.sizes).map((p) => `  - ${p.px}px —— ${p.label}`),
      `- 这几档之外的任何值（两档之间的中间值）一律算越界，要重做整页 ——`,
      `  按上面这几档挑，不要自己算。`,
    ] : [
      /* 没有契约（只有测试会走到）时退回一条通用规则。 */
      `- 字号要有层级：正文不小于画布高度的 2.4%（本页即 ${Math.round(height * 0.024)}px 起），`,
      `  标题取正文的 1.8~2.6 倍，展示级数字可以更大但要退到背景层。`,
    ]),
    `- 强调色只服务语义：同一层级的并列元素要么同色，要么按序号有明确递进关系，不得随机。`,
    `- 容器高度跟着内容走：不要让容器出现大片空区（容器内文字面积占容器面积低于 40% 视为失衡）。`,
  ].join('\n')
}

/** 数据页的数据摘要：模型要围着它写标题与注解，所以得知道数据长什么样。 */
function dataBrief(page) {
  if (!page) return ''
  if (page.table) {
    const t = page.table
    const cols = (t.columns || []).join(' / ')
    const sample = (t.rows || []).slice(0, 2).map((r) => (r || []).join('·')).join('；')
    return `这一页的数据（引擎会换成真表格，你只管版面）：${(t.columns || []).length} 列（${cols}）× ${(t.rows || []).length} 行。行内容例如：${sample}`
  }
  if (page.chart) {
    const c = page.chart
    const s = (c.series || []).map((x) => `${x.name}: ${(x.values || []).join(',')}`).join('；')
    return `这一页的数据（引擎会换成真图表，你只管版面）：${(c.categories || []).length} 个分类（${(c.categories || []).join(' / ')}），${(c.series || []).length} 个系列（${s}），图形用 ${c.type || 'column'}`
  }
  return ''
}

/** 宿主页型 → 上游的页面角色（semantic-svg.md：flat 版式必须声明）。 */
export function pageRole(kind) {
  if (kind === 'cover') return 'cover'
  if (kind === 'section') return 'section'
  if (kind === 'closing') return 'ending'
  return 'content'
}

/**
 * 每页的用户提示。
 *
 * 三段式：**宿主的内容**（这一页是什么，以人改过的大纲为准）+ **上游的页 brief**
 * （方法层：这页要讲什么、听众要有什么变化）+ **宿主的落地要求**（页型 / 数据
 * 槽位协议 / 页面角色）。
 *
 * 有上游 brief 时（`brief` 非空），中间那段是**上游自己的页 brief** ——
 * 那是 `project_manager.py page-context` 从 design_spec.md §IX 与 spec_lock.md
 * 切出来的结构化投影（Audience move / Relationships / Composition / Core message
 * / Content + 本页节奏 + deck 级锚点）。我们不再自己编一套「这页要讲什么」的
 * 模板：上游的方法怎么定的，这里就怎么喂。
 *
 * 但**内容那一段永远在**：brief 是投影，人改过的大纲才是权威；没有 Python
 * （拿不到 brief）时，它更是模型唯一拿得到的内容。
 */
export function pagePrompt({ topic, title, outline, index, size, theme, kind, anchor, style, brief, globalCtx, lock, template, images, brandText, iconLibrary }) {
  const page = outline[index] || {}
  const plan = outline
    .map((o, i) => `${i === index ? '▶' : ' '} ${i + 1}. ${o.title || o.name || ''}`)
    .join('\n')
  const dataKind = kind === 'table' ? '表格页' : kind === 'chart' ? '图表页' : ''
  const briefBlock = brief && brief.brief_markdown ? brief.brief_markdown : ''
  const globalLines = globalCtx ? [
    globalCtx.communication && globalCtx.communication.audience ? `- 受众：${globalCtx.communication.audience}` : '',
    globalCtx.communication && globalCtx.communication.objective ? `- 沟通目标：${globalCtx.communication.objective}` : '',
    globalCtx.communication && globalCtx.communication.core_message ? `- 核心信息：${globalCtx.communication.core_message}` : '',
    globalCtx.communication && globalCtx.communication.consumption_mode ? `- 阅读模式：${globalCtx.communication.consumption_mode}` : '',
    globalCtx.canvas && globalCtx.canvas.viewBox ? `- 画布：${globalCtx.canvas.viewBox}` : '',
    globalCtx.mode ? `- 叙事模式：${globalCtx.mode}` : '',
    globalCtx.visual_style ? `- 视觉风格：${globalCtx.visual_style}` : '',
    globalCtx.colors ? `- 色板（只用这些）：${Object.values(globalCtx.colors).join(' ')}` : '',
    globalCtx.typography ? `- 字体与字号锚点：${globalCtx.typography.body_family || globalCtx.typography.font_family || ''} / 正文 ${globalCtx.typography.body}px / 页标题 ${globalCtx.typography.title}px` : '',
    brief && brief.rhythm ? `- 本页节奏：**${brief.rhythm}**（anchor=结构性页 / dense=信息密集 / breathing=低密度停顿 —— 这一页该有多满，按它来）` : '',
  ].filter(Boolean) : []

  /* 宿主的渲染要求（上游的 §IX 里没有「页型」与数据槽位协议 —— 那是宿主自己的
     落地词表，两边都要说清：上游管「这页讲什么」，宿主管「这页怎么落地」）。 */
  const hostBlock = [
    `## 这一页的落地要求（宿主）`,
    `页型：**${kind || 'bullets'}**（${kind === 'cover' ? '封面：要有主视觉与钩子' : kind === 'section' ? '章节过渡：一次只说一件事' : kind === 'closing' ? '收尾：给出落点，不要写「谢谢观看」' : kind === 'two-col' ? '两栏对照：左右分明' : kind === 'cards' ? '并列卡片：同级要素同形同重' : kind === 'stats' ? '关键数字：大字 + 短注解' : kind === 'quote' ? '引用：一句话 + 出处' : '要点页：一眼能扫完'})`,
    `根 \`<svg>\` 上声明 \`data-pptx-page-role="${pageRole(kind)}"\``,
    dataKind ? `★ 本页是**${dataKind}**：版面里必须留出一块数据区，固定写法 \`<g id="${SLOT_ID}" data-pptx-bounds="x y w h">\`，里面画一个浅色描边框占位即可。**不要自己画表格或图表**，引擎会把它换成原生对象。` : '',
    page.note ? `演讲备注（不必画进图里）：${page.note}` : '',
    theme ? `配色基调：${theme}` : '',
    /* 品牌身份：颜色分工、字体、语气、图标家族 —— 与风格（方法）叠加，身份优先。 */
    brandText ? `本次品牌身份（守住它）：${brandText.split('\n').join('；')}` : '',
    /* 图标：规划期选过库、逐个验过名，这里只给**这一页**该用的那几个。
       ★ 写法必须给全：上游要的是「库/名字」的完整标识
       （`data-icon="tabler-outline/chart-bar"`），只写名字会被判
       「data-icon must be a complete project-local library/name identifier」整页打回。 */
    (page.icons && page.icons.length)
      ? `本页可用的图标（写成 \`<use data-icon="${iconLibrary ? `${iconLibrary}/` : ''}<名字>" x="…" y="…" width="40" height="40" fill="…"/>\`，**只用这几个**：${(iconLibrary ? page.icons.map((n) => `${iconLibrary}/${n}`) : page.icons).join(' / ')}）`
      : '',
    style ? `本次风格：${style}（全篇保持这个方法与视觉习惯）` : '',
    /* 跨页一致：并发化之后没有「上一页」可参考，每页拿到**同一份**全篇锚点
       （契约里的语义角色分工 + 字号阶梯）。它比「上一页用了什么」更稳：漂移
       不会被一路传下去。 */
    anchor ? `全篇统一（每一页都照这一份，不要换）：${anchor}` : '',
  ].filter(Boolean)

  /* 宿主的**权威内容**：这一页到底是什么。
     上游 brief 是「方法层」（这页要讲什么、听众要有什么变化），但内容本身以
     人改过的大纲为准 —— 人在大纲里改的就是这里，也是没有 Python（拿不到
     brief）时模型唯一拿得到的内容。不能省。 */
  const points = Array.isArray(page.points) && page.points.length
    ? page.points
    : (Array.isArray(page.bullets) ? page.bullets : [])
  const contentBlock = [
    `## 第 ${index + 1} 页（共 ${outline.length} 页）——你要画的就是这一页`,
    `页标题：${page.title || page.name || ''}`,
    page.core_message ? `核心信息：${page.core_message}` : '',
    page.purpose ? `本页要说明：${page.purpose}` : '',
    points.length
      ? `要点（可增删合并，但要覆盖）：\n${points.map((b) => `  - ${typeof b === 'string' ? b : (b && (b.text || b.label)) || ''}`).join('\n')}`
      : '',
    dataBrief(page),
  ].filter(Boolean)

  return [
    `课件主题：${topic || '（未给出）'}`,
    `整套课件的页序（▶ 是你要画的这页）：`,
    plan,
    ``,
    ...contentBlock,
    ``,
    ...(briefBlock ? [
      `## 本页的任务（上游的页 brief —— 这一页要讲什么、听众要有什么变化）`,
      briefBlock,
      ``,
      ...(globalLines.length ? [`## 这一稿的上下文（跨页锚点，全篇一致）`, ...globalLines, ``] : []),
    ] : []),
    /* 上游 §2.1 的硬规矩：**每页生成前重读执行锁**。这里逐页附锁的全文（不是缓存
       的摘要）—— 锁可能被人改过，也在提示里保持「值的唯一来源」这件事。 */
    ...(lock ? [`## 执行锁（spec_lock.md：颜色 / 字体 / 字号角色锚点 / 节奏，只用这里的值）`, lock, ``] : []),
    ...(dataKind ? [slotProtocol(SLOT_ID, {
      /* 占位框的颜色从**执行锁**里取：锁是模型看得到的唯一权威来源，写死的
         颜色不在色板里会让每个数据页都被打回一次（见 slotProtocol 的注释）。 */
      fill: lockValue(lock, 'colors', 'background'),
      stroke: lockValue(lock, 'colors', 'divider'),
    }), ``] : []),
    ...(images && images.length ? [imageBrief(images), ``] : []),
    ...(template ? [templateBlock(template), ``] : []),
    ...hostBlock,
    ``,
    `画布 ${size.width}×${size.height}。只输出这一页的 SVG。`,
  ].filter(Boolean).join('\n')
}

/* ── 校验器 ─────────────────────────────────────────────────────────────── */

/* 上游给这些角色的根组开了「重叠豁免」（checker.py 的 _STRUCTURAL_ROLES）：
   整幅底色、页眉页脚、装饰件本来就压着内容，不算模块区打架。宿主提前拦的
   时候必须用同一份名单，否则模型照提示词画整幅底色就被白打回一次。 */
const STRUCTURAL_ROLES = new Set([
  'background', 'chrome', 'decoration', 'footer', 'header', 'logo', 'page-number', 'watermark',
])

const NAMED_ENTITIES = /&(?:mdash|ndash|copy|reg|hellip|rarr|larr|harr|middot|nbsp|bull|lsquo|rsquo|ldquo|rdquo|minus|deg|plusmn|times|divide|frac12|sup2|sup3|eacute|agrave|uuml|ccedil|ordm|sect|para|dagger|permil|euro|pound|yen|cent);/g
/* 根级 <g> 的扫描搬到了 svg-bounds.mjs（越界就地修要用同一份实现，别写两套）。 */

/**
 * 产出前的本地校验。目的是**省一次模型往返**：模型最常见的错法在这里就挡掉，
 * 并把具体原因回喂给它重试。真正的权威仍是编译器（fail-closed）。
 */
export function validateSvg(svg, size = DEFAULT_SIZE, imagePool = []) {
  const errors = []
  const warnings = []
  const text = String(svg || '')

  if (!/<svg[\s>]/i.test(text)) errors.push('没有 <svg> 根元素')
  if (text.trim().startsWith('```')) errors.push('输出被 markdown 围栏包住了')
  if (!/viewBox\s*=\s*"0 0 \d+ \d+"/.test(text)) errors.push('缺少 viewBox="0 0 W H"')
  else {
    const vb = /viewBox\s*=\s*"0 0 (\d+) (\d+)"/.exec(text)
    if (vb && (Number(vb[1]) !== size.width || Number(vb[2]) !== size.height)) {
      errors.push(`viewBox 是 ${vb[1]}×${vb[2]}，必须是 ${size.width}×${size.height}`)
    }
  }
  const named = text.match(NAMED_ENTITIES)
  if (named) errors.push(`用了 HTML 命名实体（§1.0 禁止，改写成原生 Unicode 字符）：${[...new Set(named)].slice(0, 6).join(' ')}`)
  const bare = text.match(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g)
  if (bare) errors.push(`有裸 & —— XML 里必须写 &amp;（共 ${bare.length} 处）`)
  if (/@font-face/i.test(text)) errors.push('禁止 @font-face')
  if (/<foreignObject/i.test(text)) errors.push('禁止 <foreignObject>')
  if (/<script/i.test(text)) errors.push('禁止 <script>')
  /* 图片：按上游的硬规则量（项目内相对路径、显式宽高、清单内文件）。
     原来这里只有一条「禁外链 http」，上游其实更严：任何 scheme、绝对路径、
     越出项目的相对路径都要拒 —— 宿主照上游的口径来，省得模型写完才被打回。 */
  for (const e of validateImageRefs(text, imagePool)) errors.push(e)

  const gFilter = /<g\b[^>]*\sfilter\s*=/i.test(text)
  if (gFilter) errors.push('<g> 上不能挂 filter（只允许 rect/circle/image/path/polygon/text）')
  const lineGrad = /<line\b[^>]*stroke\s*=\s*"url\(/i.test(text)
  if (lineGrad) errors.push('给 <line> 挂了渐变描边（objectBoundingBox 不含描边宽度，零高度不会渲染）——改用有高度的填充矩形')

  if (!/<text[\s>]/i.test(text)) errors.push('页面上没有任何 <text> 内容')

  const groups = rootGroups(text)
  const noBounds = groups.filter((g) => !/data-pptx-bounds\s*=/.test(g))
  if (noBounds.length) {
    errors.push(`${noBounds.length} 个根级 <g> 缺 data-pptx-bounds="x y w h"（§4.3 必须）`)
  }
  /* 根组重叠：契约超过 1px 就 fail，这里提前拦，省一次编译往返。
     ★ 口径必须和上游一致（checker.py 的 _root_module_overlap_exempt）：
       上游给「结构性根组」开了豁免 —— data-pptx-role ∈ {background, chrome,
       decoration, footer, header, logo, page-number, watermark} 的根组
       不参与重叠判定（整幅底色本来就压着内容）。
       而宿主的提示词第 4 条明说「背景图、整幅压色/装饰矩形可以留在根上」——
       早先这里不豁免，模型照提示词画了整幅底色就被打回重问（一次几百秒）。 */
  const zones = groups.map((g) => {
    const m = /data-pptx-bounds\s*=\s*"(-?[\d.]+) (-?[\d.]+) ([\d.]+) ([\d.]+)"/.exec(g)
    const role = /data-pptx-role\s*=\s*"([^"]*)"/i.exec(g)
    return m ? { x: +m[1], y: +m[2], w: +m[3], h: +m[4], role: role ? role[1].trim().toLowerCase() : '' } : null
  }).filter(Boolean)
  for (let i = 0; i < zones.length; i++) {
    for (let j = i + 1; j < zones.length; j++) {
      const a = zones[i], b = zones[j]
      /* 上游是「有一边是结构性根组就跳过这一对」，这里照抄。 */
      if (STRUCTURAL_ROLES.has(a.role) || STRUCTURAL_ROLES.has(b.role)) continue
      const ow = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      const oh = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
      if (ow > 1 && oh > 1) {
        /* 报错要说人话：模型看得到的是「哪两个根组、差多少」，但它更该知道
           **怎么改** —— 整幅底色要声明角色，其余根组之间要留空隙。
           不然这一页会被反复打回（实测 9 页里有一页连打回两次都没改对）。 */
        errors.push(`根组 ${i + 1} 与 ${j + 1} 重叠 ${Math.round(ow)}×${Math.round(oh)}px（§4.3 超过 1px 即失败）：` +
          `整幅底色/装饰请声明 data-pptx-role="background" 或 "decoration"，其余根组之间要留出空隙、不许压在一起`)
        break
      }
    }
  }
  const off = zones.filter((z) => z.x < -1 || z.y < -1 || z.x + z.w > size.width + 1 || z.y + z.h > size.height + 1)
  if (off.length) warnings.push(`${off.length} 个模块区超出画布边界`)
  if (groups.length && groups.length < 2) warnings.push('整页只有一个根组，编辑时无法分块选中')

  return { ok: errors.length === 0, errors, warnings }
}

/** 从模型回复里剥出 SVG 文本（容忍围栏与前后寒暄）。 */
export function extractSvg(raw) {
  let s = String(raw || '').trim()
  const fence = /```(?:svg|xml|html)?\s*([\s\S]*?)```/i.exec(s)
  if (fence) s = fence[1].trim()
  const start = s.indexOf('<svg')
  const end = s.lastIndexOf('</svg>')
  if (start < 0 || end < 0) throw new AppError(422, 'no-svg', '模型没有返回 SVG 内容')
  return s.slice(start, end + 6)
}

/* ── 生成器 ─────────────────────────────────────────────────────────────── */

/* 一页模板的体积上限：上游单个图表/表格模板 6~8KB，附得起；异常大的截断并说明。 */
const TEMPLATE_MAX_CHARS = 12_000

/**
 * 上游的可视化模板原文（templates/charts/<key>.svg、templates/tables/<key>.svg）。
 *
 * 为什么要附原文而不是附一句「用 column_chart」：上游执行者的画法是**照着模板继承**
 * 的 —— 轴的位置、标注的层级、图例的去处都在模板里。只给一个 key，模型就在凭空
 * 发明一张图；给了模板，它继承的是同一套视觉习惯。数值仍然不由它写（引擎换成
 * 真表格 / 真图表）。
 */
function vizTemplate(root, ref) {
  const [family, key] = String(ref || '').split('/')
  if (!key || key === 'no-template-match') return null
  const p = skillPaths(root)
  const file = path.join(family === 'table' ? p.tables : p.charts, `${key}.svg`)
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return null }
  if (!text) return null
  const clipped = text.length > TEMPLATE_MAX_CHARS
  return { family, key, svg: clipped ? text.slice(0, TEMPLATE_MAX_CHARS) : text, clipped }
}

/** 数据页的处理说明 + 模板继承说明（页提示用）。 */
function templateBlock(tpl) {
  if (!tpl) return ''
  return [
    `## 本页要继承的上游模板（${tpl.family}/${tpl.key}.svg）`,
    `下面是上游那一份模板**原文**。继承的是它的画法：坐标与间距的节奏、标注层级、` +
    `图例与单位的位置、强调的方式 —— 不是它的数据。`,
    `数值与行列内容**不要照抄也不要自己画**：那一块仍然是数据槽位，引擎会换成` +
    `PowerPoint 的真${tpl.family === 'table' ? '表格' : '图表'}。`,
    tpl.clipped ? '（模板过长，已截断；按可见部分继承。）' : '',
    '```',
    tpl.svg,
    '```',
  ].filter(Boolean).join('\n')
}

/** 把「压成安全的文件名」这件事收在一处（上游按 NN_<name>.svg 排序取页序）。 */
function safeName(s, fallback) {
  const cleaned = String(s || '').trim().toLowerCase()
    .replace(/[^a-z0-9一-龥_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return cleaned || fallback
}

/**
 * 把上游终检点名「未声明但反复出现」的字号登记成执行锁里的命名角色。
 * 这是上游自己给的修法（真正反复出现的展示级画法，要在设计规格与锁里有一个
 * 说得清的角色），不是放宽尺子 —— 登记完这一稿仍然处处一致。
 */
export function declareSizes(lock, sizes) {
  const lines = String(lock || '').split('\n')
  const start = lines.findIndex((l) => /^## typography\b/.test(l))
  if (start < 0 || !sizes || !sizes.length) return String(lock || '')
  let end = start + 1
  while (end < lines.length && !/^## /.test(lines[end])) end += 1
  const add = sizes.map((px, i) => `- display_recurring${i + 1}: ${px}`)
  lines.splice(end, 0, ...add)
  return lines.join('\n')
}

/** 同一个字号也要在设计规格的字号表里出现（上游要求两处一起登记）。 */
export function declareSizesInSpec(spec, sizes) {
  const lines = String(spec || '').split('\n')
  const start = lines.findIndex((l) => /^## IV\. Typography System\b/.test(l))
  if (start < 0 || !sizes || !sizes.length) return String(spec || '')
  let end = start
  while (end < lines.length && !/^## V\./.test(lines[end])) end += 1
  /* 倒着找到这一节里最后一行表格行，紧接其后插入。 */
  let lastRow = -1
  for (let i = end - 1; i > start; i--) {
    if (/^\|[^|]*\|[^|]*\|\s*$/.test(lines[i])) { lastRow = i; break }
  }
  if (lastRow < 0) return String(spec || '')
  const add = sizes.map((px, i) => `| display_recurring${i + 1} | ${px} |`)
  lines.splice(lastRow + 1, 0, ...add)
  return lines.join('\n')
}

/** 把「越界」翻译成一句能照着改的话（给模型回喂用）。 */
function softErrors(off) {
  const out = []
  for (const c of off.colors || []) {
    out.push(`颜色 ${c.value} 不在色板里，请改用 ${c.nearest || '色板里的某个值'}`)
  }
  for (const s of off.sizes || []) {
    out.push(`字号 ${s.value}px 不在字号阶梯里，请改用 ${s.nearest || '阶梯里的某一档'}px`)
  }
  return out
}

/**
 * @param {{native: object, convert: {ok:boolean, mod?:object, error?:string}}} deps
 */
export function createDesigner(deps) {
  const { native, convert } = deps
  const root = deps.root || process.cwd()
  /* 权威校验器：vendor 的 ppt-master 检查器（和编译器同一套判定）。
     没有它就只剩手写的那套 —— 实测比编译器松，产物过得了我的校验、过不了编译。 */
  const quality = deps.quality || (deps.root ? createQuality({ root: deps.root }) : null)

  /**
   * 逐页设计 → 合同 SVG → 原生 .pptx → 回读成 bento 可编辑文档。
   *
   * @param {object} input
   * @param {{complete:Function, model?:string, host?:string}} input.provider 注入的模型通道
   * @param {Array<{title?:string, bullets?:string[], purpose?:string, note?:string}>} input.outline
   * @param {number} [input.retries] 单页校验不过时的回喂重试次数
   * @param {(e:{index:number,ok:boolean,errors:string[],ms:number})=>void} [input.onPage]
   */
  async function design(input) {
    if (!convert || !convert.ok || !convert.mod || typeof convert.mod.convertPptx !== 'function') {
      throw new AppError(503, 'converter-missing',
        `TS 转换器没有加载，无法把原生 PPT 回读成可编辑文档：${(convert && convert.error) || '未知原因'}`)
    }
    const outline = Array.isArray(input.outline) ? input.outline.filter(Boolean) : []
    if (!outline.length) throw new AppError(400, 'no-outline', '先把大纲定下来再设计')

    const size = { ...DEFAULT_SIZE, ...(input.size || {}) }
    /* 检查器拿「期望的画布」判页：格式必须跟着这一稿的画布走。
       写死 banner 时，画布 1280×720（编辑器默认尺寸）的每一页都会被判错打回。 */
    const canvasFormat = formatForCanvas(size)
    const retries = Number.isFinite(input.retries) ? Math.max(0, input.retries) : 1
    /* 每页的上游超时单独给。默认 300 秒是 ai.mjs 的通用值，对「写一整页 SVG」
       这种长输出太紧 —— 实测一次真实调用正好卡在这条线上（超过 300 秒没有响应）。
       提示词已经压到「一页最多 8 个元素 + 紧凑 SVG」，输出量比初版小一半。 */
    const pageTimeoutMs = Number.isFinite(input.timeoutMs) ? input.timeoutMs : 900_000
    /* 设计契约：主题预设 + 风格 + 大纲 → 色板 / 字号阶梯 / 每页页型。
       契约比没有契约好，哪怕它不完美 —— ppt-master 的样板就是靠一份这样的约束
       把 12 种颜色和 71 个逻辑分组管住的。
       风格（ppt-master 的 style 工作区）提供的是**方法层**：论证怎么走、页面
       角色词汇、构图/密度/装饰/颜色分工 —— 它进系统提示词，不进契约的值。 */
    const themeKey = String(input.theme || 'brand')
    const themePreset = THEMES[themeKey] || THEMES.brand
    const style = input.style ? getStyle(root, input.style) : null
    /* 品牌身份层（ppt-master 的 brand 工作区）：色板覆盖 style 的 fallback，
       身份规则（语气 / 图标家族 / 字体）进每一页的提示词。 */
    const brand = input.brand ? getBrand(root, input.brand) : null
    const contract = input.contract || buildContract({
      theme: themePreset,
      outline,
      height: size.height,
      palette: style && style.palette.length ? style.palette : null,
      paletteRoles: style && style.paletteRoles ? style.paletteRoles : null,
      brand: brand ? brandPalette(brand) : null,
      style: style ? style.id : '',
    })
    /* 系统提示词在下面按路线决定：有上游真项目时用角色文件原文，否则用宿主的
       压缩契约。 */
    /* 原生对象的兜底画法要用契约里的语义色（正文 / 表头底 / 分隔线 / 底色）。 */
    const roles = contract.roles || {}
    const objectPalette = {
      text: roles.ink || '#1E293B',
      headerBg: roles.surface || '#EEF2F7',
      headerText: roles.ink || '#1E293B',
      border: roles.border || '#D7DEE8',
      grid: roles.border || '#D7DEE8',
      surface: roles.field || '#FFFFFF',
      series: [roles.accent, roles.accent2, roles.muted, roles.ink].filter(Boolean),
    }
    /* 权威校验器要一个能跑 python-pptx 的解释器；解析一次就够（native 内部有缓存）。
       没有 Python 就退回手写校验，不阻断生成。 */
    let pythonPath = ''
    try {
      const py = await native.resolvePython()
      if (py && py.ok) pythonPath = py.path
    } catch { /* ignore */ }

    /* 事件流：调用方（HTTP SSE / 宿主）拿它把「正在做什么」讲给人听 */
    const emit = (event) => {
      if (typeof input.onEvent === 'function') {
        try { input.onEvent(event) } catch { /* 观察者出错不该影响生成 */ }
      }
    }

    /* ── 上游真项目 ────────────────────────────────────────────────────
       有规划产物（design_spec.md + spec_lock.md）且有 Python 时，生成过程就跑在
       **上游的项目目录**里：
         · `project_manager.py init` 建目录，产物写进它认的那两份文件；
         · `project_manager.py validate` 先过结构闸门（§IX 与 roster 的硬要求）；
         · 逐页 `page-context` 切结构化 brief、逐页项目模式检查器；
         · 收尾 `total_md_split → finalize_svg → 终检 → svg_to_pptx` —— 与原
           ppt-master 完全同一批命令，导出的是上游写的 .pptx。
       角色提示词也换成上游原文（executor-role.mjs）。没有产物 / 没有 Python 时
       退回宿主的压缩契约提示词 + native.compile，并说明当前走的是哪条路。 */
    const spec = input.spec && input.spec.designSpec ? input.spec : null
    let project = null
    let role = null
    const route = { mode: 'host', roleFiles: [], validateErrors: [], gateErrors: [] }
    /* 标题的规则：**填了主题就用主题，没填才用 AI 总结的那一个**（project_name）。
       这个值同时是三件事 —— 画布标题、「我的课件」里的名字、导出文件名。
       不能拿回读来的标题当权威：上游故意把 `dc:title` 留空（不从页面内容猜），
       于是回读永远给一个 'Imported deck'。 */
    const deckTitle = String(input.topic || '').trim() || String(input.title || '').trim()
    /* 图片：规划器要的那几张 + 取图方式（off / ai / web / auto）。
       默认关 —— 取图要外部服务与时间，不该在用户没要求时发生。 */
    const plannedImages = (input.plan && Array.isArray(input.plan.images)) ? input.plan.images : []
    const imageMode = normalizeImageMode(input.images)
    let imagePool = []
    let imageStatuses = {}
    /* 这一稿的图标/图片告警（去重后统一进 warnings）。 */
    const iconWarnings = []
    const postWarningsOnce = (msg) => { if (!iconWarnings.includes(msg)) iconWarnings.push(msg) }
    if (spec && pythonPath) {
      const created = await createPmProject({
        root,
        pythonPath,
        name: `wizdeck-${Date.now().toString(36)}`,
        format: canvasFormat,
        baseDir: path.join(root, 'tmp', 'pm-runs'),
        log: (s) => emit({ type: 'pm-log', detail: s }),
      })
      if (!created.ok) {
        route.reason = created.reason
      } else {
        project = created
        project.writeSpec(spec.designSpec)
        project.writeLock(spec.specLock || '')
        /* ── 取图（上游的 image_gen.py / image_search.py） ──────────────────
           图片要在**上游的项目目录**里取（图落在 <project>/images/，SVG 里
           写 ../images/x.png）。取完把真实状态写回 §VIII 与执行锁 —— 用户
           审过的是那两份产物，所以这里只改图片那几行，不整篇重渲染。 */
        if (plannedImages.length && imageMode !== 'off') {
          const acquired = await acquireImages({
            project,
            requests: plannedImages,
            mode: imageMode,
            plan: input.plan || {},
            env: process.env,
          })
          imagePool = acquired.pool
          imageStatuses = acquired.statuses
          for (const w of acquired.warnings) postWarningsOnce(w)
          if (acquired.pool.length) {
            project.writeSpec(patchImageSection(spec.designSpec, plannedImages, imageStatuses))
            project.writeLock(patchLockImages(spec.specLock || '', plannedImages, imageStatuses))
          }
          route.images = {
            requested: plannedImages.length,
            ready: acquired.pool.length,
            statuses: imageStatuses,
          }
          emit({ type: 'stage', stage: 'images', requested: plannedImages.length, ready: acquired.pool.length })
        } else if (imageMode !== 'off') {
          /* ★ 用户明确选了配图，但规划器**一张图都没提** —— 整段取图被跳过，
             稿子里自然零张图。这以前是**一声不吭**的：用户选着「AI 配图」，
             等了两三分钟，什么都没发生，也没人告诉他为什么。

             这里说清楚是哪一环没给出请求：规划器没提（多半是模型没在骨架里
             找到 images 字段），还是这一稿确实没有需要配图的页。 */
          postWarningsOnce(
            imageMode === 'web'
              ? '选了网络搜图，但这一稿没有需要配图的页 —— 规划器没给出任何图片请求'
              : '选了 AI 配图，但这一稿没有需要配图的页 —— 规划器没给出任何图片请求（换个材料或页数再试）',
          )
          route.images = { requested: 0, ready: 0, statuses: {} }
        }
        const v = await project.validate()
        route.validateErrors = v.errors
        role = executorRole({
          root,
          lock: project.readLock(),
          kinds: (contract.kinds || []),
          /* 宿主选定的风格方法也要进来：上游靠 modes/visual-styles 的文件承载，
             风格工作区的论证纪律与构图习惯是它自己的一段说明，两者叠加。 */
          styleBrief: style ? styleBrief(style) : '',
        })
        route.mode = 'ppt-master'
        route.roleFiles = role.files
      }
    }
    const system = role ? role.system : contractPrompt(size, contract, style, { images: imagePool.length > 0 })
    const pages = []
    const files = []
    const failures = []
    /* 已经同步进项目 icons/ 池子的图标。上游的**逐页检查器就要求池子存在**
       （实测：图标没同步时，`--stage page` 直接报 Project-local icon not found），
       所以这一步必须在第一页之前，而不是等全部画完。 */
    const syncedIcons = new Set()
    /* 图标池子是**并发下唯一真正共享的写**：上游的 icon_sync.py 往 icons/ 里
       拷文件，同一个图标被两个进程同时拷贝会写坏那一个文件。所以同步要串行。
       （逐页的写文件与逐页检查**不用**串：上游的 --stage page 只读被点名的那
       一个文件 —— 实测 checker.check_directory 收到文件路径时 svg_files 就是
       [该文件]，报告路径也按页名分开。） */
    let iconLock = Promise.resolve()
    const withIconLock = (fn) => {
      const run = iconLock.then(() => fn())
      /* 锁链自己不能被失败打断：一次同步失败不该让后面所有页都拿不到锁。 */
      iconLock = run.then(() => {}, () => {})
      return run
    }
    async function ensureIcons(refs) {
      const need = syncableRefs(root, refs)
      const fresh = need.kept.filter((r) => !syncedIcons.has(r))
      if (!project || !fresh.length) return need
      const sync = await withIconLock(async () => {
        /* 再筛一遍：等锁的时候别的页可能已经把同一个图标同步进去了。 */
        const todo = fresh.filter((r) => !syncedIcons.has(r))
        if (!todo.length) return { ok: true, output: '' }
        const r = await project.syncIcons(todo)
        if (r.ok) todo.forEach((x) => syncedIcons.add(x))
        return r
      })
      if (!sync.ok) postWarningsOnce(`图标没能同步进项目（${String(sync.output).slice(0, 120)}），这一稿的图标位会留空`)
      return need
    }
    /* 这一稿的图标数：规划期定的清单先进池子，页里临时用到的再补。 */
    /* 这一稿用哪个图标库（规划期选好并逐个验过名）。 */
    const planIconLibrary = (input.plan && input.plan.icon_library) || ''
    const plannedIcons = (input.plan && input.plan.icon_inventory && input.plan.icon_library)
      ? input.plan.icon_inventory.map((n) => `${input.plan.icon_library}/${n}`)
      : []
    if (project) await ensureIcons(plannedIcons)
    /* 这一稿里真正变成原生对象的那些（表格 / 图表）：回给界面当「拿到了什么」。 */
    const nativeObjects = []
    let usage = { promptTokens: 0, completionTokens: 0 }
    /* 收尾阶段的告警（讲稿拆分 / 终检 / 导出 / 跨页配色漂移…）。在逐页之前
       声明 —— 逐页并发里已经要往里写（配色漂移）。 */
    const postWarnings = []

    /* ── 逐页设计：并发池 ────────────────────────────────────────────────
       为什么并发：这一阶段是整条链最慢的地方 —— 每页一次模型调用，实测
       100~300 秒；串行时 9 页就是二十几分钟。而各页之间**没有依赖**：各自读
       同一份执行锁、各自写自己的文件、各自跑自己的逐页检查（上游的 --stage
       page 只读被点名的那一个文件，实测 checker 收到的 svg_files 就是它自己）。
    */
    const concurrency = Math.max(1, Math.min(
      Number(input.concurrency) || DEFAULT_PAGE_CONCURRENCY,
      outline.length,
    ))
    emit({ type: 'stage', stage: 'design', pages: outline.length, route: route.mode, concurrency })

    /* 跨页一致：并发下没有「上一页」可参考，每页对齐**同一份**全篇锚点。 */
    const anchor = deckAnchor(contract)
    /* 结果按页收集，最后按页序合并 —— 并发下完成顺序不等于页序。 */
    const pageResults = new Array(outline.length).fill(null)
    /* 调不通模型时整稿已经没戏了（继续跑只是让用户白等：每页都要重试三次，
       每次都超时）。串行版看的是「连续 2 页都失败」；并发版没有「连续」这个
       时间概念 —— 改成「中间没有成功页垫着、又攒够 2 次模型调用失败」就收手，
       阈值与串行版一致。 */
    let callFails = 0
    let halted = false
    const CALL_FAIL_STOP = 2

    /** 一页走完：模型 → 本地校验 → 上游逐页检查 → 契约审计 → 原生对象注入。 */
    async function designPage(i) {
      const kind = (outline[i] && outline[i].kind) || (contract.kinds && contract.kinds[i]) || ''
      /* 规划期定好的那一页：可视化引用与原生对象的 key 都在它身上。 */
      const planPage = input.plan && input.plan.pages ? input.plan.pages[i] : null
      /* 上游的页 brief（deck 级锚点 + 这一页要做什么）。拿不到就退回宿主写法。 */
      const brief = project ? await project.pageBrief(i + 1) : null
      /* 上游 §2.1：每页生成前重读执行锁 —— 不是读一次缓存起来。 */
      const lock = project ? project.readLock() : ''
      /* 这一页能用的图（取图后的池子）。没有图就是空数组。 */
      const pageImages = poolForPage(imagePool, i + 1)
      const messages = [{ role: 'system', content: system }]
      messages.push({
        role: 'user',
        content: pagePrompt({
          topic: input.topic, outline, index: i, size, theme: input.theme, kind, anchor,
          style: style ? style.id : '',
          brief: brief ? brief.page_context : null,
          globalCtx: brief ? brief.global : null,
          lock,
          /* 数据页：把上游那一份可视化模板原文带上，执行者继承它的画法。 */
          template: vizTemplate(root, planPage && planPage.visualization),
          /* 品牌身份：颜色分工 / 字体 / 语气 / 图标家族（与风格的方法叠加）。 */
          brandText: brand ? brandBrief(brand) : '',
          /* 这一页的配图：文件名、引用写法、署名要求。 */
          images: pageImages,
          /* 图标库：页提示要给「库/名字」的完整标识（上游硬规则）。 */
          iconLibrary: planIconLibrary,
        }),
      })

      let svg = ''
      let soft = []
      /* 这一页被就地修过的地方（颜色 / 字号 / 没登记的字体属性）。 */
      const pageRepairs = []
      let verdict = { ok: false, errors: ['未产出'], warnings: [] }
      /* 检查器是先写文件再验的：这一页最终没用时，那份文件必须删掉。 */
      let pageFile = ''
      const t0 = Date.now()
      emit({ type: 'page-start', index: i, title: outline[i].title || '' })
      /* ★ 版面越界**就地修**（见 svg-bounds.mjs）：实测最常见的打回原因就是
         「根模块声明的框装不下自己画的字」。上游自己给的修法是扩边界 ——
         那是纯元数据改动（画面一个像素不动），比「让模型重排文字」省掉
         一次整页重问（几百秒）。只有扩了还不行，才真的回喂给模型。
         两条检查路径（上游工程 / 独立检查器）共用这一份，别写两套。 */
      const repairOverflow = (svgText, errors) => {
        const fixes = parseOverflowErrors(errors)
        if (!fixes.length) return null
        const grown = expandModuleBounds(svgText, fixes, { size })
        /* 没修上的也要记账：为什么没修（压到邻居 / 溢出太大 / 越出画布）
           是排查「这页为什么又被重问」的第一手线索，不能悄悄咽掉。 */
        for (const s of grown.skipped) pageRepairs.push({ kind: 'bounds-skip', from: s.id, to: s.why })
        return grown
      }
      /* ★ 保险：先用**快路径**画（默认关思考，实测快 10~20 倍），画不出来再用
         「想得深」再画一遍 —— 与第 1 阶段同一个思路（快路径先走，不过就升级）。
         以前没有这层保险时，「关思考」意味着一页不合格就**整页丢掉**；
         现在最坏情况只是这一页慢一点，不会少一页。 */
      const thinkModes = String(input.thinking || 'auto').toLowerCase() === 'off' ? ['off', 'on'] : [input.thinking || 'auto']
      for (const thinkMode of thinkModes) {
      for (let attempt = 0; attempt <= retries; attempt++) {
        let r
        try {
          r = await input.provider.complete(messages, {
            timeoutMs: pageTimeoutMs,
            /* 「要不要先想」：逐页画版面是**照着合同执行**（契约、执行锁、槽位
               协议都写死了），思考的边际收益比规划阶段低得多，而它是最慢的一步。
               auto = 不带这个字段，让模型按自己的默认来。 */
            body: thinkingBody(thinkMode),
            /* 传输抖动不静默：让界面知道"这一页在重试"，而不是干等 900 秒。 */
            onRetry: (x) => emit({ type: 'page-retry', index: i, attempt: x.attempt, waitMs: x.waitMs, detail: x.reason }),
            /* 一页 SVG 要写好几分钟：没有进度，用户只能对着一个不动的界面猜
               它是不是死了。流式之后能报「已经收到多少字」。 */
            onProgress: (x) => emit({ type: 'page-progress', index: i, chars: x.chars, ms: x.ms }),
          })
        } catch (e) {
          /* 单页的上游失败（超时 / 拒答 / 网关错误）不该整批失败：
             记成这一页被跳过，继续下一页，最后在 warnings 里说明。
             reason 记成 'model-call'：这一页是**没调到模型**，不是模型画的版面
             不合规 —— 整稿都栽在这上面时，报错必须说的是另一件事。 */
          const detail = (e && e.detail) || (e && e.message) || String(e)
          verdict = { ok: false, errors: [`模型调用失败：${detail}`], warnings: [], reason: 'model-call' }
          emit({ type: 'page-error', index: i, attempt, detail })
          break
        }
        if (r.usage) {
          usage.promptTokens += Number(r.usage.prompt_tokens || r.usage.promptTokens || 0)
          usage.completionTokens += Number(r.usage.completion_tokens || r.usage.completionTokens || 0)
        }
        let parsed
        try {
          parsed = extractSvg(r.text)
        } catch (e) {
          verdict = { ok: false, errors: [e.message || String(e)], warnings: [] }
        }
        if (parsed) {
          /* 把「差一点」的越界**就地修掉**（见 theme.mjs 的 repairSvg）：实测最常见
             的越界就是差一点的颜色与字号（#f4f7fb 该用 #FFFFFF、22px 该用 20px），
             换成最近的合法值不改变版面意图，却省掉**整页重问** —— 而一次重问就是
             一次模型调用，几百秒。这是这一阶段最划算的一笔。
             差得远的仍然回喂给模型自己改（改色会改掉意思）。 */
          const fixed = repairSvg(parsed, contract)
          if (fixed.repairs.length) {
            parsed = fixed.svg
            pageRepairs.push(...fixed.repairs)
          }
          /* ★ 图标引用的**写法**也就地修：上游要的是「库/名字」的完整标识，
             模型常写成裸名（`data-icon="chart-bar"`）—— 那会被判
             「data-icon must be a complete project-local library/name identifier」
             整页打回。补前缀是纯元数据改动（画面一个像素不动），
             却省掉一次几百秒的整页重问。 */
          if (planIconLibrary) {
            const q = qualifyIconRefs(parsed, planIconLibrary, root)
            if (q.renamed.length || q.dropped.length) {
              parsed = q.svg
              pageRepairs.push(...q.renamed.map((r) => `图标引用补上库名：${r}`))
              pageRepairs.push(...q.dropped.map((r) => `剔除解析不了的图标引用（留着会打挂整稿编译）：${r}`))
            }
          }
          verdict = validateSvg(parsed, size, pageImages)
          if (verdict.ok && project) {
            /* 图标先落池子再检查：上游的逐页检查器就会验 `data-icon` 能不能解析。 */
            await ensureIcons(usedIconRefs(parsed))
            /* 项目模式的逐页检查（partial structure rules）：检查器在同目录找
               到 spec_lock.md，于是「色板 / 字体 / 字号与锁对齐」这一层真的跑。 */
            const name = safeName(outline[i].title, `page-${i + 1}`)
            const file = project.writePage(i + 1, name, parsed)
            pageFile = file
            let qc = await project.checkPage(file)
            /* ★ 版面越界**就地修**（见 svg-bounds.mjs）：实测最常见的打回原因就是
               「根模块声明的框装不下自己画的字」。上游自己给的修法是扩边界 ——
               那是纯元数据改动（画面一个像素不动），比「让模型重排文字」省掉
               一次整页重问（几百秒）。只有扩了还不行，才真的回喂给模型。 */
            if (!qc.ok) {
              const grown = repairOverflow(parsed, qc.errors)
              if (grown && grown.applied.length) {
                /* 扩完先过本地校验（根组重叠是本地判的，别把新的错带出去）。 */
                const v2 = validateSvg(grown.svg, size, pageImages)
                if (v2.ok) {
                  parsed = grown.svg
                  project.writePage(i + 1, name, parsed)
                  const qc2 = await project.checkPage(file)
                  if (qc2.ok) {
                    pageRepairs.push(...grown.applied.map((a) => ({ kind: 'bounds', from: a.from, to: a.to })))
                    qc = qc2
                  } else {
                    verdict = { ok: false, errors: qc2.errors, warnings: qc2.warnings }
                  }
                } else {
                  verdict = { ok: false, errors: qc.errors, warnings: qc.warnings }
                }
              } else {
                verdict = { ok: false, errors: qc.errors, warnings: qc.warnings }
              }
            }
            if (verdict.ok && qc.warnings.length) verdict.warnings = [...verdict.warnings, ...qc.warnings]
          } else if (verdict.ok && quality && quality.available && pythonPath) {
            /* 权威判定：这一步给出的 message 就是编译器会说的话，原样回喂给模型。
               手写校验器测不到文本溢出、字面几何长度、组透明度这些。 */
            let qc = await quality.check(parsed, pythonPath, canvasFormat)
            /* ★ 版面越界**就地修**（见 svg-bounds.mjs）：没有上游工程时走的是这条
               检查路径 —— 就地修也得在这儿做，不然同一类错在两条路上待遇不同。 */
            if (!qc.ok) {
              const grown = repairOverflow(parsed, qc.errors)
              if (grown && grown.applied.length) {
                const v2 = validateSvg(grown.svg, size, pageImages)
                if (v2.ok) {
                  const qc2 = await quality.check(grown.svg, pythonPath, canvasFormat)
                  if (qc2.ok) {
                    parsed = grown.svg
                    pageRepairs.push(...grown.applied.map((a) => ({ kind: 'bounds', from: a.from, to: a.to })))
                    qc = qc2
                  } else {
                    verdict = { ok: false, errors: qc2.errors, warnings: qc2.warnings }
                  }
                } else {
                  verdict = { ok: false, errors: qc.errors, warnings: qc.warnings }
                }
              } else {
                verdict = { ok: false, errors: qc.errors, warnings: qc.warnings }
              }
            }
            if (verdict.ok && qc.warnings.length) verdict.warnings = [...verdict.warnings, ...qc.warnings]
          }
          if (verdict.ok) {
            /* 契约是「会被打回」的约束，不是建议：越界的颜色与字号也要回喂给模型改。
               硬错（编译不过）与软错（越界）分开处理 —— 硬错这页不能用，软错只是
               不一致，最后一轮仍不改就接受并记账：丢一页内容比多一种颜色严重。 */
            const off = auditSvg(parsed, contract)
            if (off.offCount) soft = softErrors(off)
          }
        }
        if (verdict.ok && !soft.length) { svg = parsed; break }
        const problems = [...verdict.errors, ...soft]
        emit({ type: 'page-invalid', index: i, attempt, errors: problems })
        /* 把具体原因回喂：这是省掉「整页重做」的关键，也是唯一能让模型学会本页约束的方式 */
        messages.push({ role: 'assistant', content: parsed || '' })
        messages.push({
          role: 'user',
          content: `这份 SVG 没有通过检查，请**只修这些问题**后重新输出完整 SVG（仍然只输出 SVG 本身）：\n- ${problems.join('\n- ')}`,
        })
        svg = parsed || ''
        if (attempt === retries) {
          if (verdict.errors.length) verdict = { ok: false, errors: verdict.errors, warnings: [] }
          else { verdict = { ok: true, errors: [], warnings: [...verdict.warnings, ...soft] }; svg = parsed || '' }
        }
      }
      /* 这条路走完了：成了就收工，没成才轮到下一条（更慢但更稳）。 */
      if (verdict.ok) break
      /* ★ 只有「画出来了但不合规」才升级到慢路径。
         **模型调不通**（超时 / 断连 / 拒答）时升级是白等：开着思考只会更慢，
         而且熔断本来就要在这类失败上收手（不然就是把每一页都磨一遍）。
         ★ 这里必须 break 出「模式循环」—— 只是不升级是不够的：
         下一个模式照样会把这一页再调一遍（实测：每一页多 3 次调用，
         熔断的界从 12 次被推到 24 次）。 */
      if (verdict.reason === 'model-call') break
      if (thinkMode === 'off') {
        emit({ type: 'page-thinking-upgrade', index: i, title: outline[i].title || '' })
        /* 换一条路之前把上一轮的状态清干净：软错重算、判定重来。 */
        soft = []
        verdict = { ok: false, errors: verdict.errors, warnings: [] }
      }
      }

      if (!verdict.ok) {
        /* 坏文件留在 svg_output/ 里会让 roster 与文件数对不上（上游终检判空洞），
           一页的失败就这样传染整稿 —— 必须删。 */
        if (project && pageFile) project.removePage(pageFile)
        emit({ type: 'page-skipped', index: i, errors: verdict.errors })
        return {
          ok: false,
          failure: { page: i + 1, title: outline[i].title || '', errors: verdict.errors, reason: verdict.reason || 'invalid' },
        }
      }
      /* 这一页**模型画的时候**用的强调色 —— 跨页一致性要比这个，不能比注入原生
         对象之后的 SVG（引擎自绘的图表会带来别的颜色，那是引擎的分工）。 */
      const emphasis = emphasisColor(svg, contract)
      /* ── 原生对象：把数据页的槽位换成 PowerPoint 的真表格 / 真图表 ────────
         分工是：**模型决定版面，引擎保证原生性**。模型只需要在版面上留一块
         固定 id 的数据区；引擎拿大纲里的数据（模型第 1 阶段就给了）把它换成
         原生对象 —— 表格页在 PowerPoint 里可编辑、可改数，不是画出来的格子。
         注入后要过一遍审计：载荷不完整就**放弃原生化**（保留模型画的），
         不能因为一个真表格把整页弄坏。 */
      let pageWarnings = verdict.warnings
      /* 就地修正过的地方要说出来：版面被微调过（颜色/字号换成了最近的合法值），
         这不是错误，但它确实是「模型原样之外」的一处改动，不该悄悄发生。 */
      if (pageRepairs.length) {
        const colors = pageRepairs.filter((r) => r.kind === 'color').length
        const sizes = pageRepairs.filter((r) => r.kind === 'size').length
        const props = pageRepairs.filter((r) => r.kind === 'property').length
        const bounds = pageRepairs.filter((r) => r.kind === 'bounds').length
        const detail = [
          colors ? `颜色 ${colors} 处` : '',
          sizes ? `字号 ${sizes} 处` : '',
          props ? `未登记的字体属性 ${props} 处` : '',
          bounds ? `模块边界 ${bounds} 处` : '',
        ].filter(Boolean).join('、')
        if (detail) {
          pageWarnings = [...pageWarnings, `这一页有 ${detail} 已就地修正（颜色与字号换成最近的合法值，模块边界扩到装得下内容）`]
        }
        /* 没修上的越界单独说一句：它意味着这一页还是被打回重问过（用户会看到
           「这一页重做了一次」），原因得写清楚。 */
        const skips = pageRepairs.filter((r) => r.kind === 'bounds-skip')
        if (skips.length) {
          pageWarnings = [...pageWarnings,
            `这一页有 ${skips.length} 处版面越界没能就地修正（${skips.map((s) => `${s.from}：${s.to}`).join('；')}），已回喂模型重排`]
        }
      }
      const nativeMade = []
      if (kind === 'table' || kind === 'chart') {
        const data = kind === 'table' ? outline[i].table : outline[i].chart
        /* 规划期定好的 key（上游：Native-ready 的 key 就是标记组的 id）。 */
        const key = (planPage && planPage.nativeKey) || ''
        if (!data) {
          pageWarnings = [...pageWarnings, '这一页是数据页但没有数据，已按普通页处理']
        } else {
          const injected = injectNativeObjects(svg, {
            kind,
            data,
            size,
            pageIndex: i + 1,
            palette: objectPalette,
            fontFamily: input.fontFamily || 'Microsoft YaHei',
            /* 引擎自画的那部分文字也要落在锁的阶梯上 —— 否则上游终检按
               「未声明的重复字号」把整份稿子的导出关掉（实测 84px 七次）。 */
            sizes: contract.sizes,
            key,
          })
          pageWarnings = [...pageWarnings, ...injected.warnings]
          if (injected.injected.length) {
            const audit = auditNativeObjects(injected.svg)
            if (audit.errors.length) {
              pageWarnings = [...pageWarnings, `原生${kind === 'table' ? '表格' : '图表'}没能生成（${audit.errors[0]}），保留画出来的样子`]
            } else {
              svg = injected.svg
              nativeMade.push(...injected.injected)
              emit({ type: 'page-native', index: i, kind, id: injected.injected[0].id })
            }
          }
        }
      }
      const pageName = safeName(outline[i].title, `page-${i + 1}`)
      /* 项目目录里留一份**最终**的 SVG（含原生对象），这样目录里的东西就是
         真正的产物，而不是中间态。文件名同时是讲稿与 roster 的对应键。 */
      let file = ''
      if (project) {
        try { file = project.writePage(i + 1, pageName, svg) } catch { file = '' }
      }
      /* ★ 这一页画完了 —— 把**这一页的 SVG** 一起推出去，界面当场就能把它渲染
         到画布上（不用等整稿跑完才一次性铺过去）。
         SVG 就是这一页真实的版面：上游画的就是它，导出器编译的也是它。
         体积换实时：一页 300KB，9 页 2.7MB —— 本机流式传输，值。 */
      emit({
        type: 'page-ok',
        index: i,
        warnings: pageWarnings,
        ms: Date.now() - t0,
        svg,
        title: outline[i].title || '',
      })
      if (input.onPage) input.onPage({ index: i, ok: true, warnings: pageWarnings, ms: Date.now() - t0 })
      return {
        ok: true,
        page: { name: pageName, svg, notes: outline[i].note || '', warnings: pageWarnings },
        file,
        native: nativeMade,
        emphasis,
      }
    }

    try {
      /* 并发池：固定数量的工人各自领一页，领不到就退出。 */
      let cursor = 0
      /* 派发出去几页 —— 熔断时不是每一页都试过，报错要说「试了几页」而不是
         「大纲有几页」，否则用户会以为整稿每一页都单独失败过。 */
      let dispatched = 0
      const worker = async () => {
        for (;;) {
          if (halted) return
          const i = cursor++
          if (i >= outline.length) return
          dispatched += 1
          const r = await designPage(i)
          pageResults[i] = r
          if (r.ok) {
            callFails = 0
          } else if (r.failure.reason === 'model-call') {
            callFails += 1
            if (callFails >= CALL_FAIL_STOP) {
              /* 到点了：别再把剩下的页也磨一遍（在途的那几页跑完就收手）。 */
              halted = true
              route.abortedAt = i + 1
              route.abortedReason = 'model-unreachable'
            }
          }
        }
      }
      await Promise.all(Array.from({ length: concurrency }, () => worker()))
      /* 按页序合并 —— 并发下完成顺序不等于页序（产物顺序必须跟大纲一致）。 */
      const emphasisEntries = []
      for (const r of pageResults) {
        if (!r) continue
        if (r.ok) {
          pages.push(r.page)
          files.push(r.file)
          nativeObjects.push(...r.native)
          if (r.emphasis) emphasisEntries.push({ page: pages.length, emphasis: r.emphasis })
        } else {
          failures.push(r.failure)
        }
      }
      /* 全篇强调色一致性：并发化之后补的那道闸门（串行版靠「上一页用了什么」
         维持一致，并发版靠全篇锚点，锚点是建议 —— 漂移要查出来、说清楚）。 */
      const drift = deckColorDrift(emphasisEntries)
      if (drift.length) {
        route.colorDrift = drift
        for (const d of drift) {
          postWarnings.push(`第 ${d.page} 页的强调色是 ${d.color}，其余页用的是 ${d.consensus} —— 全篇强调色不统一`)
        }
      }

      if (!pages.length) {
        /* 两种整稿失败，说的是两件事：
           ① 每一页都**没调到模型**（网络断了 / 上游挂了 / 额度没了）——
              这时版面根本没生成过，说成「编译前校验没过」会把人引到提示词上；
           ② 模型给了版面，但**不合规**（颜色越界、文字溢出、重叠）——
              这才是要改提示词或换模型的事。 */
        const callFailures = failures.filter((f) => f.reason === 'model-call')
        /* 试了几页（熔断时可能没试完），别拿大纲页数当分母。 */
        const tried = dispatched || failures.length
        if (callFailures.length && callFailures.length === failures.length) {
          const stopped = route.abortedReason === 'model-unreachable'
            ? `${callFailures.length} 页都调不通模型（中间没有一页成功），已停止继续重试`
            : '模型没调通'
          throw new AppError(502, 'design-model-unreachable',
            `${tried} 页都没能从模型拿到内容（不是版面不合规，是${stopped}）。第一页的原因：${(callFailures[0].errors || []).join('；') || '未知'}`)
        }
        throw new AppError(422, 'design-all-failed',
          `${tried} 页都没有通过编译前校验。第一页的原因：${(failures[0] && failures[0].errors.join('；')) || '未知'}`)
      }

      /* ── roster 与实际产物对齐 ────────────────────────────────────────
         上游的终检要求 §IX 的 Slide 编号与 svg_output/ 的文件**一一对应**。有页被
         跳过（模型抖动、两次校验都不过）时，roster 就留下空洞，实测后果是整稿被判
         「no SVG for Slide 01, 03」→ 导出闸门关死 → 掉回宿主编译器 —— 一页失败
         拖垮整稿的还原度。所以这里按**真正落盘的页**重排 roster 与锁的页键，
         再跑终检；被丢掉的页在 warnings 里说清楚。 */
      if (project && failures.length && input.plan) {
        /* 只留**真的落盘了**的页。熔断时还有几页根本没派发出去 —— 它们既不在
           failures 里、也没有 SVG；按大纲把它们留下，roster 就会出现空洞
           （上游终检判「no SVG for Slide NN」），一页失败拖垮整稿。 */
        const kept = pageResults.map((r, i) => (r && r.ok ? outline[i] : null)).filter(Boolean)
        if (kept.length) {
          const repaired = applyOutlineEdits(input.plan, kept)
          const art = buildArtifacts(repaired, {
            pages: kept.length, size, format: canvasFormat || 'banner', root,
            language: input.language || 'zh-Hans', date: new Date().toISOString().slice(0, 10),
          })
          if (art.ok) {
            project.writeSpec(art.designSpec)
            project.writeLock(art.specLock)
            /* ★ 文件也要一起重排。§IX 已经是 01…N，磁盘上却还是原页号
               （01、03、04…）的话，上游终检判「no SVG for Slide 02 / no §IX block
               for page 05」—— 导出闸门关死，**整稿掉回宿主编译器**，还原度全丢。
               掉了一页就等于整稿白跑。 */
            const renumbered = project.renumberPages(files)
            if (renumbered.length === files.length) {
              for (let i = 0; i < files.length; i++) files[i] = renumbered[i]
            } else {
              postWarnings.push('有页没通过校验，但产物文件没能重新编号 —— 这一稿的导出闸门可能过不了')
            }
            route.rosterRepaired = { from: outline.length, to: kept.length }
            emit({ type: 'roster-repair', from: outline.length, to: kept.length })
          } else {
            route.rosterRepairFailed = art.errors
          }
        }
      }

      /* ── 后处理与导出 ──────────────────────────────────────────────────
         路线一是上游自己的 Step 7：拆讲稿 → finalize_svg → 终检（canonical
         authoring，报告必须落在默认路径）→ svg_to_pptx。命令一条不改，产出的
         .pptx 就是 ppt-master 写的那一份。
         终检没过 / 没有产物时退回宿主的 native.compile —— 稿子仍要出得来，但
         会在 warnings 里说明这一份没有经过上游的导出闸门。 */
      let bytes = null
      let compileMs = 0
      if (project) {
        emit({ type: 'stage', stage: 'notes', pages: pages.length })
        const split = await project.writeNotes(
          pages.map((p, j) => ({ file: files[j] || `${String(j + 1).padStart(2, '0')}_${p.name}.svg`, notes: p.notes })),
        )
        if (!split.ok) postWarnings.push('讲稿拆分没有通过上游 total_md_split，讲稿可能没进 .pptx')
        /* 图标池子在逐页时已同步（上游的逐页检查器就验这个）；这里只补最后一次，
           覆盖注入原生对象后才出现的引用变化。 */
        const iconRefs = await ensureIcons(pages.flatMap((p) => usedIconRefs(p.svg)))
        if (iconRefs.dropped.length) {
          iconWarnings.push(`这些图标名不在上游图标库里，已按空位处理：${iconRefs.dropped.join('、')}`)
        }
        if (iconWarnings.length) {
          postWarnings.push(...iconWarnings)
        } else if (syncedIcons.size) {
          route.icons = [...syncedIcons]
        }
        emit({ type: 'stage', stage: 'finalize' })
        const fin = await project.finalizeSvg()
        if (!fin.ok) postWarnings.push('上游 finalize_svg 没有跑成功')
        emit({ type: 'stage', stage: 'final-gate' })
        const t1 = Date.now()
        let gate = await project.checkFinal()
        /* 终检是**整稿级**的：逐页检查看不到「同一个未声明字号跨页重复 3 次」这类
           问题。上游给的修法是把这种真的反复出现的画法**登记成命名角色**（设计规格
           与锁一起补一行），不是让模型重画一整页 —— 这里就照它说的做，补完重跑一次，
           并把这件事写进 warnings（不静默放宽约束）。 */
        const undeclared = [...new Set(gate.errors
          .flatMap((e) => Array.from(String(e).matchAll(/undeclared font-size (\d+)/g)).map((m) => Number(m[1]))))]
        if (!gate.ok && undeclared.length && undeclared.length * 2 <= gate.errors.length + 1) {
          emit({ type: 'gate-repair', sizes: undeclared })
          /* 在**盘上现在这份**上补，别拿最初的 spec 覆写 —— 那会把 roster 重排
             撤销掉（实测：字号登记一跑，§IX 又变回 7 页，闸门重新判空洞）。 */
          project.writeLock(declareSizes(project.readLock(), undeclared))
          project.writeSpec(declareSizesInSpec(project.readSpec(), undeclared))
          route.declaredSizes = undeclared
          postWarnings.push(`这一稿反复用到阶梯外的字号（${undeclared.join(' / ')}px），已按上游的修法把它登记成命名角色，两份产物同步更新`)
          gate = await project.checkFinal()
        }
        route.gateErrors = gate.errors
        if (gate.ok) {
          emit({ type: 'stage', stage: 'export' })
          /* 旁白：走上游 notes_to_audio.py（备注刚拆好），再让导出器把音频
             嵌进 .pptx 并按音频时长自动换页。上游要求动效不能是 on-click，
             所以这里固定 after-previous（见 pm-project.exportPptx）。 */
          let narrationDir = ''
          if (input.narration && input.narration.enabled) {
            const cap = narrationCapability({
              provider: input.narration.provider,
              voice: input.narration.voice,
              env: process.env,
            })
            if (!cap.ok) {
              postWarnings.push(`旁白没有生成：${cap.reason}`)
            } else {
              const nar = await project.narrate({ provider: cap.provider, voice: cap.voice })
              if (nar.ok) {
                narrationDir = nar.dir
                route.narration = { provider: cap.provider, voice: cap.voice, files: nar.files.length }
              } else {
                postWarnings.push(`上游 notes_to_audio 没有跑成功：${String(nar.output || '').slice(-160)}`)
              }
            }
          }
          /* 文档属性要写在导出之前：上游只认项目根下的 metadata.json。 */
          if (deckTitle) project.writeMeta({ title: deckTitle })
          const exported = await project.exportPptx({
            structure: 'flat',
            native: true,
            transition: 'fade',
            animation: 'mixed',
            narration: narrationDir ? { dir: narrationDir } : null,
          })
          if (exported.ok) {
            bytes = exported.bytes
            compileMs = Date.now() - t1
            route.exportFile = exported.file
          } else {
            route.exportError = exported.error
          }
        }
      }
      if (!bytes) {
        emit({
          type: 'stage', stage: 'compile', pages: pages.length,
          reason: project ? 'upstream-gate-failed' : 'no-upstream-project',
          /* 闸门为什么没过 —— 不然界面上只看到「编译失败」，用户无从下手。 */
          detail: String((route.gateErrors || [])[0] || route.exportError || ''),
        })
        if (project) postWarnings.push(`上游导出闸门没过，本稿改走宿主编译器：${(route.gateErrors || [])[0] || route.exportError || '原因未知'}`)
        const compiled = await native.compile({
          svgs: pages,
          width: size.width,
          height: size.height,
          title: deckTitle || 'wizdeck-designed',
          docTitle: deckTitle,
          notes: Object.fromEntries(pages.map((p, i) => [`${String(i + 1).padStart(2, '0')}_${p.name}`, p.notes])),
          /* ★ 真表格 / 真图表 / 真公式要开着 —— 这是「用原 ppt-master 生成原生 PPT」
             的实质。以前这里是 false，于是模型画的表格在 PowerPoint 里只是形状。 */
          nativeObjects: true,
          transition: 'fade',
          /* 兜底编译也要带图：图在项目的 images/ 里，SVG 里写 ../images/x.png，
             所以编译目录要摆成同样的形状（<dir>/images + <dir>/svgs）。 */
          images: imagePool.length ? await collectImageFiles(project, imagePool) : [],
          /* 图标：上游的图标池子在项目目录里，兜底编译的 resource_root 是临时目录
             —— 不搬过去，编译器会报「Project-local icon directory is missing」。 */
          iconsDir: project && project.dir ? path.join(project.dir, 'icons') : '',
        })
        bytes = compiled.bytes
        compileMs = compiled.ms
      }
      pages.forEach((p) => p.warnings.push(...postWarnings))

      emit({ type: 'stage', stage: 'readback' })
      const read = await convert.mod.convertPptx(bytes)
      const doc = read && read.doc
      if (!doc || !Array.isArray(doc.slides) || !doc.slides.length) {
        throw new AppError(502, 'native-readback-empty', 'SVG 已编译成 .pptx，但回读后没有可编辑页面')
      }
      /* 标题以生成时的规则为准，**覆盖**回读来的那一份：回读拿到的往往是
         'Imported deck'（上游不猜标题，`dc:title` 为空时的兜底名）。 */
      if (deckTitle) doc.title = deckTitle

      /* 产物核验：包里到底有几个真表格 / 真图表 / 真公式。编译器是 fail-closed 的，
         但「编译过了」不等于「原生对象落下来了」 —— 自己数一遍，数字回给用户。 */
      const inspected = inspectPptx(bytes)

      return {
        doc,
        bytes: Buffer.from(bytes),
        pages,
        slides: doc.slides.length,
        skipped: failures,
        compileMs,
        usage,
        importReport: read.report,
        style: style ? style.id : '',
        nativeObjects,
        inspected,
        /* 这一稿到底走了哪条路：ppt-master（上游项目 + 上游导出）还是宿主兜底。
           界面与回归都要能看见它，不然「还原」这两个字没有落点。 */
        route,
      }
    } finally {
      /* 上游项目目录是临时的：用完就清掉（成功与失败都清）。 */
      if (project) project.dispose()
    }
  }

  return { design }
}
