/* ============================================================================
   server/core/image-settings.mjs — 配图后端的配置（运行时 + 落盘 + 注入子进程）
   ----------------------------------------------------------------------------
   AI 配图不是宿主画的：真取图的是上游的 Python 脚本（image_gen.py），而它**只认
   环境变量**。Node 这边也有同一道门 —— core/images.mjs 先看 IMAGE_BACKEND，空着
   就直接跳过取图。两边读的都是进程环境，所以这一层只做三件事：

     1. 把后端 / 密钥 / 地址 / 模型存进 `dataDir/image-settings.json`（0600，GET 永不回显密钥）；
     2. `apply()` 把它们写成进程环境变量 —— 上游脚本与 images.mjs 从此都看得见；
     3. 给健康检查一份「现在到底能不能配图」的真话（features.images 用它）。

   优先级沿用 ai-settings 那条：**网页保存的 > 环境变量**。清除时还原到启动那一刻
   记下的环境变量原值 —— 部署方自己 export 的东西，不该被网页上的一个按钮抹掉。

   为什么登记表要给 qwen 写死一个大陆端点：上游 backend_qwen.py 的默认地址是**国际站**
   （dashscope-intl），大陆百炼的 key 打过去实测 401。宿主该做的是把默认值换成能用
   的那个，而不是让用户自己去翻「我该填哪一行」。
   ========================================================================== */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { AppError } from './errors.mjs'

const FILE = 'image-settings.json'
const MAX = { apiKey: 2_000, baseUrl: 500, model: 200 }
const clean = (v) => String(v == null ? '' : v).trim()

/**
 * 宿主认识的配图后端。字段名与顺序都要跟上游 image_backends/*.py 对齐：
 *   keyEnv   —— 上游第一个读的变量（require_api_key 的首参）
 *   altKeyEnvs —— 上游也认的别名（只读，不写）
 *   baseEnv / modelEnv —— 上游读地址与模型名的变量
 *   defaultBaseUrl —— 空 = 用上游自己的默认值；非空 = 宿主替用户填好
 *   probe —— 免生成的鉴权探针形状；空 = 这个后端只能真跑一稿才知道
 */
export const IMAGE_BACKENDS = {
  qwen: {
    label: '阿里 Qwen-Image（百炼 / DashScope）',
    keyEnv: 'QWEN_API_KEY',
    altKeyEnvs: ['DASHSCOPE_API_KEY'],
    baseEnv: 'QWEN_BASE_URL',
    modelEnv: 'QWEN_MODEL',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    defaultModel: 'qwen-image-2.0-pro',
    probe: 'dashscope',
    /* 上游 backend_qwen.py 的 SUPPORTED_MODELS 就这一个，填别的会被它当场拒。 */
    supportedModels: ['qwen-image-2.0-pro'],
  },
  openai: {
    label: 'OpenAI / OpenAI 兼容的图像服务',
    keyEnv: 'OPENAI_API_KEY',
    altKeyEnvs: [],
    baseEnv: 'OPENAI_BASE_URL',
    modelEnv: 'OPENAI_MODEL',
    defaultBaseUrl: '',
    defaultModel: 'gpt-image-2.5-sunburst',
    probe: 'openai',
    /* OpenAI 兼容网关的模型名各家长得不一样（gpt-image-2.5-sunburst /
       qwen-image-2.1-pro / …），上游 backend_openai.py 也不拦 —— 不设白名单。 */
    supportedModels: [],
  },
  gemini: {
    label: 'Google Gemini 图像',
    keyEnv: 'GEMINI_API_KEY',
    altKeyEnvs: [],
    baseEnv: 'GEMINI_BASE_URL',
    modelEnv: 'GEMINI_MODEL',
    defaultBaseUrl: '',
    defaultModel: 'gemini-nano-banana-2.1',
    probe: '',
    supportedModels: [],
  },
  zhipu: {
    label: '智谱 GLM-Image',
    keyEnv: 'ZHIPU_API_KEY',
    altKeyEnvs: ['BIGMODEL_API_KEY'],
    baseEnv: 'ZHIPU_BASE_URL',
    modelEnv: 'ZHIPU_MODEL',
    defaultBaseUrl: '',
    defaultModel: 'glm-image',
    probe: '',
    supportedModels: [],
  },
  volcengine: {
    label: '火山引擎 Seedream',
    keyEnv: 'LAS_API_KEY',
    altKeyEnvs: ['VOLCENGINE_API_KEY', 'ARK_API_KEY'],
    baseEnv: 'VOLCENGINE_BASE_URL',
    modelEnv: 'VOLCENGINE_MODEL',
    defaultBaseUrl: '',
    defaultModel: 'doubao-seedream-4-5-251128',
    probe: '',
    supportedModels: [],
  },
}

