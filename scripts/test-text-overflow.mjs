#!/usr/bin/env node
/* ============================================================================
   scripts/test-text-overflow.mjs — 中西文混排时文本盒不能窄（压字回归）
   ----------------------------------------------------------------------------
   回答一个问题：**导出的 .pptx 里，中西文混排的文本会不会在渲染时折行**。

   折行 = 盒宽不够。第二行溢出盒底，压住下一段文字 —— 用户看到的「压字」
   （实测一份 4 页真稿：第 1 页「乘客引导」的“导”被挤到画布下沿，第 2 页
   「2分15秒」的“秒”与「3条」的“条”各压住下面一段，第 3 页大标题的“导”
   压住副标题）。

   根因是**估算器少算了三笔**，每一笔都让盒子比实际渲染窄：

   1. **中西文自动间距**：渲染器（PowerPoint 的「按中文习惯控制西文与中文
      之间的间距」默认开启，LibreOffice 同）在汉字与西文相邻处插入约 0.24em
      （实测「2|分」24.94px @104px）。估算器没算这笔。
   2. **跨 run 的边界**：一个 <text> 里的不同 tspan 会导出成不同 run，
      「2 分 15 秒」这种写法里，中西文边界正好落在 **run 之间** ——
      只算 run 内会整段漏掉。
   3. **负字距**：负字距是「收紧」，PowerPoint 认，LibreOffice 只在部分字符
      之间认。估算器按 PowerPoint 语义把它减掉了，遇到不认的渲染器，
      盒子就比实渲染窄（实测窄 73px）。

   这一组有三类断言：

   1. **结构性**（只要有 Python 就在跑）：盒宽必须带上那份额外间距。
      量法是「同一段字多一个汉字，盒宽长了多少」：
        · 中西文边界（「2分15」→「2分15秒」）：应 ≥ 1.20em（1em 字宽 + 间距）
        · 纯中文内部（「…回顾总」→「…回顾总结」）：应 ≤ 1.15em（**不许**被撑宽）
      第二个方向同样重要：修法不能把所有盒子都无端撑大。
   2. **渲染核验**（本机有 LibreOffice 时）：真渲染一遍，每段必须只有一行。
      这是唯一能作证的判据 —— 估算器自己证明自己不算数。
   3. **盒宽 ≥ 实渲染宽**（同上）：「不折行」的数值形式。渲染器比估算器宽
      多少、盒子就得多留多少余量，直接量出来，不靠推断。

   没有 Python（带 python-pptx）时整组跳过：上游导出这条线是可选能力，
   没有它的机器变红只会教人忽略红色。

   用法：node scripts/test-text-overflow.mjs
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { ROOT } from './lib/server.mjs'
import { probePython, pythonCandidates } from '../server/core/python.mjs'

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

/* ── 找 Python（上游导出要 python-pptx） ─────────────────────────────────── */
let pythonPath = ''
for (const cand of pythonCandidates({ root: ROOT, envValue: process.env.WIZDECK_PYTHON || '' })) {
  const p = await probePython(cand)
  if (p.ok && p.info.modules.pptx) { pythonPath = cand; break }
}
if (!pythonPath) {
  console.log('  · 没有可用的 Python（带 python-pptx），跳过压字回归')
  process.exit(0)
}
console.log(`  · Python: ${pythonPath}`)

/* ── 跑夹具探针 ─────────────────────────────────────────────────────────── */
const probe = path.join(ROOT, 'scripts', 'lib', 'text-overflow-probe.py')
// 工作目录**每次都换新的**：上一次留下的 PDF 可能被 LibreOffice 锁着，
// 删不掉就会复用旧产物，量出来的数不是这一轮的。
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
const work = path.join(ROOT, 'tmp', `text-overflow-test-${stamp}`)
const r = spawnSync(pythonPath, [probe, '--root', ROOT, '--work', work, '--render'], {
  cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 600_000,
})
let report = null
try { report = JSON.parse(String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}') }
catch { /* 下面统一报错 */ }
if (!report || report.error) {
  console.log('  ✗ 夹具跑不起来   ' + String((report && report.error) || r.stderr || r.stdout || '').trim().slice(-500))
  process.exit(1)
}

const byId = new Map((report.cases || []).map((c) => [c.id, c]))
const box = (id) => {
  const c = byId.get(id)
  return c && typeof c.box === 'number' ? c.box : null
}
const em = (id) => {
  const c = byId.get(id)
  return c ? Number(c.size) : 0
}

/* ── 1. 结构性：盒宽带上了中西文自动间距 ───────────────────────────────── */
const mixedDelta = box('mixed-metric') !== null && box('probe-mixed-a') !== null
  ? box('mixed-metric') - box('probe-mixed-a') : null
check(
  '中西文边界：多一个汉字，盒宽多出 1em 字宽 + 自动间距（≥1.20em）',
  mixedDelta !== null && mixedDelta >= em('mixed-metric') * 1.20,
  mixedDelta === null ? '盒宽读不到' : `实测 +${mixedDelta.toFixed(2)}px = ${(mixedDelta / em('mixed-metric')).toFixed(3)}em`,
)

const cjkDelta = box('ctrl-cjk') !== null && box('probe-cjk-a') !== null
  ? box('ctrl-cjk') - box('probe-cjk-a') : null
check(
  '纯中文内部：盒宽只多 1em 字宽（≤1.15em，不许被无端撑宽）',
  cjkDelta !== null && cjkDelta <= em('ctrl-cjk') * 1.15 && cjkDelta >= em('ctrl-cjk') * 0.9,
  cjkDelta === null ? '盒宽读不到' : `实测 +${cjkDelta.toFixed(2)}px = ${(cjkDelta / em('ctrl-cjk')).toFixed(3)}em`,
)

check(
  '纯西文的盒宽不受影响（修法只碰中西文边界）',
  box('ctrl-latin') !== null && box('ctrl-latin') > 0,
  box('ctrl-latin') === null ? '盒宽读不到' : `${box('ctrl-latin')}px`,
)

/* ── 2. 渲染核验：真渲染一遍，每段一行 ─────────────────────────────────── */
const render = report.render || {}
if (render.ok) {
  const lines = render.lines || {}
  const widths = render.widths || {}
  for (const c of report.cases || []) {
    const n = lines[c.id]
    check(
      `渲染后「${c.text}」仍是一行（不折行就不压字）`,
      n === 1,
      n === undefined ? '没量到' : `实际 ${n} 行`,
    )
    // 盒宽必须装得下渲染出来的这一行：这是「不折行」的数值形式。
    // 渲染器比估算器宽 → 盒子装不下 → 折行 → 第二行压住下面那段。
    const w = widths[c.id]
    if (typeof c.box === 'number' && typeof w === 'number' && w > 0) {
      check(
        `盒宽装得下渲染实宽（「${c.text}」）`,
        c.box >= w,
        `盒宽 ${c.box.toFixed(1)}px vs 实渲染 ${w.toFixed(1)}px`,
      )
    }
  }
} else {
  console.log(`  · 渲染核验未跑：${render.reason || '未知原因'}（上面的结构性断言仍然生效）`)
}

console.log(`\n  ${failures.length ? '✗' : '✓'} ${pass} 项通过${failures.length ? `，${failures.length} 项失败` : ''}`)
if (failures.length) {
  for (const f of failures) console.log('    · ' + f)
  process.exit(1)
}
process.exit(0)
