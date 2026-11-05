/* ============================================================================
   server/core/strategist.mjs — 规划阶段：把 ppt-master 的 Strategist 接进宿主
   ----------------------------------------------------------------------------
   这一层回答的是「这份演示要做什么」：不是排版，也不是渲染，而是**规划**。
   上游 ppt-master 把规划做成了两个产物：

     · design_spec.md —— 设计规格（沟通契约 / 画布 / 视觉 / 字体 / 版面原则 /
       完整页面 roster §IX）。语法见 templates/design_spec_reference.md，
       机器可读契约见 templates/schemas/design_spec.schema.json。
     · spec_lock.md  —— 执行锁（跨页锚点：画布、沟通、模式、色板、字体、图标、
       每页节奏、禁用项）。语法见 templates/spec_lock_reference.md。

   为什么宿主要照着上游的产物做，而不是继续自己那套「摘要 + 十页型大纲」：
     · 上游的规划层是**方法**（沟通契约六问、阅读模式、五种叙事模式、内容
       分歧度、页面 roster 与节奏、每页必填 Audience move / Relationships），
       这一层决定「讲什么、怎么讲」，比我们的十页型词表表达力强得多；
     · 上游给这套方法配了**可执行的校验**（schema + project_manager.py validate），
       我们照着它的格式产出，就能直接用它的尺子量，而不是自己造一把；
     · 宿主的角色仍然清晰：**模型决定内容与版面，宿主决定视觉锚点与原生性**。
       色板与字号由宿主给定（品牌色 / 风格色板），模型只做语义分配，越界即拒。

   产物关系（单一事实源）：
     plan（模型给的 JSON） → design_spec.md + spec_lock.md（上游语法）
                          → outline（宿主的可编辑页面投影，给人改）
     人改了 outline → 回写 plan → 重新渲染 spec/lock → 逐页执行。
   ========================================================================== */
import { AppError } from './errors.mjs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { KINDS, isKnownKind } from './build-deck.mjs'
import { parseTableData, parseChartData } from './summarize.mjs'
import { loadSpecSchemas, validateDesignSpec, validateSpecLock } from './spec-schema.mjs'
import { THEMES } from './build-deck.mjs'
import { buildContract, scaleRoles, safeFontStack } from './theme.mjs'
import { getStyle, styleBrief } from './styles.mjs'
import { brandBrief, brandPalette, getBrand } from './brands.mjs'
import {
  imageRequestsFromPlan, imagePlanningHint, renderImageSection, renderLockImages,
} from './images.mjs'
import { BRAND_LIBRARY, STYLISTIC_LIBRARIES, iconLibraries, iconNames, pickIconLibrary, resolveIconName, iconVocabulary, iconConceptTable } from './icon-catalog.mjs'

/**
 * 规划阶段的视觉锚点（宿主给，模型不选）。
 * 颜色优先级与 ppt-master 自己的规矩一致：风格自带色板 > 品牌身份；
 * 都没有色板的风格沿用品牌配色（品牌三主题）。
 */
export function planAnchors({ theme, style, height, root, brand }) {
  const themePreset = THEMES[theme] || THEMES.brand
  const st = style ? getStyle(root, style) : null
  /* 品牌身份层（ppt-master 的 brand 工作区）：色板覆盖 style 的 fallback。 */
  const br = brand ? getBrand(root, brand) : null
  const contract = buildContract({
    theme: themePreset,
    outline: [],
    height: height || 1080,
    palette: st && st.palette && st.palette.length ? st.palette : null,
    paletteRoles: st && st.paletteRoles ? st.paletteRoles : null,
    brand: br ? brandPalette(br) : null,
    style: st ? st.id : '',
  })
  const r = contract.roles
  return {
    contract,
    style: st || null,
    styleBrief: st ? styleBrief(st) : null,
    brand: br || null,
    brandBrief: br ? brandBrief(br) : null,
    colors: contract.colors,
    sizes: contract.sizes,
    colorRoles: {
      background: r.field,
      secondary_background: r.surface,
      primary: r.dominant,
      accent: r.accent,
      secondary_accent: r.accent2,
      body_text: r.ink,
      secondary_text: r.muted,
      divider: r.border,
    },
    paletteLine: `本次课件的色板（只能用这些）：${contract.colors.join(' ')}`,
    scaleLine: `字号阶梯（只能用这几档）：${contract.sizes.join(' / ')} px`,
  }
}

export const SPEC_MARKER = '<!-- ppt-master-schema: design-spec/v1 -->'
export const LOCK_MARKER = '<!-- ppt-master-schema: spec-lock/v1 -->'

/** 上游的五种叙事模式（与 spec_lock 的 mode 枚举一致）。 */
export const MODES = ['pyramid', 'narrative', 'instructional', 'showcase', 'briefing']
/** 上游的阅读模式：控制信息承载方式。 */
export const READING_MODES = ['text', 'balanced', 'presentation']
/** 上游的每页节奏标签。 */
export const RHYTHMS = ['anchor', 'dense', 'breathing']

/** 上游的技术基线禁用项（这些行不需要 (user) 标注）。 */
const FORBIDDEN_BASELINE = [
  '`mask`, `<style>`, `class`, external CSS, `<foreignObject>`, `textPath`, `@font-face`, `<animate*>`, `<set>`, `<script>` / event attributes, `<iframe>`',
  'HTML named entities in text; write typography as raw Unicode and escape XML reserved characters',
]

/* ── 提示词 ─────────────────────────────────────────────────────────────── */

/**
 * 规划阶段的系统提示词。规则逐条来自上游（出处写在行内）：
 *   plan-core.md §1 沟通契约 / §2 阅读模式 / §3 内容 / §4 roster 与节奏
 *   strategist.md 的确认语义与产物语法
 *   native-data-interface.md 的原生数据与 Native-ready 约定
 */
