/* ============================================================================
   server/http/router.mjs — 一个够用的路由（零依赖）
   ----------------------------------------------------------------------------
   为什么不用 Express：不是反对它，而是这个服务的**可嵌入**是硬要求。最终它要
   挂进 TeacherWiz，而那是别人的框架、别人的版本、别人的中间件栈。核心逻辑做成
   不依赖框架的纯模块以后，只剩这一层薄薄的映射：换到 Express 只需
   `app.use('/api', (req,res) => handler(req,res))` —— 因为 Node 的 req/res 就是
   Express 的 req/res。

   这一层只做三件事：按 method + 路径段匹配、把 :param 取出来、把 ?query 解好。
   其余（解析体、错误、CORS）在兄弟文件里，各管一件事。
   ========================================================================== */

export class Router {
  constructor() {
    /** @type {{method: string, segments: string[], handler: Function, pattern: string}[]} */
    this.routes = []
  }

  /**
   * @param {'GET'|'POST'|'PUT'|'DELETE'|'PATCH'} method
   * @param {string} pattern 例如 '/decks/:id/export'
   * @param {(ctx: object) => any} handler
   */
  add(method, pattern, handler) {
    const segments = String(pattern).split('/').filter(Boolean)
    if (!segments.length) throw new Error(`空路由：${pattern}`)
    this.routes.push({ method: method.toUpperCase(), segments, handler, pattern })
    return this
  }

  get(pattern, handler) { return this.add('GET', pattern, handler) }
  post(pattern, handler) { return this.add('POST', pattern, handler) }
  put(pattern, handler) { return this.add('PUT', pattern, handler) }
  patch(pattern, handler) { return this.add('PATCH', pattern, handler) }
  delete(pattern, handler) { return this.add('DELETE', pattern, handler) }

  /** 匹配成功返回 { handler, params, pattern }，否则 null。 */
  match(method, pathname) {
    const want = String(method || 'GET').toUpperCase()
    // HEAD 走 GET 的处理，响应体由 respond 层丢弃；这符合 HTTP 语义。
    const effective = want === 'HEAD' ? 'GET' : want
    const parts = String(pathname).split('/').filter(Boolean)
    let methodMismatch = false
    for (const route of this.routes) {
      if (route.method !== effective) {
        if (this.#sameShape(route.segments, parts)) methodMismatch = true
        continue
      }
      const params = this.#paramsOf(route.segments, parts)
      if (params) return { handler: route.handler, params, pattern: route.pattern }
    }
    return methodMismatch ? { methodNotAllowed: true } : null
  }

  #sameShape(segments, parts) {
    if (segments.length !== parts.length) return false
    return segments.every((s, i) => s.startsWith(':') || s === parts[i])
  }

  #paramsOf(segments, parts) {
    if (segments.length !== parts.length) return null
    const params = {}
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]
      if (seg.startsWith(':')) {
        if (!parts[i]) return null
        params[seg.slice(1)] = decodeURIComponent(parts[i])
      } else if (seg !== parts[i]) {
        return null
      }
    }
    return params
  }
}
