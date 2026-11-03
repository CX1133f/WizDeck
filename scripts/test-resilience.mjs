#!/usr/bin/env node
/* ============================================================================
   scripts/test-resilience.mjs — 单页失败不再拖垮整稿（P0.1 / P0.2）
   ----------------------------------------------------------------------------
   两条都是真实跑里踩到的：
     · 网关抖一次 `fetch failed` → 那一页 300 秒的产出直接作废；
     · 有一页没出来 → §IX 的 roster 与 svg_output/ 数量不符 → 上游终检判空洞
       → **整稿**回落到宿主编译器，还原度全丢。

   用法：node scripts/test-resilience.mjs
   ========================================================================= */
import { startServer } from './lib/server.mjs'
import { startFakeAi, svgReply } from './lib/fake-ai.mjs'

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

const MODEL = 'fake-model-for-resilience'
const cleanups = []
const post = async (url, body) => {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  return { status: r.status, json: await r.json().catch(() => null) }
}

try {
  /* ── 1. 传输抖动：第一次 503，重试后应该照样出稿 ───────────────────── */
  console.log('\n— 上游抖动一次（503）不该让请求失败 —')
  const ai1 = await startFakeAi({ mode: 'flaky', flakyFails: 1 })
  cleanups.push(() => ai1.stop())
  const srv1 = await startServer({ env: {
    WIZDECK_AI_BASE_URL: ai1.url, WIZDECK_AI_API_KEY: 'sk-fake-flaky', WIZDECK_AI_MODEL: MODEL,
  } })
  cleanups.push(() => srv1.stop())

  const t0 = Date.now()
  const o1 = await post(`${srv1.url}/api/v1/outlines`, { topic: '季度回顾', pages: 5 })
  check('抖动后规划请求仍然 200', o1.status === 200, `${o1.status} ${JSON.stringify(o1.json && o1.json.error)}`)
  check('确实发生了重试（上游被调了两次）', ai1.calls.length >= 2, `calls=${ai1.calls.length}`)
  check('重试之间退避过（≥2 秒）', Date.now() - t0 >= 2000, `${Date.now() - t0}ms`)

  /* ── 2. 某一页画坏了：roster 重排，整稿仍走上游导出 ────────────────── */
  console.log('\n— 一页画坏时按实际产物重排 roster —')
  const health = await (await fetch(`${srv1.url}/api/v1/health`)).json()
  if (!health.python || !health.python.ok) {
    console.log('  · 这台机器没有 Python 编译器，跳过上游导出段的验证')
  } else {
    const ai2 = await startFakeAi({
      /* 让**某一页**每次都交回一份不是 SVG 的东西（按页标题认，不按调用次数 ——
         一页有两次尝试）。该页两次都不过 → 被跳过 → roster 与文件都要跟着重排。 */
      svg: (system, user) => (/页标题：三件做完的事/.test(user) ? '这一页模型没画出来' : svgReply(system, user)),
    })
    cleanups.push(() => ai2.stop())
    const srv2 = await startServer({ env: {
      WIZDECK_AI_BASE_URL: ai2.url, WIZDECK_AI_API_KEY: 'sk-fake-roster', WIZDECK_AI_MODEL: MODEL,
    } })
    cleanups.push(() => srv2.stop())

    const outline = (await post(`${srv2.url}/api/v1/outlines`, { topic: '季度回顾', pages: 5 })).json
    const pages = outline.outline
    const res = await post(`${srv2.url}/api/v1/decks/design`, {
      outline: pages, topic: '季度回顾', title: outline.title, summary: outline.summary,
      keyPoints: outline.keyPoints, plan: outline.plan, size: { width: 1920, height: 1080 },
    })
    const d = (res.json && res.json.designed) || {}
    check('设计路线仍返回 200', res.status === 200, `${res.status} ${JSON.stringify(res.json && res.json.error)}`)
    check('确实有一页被跳过', Array.isArray(d.skipped) && d.skipped.length === 1,
      JSON.stringify(d.skipped || []).slice(0, 200))
    check('产物页数 = 大纲页数 - 1', d.slides === pages.length - 1, `${d.slides} vs ${pages.length}`)
    check('走的仍是上游 ppt-master 路线（没掉回宿主编译器）', d.route && d.route.mode === 'ppt-master',
      JSON.stringify(d.route || {}))
    check('roster 按实际产物重排过', d.route && d.route.rosterRepaired
      && d.route.rosterRepaired.from === pages.length && d.route.rosterRepaired.to === pages.length - 1,
      JSON.stringify((d.route || {}).rosterRepaired))
    check('上游终检没有错误（重排生效）', d.route && !(d.route.gateErrors || []).length,
      JSON.stringify((d.route || {}).gateErrors || []).slice(0, 300))
    check('导出由上游 svg_to_pptx 完成', !!(d.route && d.route.exportFile), String(d.route && d.route.exportFile))
    check('warnings 说清了几页没过', /未通过编译前校验/.test((res.json.warnings || []).join('\n')),
      (res.json.warnings || []).join(' / '))
  }

} finally {
  for (const fn of cleanups.reverse()) { try { await fn() } catch { /* ignore */ } }
}

console.log(`\n通过 ${pass}  失败 ${failures.length}`)
if (failures.length) failures.forEach((f) => console.log('  - ' + f))
process.exit(failures.length ? 1 : 0)