export function strategistSystemPrompt(ctx) {
  const { style, anchors } = ctx
  return [
    `你是一名演示的**规划者**（Strategist）。你不画页面、不写 SVG —— 你决定这份演示`,
    `要讲什么、讲给谁、怎么讲、每页承担什么。产物是一份 JSON 计划，宿主会把它`,
    `渲染成 ppt-master 的设计规格（design_spec.md）与执行锁（spec_lock.md），`,
    `再由执行者逐页画版面。`,
    ``,
    `## 一、沟通契约（六问，缺一不可）`,
    `先回答这六个问题，答案要写在 plan.communication 里：`,
    `· audience：谁要接收这份沟通，他们已经知道什么、在意什么？`,
    `· communication_intent：这份演示要达成什么？可以有多个目的，但要写清优先级与顺序。`,
    `· audience_outcome：什么可观察的变化算沟通成功（知道/理解/相信/决定/去做）？`,
    `· core_message：即使别的东西都忘了，也必须落下来的那句话 / 那个决定 / 那个行动。`,
    `· delivery_context：主要靠讲者、靠读者、还是混合（有现场 / 无现场）；次要用途、场合、时间限制。`,
    `· artifact_afterlife：文件之后要支撑什么（评审、审批、归档、交接、复用，还是不需要）？`,
    `★ 沟通意图是开放散文，不是勾选框；不要从固定清单里挑一个词当答案。`,
    ``,
    `## 二、阅读模式与叙事模式`,
    `· reading_mode：text（读文档，信息完整）/ balanced（讲者+页面，默认）/ presentation（靠讲者，页面承载少）。`,
    `  它由 audience、delivery_context、artifact_afterlife 推出来，不是随便选的。`,
    `· mode（叙事模式，只能取这五个之一）：`,
    `  pyramid（结论先行）/ narrative（故事推进）/ instructional（教学步骤）/ showcase（作品陈列）/ briefing（快速通报）。`,
    ``,
    `## 三、内容策略`,
    `content_strategy 写这份稿子与原材料的距离：紧贴原文（保留结构与措辞，只改清晰度）`,
    `/ 平衡重组（按所选模式重排叙事，但 substance 一个不丢）/ 自由重构（重组、重构视角、`,
    `补上连接与过渡）。**硬规则**：再怎么自由也不许引入材料里没有的事实、数字与论断。`,
    ``,
    `## 四、页面 roster（这是这份计划的主体）`,
    `· 页数按要求给足；第一页封面、最后一页收尾。`,
    `· 相邻两页不要同一页型；一份稿子至少四种页型。`,
    `· **每页必须有一个节奏标签**（plan.pages[].rhythm）：`,
    `  anchor（结构性页：封面、章节、目录、收尾）/ dense（信息密集，基准）/ breathing（低密度停顿）。`,
    `  节奏标签是打破「满篇等分卡片」的关键 —— 不要每页都 dense。`,
    `· **每页都要写 Audience move**：听众看这一页之前是什么状态，看完变成什么状态。`,
    `· **每页都要写 Relationships**：这一页的语义单元及其关系（order / link / parent /`,
    `  membership / contrast / overlap），没有就写 none。不要写形状、载体或画法。`,
    `· **封面要有钩子**：从材料里最强的那句话 / 数字 / 冲突里挑一个当封面的主视觉文字。`,
    `· **收尾页要有落点**：写出那句结论与建议的构图，不要写成「谢谢观看」这种空页。`,
    `· 内容页只写「这一页要说什么」，**不要写坐标、字号、颜色** —— 那是执行者的事。`,
    ``,
    `## 五、页型（宿主的渲染词表，只能取这十个）`,
    `cover 封面 / section 章节过渡 / bullets 要点 / two-col 两栏对照 / cards 并列卡片 /`,
    `stats 关键数字 / table 对比表格 / chart 数据图表 / quote 引用 / closing 结尾。`,
    `页型要跟着内容走：材料里有成组的可比数据才用 table / chart / stats，`,
    `没有就别编 —— 宁可整篇没有表格，也不要造一张出来。`,
    ``,
    `## 六、数据页（table / chart）的数据要齐`,
    `· table：columns 3~6 个表头，rows 3~7 行，每行与表头等长（字符串）。`,
    `· chart：categories 3~8 个，series 1~3 个 {name, values}，values 的长度必须等于`,
    `  categories 的长度，值是数字；type 取 column / line / bar / pie。`,
    `· 数据撑不起来（列<3、行<3、分类<3）就不要用这个页型，换成要点页 ——`,
    `  引擎会把撑不起来的表降级成要点，内容一行不丢。`,
    `· visualization 填上游目录里的引用（table/record_table、chart/column_chart 这类）；`,
    `  没有合适的就写 no-template-match。`,
    ``,
    `## 七、颜色与字号（宿主已经定好，你不要管）`,
    `色板与字号阶梯由宿主给定（品牌配色或所选风格自带的色板），你**不选颜色、不选字体**。`,
    `## 八、视觉风格：只能从上游目录里选一个 id`,
    `design_style 这一行**必须**填下面这些 id 之一（上游 spec_lock 的 visual_style 只接受目录里的 id，`,
    `执行者按它加载那一份画法规范；填自然语言等于没有风格）：`,
    ...(ctx.visualStyles && ctx.visualStyles.ids && ctx.visualStyles.ids.length
      ? ctx.visualStyles.ids.map((id) => `· ${id} —— ${ctx.visualStyles.byId.get(id)}`)
      : ['·（本次没有读到风格目录，按 swiss-minimal 执行）']),
    `另外用 theme_name / tone / layout 那几行文字说明你的视觉方向，执行者会照宿主给的锚点画。`,
    ``,
    `## 图标用法（这是上游执行者的画法词汇，不用就等于页面只剩文字和方块）`,
    `选**一个**风格库填进 icon_library（一份稿最多一个，不能混用）：`,
    ...(ctx.iconVocabulary && ctx.iconVocabulary.length
      ? ctx.iconVocabulary.map((x) => `· ${x.lib} —— ${x.count} 个图标；下面这些名字是**真实存在**的：${x.sample.join('、')}`)
      : (ctx.iconLibraries && ctx.iconLibraries.length
        ? ctx.iconLibraries.map((x) => `· ${x.lib} —— ${x.count} 个图标`)
        : ['·（本次没有读到图标库，icon_library 留空）'])),
    `★ 四个库的图标名**不可互换**（上游硬规矩）：同一件事在不同库里叫法不同，`,
    `  例如 \`trending-up\` / \`chart-bar\` / \`target\` 只在 tabler-outline 里有，`,
    `  tabler-filled 里根本没有这些名字。选了哪个库，就只能用那个库里的名字。`,
    `  宿主会按库里的真实文件名逐个校验，认不出的会被剔掉（那一页就少一个图标）。`,
    ...(ctx.iconConcepts && ctx.iconConcepts.length
      ? [
        `★ 这些**抽象词在库里根本不存在**（上游规矩：按「能画出来的东西」找图标，不按抽象概念找）。`,
        `  想用它们，就用下面这个库里的真名 —— 每一对都核过库：`,
        ...ctx.iconConcepts.map((x) => `  · ${x.lib} —— ${x.pairs.map((p) => `${p.concept} → ${p.name}`).join('、')}`),
      ]
      : []),
    `再为需要图标的页在 pages[].icons 里给**图标名**（不带库前缀，上面那份清单里的就是好例子），每页 0~4 个。`,
    `图标只服务语义：一个要点一个图标；纯文字页就不要硬塞。`,
    ``,
    ...(style ? [
      `## 九、本次风格（ppt-master 的 style 工作区）`,
      style.brief,
      `★ 风格决定「怎么讲、怎么摆」：论证纪律、页面角色、构图与密度习惯都按它来。`,
      ``,
    ] : []),
    ...(ctx.brandBrief ? [
      `## 十、本次品牌身份（ppt-master 的 brand 工作区）`,
      ctx.brandBrief,
      `★ 品牌是**身份**（颜色分工、字体、语气、图标家族），风格是**方法**（怎么论证、怎么构图）。`,
      `  两者都守，颜色以品牌为准。`,
      ``,
    ] : []),
    ...(ctx.images ? [
      imagePlanningHint(),
    ] : []),
    `## 输出`,
    /* 不配图时明说别写 images：模型照骨架写，骨架里没有这个键它就不会写。
       那段文字是白写的 —— 这一稿一张图都不取，而规划这一步是纯粹按输出量计时的。 */
    ...(ctx.images ? [] : [
      `本次**不配图**：不要写 images 字段，也不要写图的描述。`,
    ]),
    `只输出一个 JSON 对象，不要 markdown 围栏，不要解释文字。结构：`,
    `{`,
    `  "project_name": "整份演示的标题",`,
    `  "communication": { "audience": "", "communication_intent": "", "audience_outcome": "",`,
    `                    "core_message": "", "delivery_context": "", "artifact_afterlife": "" },`,
    `  "reading_mode": "text|balanced|presentation",`,
    `  "mode": "pyramid|narrative|instructional|showcase|briefing",`,
    `  "content_strategy": "这份稿子与原材料的距离",`,
    `  "design_style": "视觉方向的一句话",`,
    `  "icon_library": "tabler-filled",`,
    `  "theme_name": "视觉主题名",`,
    `  "tone": "语气",`,
    `  "layout": { "hierarchy_direction": "", "composition_tendency": "",`,
    `              "cross_page_continuity": "", "spacing_posture": "", "spacing_anchors": [""] },`,
    `  "pages": [`,
    `    { "no": 1, "part": "所属部分（可选）", "title": "页标题", "kind": "cover",`,
    `      "rhythm": "anchor", "audience_move": "", "relationships": "", "composition": "",`,
    `      "core_message": "", "content": ["要点一", "要点二"], "icons": ["scale"],`,
    `      "visualization": "no-template-match",`,
    /* ★ images 必须**出现在骨架里**：上面那段「## 图片」教模型往 pages[].images
       里写，但骨架里没有这个键时，模型只会照骨架输出 —— 字段在教、在骨架外，
       规划器就一张图都不提（实测：骨架里没有 images 时，整份计划零图片请求，
       取图这一环根本不会发生）。骨架里其它字段给的是**有值的例子**
       （content 两条、icons 一个），images 也照这个风格给一条例子。

       ★ 反过来也一样：**不配图时骨架里就不该有 images**。模型照骨架写，
       于是它会顺手给封面、章节页各编一段图prompt —— 那是白写的：这一稿
       一张图都不会取，而这段文字要占模型的输出 token（实测一份 9 页的计划里，
       images 字段占掉 208~600 字符，规划这一步是纯粹按输出量计时的）。
       不配图就明说「不要写 images」，别让它猜。 */
    ...(ctx.images ? [
      `      "images": [{ "filename": "cover.png", "purpose": "封面主视觉", "via": "ai",`,
      `                   "prompt": "一句话描述这张图", "aspect_ratio": "16:9",`,
      `                   "crop": "adaptive", "pattern": "P1 单视觉" }],`,
    ] : []),
    `      "table": { "columns": [], "rows": [] },`,
    `      "chart": { "type": "column", "categories": [], "series": [] } }`,
    `  ]`,
    `}`,
  ].filter(Boolean).join('\n')
}

