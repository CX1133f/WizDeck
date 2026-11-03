#!/usr/bin/env node
/* ============================================================================
   scripts/test-design-concurrency.mjs — 逐页设计的并发回归
   ----------------------------------------------------------------------------
   这一组验的是「把第 2 阶段从串行改成并发」之后**不能坏掉的东西**：

     ① 真的并发了（同时在飞的页数 > 1），而且墙钟比串行短；
     ② 产物**顺序**跟大纲一致 —— 并发下完成顺序不等于页序，合并必须按页号来；
     ③ 跨页一致性的机制换成了「全篇级锚点」：每页拿到**同一份**分工，
        而且提示词里不再有「上一页用了什么」（那条链在并发下不存在了）；
     ④ 调不通模型时仍然会**提前收手**，并且报的是「没调到模型」不是「版面不合规」；
     ⑤ 并发档位调成 1 时退回串行，行为不变。

   不联网、不烧额度、不需要 Python：模型通道是桩，权威校验器被显式关掉
   （quality.available = false），SVG 用 scripts/lib/fake-ai.mjs 的合规样本。
   ========================================================================== */
import { createDesigner, deckAnchor, deckColorDrift, emphasisColor } from '../server/core/design.mjs'
import { svgReply } from './lib/fake-ai.mjs'

