#!/usr/bin/env node
/* ============================================================================
   scripts/ab-real-run.mjs — 用**真实模型**跑一遍还原后的生成链，出图对比
   ----------------------------------------------------------------------------
   这条脚本不是回归（回归全部用桩模型，不烧额度）；它回答的是产品问题：
   「WizDeck 现在生成的这一稿，到底像不像 ppt-master 手写的」。

   做法与产品完全同路：Strategist 出规划与两份产物 → 上游项目里逐页设计 →
   上游三条命令导出 → 读回可编辑文档。额外做的事只有两件：
     · 把 design_spec / spec_lock / 每一页 SVG / .pptx / 报告都落盘；
     · 用无头 Chrome 把每页 SVG 渲成 PNG，好和基准稿并排看。

   用法：
     node scripts/ab-real-run.mjs --topic "6以内的乘法口诀" --pages 3 \
          --style workshop-teaching --out tmp/ab-real
   ========================================================================= */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadConfig } from '../server/config.mjs'
import { createAiSettings } from '../server/core/ai-settings.mjs'
import { createPipeline } from '../server/core/pipeline.mjs'
import { createNative } from '../server/core/native.mjs'
import { loadConvert } from '../server/core/pptx.mjs'
import { createDesigner } from '../server/core/design.mjs'
import { planAnchors, loadVisualizationCatalog, applyOutlineEdits, buildArtifacts } from '../server/core/strategist.mjs'
import { formatForCanvas } from '../server/core/quality.mjs'
import { inspectPptx } from '../server/core/pptx-inspect.mjs'
import { launchCdp } from './lib/cdp.mjs'

const arg = (name, dflt = '') => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TOPIC = arg('topic', '6以内的乘法口诀')
const PAGES = Math.max(2, Math.min(6, Number(arg('pages', '3'))))
const STYLE = arg('style', 'workshop-teaching')
const THEME = arg('theme', 'brand')
const OUT = path.resolve(ROOT, arg('out', 'tmp/ab-real'))
/* 1280×720 = 上游注册的 ppt169 画布，与基准稿同一块画布才好逐页对。 */
const SIZE = { width: 1280, height: 720 }
fs.mkdirSync(OUT, { recursive: true })

const config = loadConfig(process.env, { root: ROOT })
/* 逐页并发的档位。量「优化前后」时用 --concurrency 1 退回串行，其余走配置里的档位。 */
const CONCURRENCY = Number(arg('concurrency', String(config.design.concurrency)))
/* 「要不要先想」：auto / on / off。量这个开关对两个阶段的影响。 */
const THINKING = arg('thinking', 'auto')
/* 只要第 1 阶段（--only outline）：量规划这一步时不必把第 2 阶段也跑一遍。 */
const ONLY = arg('only', '')
/* 固定用上一次存下来的计划（--plan-from <目录>）：量第 2 阶段时把「计划变了」
   这个变量摘掉 —— 否则「关思考」跑出来的是另一份计划，页型/密度都不同，
   比的就不是同一个变量了。 */
const PLAN_FROM = arg('plan-from', '')
/* 材料：真实一点才有意义（规划阶段要读它、拆它）。 */
const MATERIAL = arg('material', `乘法口诀表里，6 以内的口诀一共 21 句：一二得二、一三得三、二三得六……六六三十六。
一句口诀对应两个数相乘的积。二年级下学期要求学生能熟记并理解每句口诀的含义，会用相邻口诀推导。
容易错的地方集中在三类：看错数、写错积、把相邻两句口诀混淆。课堂常用"拍手说"和"开火车"两种方式复习。
家长在家可以每天抽两句让孩子说一遍，重点盯"五六三十"和"六六三十六"这两个高频错点。
期末考核的口诀背诵占整张卷子的二十分，其次是用一句口诀解释一个乘法算式。`)
const aiSettings = await createAiSettings({
  dataDir: config.dataDir, env: process.env, provider: config.ai.provider,
  timeoutMs: config.ai.timeoutMs, enabled: config.ai.webConfig, log: (m) => console.log(`  [ai] ${m}`),
})
const resolved = aiSettings.resolve()
if (!resolved.ok) {
  console.error(`模型没有配置好：${resolved.reason}`)
  process.exit(2)
}
console.log(`模型 ${resolved.info.model} @ ${resolved.info.host}`)

