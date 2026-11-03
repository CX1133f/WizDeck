#!/usr/bin/env node
/* ============================================================================
   scripts/test-thinking.mjs — 「要不要先想」这个开关，以及它带出来的两件 robustness
   ----------------------------------------------------------------------------
   为什么要有这个开关：带 thinking 的推理模型，规划这一步**三分之二的时间花在
   「想」上**（实测 kimi-k3：9 页大纲 185 秒里 123 秒是思考）。逐页画版面是照着
   合同执行，思考的边际收益低得多，而它是最慢的一步。

   这一组钉住四件事：
     ① 开关真的**发到了上游**（on → enable_thinking:true / off → false / auto → 不带）；
     ② **端点不认这个参数时不会整稿失败** —— 自动摘掉字段重问一次（这是它能当
        「优化」而不是「要求」的前提）；
     ③ 模型偶发写坏一份 JSON 时，**再问一次**就好（一次就判失败太脆）；
     ④ 被自己的长度上限截断的**不重试**（那份只能靠调小页数解决）。
   ========================================================================== */
import { startServer, api, ROOT } from './lib/server.mjs'
import { startFakeAi } from './lib/fake-ai.mjs'

const SECRET = 'sk-test-SECRET-do-not-echo-1234'
const MODEL = 'mock-model'
const bad = []
let pass = 0
let fail = 0
const check = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`) }
  else { fail += 1; bad.push(name); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}
const cleanups = []

console.log('\n[1] 开关真的发到了上游')
{
  const ai = await startFakeAi()
  const srv = await startServer({ env: {
    WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL,
    WIZDECK_AI_THINKING_OUTLINE: 'off',
  } })
  cleanups.push(() => ai.stop(), () => srv.stop())
  const r = await api(srv.url, '/outlines', { method: 'POST', body: { topic: '开关', pages: 3 } })
  check('规划阶段成功', r.status === 200, `${r.status} ${r.json && r.json.error}`)
  check('★ off → 请求里带了 enable_thinking:false',
    ai.calls.length > 0 && ai.calls[0].enableThinking === false, JSON.stringify(ai.calls[0] && ai.calls[0].enableThinking))
}
{
  const ai = await startFakeAi()
  const srv = await startServer({ env: {
    WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL,
    WIZDECK_AI_THINKING_OUTLINE: 'on',
  } })
  cleanups.push(() => ai.stop(), () => srv.stop())
  await api(srv.url, '/outlines', { method: 'POST', body: { topic: '开关', pages: 3 } })
  check('★ on → 请求里带了 enable_thinking:true',
    ai.calls.length > 0 && ai.calls[0].enableThinking === true, JSON.stringify(ai.calls[0] && ai.calls[0].enableThinking))
}
{
  const ai = await startFakeAi()
  const srv = await startServer({ env: {
    WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL,
  } })
  cleanups.push(() => ai.stop(), () => srv.stop())
  await api(srv.url, '/outlines', { method: 'POST', body: { topic: '开关', pages: 3 } })
  check('★ 默认（第 1 阶段）→ 带 enable_thinking:false（快路径：实测快 2.4~3.9 倍）',
    ai.calls.length > 0 && ai.calls[0].enableThinking === false, JSON.stringify(ai.calls[0] && ai.calls[0].enableThinking))
}
{
  const ai = await startFakeAi()
  const srv = await startServer({ env: {
    WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL,
    WIZDECK_AI_THINKING_OUTLINE: 'auto',
  } })
  cleanups.push(() => ai.stop(), () => srv.stop())
  await api(srv.url, '/outlines', { method: 'POST', body: { topic: '开关', pages: 3 } })
  check('★ 显式 auto → 请求里**不带**这个字段（端点不认也不会挂）',
    ai.calls.length > 0 && ai.calls[0].enableThinking === undefined, JSON.stringify(ai.calls[0] && ai.calls[0].enableThinking))
}

console.log('\n[2] 端点不认这个参数时，整稿不能因此失败')
{
  const ai = await startFakeAi({ mode: 'no-thinking-param' })
  const srv = await startServer({ env: {
    WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL,
    WIZDECK_AI_THINKING_OUTLINE: 'off',
  } })
  cleanups.push(() => ai.stop(), () => srv.stop())
  const r = await api(srv.url, '/outlines', { method: 'POST', body: { topic: '不认参数', pages: 3 } })
  check('★ 上游 400 之后自动摘掉字段重问，规划照样成功',
    r.status === 200 && r.json && Array.isArray(r.json.outline), `${r.status} ${r.json && r.json.error}`)
  check('第一次带着字段、第二次没带',
    ai.calls.length === 2 && ai.calls[0].enableThinking === false && ai.calls[1].enableThinking === undefined,
    JSON.stringify(ai.calls.map((c) => c.enableThinking)))
}

console.log('\n[3] 模型偶发写坏一份 JSON 时，再问一次就好')
{
  const ai = await startFakeAi({ mode: 'garbage-once' })
  const srv = await startServer({ env: {
    WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL,
  } })
  cleanups.push(() => ai.stop(), () => srv.stop())
  const r = await api(srv.url, '/outlines', { method: 'POST', body: { topic: '写坏一次', pages: 3 } })
  check('★ 第一次返回的不是 JSON → 再问一次就成',
    r.status === 200 && r.json && Array.isArray(r.json.outline), `${r.status} ${r.json && r.json.error}`)
  check('上游确实被叫了两次', ai.calls.length === 2, `calls=${ai.calls.length}`)
}

console.log('\n[4] 被长度上限截断的不重试（那份只能靠调小页数解决）')
{
  const ai = await startFakeAi({ mode: 'truncated' })
  const srv = await startServer({ env: {
    WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL,
  } })
  cleanups.push(() => ai.stop(), () => srv.stop())
  const r = await api(srv.url, '/outlines', { method: 'POST', body: { topic: '被截断', pages: 3 } })
  check('截断时给的是「把页数调小」这句话', r.status >= 400 && /页数|长度|截断/.test(r.json && r.json.detail || ''),
    `${r.status} ${r.json && r.json.detail}`)
  check('★ 截断不重试（只问了一次）', ai.calls.length === 1, `calls=${ai.calls.length}`)
}

console.log('\n[5] 请求里可以单独指定这个旋钮（不用改环境变量、不用重启服务）')
{
  const ai = await startFakeAi()
  const srv = await startServer({ env: {
    WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL,
    WIZDECK_AI_THINKING_OUTLINE: 'auto',
  } })
  cleanups.push(() => ai.stop(), () => srv.stop())
  const r = await api(srv.url, '/outlines', { method: 'POST', body: { topic: '按请求指定', pages: 3, thinking: 'off' } })
  check('★ 请求里 thinking:off 覆盖了配置（auto → off）',
    r.status === 200 && ai.calls.length > 0 && ai.calls[0].enableThinking === false,
    `${r.status} ${JSON.stringify(ai.calls[0] && ai.calls[0].enableThinking)}`)
}
{
  const ai = await startFakeAi()
  const srv = await startServer({ env: {
    WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL,
    WIZDECK_AI_THINKING_OUTLINE: 'on',
  } })
  cleanups.push(() => ai.stop(), () => srv.stop())
  await api(srv.url, '/outlines', { method: 'POST', body: { topic: '乱写的取值', pages: 3, thinking: '乱写' } })
  check('★ 非法取值回落到配置（不把乱值发给上游）',
    ai.calls.length > 0 && ai.calls[0].enableThinking === true,
    JSON.stringify(ai.calls[0] && ai.calls[0].enableThinking))
}
{
  const ai = await startFakeAi()
  const srv = await startServer({ env: {
    WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL,
    WIZDECK_AI_THINKING_DESIGN: 'auto',
  } })
  cleanups.push(() => ai.stop(), () => srv.stop())
  /* 第 2 阶段是另一个旋钮（实测关掉会大面积越界，所以默认 auto）。 */
  await api(srv.url, '/decks/design', { method: 'POST', body: {
    outline: [{ kind: 'cover', title: '封面', core_message: '开场' }],
    topic: '按请求指定', theme: 'brand', thinking: 'off', retries: 0,
  } })
  check('★ 第 2 阶段也能按请求单独指定',
    ai.calls.length > 0 && ai.calls[0].enableThinking === false,
    `calls=${ai.calls.length} ${JSON.stringify(ai.calls[0] && ai.calls[0].enableThinking)}`)
}

console.log('\n[6] 快路径失败时自动升级成「想得深」再问一次')
{
  /* 第 1 阶段默认关思考（快 2.4~3.9 倍）。但难搞的材料不能因此变成死路：
     第一轮没过校验时，自动升级成 thinking:on 再问一次。 */
  const ai = await startFakeAi({ mode: 'garbage-once' })
  const srv = await startServer({ env: {
    WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL,
    WIZDECK_AI_THINKING_OUTLINE: 'off',
  } })
  cleanups.push(() => ai.stop(), () => srv.stop())
  const r = await api(srv.url, '/outlines', { method: 'POST', body: { topic: '升级重问', pages: 3 } })
  check('★ 第一轮失败后整稿照样成功', r.status === 200, `${r.status} ${r.json && r.json.error}`)
  check('★ 第一轮关思考（快路径）',
    ai.calls.length > 0 && ai.calls[0].enableThinking === false,
    JSON.stringify(ai.calls[0] && ai.calls[0].enableThinking))
  check('★ 第二轮升级成 enable_thinking:true',
    ai.calls.length > 1 && ai.calls[1].enableThinking === true,
    JSON.stringify(ai.calls.map((c) => c.enableThinking)))
}
{
  /* 用户显式要 auto 的，两轮都别改 —— 不替用户改主意。 */
  const ai = await startFakeAi({ mode: 'garbage-once' })
  const srv = await startServer({ env: {
    WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL,
    WIZDECK_AI_THINKING_OUTLINE: 'auto',
  } })
  cleanups.push(() => ai.stop(), () => srv.stop())
  await api(srv.url, '/outlines', { method: 'POST', body: { topic: '不改主意', pages: 3 } })
  check('★ 显式 auto 时两轮都不带这个字段',
    ai.calls.length === 2 && ai.calls.every((c) => c.enableThinking === undefined),
    JSON.stringify(ai.calls.map((c) => c.enableThinking)))
}

for (const fn of cleanups.reverse()) { try { await fn() } catch { /* ignore */ } }
console.log(`\n通过 ${pass}  失败 ${fail}`)
if (bad.length) bad.forEach((b) => console.log('  - ' + b))
process.exit(fail ? 1 : 0)
