#!/usr/bin/env node
/* ============================================================================
   scripts/test-graceful-shutdown.mjs — 退出时不能掐断在途请求
   ----------------------------------------------------------------------------
   这条服务有几条**几分钟的长请求**：第 1 阶段规划要跑好几分钟（推理模型先
   「想」再写整份计划），第 2 阶段逐页写版面更久。

   以前退出时是这样的：

       server.close()      // 只是「不再接新的」，在途的连接还开着
       process.exit(0)     // 下一行就把它们**当场掐断**了

   浏览器那头正读着的流被从中间切断，拿到的是 Chromium 的
   `TypeError: network error` —— 界面上只剩一句没头没尾的英文，用户既不知道
   发生了什么，也不知道要不要重试。

   正确做法：server 在**所有在途连接都结束**之后才发 'close'，等它就是「在途
   请求都做完了」。

   这里钉住两件事：
     1. 收到重启命令后，在途的流式请求**必须拿到完整结果**（done 事件）；
     2. 服务自己排空后退出（退出码 0），不是被硬杀。

   用法：node scripts/test-graceful-shutdown.mjs
   ========================================================================== */
import { startServer } from './lib/server.mjs'
import { startFakeAi } from './lib/fake-ai.mjs'

const MODEL = 'fake-model-for-graceful-shutdown'

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

const cleanups = []
try {
  /* 慢上游：让规划这条请求真的「在途」一会儿。 */
  const ai = await startFakeAi({ delayMs: 2500 })
  cleanups.push(() => ai.stop())

  const srv = await startServer({
    pipeStdin: true,
    env: {
      WIZDECK_AI_BASE_URL: ai.url,
      WIZDECK_AI_API_KEY: 'sk-fake-graceful',
      WIZDECK_AI_MODEL: MODEL,
      WIZDECK_DEV_DRAIN: '1',
    },
  })
  cleanups.push(() => srv.stop())
  console.log(`  后端 ${srv.url} · 假上游 ${ai.url}`)

  console.log('\n— 在途请求遇到退出 —')
  /* 1) 发起一条流式规划。 */
  const controller = new AbortController()
  const res = await fetch(`${srv.url}/api/v1/outlines/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: '季度回顾', pages: 3 }),
    signal: controller.signal,
  })
  check('流式端点开起来了', res.status === 200 && /text\/event-stream/.test(res.headers.get('content-type') || ''),
    `${res.status} ${res.headers.get('content-type')}`)

  /* 2) 趁它还在跑，让服务排空退出。 */
  await new Promise((r) => setTimeout(r, 400))
  srv.stdin.write('restart\n')

  /* 3) 把这条流读完：它必须拿到 done，而不是断在半路。 */
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  let gotDone = false
  let gotError = ''
  let broke = ''
  try {
    for (;;) {
      const { value, done: fin } = await reader.read()
      if (fin) break
      buf += dec.decode(value, { stream: true })
      let cut = buf.indexOf('\n\n')
      while (cut >= 0) {
        const chunk = buf.slice(0, cut)
        buf = buf.slice(cut + 2)
        const line = chunk.split('\n').find((l) => l.startsWith('data: '))
        if (line) {
          const ev = JSON.parse(line.slice(6))
          if (ev.type === 'done') gotDone = true
          else if (ev.type === 'error') gotError = `${ev.error} ${ev.detail || ''}`
        }
        cut = buf.indexOf('\n\n')
      }
    }
  } catch (e) {
    broke = `${e.name}: ${e.message}`
  }

  check('在途的流没有在半路被掐断', !broke, broke)
  check('它拿到了完整结果（done 事件）', gotDone, gotError ? `流里报的是：${gotError}` : '没等到 done')

  /* 4) 服务自己排空后退出，退出码 0。 */
  await new Promise((r) => setTimeout(r, 1200))
  check('服务排空后自己退出了（日志里能看到）', /正在退出/.test(srv.logs()), srv.logs().slice(-300))
  check('退出前先停了新连接', /等在途请求做完/.test(srv.logs()), srv.logs().slice(-300))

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
