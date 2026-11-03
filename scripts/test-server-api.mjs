#!/usr/bin/env node
/* ============================================================================
   scripts/test-server-api.mjs — 后端接口的边角
   ----------------------------------------------------------------------------
   生成、导入、导出各有自己的回归；这一套专验**接口本身**的约定 —— 那些不写
   进功能测试里、却决定「嵌进别人系统会不会出事」的东西：

     1. 未知接口 404、方法不对 405、类型不对 415、体太大 413，都回同一种 JSON
     2. 令牌模式：没有 Authorization 就 401；带上就通（部署在网关后面时用）
     3. CORS 默认**不**发头（同源部署不需要）；显式配置了才发，且只发给白名单
     4. SPA 路由回退：/decks/dk_… 这种前端路由不会 404
     5. 仓库隔离：两份课件互不覆盖，列表按 limit/offset 分页
     6. 健康检查不泄漏密钥，也真的会报「哪个能力不可用」

   用法：node scripts/test-server-api.mjs
   ========================================================================== */
import { startServer, api } from './lib/server.mjs'

const SECRET = 'sk-edge-SECRET-1234567890'
let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}
const raw = (url, path, init) => fetch(`${url}${path}`, init)

const cleanups = []
try {
  /* ── 1. 默认部署 ──────────────────────────────────────────────────── */
  const srv = await startServer({ env: { WIZDECK_MAX_JSON_MB: '1', WIZDECK_AI_API_KEY: SECRET } })
  cleanups.push(() => srv.stop())
  console.log(`  后端 ${srv.url}`)

  console.log('\n— 路由与错误形状 —')
  const notFound = await api(srv.url, '/nope')
  check('未知接口 → 404', notFound.status === 404 && notFound.json.error === 'not-found', `${notFound.status} ${notFound.json.error}`)
  check('404 也是同一种 JSON 形状', notFound.json.ok === false && typeof notFound.json.detail === 'string')

  const wrongMethod = await raw(srv.url, '/api/v1/outlines', { method: 'GET' })
  const wrongBody = await wrongMethod.json()
  check('方法不对 → 405', wrongMethod.status === 405 && wrongBody.error === 'method-not-allowed', `${wrongMethod.status} ${wrongBody.error}`)

  const wrongType = await raw(srv.url, '/api/v1/outlines', {
    method: 'POST',
    headers: { 'Content-Type': 'text/csv' },
    body: 'a,b,c',
  })
  const wrongTypeBody = await wrongType.json()
  check('类型不对 → 415', wrongType.status === 415 && wrongTypeBody.error === 'unsupported-media-type', `${wrongType.status} ${wrongTypeBody.error}`)

  const badJson = await raw(srv.url, '/api/v1/outlines', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{ this is not json',
  })
  check('JSON 坏了 → 400 + bad-json', badJson.status === 400, String(badJson.status))

  /* 1 MB 的 JSON 上限：2 MB 的请求体要被 413 挡在解析之前 */
  const tooBig = await raw(srv.url, '/api/v1/outlines', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ material: { text: 'x'.repeat(2 * 1024 * 1024) } }),
  })
  const tooBigBody = await tooBig.json().catch(() => ({}))
  check('体太大 → 413', tooBig.status === 413 && tooBigBody.error === 'body-too-large', `${tooBig.status} ${tooBigBody.error}`)
  check('413 说清上限', /上限|超过/.test(tooBigBody.detail || ''), tooBigBody.detail)

  /* 流式路由必须在册。
     漏注册时前端只会显示一句「流式规划请求失败（404）」—— 用户既不知道该改
     前端路径还是重启服务。这条路**不会**调模型（入参校验在模型之前），所以
     打一发是安全的。 */
  console.log('\n— 流式路由在册 —')
  const outlineStream = await raw(srv.url, '/api/v1/outlines/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  check('POST /outlines/stream 有这条路由（不是 404）', outlineStream.status === 200, `${outlineStream.status}`)
  check('它回的是事件流', /text\/event-stream/.test(outlineStream.headers.get('content-type') || ''),
    outlineStream.headers.get('content-type') || '(无)')
  const streamBody = await outlineStream.text()
  check('入参不对时用流里的 error 事件说事，不是裸 4xx',
    /"type":"error"/.test(streamBody) && /no-input/.test(streamBody), streamBody.slice(0, 140))
  check('流式与 JSON 两条路对同一份入参给同一个错',
    /no-input/.test(streamBody) && /no-input/.test(String((await api(srv.url, '/outlines', { method: 'POST', body: {} })).json?.error || '')),
    streamBody.slice(0, 140))

  const extract = await raw(srv.url, '/api/v1/materials/extract', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  check('POST /materials/extract 有这条路由（不是 404）', extract.status !== 404, `${extract.status}`)

  console.log('\n— 静态托管与 SPA 回退 —')
  const spaRoute = await raw(srv.url, '/decks/dk_abcdef123456')
  const spaText = await spaRoute.text()
  check('前端路由（/decks/…）回退到 index.html', spaRoute.status === 200 && /<html/i.test(spaText), String(spaRoute.status))
  const apiMiss = await api(srv.url, '/decks/dk_abcdef123456')
  check('同名 API 路径仍然是 404 JSON（不被 SPA 回退吃掉）',
    apiMiss.status === 404 && apiMiss.json && apiMiss.json.ok === false && /deck-not-found|not-found/.test(apiMiss.json.error || ''),
    `${apiMiss.status} ${JSON.stringify(apiMiss.json).slice(0, 120)}`)

  const health = await (await fetch(`${srv.url}/api/v1/health`)).json()
  check('健康检查里没有密钥', !JSON.stringify(health).includes(SECRET))
  check('健康检查报出「转换器可用」', health.convert.ok === true)
  check('健康检查报出请求上限', health.limits.jsonBytes === 1024 * 1024, String(health.limits.jsonBytes))

  console.log('\n— 课件仓库：隔离与分页 —')
  const mk = (title) => api(srv.url, '/decks', {
    method: 'POST',
    body: {
      doc: {
        format: 'wizdeck/slides', version: 1, docId: `d-${title}`, title,
        size: { width: 1280, height: 720 },
        theme: { background: '#fff', color: '#000', accent: '#2F80ED', fontFamily: 'Inter' },
        assets: {}, fonts: null,
        slides: [{ id: 's1', name: 'p', background: '#fff', transition: 'none', notes: '', elements: [] }],
      },
    },
  })
  const a = await mk('甲')
  const b = await mk('乙')
  check('两份课件各自有 id', a.json.id !== b.json.id && a.status === 200 && b.status === 200, `${a.json.id} / ${b.json.id}`)
  const listA = await api(srv.url, '/decks?limit=1&offset=0')
  const listB = await api(srv.url, '/decks?limit=1&offset=1')
  check('分页 limit=1 只回一条', listA.json.items.length === 1, String(listA.json.items.length))
  check('分页 offset 换了一条', listB.json.items.length === 1 && listB.json.items[0].id !== listA.json.items[0].id,
    `${listA.json.items[0].id} / ${listB.json.items[0].id}`)
  check('总数两份', listA.json.total === 2, String(listA.json.total))
  const putA = await api(srv.url, `/decks/${a.json.id}`, { method: 'PUT', body: { title: '甲（改过）' } })
  check('改一份不影响另一份', putA.status === 200
    && (await api(srv.url, `/decks/${b.json.id}`)).json.deck.title === '乙')

  /* ── 2. 令牌与 CORS ───────────────────────────────────────────────── */
  console.log('\n— 令牌模式 —')
  const guarded = await startServer({
    env: { WIZDECK_API_TOKEN: 'tok_abc123', WIZDECK_CORS_ORIGINS: 'https://teacher.example.com' },
  })
  cleanups.push(() => guarded.stop())
  const noToken = await raw(guarded.url, '/api/v1/health')
  const noTokenBody = await noToken.json()
  check('没有令牌 → 401', noToken.status === 401 && noTokenBody.error === 'unauthorized', `${noToken.status}`)
  check('401 说清怎么带令牌', /Bearer/.test(noTokenBody.detail || ''), noTokenBody.detail)
  const withToken = await raw(guarded.url, '/api/v1/health', { headers: { Authorization: 'Bearer tok_abc123' } })
  check('带上令牌 → 200', withToken.status === 200, String(withToken.status))
  const wrongToken = await raw(guarded.url, '/api/v1/health', { headers: { Authorization: 'Bearer tok_wrong' } })
  check('令牌不对 → 401', wrongToken.status === 401)
  const headerToken = await raw(guarded.url, '/api/v1/decks', { headers: { 'X-WizDeck-Token': 'tok_abc123' } })
  check('也接受 X-WizDeck-Token 头', headerToken.status === 200, String(headerToken.status))

  const allowed = await raw(guarded.url, '/api/v1/health', {
    headers: { Authorization: 'Bearer tok_abc123', Origin: 'https://teacher.example.com' },
  })
  check('白名单来源拿到 CORS 头', allowed.headers.get('access-control-allow-origin') === 'https://teacher.example.com',
    allowed.headers.get('access-control-allow-origin') || '(无)')
  const foreign = await raw(guarded.url, '/api/v1/health', {
    headers: { Authorization: 'Bearer tok_abc123', Origin: 'https://evil.example.com' },
  })
  check('非白名单来源没有 CORS 头', !foreign.headers.get('access-control-allow-origin'))
  const preflight = await raw(guarded.url, '/api/v1/decks', {
    method: 'OPTIONS',
    headers: { Origin: 'https://teacher.example.com', 'Access-Control-Request-Method': 'POST' },
  })
  check('预检返回 204 且带方法列表', preflight.status === 204 && /POST/.test(preflight.headers.get('access-control-allow-methods') || ''),
    `${preflight.status} ${preflight.headers.get('access-control-allow-methods')}`)

  console.log('')
  if (failures.length) {
    console.log(`✗ ${pass} 通过, ${failures.length} 失败`)
    for (const f of failures) console.log(`  - ${f}`)
    process.exitCode = 1
  } else {
    console.log(`全部 ${pass} 项通过`)
  }
} finally {
  for (const fn of cleanups.reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
}