/** 规划阶段的用户提示：材料 + 主题 + 页数 + 受众等。 */
export function strategistUserPrompt(input) {
  const mat = String(input.material || '').trim()
  return [
    `课件主题：${input.topic || '（未给出）'}`,
    `要求页数：${input.pages} 页`,
    input.audience ? `受众：${input.audience}` : '',
    input.tone ? `语气：${input.tone}` : '',
    input.language ? `语言：${input.language}` : '',
    input.brief ? `补充要求：${input.brief}` : '',
    ``,
    mat ? `材料：\n${mat}` : '（没有材料，只给了主题 —— 按主题规划）',
  ].filter(Boolean).join('\n')
}

/* ── 计划解析与规范化 ───────────────────────────────────────────────────── */

const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n)
const asArray = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : [])

/** 上游可视化目录（图表 / 表格模板）。key 必须真的存在，否则 §VII 与锁里就是死引用。 */
export function loadVisualizationCatalog(root) {
  const base = join(root, 'vendor', 'ppt-master-main', 'skills', 'ppt-master', 'templates')
  const read = (rel) => {
    try { return JSON.parse(readFileSync(join(base, rel), 'utf8')) } catch { return null }
  }
  const c = read('charts/charts_index.json')
  const t = read('tables/tables_index.json')
  const keys = (idx) => new Set(Object.keys((idx && (idx.charts || idx.tables)) || {}))
  return { chart: keys(c), table: keys(t) }
}

/** 页面默认的可视化引用：按页型取上游目录里最贴切的一个。 */
export const DEFAULT_VISUALIZATION = { table: 'table/record_table', chart: 'chart/column_chart' }

/**
 * 上游的视觉风格目录（references/visual-styles/_index.md 的 id 列）。
 *
 * 为什么必须照目录取值：上游写死了「`visual_style` 的值只能是目录第一列的 id」，
 * 执行者按这个 id 去加载 `visual-styles/<id>.md` 那一份画法规范。锁里写成自由
 * 文字（"克制、专业"）时，风格文件根本不会被读到 —— 观感的差别就在这里。
 */
export function loadVisualStyles(root) {
  const file = join(root, 'vendor', 'ppt-master-main', 'skills', 'ppt-master', 'references', 'visual-styles', '_index.md')
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch { return { ids: [], byId: new Map() } }
  const byId = new Map()
  for (const m of text.matchAll(/\|\s*\[`([a-z0-9-]+)`\]\(\.\/[a-z0-9-]+\.md\)\s*\|\s*([^|]+?)\s*\|/g)) {
    if (!byId.has(m[1])) byId.set(m[1], m[2])
  }
  return { ids: [...byId.keys()], byId }
}

/** 宿主风格 id → 上游视觉风格 id（映射不到时用 fallback，绝不写自由文字进锁）。 */
const HOST_TO_VISUAL_STYLE = {
  'technical-deepdive': 'dark-tech',
  'mbb-consulting': 'editorial',
  'consulting-decision': 'editorial',
  'incident-postmortem': 'data-journalism',
  'operating-review': 'data-journalism',
  'solution-proposal': 'swiss-minimal',
  'academic-research': 'swiss-minimal',
  'investor-pitch': 'swiss-minimal',
  'product-launch': 'glassmorphism',
  'creative-pitch': 'brutalist',
  'narrative-keynote': 'photo-editorial',
  'workshop-teaching': 'sketch-notes',
  'science-explainer': 'sketch-notes',
  'duty-manual': 'blueprint',
}
export const DEFAULT_VISUAL_STYLE = 'swiss-minimal'

export function resolveVisualStyle({ designStyle, style, catalog }) {
  const ids = (catalog && catalog.ids) || []
  if (!ids.length) return { id: DEFAULT_VISUAL_STYLE, mapped: false }
  const wanted = String(designStyle || '').trim().toLowerCase()
  const hit = ids.find((id) => id === wanted || wanted.includes(id) || id.includes(wanted))
  if (hit) return { id: hit, mapped: true }
  const fromHost = HOST_TO_VISUAL_STYLE[String(style || '').toLowerCase()]
  if (fromHost && ids.includes(fromHost)) return { id: fromHost, mapped: true }
  return { id: DEFAULT_VISUAL_STYLE, mapped: false }
}

/**
 * 语言标签 → BCP-47。上游锁里的 `primary_language` 必须是规范化的 BCP-47
 * （spec_lock.schema.json 的 field_patterns 明确拒绝 `zh` 这种没有 script 的写法，
 *  也拒绝 `und`）。界面上给的是「简体中文」这样的标签，这里翻译过去。
 */
export function primaryLanguage(lang) {
  const s = String(lang || '').trim()
  if (!s) return 'zh-Hans'
  if (/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(s)) return s
  const map = {
    '简体中文': 'zh-Hans', '简体': 'zh-Hans', 'zh-hans': 'zh-Hans', '中文': 'zh-Hans',
    '繁體中文': 'zh-Hant', '繁体中文': 'zh-Hant', '繁體': 'zh-Hant', 'zh-hant': 'zh-Hant',
    'english': 'en', 'en': 'en', '英语': 'en',
    '日本語': 'ja', '日语': 'ja', 'ja': 'ja',
    '한국어': 'ko', 'ko': 'ko',
    'français': 'fr', 'fr': 'fr',
    'deutsch': 'de', 'de': 'de',
    'español': 'es', 'es': 'es',
  }
  return map[s.toLowerCase()] || map[s] || 'zh-Hans'
}

/**
 * 把模型给的 JSON 规整成一份可渲染的计划。
 * 这一步是**宿主自己的语义校验**（页数、页型、必填字段、数据是否撑得住、
 * 颜色字号是否越界）。渲染成 markdown 之前的错误在这里拦下，好回喂给模型。
 */
