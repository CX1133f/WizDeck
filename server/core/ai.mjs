/* ============================================================================
   server/core/ai.mjs — 上游模型调用（唯一持有密钥的地方）
   ----------------------------------------------------------------------------
   三条纪律，和改造前一致，只是从「桥」搬到了「后端」：

    1. **密钥只活在这个进程里**：来自环境变量或宿主注入的 provider。它不进
       任何响应体（`info` 只回 host / model / reason），不进日志，出错时先被
       `scrub()` 抹掉再出门。
    2. **上游地址有门**：只认 https；http 仅放行本机（Ollama / LM Studio 这类
       本地端点）。这条门防的是 SSRF —— 地址由部署方决定，但一个填错或被改的
       配置不该变成内网探测器。
    3. **错误说人话**：额度、鉴权、模型名、限流各给一句能照着做的话；认不出
       的给一句压缩过的原文，完整报文只进日志。

   可替换：`config.ai.provider` 允许宿主直接塞一个实现了
   `complete(messages, opts)` 的对象（TeacherWiz 自己的模型网关就是这条路），
   这时本文件的环境变量与 fetch 都不参与。
   ========================================================================== */
import { AppError } from './errors.mjs'
import { classifyNetworkError, readCompletion } from './ai-net.mjs'

const ENV = {
  baseUrl: 'WIZDECK_AI_BASE_URL',
  apiKey: 'WIZDECK_AI_API_KEY',
  model: 'WIZDECK_AI_MODEL',
}

/** 一整份稿子的 JSON 往往一次写完：带推理的模型常常超过两分钟。 */
export const DEFAULT_TIMEOUT_MS = 300_000

const LOOPBACK = /^(localhost|127(\.\d+){1,3}|\[::1\]|0\.0\.0\.0)$/i

/**
 * 上游地址的门：https 一律放行；http 只放行本机。
 * 返回 { ok, url } 或 { ok: false, reason }。
 */
export function checkEndpoint(raw) {
  let url
  try {
    url = new URL(String(raw || '').trim())
  } catch {
    return { ok: false, reason: '不是合法 URL' }
  }
  if (url.protocol === 'https:') return { ok: true, url }
  if (url.protocol === 'http:' && LOOPBACK.test(url.hostname)) return { ok: true, url }
  if (url.protocol !== 'http:') return { ok: false, reason: '只支持 http(s) 地址' }
  return { ok: false, reason: 'http:// 只允许本机地址（127.0.0.1 / localhost），其余必须 https' }
}

/**
 * 环境变量那一份配置。返回的对象**永不含密钥**——它会被 /health 直接序列化
 * 出去。密钥只有 `resolveProvider()` 在真正要调上游时就地读。
 */
export function aiConfig(env = process.env) {
  const out = { ok: false, host: '', endpoint: '', model: '', reason: '' }
  const base = String(env[ENV.baseUrl] || '').trim().replace(/\/+$/, '')
  const model = String(env[ENV.model] || '').trim()
  const key = String(env[ENV.apiKey] || '').trim()
  if (!base) {
    out.reason = `未配置 ${ENV.baseUrl}（例：https://api.openai.com/v1）`
    return out
  }
  const checked = checkEndpoint(base)
  if (!checked.ok) {
    out.reason = `${ENV.baseUrl}：${checked.reason}`
    return out
  }
  if (!model) {
    out.reason = `未配置 ${ENV.model}`
    return out
  }
  if (!key) {
    out.reason = `未配置 ${ENV.apiKey}`
    return out
  }
  return { ok: true, host: checked.url.host, endpoint: `${base}/chat/completions`, model, reason: '' }
}

/** 出门给 /health 与前端的那一份（没有密钥）。 */
export function publicAiInfo(cfg) {
  return { ok: !!cfg.ok, host: cfg.host || '', model: cfg.model || '', reason: cfg.ok ? '' : cfg.reason || '' }
}

/** 上游错误文本里可能夹着我们的密钥；出门前一律抹掉。 */
export function scrub(text, key) {
  const s = String(text == null ? '' : text)
  return key ? s.split(key).join('***') : s
}

/**
 * 上游常见错误 → 一句能照着做的话 + 一个机器可读的码。
 *
 * 认得的就四种：额度、鉴权、模型名、限流。认不出的不猜 —— 但也不把上游
 * 那几百字 JSON 甩给界面：界面那行只有 400px 宽，甩报文的结果是用户只看到
 * 一堵英文墙，看不出该做什么。上游原话照样出门，只是走 `raw`（进日志）。
 */
