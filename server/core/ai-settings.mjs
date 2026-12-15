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
const MAX = { baseUrl: 500, model: 200, designModel: 200, apiKey: 2_000, designBaseUrl: 500, designApiKey: 2_000 }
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

/**
 * 「逐页画版面」那一步用的模型名 —— **可以留空**。
 *
 * 为什么单独给一个：整条链最慢的一段是逐页画版面（每页一次模型调用，实测
 * 71~407 秒）。同一个端点上有些模型解码快得多：实测同一份逐页提示词，
 * mimo-v2.6-pro-ultraspeed 单页 18~36 秒、mimo-v2.6-flash 单页 72~407 秒。
 * 规划那一步要的是「想得周全」，画版面那一步是「照着合同执行」，两者对模型的
 * 要求本来就不一样 —— 所以给了部署方一个分开填的口子。
 *
 * 留空 = 用主模型（行为与以前完全一样）。填了 = 只有逐页那一步用它。
 */
function normalizeDesignModel(raw) {
  const value = clean(raw)
  if (!value) return ''
  if (value.length > MAX.designModel) throw new AppError(400, 'bad-design-model', '逐页模型名过长')
  if (/[\r\n]/.test(value)) throw new AppError(400, 'bad-design-model', '逐页模型名不能换行')
  return value
}

/** 逐页模型的可选独立地址：留空 = 沿用主模型的地址。 */
function normalizeDesignBase(raw) {
  const value = clean(raw)
  if (!value) return ''
  return normalizeBase(value)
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
    /* 逐页模型的环境变量口径：留空 = 用主模型。地址与密钥留空 = 沿用主模型的。 */
    designModel: clean(env.WIZDECK_AI_DESIGN_MODEL),
    designBaseUrl: clean(env.WIZDECK_AI_DESIGN_BASE_URL).replace(/\/+$/, ''),
    designApiKey: clean(env.WIZDECK_AI_DESIGN_API_KEY),
  }
}

/**
 * @param {{
 *   dataDir: string,
 *   env?: Record<string,string|undefined>,
 *   provider?: object|null,
 *   designProvider?: object|null,
 *   timeoutMs?: number,
 *   enabled?: boolean,
 *   log?: (line: string) => void,
 * }} opts
 */