export function parsePlan(raw, ctx = {}) {
  const errors = []
  const warnings = []
  const obj = typeof raw === 'string' ? safeJson(raw) : raw
  if (!obj || typeof obj !== 'object') return { ok: false, errors: ['模型没有返回规划 JSON'], warnings, plan: null }

  const comm = obj.communication && typeof obj.communication === 'object' ? obj.communication : {}
  const communication = {}
  for (const key of ['audience', 'communication_intent', 'audience_outcome', 'core_message', 'delivery_context', 'artifact_afterlife']) {
    communication[key] = clip(comm[key], 400)
    if (!communication[key]) errors.push(`沟通契约缺 ${key}`)
  }

  const readingMode = READING_MODES.includes(String(obj.reading_mode || '').toLowerCase())
    ? String(obj.reading_mode).toLowerCase()
    : 'balanced'
  if (!READING_MODES.includes(String(obj.reading_mode || '').toLowerCase()) && obj.reading_mode) {
    warnings.push(`reading_mode「${obj.reading_mode}」不在词表里，按 balanced 处理`)
  }
  const mode = MODES.includes(String(obj.mode || '').toLowerCase())
    ? String(obj.mode).toLowerCase()
    : 'briefing'
  if (!MODES.includes(String(obj.mode || '').toLowerCase()) && obj.mode) {
    warnings.push(`叙事模式「${obj.mode}」不在词表里，按 briefing 处理`)
  }

  /* 颜色与字号：**宿主分配，模型不参与**。
     品牌色 / 风格色板是身份，模型选了也只会越界（实测它会临时编一个 HEX）。
     theme.mjs 的 buildContract 已经把色板映射成 8 个语义角色，正好对上上游
     design_spec §III 的 8 行 Color Scheme —— 这里只做翻译，不做创作。 */
  const anchorsIn = ctx.anchors || {}
  const colors = { ...(anchorsIn.colorRoles || {}) }
  const missingRoles = ['background', 'secondary_background', 'primary', 'accent', 'secondary_accent', 'body_text', 'secondary_text', 'divider']
    .filter((r) => !colors[r])
  if (missingRoles.length) errors.push(`宿主没有给出语义色角色：${missingRoles.join('、')}`)

  const sizes = (anchorsIn.sizes || []).slice()
  /* 字体栈先过一遍 PPT 安全性：上游把不安全字面判成硬错，带着它每一页都会被打回
     （实测 latin=Inter 直接吃掉一整页的生成时间）。换掉的过程要写进 warnings。 */
  const titleFont = safeFontStack(anchorsIn.titleStack || '"Arial", "PingFang SC", "Microsoft YaHei", sans-serif')
  const bodyFont = safeFontStack(anchorsIn.bodyStack || '"Arial", "PingFang SC", "Microsoft YaHei", sans-serif')
  for (const [label, f] of [['标题', titleFont], ['正文', bodyFont]]) {
    if (f.replaced.length) warnings.push(`${label}字体的 ${f.replaced.join('、')} 不是 PPT 安全字面，已换成 Arial`)
  }
  const typography = {
    title_stack: titleFont.stack,
    body_stack: bodyFont.stack,
    body: sizes[0] || 26,
    subtitle: sizes[1] || sizes[0] || 26,
    title: sizes[2] || sizes[1] || 26,
    annotation: sizes[0] || 26,
    /* 阶梯的**全部档位**都要进锁（角色锚点），否则执行者用了第 4/5 档就被上游
       检查器判「undeclared font-size … exceeds the sparse-display limit」。 */
    ladder: sizes,
    roles: scaleRoles(sizes),
  }
  if (!sizes.length) errors.push('宿主没有给出字号阶梯')

  const layoutIn = obj.layout && typeof obj.layout === 'object' ? obj.layout : {}
  const layout = {
    hierarchy_direction: clip(layoutIn.hierarchy_direction, 200) || '视觉重心在上，视线自上而下',
    composition_tendency: clip(layoutIn.composition_tendency, 200) || '一个视觉重心 + 少量陪衬',
    cross_page_continuity: clip(layoutIn.cross_page_continuity, 200) || '标题位置与强调色在全篇保持一致',
    spacing_posture: clip(layoutIn.spacing_posture, 80) || '随页面节奏变化',
    spacing_anchors: asArray(layoutIn.spacing_anchors).map((x) => clip(x, 40)).filter(Boolean).slice(0, 6),
  }
  if (!layout.spacing_anchors.length) layout.spacing_anchors = ['96px 页边距', '28px 块间距', '40px 分栏沟槽', '16px 圆角', '1.5 倍正文行距']

  /* 页面 roster。 */
  const pagesIn = asArray(obj.pages)
  const want = Math.max(3, Number(ctx.pages) || 9)
  const pages = []
  for (let i = 0; i < pagesIn.length; i++) {
    const p = pagesIn[i] || {}
    const kindRaw = String(p.kind || p.type || '').toLowerCase()
    const kind = isKnownKind(kindRaw) ? kindRaw : 'bullets'
    if (kindRaw && !isKnownKind(kindRaw)) warnings.push(`第 ${i + 1} 页的页型「${kindRaw}」不在词表里，按要点页处理`)
    const rhythm = RHYTHMS.includes(String(p.rhythm || '').toLowerCase()) ? String(p.rhythm).toLowerCase() : 'dense'
    const page = {
      no: i + 1,
      part: clip(p.part, 40),
      title: clip(p.title, 60),
      kind,
      rhythm,
      audience_move: clip(p.audience_move, 300),
      relationships: clip(p.relationships, 300),
      composition: clip(p.composition, 300),
      core_message: clip(p.core_message, 200),
      content: asArray(p.content).map((x) => clip(typeof x === 'string' ? x : (x && x.text) || '', 160)).filter(Boolean).slice(0, 8),
      visualization: clip(p.visualization, 60) || 'no-template-match',
      /* 想要的图标先留着原名，等库定了再逐个校验（不在库里的会被剔掉）。 */
      iconWanted: asArray(p.icons).map((x) => clip(x, 40)).filter(Boolean).slice(0, 4),
      /* 图片请求（上游 §VIII 的行）：规划器只提议，宿主校验后交给取图脚本。 */
      images: asArray(p.images).filter((x) => x && typeof x === 'object').slice(0, 2),
    }
    if (!page.title) {
      /* 没标题的页直接丢掉并说明 —— 丢一页比整份规划失败好，
         但绝不静默（上游的规矩：不静默改，一律记 warning）。 */
      warnings.push(`第 ${i + 1} 页没有标题，已丢弃`)
      continue
    }
    if (!page.audience_move) errors.push(`第 ${i + 1} 页缺 Audience move（听众看前看后的状态变化）`)
    if (!page.relationships) errors.push(`第 ${i + 1} 页缺 Relationships（语义单元及其关系，没有就写 none）`)
    if (!page.core_message) page.core_message = page.content[0] || page.title
    /* 数据页：撑不起来就降级成要点页，内容一行不丢。 */
    if (kind === 'table') {
      const t = parseTableData(p.table)
      if (t.columns.length < 3 || t.rows.length < 3) {
        warnings.push(`第 ${i + 1} 页的表格数据撑不起来（${t.columns.length} 列 × ${t.rows.length} 行），已降级为要点页`)
        page.kind = 'bullets'
        page.content = page.content.length ? page.content : t.rows.map((r) => r.join(' · '))
      } else {
        page.table = t
      }
    }
    if (kind === 'chart') {
      const c = parseChartData(p.chart)
      if (c.categories.length < 3 || !c.series.length) {
        warnings.push(`第 ${i + 1} 页的图表数据撑不起来（${c.categories.length} 个分类），已降级为要点页`)
        page.kind = 'bullets'
        page.content = page.content.length ? page.content : c.categories.map((cat, n) => `${cat}：${c.series.map((s) => s.values[n]).filter((v) => v != null).join(' / ')}`)
      } else {
        page.chart = c
      }
    }
    /* 可视化引用必须真的在上游目录里 —— 否则 §VII 与锁里就是死引用，
       上游的 visualization_recall.py validate 会拒。 */
    if (page.table || page.chart) {
      const family = page.table ? 'table' : 'chart'
      const fallback = DEFAULT_VISUALIZATION[family]
      const ref = page.visualization && page.visualization !== 'no-template-match' ? page.visualization : fallback
      const [f, k] = ref.split('/')
      const catalog = ctx.catalog && ctx.catalog[f]
      if (!f || !k || !catalog || !catalog.has(k)) {
        warnings.push(`第 ${i + 1} 页的可视化引用「${ref}」不在上游目录里，已改用 ${fallback}`)
        page.visualization = fallback
      } else {
        page.visualization = `${f}/${k}`
      }
    }
    /* 原生对象的 key：**规划期就定好**（上游 native-data-interface.md 的规矩：
       Native-ready 的 key 就是标记组的 id 与 metadata 的 name）。这样上游那句
       「每个 =yes 的 key 恰好对应一个标记组」的检查才不是空转。 */
    if (page.table || page.chart) {
      page.nativeKey = `p${String(page.no).padStart(2, '0')}-${page.table ? 'table' : 'chart'}`
    }
    pages.push(page)
  }

  if (!pages.length) errors.push('规划里没有任何一页')
  if (pages.length !== want) {
    warnings.push(`规划给了 ${pages.length} 页，要求 ${want} 页`)
  }
  if (pages.length && pages[0].kind !== 'cover') {
    pages[0].kind = 'cover'
    warnings.push('第一页不是封面，已按封面处理')
  }
  if (pages.length > 1 && pages[pages.length - 1].kind !== 'closing') {
    pages[pages.length - 1].kind = 'closing'
    warnings.push('最后一页不是收尾页，已按收尾页处理')
  }

  /* 页序必须连续：§IX 的 Slide 编号 = svg_output/ 的 NN_ 序号 = 锁里的 Pxx。
     上面会因为「没标题」丢页，不重编号就出现 1..6,8 这样的空洞 —— 上游终检立刻
     判「no SVG for Slide 08 / no §IX block for page 07」，导出闸门直接关死。
     原生对象的 key 里也带页号，一起改。 */
  pages.forEach((p, n) => {
    p.no = n + 1
    if (p.nativeKey) {
      p.nativeKey = `p${String(p.no).padStart(2, '0')}-${p.table ? 'table' : 'chart'}`
    }
  })

  /* 视觉风格：**锁里只能写上游目录的 id**（上游的硬规则），执行者按 id 加载
     visual-styles/<id>.md 的画法规范。模型给的是自然语言方向，这里翻译成 id；
     翻译不出来时用默认 id 并说出来 —— 写自由文字进锁等于没有风格。 */
  const visualCatalog = ctx.visualStyles || (ctx.root ? loadVisualStyles(ctx.root) : { ids: [], byId: new Map() })
  const styleId = resolveVisualStyle({ designStyle: obj.design_style, style: ctx.style, catalog: visualCatalog })
  if (!styleId.mapped) {
    warnings.push(`模型给的视觉方向没能对上上游风格目录，本次按 ${styleId.id} 的画法执行`)
  }

  /* 图标：**一份稿最多一个风格库**（上游 README 的硬规矩），且图标名必须真的在
     库里 —— 上游 icon_sync.py 遇到不认识的名字直接非零退出，活到导出阶段就炸。
     这里以库里的真实文件名为权威名单，认不出的当场剔掉并说出来。

     ★ 但「模型报的库」与「模型给的名字」经常互相矛盾：上游明说四个库的图标名
       **不可互换**（`trending-up` 是 tabler-outline 的叫法，tabler-filled 里没有），
       而模型常常照抄骨架里的库、凭记忆写另一个库的名字 —— 实测十页的图标几乎
       被剔光。所以这里先把库**校准**成「真能装下这些名字」的那个（仍然只有一个
       库，不违反上游规矩），再在库内做**近名回退**（`lightbulb` → `bulb`），
       实在认不出的才剔。 */
  const wantedLib = String(obj.icon_library || '').trim().toLowerCase()
  const available = ctx.root ? iconLibraries(ctx.root).filter((x) => x.lib !== BRAND_LIBRARY) : []
  let iconLibrary = ''
  if (wantedLib && STYLISTIC_LIBRARIES.includes(wantedLib)) {
    if (available.some((x) => x.lib === wantedLib)) iconLibrary = wantedLib
    else warnings.push(`图标库「${wantedLib}」在本次上游资产里不存在，本稿不使用图标`)
  } else if (obj.icon_library) {
    warnings.push(`图标库「${obj.icon_library}」不是上游的四个风格库之一，本稿不使用图标`)
  }
  const inventory = new Set()
  if (iconLibrary && ctx.root) {
    /* ① 校准库：模型给的库装不下它自己给的名字时，换成装得下的那个。 */
    const allWanted = pages.flatMap((p) => p.iconWanted || [])
    const picked = pickIconLibrary(ctx.root, iconLibrary, allWanted)
    if (picked.switched) {
      warnings.push(`图标库已从「${iconLibrary}」改成「${picked.lib}」：模型给的图标名都在那个库里（${picked.hits}/${picked.total} 命中）`)
      iconLibrary = picked.lib
    }
    /* ② 在库里逐个找：精确 → 近名。认不出的才剔。 */
    for (const p of pages) {
      const kept = []
      const dropped = []
      const renamed = []
      for (const n of (p.iconWanted || [])) {
        const hit = resolveIconName(ctx.root, iconLibrary, n)
        if (!hit) { dropped.push(n); continue }
        kept.push(hit.name)
        if (hit.name !== n) renamed.push(`${n} → ${hit.name}`)
      }
      if (dropped.length) {
        warnings.push(`第 ${p.no} 页的图标 ${dropped.join('、')} 不在 ${iconLibrary} 库里，已剔掉`)
      }
      if (renamed.length) {
        warnings.push(`第 ${p.no} 页的图标按 ${iconLibrary} 库里的真实名字改了：${renamed.join('、')}`)
      }
      p.icons = kept
      kept.forEach((n) => inventory.add(n))
    }
  } else {
    for (const p of pages) p.icons = []
  }

  /* 图片请求（上游 §VIII 的行）：宿主在这里做语义校验（裸文件名 / 获取方式 /
     提示词 / 比例）。**不合格只记 warning 并丢掉那一行** —— 一张配图的问题
     不该把整份规划毙掉（上游自己的做法也是把这一行标成 Needs-Manual）。 */
  const imgReq = imageRequestsFromPlan({ pages })
  for (const e of imgReq.errors) warnings.push(`图片：${e}`)

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    plan: {
      project_name: clip(obj.project_name, 80) || clip(obj.title, 80) || '未命名演示',
      communication,
      reading_mode: readingMode,
      mode,
      content_strategy: clip(obj.content_strategy, 400) || '平衡重组：保留全部实质，按叙事模式重排',
      design_style: clip(obj.design_style, 200) || clip(obj.theme_name, 80) || '清晰、专业、克制',
      visual_style: styleId.id,
      icon_library: iconLibrary,
      icon_inventory: [...inventory],
      theme_name: clip(obj.theme_name, 80) || '默认主题',
      tone: clip(obj.tone, 80) || '专业、克制',
      colors,
      typography,
      layout,
      images: imgReq.requests,
      pages,
    },
  }
}

