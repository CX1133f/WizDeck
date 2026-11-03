#!/usr/bin/env node
/* ============================================================================
   scripts/test-pm-project.mjs — 上游 ppt-master 项目链的回归（零模型调用）
   ----------------------------------------------------------------------------
   这一组只回答一个问题：**WizDeck 能不能原样跑通 ppt-master 的那几条命令**。
   产物好不好看是下一组的事；这一组挂了，说明连「还原」都谈不上。

     init → scaffold-spec/lock →（填实）→ validate → 逐页检查器
          → total_md_split → finalize_svg → 终检 → svg_to_pptx → 回读 Bento

   两条实测学到的坑固定在这里防：
     · 终检的报告必须在默认路径 `validation/svg_quality_report.json` —— 导出器
       只认这个文件，`--json-output` 一覆盖它就以「没有通过的报告」拒绝导出；
     · 上游 validate 要求 §IX 的 Slide 数与 svg_output/ 的页数一一对应，且每页
       有 Audience move / Relationships —— 少一行整个项目非法。

   没有 Python 时跳过并退 0（高保真是可选能力，不该让无 Python 的机器变红）。
   用法：node scripts/test-pm-project.mjs
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'
import { ROOT } from './lib/server.mjs'
import { probePython, pythonCandidates } from '../server/core/python.mjs'
import { createPmProject } from '../server/core/pm-project.mjs'
import { planAnchors, parsePlan, buildArtifacts } from '../server/core/strategist.mjs'
import { syncableRefs, usedIconRefs } from '../server/core/icon-catalog.mjs'
import { PLAN_REPLY } from './lib/fake-ai.mjs'
import { loadConvert } from '../server/core/pptx.mjs'

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

/* 没有 Python 就跳过。 */
let pythonPath = ''
for (const cand of pythonCandidates({ root: ROOT, envValue: process.env.WIZDECK_PYTHON || '' })) {
  const p = await probePython(cand)
  if (p.ok && p.info.modules.pptx) { pythonPath = cand; break }
}
if (!pythonPath) {
  console.log('  · 没有可用的 Python（带 python-pptx），跳过上游项目链回归')
  process.exit(0)
}
console.log(`  · Python: ${pythonPath}`)

const SIZE = { width: 1280, height: 720 }
const anchors = planAnchors({ theme: 'brand', style: '', height: SIZE.height, root: ROOT })
const parsed = parsePlan(PLAN_REPLY, { anchors, pages: PLAN_REPLY.pages.length, root: ROOT, size: SIZE, language: 'zh-Hans' })
check('规划计划可用', parsed.ok, (parsed.errors || []).join('；'))
const art = buildArtifacts(parsed.plan, { pages: parsed.plan.pages.length, size: SIZE, format: 'ppt169', root: ROOT, language: 'zh-Hans', date: '2026-11-02' })
check('两份产物过上游 schema', art.ok, (art.errors || []).join('\n'))

const base = path.join(ROOT, 'tmp', 'pm-project-test')
fs.rmSync(base, { recursive: true, force: true })
const project = await createPmProject({ root: ROOT, pythonPath, name: 'pm_chain', format: 'ppt169', baseDir: base })
check('上游项目初始化', project.ok, project.reason)

const scaffold = await project.scaffold()
check('拿到版本化骨架', /design-spec\/v1/.test(scaffold.designSpec) && /spec-lock\/v1/.test(scaffold.specLock))

project.writeSpec(art.designSpec)
project.writeLock(art.specLock)
const lock = project.readLock()
/* 锁里必须声明字号阶梯的**每一档**（上游按角色锚点判结构性字号）。 */
const declared = (anchors.sizes || []).every((px) => new RegExp(`^- [a-z_]+: ${px}$`, 'm').test(lock))
check('锁里声明了完整字号阶梯', declared, lock.split(/\r?\n/).filter((l) => /^- [a-z_]+: \d/.test(l)).join(' | '))

const v = await project.validate()
check('project_manager.py validate 通过', v.ok, (v.errors || []).join('\n'))

/* 图标池子必须在**逐页检查之前**同步好：上游的逐页检查器就会验 `data-icon`
   能不能解析（实测没同步时报 Project-local icon not found，整页被打回）。 */
const planned = (parsed.plan.icon_inventory || []).map((n) => `${parsed.plan.icon_library}/${n}`)
const plannedRefs = syncableRefs(ROOT, planned)
check('规划期的图标名全部合法', !plannedRefs.dropped.length && plannedRefs.kept.length >= 2,
  `kept=${plannedRefs.kept.join(',')} dropped=${plannedRefs.dropped.join(',')}`)
const sync = await project.syncIcons(plannedRefs.kept)
check('图标同步进项目 icons/', sync.ok, sync.output)
check('图标文件真的落进池子', fs.existsSync(path.join(project.dir, 'icons', parsed.plan.icon_library, 'clock.svg')))

