#!/usr/bin/env node
/* ============================================================================
   server/index.mjs — 启动入口
   ----------------------------------------------------------------------------
       node server/index.mjs                 # 127.0.0.1:4177
       WIZDECK_PORT=8080 node server/index.mjs
       npm start

   三项能力各自独立，缺一样不影响另两样：
     · 前端 / 渲染      —— 静态托管 slides/dist-web（没有就退回单文件外壳）
     · 生成             —— 需要 WIZDECK_AI_* 三项；没配时 /api/v1/health 会说缺什么
     · PPTX 导入导出    —— 零依赖转换器；高保真那条额外需要 Python

   退出：SIGINT / SIGTERM 先停监听，再清临时打包产物。
   ========================================================================== */
import { createApp } from './app.mjs'

const app = await createApp()

let listening
try {
  listening = await app.listen()
} catch (err) {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`端口 ${app.config.port} 已被占用 —— 换一个：WIZDECK_PORT=4180 node server/index.mjs`)
  } else {
    console.error(`启动失败：${err && err.message ? err.message : err}`)
  }
  process.exit(1)
}

const { server, url } = listening
const health = app.pipeline.info()
console.log(`WizDeck 服务 → ${url}/`)
console.log(`  API       : ${url}/api/v1  (健康检查 ${url}/api/v1/health)`)
console.log(`  前端      : ${app.config.staticDir}`)
console.log(`  单文件外壳: ${app.config.shellFile}`)
console.log(`  课件仓库  : ${app.config.dataDir}  (${app.store.kind})`)
console.log(`  模型      : ${health.ok ? `${health.model} @ ${health.host}` : `未配置 —— ${health.reason}`}`)
console.log('  Ctrl+C 退出')

/**
 * 优雅退出：**等在途请求做完**再走。
 *
 * 为什么必须等：这一条服务有几条**几分钟的长请求** —— 第 1 阶段规划要跑好几
 * 分钟（推理模型先「想」再写整份计划），第 2 阶段逐页写版面更久。而
 * `server.close()` 只是「不再接新的」，在途的连接还开着；紧接着的
 * `process.exit(0)` 会**当场把它们掐断** —— 浏览器那头读流读到一半，拿到的
 * 是 Chromium 的 `TypeError: network error`，界面上只剩一句没头没尾的英文。
 *
 * Node 的 http server 在**所有在途连接都结束**之后才发 'close' 事件，等它就是
 * 「在途请求都做完了」。但要留个上限：万一有连接一直不结束（客户端挂着不走），
 * 不能把进程钉死在那里。
 */
const GRACE_MS = Number(process.env.WIZDECK_SHUTDOWN_GRACE_MS || 15 * 60 * 1000)

let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`\n收到 ${signal}，正在退出…（等在途请求做完，最多 ${Math.round(GRACE_MS / 1000)} 秒）`)
  /* server.close() 只是「不再接新的」，在途的连接还开着；Node 的 http server 在
     **所有在途连接都结束**之后才发 'close' —— 等它就是「在途请求都做完了」。 */
  const drained = new Promise((resolve) => server.once('close', () => resolve(true)))
  try { server.close() } catch { /* 已经关了 */ }
  /* 浏览器的 keep-alive 空连接**不算在途请求** —— 但它会一直撑着那个 'close'
     事件，让退出拖到宽限期结束（页面上开着的应用就会一直占着一条连接）。
     所以先把闲置的连接放掉。 */
  try { server.closeIdleConnections?.() } catch { /* ignore */ }
  const finished = await Promise.race([
    drained,
    new Promise((resolve) => setTimeout(() => resolve(false), GRACE_MS)),
  ])
  if (!finished) {
    console.log('等待超时，还有请求没做完 —— 强制结束')
    try { server.closeAllConnections?.() } catch { /* ignore */ }
  }
  await app.close().catch(() => {})
  process.exit(0)
}process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
/* 开发守护模式（scripts/dev-server.mjs）会往 stdin 写一行 "restart"：
   意思是「把在途请求做完，然后自己退」。Windows 上 `process.kill` 是硬杀
   （SIGTERM 的处理器根本不会跑），所以这条「先排空再退」的通道只能由守护
   显式约定 —— 不能指望信号。 */
if (process.env.WIZDECK_DEV_DRAIN === '1') {
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buf += chunk
    let nl = buf.indexOf('\n')
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line === 'restart') void shutdown('restart')
      nl = buf.indexOf('\n')
    }
  })
  process.stdin.resume()
}
