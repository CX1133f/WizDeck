/* ============================================================================
   server/core/ai-settings.mjs — 网页可改的模型配置（运行时 + 落盘）
   ----------------------------------------------------------------------------
   环境变量仍然是部署方的默认值；这个模块让本机用户能在网页里改它，而不必停
   服务、改环境、再重启。两条配置同时存在时的优先级：

       宿主注入的 provider  >  网页保存的配置  >  环境变量

   网页保存的配置写在 `dataDir/ai-settings.json`，文件本身是服务端的秘密：
     · GET /settings/ai 只回 baseUrl/model/keySet，**永不回 apiKey**；
     · 错误信息里出现的密钥由 ai.mjs 的 scrub() 抹掉；
     · 文件按 0600 创建（Windows 上尽力而为），data/ 应视为敏感目录。

   为什么不做成把密钥放进 localStorage 再随请求发：那等于把长期密钥交给页面，
   任何一个 XSS 都能读走。这里密钥只在「保存」这一刻经过浏览器，之后一直住在
   服务端；下一次生成不需要它再出门。
   ========================================================================== */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { aiConfig, checkEndpoint, resolveProvider } from './ai.mjs'
import { AppError } from './errors.mjs'

const FILE = 'ai-settings.json'
const MAX = { baseUrl: 500, model: 200, apiKey: 2_000 }
const clean = (v) => String(v == null ? '' : v).trim()

/** 地址只到 /v1 为止；把整条 chat/completions 填进来会拼出两条路径。 */
function normalizeBase(raw) {
  const value = clean(raw)
  if (!value) throw new AppError(400, 'missing-base-url', '请填写模型服务地址，例如 https://api.openai.com/v1')
  if (value.length > MAX.baseUrl) throw new AppError(400, 'bad-base-url', '模型服务地址过长')
  const checked = checkEndpoint(value)
  if (!checked.ok) throw new AppError(400, 'bad-base-url', `模型服务地址不可用：${checked.reason}`)
  if (checked.url.search || checked.url.hash) {
    throw new AppError(400, 'bad-base-url', '模型服务地址不要带查询参数或 # 片段')
  }
  if (/\/chat\/completions\/?$/i.test(checked.url.pathname)) {
    throw new AppError(400, 'bad-base-url', '模型服务地址填到 /v1 为止，不要带 /chat/completions')
  }
  return String(checked.url).replace(/\/+$/, '')
}

function normalizeModel(raw) {
  const value = clean(raw)
  if (!value) throw new AppError(400, 'missing-model', '请填写模型名，例如 gpt-4o-mini')
  if (value.length > MAX.model) throw new AppError(400, 'bad-model', '模型名过长')
  if (/[\r\n]/.test(value)) throw new AppError(400, 'bad-model', '模型名不能换行')
  return value
}

function normalizeKey(raw) {
  const value = clean(raw)
  if (!value) return ''
  if (value.length > MAX.apiKey) throw new AppError(400, 'bad-api-key', '密钥过长')
  if (/[\r\n]/.test(value)) throw new AppError(400, 'bad-api-key', '密钥不能换行')
  return value
}

function runtimeEnv(s) {
  return {
    WIZDECK_AI_BASE_URL: s.baseUrl,
    WIZDECK_AI_API_KEY: s.apiKey,
    WIZDECK_AI_MODEL: s.model,
  }
}

function envSettings(env) {
  return {
    baseUrl: clean(env.WIZDECK_AI_BASE_URL).replace(/\/+$/, ''),
    apiKey: clean(env.WIZDECK_AI_API_KEY),
    model: clean(env.WIZDECK_AI_MODEL),
  }
}

/**
 * @param {{
 *   dataDir: string,
 *   env?: Record<string,string|undefined>,
 *   provider?: object|null,
 *   timeoutMs?: number,
 *   enabled?: boolean,
 *   log?: (line: string) => void,
 * }} opts
 */
