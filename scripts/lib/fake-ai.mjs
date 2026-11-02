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
  design_style: '结论先行、克制、数据清楚',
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
  const vb = /viewBox="0 0 (\d+) (\d+)"/.exec(system || '')
  const W = vb ? Number(vb[1]) : 1280
  const H = vb ? Number(vb[2]) : 720
  /* 页标题有两种来源：旧的宿主写法「页标题：…」与上游 brief 里的「**Title**: …」。 */
  const tm = /页标题[:：]\s*(.+)/.exec(user || '') || /\*\*Title\*\*[:：]\s*(.+)/.exec(user || '')
  const title = (tm ? tm[1] : '假模型写的一页').trim().slice(0, 20)
  /* ★ 照契约来：色板与字号阶梯都从系统提示词里读出来。
     提示词里写的是「本次课件的色板：…」与「字号阶梯：… px」，
     真实模型被契约审计打回也是因为用了契约外的值 —— 假模型必须同样听话，
     否则测试会假失败（每页都被判越界 → 全被跳过 → 界面等不到结果）。 */
  const pal = (/色板[^：:]*[：:]([^\n]*)/.exec(system || '') || ['', ''])[1]
    .split(/\s+/).filter((c) => /^#[0-9a-fA-F]{6}$/.test(c))
  const sizes = (/字号阶梯[^：:]*[：:]([^\n]*)/.exec(system || '') || ['', ''])[1]
    .split(/[^\d.]+/).filter((n) => n && Number(n) > 0).map(Number)
  const bg = pal[0] || '#FFFFFF'
  const ink = pal[1] || '#1E293B'
  const accent = pal[2] || '#2F80ED'
  const big = sizes.length >= 4 ? sizes[3] : Math.round(H * 0.096)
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
  const slot = isData
    ? `<g id="wizdeck-native-slot" data-pptx-bounds="${x} ${slotY} ${Math.round(W * 0.7)} ${slotH}">` +
      `<rect x="${x}" y="${slotY}" width="${Math.round(W * 0.7)}" height="${slotH}" fill="#F4F7FB" stroke="#9AA3AD" stroke-width="1" stroke-dasharray="10 8"/>` +
      `</g>`
    : `<g id="body" data-pptx-bounds="${x} ${Math.round(H * 0.28)} ${Math.round(W * 0.7)} ${Math.round(H * 0.14)}"><text x="${x}" y="${Math.round(H * 0.34)}" font-size="${small}" fill="${accent}">正文</text></g>`
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" data-pptx-page-role="${role}">
<rect id="bg" data-pptx-role="background" x="0" y="0" width="${W}" height="${H}" fill="${bg}"/>
<g id="title" data-pptx-bounds="${x} ${Math.round(H * 0.06)} ${Math.round(W * 0.7)} ${Math.round(H * 0.16)}"><text x="${x}" y="${Math.round(H * 0.16)}" font-size="${big}" fill="${ink}">${title}</text></g>
${slot}
</svg>`
}

export async function startFakeAi(opts = {}) {
  /* 模式可以中途换（setMode）：错误面有好几种，起五种上游不是必需的。 */
  let mode = opts.mode || 'ok'
  const calls = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => { body += d })
    req.on('end', () => {
      if (!/\/chat\/completions/.test(req.url || '')) {
        res.writeHead(404).end('{}')
        return
      }
      let parsed = {}
      try { parsed = JSON.parse(body) } catch { /* ignore */ }
      const messages = Array.isArray(parsed.messages) ? parsed.messages : []
      const system = (messages.find((m) => m.role === 'system') || {}).content || ''
      const user = (messages.find((m) => m.role === 'user') || {}).content || ''
      calls.push({ system, user, model: parsed.model, auth: req.headers.authorization || '', at: Date.now() })

      const send = (status, payload, raw) => {
        const text = raw !== undefined ? raw : JSON.stringify(payload)
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(text)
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

      /* 四个阶段：① 规划（ppt-master 的 Strategist 计划 JSON）② 旧的大纲 JSON
         ③ 写页面内容（JSON） ④ 设计路线（模型逐页写合同 SVG）。
         ③ 的判据是系统提示词里的「只输出 SVG」——生成链上接了 vendor 的
         svg_quality_checker.py，假回复也必须真的合规，否则测试会假失败。 */
      const stage = /规划者|Strategist/.test(system) ? 'plan'
        : /内容编辑|大纲/.test(system) ? 'outline'
        : /只输出 SVG|演示版面设计师/.test(system) ? 'svg'
        : 'deck'
      const reply = stage === 'plan' ? (opts.plan ?? PLAN_REPLY)
        : stage === 'outline' ? (opts.outline ?? OUTLINE_REPLY)
        : stage === 'svg' ? (opts.svg ?? svgReply(system, user))
        : (opts.deck ?? DECK_REPLY)

      if (mode === 'garbage') {
        return send(200, { choices: [{ message: { content: '这不是 JSON，只是一段客套话。' }, finish_reason: 'stop' }] })
      }
      if (mode === 'truncated') {
        return send(200, { choices: [{ message: { content: '{"title": "半截' }, finish_reason: 'length' }] })
      }

      const content = typeof reply === 'string' ? reply : JSON.stringify(reply)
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
