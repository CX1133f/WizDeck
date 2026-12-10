#!/usr/bin/env node
/* ============================================================================
   scripts/lib/fake-ai.mjs — 测试用的假模型上游（OpenAI 兼容）
   ----------------------------------------------------------------------------
   回归不能联网、不能要真密钥，所以这里起一个只认 chat/completions 的假端点。
   它按**系统提示词**分辨这是哪一阶段：

     · 第 1 阶段（内容编辑 / 大纲）→ 回一份 outline JSON
     · 第 2 阶段（写页面内容）      → 回一份 slides JSON

   测试因此能分别控制两阶段的模型输出，也就能验「大纲被改了会怎样」。
   ========================================================================== */
import http from 'node:http'

/** 一份「不太听话但能用」的大纲：含一个编造的页型、一个没标题的页。
    数据页要带**数据**（table / chart），撑不起来的那个用来验降级。 */
export const OUTLINE_REPLY = {
  title: '季度回顾',
  summary: '这份材料讲的是第三季度的三件事：交付、留存与成本。结论是把流程固化成模板，下季度不再靠加班。',
  keyPoints: ['交付周期从 6 周压到 4 周', '次月留存 61%', '成本下降 18%'],
  outline: [
    { kind: 'cover', title: '季度回顾', points: [] },
    { kind: 'bullets', title: '三件做完的事', points: ['交付周期缩短', '灰度覆盖 20%', '停掉旧链路'] },
    { kind: 'timeline', title: '编造的页型', points: ['这一页的 kind 不在词表里'] },
    { kind: 'cards', title: '三条主线', points: ['增长', '留存', '成本'] },
    { kind: 'table', title: '横向对照', points: [], table: {
      columns: ['指标', '上季度', '本季度'],
      rows: [['交付周期', '6 周', '4 周'], ['次月留存', '55%', '61%'], ['单位成本', '100', '82']],
    } },
    { kind: 'chart', title: '留存变化', points: [], chart: {
      type: 'column', categories: ['7 月', '8 月', '9 月'],
      series: [{ name: '留存', values: [55, 58, 61] }],
    } },
    /* 数据撑不起来的表：必须降级成要点页，内容不丢。 */
    { kind: 'table', title: '撑不起的表', points: [], table: { columns: ['甲', '乙'], rows: [['1', '2']] } },
    { points: ['这一页没有标题，必须被丢掉'] },
    { kind: 'closing', title: '谢谢', points: [] },
  ],
}

/** 第 1 阶段（新的规划阶段）的输出：**ppt-master 的 Strategist 计划**。
    这份 JSON 会被渲染成上游语法的 design_spec.md / spec_lock.md，再按上游 schema
    校验 —— 所以它必须带齐沟通契约六问、每页的 Audience move / Relationships、
    节奏标签，数据页还要带数据。 */
