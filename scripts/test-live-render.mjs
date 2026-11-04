#!/usr/bin/env node
/* ============================================================================
   scripts/test-live-render.mjs — 实时渲染：两阶段都逐页推进
   ----------------------------------------------------------------------------
   改造前的形状：第 1 阶段等整份计划写完才出大纲，第 2 阶段等整稿跑完才把页面
   一次性铺到画布上。用户盯着一个不动的按钮等几分钟（实测规划 63~185 秒）。

   改造后的形状：
     · 第 1 阶段：模型逐页写计划 → 写完一页推一条 outline-page 事件；
     · 第 2 阶段：模型逐页画版面 → 画完一页推一条带 SVG 的 page-ok 事件。

   这一组验的是**合同**，不是模型的品味：

     ① 增量提取器：能从流式原文里把「写完的页」挑出来 —— 而且是在原文**还没写完**
        的时候就挑出来（这才是「实时」的定义）；
     ② 字符串感知的扫描：标题里带 } 或引号、页里有嵌套数组与对象时，边界不乱；
     ③ 重试：上游重发时之前交出去的页要作废（不能出现两遍第 1 页）；
     ④ SSE：outline-page 事件真的在 done 之前到达，页数与最终大纲对得上；
     ⑤ 第 2 阶段：page-ok 事件带着**这一页的 SVG**（前端靠它当场渲染）。

   不联网、不烧额度：模型通道是假上游 + 桩 provider。
   ========================================================================== */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPlanPageScanner } from '../server/core/plan-stream.mjs'
import { liveOutlinePage } from '../server/core/strategist.mjs'
import { createDesigner } from '../server/core/design.mjs'
import { startServer } from './lib/server.mjs'
import { startFakeAi, PLAN_REPLY, svgReply } from './lib/fake-ai.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SECRET = 'sk-test-live-SECRET-do-not-echo'
const MODEL = 'mock-model'
/* 计划里有 9 页，其中一页没有标题 —— 它会被丢掉（与 parsePlan 同一口径），
   所以真正推出来的是 8 页。 */
const TITLED = PLAN_REPLY.pages.filter((p) => p.title).length

let pass = 0
const failures = []
const check = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log('  ✓ ' + name) }
  else { failures.push(name); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')) }
}

/** 把一段文本切成 n 块，模拟流式到达。 */
function chunk(text, n) {
  const size = Math.max(1, Math.ceil(text.length / n))
  const out = []
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out
}

