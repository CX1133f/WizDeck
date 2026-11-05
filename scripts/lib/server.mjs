#!/usr/bin/env node
/* ============================================================================
   scripts/lib/server.mjs — 测试用：起一台真的 WizDeck 后端
   ----------------------------------------------------------------------------
   回归脚本不再假设「后台已经跑着点什么」。每套自己拉一台：

       const srv = await startServer({ dataDir, env: { WIZDECK_AI_… } })
       … 用 srv.url 发请求 …
       await srv.stop()

   端口用 0（系统分配），所以两套并行跑不会撞。数据目录默认是临时目录，
   进程退出时删掉 —— 测试不在仓库里留课件。
   ========================================================================== */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 健康检查等到就绪的上限；冷启动要打 esbuild 包，给足时间。 */
const READY_TIMEOUT_MS = 45_000

export function tempDir(prefix = 'wizdeck-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/**
 * 起一台服务。
 * @param {{ dataDir?: string, env?: Record<string,string>, quiet?: boolean, args?: string[] }} opts
 * @returns {Promise<{ url: string, port: number, dataDir: string, stop: () => Promise<void>, logs: () => string }>}
 */
export async function startServer(opts = {}) {
  const dataDir = opts.dataDir || tempDir()
  const env = {
    ...process.env,
    WIZDECK_PORT: '0',
    WIZDECK_HOST: '127.0.0.1',
    WIZDECK_DATA_DIR: dataDir,
    /* 每请求一行日志在测试里只是噪声；真正要看的错误日志仍然会打出来。 */
    WIZDECK_QUIET: '1',
    ...(opts.env || {}),
  }
  /* 测试永远不读开发机的真实模型配置：调用方要测模型就必须显式给。 */
  for (const k of ['WIZDECK_AI_BASE_URL', 'WIZDECK_AI_API_KEY', 'WIZDECK_AI_MODEL', 'WIZDECK_AI_DESIGN_MODEL', 'WIZDECK_API_TOKEN']) {
    if (!(opts.env && k in opts.env)) delete env[k]
  }

  const proc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs'), ...(opts.args || [])], {
    cwd: ROOT,
    env,
    /* pipeStdin：测「服务排空在途请求再退出」那条路时要往 stdin 写一行命令。 */
    stdio: [opts.pipeStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let out = ''
  proc.stdout.on('data', (d) => { out += d.toString('utf8') })
  proc.stderr.on('data', (d) => { out += d.toString('utf8') })

  const started = Date.now()
  let port = 0
  while (Date.now() - started < READY_TIMEOUT_MS) {
    if (proc.exitCode !== null) {
      throw new Error(`服务提前退出（code ${proc.exitCode}）：\n${out}`)
    }
    const m = /→ http:\/\/127\.0\.0\.1:(\d+)\//.exec(out)
    if (m) { port = Number(m[1]); break }
    /* 入口先打印 URL 再进事件循环，所以看到这一行时监听已经起来了。 */
    await new Promise((r) => setTimeout(r, 60))
  }
  if (!port) {
    proc.kill()
    throw new Error(`服务在 ${READY_TIMEOUT_MS}ms 内没有起来：\n${out}`)
  }

  const url = `http://127.0.0.1:${port}`
  /* 健康检查再确认一次：端口有了不等于转换器/路由就绪。 */
  const deadline = Date.now() + 20_000
  for (;;) {
    try {
      const res = await fetch(`${url}/api/v1/health?convert=0`)
      /* 令牌模式下健康检查也会 401 —— 那也证明服务已经起来了。只看它有没有
         在 5xx 上：5xx 说明进程活着但坏了。 */
      if (res.status < 500) break
    } catch { /* 还没起 */ }
    if (Date.now() > deadline) throw new Error(`/api/v1/health 不通：\n${out}`)
    await new Promise((r) => setTimeout(r, 80))
  }

  return {
    url,
    port,
    dataDir,
    /** 子进程 pid：要「当场硬杀」时用（测连接被掐断时的表现）。 */
    pid: proc.pid,
    /** 往服务发一行命令（'restart\n' = 排空在途请求后退出）。pipeStdin 才有。 */
    stdin: opts.pipeStdin ? proc.stdin : null,
    logs: () => out,
    stop: async () => {
      if (proc.exitCode === null) {
        proc.kill()
        await new Promise((r) => {
          proc.once('exit', r)
          setTimeout(r, 3000)
        })
      }
      /* Windows 上「杀掉仍持有 stdio 管道的子进程后立刻退出」会间歇性撞上
         libuv 的句柄断言（打印全绿、退出码却是崩溃码）。把管道也放掉。 */
      try { proc.stdout?.destroy() } catch { /* ignore */ }
      try { proc.stderr?.destroy() } catch { /* ignore */ }
      try { proc.unref() } catch { /* ignore */ }
      if (!opts.keepData) fs.rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

/** 一次性 JSON 请求，失败时把服务端那句 detail 带出来（断言好写）。 */
export async function api(url, pathname, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${url}/api/v1${pathname}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* binary or empty */ }
  return { status: res.status, json, text, headers: res.headers }
}
