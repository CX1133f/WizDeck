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
function openAiProvider({ baseUrl, apiKey, model, host, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
  return {
    model,
    host,
    async complete(messages, opts = {}) {
      const limit = Number(opts.timeoutMs) || timeoutMs
      let res
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          signal: AbortSignal.timeout(limit),
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model, messages }),
        })
      } catch (e) {
        const why = e && e.name === 'TimeoutError'
          ? `超过 ${Math.round(limit / 1000)} 秒没有响应`
          : (e && e.message) || String(e)
        throw aiError('ai-unreachable', `调用 ${host} 失败：${scrub(String(why), apiKey).slice(0, 200)}`)
      }

      const text = await res.text().catch(() => '')
      if (!res.ok) {
        const kind = classifyUpstream(res.status, text)
        const raw = scrub(text, apiKey)
        const tail = kind.say || (raw.replace(/\s+/g, ' ').trim().slice(0, 140) || '上游没有说原因')
        throw aiError(kind.code, `${host} 返回 ${res.status}：${tail}`, raw.slice(0, 600))
      }

      let payload
      try {
        payload = JSON.parse(text)
      } catch {
        throw aiError('ai-shape', `${host} 的响应不是 JSON`)
      }
      const choice = payload && payload.choices && payload.choices[0]
      const content = choice && choice.message && choice.message.content
      // 有些兼容端点把正文放在 content 数组里（多段），拼起来
      const flat = Array.isArray(content)
        ? content.map((p) => (typeof p === 'string' ? p : (p && p.text) || '')).join('')
        : content
      if (typeof flat !== 'string' || !flat.trim()) {
        throw aiError('empty-response', `${host} 没有返回正文`)
      }
      const truncated = !!choice && choice.finish_reason === 'length'
      return { text: flat, model, host, truncated, usage: payload.usage || null }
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
  const r = await provider.complete(messages, opts)
  /* finish_reason=length：模型被自己的长度上限截断，JSON 必然残缺。这是**另一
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