const bad = []
let pass = 0
let fail = 0
const check = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`) }
  else { fail += 1; bad.push(name); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const W = 1920
const H = 1080
const N = 6
const OUTLINE = Array.from({ length: N }, (_, i) => ({
  kind: i === 0 ? 'cover' : 'bullets',
  title: `第 ${i + 1} 页`,
  bullets: [`要点 ${i + 1}`],
  /* 备注带页号：产物顺序用它来判（比文件名可靠 —— 文件名会被 safeName 改写）。 */
  note: `note-${i + 1}`,
}))

/* 桩模型：记下在飞数与每页的提示词，按页号给不同的耗时（**越靠前的页越慢** ——
   这样完成顺序与页序相反，合并要是按完成顺序就会露馅）。 */
function makeProvider(delayMs = 120) {
  const state = { inFlight: 0, maxInFlight: 0, calls: [], prompts: [] }
  const provider = {
    model: 'stub',
    host: 'stub',
    async complete(messages) {
      state.inFlight += 1
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight)
      state.calls.push(messages)
      state.prompts.push(String(messages[1].content))
      await sleep(delayMs * (N - state.calls.length))
      state.inFlight -= 1
      const svg = svgReply(String(messages[0].content), String(messages[1].content))
      return { text: svg, usage: { prompt_tokens: 10, completion_tokens: 20 }, truncated: false }
    },
  }
  return { provider, state }
}

/* 不跑编译与回读的那一段：桩化的 native / convert / 权威校验器。 */
const native = {
  async resolvePython() { return { ok: false, path: '' } },
  async compile() { return { bytes: Buffer.from('stub-pptx'), ms: 1 } },
}
const convert = {
  ok: true,
  mod: {
    async convertPptx() {
      return { doc: { title: '桩', slides: [{ elements: [] }] }, report: {} }
    },
  },
}
/* 权威校验器显式关掉：这一组要的是并发行为，不是编译器判定。 */
const quality = { available: false, async check() { return { ok: true, errors: [], warnings: [] } } }

console.log('\n[1] 并发真的发生了，而且产物顺序跟大纲一致')
{
  const { provider, state } = makeProvider(120)
  const designer = createDesigner({ native, convert, quality, root: process.cwd() })
  const t0 = Date.now()
  const out = await designer.design({
    provider,
    topic: '并发测试',
    title: '并发测试',
    outline: OUTLINE,
    size: { width: W, height: H },
    retries: 0,
    concurrency: 3,
  })
  const ms = Date.now() - t0
  check('同时在飞的页数 = 并发档位 3', state.maxInFlight === 3, `maxInFlight=${state.maxInFlight}`)
  check('每一页都调了一次模型', state.calls.length === N, `calls=${state.calls.length}`)
  check('产物页数 = 大纲页数', out.pages.length === N, `pages=${out.pages.length}`)
  const notes = out.pages.map((p) => p.notes)
  const wanted = OUTLINE.map((o) => o.note)
  check('★ 产物顺序跟大纲一致（不是完成顺序）',
    notes.join('|') === wanted.join('|'), notes.join('|'))
  /* 串行要 6 × 120ms 起步；并发 3 轮只要 2 轮。留一倍余量。 */
  check('★ 墙钟明显短于串行', ms < 120 * N, `${ms}ms`)
  console.log(`    在飞峰值 ${state.maxInFlight} · 墙钟 ${ms}ms · 串行基准约 ${120 * N}ms`)
}

console.log('\n[2] 跨页一致性的机制换成了全篇级锚点')
{
  const { provider, state } = makeProvider(10)
  const designer = createDesigner({ native, convert, quality, root: process.cwd() })
  await designer.design({
    provider, topic: '锚点测试', title: '锚点测试', outline: OUTLINE,
    size: { width: W, height: H }, retries: 0, concurrency: 3,
  })
  const withAnchor = state.prompts.filter((p) => p.includes('全篇统一（每一页都照这一份，不要换）：'))
  check('★ 每一页都拿到全篇锚点', withAnchor.length === N, `${withAnchor.length}/${N}`)
  const lines = state.prompts.map((p) => {
    const m = /全篇统一（每一页都照这一份，不要换）：([^\n]*)/.exec(p)
    return m ? m[1] : ''
  })
  check('★ 各页的锚点内容完全相同', new Set(lines).size === 1 && lines[0].length > 0, JSON.stringify(lines.slice(0, 2)))
  check('提示词里不再有「上一页已经用了」', !state.prompts.some((p) => p.includes('上一页已经用了')))
  check('锚点里带的是语义角色分工', /底色 #FFFFFF/.test(lines[0]) && /正文 #1E293B/.test(lines[0]), lines[0])
  check('锚点里带的是字号阶梯', /字号只用这几档/.test(lines[0]), lines[0])
}

console.log('\n[3] 调不通模型时提前收手，报的是「没调到模型」')
{
  const state = { calls: 0 }
  const events = []
  const provider = {
    model: 'stub', host: 'stub',
    async complete() {
      state.calls += 1
      throw Object.assign(new Error('上游 503'), { detail: '上游 503' })
    },
  }
  const designer = createDesigner({ native, convert, quality, root: process.cwd() })
  let err = null
  try {
    await designer.design({
      provider, topic: '熔断测试', title: '熔断测试', outline: OUTLINE,
      size: { width: W, height: H }, retries: 0, concurrency: 3,
      onEvent: (e) => events.push(e),
    })
  } catch (e) { err = e }
  check('★ 报的是 design-model-unreachable（不是「版面不合规」）',
    !!err && err.code === 'design-model-unreachable', err ? `${err.code}` : '没抛错')
  const started = events.filter((e) => e.type === 'page-start').length
  check('★ 提前收手：没有把每一页都试一遍', started < N, `started=${started}/${N}`)
  check('页面错误事件带了原因', events.some((e) => e.type === 'page-error' && /上游 503/.test(String(e.detail))))
}

console.log('\n[4] 并发档位调成 1 时退回串行，行为不变')
{
  const { provider, state } = makeProvider(10)
  const designer = createDesigner({ native, convert, quality, root: process.cwd() })
  const out = await designer.design({
    provider, topic: '串行测试', title: '串行测试', outline: OUTLINE,
    size: { width: W, height: H }, retries: 0, concurrency: 1,
  })
  check('同时在飞的页数 = 1', state.maxInFlight === 1, `maxInFlight=${state.maxInFlight}`)
  check('产物页数仍然正确', out.pages.length === N, `pages=${out.pages.length}`)
}

console.log('\n[5] 锚点与漂移检测的判定')
{
  const contract = {
    roles: { field: '#FFFFFF', surface: '#16273E', ink: '#1E293B', dominant: '#1E293B', accent: '#2F80ED', accent2: '#F2994A', muted: '#5A6B82', border: '#5A6B82' },
    colors: ['#FFFFFF', '#1E293B', '#2F80ED', '#5A6B82', '#16273E', '#F2994A'],
    sizes: [26, 39, 60, 104, 286],
  }
  const anchor = deckAnchor(contract)
  check('锚点带齐语义角色', /底色 #FFFFFF/.test(anchor) && /强调 #2F80ED/.test(anchor) && /次强调 #F2994A/.test(anchor), anchor)
  check('锚点带字号阶梯', /26 \/ 39 \/ 60 \/ 104 \/ 286px/.test(anchor), anchor)
  check('同一份契约算出同一个锚点', deckAnchor(contract) === anchor)

  const svgWith = (hex) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080"><rect x="0" y="0" width="1920" height="1080" fill="#FFFFFF"/><g id="t" data-pptx-bounds="96 96 1400 200"><text x="96" y="180" font-size="60" fill="#1E293B">标题</text></g><g id="a" data-pptx-bounds="96 400 1400 200"><text x="96" y="480" font-size="39" fill="${hex}">强调</text></g></svg>`
  check('强调色认得出（蓝）', emphasisColor(svgWith('#2F80ED'), contract) === '#2F80ED')
  check('强调色认得出（橙）', emphasisColor(svgWith('#F2994A'), contract) === '#F2994A')
  check('纯中性色页面没有强调色', emphasisColor(svgWith('#1E293B'), contract) === '')

  const uniform = [1, 2, 3, 4].map((page) => ({ page, emphasis: '#2F80ED' }))
  check('全篇一致时不报漂移', deckColorDrift(uniform).length === 0, JSON.stringify(deckColorDrift(uniform)))
  const minority = [...uniform.slice(0, 3), { page: 4, emphasis: '#F2994A' }]
  const drift = deckColorDrift(minority)
  check('★ 一页跑偏会被抓出来', drift.length === 1 && drift[0].page === 4 && drift[0].consensus === '#2F80ED', JSON.stringify(drift))
  const even = [{ page: 1, emphasis: '#2F80ED' }, { page: 2, emphasis: '#2F80ED' }, { page: 3, emphasis: '#F2994A' }, { page: 4, emphasis: '#F2994A' }]
  check('两两对半分歧不报（各有道理，不添假警报）', deckColorDrift(even).length === 0, JSON.stringify(deckColorDrift(even)))
}

console.log('\n通过 ' + pass + '  失败 ' + fail)
if (bad.length) bad.forEach((b) => console.log('  - ' + b))
process.exit(fail ? 1 : 0)
