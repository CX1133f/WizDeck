/* ============================================================================
   server/core/native.mjs — 高保真路线：ppt-master 的 Python 编译器
   ----------------------------------------------------------------------------
   零依赖那条线（core/pptx.mjs）能出真表格、真图表、真文本框，但出不了**真
   公式**；它会在报告里明说这件事，而不是假装。要高保真的原生公式与 custGeom
   路径，就得用 vendored 的 ppt-master：

     compile({svgs})     合同 SVG 数组 → .pptx（原生公式 / 表格 / 图表）
     decompile(bytes)     .pptx → 每页一张自包含 SVG

   这是**可选能力**：没有可用的 Python 时，服务照常启动，只有调用这两个方法时
   才报 503，并把缺什么写成一句能照着做的话。所以它不参与服务启动的关键路径。
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { AppError } from './errors.mjs'
import { pythonCandidates, runProcess, lastJsonLine, probePython } from './python.mjs'

const PROBE_TTL_MS = 20_000

/** 把一个标题压成安全的文件名主干。 */
export function safeBase(name, fallback = 'wizdeck') {
  const base = String(name || '')
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return base || fallback
}

/**
 * 递归复制一个目录（图标池子：<project>/icons/<库>/<名字>.svg）。
 * 返回复制过去的文件数；源目录不存在时返回 0（不是错 —— 没有图标而已）。
 */
async function copyTree(srcDir, destDir) {
  let count = 0
  const walk = async (from, to) => {
    let entries = []
    try { entries = await fs.promises.readdir(from, { withFileTypes: true }) } catch { return }
    await fs.promises.mkdir(to, { recursive: true })
    for (const e of entries) {
      const fromPath = path.join(from, e.name)
      const toPath = path.join(to, e.name)
      if (e.isDirectory()) await walk(fromPath, toPath)
      else if (e.isFile()) {
        try { await fs.promises.copyFile(fromPath, toPath); count += 1 } catch { /* 单个文件失败不阻断 */ }
      }
    }
  }
  await walk(srcDir, destDir)
  return count
}

/** 规范化一页 SVG 的输入：接受字符串或 {name, svg}。 */
export function normalizeSvgItems(raw, maxPages = 300) {
  if (!Array.isArray(raw) || !raw.length) {
    throw new AppError(400, 'no-svgs', 'svgs 必须是非空数组')
  }
  if (raw.length > maxPages) {
    throw new AppError(400, 'too-many-slides', `一次最多编译 ${maxPages} 页`)
  }
  return raw.map((item, i) => {
    const svg = typeof item === 'string' ? item : item && item.svg
    if (typeof svg !== 'string' || svg.indexOf('<svg') < 0) {
      throw new AppError(400, 'bad-svg', `第 ${i + 1} 页不是合法 SVG 文本`)
    }
    const name = safeBase(item && item.name, `slide-${i + 1}`)
    return { name, svg }
  })
}

/**
 * @param {{ root: string, workDir: string, python?: string, timeoutMs?: number }} config
 */
