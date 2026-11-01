/* ============================================================================
   server/core/errors.mjs — 一种错误，两个读者
   ----------------------------------------------------------------------------
   一个错误同时要满足两类读者：
     · 机器（前端、调用方的代码）：一个稳定的 `code` 与 HTTP `status`；
     · 人（界面那行只有几百像素宽）：一句**能照着做**的中文。
   上游的原始报文（可能几百字 JSON、还夹着别人的信息）放在 `raw` 里，只进服务
   端日志，绝不进 `detail`。

   为什么不用 Error 子类层层继承：这一层的所有失败都是「这一次请求没成」，
   差异只在状态码与措辞。一个类 + 三个字段，调用方 `instanceof AppError`
   就能分别处理，不必认识十种异常类型。
   ========================================================================== */

export class AppError extends Error {
  /**
   * @param {number} status HTTP 状态码
   * @param {string} code   机器可读的错误码（前端据此分支，不改措辞）
   * @param {string} detail 给人看的一句话（已经是成句中文）
   * @param {string} [raw]  上游/库的原始信息，只进日志
   */
  constructor(status, code, detail, raw = '') {
    super(detail)
    this.name = 'AppError'
    this.status = status
    this.code = code
    this.detail = detail
    this.raw = raw
  }
}

/** 常见错误的构造器，省得每次重复三个参数。 */
export const errors = {
  badRequest: (code, detail) => new AppError(400, code, detail),
  notFound: (detail) => new AppError(404, 'not-found', detail),
  unauthorized: (detail) => new AppError(401, 'unauthorized', detail),
  conflict: (code, detail) => new AppError(409, code, detail),
  unprocessable: (code, detail, raw) => new AppError(422, code, detail, raw),
  unavailable: (code, detail, raw) => new AppError(503, code, detail, raw),
  tooLarge: (code, detail) => new AppError(413, code, detail),
}