export function classifyUpstream(status, text) {
  const s = String(text || '')
  if (/free quota exhausted|quota exceeded|insufficient_quota|insufficient balance|arrears|billing not enabled|exceeded your current quota|额度|欠费/i.test(s)) {
    return {
      code: 'ai-quota',
      say: '模型服务的额度用尽了 —— 在模型服务平台充值（或换成付费账号）后重试，也可以换一个还有免费额度的模型',
    }
  }
  if (status === 401 || status === 403 || /invalid_api_key|invalid api-key|incorrect api key|access denied|forbidden|unauthorized/i.test(s)) {
    return {
      code: 'ai-auth',
      say: '密钥被上游拒绝 —— 确认密钥与地址同地域/同业务空间，且首尾没有多拷空格',
    }
  }
  if (status === 404 || /model_not_found|model does not exist|does not exist/i.test(s)) {
    return {
      code: 'ai-model',
      say: '上游没有这个模型名 —— 填控制台里的模型代码，例如 qwen3-max',
    }
  }
  if (status === 429) {
    return { code: 'ai-rate', say: '上游限流了 —— 稍后重试，或到控制台看并发/配额' }
  }
  return { code: 'ai-status', say: '' }
}

/** 生成错误对应的 HTTP 状态码。 */
const STATUS = {
  'ai-missing': 503,
  'ai-quota': 402,
  'ai-auth': 502,
  'ai-model': 502,
  'ai-rate': 429,
  'ai-unreachable': 502,
  /* 模型太慢（我们自己那道超时）不是「网关坏了」：504 更贴近它的意思。 */
  'ai-timeout': 504,
  'ai-shape': 502,
  'empty-response': 502,
  'not-json': 502,
  'bad-json': 502,
  'ai-truncated': 502,
}

export function aiError(code, detail, raw = '') {
  return new AppError(STATUS[code] || 502, code, detail, raw)
}

/** 模型爱把 JSON 包在围栏或一段客套话里；这里把它捞出来。 */
export function extractJson(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw aiError('empty-response', '模型没有返回内容')
  }
  let s = text.trim()
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) s = fence[1].trim()
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw aiError('not-json', '模型返回的不是 JSON')
  }
  try {
    return JSON.parse(s.slice(start, end + 1))
  } catch {
    throw aiError('bad-json', '模型返回的 JSON 解析不了')
  }
}

/** OpenAI 兼容的 chat/completions 客户端。只发 model + messages： */ 
/* temperature 会被部分新模型拒收，max_tokens 同理，少发一个字段就少一种 400。 */
function openAiProvider({ baseUrl, apiKey, model, host, timeoutMs = DEFAULT_TIMEOUT_MS, retries = 2 }) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
  return {
    model,
    host,
    async complete(messages, opts = {}) {
      const limit = Number(opts.timeoutMs) || timeoutMs
      /* 传输抖动重试。为什么必须：一页 SVG 要 300 秒，一次 `fetch failed` 就把这
         300 秒的产出连同那一页一起作废（真实跑里 3 页死了 2 页）。
         只重试**可能是抖动**的：连接错误 / 408 / 429 / 5xx。自己那道超时不重试
         —— 那是模型真的慢，再来一次只是多等 900 秒；4xx 语义错也不重试。 */
      const attempts = Number.isFinite(opts.retries) ? Math.max(0, opts.retries) : Math.max(0, retries)
      const onRetry = typeof opts.onRetry === 'function' ? opts.onRetry : null
      const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null
      /* 原文回调（第 1 阶段用它逐页提取）。只在调用方真的要的时候才往下传 ——
         第 2 阶段一页 SVG 300KB，每帧重传一遍全文是纯浪费。 */
      const onText = typeof opts.onText === 'function' ? opts.onText : null
      /* ★ 多带的请求字段（比如「关掉思考」的 enable_thinking）。有些端点不认，
         那就退回不带它的版本（见 tryOnce 里的退路）—— 宁可慢，也不能因为一个
         开关就让整稿出不来。 */
      const extra = (opts.body && typeof opts.body === 'object') ? opts.body : null
      for (let attempt = 0; ; attempt++) {
        const outcome = await tryOnce({ endpoint, model, apiKey, messages, limit, host, onProgress, onText, extra })
        if (outcome.ok) return { ...outcome.value, attempts: attempt + 1 }
        const retryable = outcome.retryable && attempt < attempts
        if (!retryable) throw outcome.error
        const waitMs = RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)]
        if (onRetry) {
          try { onRetry({ attempt: attempt + 1, waitMs, reason: outcome.error.message }) } catch { /* 观察者不影响重试 */ }
        }
        await sleep(waitMs)
      }
    },
  }
}

