/* ============================================================================
   server/http/respond.mjs — 响应：JSON、字节、错误
   ----------------------------------------------------------------------------
   一个统一的错误出口很重要：调用方（前端、TeacherWiz、curl）只认一种形状

       { "ok": false, "error": "ai-quota", "detail": "…给人看的一句话…" }

   HTTP 状态码同时是对的（402 是「要付钱」，不是 500）。`code` 稳定、可分支；
   `detail` 是给人读的中文；上游的原话只在服务端日志里（`raw`）。

   日志里抹掉密钥：这一层拿不到密钥，只拿得到「已经抹过」的错误对象。
   ========================================================================== */
import { AppError } from '../core/errors.mjs'

const JSON_TYPE = 'application/json; charset=utf-8'

export function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': JSON_TYPE,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(body)
}

export function sendText(res, status, text, headers = {}) {
  const body = String(text)
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(body)
}

/** 文件名同时给 ASCII 回退与 RFC 5987 的 UTF-8 版本。 */
export function contentDisposition(fileName) {
  const ascii = String(fileName).replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
}

export function sendBytes(res, bytes, { contentType, fileName, status = 200, headers = {} } = {}) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  res.writeHead(status, {
    'Content-Type': contentType || 'application/octet-stream',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    ...(fileName ? { 'Content-Disposition': contentDisposition(fileName) } : {}),
    ...headers,
  })
  res.end(buf)
}

export function sendNoContent(res, status = 204) {
  res.writeHead(status, { 'Cache-Control': 'no-store' })
  res.end()
}

/** 唯一错误出口。已知错误按它的 status/code 回；未知错误一律 500 且不泄漏堆栈。 */
export function sendError(res, err, ctx = {}) {
  const known = err instanceof AppError || (err && typeof err.status === 'number' && err.code)
  const status = known ? Number(err.status) || 500 : 500
  const code = known ? String(err.code) : 'internal-error'
  const detail = known
    ? String(err.detail || err.message || '请求失败')
    : '服务内部出错——具体原因见服务端日志'
  if (ctx.log) {
    const raw = err && err.raw ? ` raw=${String(err.raw).slice(0, 500)}` : ''
    const stack = status >= 500 && err && err.stack ? `\n${err.stack}` : ''
    ctx.log(`[${status} ${code}] ${detail}${raw}${stack}`)
  }
  if (res.headersSent) {
    try { res.end() } catch { /* ignore */ }
    return
  }
  sendJson(res, status, { ok: false, error: code, detail })
}

export function sendMethodNotAllowed(res, allow = '') {
  sendJson(res, 405, { ok: false, error: 'method-not-allowed', detail: '这个地址不支持该请求方法' }, allow ? { Allow: allow } : {})
}

export function sendNotFound(res) {
  sendJson(res, 404, { ok: false, error: 'not-found', detail: '没有这个接口' })
}