function safeJson(text) {
  const s = String(text || '').trim()
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s)
  const body = fence ? fence[1].trim() : s
  try { return JSON.parse(body) } catch { /* fall through */ }
  const a = body.indexOf('{')
  const b = body.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  try { return JSON.parse(body.slice(a, b + 1)) } catch { return null }
}

/* ── 渲染 design_spec.md ────────────────────────────────────────────────── */

const md = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')

/** 画布格式名（上游 canvas-formats 的 id）。 */
export function canvasFormat(ctx) {
  return ctx.format || 'ppt169'
}

/**
 * 渲染上游语法的 design_spec.md。
 * @param {object} plan
 * @param {{size:{width:number,height:number}, format:string, style?:string, date?:string}} ctx
 */
export function renderDesignSpec(plan, ctx) {
  const { width, height } = ctx.size
  const fmt = canvasFormat(ctx)
  const c = plan.colors || {}
  const t = plan.typography || {}
  const L = plan.layout || {}
  const comm = plan.communication || {}
  const date = ctx.date || new Date().toISOString().slice(0, 10)
  const out = []

  out.push(SPEC_MARKER)
  out.push(`# ${plan.project_name} - Design Spec`)
  out.push('')
  out.push('## I. Project Information')
  out.push('')
  out.push('| Item | Value |')
  out.push('| --- | --- |')
  out.push(`| Project Name | ${md(plan.project_name)} |`)
  out.push(`| Canvas Format | ${fmt} (${width} × ${height}) |`)
  out.push(`| Page Count | ${plan.pages.length} |`)
  out.push(`| Primary Language | ${primaryLanguage(ctx.language)} |`)
  out.push(`| Target Audience | ${md(comm.audience)} |`)
  out.push(`| Communication Intent | ${md(comm.communication_intent)} |`)
  out.push(`| Desired Audience Outcome | ${md(comm.audience_outcome)} |`)
  out.push(`| Core Message / Ask / Action | ${md(comm.core_message)} |`)
  out.push(`| Delivery Context | ${md(comm.delivery_context)} |`)
  out.push(`| Artifact Afterlife | ${md(comm.artifact_afterlife)} |`)
  out.push(`| Reading Mode | ${plan.reading_mode} |`)
  out.push(`| Content Strategy | ${md(plan.content_strategy)} |`)
  out.push(`| Design Style | ${md(plan.design_style)} |`)
  /* 这一行是上游 image_gen.py 的**闸门**：manifest 模式下它必须是
     api / auto / host-native / manual 之一，否则上游直接退出
     （vendor scripts/image_gen.py:427-436）。有 AI 配图时写 api。 */
  const aiImages = (plan.images || []).filter((r) => r.via === 'ai')
  out.push(`| AI Image Acquisition Path | ${aiImages.length ? 'api' : 'not applicable'} |`)
  out.push('| Generation Mode | continuous |')
  out.push('| Spec Refinement | disabled |')
  out.push('| Speaker Notes | enabled — 页面备注由宿主大纲携带 |')
  out.push('| Custom Animations | disabled |')
  out.push(`| Narration Audio | ${ctx.narration ? 'enabled — 宿主按页生成 TTS 旁白并嵌入 .pptx' : 'disabled'} |`)
  out.push(`| Created Date | ${date} |`)
  out.push('')

  out.push('## II. Canvas Specification')
  out.push('')
  out.push('| Property | Value |')
  out.push('| --- | --- |')
  out.push(`| Format | ${fmt} |`)
  out.push(`| Dimensions | ${width} × ${height} |`)
  out.push(`| viewBox | \`0 0 ${width} ${height}\` |`)
  out.push(`| Margins | ${md(L.spacing_anchors && L.spacing_anchors[0] ? L.spacing_anchors[0] : '96px')} |`)
  out.push(`| Content Area | ${width - 192} × ${height - 192} |`)
  out.push('')

  out.push('## III. Visual Theme')
  out.push('')
  out.push('### Theme Style')
  out.push('')
  out.push(`- **Mode**: ${plan.mode}`)
  out.push(`- **Visual style**: ${md(plan.design_style)}`)
  out.push(`- **Visual style (locked id)**: ${plan.visual_style || DEFAULT_VISUAL_STYLE}`)
  out.push(`- **Theme**: ${md(plan.theme_name)}`)
  out.push(`- **Tone**: ${md(plan.tone)}`)
  out.push('')
  out.push('### Color Scheme')
  out.push('')
  out.push('| Role | HEX | Purpose |')
  out.push('| --- | --- | --- |')
  const purposes = {
    background: '页面底色',
    secondary_background: '卡片 / 分区块的底色',
    primary: '主色：标题与关键结构',
    accent: '强调色：只服务一个重点',
    secondary_accent: '次强调色：并列要素的区分',
    body_text: '正文',
    secondary_text: '注解、脚注、次级说明',
    divider: '分隔线、表格线、边框',
  }
  for (const role of Object.keys(purposes)) {
    out.push(`| ${role} | ${c[role] || '#000000'} | ${purposes[role]} |`)
  }
  out.push('')
  /* 上游 schema 的条件规则（design_spec.schema.json:72-85）：§VIII 里只要出现
     一行 Acquire Via = ai，§III 就必须有「### AI Image Strategy」子标题 ——
     缺了整个设计规格过不了上游自己的校验。 */
  if (aiImages.length) {
    out.push('### AI Image Strategy')
    out.push('')
    out.push(`- **Acquisition path**: api —— 提示词来自规划期，由上游 image_gen.py 生成`)
    out.push(`- **Image count**: ${aiImages.length} 张（${aiImages.map((r) => r.filename).join('、')}）`)
    out.push('- **Prompt discipline**: 画面里不烘正文、数据、项目符号与长引文 —— 文字由页面自己画')
    out.push('- **Style anchor**: 图片与全篇同一套色板、构图习惯与视觉重心，不做另一套语言')
    out.push('- **Crop policy**: 铺满裁切用 xMidYMid slice；完整显示用 xMidYMid meet；不改原图比例')
    out.push('')
  }

  out.push('## IV. Typography System')
  out.push('')
  out.push('### Font Plan')
  out.push('')
  out.push('| Role | Character (Reference) | Primary | English if non-English | Fallback tail |')
  out.push('| --- | --- | --- | --- | --- |')
  out.push(`| Title | 无衬线、克制、层级清晰 | ${md(t.title_stack)} | ${md(t.title_stack)} | sans-serif |`)
  out.push(`| Body | 无衬线、可读 | ${md(t.body_stack)} | ${md(t.body_stack)} | sans-serif |`)
  out.push('')
  out.push(`- **Title stack**: ${md(t.title_stack)}`)
  out.push(`- **Body stack**: ${md(t.body_stack)}`)
  out.push('')
  out.push('### Font Size Hierarchy')
  out.push('')
  out.push('| Purpose | Anchor Size (px) |')
  out.push('| --- | ---: |')
  const ladder = t.roles && Object.keys(t.roles).length ? t.roles : scaleRoles(t.ladder || [])
  for (const [role, px] of Object.entries(ladder)) out.push(`| ${role} | ${px} |`)
  out.push('| annotation | ' + (t.body || ladder.body) + ' |')
  out.push('')

  out.push('## V. Layout Principles')
  out.push('')
  out.push('### Deck-wide Direction')
  out.push('')
  out.push(`- **Hierarchy direction**: ${md(L.hierarchy_direction)}`)
  out.push(`- **Composition tendency**: ${md(L.composition_tendency)}`)
  out.push(`- **Cross-page continuity**: ${md(L.cross_page_continuity)}`)
  out.push(`- **Spacing posture**: ${md(L.spacing_posture)}`)
  out.push(`- **Spacing anchors**: ${md((L.spacing_anchors || []).join('；'))}`)
  out.push('')

  out.push('## VI. Icon Usage Specification')
  out.push('')
  /* 图标是上游执行者的画法词汇。这里写的是**规划期定好并逐个验过名**的那一份，
     执行者只准用这些名字；一个都不选时也照样写出来（"none"），不留含糊。 */
  out.push(`- **Primary bundled library**: ${plan.icon_library || 'none'}`)
  if (plan.icon_library && (plan.icon_inventory || []).length) {
    out.push(`- **Inventory**: ${plan.icon_inventory.join(', ')}`)
    out.push('')
    out.push('| Icon Path | Suitable Scenarios |')
    out.push('| --- | --- |')
    for (const p of plan.pages) {
      for (const name of (p.icons || [])) {
        out.push(`| \`${plan.icon_library}/${name}\` | ${md(`第 ${p.no} 页 ${p.title}`)} |`)
      }
    }
  } else {
    out.push('- **Inventory**: none')
    out.push('')
    out.push('| Icon Path | Suitable Scenarios |')
    out.push('| --- | --- |')
  }
  out.push('')

  /* §VII 只在真的有图表/表格目录引用时出现（上游要求整节一起出现或整节不出现）。 */
  const vizRows = plan.pages.filter((p) => p.table || p.chart)
  if (vizRows.length) {
    out.push('## VII. Visualization Reference List')
    out.push('')
    out.push('| Page | Family | Template | Usage |')
    out.push('| --- | --- | --- | --- |')
    for (const p of vizRows) {
      const ref = p.visualization && p.visualization !== 'no-template-match' ? p.visualization : (p.table ? 'table/record_table' : 'chart/column_chart')
      const [family, key] = ref.split('/')
      out.push(`| P${String(p.no).padStart(2, '0')} | ${family} | ${key} | ${p.table ? 'cell-grid table' : 'value-driven chart'} |`)
    }
    out.push('')
  }

  /* §VIII 图片资源表：上游要求「整节一起出现或整节不出现」。
     表体只列**已放置**的行 —— 取图之前还没有已放置的行，节存在、表体为空；
     取图之后由 design.mjs 就地补上（patchImageSection）。 */
  out.push(renderImageSection(plan.images || [], ctx.imageStatuses || {}))
  out.push('')

  out.push('## IX. Content Outline')
  out.push('')
  let part = null
  for (const p of plan.pages) {
    if (p.part && p.part !== part) {
      part = p.part
      out.push(`### Part: ${md(part)}`)
      out.push('')
    }
    out.push(`#### Slide ${String(p.no).padStart(2, '0')} - ${md(p.title)}`)
    out.push('')
    out.push(`- **Audience move**: ${md(p.audience_move)}`)
    out.push(`- **Relationships**: ${md(p.relationships || 'none')}`)
    if (p.composition) out.push(`- **Composition**: ${md(p.composition)}`)
    out.push(`- **Title**: ${md(p.title)}`)
    out.push(`- **Core message**: ${md(p.core_message)}`)
    out.push(`- **Content**: ${md(p.content.join('；'))}`)
    if (p.table) {
      out.push('')
      out.push(`| ${p.table.columns.join(' | ')} |`)
      out.push(`| ${p.table.columns.map(() => '---').join(' | ')} |`)
      for (const row of p.table.rows) out.push(`| ${row.join(' | ')} |`)
    }
    if (p.chart) {
      const cats = p.chart.categories.join(' / ')
      const series = p.chart.series.map((s) => `${s.name}: ${s.values.join(',')}`).join('; ')
      out.push(`- **Chart data**: ${md(cats)} ｜ ${md(series)}`)
    }
    if (p.table || p.chart) {
      const ref = p.visualization && p.visualization !== 'no-template-match' ? p.visualization : (p.table ? 'table/record_table' : 'chart/column_chart')
      out.push(`- **Visualization**: ${ref}`)
      out.push(`- **Native-ready**: ${p.nativeKey || `${p.table ? 'table' : 'chart'}`}=yes`)
    }
    out.push('')
  }

  out.push('## X. Speaker Notes Requirements')
  out.push('')
  out.push('- **Generation**: enabled')
  out.push('- **Filename**: match each SVG filename under `notes/`')
  out.push('- **Content**: 页面备注由宿主的大纲携带；执行者按页写入 notes/')
  out.push('- **Total duration**: 按页数估计，每页 40~60 秒')
  out.push('- **Notes style**: 口语化，能照着讲')
  out.push(`- **Presentation purpose**: ${md(comm.communication_intent)}`)
  out.push('')

  return out.join('\n')
}