/* 两次退避：2 秒、8 秒。第三次还不行就当它是真坏了，报给调用方。 */
const RETRY_BACKOFF_MS = [2_000, 8_000]
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 「要不要让模型先想」——请求体里那个可选字段。
 *
 * 取值：on / off / auto。auto 不带任何字段（让模型按它自己的默认来）。
 *
 * 为什么值得单列一个：带 thinking 的推理模型，规划这一步**三分之二的时间花在
 * 「想」上**（实测 kimi-k3：9 页大纲 185 秒里 123 秒是思考，剩下 81 秒才是正文）。
 * 逐页画版面是「照着合同执行」，思考的边际收益低得多。
 *
 * ★ 端点不认这个字段时，ai.mjs 会自动摘掉它重问一次（见 tryOnce 的退路）——
 *   所以这是个**优化**，不是一个「必须支持」的要求。
 */
export function thinkingBody(mode) {
  const m = String(mode || 'auto').toLowerCase()
  if (m === 'on') return { enable_thinking: true }
  if (m === 'off') return { enable_thinking: false }
  return null
}

/** 一次请求的成败；`retryable` 决定这条错误值不值得再来一次。 */
async function tryOnce({ endpoint, model, apiKey, messages, limit, host, onProgress, onText = null, stream = true, extra = null }) {
  let res
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(limit),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      /* 为什么带 stream:true：Node 内置 fetch 的 bodyTimeout / headersTimeout
         默认都是 300 秒，而 AbortSignal.timeout **管不到它们** —— 写一整页 SVG
         要 900 秒时，无论代码里写多少超时都会在 300 秒处被 undici 掐断，
         抛出一句没头没尾的「fetch failed」。改走流式之后，响应头一到就 flush、
         正文一帧一帧地来，「两帧之间隔多久」就不再超时。 */
      body: JSON.stringify({
        model, messages,
        ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
        /* 多带的字段放最后：它们是**可选**的开关，不是这个端点必须认识的东西。 */
        ...(extra && typeof extra === 'object' ? extra : {}),
      }),
    })
  } catch (e) {
    const judged = classifyNetworkError(e, { limitMs: limit, host })
    return {
      ok: false,
      retryable: judged.retryable,
      error: aiError(judged.code === 'ai-timeout' ? 'ai-timeout' : 'ai-unreachable', `调用 ${host} 失败：${judged.say}`,
        scrub(`${judged.code}: ${judged.reason || (e && e.message) || ''}`, apiKey).slice(0, 300)),
    }
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    /* 不是每个兼容端点都认 stream:true（有的会 400）。这时候退回非流式再问
       一次 —— 宁可慢，也不能因为上游少一个能力就让整稿出不来。 */
    if (stream && (res.status === 400 || res.status === 422) && /stream/i.test(text)) {
      return tryOnce({ endpoint, model, apiKey, messages, limit, host, onProgress, onText, stream: false, extra })
    }
    /* ★ 同一条退路，第二个用法：上游**不认我们多带的字段**（比如 enable_thinking）。
       报错形状还是 400/422 —— 这时把那些字段摘掉再问一次，模型就按它自己的默认来
       （该思考的照思考）。只退一次，不会变成无休止的重试。 */
    if (extra && Object.keys(extra).length && (res.status === 400 || res.status === 422)) {
      return tryOnce({ endpoint, model, apiKey, messages, limit, host, onProgress, onText, stream, extra: null })
    }
    const kind = classifyUpstream(res.status, text)
    const raw = scrub(text, apiKey)
    const tail = kind.say || (raw.replace(/\s+/g, ' ').trim().slice(0, 140) || '上游没有说原因')
    return {
      ok: false,
      retryable: res.status === 408 || res.status === 429 || res.status >= 500,
      error: aiError(kind.code, `${host} 返回 ${res.status}：${tail}`, raw.slice(0, 600)),
    }
  }

  let completion
  try {
    /* ★ 这一次尝试**从头开始**：先通知观察者「之前收到的作废」。
       为什么必须有这一步：这一层是传输层，它会在抖动时重发一次（换句话说，
       上游会把同一份计划从头写一遍）。第 1 阶段的增量提取器已经交出去过
       几页了 —— 不清掉的话，用户会看到「第 1 页」出现两次。
       规划校验不过后的第二轮也走这里，效果一样。 */
    if (onText) { try { onText('', { reset: true }) } catch { /* 观察者不影响读取 */ } }
    completion = await readCompletion(res, { onProgress, onText })
  } catch (e) {
    /* 流里带着 error 帧：上游明说了原因，不是网络问题。 */
    if (e && e.upstreamStreamError) {
      return { ok: false, retryable: false, error: aiError('ai-status', `${host} 在响应里报错：${e.message}`) }
    }
    /* 流读到一半断了：还是网络层，用同一套翻译。 */
    const judged = classifyNetworkError(e, { limitMs: limit, host })
    return {
      ok: false,
      retryable: judged.retryable,
      error: aiError(judged.code === 'ai-timeout' ? 'ai-timeout' : 'ai-unreachable', `调用 ${host} 失败：${judged.say}`,
        scrub(`${judged.code}: ${judged.reason || (e && e.message) || ''}`, apiKey).slice(0, 300)),
    }
  }

  const flat = completion.text
  if (typeof flat !== 'string' || !flat.trim()) {
    /* 空正文多半是网关抖动或安全过滤，值得再来一次。 */
    return { ok: false, retryable: true, error: aiError('empty-response', `${host} 没有返回正文`) }
  }
  return {
    ok: true,
    value: {
      text: flat,
      model,
      host,
      truncated: completion.finishReason === 'length',
      usage: completion.usage || null,
    },
  }
}