export const IMAGE_BACKEND_NAMES = Object.keys(IMAGE_BACKENDS)

function normalizeBackend(raw) {
  const value = clean(raw).toLowerCase()
  if (!value) return ''
  if (!IMAGE_BACKENDS[value]) {
    throw new AppError(400, 'bad-image-backend', `配图后端只能是：${IMAGE_BACKEND_NAMES.join(' / ')}`)
  }
  return value
}

function normalizeBaseUrl(raw) {
  const value = clean(raw)
  if (!value) return ''
  if (value.length > MAX.baseUrl) throw new AppError(400, 'bad-image-base-url', '图像服务地址过长')
  let url
  try { url = new URL(value) } catch { throw new AppError(400, 'bad-image-base-url', '图像服务地址要写成完整 URL，例如 https://dashscope.aliyuncs.com/api/v1') }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AppError(400, 'bad-image-base-url', '图像服务地址只支持 http / https')
  }
  if (url.search || url.hash) throw new AppError(400, 'bad-image-base-url', '图像服务地址不要带查询参数或 # 片段')
  return String(url).replace(/\/+$/, '')
}

function normalizeModel(raw) {
  const value = clean(raw)
  if (!value) return ''
  if (value.length > MAX.model) throw new AppError(400, 'bad-image-model', '图像模型名过长')
  if (/[\r\n]/.test(value)) throw new AppError(400, 'bad-image-model', '图像模型名不能换行')
  return value
}

function normalizeKey(raw) {
  const value = clean(raw)
  if (!value) return ''
  if (value.length > MAX.apiKey) throw new AppError(400, 'bad-image-api-key', '图像服务密钥过长')
  if (/[\r\n]/.test(value)) throw new AppError(400, 'bad-image-api-key', '图像服务密钥不能换行')
  return value
}

/**
 * 这一档的配置能不能真的出图 —— **在保存之前**说清楚，而不是烧完整稿才发现。
 * 返回 null = 没问题；否则给出「哪里不对 + 怎么改」。
 *
 * 判据来自上游，不是猜的：
 *   · 模型白名单 —— vendor/.../image_backends/backend_qwen.py 的 SUPPORTED_MODELS；
 *   · 地址形状   —— 上游把「.../api/v1」拼成「.../api/v1/services/aigc/multimodal-generation/generation」，
 *                    别的形状会拼出一个不存在的路径；
 *   · 视频模型   —— 视频模型生成不出静态图（填错模型名最常见的一种）。
 *
 * 为什么要拦：上游是**取图时**才拒绝的，那时整份稿子已经画到一半，用户拿到的
 * 是一句英文的 “Unsupported Qwen model”。这里提前拦，错误分级 + 下一步都齐了。
 */
