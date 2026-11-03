/* ============================================================================
   server/core/zip.mjs — 最小 zip 读取器（零依赖，只用 node:zlib）
   ----------------------------------------------------------------------------
   为什么自己写而不是引一个库：整个 server/ 只用 Node 标准库（根 package.json
   连 dependencies 都没有）。加一个依赖就等于给这条链添一份供应链与一份许可证，
   而这个文件要干的事其实很少 —— 读中央目录，把条目解出来。

   只支持两种压缩方式：
     · 0 = stored（不压缩）
     · 8 = deflate（zlib.inflateRawSync）
   别的压缩方式（bzip2 / zstd / LZMA）**跳过那个条目**而不是整包失败 ——
   docx / pptx 里真正要读的正文与幻灯片永远是 stored 或 deflate，跳过无关条目
   不会让用户少看到一句话。

   防解压炸弹是这个文件存在的另一半理由：一个几百 KB 的 zip 可以解压成几百 GB。
   条目总数、单条目解压后体积、整包解压后总量都设上限，超了就直接失败并说清
   原因 —— 宁可拒绝一份材料，也不要让一台教学服务器被它拖垮。

   抛的是 AppError：400 = 文件坏了（不是合法 zip / 条目解不开），
   413 = 文件太大（条目数或解压体积超限）。调用方不必再翻译一遍错误。
   ========================================================================== */
import zlib from 'node:zlib'
import { AppError } from './errors.mjs'

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50

/** 条目总数上限：正常的 docx / pptx 不到 100 个。 */
export const ZIP_MAX_ENTRIES = 4000
/** 单条目解压后上限：64 MB。正文与幻灯片远小于此。 */
export const ZIP_MAX_ENTRY_BYTES = 64 * 1024 * 1024
/** 整包解压后总量上限：256 MB。 */
export const ZIP_MAX_TOTAL_BYTES = 256 * 1024 * 1024

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)
const mb = (bytes) => `${Math.round(bytes / 1024 / 1024)} MB`

/** zip 魔数：PK\x03\x04。 */
export function isZipBytes(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  return buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04
}

/** 从尾部找 EOCD（zip 允许带注释，所以要往回扫一段）。 */
function findEocd(buf) {
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i
  }
  return -1
}

/** 按中央目录给的偏移取条目内容（本地头的文件名/扩展字段长度可能与中央目录不同）。 */
function entryData(buf, localOffset, compSize) {
  if (localOffset + 30 > buf.length) return null
  if (buf.readUInt32LE(localOffset) !== LFH_SIG) return null
  const nameLen = buf.readUInt16LE(localOffset + 26)
  const extraLen = buf.readUInt16LE(localOffset + 28)
  const start = localOffset + 30 + nameLen + extraLen
  const end = start + compSize
  if (end > buf.length) return null
  return buf.subarray(start, end)
}

/**
 * 读出 zip 里的条目。
 * @param {Buffer|Uint8Array} bytes
 * @param {{maxEntries?:number, maxEntryBytes?:number, maxTotalBytes?:number}} [opts]
 * @returns {Map<string, Buffer>} 名字 → 内容（同名后者覆盖前者）
 */
export function readZipEntries(bytes, opts = {}) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  const maxEntries = num(opts.maxEntries, ZIP_MAX_ENTRIES)
  const maxEntryBytes = num(opts.maxEntryBytes, ZIP_MAX_ENTRY_BYTES)
  const maxTotalBytes = num(opts.maxTotalBytes, ZIP_MAX_TOTAL_BYTES)

  if (buf.length < 22) throw new AppError(400, 'bad-zip', '这个文件不是有效的压缩包（zip）')
  const eocd = findEocd(buf)
  if (eocd < 0) {
    throw new AppError(400, 'bad-zip', '这个文件不是有效的压缩包（zip）：找不到结尾目录')
  }

  const total = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  if (total === 0xffff || p === 0xffffffff) {
    throw new AppError(400, 'bad-zip', '这个压缩包用了 ZIP64 格式（超大文件），当前解不开')
  }
  if (total > maxEntries) {
    throw new AppError(413, 'material-too-large',
      `压缩包里有 ${total} 个条目，超过上限 ${maxEntries}（疑似畸形文件）`)
  }

  const out = new Map()
  let totalBytes = 0
  for (let i = 0; i < total; i++) {
    if (p + 46 > buf.length) break
    if (buf.readUInt32LE(p) !== CD_SIG) break
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const uncompSize = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOffset = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    p += 46 + nameLen + extraLen + commentLen

    if (uncompSize > maxEntryBytes) {
      throw new AppError(413, 'material-too-large',
        `压缩包里的「${name}」解压后超过上限 ${mb(maxEntryBytes)}，已中止`)
    }
    const data = entryData(buf, localOffset, compSize)
    if (!data) continue

    let content = null
    if (method === 0) {
      content = Buffer.from(data)
    } else if (method === 8) {
      try {
        content = zlib.inflateRawSync(data)
      } catch (e) {
        throw new AppError(400, 'bad-zip', `压缩包里的「${name}」解不开（文件可能损坏了）`, e && e.message)
      }
    } else {
      continue   /* 别的压缩方式：跳过这个条目，不影响其余条目 */
    }

    if (content.length > maxEntryBytes) {
      throw new AppError(413, 'material-too-large',
        `压缩包里的「${name}」解压后超过上限 ${mb(maxEntryBytes)}，已中止`)
    }
    totalBytes += content.length
    if (totalBytes > maxTotalBytes) {
      throw new AppError(413, 'material-too-large',
        `压缩包解开后超过上限 ${mb(maxTotalBytes)}，已中止`)
    }
    out.set(name, content)
  }
  return out
}