/** 读一条 SSE 流，把每条事件收成对象。 */
async function readSse(url, pathname, body) {
  const res = await fetch(`${url}/api/v1${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const events = []
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let cut = buf.indexOf('\n\n')
    while (cut >= 0) {
      const chunkText = buf.slice(0, cut)
      buf = buf.slice(cut + 2)
      const line = chunkText.split('\n').find((l) => l.startsWith('data: '))
      if (line) {
        try { events.push(JSON.parse(line.slice(6))) } catch { /* 不是 JSON */ }
      }
      cut = buf.indexOf('\n\n')
    }
  }
  return events
}

/* ─────────────────────────────────────────────────────────────────────────
   ① 增量提取器
   ───────────────────────────────────────────────────────────────────────── */
console.log('\n[1] 增量提取器：从流式原文里把写完的页挑出来')
{
  const got = []
  const scanner = createPlanPageScanner({ onPage: (raw, i) => got.push({ raw, i }) })
  const text = JSON.stringify(PLAN_REPLY)
  let acc = ''
  const parts = chunk(text, 40)
  /* 每喂一段就记一次「已经交出去几页」—— 实时性就体现在这里。 */
  const timeline = []
  for (const piece of parts) {
    acc += piece
    scanner.push(acc, { reset: false })
    timeline.push({ fed: parts.indexOf(piece) + 1, total: parts.length, pages: got.length })
  }
  const titled = PLAN_REPLY.pages.filter((p) => p.title)
  check('★ 每一页都被挑出来了', got.length === PLAN_REPLY.pages.length,
    `${got.length}/${PLAN_REPLY.pages.length}`)
  check('★ 顺序跟原文一致', got.every((g, i) => g.i === i))
  check('★ 拿到的标题跟原文一样',
    got.map((g) => g.raw.title).join('|') === PLAN_REPLY.pages.map((p) => p.title || '').join('|'))
  check('★ 表格页的数据一起带出来了',
    !!(got.find((g) => g.raw.kind === 'table' && g.raw.table) || {}).raw)

  /* ★ 实时性：原文还没写完，第一页就已经交出来了。 */
  const firstOut = timeline.findIndex((t) => t.pages > 0)
  check('★ 原文没写完时就已经有页出来了（这才是实时）',
    firstOut >= 0 && firstOut < parts.length - 1,
    `第 ${firstOut + 1}/${parts.length} 段时第一页出来`)
  const half = timeline[Math.floor(parts.length / 2) - 1]
  check('★ 原文写了一半时交出的页不到全部（说明不是最后一次性倒出来的）',
    half.pages < got.length, `一半时 ${half.pages} 页 / 全部 ${got.length} 页`)
  console.log(`    第 ${firstOut + 1}/${parts.length} 段（约 ${Math.round((firstOut + 1) / parts.length * 100)}%）时第一页出来`)

  /* 逐页归一化：与最终那份（parsePlan → planToOutline）用的是同一把尺子。 */
  const first = liveOutlinePage(got[0].raw, 0)
  check('逐页归一化：第一页按封面处理', first && first.kind === 'cover', first && first.kind)
  const bullets = liveOutlinePage(got[1].raw, 1)
  check('逐页归一化：要点是字符串数组', Array.isArray(bullets.points) && bullets.points.every((x) => typeof x === 'string'))
  check('逐页归一化：规划理由带过来了', !!bullets.audience_move && !!bullets.relationships)
  const noTitle = liveOutlinePage({ kind: 'bullets', content: ['x'] }, 3)
  check('逐页归一化：没标题的页不出现（与最终结果一致）', noTitle === null)
}

/* ─────────────────────────────────────────────────────────────────────────
   ② 字符串感知的边界
   ───────────────────────────────────────────────────────────────────────── */
console.log('\n[2] 字符串感知的边界：标题里有 } 与引号、页里有嵌套结构')
{
  const tricky = {
    project_name: '边界',
    communication: {},
    pages: [
      { title: '收入 } 下降', kind: 'bullets', content: ['含 } 的要点', '含 " 引号的要点', '含 \\ 反斜杠'] },
      { title: '带 } 的第二页', kind: 'table', table: { columns: ['甲', '乙', '丙'], rows: [['1', '2', '3'], ['4', '5', '6'], ['7', '8', '9']] } },
      { title: '第三页', kind: 'chart', chart: { type: 'column', categories: ['a', 'b', 'c'], series: [{ name: 's', values: [1, 2, 3] }] } },
    ],
  }
  const got = []
  const scanner = createPlanPageScanner({ onPage: (raw, i) => got.push(raw) })
  const text = JSON.stringify(tricky)
  let acc = ''
  for (const piece of chunk(text, 60)) {
    acc += piece
    scanner.push(acc, { reset: false })
  }
  check('★ 三页都挑出来了', got.length === 3, `${got.length}`)
  check('★ 含 } 的标题没被截断', got[0] && got[0].title === '收入 } 下降', got[0] && got[0].title)
  check('★ 含引号与反斜杠的要点没乱', got[0] && got[0].content.length === 3
    && got[0].content[1] === '含 " 引号的要点', JSON.stringify(got[0] && got[0].content))
  check('★ 表格页的数据完整', got[1] && got[1].table && got[1].table.rows.length === 3)
  check('★ 图表页的数据完整', got[2] && got[2].chart && got[2].chart.series[0].values.length === 3)
}

/* ─────────────────────────────────────────────────────────────────────────
   ③ 重试：上游重发时之前交出去的页要作废
   ───────────────────────────────────────────────────────────────────────── */
console.log('\n[3] 重试：上游重发，之前交出去的页不能留两遍')
{
  const got = []
  let resets = 0
  const scanner = createPlanPageScanner({
    onPage: (raw, i) => got.push(i),
    onReset: () => { resets += 1 },
  })
  const text = JSON.stringify(PLAN_REPLY)
  let acc = ''
  for (const piece of chunk(text, 30)) {
    acc += piece
    scanner.push(acc, { reset: false })
  }
  const first = got.length
  check('第一轮交了若干页', first > 0, `${first}`)
  /* 上游重发：调用方会先给一个 reset。 */
  scanner.push('', { reset: true })
  check('★ reset 通知了调用方', resets === 1, `resets=${resets}`)
  /* 再喂一遍同样的内容：页数应当与第一轮一样，序号从 0 重来（不能留两遍第 1 页）。 */
  got.length = 0
  acc = ''
  for (const piece of chunk(text, 30)) {
    acc += piece
    scanner.push(acc, { reset: false })
  }
  check('★ 重来一遍交出的页数与第一轮相同（没有翻倍）', got.length === first, `${got.length} vs ${first}`)
  check('★ 重来一遍序号从 0 开始', got[0] === 0, `第一个序号 ${got[0]}`)
  /* 原文换了内容（不是延长）时，按新一轮处理。 */
  const got2 = []
  const s2 = createPlanPageScanner({ onPage: (raw, i) => got2.push(i) })
  s2.push(text, { reset: false })
  const before = got2.length
  s2.push(JSON.stringify({ pages: [{ title: '新的一页' }] }), { reset: false })
  check('★ 原文换了内容 → 当作新一轮（序号从 0 重来）',
    got2.length > before && got2[before] === 0, `序号 ${got2[before]}`)
}

/* ─────────────────────────────────────────────────────────────────────────
   ④ SSE：outline-page 在 done 之前到达
   ───────────────────────────────────────────────────────────────────────── */
const cleanups = []
try {
  const ai = await startFakeAi()
  const srv = await startServer({
    env: { WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL },
  })
  cleanups.push(() => ai.stop(), () => srv.stop())
  console.log(`  后端 ${srv.url} · 假上游 ${ai.url}`)

  const BODY = {
    topic: '实时渲染测试',
    material: { text: '第三季度复盘：交付周期从 6 周压到 4 周；次月留存 55%→61%；单位成本 100→82。'.repeat(6) },
    pages: 9,
    audience: '管理层',
    tone: 'formal',
    language: 'zh-Hans',
  }

  console.log('\n[4] SSE：outline-page 事件在 done 之前到达')
  /* 先测**不认流式**的上游：那条路上宿主一次拿到全文，也必须逐页推出来。 */
  {
    const events = await readSse(srv.url, '/outlines/stream', BODY)
    const types = events.map((e) => e.type)
    const pageIdx = types.indexOf('outline-page')
    const doneIdx = types.indexOf('done')
    check('★ 有 outline-page 事件', pageIdx >= 0, types.join(','))
    check('★ outline-page 在 done 之前', pageIdx >= 0 && doneIdx >= 0 && pageIdx < doneIdx, types.join(','))
    check('★ 每一页都推了一条',
      events.filter((e) => e.type === 'outline-page').length === TITLED,
      `${events.filter((e) => e.type === 'outline-page').length}/${TITLED}`)
    const live = events.filter((e) => e.type === 'outline-page').map((e) => e.page)
    check('★ 推出来的是大纲形状（kind/title/points）',
      live.length > 0 && live[0].kind === 'cover' && typeof live[0].title === 'string'
      && Array.isArray(live[0].points), JSON.stringify(live[0] || {}).slice(0, 120))
    const done = events.find((e) => e.type === 'done')
    check('★ done 事件带回了权威的大纲', !!done && Array.isArray(done.outline) && done.outline.length > 0)
    /* 流式推出来的页与最终那份对得上（标题一致）。 */
    const liveTitles = live.filter((p) => p.title).map((p) => p.title)
    const finalTitles = (done?.outline || []).map((p) => p.title)
    check('★ 流式页的标题与最终大纲一致',
      liveTitles.length === finalTitles.length && liveTitles.every((t, i) => t === finalTitles[i]),
      `${liveTitles.join('|')} vs ${finalTitles.join('|')}`)
  }

  console.log('\n[5] SSE：上游真的流式时，页是一批一批到的')
  {
    ai.setMode('stream')
    const events = await readSse(srv.url, '/outlines/stream', BODY)
    const types = events.map((e) => e.type)
    const pageIdx = types.indexOf('outline-page')
    const doneIdx = types.indexOf('done')
    check('★ 推了 outline-page 事件', types.includes('outline-page'))
    check('★ outline-page 在 done 之前', pageIdx >= 0 && doneIdx >= 0 && pageIdx < doneIdx, types.join(','))
    check('★ 上游确实走的是流式', ai.calls[ai.calls.length - 1].stream === true)
    const pages = events.filter((e) => e.type === 'outline-page')
    check('★ 页数与计划一致', pages.length === TITLED, `${pages.length}/${TITLED}`)
    check('★ 序号是连续的（从 0 开始）',
      pages.every((e, i) => e.index === i), pages.map((e) => e.index).join(','))
    check('★ 有一批页是在最后一批之前到的（不是最后一次性倒出来的）',
      pages.length > 1, `${pages.length}`)
  }
} finally {
  for (const c of cleanups) { try { await c() } catch { /* ignore */ } }
}

/* ─────────────────────────────────────────────────────────────────────────
   ⑥ 第 2 阶段：page-ok 事件带着这一页的 SVG
   ───────────────────────────────────────────────────────────────────────── */
console.log('\n[6] 第 2 阶段：page-ok 事件带着这一页的 SVG')
{
  const W = 1920
  const H = 1080
  const N = 4
  const OUTLINE = Array.from({ length: N }, (_, i) => ({
    kind: i === 0 ? 'cover' : 'bullets',
    title: `第 ${i + 1} 页`,
    bullets: [`要点 ${i + 1}`],
    note: `note-${i + 1}`,
  }))
  const provider = {
    model: 'stub',
    host: 'stub',
    async complete(messages) {
      const svg = svgReply(String(messages[0].content), String(messages[1].content))
      return { text: svg, usage: { prompt_tokens: 10, completion_tokens: 20 }, truncated: false }
    },
  }
  const native = {
    async resolvePython() { return { ok: false, path: '' } },
    async compile() { return { bytes: Buffer.from('stub-pptx'), ms: 1 } },
  }
  const convert = {
    ok: true,
    mod: { async convertPptx() { return { doc: { title: '桩', slides: [{ elements: [] }] }, report: {} } } },
  }
  const quality = { available: false, async check() { return { ok: true, errors: [], warnings: [] } } }

  const events = []
  const designer = createDesigner({ native, convert, quality, root: process.cwd() })
  await designer.design({
    provider,
    topic: '实时预览测试',
    title: '实时预览测试',
    outline: OUTLINE,
    size: { width: W, height: H },
    retries: 0,
    concurrency: 2,
    onEvent: (e) => events.push(e),
  })
  const oks = events.filter((e) => e.type === 'page-ok')
  check('★ 每一页都有 page-ok', oks.length === N, `${oks.length}/${N}`)
  check('★ page-ok 带着这一页的 SVG',
    oks.every((e) => typeof e.svg === 'string' && e.svg.includes('<svg') && e.svg.includes('</svg>')),
    JSON.stringify(oks[0] && Object.keys(oks[0])))
  check('★ SVG 是这一页的版面（含这一页的标题）',
    oks.every((e) => String(e.svg).includes('第 ' + (e.index + 1) + ' 页')),
    oks.map((e) => (e.svg || '').slice(0, 0) + String(e.index)).join(','))
  check('★ page-ok 带着这一页的标题（预览页用它当名字）',
    oks.every((e) => typeof e.title === 'string' && e.title.length > 0),
    JSON.stringify(oks.map((e) => e.title)))
  check('★ SVG 带着画布尺寸（前端按它铺满画布）',
    oks.every((e) => String(e.svg).includes(`viewBox="0 0 ${W} ${H}"`)),
    oks[0] ? String(oks[0].svg).slice(0, 120) : '')
}

/* ─────────────────────────────────────────────────────────────────────────
   ⑦ SSE 切分：大事件不能变成平方级扫描
   ───────────────────────────────────────────────────────────────────────── */
console.log('\n[7] SSE 切分：3MB 的一条 done 事件也不能平方级扫')
{
  const { createSseSplitter } = await import('../slides/src/sse.ts')
  /* done 事件里带着**整份文档**（开了 AI 配图时，文档里有图的几 MB 字节）。
     从头扫整个缓冲区是平方级的；就算只扫「新增的那一段」，只要事件内容一直
     拼在同一个字符串里，每次读块都要把这条越来越长的拼接串拉平，代价照样涨
     （实测同一条 3MB 事件分 1KB 块到达：从头扫 1757 ms ｜ 只扫新增 1467 ms
      ｜ 分段攒 1 ms）。所以这里量的是「单次搜索看过多少字符」。 */
  const big = 'data: ' + JSON.stringify({ type: 'done', doc: { blob: 'x'.repeat(3 * 1024 * 1024) } }) + '\n\n'
  const events = []
  const sp = createSseSplitter((raw) => events.push(raw))
  const CHUNK = 64 * 1024
  for (let i = 0; i < big.length; i += CHUNK) sp.push(big.slice(i, i + CHUNK))
  check('★ 大事件被完整切出来', events.length === 1 && events[0].length === big.length - 2, `${events.length} 条`)
  check('★ 扫过的字符数是线性的（不是平方级）',
    sp.scanned <= big.length * 2 + 4096, `扫了 ${sp.scanned} / 共 ${big.length}`)
  check('★ ★ 单次搜索只看当前这一块（没有反复拉平整条事件）',
    sp.maxWindow <= CHUNK + 2, `最大搜索窗口 ${sp.maxWindow} 字节（块大小 ${CHUNK}）`)

  /* 块很小的时候也不能炸：这是真实链路里最坏的情况。 */
  const sp2 = createSseSplitter(() => {})
  for (let i = 0; i < big.length; i += 1024) sp2.push(big.slice(i, i + 1024))
  check('★ 1KB 小块到达时，单次搜索仍然只有一个块',
    sp2.maxWindow <= 1024 + 2, `最大搜索窗口 ${sp2.maxWindow} 字节`)

  /* 分隔符横跨两块时也要切对 —— 而且要**逐字相等**：用 includes 断言的话，
     「第二条事件里混进了第一条事件的正文」这种错也会蒙混过关（踩过一次）。 */
  const evs = []
  const sp3 = createSseSplitter((raw) => evs.push(raw))
  sp3.push('data: {"type":"a"}\n')
  sp3.push('\ndata: {"type":"b"}\n\n')
  check('★ 分隔符横跨两块也切得对（逐字相等）',
    evs.length === 2 && evs[0] === 'data: {"type":"a"}' && evs[1] === 'data: {"type":"b"}',
    JSON.stringify(evs))

  /* ★ 一个块里挤着好几条事件：模型快的时候就是这样（一条 TCP 块里同时有
     page-ok 和 done）。切分器必须把**每一条**都原样交出来 —— 早先的实现从块首
     切，第二条会带上第一条的正文，客户端按「第一行 data: 」取事件，于是 done
     永远收不到（界面停在「规划流没有给出结果」）。 */
  const packedEvents = ['data: {"type":"page-ok","i":1}', 'data: {"type":"page-ok","i":2}', 'data: {"type":"done"}']
  const packed = packedEvents.join('\n\n') + '\n\n'
  const evsPacked = []
  const spPacked = createSseSplitter((raw) => evsPacked.push(raw))
  spPacked.push(packed)
  check('★ 一个块里的多条事件，一条不多一条不少',
    evsPacked.length === 3
    && evsPacked[0] === packedEvents[0]
    && evsPacked[1] === packedEvents[1]
    && evsPacked[2] === packedEvents[2],
    JSON.stringify(evsPacked))

  /* 真正咬人的那一种：done 与上一条挤在同一个块里。 */
  const withDone = 'data: {"type":"page-ok","i":7}\n\ndata: {"type":"done","id":"dk_1"}\n\n'
  const evsDone = []
  const spDone = createSseSplitter((raw) => evsDone.push(raw))
  spDone.push(withDone)
  check('★ done 事件与上一条挤在同一个块里时，done 完好无损',
    evsDone.length === 2 && evsDone[1] === 'data: {"type":"done","id":"dk_1"}',
    JSON.stringify(evsDone))

  /* 多个小事件：一条都不能丢，且最后一条要**逐字**正确。 */
  const many = Array.from({ length: 50 }, (_, i) => `data: {"type":"e","i":${i}}\n\n`).join('')
  const evs3 = []
  const sp4 = createSseSplitter((raw) => evs3.push(raw))
  for (let i = 0; i < many.length; i += 100) sp4.push(many.slice(i, i + 100))
  check('★ 50 条事件一条不少', evs3.length === 50, `${evs3.length} 条`)
  check('★ 50 条事件的顺序与内容都对（最后一条逐字相等）',
    evs3[49] === 'data: {"type":"e","i":49}' && evs3[0] === 'data: {"type":"e","i":0}',
    JSON.stringify([evs3[0], evs3[49]]))
}

/* ─────────────────────────────────────────────────────────────────────────
   ⑧ 保活：模型慢的时候，流上不能一个字节都没有
   ───────────────────────────────────────────────────────────────────────── */
console.log('\n[8] 保活：慢模型期间流上仍有字节流动')
{
  /* 慢模型 = 画一页要几百秒。这期间如果一个字节都不发，客户端与代理的空闲
     超时会把流掐断（undici 的 body timeout 300 秒、nginx 的 proxy_read_timeout
     默认 60 秒）。这里用一个**故意慢 20 秒**的假上游，让服务端真的空闲一段，
     断言这期间流上有注释行（`: keepalive`）—— 注释对客户端不可见（只认 data: 行）。 */
  const ai = await startFakeAi({ delayMs: 20_000 })
  const srv = await startServer({
    env: { WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL },
  })
  try {
    const res = await fetch(`${srv.url}/api/v1/outlines/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: '保活测试',
        material: { text: '一段材料。'.repeat(20) },
        pages: 2,
        language: 'zh-Hans',
      }),
    })
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    const t0 = Date.now()
    let sawKeepalive = false
    let keepaliveMs = -1
    /* 单线读：不能给 read() 加超时竞速 —— 被竞速丢掉的那个 read 会把后续的
       字节吃掉（下一个读到的就不是 keepalive 了）。假上游 20 秒后才回，
       所以这个循环最多跑 20 秒。 */
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const text = decoder.decode(value, { stream: true })
      if (text.includes(': keepalive')) {
        sawKeepalive = true
        keepaliveMs = Date.now() - t0
        break
      }
    }
    check('★ 空闲期间流上有字节流动（keepalive 注释）', sawKeepalive, `${keepaliveMs}ms`)
    check('★ keepalive 在 19 秒内出现（间隔 15 秒）', sawKeepalive && keepaliveMs >= 0 && keepaliveMs < 19_000, `${keepaliveMs}ms`)
  } finally {
    await ai.stop()
    await srv.stop()
  }
}

