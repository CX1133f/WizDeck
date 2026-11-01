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

async function shutdown(signal) {
  console.log(`\n收到 ${signal}，正在退出…`)
  server.close()
  await app.close().catch(() => {})
  process.exit(0)
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
