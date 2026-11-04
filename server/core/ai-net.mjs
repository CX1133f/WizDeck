/* ============================================================================
   server/core/ai-net.mjs — 上游调用的网络层
   ----------------------------------------------------------------------------
   这一层只干两件事，两件都因为「上游会慢、会断、会抖」：

   1. **把 Node 的原始异常翻译成人话**。
      Node 的 fetch 抛出来的是 `TypeError: fetch failed` —— 一句没有信息量的
      英文，真正的原因藏在 `cause` 里（ECONNRESET / UND_ERR_BODY_TIMEOUT /
      CERT_HAS_EXPIRED …）。取 `e.message` 的写法丢掉了 `cause`，于是界面上
      只剩「fetch failed」：既不知道是什么错，也不知道下一步该做什么。

   2. **把上游的响应读成一段文本**，流式与非流式都吃。
      为什么必须走流式：Node 内置 fetch（undici）的 `headersTimeout` 与
      `bodyTimeout` 默认都是 **300 秒**，而 `AbortSignal.timeout` **管不到它们**
      —— 它只管「整个请求」，管不到「响应头什么时候到」「两帧之间隔多久」。
      所以一条「写一整页 SVG」的请求（实测要 900 秒）无论代码里写多少超时，
      都会在 300 秒处被 undici 自己掐断，抛出一句没头没尾的 `fetch failed`。
      改用流式（SSE）之后，响应头一到就 flush、正文一帧一帧地来，
      「两次数据之间隔多久」就不再超时 —— 上游慢慢写多久都行。

   零依赖：只用 Node 标准库。
   ========================================================================== */

/** 提示语里用「多少秒」说话时的兜底值。 */
const DEFAULT_LIMIT_MS = 300_000

/**
 * 网络原因 → 一句人话 + 要不要再来一次。
 *
 * 「要不要再来一次」是这里最要紧的判断：DNS 解析不出来、证书验不过，
 * 再来三次也还是那样（白等 10 秒，还让人以为程序卡住了）；而连接被重置、
 * 响应体超时这类**真抖动**，才是重试能救的。
 *
 * @param {unknown} err        fetch 抛出来的东西
 * @param {{limitMs?: number, host?: string}} opts
 * @returns {{code: string, say: string, retryable: boolean, reason: string}}
 */
export function classifyNetworkError(err, opts = {}) {
  const limitMs = Number(opts.limitMs) || DEFAULT_LIMIT_MS
  const limitSec = Math.round(limitMs / 1000)
  const cause = (err && err.cause) ? err.cause : null
  const code = String((cause && (cause.code || cause.name)) || '')
  const reason = String((cause && cause.message) || (err && err.message) || '')

  /* 自己那道超时（AbortSignal.timeout）不算网络故障：它是「模型真的慢」。 */
  if ((err && (err.name === 'TimeoutError' || err.name === 'AbortError')) || code === 'TimeoutError') {
    return {
      code: 'ai-timeout',
      say: `超过 ${limitSec} 秒没有响应 —— 这是模型太慢，不是网络断了`,
      retryable: false,
      reason,
    }
  }

  const table = {
    UND_ERR_BODY_TIMEOUT: {
      say: `模型 ${limitSec} 秒没有吐出新内容，这条连接被掐断了（上游网关通常给单次请求 5 分钟上限）`,
      retryable: true,
    },
    UND_ERR_HEADERS_TIMEOUT: {
      say: `模型 ${limitSec} 秒没有开始应答，这条连接被掐断了`,
      retryable: true,
    },
    UND_ERR_CONNECT_TIMEOUT: { say: '连不上这个地址（连接超时）', retryable: true },
    UND_ERR_SOCKET: { say: '连接被上游断开了', retryable: true },
    ECONNRESET: { say: '连接被上游断开了', retryable: true },
    EPIPE: { say: '连接在上游那端被关掉了', retryable: true },
    ETIMEDOUT: { say: '连接超时了', retryable: true },
    ECONNREFUSED: { say: '连不上这个地址（对方没有在监听这个端口）', retryable: true },
    EAI_AGAIN: { say: '域名解析暂时失败（DNS 抖动）', retryable: true },
    ERR_TLS_HANDSHAKE_TIMEOUT: { say: 'TLS 握手超时 —— 中间有代理，或者网络不通', retryable: true },
    ENOTFOUND: {
      say: '这个域名解析不出来 —— 检查地址有没有拼错，或本机 DNS 是否正常',
      retryable: false,
    },
    CERT_HAS_EXPIRED: {
      say: '上游的证书已经过期 —— 这是对方该换证书的事；换个地址或联系他们',
      retryable: false,
    },
    ERR_TLS_CERT_ALTNAME_INVALID: {
      say: '证书上的域名和地址对不上 —— 地址可能拼错了',
      retryable: false,
    },
    DEPTH_ZERO_SELF_SIGNED_CERT: {
      say: '证书是自己签的，系统不认 —— 这条地址不该直接用 https',
      retryable: false,
    },
    SELF_SIGNED_CERT_IN_CHAIN: { say: '证书链里有自签证书，系统不认', retryable: false },
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: {
      say: '证书链验不过 —— 可能是系统时间不对，或缺少中间证书',
      retryable: false,
    },
  }
  const hit = table[code]
  if (hit) return { code: code || 'ai-unreachable', say: hit.say, retryable: hit.retryable, reason }

  /* 认不出 code 的时候退到文案：undici 有几条错误只带文案不带 code。 */
  if (/Failed to parse URL/i.test(reason)) {
    return {
      code: 'ai-url',
      say: '地址不是合法的 URL —— 检查有没有漏掉 https://',
      retryable: false,
      reason,
    }
  }
  if (/socket hang up/i.test(reason)) {
    return { code: 'ai-unreachable', say: '连接被上游断开了', retryable: true, reason }
  }
  if (/network is unreachable/i.test(reason)) {
    return { code: 'ai-unreachable', say: '网络不可达', retryable: true, reason }
  }
  return {
    code: 'ai-unreachable',
    say: '网络层失败（原因不明）',
    retryable: true,
    reason,
  }
}

