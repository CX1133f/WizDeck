#!/usr/bin/env node
/* ============================================================================
   scripts/test-ai-transport.mjs — 上游调用的网络层（流式 + 错误翻译）
   ----------------------------------------------------------------------------
   一次真实事故：代码里写的是 900 秒超时，但 Node 内置 fetch（undici）的
   `headersTimeout` / `bodyTimeout` 默认都是 **300 秒**，而 `AbortSignal.timeout`
   **管不到它们**。于是一条「写一整页 SVG」的请求在 300 秒处被 undici 自己掐断，
   抛出一句没头没尾的 `TypeError: fetch failed` —— 真因藏在 `cause` 里，界面上
   只剩一句英文，用户既不知道是什么错，也不知道该做什么。

   这一套盯四件事：
     1. 请求确实走**流式**（响应头一到就 flush、正文一帧一帧来 → 不再超时）；
     2. 不认 stream 的兼容端点会**退回非流式**，不会因此整稿出不来；
     3. 网络错误被**翻译成人话**，并且**按原因决定要不要再来一次**；
     4. 整稿都死在「没调到模型」上时，报错说的是这一件事（而不是「版面不合规」），
        而且不会把每一页都磨一遍。

   用法：node scripts/test-ai-transport.mjs
   ========================================================================== */
import { startServer } from './lib/server.mjs'
import { startFakeAi, PLAN_REPLY } from './lib/fake-ai.mjs'
import { resolveProvider, repairJson } from '../server/core/ai.mjs'
import { loadConfig } from '../server/config.mjs'
import { ROOT } from './lib/server.mjs'
import { classifyNetworkError } from '../server/core/ai-net.mjs'

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

const MODEL = 'fake-model-for-transport'
const cleanups = []
const post = async (url, body) => {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  return { status: r.status, json: await r.json().catch(() => null) }
}