function configIssue(spec, backend, baseUrl, model) {
  const name = clean(model) || spec.defaultModel
  if (!name) {
    return { code: 'missing-image-model', message: '请填写图像模型名（例如 qwen-image-2.1-pro）' }
  }
  if (/(^|[-_.])video([-_.]|$)/i.test(name)) {
    return {
      code: 'bad-image-model',
      message: `「${name}」是视频模型，生成不出静态图。图像这一栏要填图片模型名（例如 qwen-image-2.1-pro / qwen-image-2.0-pro）。`,
    }
  }
  const allowed = spec.supportedModels || []
  if (allowed.length && !allowed.includes(name)) {
    return {
      code: 'bad-image-model',
      message: `「${spec.label}」这一档只支持模型 ${allowed.join(' / ')}（上游 image_backends/backend_qwen.py 的白名单），你填的是「${name}」。`
        + '如果你的服务是 OpenAI 兼容网关（地址里带 /compatible-mode 或 /v1），请把后端换成「OpenAI / OpenAI 兼容」—— 那一档对模型名不作限制。',
    }
  }
  if (backend === 'qwen' && baseUrl && !/\/api\/v1$/.test(baseUrl) && !/\/generation$/.test(baseUrl)) {
    return {
      code: 'bad-image-base-url',
      message: `阿里 Qwen-Image 的地址要指向百炼的 /api/v1：上游会把「.../api/v1」拼成「.../api/v1/services/aigc/multimodal-generation/generation」。你填的是「${baseUrl}」。`
        + '若这是 OpenAI 兼容网关，请改用「OpenAI / OpenAI 兼容」后端。',
    }
  }
  return null
}

/** 上游只按 IMAGE_BACKEND 选后端，其它键都带后端前缀。 */
function envKeys(backend, values) {
  const spec = IMAGE_BACKENDS[backend]
  if (!spec) return { IMAGE_BACKEND: '' }
  const out = { IMAGE_BACKEND: backend }
  if (values.apiKey) out[spec.keyEnv] = values.apiKey
  if (values.baseUrl) out[spec.baseEnv] = values.baseUrl
  if (values.model) out[spec.modelEnv] = values.model
  return out
}

/** 这个后端在当前环境里有没有可用的 key（含上游认的别名）。 */
function keyOf(env, spec) {
  const direct = clean(env[spec.keyEnv])
  if (direct) return { name: spec.keyEnv, value: direct }
  for (const alt of spec.altKeyEnvs) {
    if (clean(env[alt])) return { name: alt, value: clean(env[alt]) }
  }
  return null
}

/**
 * 问端点「你有哪些模型」—— OpenAI 兼容网关基本都答这个。
 * 答不上（404 / 405 / 超时）就当「没这项能力」，不是硬门槛。
 */
async function listModels(base, key, timeoutMs, doFetch) {
  try {
    const url = `${String(base).replace(/\/+$/, '')}/models`
    const r = await doFetch(url, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!r.ok) return null
    const t = await r.json().catch(() => null)
    const ids = Array.isArray(t && t.data) ? t.data.map((x) => x && x.id).filter(Boolean) : []
    return ids.length ? ids : null
  } catch {
    return null
  }
}

/** 哪些看着像「能出图的」—— 报错时给用户几个可选项。 */
function imageishModels(ids) {
  const re = /image|img|wan|dall|flux|sdxl|stable|midjourney|ideogram|recraft|seedream|kolors/i
  const hit = ids.filter((id) => re.test(id))
  return hit.length ? hit : ids
}

/**
 * 模型名在这个端点上存不存在。
 *
 * ★ 为什么必须有这一步（实测踩到）：OpenAI 兼容网关的模型名千奇百怪，用户
 *   很容易把「工作空间里某个别的模型名」填进来（例如把 `qwen-mt-image-2.0`
 *   当成图像模型 —— 其实 `qwen-mt-*` 全是**文本**模型）。填错时取图接口回的是
 *   **404**，上游把这句话翻成一句没信息量的英文，整稿跑完才发现「一张图都没有」。
 *
 * ★ 为什么放在**保存时**而不是生成时：保存是用户的主动动作，当场拦下最省事 ——
 *   生成一稿要 2~3 分钟，跑到最后才说「模型名错了」是白等。
 *   端点不提供 /models 时（listModels 返回 null）就**放行** —— 查不到不等于不存在，
 *   不能因为网关没这个接口就拦住人家保存。
 *
 * @returns {Promise<null|{model:string, available:string[]}>} null = 查不到，放行
 */
async function assertModelExists(spec, backend, base, key, model, timeoutMs, doFetch) {
  if (backend !== 'openai') return null
  const models = await listModels(base, key, timeoutMs, doFetch)
  if (!models || !model) return null
  if (models.includes(model)) return null
  const near = imageishModels(models)
  throw new AppError(400, 'image-model-missing',
    `这个端点上没有模型「${model}」。它提供的图像模型有：${near.slice(0, 8).join('、')}${near.length > 8 ? ' 等' : ''} —— 换一个模型再试。`)
}