export const PLAN_REPLY = {
  project_name: '季度回顾',
  communication: {
    audience: '公司内部的业务与产品团队',
    communication_intent: '让团队看清第三季度的三件事，并同意把流程固化成模板',
    audience_outcome: '大家认可以模板化替代加班，下季度按模板排期',
    core_message: '把流程固化下来，比再加一个人有用',
    delivery_context: '季度复盘会，有主讲人，30 分钟',
    artifact_afterlife: '会后作为下季度的排期依据',
  },
  reading_mode: 'balanced',
  mode: 'pyramid',
  content_strategy: '紧贴原文：按三件事的顺序讲，不重组结构',
  design_style: 'soft-rounded',
  /* 图标：真的选一个库、给真的图标名（tabler-filled 里存在），再夹一个不存在的名字
     —— 上游 icon_sync 认不出就非零退出，规划层必须当场把它剔掉。 */
  icon_library: 'tabler-filled',
  theme_name: '季度复盘',
  tone: '专业、克制',
  layout: {
    hierarchy_direction: '视觉重心在上，视线自上而下',
    composition_tendency: '一个视觉重心 + 少量陪衬',
    cross_page_continuity: '标题位置与强调色在全篇一致',
    spacing_posture: '随页面节奏变化',
    spacing_anchors: ['96px 页边距', '28px 块间距', '40px 分栏沟槽'],
  },
  pages: [
    {
      title: '季度回顾', kind: 'cover', rhythm: 'anchor',
      audience_move: '从「等着听汇报」到「知道这一季度做成了什么」',
      relationships: 'none', composition: '一句主视觉 + 副标题',
      core_message: '第三季度：交付、留存、成本三件事同时变好',
      content: ['2026 年第三季度业务回顾'],
    },
    {
      title: '三件做完的事', kind: 'bullets', rhythm: 'dense',
      audience_move: '从「听说有进展」到「知道进展到什么程度」',
      relationships: '三件事并列，各自独立',
      composition: '三条并列要点，一行一条',
      core_message: '交付周期缩短一半，灰度覆盖两成，旧链路已停',
      content: ['交付周期从 6 周压到 4 周', '灰度覆盖 20%', '停掉旧链路'],
      icons: ['clock', 'bulb', 'not-a-real-icon-name'],
    },
    {
      title: '横向对照', kind: 'table', rhythm: 'dense',
      audience_move: '从「记不住数字」到「看得清环比变化」',
      relationships: '指标 ↔ 上季度 ↔ 本季度（逐行对照）',
      composition: '表格占主区，右侧一句话注解',
      core_message: '三项指标同时改善',
      content: ['左边是指标，右边是环比'],
      visualization: 'table/record_table',
      table: {
        columns: ['指标', '上季度', '本季度'],
        rows: [['交付周期', '6 周', '4 周'], ['次月留存', '55%', '61%'], ['单位成本', '100', '82']],
      },
    },
    {
      title: '留存变化', kind: 'chart', rhythm: 'dense',
      audience_move: '从「看单个数字」到「看出连续三个月的趋势」',
      relationships: '月份 ↔ 留存率（时间顺序）',
      composition: '图表占主区，结论句压在下方',
      core_message: '次月留存连续三个月上升',
      content: ['横轴是月份，纵轴是留存率'],
      visualization: 'chart/column_chart',
      chart: {
        type: 'column', categories: ['7 月', '8 月', '9 月'],
        series: [{ name: '留存', values: [55, 58, 61] }],
      },
    },
    {
      title: '撑不起的表', kind: 'table', rhythm: 'dense',
      audience_move: '从「想看对照」到「接受只有一行也说明不了问题」',
      relationships: '两列对照',
      composition: '要点排版',
      core_message: '这一段只有一行数据，说明不了问题',
      content: ['一行数据撑不起一张表'],
      table: { columns: ['甲', '乙'], rows: [['1', '2']] },
    },
    {
      /* 编造的页型：不在词表里 → 必须被按要点页处理，并说明。 */
      title: '编造的页型', kind: 'timeline', rhythm: 'dense',
      audience_move: '从「看不懂这一页」到「看懂了」',
      relationships: 'none', composition: '要点排版',
      core_message: '这一页的 kind 不在词表里',
      content: ['这一页的 kind 不在词表里'],
    },
    {
      /* 没标题的页：必须被丢掉。 */
      kind: 'bullets', rhythm: 'dense',
      audience_move: '这一页会被丢掉',
      relationships: 'none', composition: '',
      core_message: '这一页没有标题',
      content: ['这一页没有标题，必须被丢掉'],
    },
    {
      title: '把流程固化下来', kind: 'closing', rhythm: 'anchor',
      audience_move: '从「知道做得好」到「同意下季度换做法」',
      relationships: '结论 ↔ 行动',
      composition: '一句落点 + 一个行动建议',
      core_message: '下季度用模板排期，不再靠加班',
      content: ['知道规律，口诀就不用死背'],
    },
  ],
}