export async function createAiSettings(opts) {
  const file = path.join(opts.dataDir, FILE)
  const env = opts.env || process.env
  const hostProvider = opts.provider || null
  /* 宿主注入的「逐页模型」：有它就只用在那一步（规划那一步仍走主模型）。
     没有它时，逐页那一步就是主模型 —— 行为与从前完全一样。 */
  const hostDesignProvider = opts.designProvider || null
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
      const designModel = normalizeDesignModel(raw.designModel)
      const designBaseUrl = normalizeDesignBase(raw.designBaseUrl)
      const designApiKey = normalizeKey(raw.designApiKey)
      if (apiKey) {
        runtime = {
          baseUrl,
          model,
          designModel,
          designBaseUrl,
          designApiKey,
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

  /**
   * 「逐页画版面」那一步用的那一份。
   *
   * 没配任何逐页专属项（模型名 / 地址 / 密钥都与主模型相同或留空）时，**就是
   * 主模型那一份** —— 行为与以前完全一样。配了就把逐页这一步换成它：三个字段
   * 各自留空 = 沿用主模型的对应值，所以**主模型与逐页模型可以来自不同厂商**
   * （换厂商时把逐页地址与逐页密钥一起填上）。
   *
   * 宿主注入的 provider 只有一份（宿主自己决定用哪个模型），所以那里直接回主模型。
   */
  function resolveDesign() {
    /* 宿主单独注入了「逐页模型」：只有逐页这一步用它（规划那一步仍是主模型）。
       这条优先于主模型的注入 —— 两者都在时，逐页用专门的那个。 */
    if (hostDesignProvider) {
      return decorate(resolveProvider({ provider: hostDesignProvider, timeoutMs }), 'host')
    }
    if (hostProvider) return resolve()
    const src = runtime ? 'web' : (envCfg.baseUrl && envCfg.apiKey && envCfg.model ? 'env' : 'none')
    const cfg = runtime || envCfg
    const designModel = clean(cfg.designModel)
    const designBaseUrl = clean(cfg.designBaseUrl)
    const designApiKey = clean(cfg.designApiKey)
    /* 三项都没换（或换的就是主模型的同一份）—— 没有第二份可用，直接用主模型。 */
    const sameModel = !designModel || designModel === cfg.model
    const sameBase = !designBaseUrl || designBaseUrl === cfg.baseUrl
    const sameKey = !designApiKey || designApiKey === cfg.apiKey
    if (sameModel && sameBase && sameKey) return resolve()
    return decorate(resolveProvider({ timeoutMs }, {
      WIZDECK_AI_BASE_URL: designBaseUrl || cfg.baseUrl,
      WIZDECK_AI_API_KEY: designApiKey || cfg.apiKey,
      WIZDECK_AI_MODEL: designModel || cfg.model,
    }), src)
  }

  function publicState() {
    const resolved = resolve()
    const src = resolved.source
    const cfg = src === 'web' ? runtime : (src === 'env' ? envCfg : { baseUrl: '', model: '', apiKey: '', designModel: '', designBaseUrl: '', designApiKey: '' })
    return {
      configured: !!resolved.ok,
      source: src,
      baseUrl: src === 'host' ? '' : (cfg.baseUrl || ''),
      model: src === 'host' ? (resolved.info.model || 'host') : (cfg.model || ''),
      /* 逐页模型（留空 = 用主模型）。模型名与地址不是秘密，可以回；密钥不回。 */
      designModel: src === 'host' ? (hostDesignProvider ? 'host' : '') : (cfg.designModel || ''),
      designBaseUrl: src === 'host' ? '' : (cfg.designBaseUrl || ''),
      designKeySet: src === 'host' ? false : !!cfg.designApiKey,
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
    /* 逐页模型：**没传这一项**就沿用已保存的那一份（别的客户端只改主模型时
       不该把它顺手清掉）；传了空串 = 明确要清掉（回到「用主模型」）。 */
    const designModel = input.designModel === undefined
      ? normalizeDesignModel(runtime?.designModel ?? envCfg.designModel)
      : normalizeDesignModel(input.designModel)
    const designBaseUrl = input.designBaseUrl === undefined
      ? normalizeDesignBase(runtime?.designBaseUrl ?? envCfg.designBaseUrl)
      : normalizeDesignBase(input.designBaseUrl)
    /* 逐页密钥与主密钥同口径：留空 = 沿用已保存的那一把。 */
    const designApiKey = normalizeKey(input.designApiKey)
      || (input.designApiKey === undefined ? (runtime?.designApiKey || envCfg.designApiKey) : '')
    return { baseUrl, model, designModel, designBaseUrl, designApiKey, apiKey }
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
    log(`[ai-settings] 已保存网页配置：${next.baseUrl} · ${next.model}${next.designModel || next.designBaseUrl ? ` · 逐页用 ${next.designModel || next.model}${next.designBaseUrl ? ` @ ${next.designBaseUrl}` : ''}` : ''}`)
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
   *
   * ★ 逐页模型也一起测：它错了要等到生成整稿时才发现（那时候用户已经等了
   *   一份大纲的时间），所以在「测试连接」这一下就把它拦下来。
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
    const out = {
      ok: true,
      model: reply.model || draft.model,
      host: reply.host || resolved.host,
      reply: String(reply.text || '').slice(0, 80),
      ms: Date.now() - started,
    }
    /* 逐页那一份只要有任何一项与主模型不同（模型名 / 地址 / 密钥），就单独测一次。
       地址与密钥留空 = 沿用主模型的对应值 —— 与 resolveDesign 同一套口径。 */
    const designDiff = (draft.designModel && draft.designModel !== draft.model)
      || (draft.designBaseUrl && draft.designBaseUrl !== draft.baseUrl)
      || (draft.designApiKey && draft.designApiKey !== draft.apiKey)
    if (designDiff) {
      const dResolved = resolveProvider({ timeoutMs }, {
        WIZDECK_AI_BASE_URL: draft.designBaseUrl || draft.baseUrl,
        WIZDECK_AI_API_KEY: draft.designApiKey || draft.apiKey,
        WIZDECK_AI_MODEL: draft.designModel || draft.model,
      })
      if (!dResolved.ok) throw new AppError(503, 'ai-missing', dResolved.reason || '逐页模型配置不完整')
      const t1 = Date.now()
      try {
        const dReply = await dResolved.provider.complete(
          [{ role: 'user', content: '这是一次连接测试。只回复 OK 两个字母，不要解释。' }],
          { timeoutMs: Math.min(timeoutMs, 30_000) },
        )
        out.design = { ok: true, model: dReply.model || draft.designModel || draft.model, ms: Date.now() - t1 }
      } catch (e) {
        /* 上游的错已经由 ai.mjs 翻成人话了（模型名不存在会说「上游没有这个模型名」）。
           这里只把它归到「逐页模型」上，别让人以为是主模型坏了。 */
        const detail = (e && e.detail) || (e && e.message) || String(e)
        throw new AppError((e && e.status) || 503, (e && e.code) || 'ai-design-model', `逐页模型「${draft.designModel || draft.model}」不可用：${detail}`)
      }
    }
    return out
  }

  return {
    file,
    resolve,
    resolveDesign,
    public: publicState,
    save,
    clear,
    test,
  }
}