/**
 * 免生成探针：故意发一个**空提示词**，让服务端在「鉴权之后、生成之前」就报错。
 *   400 / 422 —— 请求已经进到参数校验 ⇒ key 可用，且这个服务认这条路径
 *   401 / 403 —— key 不对
 *   404       —— 地址对但路径没有（多半是这个账号没开图像生成）
 *   200       —— 意外：说明请求被接受了，可能真的生成了图（要如实提醒）
 * 一次都不生成是我们能给用户的最低成本。
 */
const PROBES = {
  dashscope: (base, key, model) => ({
    url: `${base}/services/aigc/multimodal-generation/generation`,
    init: {
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: { messages: [{ role: 'user', content: [{ text: '' }] }] }, parameters: {} }),
    },
  }),
  openai: (base, key, model) => ({
    url: `${base}/images/generations`,
    init: {
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt: '', n: 1 }),
    },
  }),
}

/**
 * @param {{
 *   dataDir: string,
 *   env?: Record<string,string|undefined>,
 *   enabled?: boolean,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   log?: (line: string) => void,
 * }} opts
 */
export async function createImageSettings(opts = {}) {
  const env = opts.env || process.env
  const file = path.join(opts.dataDir, FILE)
  const enabled = opts.enabled !== false
  const doFetch = opts.fetchImpl || fetch
  const probeTimeoutMs = Number(opts.timeoutMs) || 20_000
  const log = opts.log || (() => {})

  /* apply() 写过的键与它们的原值 —— clear() 要能还原部署方的环境变量。 */
  const snapshot = new Map()
  let runtime = null

  if (enabled) {
    try {
      const raw = JSON.parse(await fs.readFile(file, 'utf8'))
      const backend = normalizeBackend(raw.backend)
      const apiKey = normalizeKey(raw.apiKey)
      if (backend && apiKey) {
        runtime = {
          backend,
          apiKey,
          baseUrl: normalizeBaseUrl(raw.baseUrl),
          model: normalizeModel(raw.model),
          updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
        }
      }
    } catch (e) {
      if (e && e.code !== 'ENOENT') log(`[image-settings] 已忽略读不出来的配置：${e.message || e}`)
    }
  }

  /** 把配置写进进程环境（上游脚本与 images.mjs 都从这里读）。 */
  function apply() {
    if (!runtime) return capability()
    for (const [name, value] of Object.entries(envKeys(runtime.backend, runtime))) {
      if (!snapshot.has(name)) snapshot.set(name, env[name])
      if (value) env[name] = value
    }
    return capability()
  }

  function restore() {
    for (const [name, value] of snapshot) {
      if (value == null) delete env[name]
      else env[name] = value
    }
    snapshot.clear()
  }

  /** 现在到底能不能配图 —— 给 /health 与前端下拉用的唯一口径。 */
  function capability() {
    const backend = clean(env.IMAGE_BACKEND).toLowerCase()
    const spec = IMAGE_BACKENDS[backend] || null
    if (!backend) {
      return { backend: '', label: '', configured: false, ready: false, source: runtime ? 'web' : 'none', keySet: false, reason: '还没有配置配图后端（生成时会自动跳过 AI 配图）' }
    }
    if (!spec) {
      return { backend, label: backend, configured: true, ready: false, source: runtime ? 'web' : 'env', keySet: false, reason: `配图后端「${backend}」不是宿主认识的（可用：${IMAGE_BACKEND_NAMES.join(' / ')}）` }
    }
    const key = keyOf(env, spec)
    const baseUrl = clean(env[spec.baseEnv]) || spec.defaultBaseUrl
    const model = clean(env[spec.modelEnv]) || spec.defaultModel
    if (!key) {
      return { backend, label: spec.label, configured: true, ready: false, source: runtime ? 'web' : 'env', keySet: false, reason: `已选 ${spec.label}，但缺 ${spec.keyEnv}`, baseUrl, model }
    }
    /* 配好了但配错了（模型名不被上游认 / 地址形状不对）—— 一样算「没就绪」，
       并把「怎么改」原样带给前端，别让人以为能配图却在最后一刻才炸。 */
    const issue = configIssue(spec, backend, baseUrl, model)
    if (issue) {
      return { backend, label: spec.label, configured: true, ready: false, source: runtime ? 'web' : 'env', keySet: true, keyEnv: key.name, baseUrl, model, reason: issue.message }
    }
    return {
      backend,
      label: spec.label,
      configured: true,
      ready: true,
      source: runtime ? 'web' : 'env',
      keySet: true,
      keyEnv: key.name,
      baseUrl,
      model,
      reason: 'AI 配图已就绪',
    }
  }

  function publicState() {
    const cap = capability()
    const spec = IMAGE_BACKENDS[cap.backend] || null
    return {
      ...cap,
      canConfigure: enabled,
      lockedReason: enabled ? '' : '网页配置已由服务端关闭（WIZDECK_AI_WEB_CONFIG=0）',
      backends: IMAGE_BACKEND_NAMES.map((name) => ({
        name,
        label: IMAGE_BACKENDS[name].label,
        keyEnv: IMAGE_BACKENDS[name].keyEnv,
        defaultModel: IMAGE_BACKENDS[name].defaultModel,
        defaultBaseUrl: IMAGE_BACKENDS[name].defaultBaseUrl,
        probe: IMAGE_BACKENDS[name].probe,
        /* 前端据此提示「这一档只支持这些模型」—— 白名单从上游来，不在前端写死。 */
        supportedModels: IMAGE_BACKENDS[name].supportedModels || [],
      })),
      /* 重新打开对话框时密码框仍然是空的：只说「服务端有没有存过一把」。 */
      savedBackend: runtime ? runtime.backend : '',
      savedBaseUrl: runtime ? runtime.baseUrl : '',
      savedModel: runtime ? runtime.model : '',
      keySet: cap.keySet,
      updatedAt: runtime ? runtime.updatedAt : '',
      defaultBaseUrl: spec ? spec.defaultBaseUrl : '',
      defaultModel: spec ? spec.defaultModel : '',
    }
  }

  /** 草稿值 + 已保存的那把 key 合成一份完整配置（留空 = 沿用，和 ai-settings 一样）。 */
  function merged(input = {}) {
    const backend = normalizeBackend(input.backend)
    if (!backend) throw new AppError(400, 'missing-image-backend', '请选择一个配图后端，或先清除配图配置')
    const spec = IMAGE_BACKENDS[backend]
    /* 沿用只限**同一个后端**：DashScope 的 key 拿去打智谱只会换来一句 401，
       不如在这里就说清「这一家还没填过密钥」。 */
    const carried = runtime && runtime.backend === backend ? runtime.apiKey : ''
    const apiKey = normalizeKey(input.apiKey) || carried || (keyOf(env, spec) || {}).value || ''
    if (!apiKey) throw new AppError(400, 'missing-image-api-key', `请填写 ${spec.keyEnv}`)
    const baseUrl = normalizeBaseUrl(input.baseUrl) || spec.defaultBaseUrl
    /* 模型留空 = 沿用这一档上一次的值，再退回这一档的默认模型名 —— 免得存进去
       一个空值，让上游去用它自己那个我们并不保证存在的默认模型。 */
    const model = normalizeModel(input.model)
      || clean(env[spec.modelEnv])
      || spec.defaultModel
    const issue = configIssue(spec, backend, baseUrl, model)
    if (issue) throw new AppError(400, issue.code, issue.message)
    return { backend, apiKey, baseUrl, model }
  }

  async function write(next) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`
    const body = JSON.stringify({ format: 'wizdeck/image-settings', version: 1, ...next }, null, 2)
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
    const next = merged(input)
    /* ★ 保存时就核模型名：这个端点上没有这个模型时当场拦下并列出可用的图像模型。
       （实测：工作空间端点里填了 `qwen-mt-image-2.0`，那是**文本**模型，
        取图接口回 404，整稿跑完才发现一张图都没有 —— 白等 2~3 分钟。） */
    const spec = IMAGE_BACKENDS[next.backend]
    await assertModelExists(spec, next.backend, next.baseUrl, next.apiKey, next.model, probeTimeoutMs, doFetch)
    next.updatedAt = new Date().toISOString()
    await write(next)
    restore()
    runtime = next
    apply()
    const cap = capability()
    log(`[image-settings] 已保存配图配置：${next.backend} · ${cap.baseUrl || '上游默认地址'}`)
    return publicState()
  }

  async function clear() {
    if (!enabled) throw new AppError(403, 'ai-config-disabled', '网页配置已由服务端关闭')
    await fs.rm(file, { force: true })
    restore()
    runtime = null
    log('[image-settings] 已清除配图配置（环境变量原样保留）')
    return publicState()
  }

  /** 只验「key 与地址对不对」，不生成任何图。 */
  async function test(input = {}) {
    if (!enabled) throw new AppError(403, 'ai-config-disabled', '网页配置已由服务端关闭')
    const draft = merged(input)
    const spec = IMAGE_BACKENDS[draft.backend]
    if (!spec.probe || !PROBES[spec.probe]) {
      throw new AppError(501, 'image-probe-unsupported', `${spec.label} 没有免生成的探针，只能真跑一稿看结果`)
    }
    const base = draft.baseUrl || spec.defaultBaseUrl
    if (!base) throw new AppError(400, 'missing-image-base-url', `${spec.label} 需要填图像服务地址才能测试`)
    const model = draft.model || spec.defaultModel
    /* ★ 先问端点「你有哪些模型」：模型名不存在时，POST 回来的是 404，
       报「这个账号没开通图像生成」是**误导** —— 真相是模型名没写对。
       （实测：工作空间端点里填了 `qwen-mt-image-2.0`，那根本不是图像模型，
        端点的 /models 里只有 qwen-image-* 与 wan*-image 一类。） */
    const models = draft.backend === 'openai'
      ? await listModels(base, draft.apiKey, probeTimeoutMs, doFetch)
      : null
    if (models && model && !models.includes(model)) {
      const near = imageishModels(models)
      throw new AppError(400, 'image-model-missing',
        `这个端点上没有模型「${model}」。它提供的图像模型有：${near.slice(0, 8).join('、')}${near.length > 8 ? ' 等' : ''} —— 换一个模型再试。`)
    }
    const made = PROBES[spec.probe](base, draft.apiKey, model)
    const started = Date.now()
    let res
    try {
      res = await doFetch(made.url, { ...made.init, method: 'POST', signal: AbortSignal.timeout(probeTimeoutMs) })
    } catch (e) {
      throw new AppError(502, 'image-probe-failed', `连不上图像服务（${base}）：${(e && e.message) || e}`)
    }
    const text = (await res.text().catch(() => '')).slice(0, 300).replace(/sk-[A-Za-z0-9]+/g, 'sk-***')
    const status = res.status
    const verdict = status === 401 || status === 403
      ? { ok: false, code: 'image-key-rejected', message: `密钥被拒（HTTP ${status}）：${text || '图像服务没有说明原因'}` }
      : status === 404
        ? { ok: false, code: 'image-path-missing', message: (models
          ? `地址能到，但模型「${model}」在这个端点上没有开图像生成（HTTP 404）—— 换一个模型再试`
          : `地址能到但没有这条路径（HTTP 404）—— 这个账号多半没开通图像生成：${text}`) }
        : status >= 400
          ? { ok: true, code: '', message: `鉴权通过（HTTP ${status} 是参数被拒，正是我们要的）：${text || '空提示词被拒'}` }
          : { ok: true, code: '', message: `服务接受了请求（HTTP ${status}）—— 注意：这一次可能真的生成了图，请查账单` }
    if (!verdict.ok) throw new AppError(status === 404 ? 404 : 400, verdict.code, verdict.message)
    log(`[image-settings] 配图探针通过：${draft.backend} · ${Date.now() - started}ms`)
    return { ok: true, backend: draft.backend, baseUrl: base, model, ms: Date.now() - started, note: verdict.message }
  }

  return { file, apply, restore, capability, public: publicState, save, clear, test }
}