export async function createAiSettings(opts) {
  const file = path.join(opts.dataDir, FILE)
  const env = opts.env || process.env
  const hostProvider = opts.provider || null
  const timeoutMs = Number(opts.timeoutMs) || 300_000
  const enabled = opts.enabled !== false
  const log = opts.log || (() => {})
  const envCfg = envSettings(env)
  let runtime = null

  /* 文件损坏/不完整就当成没配：服务仍能起来，环境变量仍然可用。 */
  if (enabled) {
    try {
      const raw = JSON.parse(await fs.readFile(file, 'utf8'))
      const baseUrl = normalizeBase(raw.baseUrl)
      const model = normalizeModel(raw.model)
      const apiKey = normalizeKey(raw.apiKey)
      if (apiKey) {
        runtime = {
          baseUrl,
          model,
          apiKey,
          updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
        }
      }
    } catch (e) {
      if (e && e.code !== 'ENOENT') log(`[ai-settings] 已忽略读不出来的配置：${e.message || e}`)
    }
  }

  function decorate(resolved, src) {
    return {
      ...resolved,
      source: src,
      info: { ...(resolved.info || {}), source: src },
    }
  }

  /** 生成/健康检查真正用的那一份；每次调用都按当前设置重新解析。 */
  function resolve() {
    if (hostProvider) return decorate(resolveProvider({ provider: hostProvider, timeoutMs }), 'host')
    if (runtime) return decorate(resolveProvider({ timeoutMs }, runtimeEnv(runtime)), 'web')
    return decorate(resolveProvider({ timeoutMs }, env), aiConfig(env).ok ? 'env' : 'none')
  }

  function publicState() {
    const resolved = resolve()
    const src = resolved.source
    const cfg = src === 'web' ? runtime : (src === 'env' ? envCfg : { baseUrl: '', model: '', apiKey: '' })
    return {
      configured: !!resolved.ok,
      source: src,
      baseUrl: src === 'host' ? '' : (cfg.baseUrl || ''),
      model: src === 'host' ? (resolved.info.model || 'host') : (cfg.model || ''),
      keySet: src === 'host' ? false : !!cfg.apiKey,
      updatedAt: src === 'web' ? runtime.updatedAt : '',
      canConfigure: enabled && !hostProvider,
      lockedReason: hostProvider
        ? '模型由宿主注入，网页不能修改'
        : (!enabled ? '网页配置已由服务端关闭（WIZDECK_AI_WEB_CONFIG=0）' : ''),
      reason: resolved.info && resolved.info.reason ? resolved.info.reason : '',
    }
  }

  function merged(input) {
    const baseUrl = normalizeBase(input.baseUrl || runtime?.baseUrl || envCfg.baseUrl)
    const model = normalizeModel(input.model || runtime?.model || envCfg.model)
    const apiKey = normalizeKey(input.apiKey) || runtime?.apiKey || envCfg.apiKey
    if (!apiKey) throw new AppError(400, 'missing-api-key', '请填写 API Key')
    return { baseUrl, model, apiKey }
  }

  async function write(next) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`
    const body = JSON.stringify({ format: 'wizdeck/ai-settings', version: 1, ...next }, null, 2)
    try {
      await fs.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 })
      await fs.rename(tmp, file)
    } catch (e) {
      /* 失败时别把含密钥的临时文件留在 data/ 里。 */
      await fs.rm(tmp, { force: true }).catch(() => {})
      throw e
    }
    try { await fs.chmod(file, 0o600) } catch { /* Windows 上尽力而为 */ }
  }

  async function save(input = {}) {
    if (!enabled) throw new AppError(403, 'ai-config-disabled', '网页配置已由服务端关闭')
    if (hostProvider) throw new AppError(409, 'ai-config-locked', '模型由宿主注入，网页不能修改')
    const next = merged(input)
    next.updatedAt = new Date().toISOString()
    await write(next)
    runtime = next
    log(`[ai-settings] 已保存网页配置：${next.baseUrl} · ${next.model}`)
    return publicState()
  }

  async function clear() {
    if (hostProvider) throw new AppError(409, 'ai-config-locked', '模型由宿主注入，网页不能修改')
    await fs.rm(file, { force: true })
    runtime = null
    log('[ai-settings] 已清除网页配置')
    return publicState()
  }

  /**
   * 用「还没保存的草稿」调一次上游。密钥留空时沿用已保存的 / 环境里的那一把，
   * 所以改成同一个服务上的另一个模型不必重新粘贴密钥。
   */
  async function test(input = {}) {
    if (!enabled) throw new AppError(403, 'ai-config-disabled', '网页配置已由服务端关闭')
    if (hostProvider) throw new AppError(409, 'ai-config-locked', '模型由宿主注入，网页不能修改')
    const draft = merged(input)
    const resolved = resolveProvider({ timeoutMs }, runtimeEnv(draft))
    if (!resolved.ok) throw new AppError(503, 'ai-missing', resolved.reason || '模型配置不完整')
    const started = Date.now()
    const reply = await resolved.provider.complete(
      [{ role: 'user', content: '这是一次连接测试。只回复 OK 两个字母，不要解释。' }],
      { timeoutMs: Math.min(timeoutMs, 30_000) },
    )
    return {
      ok: true,
      model: reply.model || draft.model,
      host: reply.host || resolved.host,
      reply: String(reply.text || '').slice(0, 80),
      ms: Date.now() - started,
    }
  }

  return {
    file,
    resolve,
    public: publicState,
    save,
    clear,
    test,
  }
}