try {
  /* ── 1. 流式 ─────────────────────────────────────────────────────────── */
  console.log('\n— 上游走流式（绕开 300 秒上限）—')
  const aiStream = await startFakeAi({ mode: 'stream' })
  cleanups.push(() => aiStream.stop())
  const prov = resolveProvider({}, {
    WIZDECK_AI_BASE_URL: aiStream.url, WIZDECK_AI_API_KEY: 'sk-fake-stream', WIZDECK_AI_MODEL: MODEL,
  })
  const streamed = await prov.provider.complete([{ role: 'user', content: '写点什么' }], { timeoutMs: 30_000 })
  check('请求里确实带了 stream:true', aiStream.calls.length > 0 && aiStream.calls[0].stream === true,
    JSON.stringify(aiStream.calls[0] && aiStream.calls[0].stream))
  check('还带上了 stream_options.include_usage', !!(aiStream.calls[0] && aiStream.calls[0].streamOptions
    && aiStream.calls[0].streamOptions.include_usage), JSON.stringify(aiStream.calls[0] && aiStream.calls[0].streamOptions))
  check('流式响应被读成了完整正文', typeof streamed.text === 'string' && streamed.text.length > 0,
    `${(streamed.text || '').length} 字`)
  check('流式里也拿到了 usage', !!(streamed.usage && streamed.usage.completion_tokens), JSON.stringify(streamed.usage))

  /* 不认 stream 的端点：应当退回非流式再问一次，而不是整稿出不来。 */
  const aiNoStream = await startFakeAi({ mode: 'no-stream' })
  cleanups.push(() => aiNoStream.stop())
  const prov2 = resolveProvider({}, {
    WIZDECK_AI_BASE_URL: aiNoStream.url, WIZDECK_AI_API_KEY: 'sk-fake-nostream', WIZDECK_AI_MODEL: MODEL,
  })
  const plain = await prov2.provider.complete([{ role: 'user', content: '写点什么' }], { timeoutMs: 30_000 })
  check('上游不认 stream 时退回非流式并照样拿到正文', plain.text.length > 0, `${plain.text.length} 字`)
  check('确实先试了流式再退回（上游被调了两次）', aiNoStream.calls.length === 2, `calls=${aiNoStream.calls.length}`)
  check('第二次请求没有再带 stream', aiNoStream.calls.length === 2 && aiNoStream.calls[1].stream === false,
    JSON.stringify(aiNoStream.calls[1] && aiNoStream.calls[1].stream))

  /* ── 2. 网络错误说人话 ───────────────────────────────────────────────── */
  console.log('\n— 网络错误说人话，而不是 fetch failed —')
  const net = (code, msg) => classifyNetworkError(
    { name: 'TypeError', message: 'fetch failed', cause: { code, message: msg || code } },
    { limitMs: 900_000 },
  )
  const head = net('UND_ERR_HEADERS_TIMEOUT', 'Headers Timeout Error')
  check('响应超时报的是「被掐断」而不是 fetch failed',
    /掐断/.test(head.say) && !/fetch failed/.test(head.say), head.say)
  check('响应超时值得再来一次', head.retryable === true, String(head.retryable))
  const body = net('UND_ERR_BODY_TIMEOUT', 'Body Timeout Error')
  check('响应体超时也说得清', /掐断|没有吐出新内容/.test(body.say), body.say)
  const dns = net('ENOTFOUND', 'getaddrinfo ENOTFOUND x')
  check('域名解析不了就不再白等', dns.retryable === false, dns.say)
  check('域名解析不了时给出可执行的下一步', /域名/.test(dns.say) && /检查/.test(dns.say), dns.say)
  const cert = net('CERT_HAS_EXPIRED')
  check('证书过期不重试，且说清是谁的事', cert.retryable === false && /证书/.test(cert.say), cert.say)
  const reset = net('ECONNRESET')
  check('连接被重置值得再来一次', reset.retryable === true, reset.say)
  const own = classifyNetworkError({ name: 'TimeoutError', message: 'x' }, { limitMs: 900_000 })
  check('自己那道超时不算网络故障（模型太慢，不是断网）',
    own.code === 'ai-timeout' && own.retryable === false, own.say)

  /* ── 3. 上游掐断连接：整稿失败要说的是「没调到模型」 ──────────────────── */
  console.log('\n— 上游掐断连接时，报错说的是另一件事 —')
  const aiReset = await startFakeAi({ resetStages: ['svg'] })
  cleanups.push(() => aiReset.stop())
  const srvReset = await startServer({ env: {
    WIZDECK_AI_BASE_URL: aiReset.url, WIZDECK_AI_API_KEY: 'sk-fake-reset', WIZDECK_AI_MODEL: MODEL,
  } })
  cleanups.push(() => srvReset.stop())
  const o = await post(`${srvReset.url}/api/v1/outlines`, { topic: '季度回顾', pages: 3 })
  check('大纲阶段仍然成功（只在画页时掐）', o.status === 200,
    `${o.status} ${JSON.stringify(o.json && o.json.error)}`)
  const res = await post(`${srvReset.url}/api/v1/decks/design`, {
    outline: o.json.outline, topic: '季度回顾', title: o.json.title, summary: o.json.summary,
    keyPoints: o.json.keyPoints, plan: o.json.plan, size: { width: 1920, height: 1080 },
  })
  check('设计阶段以失败告终', res.status >= 400, `${res.status}`)
  check('错误说的是「没调到模型」而不是「版面不合规」',
    res.json && res.json.error === 'design-model-unreachable', JSON.stringify(res.json && res.json.error))
  check('错误里有中文原因', /连接被上游断开|网络层失败|超时|掐断/.test((res.json && res.json.detail) || ''),
    (res.json && res.json.detail) || '')
  check('错误里没有那句没信息量的 fetch failed',
    !/fetch failed/.test((res.json && res.json.detail) || ''), (res.json && res.json.detail) || '')
  const svgCalls = aiReset.calls.filter((c) => /data-pptx-page-role|演示版面设计师/.test(c.system)).length
  /* 熔断的界：并发下它只能拦住**还没派发**的页 —— 在途的那几页跑完才算完。
     派发上限是「并发档位 + 1」页（先失败的那个工人在熔断前又领了一页），
     每页最多 3 次传输重试（1 次 + 2 次退避重试）。
     ★ 这个界**跟着并发档位走**：档位是配置项（默认 6），写死一个数会在
       调档位时变成假失败 —— 所以这里从配置里读，而不是拍一个数。
     ★ 墙钟并没有变长：那几页是**同时**跑的，用户等的时间与串行版一样多。 */
  const concurrencyHere = loadConfig({}, { root: ROOT }).design.concurrency
  const maxCalls = (concurrencyHere + 1) * 3
  check('连续调不通时没有把每一页都磨一遍', svgCalls > 0 && svgCalls <= maxCalls,
    `画页调用 ${svgCalls} 次（并发档位 ${concurrencyHere} → 上界 ${maxCalls}）`)

  /* ── 4. 模型写坏的 JSON：就地修好，别为一次括号笔滑重问一遍 ─────────────
     实测：一份 9 页的计划里，`layout` 对象后面多了一个 `]`，解析失败 ——
     宿主的唯一补救是**整份重问**，而那一次就是两百多秒（规划从 200 秒变 400 秒）。
     能修回来的坏 JSON 不该付这个钱。 */
  console.log('\n— 写坏的 JSON 就地修好（省一次两百秒的重问）—')
  {
    /* 单元层：模型常见的那几种手滑。 */
    const fixed = (t) => repairJson(t)
    const parse = (t) => { try { return JSON.parse(fixed(t)) } catch { return null } }
    check('多一个 ]：修回来', parse('{"a":{"b":[1,2]}]}')?.a?.b?.length === 2)
    check('少一个 ]：修回来', parse('{"a":[1,2}')?.a?.length === 2)
    check('尾逗号：修回来', parse('{"a":1,}')?.a === 1)
    check('字符串里的裸换行：修回来', String(parse('{"a":"第一行\n第二行"}')?.a || '').includes('第一行'))
    check('字符串里没转义的引号：修回来', String(parse('{"a":"他说"好"了"}')?.a || '').includes('好'))
    check('空值：补成 null', parse('{"a":,"b":2}')?.b === 2)
    check('本来就好的 JSON 不受影响', parse('{"a":[1,{"b":"c"}]}')?.a?.[1]?.b === 'c')
    check('完全不是 JSON 的老实修不了', repairJson('这不是 JSON') === null)

    /* 集成层：上游真的吐一份带多余括号的计划 → 稿子照样出得来，且只被问了一次。 */
    const brokenPlan = JSON.stringify(PLAN_REPLY).replace('"mode":"pyramid"', '"mode":"pyramid"]')
    const aiBroken = await startFakeAi({ plan: brokenPlan })
    cleanups.push(() => aiBroken.stop())
    const srvBroken = await startServer({ env: {
      WIZDECK_AI_BASE_URL: aiBroken.url, WIZDECK_AI_API_KEY: 'sk-fake-broken', WIZDECK_AI_MODEL: MODEL,
    } })
    cleanups.push(() => srvBroken.stop())
    const bo = await post(`${srvBroken.url}/api/v1/outlines`, { topic: '季度回顾', pages: 3 })
    check('规划阶段：写坏的 JSON 被就地修好，大纲照样出得来',
      bo.status === 200 && bo.json && bo.json.ok === true, `${bo.status} ${JSON.stringify(bo.json && bo.json.error)}`)
    check('而且没有为此重问一遍（上游只被调了一次）',
      aiBroken.calls.length === 1, `上游被调 ${aiBroken.calls.length} 次`)
    check('修出来的内容是对的（页数与标题没被改坏）',
      bo.json && Array.isArray(bo.json.outline) && bo.json.outline.length >= 3 && !!bo.json.outline[0].title,
      JSON.stringify(bo.json && bo.json.outline && bo.json.outline[0]))
  }
} catch (e) {
  failures.push(`脚本异常：${e && e.message ? e.message : e}`)
  console.log('  ✗ FAIL  脚本异常 — ' + (e && e.stack ? e.stack : e))
} finally {
  for (const fn of cleanups.reverse()) { try { await fn() } catch { /* ignore */ } }
}

console.log(`\n通过 ${pass}  失败 ${failures.length}`)
if (failures.length) { for (const f of failures) console.log('  - ' + f); process.exitCode = 1 }
else process.exitCode = 0