export function createNative(config) {
  const { root, workDir } = config
  const timeoutMs = Number(config.timeoutMs) || 240_000
  const pyDir = path.join(root, 'server', 'py')
  const COMPILE_PY = path.join(pyDir, 'compile_svg.py')
  const DECOMPILE_PY = path.join(pyDir, 'decompile_pptx.py')

  let probe = null

  async function resolvePython(force = false) {
    if (!force && probe && Date.now() - probe.at < PROBE_TTL_MS) return probe.value
    const tried = []
    for (const cand of pythonCandidates({ root, envValue: config.python || '' })) {
      const r = await probePython(cand)
      if (!r.ok) {
        tried.push({ python: cand, ok: false, reason: r.error })
        continue
      }
      const info = r.info
      const usable = !!info.modules.pptx
      tried.push({ python: cand, ok: usable, reason: usable ? '' : '缺少 python-pptx' })
      if (usable) {
        const value = {
          ok: true,
          path: cand,
          version: info.version,
          executable: info.executable,
          modules: info.modules,
          features: {
            compileSvg: true,
            nativeObjects: true,
            decompilePptx: true,
            mergeShapes: !!(info.modules.skia_pathops && info.modules.uharfbuzz),
          },
        }
        probe = { at: Date.now(), value }
        return value
      }
    }
    const value = { ok: false, path: '', version: '', modules: {}, features: {}, tried }
    probe = { at: Date.now(), value }
    return value
  }

  function requirePython(python) {
    if (!python.ok) {
      throw new AppError(
        503,
        'python-missing',
        '未找到装有 python-pptx 的 Python。设置 WIZDECK_PYTHON 指向解释器（或建一个 .venv 装 requirements.txt）后重启服务。',
      )
    }
  }

  async function freshWorkDir() {
    const id = crypto.randomBytes(8).toString('hex')
    const dir = path.join(workDir, id)
    await fs.promises.mkdir(dir, { recursive: true })
    return { id, dir }
  }

  /** 合同 SVG 数组 → .pptx 字节。 */
  async function compile(input) {
    const items = normalizeSvgItems(input.svgs)
    const python = await resolvePython()
    requirePython(python)

    const { dir } = await freshWorkDir()
    try {
      const svgDir = path.join(dir, 'svgs')
      await fs.promises.mkdir(svgDir, { recursive: true })
      for (let i = 0; i < items.length; i++) {
        const fileName = `${String(i + 1).padStart(2, '0')}_${items[i].name}.svg`
        await fs.promises.writeFile(path.join(svgDir, fileName), items[i].svg, 'utf8')
      }

      const title = safeBase(input.title, 'wizdeck-native')
      const outFile = path.join(dir, `${title}.pptx`)
      /* 图片：上游的引用写法是 `../images/x.png`（基准是 SVG 自己的目录，
         vendor scripts/resource_paths.py:266），所以兜底编译目录要摆成
         同样的形状：<dir>/svgs/*.svg + <dir>/images/*，并把 resource_root
         指到 <dir>（否则引用会被判成「越出项目根」）。 */
      const images = Array.isArray(input.images) ? input.images : []
      if (images.length) {
        const imgDir = path.join(dir, 'images')
        await fs.promises.mkdir(imgDir, { recursive: true })
        for (const img of images) {
          if (!img || !img.path || !img.filename) continue
          try {
            await fs.promises.copyFile(img.path, path.join(imgDir, img.filename))
          } catch { /* 缺图就让编译器自己报错，不在这里造一个空文件 */ }
        }
      }
      /* 图标：上游的图标池子是 <project>/icons/<库>/<名字>.svg，编译器按
         resource_root 找 <resource_root>/icons（vendor resource_paths.py:97）。
         兜底编译的 resource_root 是这个临时目录 —— 不把图标搬过来，编译器就会说
         「Project-local icon directory is missing」，整稿死在编译这一步。 */
      let iconsCopied = 0
      if (input.iconsDir) {
        iconsCopied = await copyTree(input.iconsDir, path.join(dir, 'icons'))
      }
      const args = [
        COMPILE_PY,
        '--input', svgDir,
        '--output', outFile,
        '--width', String(Number(input.width) || 1920),
        '--height', String(Number(input.height) || 1080),
        '--transition', String(input.transition || 'none'),
      ]
      /* resource_root 指到 <dir>：图在 <dir>/images、图标在 <dir>/icons，
         引用才不会被判成「越出项目根」。有图或有图标时都要指。 */
      if (images.length || iconsCopied) args.push('--resource-root', dir)
      if (input.nativeObjects !== false) args.push('--native-objects')
      /* 文档属性里的标题（dc:title）与文件名是两件事：文件名要能安全落盘，
         属性里该留给人看的那个名字（中文、空格都无所谓）。 */
      const docTitle = String(input.docTitle || '').trim()
      if (docTitle) args.push('--doc-title', docTitle)

      const notesMap = {}
      if (Array.isArray(input.notes)) {
        items.forEach((item, i) => {
          const text = input.notes[i]
          if (typeof text === 'string' && text.trim()) {
            notesMap[`${String(i + 1).padStart(2, '0')}_${item.name}`] = text
          }
        })
      } else if (input.notes && typeof input.notes === 'object') {
        for (const [stem, text] of Object.entries(input.notes)) {
          if (!/^[\w.-]+$/.test(stem) || typeof text !== 'string' || !text.trim()) continue
          notesMap[stem] = text
        }
      }
      if (Object.keys(notesMap).length) {
        const notesFile = path.join(dir, 'notes.json')
        await fs.promises.writeFile(notesFile, JSON.stringify(notesMap), 'utf8')
        args.push('--notes-file', notesFile)
      }

      const t0 = Date.now()
      const r = await runProcess(python.path, args, { cwd: root, timeoutMs })
      const status = lastJsonLine(r.stdout)
      if (r.code !== 0 || !status || !status.ok || !fs.existsSync(outFile)) {
        const detail = (status && status.error) ||
          (r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(-6).join('\n') ||
          '编译器未返回结果'
        throw new AppError(422, 'compile-failed', detail)
      }
      return {
        bytes: await fs.promises.readFile(outFile),
        slides: status.slides || items.length,
        ms: Date.now() - t0,
        fileName: `${title}.pptx`,
        python: python.version,
      }
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** .pptx 字节 → 每页一张自包含 SVG。 */
  async function decompile(bytes) {
    const python = await resolvePython()
    requirePython(python)
    const { dir } = await freshWorkDir()
    try {
      const srcFile = path.join(dir, 'source.pptx')
      await fs.promises.writeFile(srcFile, bytes)
      const t0 = Date.now()
      const r = await runProcess(python.path, [
        DECOMPILE_PY,
        '--input', srcFile,
        '--output', path.join(dir, 'out'),
      ], { cwd: root, timeoutMs })
      const status = lastJsonLine(r.stdout)
      if (r.code !== 0 || !status || !status.ok) {
        const detail = (status && (status.error || status.trace)) ||
          (r.stderr || '').trim().split(/\r?\n/).slice(-8).join('\n') ||
          '转换器未返回结果'
        throw new AppError(422, 'decompile-failed', detail)
      }
      const outRoot = path.resolve(status.output || path.join(dir, 'out'))
      const manifest = JSON.parse(await fs.promises.readFile(path.join(outRoot, 'manifest.json'), 'utf8'))
      const slides = []
      for (const item of manifest.slides || []) {
        const rel = String(item.file || '')
        const filePath = path.resolve(outRoot, rel)
        if (!filePath.startsWith(outRoot + path.sep)) continue
        slides.push({
          index: item.index,
          name: safeBase(item.name, `slide-${item.index}`),
          svg: await fs.promises.readFile(filePath, 'utf8'),
        })
      }
      return {
        slides,
        notes: manifest.notes || [],
        warnings: manifest.warnings || [],
        canvas: manifest.canvas || null,
        ms: Date.now() - t0,
      }
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  return { resolvePython, compile, decompile }
}
