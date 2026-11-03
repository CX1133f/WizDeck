#!/usr/bin/env node
/* ============================================================================
   scripts/dev-server.mjs — 开发用的后端守护：源码变了就重起，但不掐断在途请求
   ----------------------------------------------------------------------------
   为什么不用 `node --watch`：

     ① 它按**模块图**判断要不要重启。运行期生成的文件也在模块图里 —— 转换器的
        打包产物（data/.tmp/convert-bundle-*.mjs）是**动态 import** 进来的，等于
        把自己变成了被监视的对象；生成物一有变动就重启。
     ② 它一重启就把旧进程**当场掐死**。Windows 上 `process.kill` 是硬杀，SIGTERM
        的处理器根本不会跑 —— 于是在途的那条几分钟长请求（规划、逐页写版面）
        被从中间切断。浏览器那头读流读到一半，拿到的是 Chromium 的
        `TypeError: network error`，界面上只剩一句没头没尾的英文。

   还有一个更要紧的：**重启时机由不得人**。这一条服务的规划要跑 3~4 分钟，
   `--watch` 随时可能在你正等结果时把连接掐了 —— 那是随机故障，比「改完代码要
   手动重启」难查得多。

   这里改成自己盯：

     · 只看**源码目录**（server/ 与 convert/src/）。生成物（data/、tmp/）与
       前端产物一概不看 —— 所以运行期写文件不会再触发重启。
     · 重启前先**排空**：守护往子进程 stdin 写一行 "restart"，服务把在途请求
       做完再自己退出，守护再起一个新的。于是「改完代码自动生效」与「不掐断
       在途请求」两件事同时成立。

   用法：npm run dev:server
   ========================================================================== */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 只盯源码。写进这些目录的东西是「代码」，别的都不是。 */
const WATCH_DIRS = [
  path.join(ROOT, 'server'),
  path.join(ROOT, 'convert', 'src'),
]

/** 连续改动合并成一次重启（编辑器保存一次常常触发好几个事件）。 */
const DEBOUNCE_MS = 400

/** 排空的最长等待：比服务端自己的宽限期再多留一点，超时才强杀。 */
const DRAIN_TIMEOUT_MS = Number(process.env.WIZDECK_SHUTDOWN_GRACE_MS || 15 * 60 * 1000) + 30_000

const childArgs = [path.join(ROOT, 'server', 'index.mjs')]

/** @type {import('node:child_process').ChildProcess | null} */
let child = null
/** 正在等子进程排空退出 */
let draining = false
let debounce = null

function log(line) {
  console.log(`[dev] ${line}`)
}

function start() {
  const proc = spawn(process.execPath, childArgs, {
    cwd: ROOT,
    stdio: ['pipe', 'inherit', 'inherit'],
    env: { ...process.env, WIZDECK_DEV_DRAIN: '1' },
    windowsHide: true,
  })
  child = proc

  proc.on('exit', (code, signal) => {
    if (child === proc) child = null
    if (draining) {
      draining = false
      log('在途请求已做完，服务已退出 —— 起一个新的')
      setTimeout(start, 150)
      return
    }
    /* 不是我们要求停的 —— 多半是崩了。这种就别自动拉起来了：语法错之类会
       变成无限重启刷屏，安静地报出来更好查。 */
    log(`服务退出了（code=${code}${signal ? ` signal=${signal}` : ''}）—— 改好代码后重新跑 npm run dev:server`)
    process.exitCode = code || 0
  })

  proc.on('error', (err) => { log(`起不来：${err.message}`) })
}

function requestRestart(reason) {
  if (!child) { start(); return }
  if (draining) return
  draining = true
  log(`${reason} —— 让服务把在途请求做完再重启（最多等 ${Math.round(DRAIN_TIMEOUT_MS / 1000)} 秒）`)
  try {
    child.stdin.write('restart\n')
  } catch {
    try { child.kill() } catch { /* ignore */ }
  }
  const timer = setTimeout(() => {
    if (!draining || !child) return
    log('排空超时，强制结束')
    draining = false
    try { child.kill() } catch { /* ignore */ }
  }, DRAIN_TIMEOUT_MS)
  if (typeof timer.unref === 'function') timer.unref()
  child.once('exit', () => clearTimeout(timer))
}

/* ── 盯源码 ───────────────────────────────────────────────────────────── */
/**
 * 每个被盯文件的「上次见到的样子」（mtime + 大小）。
 *
 * 为什么不能只看事件：Windows 上 `fs.watch(dir, {recursive:true})` 偶尔会报
 * **并没有真变**的文件（尤其目录里文件多的时候）。照着事件就重启，会出现
 * 「什么都没改，服务却重启了」——而重启会打断在途请求。
 * 所以：事件只是线索，**mtime 真的变了**才动手。
 */
const seen = new Map()

function stampOf(file) {
  try {
    const st = fs.statSync(file)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return 'gone'
  }
}

/** 先把整棵树记一遍，免得第一次事件全是「首次见到」。 */
function seed(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) { seed(full); continue }
    seen.set(full, stampOf(full))
  }
}
for (const dir of WATCH_DIRS) if (fs.existsSync(dir)) seed(dir)

let watching = 0
for (const dir of WATCH_DIRS) {
  if (!fs.existsSync(dir)) continue
  try {
    fs.watch(dir, { recursive: true }, (_evt, name) => {
      if (!name) return
      const full = path.join(dir, String(name))
      /* 只认源码后缀：编辑器 sometimes 会写 .swp、~ 备份之类。 */
      if (!/\.(mjs|js|ts|json)$/.test(full)) return
      const now = stampOf(full)
      const before = seen.get(full)
      if (before === now) return          // 报错了，不是真变了
      seen.set(full, now)
      if (debounce) clearTimeout(debounce)
      debounce = setTimeout(() => {
        debounce = null
        requestRestart(`源码有改动（${path.relative(ROOT, full)}）`)
      }, DEBOUNCE_MS)
    })
    watching++
  } catch (err) {
    log(`盯不了 ${path.relative(ROOT, dir)}：${err.message}`)
  }
}

log(`守护已就绪，盯着 ${watching} 个源码目录：${WATCH_DIRS.map((d) => path.relative(ROOT, d)).join('、')}`)
log('改完代码自动生效；在途的请求会先做完再重启（不会把连接掐断）')
start()

/* 守护自己被关掉时，别把子进程留在半截。 */
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (child) { try { child.stdin.write('restart\n') } catch { /* ignore */ } }
    setTimeout(() => { try { child?.kill() } catch { /* ignore */ }; process.exit(0) }, 1500)
  })
}