/** 正文里可能是字符串，也可能是多段数组（有的兼容端点这么回）。 */
export function flattenContent(content) {
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === 'string' ? p : (p && p.text) || '')).join('')
  }
  return content
}

/**
 * 把上游的响应读成一段文本。
 *
 * 流式（SSE）时逐帧累加 `delta.content`；非流式时按普通 JSON 解析。
 * 两种都支持，是因为**不是每个兼容端点都认 `stream: true`** —— 认的走流式，
 * 不认的走 JSON，调用方拿到的形状一样。
 *
 * @param {Response} res
 * @param {{onProgress?: (info: {chars: number, ms: number}) => void,
 *          onText?: (text: string, meta: {reset: boolean}) => void}} opts
 *
 * `onText` 是**原文回调**：每收到一点正文就把「到目前为止的全文」交给调用方。
 * 为什么单开一个回调而不把它塞进 onProgress：onProgress 每 1.5 秒报一次，
 * 而第 2 阶段一页 SVG 有 300KB —— 每 1.5 秒重传一遍全文是纯浪费。第 1 阶段
 * 的计划只有几十 KB，但它要的是**逐字增长**的原文，不是每 1.5 秒一个快照。
 */
export async function readCompletion(res, opts = {}) {
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null
  const onText = typeof opts.onText === 'function' ? opts.onText : null
  const contentType = String((res.headers && res.headers.get && res.headers.get('content-type')) || '')
  if (!contentType.includes('text/event-stream')) {
    const text = await res.text()
    let payload = null
    try { payload = JSON.parse(text) } catch { payload = null }
    if (!payload) return { text: '', usage: null, finishReason: null, streamed: false }
    const choice = payload.choices && payload.choices[0]
    const content = choice && choice.message && choice.message.content
    /* 非流式：一次性给全文。调用方要的是「增量」，这里只能给一个终点快照。 */
    if (onText) { try { onText(flattenContent(content), { reset: false }) } catch { /* 观察者不影响读取 */ } }
    return {
      text: flattenContent(content),
      usage: payload.usage || null,
      finishReason: (choice && choice.finish_reason) || null,
      streamed: false,
    }
  }

  /* ── 流式：data: {json} 一帧一帧来 ──────────────────────────────────
     帧可以跨 chunk 断开，所以这里按「攒够一行」来切，而不是按 chunk 切。 */
  const reader = res.body && res.body.getReader ? res.body.getReader() : null
  if (!reader) return { text: '', usage: null, finishReason: null, streamed: true }

  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  let usage = null
  let finishReason = null
  let reasoningChars = 0
  const startedAt = Date.now()
  /* 0 = 还没报过进度。第一次**立刻**报（界面马上知道连上了），之后每 1.5 秒报一次。 */
  let lastProgressAt = 0

  const handleFrame = (line) => {
    const payload = line.slice(5).trim()
    if (!payload) return
    if (payload === '[DONE]') return
    let obj = null
    try { obj = JSON.parse(payload) } catch { return }
    if (obj && obj.error) {
      const msg = (obj.error && (obj.error.message || obj.error.code)) || '上游在流里报错'
      const e = new Error(String(msg))
      e.upstreamStreamError = true
      throw e
    }
    if (obj && obj.usage) usage = obj.usage
    const choice = obj && obj.choices && obj.choices[0]
    if (!choice) return
    if (choice.finish_reason) finishReason = choice.finish_reason
    const delta = choice.delta || {}
    if (delta.content) {
      text += flattenContent(delta.content)
      /* 原文回调：每帧给一次「到目前为止的全文」。第 1 阶段靠它逐页提取，
         第 2 阶段不接这个回调（300KB 的 SVG 没必要每帧重传）。 */
      if (onText) { try { onText(text, { reset: false }) } catch { /* 观察者不影响读取 */ } }
    }
    /* 推理模型的思考过程不混进正文（它是给人看的，不是版面），但计入进度。 */
    if (delta.reasoning_content) reasoningChars += String(delta.reasoning_content).length
  }

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let nl = buffer.indexOf('\n')
    while (nl >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '')
      buffer = buffer.slice(nl + 1)
      if (line.startsWith('data:')) handleFrame(line)
      nl = buffer.indexOf('\n')
    }
    if (onProgress) {
      const now = Date.now()
      /* 进度不需要太密：第一次立刻报，之后每 1.5 秒报一次就够界面显示「还在动」。 */
      if (!lastProgressAt || now - lastProgressAt >= 1500) {
        lastProgressAt = now
        /* 思考的字数也报上去。为什么：推理模型（kimi-k3 这类）会先「想」一两分钟
           才吐正文 —— 只报正文的话，这段时间里进度一直是 0，界面看着就像卡住了。
           把「想了多少字」也算进去，界面才能说清它是在思考还是真的不动了。 */
        try { onProgress({ chars: text.length, reasoningChars, ms: now - startedAt }) } catch { /* 观察者不影响读取 */ }
      }
    }
  }
  buffer += decoder.decode()
  const tail = buffer.replace(/\r$/, '')
  if (tail.startsWith('data:')) handleFrame(tail)

  return {
    text,
    usage,
    finishReason,
    streamed: true,
    reasoningChars,
  }
}