/**
 * 这一次请求用哪个 provider。
 * 优先级：宿主注入的 provider → 环境变量。都没有就抛 503，措辞点明缺哪一项。
 */
export function resolveProvider(config = {}, env = process.env) {
  const injected = config.provider
  if (injected && typeof injected.complete === 'function') {
    return {
      ok: true,
      model: injected.model || 'host',
      host: injected.host || 'host',
      provider: injected,
      info: { ok: true, host: injected.host || 'host', model: injected.model || 'host', reason: '' },
    }
  }
  const cfg = aiConfig(env)
  if (!cfg.ok) {
    const failure = aiError('ai-missing', `后端没有配置模型：${cfg.reason}`)
    return { ok: false, model: '', host: '', provider: null, info: publicAiInfo(cfg), reason: failure.detail }
  }
  const primary = openAiProvider({
    baseUrl: String(env[ENV.baseUrl] || '').trim(),
    apiKey: String(env[ENV.apiKey] || '').trim(),
    model: cfg.model,
    host: cfg.host,
    timeoutMs: config.timeoutMs,
  })
  return { ok: true, model: cfg.model, host: cfg.host, provider: primary, info: publicAiInfo(cfg) }
}

/** 调一次模型并把它回的内容解析成 JSON；解析失败与截断各自有话说。 */
export async function completeJson(provider, messages, opts = {}) {
  const r = await provider.complete(messages, opts)  /* finish_reason=length：模型被自己的长度上限截断，JSON 必然残缺。这是**另一
     种病**，不该报成「模型返回的不是 JSON」——那会把人引到地址/模型名上去。 */
  if (r.truncated) {
    try {
      return { json: extractJson(r.text), model: r.model, host: r.host, usage: r.usage, truncated: true }
    } catch {
      throw aiError(
        'ai-truncated',
        `${r.host} 的回复被它自己的长度上限截断（finish_reason=length），JSON 残缺：把页数调小重试，或换输出更长的模型`,
      )
    }
  }
  try {
    return { json: extractJson(r.text), model: r.model, host: r.host, usage: r.usage, truncated: false }
  } catch (e) {
    /* 解析失败时补上是谁回的：只说「不是 JSON」，排查的人不知道去问哪个上游。 */
    if (e instanceof AppError) throw aiError(e.code, `${r.host}：${e.detail}`)
    throw e
  }
}
