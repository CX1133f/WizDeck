#!/usr/bin/env node
/* ============================================================================
   scripts/lib/cdp.mjs — 无头 Chrome + 一层薄 CDP（验收脚本共用）
   ----------------------------------------------------------------------------
   为什么要自己连 CDP 而不是装 Playwright：这个仓库的回归只做两件事 —— 打开
   一个页面、在页面里跑一段表达式、读回结果。为此多装一个浏览器自动化框架
   （以及它自带的那份浏览器）不值得，而 Chrome 已经在开发机和 CI 的镜像里。

   **Chrome 在哪**（改过一版）：以前默认路径写死成
   `C:\Program Files\Google\Chrome\Application\chrome.exe`，非 Windows 或非默认
   安装的机器直接挂。现在按 WD_CHROME → 各平台常见安装位置 → PATH 上的
   chrome/chromium 依次找，找到就用，找不到给一句能照着做的话。
   ========================================================================== */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

/** 找 Chrome/Chromium/Edge。返回可执行文件路径，找不到返回 ''。 */
export function findChrome() {
  if (process.env.WD_CHROME) {
    return fs.existsSync(process.env.WD_CHROME) ? process.env.WD_CHROME : ''
  }
  const candidates = []
  if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const local = process.env.LOCALAPPDATA || ''
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    )
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    )
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium')
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c
  }
  /* PATH 上的命令名给了，就直接用（spawn 会自己找）。 */
  const probe = process.platform === 'win32' ? 'where' : 'which'
  for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'chrome']) {
    const r = spawnSync(probe, [name], { encoding: 'utf8' })
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().split(/\r?\n/)[0]
  }
  return ''
}

/**
 * 起一个无头 Chrome 并连上第一个页面。
 * @returns {Promise<{ evaluate: (expr: string) => Promise<any>, navigate: (url: string) => Promise<void>,
 *   send: Function, consoleErrors: string[], close: () => void, chromePath: string }>}
 */
export async function launchCdp(opts = {}) {
  const chromePath = opts.chrome || findChrome()
  if (!chromePath) {
    throw new Error('找不到 Chrome：设 WD_CHROME 指向可执行文件，或装一个 Chrome/Chromium/Edge')
  }
  const width = opts.width || 1600
  const height = opts.height || 950
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wizdeck-cdp-'))
  /* 端口 0 会由 Chrome 自己挑；但 /json/list 得先知道端口，所以这里挑一个
     不常用的高位端口，撞上了就换。 */
  const basePort = Number(opts.port) || 9222 + Math.floor(Math.random() * 500)
  let proc = null
  let wsUrl = ''

  for (let attempt = 0; attempt < 8 && !wsUrl; attempt++) {
    const port = basePort + attempt
    proc = spawn(chromePath, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--disable-background-networking',
      `--remote-debugging-port=${port}`, `--user-data-dir=${userDir}`,
      `--window-size=${width},${height}`,
      'about:blank',
    ], { stdio: 'ignore' })
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
        if (page) { wsUrl = page.webSocketDebuggerUrl; break }
      } catch { /* 还没起来 */ }
      await new Promise((r) => setTimeout(r, 150))
    }
    if (!wsUrl) {
      try { proc.kill() } catch { /* ignore */ }
    }
  }
  if (!wsUrl) {
    fs.rmSync(userDir, { recursive: true, force: true })
    throw new Error('Chrome 没有起来（CDP 端口都试过了）')
  }

  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', () => rej(new Error('CDP 连不上')), { once: true })
  })

  let msgId = 0
  const pending = new Map()
  const consoleErrors = []
  /* 浏览器弹出的原生对话框（beforeunload 的「离开此网站？」、alert…）。
     不处理它，页面就会被这个框卡住：Page.navigate 迟迟不返回，测试最后
     报成一句莫名其妙的「CDP 超时」。应用里那份 beforeunload 是给真人看的，
     测试里直接接受掉。 */
  const dialogs = []
  /* 导航完成的通知：navigate() 要等到 load 事件再继续，否则紧接着的
     Runtime.evaluate 可能落在**上一个**执行上下文里 —— 那个上下文被销毁后
     调用永远不会回来，最后表现为一条 120 秒的 CDP 超时。 */
  const loadWaiters = []
  let closed = false
  ws.addEventListener('message', (ev) => {
    let m
    try { m = JSON.parse(ev.data) } catch { return }
    if (m.id !== undefined) {
      const p = pending.get(m.id)
      if (!p) return
      pending.delete(m.id)
      clearTimeout(p.timer)
      m.error ? p.rej(new Error(m.error.message)) : p.res(m.result)
      return
    }
    if (m.method === 'Page.loadEventFired') {
      const w = loadWaiters.shift()
      if (w) w()
      return
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      consoleErrors.push((m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '))
    }
    if (m.method === 'Page.javascriptDialogOpening') {
      dialogs.push(m.params)
      send('Page.handleJavaScriptDialog', { accept: true }).catch(() => { /* 关掉了就算了 */ })
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails || {}
      consoleErrors.push((d.exception && d.exception.description) || d.text || 'unknown')
    }
  })
  const send = (method, params = {}, timeoutMs = 120_000) => {
    const id = ++msgId
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        if (!pending.has(id)) return
        pending.delete(id)
        rej(new Error(`CDP 超时：${method}`))
      }, timeoutMs)
      pending.set(id, { res, rej, timer })
      if (closed) {
        clearTimeout(timer)
        pending.delete(id)
        rej(new Error('CDP 已关闭'))
        return
      }
      ws.send(JSON.stringify({ id, method, params }))
    })
  }
  const evaluate = async (expr, timeoutMs = 120_000) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, timeoutMs)
    if (r.exceptionDetails) throw new Error(`页面异常：${JSON.stringify(r.exceptionDetails).slice(0, 300)}`)
    return r.result.value
  }
  const navigate = async (url) => {
    /* 先挂上 load 的等待，再发导航：load 事件可能比 send 的响应更早到。 */
    const loaded = new Promise((resolve) => {
      loadWaiters.push(resolve)
      setTimeout(resolve, 15_000)
    })
    await send('Page.navigate', { url }, 30_000)
    await loaded
  }

  await send('Runtime.enable')
  await send('Page.enable')
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })

  const close = () => {
    closed = true
    /* 还挂着的调用一律放掉：不然它们的超时定时器会在进程退出前一刻 reject，
       变成一条没人处理的 rejection（进程以非零码结束，看起来像产品坏了）。 */
    for (const [, p] of pending) {
      clearTimeout(p.timer)
      try { p.res(undefined) } catch { /* ignore */ }
    }
    pending.clear()
    try { ws.close() } catch { /* ignore */ }
    try { proc.kill() } catch { /* ignore */ }
    try { fs.rmSync(userDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  return { send, evaluate, navigate, consoleErrors, dialogs, close, chromePath }
}

/** 在页面里轮询一个条件，直到为真或超时。 */
export async function waitFor(evaluate, expr, timeoutMs = 30_000) {
  return evaluate(`(async () => {
    const end = Date.now() + ${timeoutMs};
    while (Date.now() < end) {
      try { if (${expr}) return true } catch (e) {}
      await new Promise((r) => setTimeout(r, 120));
    }
    return false;
  })()`)
}
