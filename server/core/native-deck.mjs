/* ============================================================================
   server/core/native-deck.mjs — 大纲成稿 → 原生 .pptx → 可编辑文档
   ----------------------------------------------------------------------------
   生成链的最后一环。模型写出来的是 compact 文档（只有内容与版式，没有坐标），
   这里把它展开成完整文档、写成真正的 PowerPoint，再**读回来**作为编辑器要打开
   的那份文档。

   为什么不在前端「生成完直接渲染」：
     用户要改的不是一段临时 JSON，而是一份已经存在的原生 PPT。先出文件、再回读，
     编辑器和最终导出的 .pptx 就共享同一套对象（真表格、真图表、真文本框），
     不会出现「屏幕上是一套、导出后是另一套」。回读也把转换器当作第一道消费者：
     如果这份稿子连自家的 PPTX 都读不回来，就不该交给用户。

   展开需要 DOM 量文字，这一步用 convert 包里的 expandDoc（纯函数，provisional
   height）；编辑器打开后仍会按真实字体重新量一次。这和「生成 compact、前端
   compactload」是同一条路，只是中间多了一个原生文件。
   ========================================================================== */
import { Buffer } from 'node:buffer'
import { exportPptx, importPptx } from './pptx.mjs'

/**
 * 把 compact 课件写成原生 .pptx，再读成编辑器可打开的完整文档。
 *
 * @param {{ok: boolean, mod: object, error?: string}} convert loadConvert() 的结果
 * @param {object} compact pipeline.deck() 产出的 compact 文档
 * @param {{title?: string}} [opts]
 * @returns {Promise<{
 *   doc: object, bytes: Buffer, slides: number,
 *   exportReport: object, importReport: object, stats: object
 * }>}
 */
export async function renderNativeDeck(convert, compact, opts = {}) {
  if (!convert || !convert.ok || !convert.mod) {
    const err = new Error(convert && convert.error
      ? `原生 PPT 生成不可用：${convert.error}`
      : '原生 PPT 生成不可用：服务端转换器没有加载')
    err.code = 'converter-missing'
    err.status = 503
    throw err
  }
  if (!compact || typeof compact !== 'object' || !Array.isArray(compact.slides)) {
    const err = new Error('没有可写进原生 PPT 的课件内容')
    err.code = 'no-deck'
    err.status = 400
    throw err
  }
  if (typeof convert.mod.expandDoc !== 'function') {
    const err = new Error('转换器没有导出 expandDoc —— 请重新构建转换器后再生成')
    err.code = 'converter-missing'
    err.status = 503
    throw err
  }

  const full = compact.compact === true ? convert.mod.expandDoc(compact) : compact
  /* 标题要在写 .pptx **之前**定下来：写入器把 doc.title 落进 dc:title
     （pptx-write/index.ts:243），回读、下载后再打开、导出文件名都跟着它走。
     留到回读之后才改，就会出现「画布叫一个名字、文件属性叫另一个」。 */
  const title = String(opts.title || compact.title || '').trim()
  if (title) full.title = title
  const exported = await exportPptx(convert, JSON.stringify(full), { includeStates: false })
  const imported = await importPptx(convert, exported.bytes)
  const doc = imported && imported.doc
  if (!doc || !Array.isArray(doc.slides) || !doc.slides.length) {
    const err = new Error('原生 PPT 已写出，但回读后没有可编辑的页面')
    err.code = 'native-readback-empty'
    err.status = 502
    throw err
  }

  /* 标题以生成时的规则为准，**覆盖**回读来的：读取器在 dc:title 为空时会兜底成
     一个通用名（'Imported deck'），那不该变成课件的名字。 */
  if (title) doc.title = title

  return {
    doc,
    bytes: Buffer.from(exported.bytes),
    slides: doc.slides.length,
    exportReport: exported.report,
    importReport: imported.report,
    stats: exported.stats,
  }
}

/**
 * 把转换报告翻成给用户看的两三句话。没有降级就不说话 —— 空的警告列表比
 * 「一切正常」的噪声更有用。
 */
/* 表格的圆角在 OOXML 的 a:tbl 里没有对应属性，导成直角只是外观差一像素；
   它每次都会出现在报告里，不该占用户的一行警告。真正影响内容的 code
   （chart-data-coerced、image-dropped…）仍然照报。 */
const COSMETIC_CODES = new Set(['table-radius-dropped'])

function lossCounts(report) {
  const out = { approximated: 0, dropped: 0 }
  const entries = (report && Array.isArray(report.entries)) ? report.entries : []
  for (const e of entries) {
    if (!e || COSMETIC_CODES.has(e.code)) continue
    if (e.verdict === 'approximated') out.approximated += Number(e.count) || 1
    else if (e.verdict === 'dropped') out.dropped += Number(e.count) || 1
  }
  return out
}

/**
 * 把转换报告翻成给用户看的两三句话。没有内容损失就不说话 —— 空的警告列表比
 * 「一切正常」的噪声更有用。
 */
export function nativeReportWarnings(native) {
  const out = []
  const line = (label, report) => {
    const counts = lossCounts(report)
    const parts = []
    if (counts.approximated) parts.push(`${counts.approximated} 处近似`)
    if (counts.dropped) parts.push(`${counts.dropped} 处丢弃`)
    if (parts.length) out.push(`${label}：${parts.join('、')}；文件仍可编辑，细节见服务端日志`)
  }
  line('原生 PPT 导出', native && native.exportReport)
  line('原生 PPT 回读', native && native.importReport)
  return out
}
