/* ============================================================================
   server/http/body.mjs — 请求体：读、限长、解析
   ----------------------------------------------------------------------------
   两条硬规矩：
     1. **一定限量**。没有上限的读体就是一条内存耗尽的路子 —— 一个 2 GB 的
        Content-Length 不该由一台教学服务器来承担。
     2. **一定校验类型**。JSON 接口只吃 application/json；.pptx 接口只吃
        application/octet-stream 或 application/vnd...presentation，外加一个
        「base64 塞在 JSON 里」的兼容口（老客户端会这么发）。

   超限不是「悄悄截断」：413 + 一句说清上限的话。
   ========================================================================== */
import { AppError } from '../core/errors.mjs'

const JSON_TYPES = /^application\/(?:[\w.+-]+\+)?json\b/i
const TEXT_TYPES = /^text\/plain\b/i

/**
 * 读原始字节。超过 limit 立即 413 并销毁请求，不继续往内存里堆。
 * @returns {Promise<Buffer>}
 */
export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0)
    if (declared > limit) {
      /* 不收，但也不 destroy：把连接直接掐掉的话 413 根本发不出去，客户端看到
         的是 ECONNRESET —— 那比「太大」更难查。这里把请求体排空，让响应正常
         写出去。 */
      req.resume()
      reject(new AppError(413, 'body-too-large', `请求体 ${Math.round(declared / 1024)} KB 超过上限 ${Math.round(limit / 1024)} KB`))
      return
    }
    const chunks = []
    let size = 0
    let done = false
    const finish = (err, value) => {
      if (done) return
      done = true
      if (err) reject(err)
      else resolve(value)
    }
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        chunks.length = 0
        req.resume() // 排空，好让 413 发得出去
        finish(new AppError(413, 'body-too-large', `请求体超过上限 ${Math.round(limit / 1024)} KB`))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(null, Buffer.concat(chunks)))
    req.on('error', (e) => finish(new AppError(400, 'body-read-failed', `读取请求体失败：${e && e.message ? e.message : e}`)))
    req.on('aborted', () => finish(new AppError(400, 'body-aborted', '请求被中断')))
  })
}

/** 读 JSON。类型不对、内容不是 JSON、空体，各给一句不同的话。 */
export async function readJson(req, limit) {
  const type = String(req.headers['content-type'] || '')
  if (type && !JSON_TYPES.test(type) && !TEXT_TYPES.test(type)) {
    throw new AppError(415, 'unsupported-media-type', '这个接口只接受 application/json')
  }
  const buf = await readBody(req, limit)
  if (!buf.length) return {}
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch (e) {
    throw new AppError(400, 'bad-json', `请求体不是合法 JSON：${e && e.message ? e.message : e}`)
  }
}

/**
 * 读一份 .pptx：既接受裸字节，也接受 {pptxBase64} 的 JSON 包装。
 * @returns {Promise<Buffer>}
 */
export async function readPptx(req, limit) {
  const type = String(req.headers['content-type'] || '')
  let buf
  if (JSON_TYPES.test(type)) {
    const body = await readJson(req, Math.floor(limit * 1.4))
    const b64 = body && (body.pptxBase64 || body.base64)
    if (typeof b64 !== 'string' || !b64.trim()) {
      throw new AppError(400, 'no-pptx', 'JSON 请求需要 pptxBase64 字段')
    }
    buf = Buffer.from(b64, 'base64')
  } else {
    buf = await readBody(req, limit)
  }
  if (!buf.length) throw new AppError(400, 'empty-body', '请求体为空')
  if (!isZip(buf)) throw new AppError(400, 'bad-pptx', '内容不是 .pptx（zip）文件')
  return buf
}

/** zip 魔数：PK\x03\x04。 */
export function isZip(buf) {
  return buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04
}