/* ── 渲染 spec_lock.md ──────────────────────────────────────────────────── */

/**
 * 渲染上游语法的 spec_lock.md（执行锁：跨页锚点）。
 * 锁里只放「全篇复用」的锚点，不放局部画法 —— 这是上游的分工。
 */
export function renderSpecLock(plan, ctx) {
  const { width, height } = ctx.size
  const fmt = canvasFormat(ctx)
  const c = plan.colors || {}
  const t = plan.typography || {}
  const comm = plan.communication || {}
  const out = []
  out.push(LOCK_MARKER)
  out.push('# Execution Lock')
  out.push('')

  out.push('## canvas')
  out.push(`- viewBox: 0 0 ${width} ${height}`)
  out.push(`- format: ${fmt}`)
  out.push('')

  out.push('## communication')
  out.push(`- primary_language: ${primaryLanguage(ctx.language)}`)
  out.push(`- audience: ${md(comm.audience)}`)
  out.push(`- objective: ${md(comm.communication_intent)} ${md(comm.audience_outcome)}`.trim())
  out.push(`- core_message: ${md(comm.core_message)}`)
  out.push(`- consumption_mode: ${plan.reading_mode}`)
  out.push('')

  out.push('## mode')
  out.push(`- mode: ${plan.mode}`)
  out.push('')

  out.push('## visual_style')
  /* 上游的硬规则：这一行的值只能是 visual-styles 目录里的 id —— 执行者据此加载
     那一份画法规范。自然语言的描述在 design_spec §III，不在锁里。 */
  out.push(`- visual_style: ${plan.visual_style || DEFAULT_VISUAL_STYLE}`)
  out.push('')

  out.push('## colors')
  for (const role of ['background', 'secondary_background', 'primary', 'accent', 'secondary_accent', 'body_text', 'secondary_text', 'divider']) {
    out.push(`- ${role}: ${c[role] || '#000000'}`)
  }
  out.push('')

  out.push('## typography')
  out.push(`- font_family: ${md(t.body_stack)}`)
  out.push(`- title_family: ${md(t.title_stack)}`)
  out.push(`- body_family: ${md(t.body_stack)}`)
  /* 角色锚点：上游检查器拿这一组值判「这一页的字号是不是结构性的」。
     阶梯的每一档都必须出现 —— 少一档，用到它的那一页就被判违规。
     annotation 与 body 同值但语义不同（注解、脚注走这一行）。 */
  const roles = t.roles && Object.keys(t.roles).length ? t.roles : scaleRoles(t.ladder || [])
  const seen = new Set()
  for (const [role, px] of Object.entries(roles)) {
    if (!px || seen.has(role)) continue
    seen.add(role)
    out.push(`- ${role}: ${px}`)
  }
  if (!seen.has('annotation')) out.push(`- annotation: ${t.body}`)
  out.push('')

  out.push('## icons')
  out.push(`- library: ${plan.icon_library || 'none'}`)
  out.push(`- inventory: ${(plan.icon_inventory || []).join(', ') || 'none'}`)
  /* 线框库的描边宽度是画法的一部分（上游默认 2）；其它库不写这一行。 */
  if (plan.icon_library === 'tabler-outline') out.push('- stroke_width: 2')
  out.push('')

  /* 图片段（上游 spec_lock_reference.md:85）：
     `- p04: images/a.png | source=ai | crop=adaptive`
     只有**已经取到**的图才进锁（未放置的不进）；取图之前这一段是空的。 */
  const lockImages = renderLockImages(plan.images || [], ctx.imageStatuses || {})
  if (lockImages.length) {
    out.push(...lockImages)
  }

  const viz = plan.pages.filter((p) => p.table || p.chart)
  if (viz.length) {
    out.push('## page_visualizations')
    for (const p of viz) {
      const ref = p.visualization && p.visualization !== 'no-template-match' ? p.visualization : (p.table ? 'table/record_table' : 'chart/column_chart')
      out.push(`- P${String(p.no).padStart(2, '0')}: ${ref}`)
    }
    out.push('')
  }

  out.push('## page_rhythm')
  for (const p of plan.pages) out.push(`- P${String(p.no).padStart(2, '0')}: ${p.rhythm}`)
  out.push('')

  out.push('## pptx_structure')
  out.push('- mode: flat')
  out.push('')

  out.push('## forbidden')
  for (const row of FORBIDDEN_BASELINE) out.push(`- ${row}`)
  out.push('')

  return out.join('\n')
}

