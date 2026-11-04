/* ============================================================================
   server/core/pm-project.mjs — 驱动上游 ppt-master 的**真项目目录**
   ----------------------------------------------------------------------------
   为什么要有这一层：产品的生成链要 1:1 还原 ppt-master，靠的不会是「Node 这边
   照着上游的格式再写一遍」，而是**直接跑上游的那几条命令**。冒烟实测（零模型
   调用）已经证明这一串在 Windows + py3.13 上完整可用：
     init → scaffold-spec/lock → validate → 逐页检查器 → total_md_split
          → finalize_svg → 终检(--canonical-authoring --stage final) → svg_to_pptx
   跑通过程里学到三条硬规则，全部在这一层落地：
     1. 终检的 JSON 报告必须落在**默认路径** `validation/svg_quality_report.json`
        —— 导出器只认这个文件（cli.py 里写死），用 --json-output 指定别处会让
        它判定「没有通过的报告」而拒绝导出；
     2. 逐页的中间检查用 `--stage page --page NN_x.svg`（partial structure rules），
        整稿检查用默认的 `--stage final`（要求 roster 完整对齐）；
     3. `finalize_svg.py` 之后才跑终检，导出读的是 `svg_output/`，`svg_final/`
        只是预览产物。
   ========================================================================= */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { runProcess } from './python.mjs'

const SKILL_REL = path.join('vendor', 'ppt-master-main', 'skills', 'ppt-master')

/** 上游脚本与参考文件的绝对路径（一次算好，别处不再拼）。 */
export function skillPaths(root) {
  const skill = path.join(root, SKILL_REL)
  const scripts = path.join(skill, 'scripts')
  return {
    skill,
    scripts,
    references: path.join(skill, 'references'),
    templates: path.join(skill, 'templates'),
    pm: path.join(scripts, 'project_manager.py'),
    checker: path.join(scripts, 'svg_quality_checker.py'),
    notesSplit: path.join(scripts, 'total_md_split.py'),
    finalize: path.join(scripts, 'finalize_svg.py'),
    exporter: path.join(scripts, 'svg_to_pptx.py'),
    iconSync: path.join(scripts, 'icon_sync.py'),
    imageGen: path.join(scripts, 'image_gen.py'),
    imageSearch: path.join(scripts, 'image_search.py'),
    notesToAudio: path.join(scripts, 'notes_to_audio.py'),
    charts: path.join(skill, 'templates', 'charts'),
    tables: path.join(skill, 'templates', 'tables'),
    icons: path.join(skill, 'templates', 'icons'),
  }
}

