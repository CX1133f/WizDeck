#!/usr/bin/env node
/* ============================================================================
   scripts/test-stream-broken-ui.mjs — 流读到一半断了，界面必须说人话
   ----------------------------------------------------------------------------
   用户报过的原话就是界面上冒出来的 **network error** —— 那是 Chromium 的原生
   报错（`TypeError: network error`），被直接透传到了界面上：既没有中文，也
   没说清发生了什么、该不该重试。

   这一套复现那一幕：规划跑到一半，**服务被硬杀**，连接在半路断掉。然后断言
   界面上给的是一句能照着做的话。

   注意这里刻意用「硬杀」：Windows 上 `process.kill` 是 TerminateProcess，
   SIGTERM 的处理器根本不跑 —— 所以这个故障不是「优雅退出能避免的」，必须由
   前端自己扛住并说清楚。

   用法：node scripts/test-stream-broken-ui.mjs
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'
import { startServer, ROOT } from './lib/server.mjs'
import { startFakeAi } from './lib/fake-ai.mjs'
import { launchCdp, waitFor } from './lib/cdp.mjs'

const SPA = path.join(ROOT, 'slides', 'dist-web', 'index.html')
if (!fs.existsSync(SPA)) {
  console.error(`没有构建好的前端：${SPA}\n先跑 npm run build:web`)
  process.exit(1)
}

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

const MATERIAL = '第三季度复盘：交付周期从 6 周压到 4 周；次月留存 55%→61%。'.repeat(4)

/** 在 Node 侧轮询一个条件（cdp.waitFor 只能在页面里求值，用不了这个）。 */
async function until(fn, timeoutMs = 30_000, step = 200) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, step))
  }
  return false
}

/**
 * 跑一幕：配好模型、填材料、点生成，然后在指定时机把服务硬杀。
 * @param {'dead-first'|'midstream'} when 'dead-first' = 点之前服务就没了（连不上）；
 *                                'midstream' = 流已经开起来了才杀（用户遇到的那一幕）
 * @returns {Promise<{msg: string, running: boolean}>}
 */
async function runCase(when) {
  const ai = await startFakeAi({ delayMs: 30_000 })
  const srv = await startServer()
  const cdp = await launchCdp({ width: 1600, height: 1000 })
  const local = [() => ai.stop(), () => srv.stop(), async () => cdp.close()]

  try {
    await cdp.navigate(`${srv.url}/`)
    await waitFor(cdp.evaluate, `!!document.querySelector('.wd-gen-go')`, 30_000)
    await cdp.evaluate(`(() => { document.querySelector('.wd-gen-config').click(); return true })()`)
    await waitFor(cdp.evaluate, `!!document.querySelector('.ed-aisettings')`, 10_000)
    await cdp.evaluate(`(() => {
      const set = (sel, v) => { const el = document.querySelector(sel); if (el) el.value = v; };
      set('.ai-base', ${JSON.stringify(ai.url)});
      set('.ai-model', 'mock-model');
      set('.ai-key', 'sk-ui-fixture');
      document.querySelector('.ai-save').click();
      return true;
    })()`)
    await waitFor(cdp.evaluate, `!document.querySelector('.ed-aisettings')`, 20_000)

    await cdp.evaluate(`(() => {
      const el = document.querySelector('.gen-material');
      if (!el) return false;
      el.value = ${JSON.stringify(MATERIAL)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`)

    if (when === 'dead-first') {
      /* 服务先没了，页面还在 —— 这是「点生成时服务已经不在」的那一幕。 */
      try { process.kill(srv.pid, 'SIGKILL') } catch { /* 已经死了 */ }
      await new Promise((r) => setTimeout(r, 800))
    }

    await cdp.evaluate(`(() => { document.querySelector('.wd-gen-go').click(); return true })()`)
    const started = await waitFor(cdp.evaluate, `/正在总结材料/.test((document.querySelector('.wd-gen-go')||{}).textContent||'')`, 20_000)

    if (when === 'midstream') {
      /* 等服务端真的去调模型了 —— 那时响应头早就发出去了，流已经开着，
         上游还在磨蹭（delayMs 30 秒），正是下手的好时机。 */
      const called = await until(() => ai.calls.length > 0, 90_000)
      if (!called) throw new Error(`假上游一直没被调到（calls=${ai.calls.length}）`)
      await new Promise((r) => setTimeout(r, 500))
      /* 硬杀：Windows 上 process.kill 是 TerminateProcess，SIGTERM 的处理器
         根本不跑 —— 这一幕不是「优雅退出能避免的」。 */
      try { process.kill(srv.pid, 'SIGKILL') } catch { /* 已经死了 */ }
    }

    const shown = await waitFor(cdp.evaluate, `((document.querySelector('.ed-generr')||{}).textContent||'').trim().length > 0`, 30_000)
    if (!shown) throw new Error('界面上没有出现失败提示')
    const msg = await cdp.evaluate(`((document.querySelector('.ed-generr')||{}).textContent||'').trim()`)
    return { msg, running: started }
  } finally {
    for (const fn of local.reverse()) {
      try { await fn() } catch { /* ignore */ }
    }
  }
}

const cleanups = []
try {
  console.log('\n— 幕一：点生成时服务已经不在了 —')
  const before = await runCase('dead-first')
  console.log(`  界面上的提示：${before.msg}`)
  check('不是浏览器那句英文的 Failed to fetch', !/Failed to fetch/i.test(before.msg), before.msg)
  check('也不是别的英文原样透传', !/TypeError|NetworkError|Load failed/i.test(before.msg), before.msg)
  check('说的是「连不上服务端」这件事', /连不上/.test(before.msg), before.msg)
  check('给了下一步（重试 / 看服务端 / 起服务）', /重试|服务端|dev:server/.test(before.msg), before.msg)
  check('是中文提示', /[一-龥]/.test(before.msg), before.msg)

  console.log('\n— 幕二：流已经开起来了，中途被掐断（用户遇到的那一幕）—')
  const mid = await runCase('midstream')
  console.log(`  界面上的提示：${mid.msg}`)
  check('不是浏览器那句英文的 network error', !/network error/i.test(mid.msg), mid.msg)
  check('也不是别的英文原样透传', !/TypeError|Failed to fetch|Load failed/i.test(mid.msg), mid.msg)
  check('说的是「连接断了」这件事', /连接|断了|断开/.test(mid.msg), mid.msg)
  check('给了下一步（重试 / 看服务端）', /重试|服务端|日志/.test(mid.msg), mid.msg)
  check('是中文提示', /[一-龥]/.test(mid.msg), mid.msg)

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
