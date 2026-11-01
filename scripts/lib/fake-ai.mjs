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

/** 一份「不太听话但能用」的大纲：含一个编造的页型、一个没标题的页。 */
export const OUTLINE_REPLY = {
  title: '季度回顾',
  summary: '这份材料讲的是第三季度的三件事：交付、留存与成本。结论是把流程固化成模板，下季度不再靠加班。',
  keyPoints: ['交付周期从 6 周压到 4 周', '次月留存 61%', '成本下降 18%'],
  outline: [
    { kind: 'cover', title: '季度回顾', points: [] },
    { kind: 'bullets', title: '三件做完的事', points: ['交付周期缩短', '灰度覆盖 20%', '停掉旧链路'] },
    { kind: 'timeline', title: '编造的页型', points: ['这一页的 kind 不在词表里'] },
    { kind: 'cards', title: '三条主线', points: ['增长', '留存', '成本'] },
    { kind: 'table', title: '横向对照', points: ['交付 6→4 周', '留存 55→61%', '成本 100→82'] },
    { kind: 'chart', title: '留存变化', points: ['7 月 55%', '8 月 58%', '9 月 61%'] },
    { points: ['这一页没有标题，必须被丢掉'] },
    { kind: 'closing', title: '谢谢', points: [] },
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

      const stage = /内容编辑|大纲/.test(system) ? 'outline' : 'deck'
      const reply = stage === 'outline' ? (opts.outline ?? OUTLINE_REPLY) : (opts.deck ?? DECK_REPLY)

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