const readText = (file) => {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

/** 读 JSON；读不到就返回 null（上游脚本失败时不该把宿主带崩）。 */
const readJson = (file) => {
  try { return JSON.parse(readText(file)) } catch { return null }
}

/** 检查器报告 → 错误 / 建议二分（与 quality.mjs 同一套判定口径）。 */
export function issuesFromReport(data) {
  const errors = []
  const warnings = []
  for (const key of ['blocking', 'introduced', 'inherited']) {
    const cat = (data && data.categories && data.categories[key]) || {}
    for (const issue of cat.issues || []) {
      const msg = String(issue.message || issue.code || '').trim()
      if (!msg) continue
      /* ★ 上游的报告分三类（checker.py 的 _provenance_categories）：
           blocking  = 这一页的**错误**（会让检查器退出码变成 1）
           introduced = 这一页的**警告**（result['warnings']）
           inherited = 从母版/原型继承来的
         上游 CLI 自己写得很直白（cli.py）：
           "Warnings are advisory: they require no modification and do not
            affect exit status; only errors make the command exit with status 1."
         早先这里把 introduced 当成错误，于是**每一条上游警告都变成一次整页重问**：
         实测 qwen3.8-27b 跑 5 页，4 次打回里有 3 次是这类警告
         （「段落被拆成并列 <text>」这种建议）—— 思考开着时一次重问 100~900 秒。
         现在按上游自己的口径二分：只有 blocking 拦页面。 */
      if (key === 'blocking') errors.push(msg)
      else warnings.push(msg)
    }
  }
  return { errors, warnings }
}

/** `project_manager.py validate` 的人读输出里，错误行是 [ERROR] 段下的「  - xxx」。 */
export function errorsFromValidate(output) {
  const text = String(output || '')
  if (/\[OK\] Project structure is valid/.test(text)) return []
  const block = /\[ERROR\]\s*\n([\s\S]*?)(?=\n\[|\n*$)/.exec(text)
  if (!block) return text.includes('[ERROR]') ? ['项目结构未通过上游校验'] : []
  return block[1].split(/\r?\n/).map((l) => l.replace(/^\s*-\s*/, '').trim()).filter(Boolean)
}

/**
 * 建一个上游项目。
 *
 * @param {{root:string, pythonPath:string, name?:string, format?:string,
 *          baseDir?:string, timeoutMs?:number, log?:(s:string)=>void}} opts
 *   format 传 null / '' 时**不带 --format**：让画布由 spec_lock 的 viewBox 说了算
 *   （上游的「truthful canvas token」规则：只有已确定的注册画布才写这个参数）。
 */
export async function createPmProject(opts) {
  const root = opts.root
  const py = opts.pythonPath
  const p = skillPaths(root)
  const log = opts.log || (() => {})
  const timeoutMs = opts.timeoutMs || 180_000
  const format = opts.format || ''
  const run = (script, args, extra) => runProcess(py, [script, ...args], { cwd: root, timeoutMs, ...extra })

  const base = opts.baseDir || path.join(os.tmpdir(), 'wizdeck-pm')
  fs.mkdirSync(base, { recursive: true })
  const name = opts.name || `deck-${Date.now().toString(36)}`
  const initArgs = ['init', name, '--dir', base]
  if (format) initArgs.push('--format', format)
  const created = await run(p.pm, initArgs)
  const line = /Project created:\s*(.+)$/m.exec(`${created.stdout || ''}\n${created.stderr || ''}`)
  if (created.code !== 0 || !line) {
    return {
      ok: false,
      reason: `上游项目初始化失败：${String(created.stderr || created.stdout || '').trim().slice(0, 300)}`,
    }
  }
  const dir = line[1].trim().replace(/\r/g, '')
  const svgDir = path.join(dir, 'svg_output')
  fs.mkdirSync(svgDir, { recursive: true })
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true })

  /** 版本化骨架：上游自己发的 design_spec.md / spec_lock.md 模板（填它，不另造格式）。 */
  async function scaffold() {
    const specFile = path.join(dir, 'design_spec.md')
    const lockFile = path.join(dir, 'spec_lock.md')
    /* 两条 scaffold 命令是子进程 —— 必须等它们写完再读，否则拿到空文件。 */
    if (!fs.existsSync(specFile)) await run(p.pm, ['scaffold-spec', dir])
    if (!fs.existsSync(lockFile)) await run(p.pm, ['scaffold-lock', dir])
    return { designSpec: readText(specFile), specLock: readText(lockFile) }
  }

  const writeSpec = (text) => fs.writeFileSync(path.join(dir, 'design_spec.md'), text, 'utf8')
  const writeLock = (text) => fs.writeFileSync(path.join(dir, 'spec_lock.md'), text, 'utf8')
  /**
   * 文档属性（dc:title 等）。上游**故意不从页面内容猜标题**（builder.py:6377
   * 「宁可空着也不猜」），它只认项目根下这份 `metadata.json`（cli.py:3762）。
   * 不写它，导出的 .pptx 里 `dc:title` 就是空的，回读时只能落到 'Imported deck'。
   */
  const writeMeta = (meta) => {
    const fields = Object.fromEntries(Object.entries(meta || {})
      .filter(([, v]) => typeof v === 'string' && v.trim())
      .map(([k, v]) => [k, v.trim()]))
    fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify(fields, null, 2), 'utf8')
  }
  /* 逐页重读的锁统一成 \n：Windows 写出的 CRLF 会让下游按行切的解析（提示词、
     审计、假模型）认不出小节，表现为「读到了锁但没读到字号」。 */
  const readLock = () => readText(path.join(dir, 'spec_lock.md')).replace(/\r\n/g, '\n')
  const readSpec = () => readText(path.join(dir, 'design_spec.md')).replace(/\r\n/g, '\n')

  /** 上游按文件名排序取页序，所以 NN_ 前缀是页序的唯一依据。 */
  function writePage(index, name2, svg) {
    const file = `${String(index).padStart(2, '0')}_${name2}.svg`
    fs.writeFileSync(path.join(svgDir, file), svg, 'utf8')
    return file
  }

  /**
   * 删掉某一页的文件。页被跳过时必须删 —— 检查器是**先写文件再验**的，留着它
   * 就等于留了一份坏 SVG：roster 重排后文件数与页序对不上，上游终检判空洞。
   */
  function removePage(file) {
    if (!file) return false
    try { fs.unlinkSync(path.join(svgDir, file)); return true } catch { return false }
  }

  /**
   * 按新页序把落盘的 SVG 重命名（01_、02_…）。
   *
   * 为什么需要：文件名用的是它在**大纲里的原页号**（检查器先写文件再验，所以当时
   * 只有原页号可用）。有页被跳过时（那个文件已删），剩下那些还带着原编号
   * （01、03、04…），而 §IX 的 roster 被重排成了 01…N —— 两边对不上，上游终检判
   * 「no SVG for Slide 02 / no §IX block for page 05」，导出闸门关死，**整稿掉回
   * 宿主编译器**（还原度全丢）。所以重排 roster 的同时必须把文件也一起重排。
   *
   * 两步改名（先挪到临时名，再落到目标名）：直接顺着改会撞名 —— 02→01 之后
   * 03→02，中间那一瞬间 02 已经被占过。
   *
   * @param {string[]} keepFiles 按新页序排好的现有文件名
   * @returns {string[]} 新文件名（与 keepFiles 一一对应）
   */
  function renumberPages(keepFiles) {
    const list = (keepFiles || []).filter(Boolean)
    if (!list.length) return []
    const staged = []
    try {
      for (let i = 0; i < list.length; i++) {
        const from = path.join(svgDir, list[i])
        if (!fs.existsSync(from)) continue
        const to = path.join(svgDir, `.__renumber__${i}.svg`)
        fs.renameSync(from, to)
        staged.push({ from: to, tail: list[i].replace(/^\d+_/, '') })
      }
      const out = []
      for (let i = 0; i < staged.length; i++) {
        const name = `${String(i + 1).padStart(2, '0')}_${staged[i].tail}`
        fs.renameSync(staged[i].from, path.join(svgDir, name))
        out.push(name)
      }
      return out
    } catch (e) {
      /* 改名失败就保持原样（下游会退回宿主编译器，warnings 里会说清楚），
         但别把已经挪到临时名的文件留在目录里 —— 那是上游检查器会看到的东西。 */
      for (const s of staged) {
        try { fs.renameSync(s.from, path.join(svgDir, s.tail)) } catch { /* ignore */ }
      }
      return []
    }
  }

  async function pageBrief(index) {
    const r = await run(p.pm, ['page-context', dir, `P${String(index).padStart(2, '0')}`, '--pretty'])
    if (r.code !== 0) return null
    try {
      const data = JSON.parse(r.stdout)
      return data && data.page_context ? data : null
    } catch { return null }
  }

  async function validate() {
    const r = await run(p.pm, ['validate', dir])
    const out = `${r.stdout || ''}\n${r.stderr || ''}`
    return { ok: errorsFromValidate(out).length === 0 && r.code === 0, errors: errorsFromValidate(out), output: out }
  }

  /** 逐页中间闸门：partial structure rules，不要求 roster 齐。 */
  async function checkPage(file) {
    const report = path.join(dir, 'validation', `page-${file}.json`)
    const args = [dir, '--stage', 'page', '--page', file, '--json', '--json-output', report]
    if (format) args.splice(1, 0, '--format', format)
    const r = await run(p.checker, args)
    const data = (() => { try { return JSON.parse(readText(report)) } catch { return null } })()
    if (!data) {
      return { ok: true, errors: [], warnings: ['上游逐页检查器没有产出报告，本页未做权威校验'], available: false }
    }
    const { errors, warnings } = issuesFromReport(data)
    if (r.code !== 0 && !errors.length) warnings.push('上游逐页检查器异常退出（工具问题，不阻断）')
    return { ok: errors.length === 0, errors, warnings, available: true }
  }

  /** 终检：**不覆盖报告路径** —— 导出器只认 validation/svg_quality_report.json。 */
  async function checkFinal() {
    const args = [dir, '--stage', 'final', '--canonical-authoring', '--json']
    if (format) args.splice(1, 0, '--format', format)
    const r = await run(p.checker, args)
    const report = path.join(dir, 'validation', 'svg_quality_report.json')
    const data = (() => { try { return JSON.parse(readText(report)) } catch { return null } })()
    if (!data) return { ok: false, errors: ['终检没有产出报告，导出闸门不会通过'], warnings: [], available: false }
    const { errors, warnings } = issuesFromReport(data)
    return { ok: errors.length === 0 && r.code === 0, errors, warnings, summary: data.summary, available: true }
  }

  /** 讲稿：先写 notes/total.md（标题必须逐字等于 SVG 文件名），再让上游拆成逐页。 */
  async function writeNotes(pages) {
    const total = ['# ' + path.basename(dir), '',
      ...pages.flatMap((p) => [`## ${p.file}`, '', String(p.notes || '').trim() || '（本页无备注）', ''])].join('\n')
    fs.writeFileSync(path.join(dir, 'notes', 'total.md'), total, 'utf8')
    const r = await run(p.notesSplit, [dir])
    return { ok: r.code === 0, output: `${r.stdout || ''}${r.stderr || ''}` }
  }

  /**
   * 把这一稿真正用到的图标落进项目的 icons/ 池子（上游 icon_sync.py）。
   * finalize_svg 与原生导出只解析 `<project>/icons/`，所以这一步不做，
   * SVG 里的 `<use data-icon=…>` 就是死引用。
   * 认不出的名字由上游报出来 —— 调用方据此告警，不让整稿失败。
   */
  async function syncIcons(refs) {
    const list = (refs || []).filter(Boolean)
    if (!list.length) return { ok: true, synced: [], dropped: [], output: '' }
    const r = await run(p.iconSync, [dir, ...list], { timeoutMs: 60_000 })
    const out = `${r.stdout || ''}\n${r.stderr || ''}`
    if (r.code !== 0) return { ok: false, synced: [], dropped: list, output: out.trim().slice(0, 400) }
    return { ok: true, synced: list, dropped: [], output: out.trim().slice(0, 400) }
  }

  async function finalizeSvg() {
    const r = await run(p.finalize, [dir])
    return { ok: r.code === 0, output: `${r.stdout || ''}${r.stderr || ''}` }
  }

  /* ── 图片（上游的取图脚本） ──────────────────────────────────────────────
     上游的约定：图片资产放在 <project>/images/，SVG 在 <project>/svg_output/，
     所以 SVG 里写 `../images/x.png`；路径解析以 SVG 自己的目录为基准
     （vendor scripts/resource_paths.py:266），解析后必须留在项目根内。 */

  const imagesDir = path.join(dir, 'images')

  /**
   * AI 配图：走上游 image_gen.py --manifest。
   * 上游的两条硬要求：清单必须与产物同目录；design_spec.md §I 的
   * 「AI Image Acquisition Path」必须是 api / auto / host-native / manual 之一
   * （image_gen.py:427-436 不满足直接退出）。宿主在渲染 §I 时已经写好了那一行。
   */
  async function generateImages(manifest) {
    fs.mkdirSync(imagesDir, { recursive: true })
    const manifestFile = path.join(imagesDir, 'image_prompts.json')
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), 'utf8')
    const r = await run(p.imageGen, ['--manifest', manifestFile, '-o', imagesDir], { timeoutMs: 600_000 })
    const data = readJson(manifestFile)
    return {
      ok: r.code === 0,
      items: (data && data.items) || [],
      manifestFile,
      output: `${r.stdout || ''}${r.stderr || ''}`.trim(),
    }
  }

  /**
   * 网络搜图：走上游 image_search.py（openverse / wikimedia 免 key）。
   * 上游把来源与许可写进 images/image_sources.json —— 署名要求也从那里读。
   */
  async function searchImage({ query, filename, slide, purpose }) {
    fs.mkdirSync(imagesDir, { recursive: true })
    const args = [String(query || ''), '--filename', String(filename || ''), '-o', imagesDir]
    if (slide) args.push('--slide', String(slide))
    if (purpose) args.push('--purpose', String(purpose))
    const r = await run(p.imageSearch, args, { timeoutMs: 180_000 })
    const sources = readJson(path.join(imagesDir, 'image_sources.json'))
    const items = (sources && sources.items) || []
    const item = items.find((x) => String(x.filename || '').toLowerCase() === String(filename || '').toLowerCase()) || null
    return {
      ok: r.code === 0 && fs.existsSync(path.join(imagesDir, String(filename || ''))),
      item,
      output: `${r.stdout || ''}${r.stderr || ''}`.trim(),
    }
  }

  /**
   * 旁白：走上游 notes_to_audio.py（默认 edge，免 key；要装 edge-tts）。
   * 上游读 <project>/notes/*.md —— 宿主刚用 total_md_split 拆好。
   */
  async function narrate({ provider, voice, timeoutMs } = {}) {
    const audioDir = path.join(dir, 'audio')
    fs.mkdirSync(audioDir, { recursive: true })
    const args = [dir, '--provider', String(provider || 'edge')]
    if (voice) args.push('--voice', String(voice))
    args.push('-o', audioDir)
    const r = await run(p.notesToAudio, args, { timeoutMs: timeoutMs || 600_000 })
    const files = fs.existsSync(audioDir)
      ? fs.readdirSync(audioDir).filter((f) => /\.(mp3|wav|m4a)$/i.test(f))
      : []
    return {
      ok: r.code === 0 && files.length > 0,
      files,
      dir: audioDir,
      output: `${r.stdout || ''}${r.stderr || ''}`.trim(),
    }
  }

  /**
   * 导出：走上游 svg_to_pptx.py。
   * 默认参数与上游文档一致（flat 结构 + 原生表格/图表 + fade 转场 + mixed 入场）。
   */
  async function exportPptx(cfg = {}) {
    const args = [dir, '--pptx-structure', cfg.structure || 'flat', '-t', cfg.transition || 'fade',
      '-a', cfg.animation || 'mixed']
    if (cfg.native !== false) args.push('--native-charts-and-tables')
    /* 带旁白时：加上 --recorded-narration，并把动效触发方式固定成 after-previous
       —— 上游明确拒绝 on-click 动效与旁白共存（pptx_package/cli.py:2066）。 */
    if (cfg.narration && cfg.narration.dir) {
      args.push('--recorded-narration', String(cfg.narration.dir))
      args.push('--animation-trigger', String(cfg.narration.trigger || 'after-previous'))
      if (cfg.narration.padding != null) args.push('--narration-padding', String(cfg.narration.padding))
      if (cfg.narration.startFloor != null) args.push('--narration-start-floor', String(cfg.narration.startFloor))
    }
    if (cfg.quiet) args.push('-q')
    const r = await run(p.exporter, args, { timeoutMs: cfg.timeoutMs || 300_000 })
    const out = `${r.stdout || ''}\n${r.stderr || ''}`
    const marked = /\[PPTX\]\s*(.+)$/m.exec(out)
    const file = marked ? marked[1].trim().replace(/\r/g, '') : ''
    if (r.code !== 0 || !file || !fs.existsSync(file)) {
      return { ok: false, error: String(out).trim().slice(-500) }
    }
    return { ok: true, file, bytes: fs.readFileSync(file), output: out }
  }

  function dispose() {
    if (opts.keep) return
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  return {
    ok: true, dir, svgDir, format, paths: p, imagesDir,
    scaffold, writeSpec, writeLock, writeMeta, readLock, readSpec, writePage, removePage, renumberPages, pageBrief, validate,
    checkPage, checkFinal, writeNotes, syncIcons, finalizeSvg, exportPptx, dispose,
    generateImages, searchImage, narrate,
  }
}