/** 第 2 阶段的输出：十种页型 + 五种歪法 + 四种撑不起的数据页。 */
export const DECK_REPLY = {
  title: '季度回顾',
  slides: [
    { kind: 'cover', title: '季度回顾', subtitle: '2026 年第三季度', notes: '开场三十秒说清楚这页要解决什么。' },
    { kind: 'section', kicker: '第一部分', title: '业务进展' },
    { kind: 'bullets', title: '三件做完的事', bullets: ['**A** 上线', 'B 灰度到 20%', 'C 停了旧链路'] },
    { kind: 'two-col', title: '两条并行的线', left: '现状靠人工排期，交付靠加班。', right: '目标是把流程固化下来，让交付可预期。' },
    { kind: 'cards', title: '三条主线', cards: [
      { title: '增长', body: '新增用户 42 万' },
      { title: '留存', body: '次月留存 61%' },
      { title: '成本', body: '单位成本下降 18%' },
    ] },
    { kind: 'stats', title: '四个数字', stats: [
      { value: '42万', label: '新增用户' }, { value: '61%', label: '次月留存' },
      { value: '4周', label: '交付周期' }, { value: '18%', label: '成本下降' },
    ], insight: '三条线在同一个季度同时变好，说明不是单点优化。' },
    { kind: 'table', title: '三列对照', columns: ['指标', '上季度', '本季度'], rows: [
      ['交付周期', '6 周', '4 周'], ['次月留存', '55%', '61%'], ['单位成本', '100', '82'],
    ] },
    /* 一张「有瑕疵但撑得起来」的表：一行与表头不等长（丢那一行并说明）、
       一个 80 字的单元格（截断并说明）。它必须仍然是表格页 —— 4 个完整
       数据行 >= 3，达不到才降级。 */
    { kind: 'table', title: '有瑕疵的表', columns: ['甲', '乙', '丙'], rows: [
      ['1', '2', '3'], ['4', '5'], ['6', '7', '8'], ['9', '10', '11'], ['12', '13', '14'],
      ['长'.repeat(80), 'x', 'y'],
    ] },
    { kind: 'chart', title: '留存走高', chartType: 'column', categories: ['7 月', '8 月', '9 月'], series: [
      { name: '留存', values: [55, 58, 61] },
    ], insight: '连续三个月上升。' },
    { kind: 'chart', title: '渠道占比', chartType: 'pie', categories: ['自然', '投放', '转介绍'], series: [
      { name: '占比', values: [52, 30, 18] },
    ] },
    { kind: 'quote', text: '把流程固化下来，比再加一个人有用。', attribution: '季度复盘会' },
    { kind: 'stats', title: '只有一个数字', stats: [{ value: '1', label: '撑不起一页' }] },
    { kind: 'table', title: '两列的小表', columns: ['甲', '乙'], rows: [['1', '2'], ['3', '4']] },
    { kind: 'chart', title: '两个分类的图', chartType: 'pie', categories: ['A', 'B'], series: [{ name: '占比', values: [60, 40] }] },
    { kind: 'two-col', title: '只有一栏', left: '右栏缺了' },
    { kind: 'cards', title: '两张卡', cards: [{ title: '甲', body: '1' }, { title: '乙', body: '2' }] },
    { kind: 'timeline', title: '编造的页型', points: ['丢'] },
    { kind: 'closing', title: '谢谢', subtitle: '问题随时提' },
  ],
}

/**
 * 起假上游。
 * @param {{ outline?: object|string, deck?: object|string, mode?: 'ok'|'quota'|'auth'|'rate'|'garbage'|'truncated',
 *           echoKey?: boolean }} opts
 */
/** 设计路线（模型逐页写合同 SVG）的应答：按提示词里的画布与页标题生成一份合规 SVG。
    必须真的合规 —— 生成链上接了 vendor 的 svg_quality_checker.py，
    文字超出 bounds 会被打回，模型拿到的就是这份假回复。 */