/* ── 计划 → 宿主的大纲（给人改的那份） ───────────────────────────────────── */

/**
 * 把计划投影成宿主的可编辑大纲。
 * 字段与上游一一对应：audience_move / relationships / composition / rhythm 是
 * 规划的理由，人改不动就不改；title / points / 数据 是人能改的。
 */
export function planToOutline(plan) {
  return (plan.pages || []).map((p) => {
    const page = {
      kind: p.kind,
      title: p.title,
      points: (p.content || []).slice(),
      note: '',
      audience_move: p.audience_move,
      relationships: p.relationships,
      composition: p.composition,
      core_message: p.core_message,
      rhythm: p.rhythm,
      part: p.part || '',
      /* 图标名是规划期定好的（人已改过的大纲也带过来），执行者只准用这些。 */
      icons: (p.icons || []).slice(),
      /* 图片请求：规划器要的那张（人改过的大纲也带过来）。 */
      images: (p.images || []).map((x) => ({ ...x })),
    }
    if (p.table) page.table = { columns: p.table.columns.slice(), rows: p.table.rows.map((r) => r.slice()) }
    if (p.chart) page.chart = { type: p.chart.type, categories: p.chart.categories.slice(), series: p.chart.series.map((s) => ({ name: s.name, values: s.values.slice() })) }
    return page
  })
}