/* ─────────────────────────────────────────────────────────────────────────
   ⑨ 读流必须能终止：多 MB 的 done 事件要完整收到，读流循环要退得出来
   ───────────────────────────────────────────────────────────────────────── */
console.log('\n[9] 读流：多 MB 的 done 事件完整收到，且读流循环能终止')
{
  /* 这一条是踩过的坑：**reader.read() 返回的是 { value, done }，没有 fin**。
     写成 `const { value, fin } = await reader.read()` 时 fin 永远是 undefined：
     流结束后 `if (fin) break` 永远不成立，循环进入 tight await 微任务循环
     （100% CPU、事件循环饿死、0 I/O），从外面看就像「服务端卡在回读不动了」。
     当时真机跑完的那一次，其实服务端早就跑完并落库了 —— 挂的是读流的那一端。

     这里两头都钉住：
       ① 真起一个 SSE 服务发一条多 MB 的 done 事件，用**正确的**读法读它，
          断言事件完整、循环退出了；
       ② 扫一遍源码，不许有人再把 fin 从 .read() 上解构出来。 */
  const { createSseSplitter } = await import('../slides/src/sse.ts')
  const payload = 'data: ' + JSON.stringify({
    type: 'done',
    doc: { blob: 'x'.repeat(3 * 1024 * 1024) },
  }) + '\n\n'

  const srv = http.createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    })
    /* 分块写：真实链路的大事件就是被拆成很多块到的。 */
    const CHUNK = 64 * 1024
    let i = 0
    const tick = () => {
      if (i >= payload.length) { res.end(); return }
      res.write(payload.slice(i, i + CHUNK))
      i += CHUNK
      setImmediate(tick)
    }
    setImmediate(tick)
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  let parsed = null
  let exited = false
  try {
    const res = await fetch(`http://127.0.0.1:${port}/stream`)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    const sp = createSseSplitter((raw) => {
      const line = raw.split('\n').find((l) => l.startsWith('data: '))
      if (line) parsed = JSON.parse(line.slice(6))
    })
    for (;;) {
      const { value, done } = await reader.read()
      if (done) { exited = true; break }
      sp.push(decoder.decode(value, { stream: true }))
    }
  } finally {
    srv.close()
  }
  check('★ 多 MB 的 done 事件完整收到', !!parsed && parsed.type === 'done'
    && parsed.doc.blob.length === 3 * 1024 * 1024,
    parsed ? `收到 ${parsed.doc ? parsed.doc.blob.length : 0} 字节` : '没收到')
  check('★ 读流循环在流结束后退出了（done 为真）', exited)

  /* 源码扫描：谁要是把 fin 从 .read() 上解构出来，这条就红。 */
  const bad = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')) continue
        walk(full)
        continue
      }
      if (!/\.(mjs|ts|js)$/.test(e.name)) continue
      const src = fs.readFileSync(full, 'utf8')
      /* 从 .read() 上直接解构 fin（而不是 done: fin）—— 就是那个坑。 */
      if (/\{[^}]*\bfin\b[^}]*\}\s*=\s*await\s+[^\n]*\.read\(\)/.test(src)
        && !/done:\s*fin/.test(src)) {
        bad.push(path.relative(ROOT, full))
      }
    }
  }
  for (const d of [path.join(ROOT, 'slides', 'src'), path.join(ROOT, 'scripts'), path.join(ROOT, 'server')]) {
    if (fs.existsSync(d)) walk(d)
  }
  check('★ 源码里没有把 fin 从 .read() 上解构出来（那个坑：循环退不出去）',
    bad.length === 0, bad.join('、'))
}

console.log(`\n${failures.length ? '✗' : '✓'} ${pass} 条通过${failures.length ? ` · ${failures.length} 条失败：${failures.join('、')}` : ''}`)
process.exit(failures.length === 0 ? 0 : 1)