const pipeline = createPipeline({
  ai: { resolve: () => aiSettings.resolve() },
  timeouts: { outline: config.ai.timeoutMs, deck: config.ai.timeoutMs },
})
const native = createNative({ root: ROOT, workDir: config.workDir, python: config.native.python, timeoutMs: config.native.timeoutMs })
const convert = await loadConvert({ root: ROOT, tmpDir: config.tmpDir })
if (!convert.ok) { console.error(`转换器不可用：${convert.error}`); process.exit(2) }

/* ── 第 1 阶段：规划（真实模型）─────────────────────────────────────────── */
const anchors = planAnchors({ theme: THEME, style: STYLE, height: SIZE.height, root: ROOT })
const t0 = Date.now()
let plan
let outline
let planMs
let planUsage = null
if (PLAN_FROM) {
  /* 用固定计划：计划与大纲都从上一次跑出来的目录里读，不再调模型。 */
  const from = path.resolve(ROOT, PLAN_FROM)
  const planFile = path.join(from, 'plan.json')
  const outlineFile = path.join(from, 'outline.json')
  if (!fs.existsSync(planFile) || !fs.existsSync(outlineFile)) {
    console.error(`固定计划目录里没有 plan.json / outline.json：${from}`)
    process.exit(2)
  }
  plan = JSON.parse(fs.readFileSync(planFile, 'utf8'))
  outline = JSON.parse(fs.readFileSync(outlineFile, 'utf8')).slice(0, PAGES)
  planMs = 0
  console.log(`固定计划：${PLAN_FROM}（${outline.length} 页，不调模型）`)
} else {
  const out1 = await pipeline.strategist({
    topic: TOPIC, material: MATERIAL, pages: PAGES, audience: '小学二年级的家长与老师',
    tone: '', language: 'zh-Hans', brief: '',
    anchors, catalog: loadVisualizationCatalog(ROOT), size: SIZE, format: formatForCanvas(SIZE),
    root: ROOT, styleBrief: anchors.styleBrief, style: STYLE,
    /* 「要不要先想」：量这个开关对第 1 阶段的影响。 */
    thinking: THINKING,
  })
  planMs = Date.now() - t0
  outline = out1.outline.slice(0, PAGES)
  planUsage = out1.usage || null
  if (outline.length < PAGES) console.log(`  · 大纲只有 ${outline.length} 页，就按这些页跑`)
  plan = applyOutlineEdits(out1.plan, outline)
  /* 把计划与大纲存下来：下一次可以用 --plan-from 固定住它们。 */
  fs.writeFileSync(path.join(OUT, 'plan.json'), JSON.stringify(plan, null, 2), 'utf8')
  fs.writeFileSync(path.join(OUT, 'outline.json'), JSON.stringify(outline, null, 2), 'utf8')
}
const art = buildArtifacts(plan, {
  pages: outline.length, size: SIZE, format: formatForCanvas(SIZE) || 'ppt169',
  root: ROOT, language: 'zh-Hans', date: new Date().toISOString().slice(0, 10),
})
if (!art.ok) {
  console.error('规划产物没过上游 schema：\n- ' + art.errors.join('\n- '))
  process.exit(3)
}
fs.writeFileSync(path.join(OUT, 'design_spec.md'), art.designSpec, 'utf8')
fs.writeFileSync(path.join(OUT, 'spec_lock.md'), art.specLock, 'utf8')
console.log(`规划：${outline.length} 页 / ${(planMs / 1000).toFixed(1)}s · 模式 ${plan.mode} / 风格 ${plan.visual_style} · 思考 ${THINKING} · token ${planUsage ? planUsage.prompt_tokens + '/' + planUsage.completion_tokens : '?'}`)

/* 只要第 1 阶段的话（量规划这一步用）：到此为止。 */
if (ONLY === 'outline') {
  const kinds = new Set(outline.map((p) => p.kind))
  const rhythms = outline.map((p) => p.rhythm).filter(Boolean)
  const moves = outline.filter((p) => p.audience_move).length
  const rels = outline.filter((p) => p.relationships).length
  console.log(`  页型种类 ${kinds.size}（${[...kinds].join('/')}）· 节奏 ${rhythms.length}/${outline.length} 页有 · Audience move ${moves}/${outline.length} · Relationships ${rels}/${outline.length}`)
  fs.writeFileSync(path.join(OUT, 'outline-report.json'), JSON.stringify({
    pages: outline.length, planMs, thinking: THINKING, usage: planUsage,
    kinds: [...kinds], rhythms, audienceMove: moves, relationships: rels,
    outline,
  }, null, 2), 'utf8')
  console.log(`  → ${OUT}/outline-report.json`)
  process.exit(0)
}