/**
 * **流式**抽出来的一页 → 大纲形状。
 *
 * 为什么单独一个函数，而不是复用 parsePlan：parsePlan 处理的是**整份**计划 ——
 * 它在收尾时会把第一页改成封面、最后一页改成收尾，还要拿色板与可视化目录做
 * 校验。增量阶段我们只知道「这一页写完了」，不知道它是不是最后一页，那份校验
 * 也需要整份计划的上下文。所以这里只做**逐页**能做的规整：字段口径、长度上限、
 * 页型词表、数据页的行列 —— 与 parsePlan 用的是同一把尺子。
 *
 * 没标题的页返回 null（不出现）：parsePlan 也会丢掉它并说明。增量阶段先按同一
 * 条规则丢，用户看到的页数与最后拿到的一致，不会以为「有一页凭空消失了」。
 *
 * @param {object} raw 从流式原文里切出来的原始页对象
 * @param {number} index 这一页是第几页（0 起）
 * @returns {object|null}
 */
export function liveOutlinePage(raw, index = 0) {
  const p = raw && typeof raw === 'object' ? raw : {}
  const kindRaw = String(p.kind || p.type || '').toLowerCase()
  const kind = isKnownKind(kindRaw) ? kindRaw : 'bullets'
  const content = asArray(p.content)
    .map((x) => clip(typeof x === 'string' ? x : (x && x.text) || '', 160))
    .filter(Boolean)
    .slice(0, 8)
  const title = clip(p.title, 60)
  /* 没标题的页不出现（与 parsePlan 同一口径）。 */
  if (!title) return null
  const page = {
    kind,
    title,
    points: content,
    note: '',
    audience_move: clip(p.audience_move, 300),
    relationships: clip(p.relationships, 300),
    composition: clip(p.composition, 300),
    core_message: clip(p.core_message, 200) || content[0] || title,
    rhythm: RHYTHMS.includes(String(p.rhythm || '').toLowerCase()) ? String(p.rhythm).toLowerCase() : 'dense',
    part: clip(p.part, 40),
    icons: asArray(p.icons).map((x) => clip(x, 40)).filter(Boolean).slice(0, 4),
    images: asArray(p.images).filter((x) => x && typeof x === 'object').slice(0, 2).map((x) => ({ ...x })),
  }
  /* 第一页按封面处理 —— 与 parsePlan 同一口径（最终结果里它也会被改成封面；
     增量阶段先对齐，用户看到的与最后拿到的一致）。 */
  if (index === 0) page.kind = 'cover'
  /* 数据页：撑不起来就不给数据（降级成要点页的事留给最终校验去做）。 */
  if (page.kind === 'table') {
    const t = parseTableData(p.table)
    if (t.columns.length >= 3 && t.rows.length >= 3) page.table = t
  }
  if (page.kind === 'chart') {
    const c = parseChartData(p.chart)
    if (c.categories.length >= 3 && c.series.length) page.chart = c
  }
  return page
}

/**
 * 人在大纲里改过之后，把改动写回计划（**人的改动优先**）。
 * 上游的规矩是「roster 一旦确认就不再增删改序，除非重新确认」—— 人手动改大纲
 * 就是那次重新确认，所以这里以人的版本为准，并重排页序、补齐缺省。
 */
export function applyOutlineEdits(plan, outline) {
  const next = { ...plan, pages: [] }
  const list = Array.isArray(outline) ? outline : []
  for (let i = 0; i < list.length; i++) {
    const src = list[i] || {}
    const base = plan.pages[i] || {}
    const kind = isKnownKind(String(src.kind || base.kind || '').toLowerCase())
      ? String(src.kind || base.kind).toLowerCase()
      : (base.kind || 'bullets')
    const page = {
      no: i + 1,
      part: base.part || '',
      title: clip(src.title || base.title, 60),
      kind,
      rhythm: RHYTHMS.includes(String(src.rhythm || base.rhythm || '').toLowerCase())
        ? String(src.rhythm || base.rhythm).toLowerCase()
        : 'dense',
      audience_move: clip(src.audience_move || base.audience_move, 300),
      relationships: clip(src.relationships || base.relationships, 300),
      composition: clip(src.composition || base.composition, 300),
      core_message: clip(src.core_message || base.core_message, 200),
      content: asArray(src.points).map((x) => clip(typeof x === 'string' ? x : (x && x.text) || '', 160)).filter(Boolean).slice(0, 8),
      visualization: base.visualization || 'no-template-match',
      icons: (asArray(src.icons).length ? asArray(src.icons) : (base.icons || [])).map((x) => clip(x, 40)).filter(Boolean).slice(0, 4),
      /* 图片请求跟着页走：人增删页之后，§VIII 的行与取图清单必须还是这一稿真正的那些。 */
      images: asArray(src.images).length ? asArray(src.images) : (base.images || []),
    }
    if (!page.content.length) page.content = (base.content || []).slice()
    /* 上游的 §IX 每页都要有 Audience move 与 Relationships 两行（validate 直接判
       缺失为非法）。人改过的大纲只带 title / points，这两行必须从计划里补，
       补不到就给一句能站得住的默认，而不是让整稿过不了闸门。 */
    if (!page.audience_move) page.audience_move = page.core_message || `看完这一页要知道：${page.title}`
    if (!page.relationships) page.relationships = 'none'
    if (kind === 'table') {
      const t = parseTableData(src.table || base.table)
      if (t.columns.length >= 3 && t.rows.length >= 3) {
        page.table = t
        page.nativeKey = base.nativeKey || `p${String(page.no).padStart(2, '0')}-table`
      }
    }
    if (kind === 'chart') {
      const c = parseChartData(src.chart || base.chart)
      if (c.categories.length >= 3 && c.series.length) {
        page.chart = c
        page.nativeKey = base.nativeKey || `p${String(page.no).padStart(2, '0')}-chart`
      }
    }
    next.pages.push(page)
  }
  if (!next.pages.length) next.pages = plan.pages
  /* 图片清单跟着页序重算：人增删页之后，页号变了，§VIII 的行与取图清单都得跟着变。 */
  next.images = imageRequestsFromPlan({ pages: next.pages }).requests
  /* 图标清单跟着页走：人增删页之后，锁与 §VI 里的清单必须还是这一稿真正会用的那些。 */
  const inv = new Set()
  for (const p of next.pages) (p.icons || []).forEach((n) => inv.add(n))
  next.icon_inventory = [...inv]
  return next
}

/* ── 校验与装配 ─────────────────────────────────────────────────────────── */

/**
 * 渲染两份产物并按上游 schema 校验。
 * @returns {{ok:boolean, errors:string[], warnings:string[], designSpec:string, specLock:string}}
 */
export function buildArtifacts(plan, ctx) {
  const designSpec = renderDesignSpec(plan, ctx)
  const specLock = renderSpecLock(plan, ctx)
  const schemas = loadSpecSchemas(ctx.root || process.cwd())
  const d = validateDesignSpec(designSpec, schemas.design)
  const l = validateSpecLock(specLock, schemas.lock)
  const errors = [...d.errors, ...l.errors]
  const warnings = [...d.warnings, ...l.warnings]
  return { ok: errors.length === 0, errors, warnings, designSpec, specLock, schemas }
}

/**
 * 规划阶段的对外入口：把模型给的 JSON 变成「上游语法 + 校验过」的两份产物，
 * 外加宿主的可编辑大纲。
 */
export function planFromModel(raw, ctx) {
  const parsed = parsePlan(raw, ctx)
  if (!parsed.ok) return parsed
  const art = buildArtifacts(parsed.plan, ctx)
  return {
    ok: art.ok && parsed.ok,
    errors: [...parsed.errors, ...art.errors],
    warnings: [...parsed.warnings, ...art.warnings],
    plan: parsed.plan,
    designSpec: art.designSpec,
    specLock: art.specLock,
    outline: planToOutline(parsed.plan),
  }
}

/** 规划失败时的统一错误（带上可执行的下一步）。 */
export function strategistError(errors) {
  const list = (errors || []).slice(0, 8)
  return new AppError(422, 'strategist-failed', `规划阶段没有通过校验：\n- ${list.join('\n- ')}`)
}
