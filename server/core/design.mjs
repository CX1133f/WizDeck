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
import { AppError } from './errors.mjs'
import { THEMES } from './build-deck.mjs'
import { auditSvg, buildContract, contractLines, inventorySvg } from './theme.mjs'
import { createQuality, formatForCanvas } from './quality.mjs'
import { getStyle, styleBrief } from './styles.mjs'
import { auditNativeObjects, injectNativeObjects, SLOT_ID } from './native-objects.mjs'
import { inspectPptx } from './pptx-inspect.mjs'
import { createUpstreamProject } from './pptmaster.mjs'

/** 默认画布：与 compile_svg.py 的 expected_viewbox 对齐（1920×1080）。 */
export const DEFAULT_SIZE = { width: 1920, height: 1080 }

/**
 * 系统提示词。规则来源逐条标注，避免日后有人「凭感觉」加约束。
 * §1.0 / §4.3 = vendor references/shared-standards-core.md 的章节号。
 * 实测 = 本仓库跑 compile_svg.py 时被拒的真实报错。
 *
 * @param {{width:number,height:number}} size 画布
 * @param {object} contract 设计契约（色板 / 字号阶梯 / 页型）
 * @param {object} [style] ppt-master 风格（方法 + 视觉默认值）
 */
export function contractPrompt(size, contract, style) {
  const { width, height } = size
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
    `6. 禁止：\`@font-face\`；\`<style>\` 里的外部字体；\`<foreignObject>\`；\`<script>\`；外链 \`<image href="http..."\`。`,
    `7. \`filter\`（阴影/模糊）只能挂在 rect / circle / image / path / polygon / text 上，`,
    `   **不能挂在 \`<g>\` 上**（实测报错：supported native targets are rect, circle, image, path, polygon, text…）。`,
    `8. 渐变（\`objectBoundingBox\` 语义）**不含描边宽度**：不要给零高度的 \`<line>\` 挂渐变描边`,
    `   （实测报错：has zero intrinsic height ... will not render）。要渐变条就写有高度的填充矩形或 path。`,
    ``,
    `## 数据页（表格 / 图表）：留出数据区，**不要自己画表**`,
    `这一页是**表格页**（或图表页）时，版面上要留出一块数据区，固定写法：`,
    `<g id="${SLOT_ID}" data-pptx-bounds="x y w h">`,
    `  <rect x="x" y="y" width="w" height="h" fill="#F4F7FB" stroke="#9AA3AD" stroke-dasharray="10 8"/>`,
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
    `- 字号要有层级：正文不小于画布高度的 2.4%（本页即 ${(contract && contract.sizes && contract.sizes[0]) || Math.round(height * 0.024)}px 起），`,
    `  标题取正文的 1.8~2.6 倍，展示级数字可以更大但要退到背景层。`,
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
export function pagePrompt({ topic, title, outline, index, size, theme, kind, previous, style, brief, globalCtx }) {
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
    style ? `本次风格：${style}（全篇保持这个方法与视觉习惯）` : '',
    previous ? `上一页已经用了这些颜色与字号，请保持同一套（不要换色）：${previous}` : '',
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
    ...hostBlock,
    ``,
    `画布 ${size.width}×${size.height}。只输出这一页的 SVG。`,
  ].filter(Boolean).join('\n')
}

/* ── 校验器 ─────────────────────────────────────────────────────────────── */