/* ── 第 2 阶段：逐页设计 + 上游导出（真实模型）─────────────────────────── */
const designer = createDesigner({ native, convert, root: ROOT })
const t1 = Date.now()
const done = []
const res = await designer.design({
  provider: resolved.provider,
  topic: TOPIC,
  title: plan.project_name || TOPIC,
  theme: THEME,
  style: STYLE,
  size: SIZE,
  outline,
  spec: { designSpec: art.designSpec, specLock: art.specLock },
  plan,
  retries: 1,
  timeoutMs: 900_000,
  concurrency: CONCURRENCY,
  thinking: THINKING,
  onEvent: (e) => {
    if (e.type === 'page-start') process.stdout.write(`  第 ${e.index + 1} 页起… `)
    /* 并发下完成顺序不等于页序 —— 逐页耗时按**页号**存，别按完成顺序 push。 */
    if (e.type === 'page-ok') { console.log(`ok ${(e.ms / 1000).toFixed(1)}s`); done[e.index] = e }
    if (e.type === 'page-invalid') console.log(`\n    打回：${(e.errors || []).join('；').slice(0, 160)}`)
    if (e.type === 'page-skipped') console.log(`\n    ✗ 第 ${e.index + 1} 页被跳过`)
    if (e.type === 'stage') console.log(`  · 阶段 ${e.stage}${e.route ? ` （路线 ${e.route}）` : ''}${e.concurrency ? ` · 并发 ${e.concurrency}` : ''}`)
    if (e.type === 'gate-repair') console.log(`  · 终检登记了命名角色：${(e.sizes || []).join(' / ')}`)
  },
})
const wall = (Date.now() - t1) / 1000
const svgDir = path.join(OUT, 'svg_output')
fs.mkdirSync(svgDir, { recursive: true })
res.pages.forEach((p, i) => fs.writeFileSync(path.join(svgDir, `${String(i + 1).padStart(2, '0')}_${p.name}.svg`), p.svg, 'utf8'))
const pptxFile = path.join(OUT, 'deck.pptx')
fs.writeFileSync(pptxFile, res.bytes)

const report = {
  topic: TOPIC, model: resolved.info.model, pages: res.slides, skipped: res.skipped,
  concurrency: CONCURRENCY,
  wallSeconds: Number(wall.toFixed(1)),
  perPageSeconds: res.pages.map((p, i) => ({ page: i + 1, ms: done[i] ? Math.round(done[i].ms) : null })),
  usage: res.usage,
  route: res.route,
  inspected: res.inspected,
  nativeObjects: res.nativeObjects,
  readback: { slides: res.slides, elements: res.doc.slides.reduce((n, s) => n + (s.elements || []).length, 0) },
  style: res.style,
}
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2), 'utf8')
console.log('\n— 产物 —')
console.log(`  .pptx ${pptxFile} (${(res.bytes.length / 1024).toFixed(1)} KB)`)
console.log(`  路线 ${res.route.mode} · 角色文件 ${res.route.roleFiles.length} 份 · 终检错误 ${(res.route.gateErrors || []).length}`)
console.log(`  原生对象 ${JSON.stringify(res.inspected)} · 回读 ${report.readback.slides} 页 / ${report.readback.elements} 元素`)
console.log(`  墙钟 ${report.wallSeconds}s · 并发 ${CONCURRENCY} · token ${res.usage.promptTokens}/${res.usage.completionTokens}`)

/* ── 渲染成图：还原效果要用眼睛判，不是靠字段数 ───────────────────────── */
const cdp = await launchCdp({ width: SIZE.width, height: SIZE.height })
try {
  for (let i = 0; i < res.pages.length; i++) {
    const file = path.join(svgDir, fs.readdirSync(svgDir)[i])
    await cdp.navigate('file:///' + file.replace(/\\/g, '/'))
    await new Promise((r) => setTimeout(r, 350))
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(OUT, `page-${i + 1}.png`), Buffer.from(shot.data, 'base64'))
  }
  console.log(`  渲染 ${res.pages.length} 张 PNG 于 ${OUT}`)
} finally {
  await cdp.close()
}