export function svgReply(system, user) {
  const src = `${system || ''}\n${user || ''}`
  /* 画布尺寸有三个来源，优先级不能反：
       ① 上游角色路线：用户提示里附了整份 spec_lock.md（`- viewBox: 0 0 W H`）；
       ② 宿主路线：页提示最后一行「画布 W×H」；
       ③ 系统提示词里的 `viewBox="0 0 W H"` —— 这条**最后**才用，因为 90KB 的角色
          原文里有图标示例 `viewBox="0 0 20 20"`，先匹配到它就把整页画布搞错。 */
  const lockVb = /[-*]\s*viewBox:\s*0 0 (\d+) (\d+)/.exec(user || '')
  const hostVb = /画布\s+(\d+)\s*[×x]\s*(\d+)/.exec(user || '')
  const sysVb = /viewBox="0 0 (\d+) (\d+)"/.exec(system || '')
  const vb = lockVb || hostVb || sysVb
  const W = vb ? Number(vb[1]) : 1280
  const H = vb ? Number(vb[2]) : 720
  /* 页标题有两种来源：旧的宿主写法「页标题：…」与上游 brief 里的「**Title**: …」。 */
  const tm = /页标题[:：]\s*(.+)/.exec(user || '') || /\*\*Title\*\*[:：]\s*(.+)/.exec(user || '')
  const title = (tm ? tm[1] : '假模型写的一页').trim().slice(0, 20)
  /* ★ 照契约来：色板与字号阶梯都要读对。
     两种来源：
       · 宿主的压缩契约提示词 —— 系统提示词里的「色板：…」「字号阶梯：… px」；
       · 上游 Executor 角色路线 —— 值在用户提示词附上的 **spec_lock.md 全文**里
         （`## colors` 的角色行与 `## typography` 的数字行）。
     真实模型被契约审计打回就是因为用了契约外的值 —— 假模型必须同样听话，
     否则测试会假失败（每页都被判越界 → 全被跳过 → 界面等不到结果）。 */
  const lockColors = []
  const colorSec = /^## colors\s*\n([\s\S]*?)(?=^## |$)/m.exec(user || '')
  if (colorSec) {
    for (const m of colorSec[1].matchAll(/^- ([a-z_]+):\s*(#[0-9a-fA-F]{6})\s*$/gm)) lockColors.push(m[2])
  }
  const lockSizes = []
  const typoSec = /^## typography\s*\n([\s\S]*?)(?=^## |$)/m.exec(user || '')
  if (typoSec) {
    for (const m of typoSec[1].matchAll(/^- ([a-z_]+):\s*(\d+(?:\.\d+)?)\s*$/gm)) lockSizes.push(Number(m[2]))
  }
  const pal = ((/色板[^：:]*[：:]([^\n]*)/.exec(src) || ['', ''])[1])
    .split(/\s+/).filter((c) => /^#[0-9a-fA-F]{6}$/.test(c))
  const sizes = lockSizes.length ? lockSizes.slice().sort((a, b) => a - b)
    : ((/字号阶梯[^：:]*[：:]([^\n]*)/.exec(src) || ['', ''])[1])
      .split(/[^\d.]+/).filter((n) => n && Number(n) > 0).map(Number)
  const palette = pal.length ? pal : lockColors
  const bg = palette[0] || '#FFFFFF'
  const ink = palette.find((c) => c !== bg) || '#1E293B'
  const accent = palette[2] || palette[1] || '#2F80ED'
  const big = sizes.length >= 4 ? sizes[sizes.length - 2] : Math.round(H * 0.078)
  const small = sizes.length ? sizes[0] : Math.round(H * 0.024)
  const x = Math.round(W * 0.05)
  /* 数据页要留出约定 id 的数据区（引擎会把它换成原生表格 / 原生图表）。
     判据是用户提示词里的页型行 —— 真实模型收到的是同一句话。 */
  const kind = (/页型[：:]\*\*([a-z-]+)\*\*/.exec(user || '') || [])[1] || ''
  const isData = kind === 'table' || kind === 'chart'
  /* 上游 semantic-svg.md：flat 版式必须在根 <svg> 上声明页面角色。
     缺了它，上游检查器（项目模式）会判「missing root data-pptx-page-role」。 */
  const role = (/data-pptx-page-role="([a-z]+)"/.exec(user || '') || [])[1] || 'content'
  const slotY = Math.round(H * 0.46)
  const slotH = Math.round(H * 0.44)
  /* 图标：页提示里给了「本页可用的图标」就照画（写法 = 上游的 data-icon 占位符）。
     库名从锁的 ## icons 里读，越界的名字在规划期就被剔掉了，这里拿到的都是合法的。
     宿主清单的格式是「库/名 / 库/名」（design.mjs 的页提示），按 ' / ' 切条目、
     再剥掉库名前缀 —— 早先按单个 '/' 切会把库名本身当成图标，画出死引用。 */
  const iconLib = (/^## icons\s*\n([\s\S]*?)(?=^## |$)/m.exec(user || '') || ['', ''])[1]
  const lib = (/^- library:\s*([a-z0-9-]+)/m.exec(iconLib) || [, ''])[1]
  const iconNames = (/本页可用的图标[^：:]*[：:](.+)/.exec(user || '') || [, ''])[1]
    .split(' / ').map((s) => s.trim().replace(lib ? new RegExp(`^${lib}/`) : /^$^/, '')).filter(Boolean)
  const iconRow = lib && iconNames.length
    ? `<g id="icons" data-pptx-bounds="${x} ${Math.round(H * 0.72)} ${Math.round(W * 0.6)} ${Math.round(H * 0.16)}">` +
      iconNames.map((n, i) => `<use data-icon="${lib}/${n}" x="${x + i * Math.round(W * 0.12)}" y="${Math.round(H * 0.75)}" width="${Math.round(H * 0.06)}" height="${Math.round(H * 0.06)}" fill="${accent}"/>`).join('') +
      `</g>`
    : ''
  /* 数据区占位框：**必须用色板里的值**。
     宿主给的示例原来写死了 #F4F7FB / #9AA3AD —— 这两个值不在色板里，模型照抄
     就会被审计判越界，于是每一张数据页都要重做一遍（实测一页 320 秒）。
     假模型要跟真模型一样**照抄提示词里的槽位协议**，抄不到才退回色板。 */
  const slotProto = /<g id="wizdeck-native-slot"[\s\S]*?fill="(#[0-9A-Fa-f]{6})" stroke="(#[0-9A-Fa-f]{6})"/.exec(user || '')
  const lumOf = (hex) => {
    const m = /^#([0-9a-fA-F]{6})$/.exec(hex || '')
    if (!m) return 255
    const n = parseInt(m[1], 16)
    return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)
  }
  const sortedPal = palette.slice().sort((a, b) => lumOf(b) - lumOf(a))
  const slotFill = (slotProto && slotProto[1]) || sortedPal[0] || '#FFFFFF'
  const slotStroke = (slotProto && slotProto[2]) || sortedPal[sortedPal.length - 1] || '#5A6B82'
  const slot = isData
    ? `<g id="wizdeck-native-slot" data-pptx-bounds="${x} ${slotY} ${Math.round(W * 0.7)} ${slotH}">` +
      `<rect x="${x}" y="${slotY}" width="${Math.round(W * 0.7)}" height="${slotH}" fill="${slotFill}" stroke="${slotStroke}" stroke-width="1" stroke-dasharray="10 8"/>` +
      `</g>`
    : `<g id="body" data-pptx-bounds="${x} ${Math.round(H * 0.28)} ${Math.round(W * 0.7)} ${Math.round(H * 0.14)}"><text x="${x}" y="${Math.round(H * 0.34)}" font-size="${small}" fill="${accent}">正文</text></g>`
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" data-pptx-page-role="${role}">
<rect id="bg" data-pptx-role="background" x="0" y="0" width="${W}" height="${H}" fill="${bg}"/>
<g id="title" data-pptx-bounds="${x} ${Math.round(H * 0.06)} ${Math.round(W * 0.7)} ${Math.round(H * 0.16)}"><text x="${x}" y="${Math.round(H * 0.16)}" font-size="${big}" fill="${ink}">${title}</text></g>
${slot}
${iconRow}
</svg>`
}

export async function startFakeAi(opts = {}) {
  /* 模式可以中途换（setMode）：错误面有好几种，起五种上游不是必需的。 */
  let mode = opts.mode || 'ok'
  const calls = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => { body += d })
    req.on('end', async () => {
      if (!/\/chat\/completions/.test(req.url || '')) {
        res.writeHead(404).end('{}')
        return
      }
      let parsed = {}
      try { parsed = JSON.parse(body) } catch { /* ignore */ }
      const messages = Array.isArray(parsed.messages) ? parsed.messages : []
      const system = (messages.find((m) => m.role === 'system') || {}).content || ''
      const user = (messages.find((m) => m.role === 'user') || {}).content || ''
      calls.push({
        system, user, model: parsed.model, auth: req.headers.authorization || '', at: Date.now(),
        /* 宿主现在默认用流式调（绕开 Node 内置 fetch 的 300 秒上限），
           记下来好让测试断言「请求里确实带了 stream」。 */
        stream: parsed.stream === true,
        streamOptions: parsed.stream_options || null,
        /* 「要不要先想」那个可选字段：宿主多带它时上游认不认，是这一档要测的。 */
        enableThinking: parsed.enable_thinking,
      })

      const send = (status, payload, raw) => {
        const text = raw !== undefined ? raw : JSON.stringify(payload)
        /* 慢上游：答之前先磨蹭一会儿。测的是**时间预算** —— 「模型慢」与「模型慢到
           超时」是两件事，后者必须报成超时（而且说得清是模型慢，不是网络断）。 */
        const delayMs = Number(opts.delayMs || 0)
        const write = () => {
          res.writeHead(status, { 'Content-Type': 'application/json' })
          res.end(text)
        }
        if (delayMs > 0) { setTimeout(write, delayMs); return }
        write()
      }

      if (mode === 'quota') {
        return send(403, null, JSON.stringify({
          error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota' },
        }))
      }
      if (mode === 'auth') {
        return send(401, null, JSON.stringify({
          error: { message: `Incorrect API key provided: ${String(req.headers.authorization || '').slice(7)}`, code: 'invalid_api_key' },
        }))
      }
      if (mode === 'rate') {
        return send(429, null, JSON.stringify({ error: { message: 'Rate limit reached', type: 'rate_limit' } }))
      }
      /* 有些兼容端点不认 stream:true：宿主应当退回非流式再问一次，
         而不是整稿出不来。这一档专门测那条退路。
         只在**带 stream 的那次**拒绝 —— 真实的端点就是这么挑刺的。 */
      if (mode === 'no-stream' && parsed.stream === true) {
        return send(400, null, JSON.stringify({
          error: { message: "Unsupported parameter: 'stream' is not supported with this model." },
        }))
      }
      /* flaky：前 flakyFails 次请求报 503，之后恢复正常。
         测的是**传输层重试**——真实网关会抖，一页 300 秒的产出不该被一次抖动吃掉。 */
      if (mode === 'flaky' && (calls.length - 1) < (opts.flakyFails || 1)) {
        return send(503, null, JSON.stringify({ error: { message: 'Upstream service temporarily unavailable' } }))
      }

      /* 四个阶段：① 规划（ppt-master 的 Strategist 计划 JSON）② 旧的大纲 JSON
         ③ 写页面内容（JSON） ④ 设计路线（模型逐页写合同 SVG）。
         ③ 的判据是系统提示词里的「只输出 SVG」——生成链上接了 vendor 的
         svg_quality_checker.py，假回复也必须真的合规，否则测试会假失败。 */
      /* 判据顺序有讲究：两条设计路线的提示词都带 `data-pptx-page-role`
         （宿主的压缩契约 / 上游 Executor 角色原文），而规划与整稿 JSON 的提示词
         都不带 —— 放在最前面认，避免角色文档里出现「Strategist」时误判。 */
      const stage = /data-pptx-page-role/.test(system) ? 'svg'
        : /规划者|Strategist/.test(system) ? 'plan'
        : /内容编辑|大纲/.test(system) ? 'outline'
        : /只输出 SVG|演示版面设计师/.test(system) ? 'svg'
        : 'deck'
      /* opts.svg 可以是字符串，也可以是 (system, user, 第几页) => 字符串 ——
         测「某一页画坏了」这类场景要用后者。 */
      const svgFor = (n) => (typeof opts.svg === 'function' ? opts.svg(system, user, n) : (opts.svg ?? svgReply(system, user)))
      /* 直接掐断连接：客户端拿到的是 ECONNRESET —— 界面上曾经是一句
         没有信息量的「fetch failed」。`resetStages` 让它只掐某一阶段
         （比如大纲能出、画页时掐），这样才测得到「整稿死在模型调用上」
         那条路。 */
      if (mode === 'reset' || (Array.isArray(opts.resetStages) && opts.resetStages.includes(stage))) {
        req.socket.destroy()
        return
      }
      const svgNumber = calls.filter((c) => /data-pptx-page-role|演示版面设计师/.test(c.system)).length
      const reply = stage === 'plan' ? (opts.plan ?? PLAN_REPLY)
        : stage === 'outline' ? (opts.outline ?? OUTLINE_REPLY)
        : stage === 'svg' ? svgFor(svgNumber)
        : (opts.deck ?? DECK_REPLY)

      if (mode === 'garbage') {
        return send(200, { choices: [{ message: { content: '这不是 JSON，只是一段客套话。' }, finish_reason: 'stop' }] })
      }
      /* garbage-once：第一次写坏，第二次正常。测的是「模型偶发写坏一份 JSON 时
         要不要再问一次」—— 一次就判整稿失败太脆。 */
      if (mode === 'garbage-once' && calls.length === 1) {
        return send(200, { choices: [{ message: { content: '{ 这不是 JSON，括号都不配对' }, finish_reason: 'stop' }] })
      }
      /* no-thinking-param：上游**不认** enable_thinking（有的端点会 400）。
         宿主这时应该自动把那个字段摘掉再问一次，而不是整稿失败。 */
      if (mode === 'no-thinking-param' && parsed.enable_thinking !== undefined) {
        return send(400, null, JSON.stringify({
          error: { message: "InvalidParameter: enable_thinking is not supported by this model.", type: 'invalid_request_error' },
        }))
      }
      if (mode === 'truncated') {
        return send(200, { choices: [{ message: { content: '{"title": "半截' }, finish_reason: 'length' }] })
      }

      const content = typeof reply === 'string' ? reply : JSON.stringify(reply)

      /* 流式模式：模拟真的 SSE 上游。为什么要这一档 —— 宿主现在默认用流式调
         （绕开 Node 内置 fetch 那个 300 秒的 headersTimeout / bodyTimeout），
         不测这条就等于没测主干。
         opts.reasoning：一段「思考」内容，会以 reasoning_content 帧先吐出来。
         推理模型（kimi-k3 这类）就是先想再写正文 —— 界面上要能说清「它在思考」。 */
      if (opts.stream || mode === 'stream') {
        try {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
          const piece = Math.max(1, Math.ceil(content.length / 4))
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] })}\n\n`)
          /* 分片间隔：让「一帧一帧来」这件事真的分得开，测试才能量到进度事件。 */
          const gap = Math.max(0, Number(opts.streamPieceDelayMs || 0))
          const wait = () => new Promise((r) => { if (gap > 0) setTimeout(r, gap); else r() })
          if (opts.reasoning) {
            const think = String(opts.reasoning)
            for (let i = 0; i < think.length; i += piece) {
              await wait()
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: think.slice(i, i + piece) } }] })}\n\n`)
            }
          }
          for (let i = 0; i < content.length; i += piece) {
            await wait()
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(i, i + piece) } }] })}\n\n`)
          }
          res.write(`data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 },
          })}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
        } catch (e) {
          try { res.destroy() } catch { /* ignore */ }
        }
        return
      }

      send(200, {
        choices: [{ message: { content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 },
      })
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}/v1`,
    port,
    calls,
    setMode: (m) => { mode = m },
    /** 最后一次请求的提示词 */
    last: () => calls[calls.length - 1] || null,
    stop: async () => {
      await new Promise((r) => server.close(r))
    },
  }
}