const NAMED_ENTITIES = /&(?:mdash|ndash|copy|reg|hellip|rarr|larr|harr|middot|nbsp|bull|lsquo|rsquo|ldquo|rdquo|minus|deg|plusmn|times|divide|frac12|sup2|sup3|eacute|agrave|uuml|ccedil|ordm|sect|para|dagger|permil|euro|pound|yen|cent);/g
/** 只取根级的 <g ...>：靠深度扫描，嵌套实现组不管（契约允许匿名）。 */
function rootGroups(svg) {
  const out = []
  let depth = 0
  const re = /<svg\b|<\/svg>|<g\b[^>]*?(\/?)>|<\/g>/gi
  let m
  while ((m = re.exec(svg))) {
    const tok = m[0]
    if (/^<svg\b/i.test(tok)) { depth = 1; continue }
    if (tok === '</g>') { depth = Math.max(0, depth - 1); continue }
    if (/^<g\b/i.test(tok)) {
      if (depth === 1 && !m[1]) out.push(tok)     /* 根级且非自闭合 */
      if (!m[1]) depth += 1
      continue
    }
  }
  return out
}

/**
 * 产出前的本地校验。目的是**省一次模型往返**：模型最常见的错法在这里就挡掉，
 * 并把具体原因回喂给它重试。真正的权威仍是编译器（fail-closed）。
 */