/* 合同 SVG：**每一页 roster 都要有对应的一页** —— 上游终检判 §IX 的 Slide 数与
   svg_output/ 的页数一一对应，缺页就是「renumber the outline…」整条链失败。
   bounds 要包住文字（上游连 1.6px 溢出都拒）。 */
const c = anchors.contract.roles
const svgPage = (p, i) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SIZE.width} ${SIZE.height}" width="${SIZE.width}" height="${SIZE.height}" data-pptx-page-role="${i === 0 ? 'cover' : 'content'}">` +
  `<rect x="0" y="0" width="${SIZE.width}" height="${SIZE.height}" fill="${c.field}"/>` +
  `<g id="h" data-pptx-bounds="80 60 1000 96"><text x="96" y="126" font-family="Microsoft YaHei" font-size="${anchors.sizes[2]}" font-weight="700" fill="${c.dominant}">${(p.title || '页面').slice(0, 12)}</text></g>` +
  `<g id="b" data-pptx-bounds="80 200 1120 400"><rect x="96" y="216" width="1088" height="360" rx="20" fill="${c.surface}"/><text x="140" y="300" font-family="Microsoft YaHei" font-size="${anchors.sizes[0]}" fill="${c.ink}">${((p.content || [])[0] || '链路自检').slice(0, 24)}</text></g>` +
  /* 图标占位符：与真实链路一样，导出前必须同步进项目的 icons/ 池子。 */
  ((p.icons || []).length ? `<g id="ic" data-pptx-bounds="96 620 400 60">` +
    p.icons.map((n, k) => `<use data-icon="${parsed.plan.icon_library}/${n}" x="${100 + k * 60}" y="630" width="40" height="40" fill="${c.accent}"/>`).join('') +
    `</g>` : '') +
  `</svg>`
const files = []
let pageChecksOk = true
let lastPageErrors = []
for (let i = 0; i < parsed.plan.pages.length; i++) {
  const p = parsed.plan.pages[i]
  const file = project.writePage(i + 1, `p${i + 1}`, svgPage(p, i))
  files.push(file)
  const r = await project.checkPage(file)
  if (!r.ok) { pageChecksOk = false; lastPageErrors = r.errors }
}
check(`逐页检查器（${files.length} 页，与 roster 对齐）`, pageChecksOk, lastPageErrors.join('\n'))

const roster = await project.pageBrief(1)
check('page-context 能切出页 brief', !!(roster && roster.page_context), JSON.stringify(roster || {}).slice(0, 160))

const notes = await project.writeNotes(files.map((file, i) => ({ file, notes: `第 ${i + 1} 页的讲稿。` })))
check('total_md_split 拆讲稿', notes.ok, notes.output.slice(-200))

/* 页里画出来的图标引用都要在池子里（上面已按规划清单同步过），这里复核一遍。 */
const refs = syncableRefs(ROOT, files.flatMap((f) => usedIconRefs(fs.readFileSync(path.join(project.svgDir, f), 'utf8'))))
check('页提示里的图标名全部合法（越界的没进 SVG）', !refs.dropped.length && refs.kept.length >= 2, refs.dropped.join('、'))

const fin = await project.finalizeSvg()
check('finalize_svg 后处理', fin.ok, fin.output.slice(-200))

const finalGate = await project.checkFinal()
check('终检（canonical authoring）通过闸门', finalGate.ok, (finalGate.errors || []).join('\n'))

const exported = await project.exportPptx({ structure: 'flat', native: true, transition: 'fade', animation: 'mixed' })
check('svg_to_pptx 导出原生 .pptx', exported.ok && exported.bytes.length > 1000, exported.error || '')

if (exported.ok) {
  const convert = await loadConvert({ root: ROOT, tmpDir: path.join(ROOT, 'tmp') })
  if (convert.ok) {
    const read = await convert.mod.convertPptx(exported.bytes)
    const slides = (read.doc && read.doc.slides) || []
    const els = slides.reduce((n, s) => n + ((s.elements || []).length), 0)
    check('回读成 Bento 可编辑文档', slides.length === files.length && els >= files.length * 3,
      `slides=${slides.length}/${files.length} elements=${els}`)
    check('回读没有丢元素', !read.report || !read.report.counts || read.report.counts.dropped === 0,
      JSON.stringify(read.report && read.report.counts))
  } else {
    check('TS 转换器可用', false, convert.error)
  }
}

/* 默认清掉临时项目；需要留证据时用 KEEP_PM_TEST=1。 */
if (process.env.KEEP_PM_TEST !== '1') project.dispose()

console.log(`\n${pass} 项通过，${failures.length} 项失败`)
if (failures.length) console.log(failures.map((f) => '  ! ' + f).join('\n'))
process.exit(failures.length ? 1 : 0)
