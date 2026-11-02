/* ============================================================================
   server/core/pptx-inspect.mjs — 看一眼 .pptx 里到底有什么原生对象
   ----------------------------------------------------------------------------
   为什么需要它：生成链的最后一段是「ppt-master 编译」，而 ppt-master 是
   fail-closed 的 —— 编译不过会报错，编译过了也可能**静默降级**（比如表格标记
   没被识别，于是只留下画出来的形状）。那时候响应里写着「已生成原生 PPT」，
   用户却在 PowerPoint 里发现表格还是图片。

   所以要**自己数一遍**：包里有多少页、多少真表格（<a:tbl>）、多少真图表
   （ppt/charts/chartN.xml）、多少真公式（<m:oMath>）、多少真文本框（<a:t>）。
   这些数字回到接口、回到界面，用户就知道自己拿到的到底是什么。

   不依赖任何第三方库：zip 的中央目录自己读，deflate 用 node:zlib。
   ========================================================================== */
import zlib from 'node:zlib'

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50

/**
 * 读出 zip 里的所有条目。
 * @returns {Map<string, Buffer>} 名字 → 内容
 */
export function readEntries(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  const out = new Map()
  if (buf.length < 22) return out

  /* 从尾部找 EOCD（可能有注释，所以往回扫）。 */
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break }
  }
  if (eocd < 0) return out

  const total = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  for (let i = 0; i < total; i++) {
    if (p + 46 > buf.length) break
    if (buf.readUInt32LE(p) !== CD_SIG) break
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOffset = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    p += 46 + nameLen + extraLen + commentLen

    /* 本地头：文件名长度与额外字段长度可能与中央目录不同，要重读。 */
    if (localOffset + 30 > buf.length) continue
    const lNameLen = buf.readUInt16LE(localOffset + 26)
    const lExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > buf.length) continue
    const raw = buf.subarray(dataStart, dataEnd)
    try {
      out.set(name, method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw))
    } catch {
      /* 单个条目解不开不算失败：其余条目照样能数。 */
    }
  }
  return out
}

/**
 * 数一遍原生对象。
 * @returns {{slides:number, tables:number, charts:number, formulas:number,
 *            textBoxes:number, chartParts:string[]}}
 */
export function inspectPptx(bytes) {
  const entries = readEntries(bytes)
  const names = [...entries.keys()]
  const slideNames = names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
  const chartParts = names.filter((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n))
  const workbookParts = names.filter((n) => /^ppt\/embeddings\/.*\.xlsx$/.test(n))
  let tables = 0
  let formulas = 0
  let textBoxes = 0
  for (const n of slideNames) {
    const xml = entries.get(n).toString('utf8')
    tables += (xml.match(/<a:tbl>/g) || []).length
    formulas += (xml.match(/<m:oMath[ >]/g) || []).length
    textBoxes += (xml.match(/<a:t>/g) || []).length
  }
  return {
    slides: slideNames.length,
    tables,
    charts: chartParts.length,
    workbooks: workbookParts.length,
    formulas,
    textBoxes,
    chartParts,
  }
}