export function validateSvg(svg, size = DEFAULT_SIZE) {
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
  if (/<image[^>]*href\s*=\s*"https?:/i.test(text)) errors.push('禁止外链 <image href="http…">')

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
  /* 根组重叠：契约超过 1px 就 fail，这里提前拦，省一次编译往返 */
  const zones = groups.map((g) => {
    const m = /data-pptx-bounds\s*=\s*"(-?[\d.]+) (-?[\d.]+) ([\d.]+) ([\d.]+)"/.exec(g)
    return m ? { x: +m[1], y: +m[2], w: +m[3], h: +m[4] } : null
  }).filter(Boolean)
  for (let i = 0; i < zones.length; i++) {
    for (let j = i + 1; j < zones.length; j++) {
      const a = zones[i], b = zones[j]
      const ow = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      const oh = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
      if (ow > 1 && oh > 1) {
        errors.push(`根组 ${i + 1} 与 ${j + 1} 重叠 ${Math.round(ow)}×${Math.round(oh)}px（§4.3 超过 1px 即失败）`)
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

/** 压成安全的文件名主干（compile_svg.py 按 NN_<name>.svg 排序取页序）。 */
function safeName(s, fallback) {
  const cleaned = String(s || '').trim().toLowerCase()
    .replace(/[^a-z0-9一-龥_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return cleaned || fallback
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
    const contract = input.contract || buildContract({
      theme: themePreset,
      outline,
      height: size.height,
      palette: style && style.palette.length ? style.palette : null,
      paletteRoles: style && style.paletteRoles ? style.paletteRoles : null,
      style: style ? style.id : '',
    })
    const system = contractPrompt(size, contract, style)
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

    /* ── 上游项目目录 ──────────────────────────────────────────────────
       有规划产物（design_spec.md + spec_lock.md）时，把它落成上游认的项目目录：
         · 逐页用上游的 `page-context` 切出结构化页 brief（上游自己的投影器）；
         · 用**项目模式**跑上游检查器 —— 这样它才会找到同目录的 spec_lock.md，
           「色板 / 字体 / 字号与锁对齐」这一整层检查真的跑起来（以前只喂单文件，
           这一层是静默跳过的）。
       没有产物或没有 Python 时退回宿主自己的写法，并说明当前走的是哪条路。 */
    const spec = input.spec && input.spec.designSpec ? input.spec : null
    let project = null
    if (spec && pythonPath) {
      project = createUpstreamProject({
        root: deps.root || process.cwd(),
        pythonPath,
        designSpec: spec.designSpec,
        specLock: spec.specLock || '',
        canvasFormat,
      })
    }
    const pages = []
    const failures = []
    /* 这一稿里真正变成原生对象的那些（表格 / 图表）：回给界面当「拿到了什么」。 */
    const nativeObjects = []
    let usage = { promptTokens: 0, completionTokens: 0 }

    /* 事件流：调用方（HTTP SSE / 宿主）拿它把「正在做什么」讲给人听 */
    const emit = (event) => {
      if (typeof input.onEvent === 'function') {
        try { input.onEvent(event) } catch { /* 观察者出错不该影响生成 */ }
      }
    }
    emit({ type: 'stage', stage: 'design', pages: outline.length })

    let previous = ''
    try {
      for (let i = 0; i < outline.length; i++) {
        const kind = (outline[i] && outline[i].kind) || (contract.kinds && contract.kinds[i]) || ''
        /* 上游的页 brief（deck 级锚点 + 这一页要做什么）。拿不到就退回宿主写法。 */
        const brief = project ? await project.pageBrief(i + 1) : null
        const messages = [{ role: 'system', content: system }]
        messages.push({
          role: 'user',
          content: pagePrompt({
            topic: input.topic, outline, index: i, size, theme: input.theme, kind, previous,
            style: style ? style.id : '',
            brief: brief ? brief.page_context : null,
            globalCtx: brief ? brief.global : null,
          }),
        })

        let svg = ''
        let soft = []
        let verdict = { ok: false, errors: ['未产出'], warnings: [] }
        const t0 = Date.now()
        emit({ type: 'page-start', index: i, title: outline[i].title || '' })
        for (let attempt = 0; attempt <= retries; attempt++) {
          let r
          try {
            r = await input.provider.complete(messages, { timeoutMs: pageTimeoutMs })
          } catch (e) {
            /* 单页的上游失败（超时 / 拒答 / 网关错误）不该整批失败：
               记成这一页被跳过，继续下一页，最后在 warnings 里说明。 */
            const detail = (e && e.detail) || (e && e.message) || String(e)
            verdict = { ok: false, errors: [`模型调用失败：${detail}`], warnings: [] }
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
            verdict = validateSvg(parsed, size)
            if (verdict.ok && project) {
              /* 项目模式：检查器会找到同目录的 spec_lock.md，于是「色板 / 字体 /
                 字号与锁对齐」这一层真的跑起来。这一层以前是静默跳过的 ——
                 我们只喂单文件，检查器找不到锁就自己跳过了。 */
              const file = project.writePage(i + 1, safeName(outline[i].title, `page-${i + 1}`), parsed)
              const qc = await project.checkPage(file, canvasFormat)
              if (!qc.ok) verdict = { ok: false, errors: qc.errors, warnings: qc.warnings }
              else if (qc.warnings.length) verdict.warnings = [...verdict.warnings, ...qc.warnings]
            } else if (verdict.ok && quality && quality.available && pythonPath) {
              /* 权威判定：这一步给出的 message 就是编译器会说的话，原样回喂给模型。
                 手写校验器测不到文本溢出、字面几何长度、组透明度这些。 */
              const qc = await quality.check(parsed, pythonPath, canvasFormat)
              if (!qc.ok) verdict = { ok: false, errors: qc.errors, warnings: qc.warnings }
              else if (qc.warnings.length) verdict.warnings = [...verdict.warnings, ...qc.warnings]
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

        if (!verdict.ok) {
          failures.push({ page: i + 1, title: outline[i].title || '', errors: verdict.errors })
          emit({ type: 'page-skipped', index: i, errors: verdict.errors })
          continue
        }
        /* ── 原生对象：把数据页的槽位换成 PowerPoint 的真表格 / 真图表 ────────
           分工是：**模型决定版面，引擎保证原生性**。模型只需要在版面上留一块
           固定 id 的数据区；引擎拿大纲里的数据（模型第 1 阶段就给了）把它换成
           原生对象 —— 表格页在 PowerPoint 里可编辑、可改数，不是画出来的格子。
           注入后要过一遍审计：载荷不完整就**放弃原生化**（保留模型画的），
           不能因为一个真表格把整页弄坏。 */
        let pageWarnings = verdict.warnings
        if (kind === 'table' || kind === 'chart') {
          const data = kind === 'table' ? outline[i].table : outline[i].chart
          /* 规划期定好的 key（上游：Native-ready 的 key 就是标记组的 id）。 */
          const planPage = input.plan && input.plan.pages ? input.plan.pages[i] : null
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
              key,
            })
            pageWarnings = [...pageWarnings, ...injected.warnings]
            if (injected.injected.length) {
              const audit = auditNativeObjects(injected.svg)
              if (audit.errors.length) {
                pageWarnings = [...pageWarnings, `原生${kind === 'table' ? '表格' : '图表'}没能生成（${audit.errors[0]}），保留画出来的样子`]
              } else {
                svg = injected.svg
                nativeObjects.push(...injected.injected)
                emit({ type: 'page-native', index: i, kind, id: injected.injected[0].id })
              }
            }
          }
        }
        pages.push({
          name: safeName(outline[i].title, `page-${i + 1}`),
          svg,
          notes: outline[i].note || '',
          warnings: pageWarnings,
        })
        /* 项目目录里留一份**最终**的 SVG（含原生对象），这样目录里的东西就是
           真正的产物，而不是中间态。 */
        if (project) {
          try { project.writePage(i + 1, safeName(outline[i].title, `page-${i + 1}`), svg) } catch { /* ignore */ }
        }
        emit({ type: 'page-ok', index: i, warnings: pageWarnings, ms: Date.now() - t0 })
        if (input.onPage) input.onPage({ index: i, ok: true, warnings: pageWarnings, ms: Date.now() - t0 })
        /* 跨页连贯性：把这一页真正落定的颜色与字号告诉下一页。
           契约锁住了「允许什么」，这一句锁住「上一页用了什么」—— 两件事不同。 */
        const used = inventorySvg(svg)
        previous = `颜色 ${used.colors.slice(0, 3).map((c) => c.hex).join(' ')}；` +
          `字号 ${used.sizes.slice(0, 3).map((s) => `${s.px}px`).join(' ')}`
      }

      if (!pages.length) {
        throw new AppError(422, 'design-all-failed',
          `${outline.length} 页都没有通过编译前校验。第一页的原因：${(failures[0] && failures[0].errors.join('；')) || '未知'}`)
      }

      emit({ type: 'stage', stage: 'compile', pages: pages.length })
      const compiled = await native.compile({
        svgs: pages,
        width: size.width,
        height: size.height,
        title: input.title || input.topic || 'wizdeck-designed',
        notes: Object.fromEntries(pages.map((p, i) => [`${String(i + 1).padStart(2, '0')}_${p.name}`, p.notes])),
        /* ★ 真表格 / 真图表 / 真公式要开着 —— 这是「用原 ppt-master 生成原生 PPT」
           的实质。以前这里是 false，于是模型画的表格在 PowerPoint 里只是形状。 */
        nativeObjects: true,
        transition: 'fade',
      })
      emit({ type: 'stage', stage: 'readback' })
      const read = await convert.mod.convertPptx(compiled.bytes)
      const doc = read && read.doc
      if (!doc || !Array.isArray(doc.slides) || !doc.slides.length) {
        throw new AppError(502, 'native-readback-empty', 'SVG 已编译成 .pptx，但回读后没有可编辑页面')
      }
      if (input.title && !String(doc.title || '').trim()) doc.title = input.title

      /* 产物核验：包里到底有几个真表格 / 真图表 / 真公式。编译器是 fail-closed 的，
         但「编译过了」不等于「原生对象落下来了」 —— 自己数一遍，数字回给用户。 */
      const inspected = inspectPptx(compiled.bytes)

      return {
        doc,
        bytes: Buffer.from(compiled.bytes),
        pages,
        slides: doc.slides.length,
        skipped: failures,
        compileMs: compiled.ms,
        usage,
        importReport: read.report,
        style: style ? style.id : '',
        nativeObjects,
        inspected,
      }
    } finally {
      /* 上游项目目录是临时的：用完就清掉（成功与失败都清）。 */
      if (project) project.dispose()
    }
  }

  return { design }
}
