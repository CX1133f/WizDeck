/* ============================================================================
   server/api/convert.mjs — 导入导出（三条出口，一条入口）
   ----------------------------------------------------------------------------
     POST /imports/pptx        .pptx → 可编辑文档（零依赖转换器）
     POST /exports/pptx        文档 → .pptx（原生表格 / 图表 / 文本框）
     POST /exports/pptx-native 合同 SVG → .pptx（原生公式，需 Python，可选）
     POST /exports/html        文档 → 单文件 .wizdeck.html（双击可用）
     POST /imports/pptx-svg    .pptx → 每页一张 SVG（反编译，需 Python，可选）

   两条「导出 pptx」的路不是二选一：零依赖那条随时可用，高保真那条多买到
   原生公式与 custGeom 路径。缺 Python 时高保真这条报 503 并说清装什么，而不是
   失败到一半。

   文档既可以随请求带来（doc），也可以只给 deckId —— 后者是「编辑完直接导出」
   的路径，服务端自己去仓库里取，省一次把大文档传上去。
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'
import { AppError } from '../core/errors.mjs'
import { safeBase } from '../core/native.mjs'
import { importPptx, exportPptx } from '../core/pptx.mjs'

const PPTX_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

/** 从请求里拿到要导出的文档：doc 优先，其次 deckId。 */
async function resolveDoc(ctx, body) {
  if (body && body.doc !== undefined) {
    const doc = typeof body.doc === 'string' ? JSON.parse(body.doc) : body.doc
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.slides)) {
      throw new AppError(400, 'bad-doc', 'doc 必须是带 slides 数组的文档对象')
    }
    return doc
  }
  if (body && body.deckId) {
    const deck = await ctx.store.get(String(body.deckId))
    if (!deck) throw new AppError(404, 'deck-not-found', '没有这份课件')
    return deck.doc
  }
  throw new AppError(400, 'no-doc', '缺少 doc（文档对象）或 deckId')
}

/** compact 文档先展开成完整文档：写入器按设计拒收 compact。 */
function expandIfCompact(convert, doc) {
  if (!doc || doc.compact !== true) return doc
  if (typeof convert.mod.expandDoc !== 'function') {
    throw new AppError(503, 'converter-missing', '转换器没有导出 expandDoc —— 请重新构建转换器')
  }
  return convert.mod.expandDoc(doc)
}

function titleOf(doc, body) {
  const raw = (body && body.title) || (doc && doc.title) || 'wizdeck'
  return safeBase(String(raw), 'wizdeck')
}

export function registerConvertRoutes(router, ctx, prefix) {
  const { config, native, log } = ctx

  router.post(`${prefix}/imports/pptx`, async ({ req }) => {
    const convert = await ctx.getConvert()
    const bytes = await ctx.readPptx(req)
    const t0 = Date.now()
    let doc
    let report
    try {
      ({ doc, report } = await importPptx(convert, bytes))
    } catch (e) {
      if (e instanceof AppError) throw e
      throw new AppError(422, 'pptx-parse-failed', (e && e.message ? e.message : String(e)).slice(0, 400))
    }
    const slides = (doc && doc.slides) || []
    log(`pptx-import ${slides.length} 页 / ${Date.now() - t0} ms`)
    return {
      ok: true,
      doc,
      report,
      slides: slides.length,
      title: (doc && doc.title) || '',
      ms: Date.now() - t0,
    }
  })

  router.post(`${prefix}/exports/pptx`, async ({ body }) => {
    const convert = await ctx.getConvert()
    const doc = await resolveDoc(ctx, body)
    const full = expandIfCompact(convert, doc)
    const t0 = Date.now()
    let result
    try {
      result = await exportPptx(convert, JSON.stringify(full), { includeStates: body.includeStates })
    } catch (e) {
      if (e instanceof AppError) throw e
      throw new AppError(422, 'pptx-export-failed', (e && e.message ? e.message : String(e)).slice(0, 400))
    }
    const bytes = Buffer.from(result.bytes)
    log(`pptx-export ${(bytes.length / 1024).toFixed(1)} KB / ${Date.now() - t0} ms`)
    return {
      bytes,
      contentType: PPTX_TYPE,
      fileName: `${titleOf(doc, body)}.pptx`,
      headers: {
        'X-WizDeck-Slides': String((result.stats && result.stats.slides) || 0),
        'X-WizDeck-Ms': String(Date.now() - t0),
      },
    }
  })

  router.post(`${prefix}/exports/pptx-native`, async ({ body }) => {
    const t0 = Date.now()
    const out = await native.compile({
      svgs: body.svgs,
      title: (body && body.title) || 'wizdeck-native',
      width: body.width,
      height: body.height,
      notes: body.notes,
      nativeObjects: body.nativeObjects,
      transition: body.transition,
    })
    log(`pptx-native ${out.slides} 页 ${(out.bytes.length / 1024).toFixed(1)} KB / ${Date.now() - t0} ms`)
    return {
      bytes: out.bytes,
      contentType: PPTX_TYPE,
      fileName: out.fileName,
      headers: {
        'X-WizDeck-Slides': String(out.slides),
        'X-WizDeck-Ms': String(Date.now() - t0),
        'X-WizDeck-Python': out.python || '',
      },
    }
  })

  router.post(`${prefix}/exports/html`, async ({ body }) => {
    const convert = await ctx.getConvert()
    const doc = expandIfCompact(convert, await resolveDoc(ctx, body))
    if (!fs.existsSync(config.shellFile)) {
      throw new AppError(
        503,
        'shell-missing',
        '还没有构建单文件外壳：执行 npm run build（产物 slides/dist-single/WizDeck.wizdeck.html）后重试',
      )
    }
    if (typeof convert.mod.spliceIntoShell !== 'function') {
      throw new AppError(503, 'converter-missing', '转换器没有导出 spliceIntoShell —— 请重新构建转换器')
    }
    const shell = await fs.promises.readFile(config.shellFile, 'utf8')
    let html
    try {
      html = convert.mod.spliceIntoShell(shell, doc)
    } catch (e) {
      throw new AppError(422, 'splice-failed', (e && e.message ? e.message : String(e)).slice(0, 300))
    }
    const bytes = Buffer.from(html, 'utf8')
    const name = `${titleOf(doc, body)}.wizdeck.html`
    log(`html-export ${(bytes.length / 1024).toFixed(1)} KB`)
    return {
      bytes,
      contentType: 'text/html; charset=utf-8',
      fileName: name,
      headers: { 'X-WizDeck-Slides': String(doc.slides.length) },
    }
  })

  router.post(`${prefix}/imports/pptx-svg`, async ({ req }) => {
    const bytes = await ctx.readPptx(req)
    const out = await native.decompile(bytes)
    return { ok: true, ...out }
  })

  /* /exports/pptx 的文件名里的扩展名由 sendBytes 的 fileName 决定；这里保留一个
     HEAD 探测口，方便接入方先问「能不能导出」再说。 */
  router.get(`${prefix}/exports/capabilities`, async () => {
    const state = await ctx.getConvert()
    const python = await native.resolvePython()
    return {
      ok: true,
      pptx: state.ok,
      pptxNative: !!python.ok,
      html: state.ok && fs.existsSync(config.shellFile),
      shell: path.basename(config.shellFile),
    }
  })
}
