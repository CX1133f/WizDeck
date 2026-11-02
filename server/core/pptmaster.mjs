/* ============================================================================
   server/core/pptmaster.mjs — 上游项目目录：把生成过程放进 ppt-master 的规矩里
   ----------------------------------------------------------------------------
   规划阶段产出的 design_spec.md 与 spec_lock.md 不是两张纸 —— 上游把它们当
   **项目的一部分**，有一整套工具围着它们转：

     · `project_manager.py page-context <dir> P07` → 把 §IX 的那一页 + 锁里的
       跨页锚点切成结构化 brief（deck 级 global + 页级 page_context）。这是上游
       自己的投影器，我们第 2 阶段直接用它，而不是自己再写一套提示词模板。
     · `svg_quality_checker.py <dir> --stage page --page NN.svg` → **项目模式**
       下检查器会找到同目录的 spec_lock.md，于是「色板 / 字体 / 字号与锁对齐」
       这一整层检查真的跑起来。以前我们只喂单文件，这一层是静默跳过的。

   所以这一层做的事很具体：建一个上游认的项目目录，把产物放进去，逐页调上游
   的 CLI，把结果交回调用方。**宿主的分工不变**：模型写版面，引擎保原生性。
   ========================================================================== */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runProcess } from './python.mjs'

const SKILL_REL = path.join('vendor', 'ppt-master-main', 'skills', 'ppt-master')
const PM_REL = path.join(SKILL_REL, 'scripts', 'project_manager.py')
const CHECKER_REL = path.join(SKILL_REL, 'scripts', 'svg_quality_checker.py')

/**
 * 建一个上游项目目录。
 * @param {{root:string, pythonPath?:string, designSpec?:string, specLock?:string,
 *          canvasFormat?:string}} opts
 */
export function createUpstreamProject(opts) {
  const root = opts.root
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wizdeck-pm-'))
  const svgDir = path.join(dir, 'svg_output')
  fs.mkdirSync(svgDir, { recursive: true })
  if (opts.designSpec) fs.writeFileSync(path.join(dir, 'design_spec.md'), opts.designSpec, 'utf8')
  if (opts.specLock) fs.writeFileSync(path.join(dir, 'spec_lock.md'), opts.specLock, 'utf8')

  const pm = path.join(root, PM_REL)
  const checker = path.join(root, CHECKER_REL)
  const havePm = fs.existsSync(pm)
  const haveChecker = fs.existsSync(checker)
  const pythonPath = opts.pythonPath || ''

  /** 写一页 SVG 到 svg_output/，返回文件名（上游按文件名排序取页序）。 */
  function writePage(index, name, svg) {
    const file = `${String(index).padStart(2, '0')}_${name}.svg`
    fs.writeFileSync(path.join(svgDir, file), svg, 'utf8')
    return file
  }

  /**
   * 上游的页 brief（page-context）。拿不到就返回 null —— 调用方退回自己的提示词，
   * 并把这件事说出来（不静默降级）。
   * @param {number} index 1 起的页号
   */
  async function pageBrief(index) {
    if (!pythonPath || !havePm) return null
    const page = `P${String(index).padStart(2, '0')}`
    const r = await runProcess(pythonPath, [pm, 'page-context', dir, page, '--pretty'], {
      cwd: root, timeoutMs: 60_000,
    })
    if (r.code !== 0) return null
    try {
      const data = JSON.parse(r.stdout)
      if (!data || !data.page_context) return null
      return data
    } catch {
      return null
    }
  }

  /**
   * 项目模式下跑上游检查器（带 spec_lock 对齐这一层）。
   * @param {string} file svg_output/ 里的文件名
   */
  async function checkPage(file, format) {
    if (!pythonPath || !haveChecker) return { ok: true, errors: [], warnings: [], available: false }
    const report = path.join(dir, `qc-${file}.json`)
    const args = [checker, dir]
    if (format) args.push('--format', format)
    args.push('--stage', 'page', '--page', file, '--json', '--json-output', report)
    const r = await runProcess(pythonPath, args, { cwd: root, timeoutMs: 120_000 })
    let data
    try { data = JSON.parse(fs.readFileSync(report, 'utf8')) } catch { data = null }
    if (!data) return { ok: true, errors: [], warnings: [], available: false }
    const errors = []
    const warnings = []
    for (const key of ['blocking', 'introduced', 'inherited']) {
      const cat = (data.categories && data.categories[key]) || {}
      for (const issue of cat.issues || []) {
        const msg = String(issue.message || issue.code || '').trim()
        if (!msg) continue
        /* 建议类不是错误（"Recommendation: … No change is required for export."）——
           把它当错误会让每一页都被打回（实测踩过）。 */
        if (/^\s*Recommendation\b/i.test(msg) || /No change is required/i.test(msg)) { warnings.push(msg); continue }
        if (key === 'inherited') warnings.push(msg)
        else errors.push(msg)
      }
    }
    /* 退出码非 0 但没解析出报告 → 只当提示，不阻断（工具坏了不该让生成停摆）。 */
    if (!data.summary && r.code !== 0) warnings.push('上游检查器没有产出报告（可能缺少依赖），本页未做权威校验')
    return { ok: errors.length === 0, errors, warnings, available: true }
  }

  /** 上游的权威项目校验（沟通追溯 / 章节顺序 / 锁与 spec 一致性）。 */
  async function validate() {
    if (!pythonPath || !havePm) return { ok: true, errors: [], available: false }
    const r = await runProcess(pythonPath, [pm, 'validate', dir], { cwd: root, timeoutMs: 60_000 })
    const out = `${r.stdout || ''}\n${r.stderr || ''}`
    const errors = []
    const m = out.match(/\[ERROR\][\s\S]*?(?=\n\[|\n$)/)
    if (m) errors.push(m[0].trim())
    return { ok: r.code === 0 && !errors.length, errors, output: out, available: true }
  }

  function dispose() {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  return { dir, svgDir, writePage, pageBrief, checkPage, validate, dispose, havePm, haveChecker }
}
