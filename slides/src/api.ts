// SPDX-License-Identifier: MIT
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * THE SERVER, FROM THE APP'S SIDE.
 *
 * WizDeck is a front end + a back end now. Everything that needs a key, a
 * converter or a compiler lives on the server; the page only ever talks to
 * its own origin:
 *
 *     const r = await api.post('/outlines', body)
 *
 * Three consequences, all deliberate:
 *
 *   · **No key in the browser.** The model key is the server's environment
 *     (or a provider its host injects). Nothing here can leak it — the page
 *     has never seen it. The old bridge-era "model settings" block is gone.
 *   · **Same origin.** No CORS, no port to discover, no "is the bridge up?".
 *     In dev, vite proxies /api to the server (vite.config.ts).
 *   · **The deployment can move.** The API base is `VITE_WIZDECK_API` at build
 *     time and `/api/v1` otherwise; a host that mounts WizDeck under a prefix
 *     (TeacherWiz does) sets that one variable.
 *
 * Errors arrive as `{ ok: false, error, detail }`, and `detail` is already a
 * sentence for a person. `ApiError` keeps the machine-readable `code` for the
 * call sites that branch on it (quota vs. key vs. missing Python).
 */

/* SSE 切分：只扫新到的字节（done 事件带整份文档时，从头扫是平方级的）。 */
import { createSseSplitter } from './sse.ts'

export const DEFAULT_API_BASE = '/api/v1'

/** Build-time override; empty means same-origin. */
export function apiBase(): string {
  const injected = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_WIZDECK_API
  const base = (injected || DEFAULT_API_BASE).replace(/\/+$/, '')
  return base
}

export class ApiError extends Error {
  code: string
  status: number
  constructor(message: string, code = 'request-failed', status = 0) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
  }
}

/** Long waits are normal: a model writing a whole deck, or ppt-master compiling. */
const TIMEOUT = {
  status: 8_000,
  /* 大纲（规划）这一步要出一整份计划，推理模型还得先「想」一会儿 —— 服务端给
     它 10 分钟（config.ai.outlineTimeoutMs）。**前端要比服务端多等一会儿**：
     这样超时是服务端先说出来的（它会讲清是模型慢还是网络断），而不是浏览器
     先掐掉、用户只看到一句「没有在预期时间内返回」。 */
  outline: 660_000,
  deck: 330_000,
  /** 生成 + 写 PPTX + 回读；比只生成 compact 多两步转换 */
  nativeDeck: 420_000,
  /** 设计路线：逐页调模型写 SVG（每页 1~2 次上游调用），再编译再回读 */
  designDeck: 900_000,
  convert: 180_000,
  native: 240_000,
  deck_read: 30_000,
  settings: 15_000,
  ai_test: 45_000,
}

async function request(
  path: string,
  init: RequestInit = {},
  timeoutMs = TIMEOUT.convert,
): Promise<Response> {
  let res: Response
  try {
    res = await fetch(`${apiBase()}${path}`, {
      ...init,
      credentials: 'same-origin',
      signal: init.signal || AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    const name = (e as { name?: string })?.name
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new ApiError('服务端没有在预期时间内返回——稍后重试，或看服务端日志', 'timeout')
    }
    throw new ApiError('连不上服务端——确认 `npm start` 在跑，且页面是从它托管的地址打开的', 'unreachable')
  }
  return res
}

/**
 * 404 的下一步提示。
 *
 * 这套服务是**跟着前端一起长**的：前端的调用路径与服务端的路由表是一对一的。
 * 所以前端调了一个服务端还没有的地址，几乎总是同一个原因 —— **服务还开着旧
 * 版本**（新加的路由要重启进程才生效）。
 *
 * 所以 404 不该只甩一个状态码给用户：光说「没有这个接口」，用户既不知道该改
 * 前端路径、该重启服务，还是该查反向代理。这句话要直接说清下一步。
 */
function notFoundHint(fullPath: string): string {
  return `服务端没有「${fullPath}」这条接口（404）——多半是服务还开着旧版本。`
    + '重启一下服务（npm run dev:server 会自动重载）再试；若是部署环境，再确认反向代理转发了这条路径'
}

/**
 * 流式端点失败的提示：**要把服务端的 error body 读出来**。
 *
 * 以前流式这条路只看状态码，于是「服务端不认这条接口」只显示成
 * 「流式规划请求失败（404）」—— 全篇最没用的那种报错。JSON 那条路会读 body
 * （`json()` 里已经做了），流式这条路没做，两边不一致。
 */
async function streamError(res: Response, what: string, path: string): Promise<ApiError> {
  const payload = (await res.json().catch(() => null)) as
    | { ok?: boolean; error?: string; detail?: string }
    | null
  if (res.status === 404) {
    return new ApiError(notFoundHint(`${apiBase()}${path}`), payload?.error || 'not-found', 404)
  }
  const detail = String(payload?.detail || '').trim()
  return new ApiError(detail || `${what}请求失败（${res.status}）`, payload?.error || 'stream-failed', res.status)
}

/**
 * 流读一半断了：给一句**能照着做**的提示。
 *
 * 浏览器的原生报错在这条路上没用到了极点：Chromium 抛的是
 * `TypeError: network error`，Firefox 是 `NetworkError when attempting to fetch
 * resource.`，Safari 是 `Load failed` —— 全是英文的「网络错误」，看不出到底是
 * 服务端重启了、代理把连接掐了，还是机器休眠了。
 *
 * 而规划这一步要跑好几分钟，连接本来就容易被中间环节掐断。所以这里要说清
 * 「流断了」并给出下一步，而不是把英文原文甩到界面上。
 */
function streamBroken(what: string): ApiError {
  return new ApiError(
    `${what}的连接在半路断了——服务端重启、反向代理超时或网络抖动都会这样。可以重试；`
    + '若反复出现，看服务端日志确认它是不是还在跑',
    'stream-broken',
  )
}

/**
 * 流式请求的 fetch 失败：**别把浏览器的原话透给用户**。
 *
 * Chromium 抛的是 `TypeError: Failed to fetch`，Firefox 是 `NetworkError when
 * attempting to fetch resource.`，Safari 是 `Load failed` —— 全是英文，而且没
 * 说是「服务没起来 / 刚被掐掉」。这一句要能照着做。
 */
function streamUnreachable(what: string): ApiError {
  return new ApiError(
    `${what}连不上服务端——确认服务还在跑（npm run dev:server），且页面是从它托管的地址打开的`,
    'unreachable',
  )
}

/** JSON 请求；失败时把服务端那句 detail 原样抛出（它已经是给用户看的）。 */
async function json<T>(path: string, init: RequestInit = {}, timeoutMs = TIMEOUT.convert): Promise<T> {
  const res = await request(path, init, timeoutMs)
  const payload = (await res.json().catch(() => null)) as
    | (T & { ok?: boolean; error?: string; detail?: string })
    | null
  if (!res.ok || (payload && payload.ok === false)) {
    if (res.status === 404) {
      throw new ApiError(notFoundHint(`${apiBase()}${path}`), payload?.error || 'not-found', 404)
    }
    const detail = payload?.detail || `服务端返回 ${res.status}`
    throw new ApiError(detail, payload?.error || `http-${res.status}`, res.status)
  }
  return payload as T
}

const post = <T>(path: string, body: unknown, timeoutMs?: number) =>
  json<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, timeoutMs)

/** 把 Content-Disposition 里的 UTF-8 文件名取出来。 */
function fileNameOf(res: Response, fallback: string): string {
  const cd = res.headers.get('Content-Disposition') || ''
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd)
  if (star) {
    try { return decodeURIComponent(star[1]) } catch { /* fall through */ }
  }
  const plain = /filename="([^"]+)"/i.exec(cd)
  return plain ? plain[1] : fallback
}

function safeName(title: string, ext: string): string {
  const base = title.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
  return `${base || 'wizdeck'}${ext}`
}

/* ── 能力面 ─────────────────────────────────────────────────────────────── */

export interface ServerStatus {
  /** 服务端可达且功能可用（导入导出至少一条路通） */
  ok: boolean
  baseUrl: string
  reason?: string
  canImport?: boolean
  canExport?: boolean
  /** 高保真路线（Python 编译器）可用 */
  python?: boolean
  canGenerate?: boolean
  aiModel?: string
  aiHost?: string
  /** 模型配置从哪来：网页保存 / 服务端环境变量 / 宿主注入 */
  aiSource?: 'web' | 'env' | 'host' | 'none'
  /** 后端要求 Bearer 令牌（部署在网关后面的情形） */
  needsAuth?: boolean
  version?: string
  /** 前端产物是否由后端托管（否则是单文件外壳直开） */
  served?: boolean
  /** ppt-master 的风格目录（服务端与生成时用的是同一批） */
  styles?: GenStyleInfo[]
  /** ppt-master 的品牌目录（21 家 brand 工作区：身份层，颜色/字体/语气/图标） */
  brands?: GenBrandInfo[]
  /** 素材能力（配图 / 旁白）：服务端自己知道有没有配图后端、旁白后端能不能用 */
  assets?: {
    /** 配置了图像服务的后端名（IMAGE_BACKEND）；空 = 没配，AI 配图会跳过 */
    imageBackend?: string
    /** 配图的事实（后端 / 是否有 key / 为什么不能用）—— 与 /settings/image 同源 */
    images?: ImageSettingsState
    imageSearch?: boolean
    narration?: { ok: boolean; provider: string; voice: string; reason: string }
  }
}

/** 一套品牌：ppt-master 的 brand 工作区（身份，不是方法）。 */
export interface GenBrandInfo {
  id: string
  name: string
  summary: string
  /** 品牌主色（预览用） */
  primaryColor: string
  tone?: string
  /** 自带 logo 资产 */
  hasLogo?: boolean
}

/** 一套风格：方法 + 视觉默认值，来自 ppt-master 的 style 工作区。 */
export interface GenStyleInfo {
  id: string
  name: string
  summary: string
  keywords: string[]
  /** 自带色板的六种色（预览用） */
  palette: string[]
  /** 有没有自带色板；没有就是沿用品牌配色 */
  hasPalette: boolean
  mode?: string
}

interface HealthPayload {
  ok: boolean
  service: string
  version: string
  ai: { ok: boolean; host: string; model: string; reason: string; source?: 'web' | 'env' | 'host' | 'none' }
  python: { ok: boolean }
  convert: { ok: boolean; error: string }
  features: { generate: boolean; pptxImport: boolean; pptxExport: boolean; pptxNative: boolean }
  /** ppt-master 的风格目录（14 套 style 工作区） */
  styles?: GenStyleInfo[]
  /** ppt-master 的品牌目录（21 家 brand 工作区） */
  brands?: GenBrandInfo[]
  /** 素材能力（配图 / 旁白） */
  assets?: {
    imageBackend?: string
    images?: ImageSettingsState
    imageSearch?: boolean
    narration?: { ok: boolean; provider: string; voice: string; reason: string }
  }
  auth: { required: boolean }
}

let statusCache: { at: number; value: ServerStatus } | null = null

/** 服务端能力面。永不抛：不可用时回一句能照着做的 reason。 */
export async function serverStatus(force = false): Promise<ServerStatus> {
  const baseUrl = apiBase()
  if (!force && statusCache && Date.now() - statusCache.at < 15_000) return statusCache.value
  let value: ServerStatus
  try {
    const res = await request('/health', { method: 'GET' }, TIMEOUT.status)
    if (res.status === 401) {
      value = { ok: false, baseUrl, needsAuth: true, reason: '这个服务需要登录令牌——请通过部署它的统一入口打开' }
    } else if (!res.ok) {
      value = { ok: false, baseUrl, reason: `服务端健康检查返回 ${res.status}` }
    } else {
      const h = (await res.json()) as HealthPayload
      const f = h.features || ({} as HealthPayload['features'])
      const convertOk = !!(h.convert && h.convert.ok)
      value = {
        ok: true,
        baseUrl,
        served: true,
        version: h.version,
        canImport: convertOk && f.pptxImport !== false,
        canExport: convertOk && f.pptxExport !== false,
        python: !!(h.python && h.python.ok),
        canGenerate: f.generate === true,
        aiModel: h.ai && h.ai.ok ? h.ai.model : '',
        aiHost: h.ai && h.ai.ok ? h.ai.host : '',
        aiSource: (h.ai && h.ai.source) || 'none',
        styles: Array.isArray(h.styles) ? h.styles : [],
        brands: Array.isArray(h.brands) ? h.brands : [],
        assets: h.assets || undefined,
        reason: convertOk ? undefined : (h.convert && h.convert.error) || undefined,
      }
    }
  } catch (e) {
    value = { ok: false, baseUrl, reason: (e as Error).message }
  }
  statusCache = { at: Date.now(), value }
  return value
}

/* ── 模型配置（网页里改；密钥只在保存时经过页面） ─────────────────────── */

export type AiConfigSource = 'web' | 'env' | 'host' | 'none'

export interface AiSettingsState {
  configured: boolean
  source: AiConfigSource
  baseUrl: string
  model: string
  /** 「逐页画版面」那一步用的模型名；留空 = 用主模型 */
  designModel?: string
  /** 逐页模型的独立服务地址；留空 = 沿用主模型地址（可与主模型来自不同厂商） */
  designBaseUrl?: string
  /** 逐页独立密钥是否已在服务端保存（服务端永不回显密钥本身） */
  designKeySet?: boolean
  keySet: boolean
  updatedAt?: string
  canConfigure: boolean
  lockedReason?: string
  reason?: string
}

export interface AiSettingsInput {
  baseUrl: string
  model: string
  /** 逐页模型：留空 = 用主模型（不传这一项则沿用服务端已保存的那一份） */
  designModel?: string
  /** 逐页独立地址 / 密钥：留空 = 沿用主模型的对应值 */
  designBaseUrl?: string
  designApiKey?: string
  /** 留空 = 沿用服务端已保存 / 环境变量里的密钥 */
  apiKey?: string
}

export interface AiConnectionTest {
  ok: boolean
  model: string
  host: string
  reply: string
  ms: number
  /** 逐页模型也测了才有这一段（没配逐页模型时没有） */
  design?: { ok: boolean; model: string; ms: number }
}

interface AiSettingsPayload {
  ok: boolean
  settings: AiSettingsState
}

export async function getAiSettings(): Promise<AiSettingsState> {
  const r = await json<AiSettingsPayload>('/settings/ai', { method: 'GET' }, TIMEOUT.settings)
  return r.settings
}

export async function saveAiSettings(input: AiSettingsInput): Promise<AiSettingsState> {
  const r = await json<AiSettingsPayload>('/settings/ai', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  }, TIMEOUT.settings)
  return r.settings
}

export async function clearAiSettings(): Promise<AiSettingsState> {
  const r = await json<AiSettingsPayload>('/settings/ai', { method: 'DELETE' }, TIMEOUT.settings)
  return r.settings
}

/** 用 draft 值测试连接；密钥留空时服务端沿用已保存 / 环境里的那一把。 */
export async function testAiConnection(input: AiSettingsInput): Promise<AiConnectionTest> {
  const r = await json<{ ok: boolean; test: AiConnectionTest }>('/settings/ai/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  }, TIMEOUT.ai_test)
  return r.test
}

/* ── 配图配置（AI 配图的后端；密钥同样只在保存这一刻经过页面） ──────────── */

export interface ImageBackendOption {
  name: string
  label: string
  /** 这一家的密钥写在哪个环境变量里（前端据此说「请填写 QWEN_API_KEY」） */
  keyEnv: string
  defaultModel: string
  defaultBaseUrl: string
  /** 空 = 这个后端没有免生成的探针，只能真跑一稿才知道 */
  probe: string
  /** 这一档只认这些模型名（上游的白名单）；空 = 不限（OpenAI 兼容网关各家长得不一样） */
  supportedModels?: string[]
}

export interface ImageSettingsState {
  backend: string
  label: string
  configured: boolean
  /** 选了后端 **且** 有 key —— 只有这个为真时 AI 配图才会真的发生 */
  ready: boolean
  source: 'web' | 'env' | 'none'
  keySet: boolean
  keyEnv?: string
  baseUrl?: string
  model?: string
  reason: string
  canConfigure: boolean
  lockedReason?: string
  backends: ImageBackendOption[]
  savedBackend: string
  savedBaseUrl: string
  savedModel: string
  updatedAt?: string
  defaultBaseUrl?: string
  defaultModel?: string
}

export interface ImageSettingsInput {
  backend: string
  baseUrl?: string
  model?: string
  /** 留空 = 沿用服务端为**同一个后端**保存的 / 环境变量里的密钥 */
  apiKey?: string
}

export interface ImageProbeResult {
  ok: boolean
  backend: string
  baseUrl: string
  model: string
  ms: number
  note: string
}

interface ImageSettingsPayload {
  ok: boolean
  settings: ImageSettingsState
}

export async function getImageSettings(): Promise<ImageSettingsState> {
  const r = await json<ImageSettingsPayload>('/settings/image', { method: 'GET' }, TIMEOUT.settings)
  return r.settings
}

export async function saveImageSettings(input: ImageSettingsInput): Promise<ImageSettingsState> {
  const r = await json<ImageSettingsPayload>('/settings/image', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  }, TIMEOUT.settings)
  return r.settings
}

export async function clearImageSettings(): Promise<ImageSettingsState> {
  const r = await json<ImageSettingsPayload>('/settings/image', { method: 'DELETE' }, TIMEOUT.settings)
  return r.settings
}

/** 免生成的鉴权探针：服务端故意发一个空提示词，只换一句「key 对不对」。 */
export async function probeImageSettings(input: ImageSettingsInput): Promise<ImageProbeResult> {
  const r = await json<{ ok: boolean; test: ImageProbeResult }>('/settings/image/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  }, TIMEOUT.ai_test)
  return r.test
}

/* ── 材料上传：文件 → 纯文本 ────────────────────────────────────────────── */

/**
 * 一份上传材料被服务端读成纯文本之后的样子。
 *
 * `warnings` 是**给人看的短句**，不是错误：一份扫描件 PDF 也会成功返回，
 * 只是 text 为空、warnings 里说清为什么。调用方要把 warnings 显示出来，
 * 否则用户会看到「材料为空」却不知道为什么。
 */
export interface MaterialExtract {
  filename: string
  /** txt | md | docx | pptx | pdf | unknown */
  kind: string
  chars: number
  truncated: boolean
  title: string
  text: string
  warnings: string[]
}

/** base64 之后体积会涨约 1/3，所以上传的时间窗比普通转换宽。 */
const MATERIAL_TIMEOUT = 120_000

/** 把一份文件读成纯文本（Word / PDF / PPT / TXT 都走这一条）。 */
export async function extractMaterial(file: File): Promise<MaterialExtract> {
  const buf = new Uint8Array(await file.arrayBuffer())
  let bin = ''
  // 分块拼，避免一次 String.fromCharCode 撑爆调用栈（大文件会）
  const CHUNK = 0x8000
  for (let i = 0; i < buf.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, Array.from(buf.subarray(i, i + CHUNK)))
  }
  const b64 = btoa(bin)
  return post<MaterialExtract>('/materials/extract', {
    filename: file.name,
    dataBase64: b64,
  }, MATERIAL_TIMEOUT)
}

/* ── 第 1 阶段：材料 → 摘要 + 大纲 ─────────────────────────────────────── */

export interface OutlineRequest {
  topic?: string
  material?: string
  materialTitle?: string
  pages?: number
  audience?: string
  tone?: string
  language?: string
  brief?: string
  /** 风格：ppt-master 的 style id。第 1 阶段就要知道它 ——
   *  风格决定的���只是「怎么画」，还有「怎么讲」。 */
  style?: string
  /** 品牌：ppt-master 的 brand id（mckinsey / 中国电信…）；空 = 不用品牌身份 */
  brand?: string
  /** 配图：'off' | 'ai' | 'web' | 'auto'。默认 off（取图要外部服务与时间）。 */
  images?: string
  /** 旁白：把逐页备注读成语音并嵌进 .pptx */
  narration?: { enabled?: boolean; provider?: string; voice?: string }
  size?: { width: number; height: number }
}

export interface OutlinePage {
  kind: string
  title: string
  points: string[]
  note?: string
  /** 表格页的数据（列 + 行）：第 2 阶段由引擎换成 PowerPoint 的真表格 */
  table?: { columns: string[]; rows: string[][] }
  /** 图表页的数据（分类 + 系列）：第 2 阶段由引擎换成 PowerPoint 的真图表 */
  chart?: { type: string; categories: string[]; series: Array<{ name: string; values: number[] }> }
  /** 规划字段（上游 design_spec §IX 的机器可读投影）：
   *  audience_move = 听众看这一页前后有什么变化；relationships = 页内语义关系；
   *  composition = 宏观构图意图；rhythm = 节奏标签（anchor / dense / breathing）。 */
  audience_move?: string
  relationships?: string
  composition?: string
  core_message?: string
  rhythm?: string
}

/** 规划产物：上游语法的两份 Markdown（design_spec.md / spec_lock.md）。 */
export interface PlanSpec {
  design: string
  lock: string
}

export interface OutlineResult {
  title: string
  summary: string
  keyPoints: string[]
  outline: OutlinePage[]
  pages: number
  model: string
  warnings: string[]
  material?: { chars: number; truncated: boolean }
  /** 上游语法的规划产物（人可读；生成时服务端会按人的改动重渲染） */
  spec?: PlanSpec
  /** 机器可读的计划：第 2 阶段要拿它定原生对象的 key */
  plan?: unknown
  /** 规划摘要：叙事模式、阅读模式、沟通契约 */
  planMeta?: {
    mode: string
    readingMode: string
    style: string
    /** 身份层：选了哪家 brand（brand 覆盖 style 的 fallback） */
    brand: string
    designStyle: string
    communication: {
      audience?: string
      communication_intent?: string
      audience_outcome?: string
      core_message?: string
      delivery_context?: string
      artifact_afterlife?: string
    }
  }
}

/**
 * 大纲请求的请求体。
 *
 * 非流式与流式**共用这一份**：两条路必须拿到完全一样的输入，否则会出现
 * 「有时有进度、有时没进度，但结果不一样」这种没法排查的事。
 */
function outlineBody(req: OutlineRequest) {
  return {
    topic: req.topic || '',
    material: req.material ? { text: req.material, title: req.materialTitle || '' } : null,
    pages: req.pages || 9,
    audience: req.audience || '',
    tone: req.tone || '',
    language: req.language || '',
    brief: req.brief || '',
    style: req.style || '',
    brand: req.brand || '',
    images: req.images || 'off',
    narration: req.narration || null,
    size: req.size,
  }
}

export function generateOutline(req: OutlineRequest): Promise<OutlineResult> {
  return post<OutlineResult>('/outlines', outlineBody(req), TIMEOUT.outline)
}

/** 第 1 阶段 · 流式事件：stage（开始规划）/ progress（已收到多少字）/
 *  outline-page（**有一页写完了**，带那一页）/ outline-restart（上游重来了，之前那几页作废）/
 *  done / error。 */
export interface OutlineEvent {
  type: 'stage' | 'progress' | 'outline-page' | 'outline-restart' | 'done' | 'error'
  [key: string]: unknown
}

/**
 * 第 1 阶段 · 流式：规划要好几分钟（推理模型先「想」再写整份计划）。
 *
 * 为什么走 SSE 而不是普通请求 —— 实测过，**浏览器自己不会掐断**「服务端一直不
 * 吐字节」的请求（Chrome 对一个 330 秒零字节的响应等到 340 秒照样正常返回），
 * 所以光放宽超时是够用的。流式留着的两个理由：
 *   ① 中间的反向代理会掐（nginx 的 proxy_read_timeout 默认 60 秒）—— 服务端一直
 *      有字节流动，连接就不会被判死。
 *   ② 用户在等的时候得看得见它在干活 —— progress 事件带着「已收到多少字」。
 *
 * 兜底：服务端自己会先超时（它讲得清是模型慢还是网络断），前端的 AbortController
 * 只是防「服务端整个挂住」的最后一道闸，比服务端的预算长。
 */
export async function generateOutlineStream(
  req: OutlineRequest,
  onEvent: (e: OutlineEvent) => void,
): Promise<OutlineResult> {
  const controller = new AbortController()
  const guard = window.setTimeout(() => controller.abort(), TIMEOUT.outline)
  let res: Response
  try {
    res = await fetch(`${apiBase()}/outlines/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(outlineBody(req)),
      credentials: 'same-origin',
      signal: controller.signal,
    })
  } catch (e) {
    clearTimeout(guard)
    if (controller.signal.aborted) {
      throw new ApiError('规划等太久还没回来，已经停下了。可以重试，或把页数调少一点。', 'outline-timeout')
    }
    /* 连响应头都没拿到：服务没起来、端口不通，或者刚被掐掉。
       浏览器那句 "Failed to fetch" 不能直接给用户看。 */
    throw streamUnreachable('规划流')
  }
  if (!res.ok || !res.body) {
    clearTimeout(guard)
    throw await streamError(res, '流式规划', '/outlines/stream')
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  /* ★ 切分交给 sse.ts：done 事件里带着**整份文档**（配图时几 MB）。
     切分方式有讲究 —— 事件内容一旦一直拼在同一个字符串里，每次读块都要把
     这条越来越长的拼接串拉平，代价随「块数 × 长度」涨（实测同一条 3MB 事件
     分 1KB 块到达：从头扫 1757 ms ｜ 分段攒 1 ms）。 */
  /* 结果放在 holder 里：赋值发生在回调里，用局部变量的话 TypeScript 的
     控制流分析会把它收窄成 never。 */
  const holder: { done: OutlineResult | null; failure: { error?: string; detail?: string } | null } = { done: null, failure: null }
  const splitter = createSseSplitter((chunk) => {
    const line = chunk.split('\n').find((l) => l.startsWith('data: '))
    if (!line) return
    let ev: OutlineEvent | null = null
    try { ev = JSON.parse(line.slice(6)) } catch { ev = null }
    if (!ev) return
    if (ev.type === 'done') holder.done = ev as unknown as OutlineResult
    else if (ev.type === 'error') holder.failure = ev as any
    onEvent(ev)
  })
  try {
    while (true) {
      /* 只把**读流**这一步包起来：onEvent 是界面的回调，它自己抛错不该被
         说成「连接断了」。 */
      let piece: ReadableStreamReadResult<Uint8Array>
      try {
        piece = await reader.read()
      } catch {
        if (controller.signal.aborted) {
          throw new ApiError('规划等太久还没回来，已经停下了。可以重试，或把页数调少一点。', 'outline-timeout')
        }
        throw streamBroken('规划流')
      }
      const { value, done: fin } = piece
      if (fin) break
      splitter.push(decoder.decode(value, { stream: true }))
    }
  } finally {
    clearTimeout(guard)
  }
  if (holder.failure) throw new ApiError(holder.failure.detail || '规划没有成功', holder.failure.error || 'outline-failed')
  if (!holder.done) throw new ApiError('规划流没有给出结果', 'stream-empty')
  return holder.done
}

/* ── 第 2 阶段：大纲 → 课件 ───────────────────────────────────────────── */

export interface DeckRequest {
  outline: OutlinePage[]
  topic?: string
  title?: string
  summary?: string
  keyPoints?: string[]
  /** 主题预设名（ink / dusk / paper）；空串用编辑器默认主题 */
  theme?: string
  /** 风格：ppt-master 的 style id（mbb-consulting / science-explainer…）；空 = 不用风格 */
  style?: string
  /** 品牌：ppt-master 的 brand id（mckinsey / 中国电信…）；空 = 不用品牌身份 */
  brand?: string
  /** 配图：'off' | 'ai' | 'web' | 'auto' */
  images?: string
  /** 旁白：把逐页备注读成语音并嵌进 .pptx */
  narration?: { enabled?: boolean; provider?: string; voice?: string }
  /** 当前文稿的页面尺寸：数据页画框按它缩放 */
  size?: { width: number; height: number }
  /** 内容语言（显示用的标签）；服务端会翻成 BCP-47 写进上游的锁 */
  language?: string
  /** 第 1 阶段的机器可读计划：服务端据此重渲染 spec/lock，并定原生对象的 key */
  plan?: unknown
}

export interface DeckResult {
  /** 落库后的课件 id；之后 ⌘S / 自动保存都对着它 */
  id: string
  /** compact 文档——还没过不可信闸门，调用方要交给 parseDocInputReport */
  doc: unknown
  slides: number
  title: string
  model: string
  warnings: string[]
}

export function generateDeck(req: DeckRequest): Promise<DeckResult> {
  return post<DeckResult>('/decks', {
    outline: req.outline,
    topic: req.topic || '',
    title: req.title || '',
    summary: req.summary || '',
    keyPoints: req.keyPoints || [],
    theme: req.theme || '',
    style: req.style || '',
    brand: req.brand || '',
    images: req.images || 'off',
    narration: req.narration || null,
    size: req.size || null,
  }, TIMEOUT.deck)
}

/** 原生路线额外回传的东西：文件确实写过、写回读、有多大。 */
export interface NativeDeckInfo {
  generated: boolean
  editable: boolean
  slides: number
  bytes: number
  width?: number
  height?: number
  /** API 相对路径（GET）；下载的是这份稿子当前的可编辑内容 */
  download: string
  export?: { carried?: number; approximated?: number; dropped?: number }
  import?: { carried?: number; approximated?: number; dropped?: number }
  /** 这一稿里真正变成原生对象的那些（表格 / 图表） */
  nativeObjects?: Array<{ kind: string; id: string }>
  /** 产物核验：包里到底有几个真表格 / 真图表 / 真公式 */
  inspected?: { slides?: number; tables?: number; charts?: number; formulas?: number; textBoxes?: number }
  /** 用的哪套风格（ppt-master style） */
  style?: string
}

/** 设计路线流式事件：服务端逐条推，界面逐条显示在右栏。 */
export interface DesignEvent {
  type: 'stage' | 'gate-repair' | 'roster-repair' | 'pm-log' | 'page-start' | 'page-retry' | 'page-progress' | 'page-invalid' | 'page-ok' | 'page-skipped' | 'page-error' | 'page-thinking-upgrade' | 'done' | 'error'
  /** 逐页设计阶段的并发页数（只有 design 阶段带） */
  concurrency?: number
  /** page-ok 才有：**这一页画完的 SVG** —— 前端拿它当场渲染，不必等整稿。 */
  svg?: string
  /** page-ok 才有：这一页的标题（预览页用它当名字）。 */
  title?: string
  [key: string]: unknown
}

/**
 * 设计路线 · 流式：把「正在做什么」逐条推给界面（右栏直接显示）。
 *
 * 用 fetch + ReadableStream 读文本流，而不是 EventSource：EventSource 只能 GET，
 * 也带不了请求体（这里要 POST 一整份大纲）。
 */
export async function designDeckStream(
  req: DeckRequest,
  onEvent: (e: DesignEvent) => void,
): Promise<NativeDeckResult> {
  let res: Response
  try {
    res = await fetch(`${apiBase()}/decks/design/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
      outline: req.outline,
      topic: req.topic || '',
      title: req.title || '',
      summary: req.summary || '',
      keyPoints: req.keyPoints || [],
      theme: req.theme || '',
      style: req.style || '',
      brand: req.brand || '',
      images: req.images || 'off',
      narration: req.narration || null,
      size: req.size || null,
      language: req.language || '',
      /* 第 1 阶段的计划：服务端据此重渲染 design_spec / spec_lock，
         并用上游的 page-context 切出这一页的 brief。 */
      plan: req.plan || null,
    }),
    })
  } catch {
    /* 连响应头都没拿到：服务没起来、端口不通，或者刚被掐掉。 */
    throw streamUnreachable('生成流')
  }
  if (!res.ok || !res.body) {
    throw await streamError(res, '流式生成', '/decks/design/stream')
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  /* 同上：done 事件带的是**整份文档**（配图时几 MB）—— 切分交给 sse.ts
     （为什么不能自己从头扫，见 sse.ts 里的实测数据）。 */
  /* 同上：结果放在 holder 里（回调里的赋值不会被 TypeScript 的控制流分析看见）。 */
  const holder: { done: any; failure: { error?: string; detail?: string } | null } = { done: null, failure: null }
  const splitter = createSseSplitter((chunk) => {
    const line = chunk.split('\n').find((l) => l.startsWith('data: '))
    if (!line) return
    let ev: DesignEvent | null = null
    try { ev = JSON.parse(line.slice(6)) } catch { ev = null }
    if (!ev) return
    if (ev.type === 'done') holder.done = ev
    else if (ev.type === 'error') holder.failure = ev as any
    onEvent(ev)
  })
  while (true) {
    /* 同上：只有读流失败才说「连接断了」，别把界面回调的错也算到它头上。 */
    let piece: ReadableStreamReadResult<Uint8Array>
    try {
      piece = await reader.read()
    } catch {
      throw streamBroken('生成流')
    }
    const { value, done: fin } = piece
    if (fin) break
    splitter.push(decoder.decode(value, { stream: true }))
  }
  const done = holder.done
  if (holder.failure) throw new ApiError(holder.failure.detail || '生成失败', holder.failure.error || 'stream-failed')
  if (!done) throw new ApiError('生成流没有给出结果', 'stream-empty')
  const designed = done.designed || {}
  return {
    ...done,
    native: {
      generated: true,
      editable: true,
      slides: done.slides || 0,
      bytes: Number(designed.bytes) || 0,
      width: designed.width,
      height: designed.height,
      download: String(designed.download || ''),
      nativeObjects: Array.isArray(designed.nativeObjects) ? designed.nativeObjects : [],
      inspected: designed.inspected || undefined,
      style: designed.style || '',
    },
  }
}

export interface NativeDeckResult extends DeckResult {
  native: NativeDeckInfo
}

/**
 * 第 2 阶段（原生路线）：大纲 → 原生 .pptx → 可编辑文档。
 *
 * 服务端先把内容写成真正的 PowerPoint，再读回来交给编辑器。返回的 doc 是
 * **完整文档**（不是 compact），表格/图表在文件里和编辑器里都是原生对象。
 */
export function generateNativeDeck(req: DeckRequest): Promise<NativeDeckResult> {
  return post<NativeDeckResult>('/decks/native', {
    outline: req.outline,
    topic: req.topic || '',
    title: req.title || '',
    summary: req.summary || '',
    keyPoints: req.keyPoints || [],
    theme: req.theme || '',
    style: req.style || '',
    size: req.size || null,
    language: req.language || '',
  }, TIMEOUT.nativeDeck)
}

/**
 * 第 2 阶段（主线）：大纲 → **模型逐页写合同 SVG** → ppt-master 编译 → 可编辑文档。
 *
 * 与 generateNativeDeck 的差别只有「谁决定版面」：那边由服务端 expandDoc 确定性
 * 排版（快、稳，但观感是模板的）；这边模型逐页写绝对坐标 SVG（慢，每页 1~2 次
 * 上游调用），而**引擎保证原生性**：数据页会被换成 PowerPoint 的真表格 / 真图表。
 *
 * 返回形状与原生路线一致（native 字段），调用方可以互换使用。
 */
export async function designDeck(req: DeckRequest): Promise<NativeDeckResult> {
  const res = await post<NativeDeckResult & { designed?: Record<string, any> }>('/decks/design', {
    outline: req.outline,
    topic: req.topic || '',
    title: req.title || '',
    summary: req.summary || '',
    keyPoints: req.keyPoints || [],
    theme: req.theme || '',
    style: req.style || '',
    size: req.size || null,
    language: req.language || '',
    plan: req.plan || null,
  }, TIMEOUT.designDeck)
  const designed = res.designed || {}
  return {
    ...res,
    native: {
      generated: true,
      editable: true,
      slides: res.slides || 0,
      bytes: Number(designed.bytes) || 0,
      width: designed.width,
      height: designed.height,
      download: String(designed.download || ''),
    },
  }
}

/** 下载服务端保存的课件对应的原生 .pptx（按当前内容现场导出）。 */
export async function downloadDeckPptx(id: string, fallbackTitle = 'wizdeck'): Promise<PptxExportResult> {
  const res = await request(`/decks/${encodeURIComponent(id)}/pptx`, { method: 'GET' }, TIMEOUT.convert)
  if (!res.ok) {
    const payload = (await res.json().catch(() => ({}))) as { detail?: string; error?: string }
    throw new ApiError(payload.detail || `服务端返回 ${res.status}`, payload.error || `http-${res.status}`, res.status)
  }
  return {
    blob: await res.blob(),
    fileName: fileNameOf(res, safeName(fallbackTitle, '.pptx')),
    slides: Number(res.headers.get('X-WizDeck-Slides') || '0'),
  }
}

/* ── 课件的增删改查 ─────────────────────────────────────────────────────── */

export interface DeckSummary {
  id: string
  title: string
  slides: number
  theme: string
  createdAt: string
  updatedAt: string
  model: string
  source?: { topic: string; summary: string } | null
}

export async function listDecks(limit = 50): Promise<DeckSummary[]> {
  const r = await json<{ items: DeckSummary[] }>(`/decks?limit=${limit}`, { method: 'GET' }, TIMEOUT.deck_read)
  return r.items || []
}

export async function getDeck(id: string): Promise<{ deck: DeckSummary; doc: unknown }> {
  return json<{ deck: DeckSummary; doc: unknown }>(`/decks/${encodeURIComponent(id)}`, { method: 'GET' }, TIMEOUT.deck_read)
}

export async function saveDeck(id: string, doc: unknown, title?: string): Promise<DeckSummary> {
  const r = await post<{ deck: DeckSummary }>(`/decks/${encodeURIComponent(id)}`, { doc, title })
  return r.deck
}

export async function deleteDeck(id: string): Promise<void> {
  await json(`/decks/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/* ── 导入导出 ───────────────────────────────────────────────────────────── */

export interface PptxImportResult {
  doc: unknown
  report: unknown
  slides: number
  title: string
}

export async function importPptxFile(file: File): Promise<PptxImportResult> {
  const res = await request('/imports/pptx', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  }, TIMEOUT.convert)
  const payload = (await res.json().catch(() => ({}))) as {
    ok?: boolean; error?: string; detail?: string; doc?: unknown; report?: unknown; slides?: number; title?: string
  }
  if (!res.ok || !payload.ok) {
    throw new ApiError(payload.detail || `服务端返回 ${res.status}`, payload.error || `http-${res.status}`, res.status)
  }
  return {
    doc: payload.doc,
    report: payload.report,
    slides: payload.slides || 0,
    title: payload.title || '',
  }
}

export interface PptxExportResult {
  blob: Blob
  fileName: string
  slides: number
}

/** 文档 → .pptx（零依赖路线：真表格 / 真图表 / 真文本框）。 */
export async function exportPptxDoc(doc: unknown, title: string, deckId?: string): Promise<PptxExportResult> {
  const res = await request('/exports/pptx', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(deckId ? { deckId, title } : { doc, title }),
  }, TIMEOUT.convert)
  if (!res.ok) {
    const payload = (await res.json().catch(() => ({}))) as { detail?: string; error?: string }
    throw new ApiError(payload.detail || `服务端返回 ${res.status}`, payload.error || `http-${res.status}`, res.status)
  }
  return {
    blob: await res.blob(),
    fileName: fileNameOf(res, safeName(title, '.pptx')),
    slides: Number(res.headers.get('X-WizDeck-Slides') || '0'),
  }
}

export interface PptxCompileResult {
  blob: Blob
  fileName: string
  slides: number
  /** 合同携带不了的东西——说出来，不藏 */
  warnings: string[]
}

/** 合同 SVG → .pptx（高保真路线：原生公式 / custGeom，需要服务端的 Python）。 */
export async function compileContractSvgs(
  svgs: Array<{ name: string; svg: string }>,
  title: string,
  size: { width: number; height: number },
  warnings: string[] = [],
): Promise<PptxCompileResult> {
  const res = await request('/exports/pptx-native', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      svgs,
      width: size.width,
      height: size.height,
      nativeObjects: true,
    }),
  }, TIMEOUT.native)
  if (!res.ok) {
    const payload = (await res.json().catch(() => ({}))) as { detail?: string; error?: string }
    throw new ApiError(payload.detail || `服务端返回 ${res.status}`, payload.error || `http-${res.status}`, res.status)
  }
  return {
    blob: await res.blob(),
    fileName: fileNameOf(res, safeName(title, '.pptx')),
    slides: Number(res.headers.get('X-WizDeck-Slides') || svgs.length),
    warnings,
  }
}

/** 文档 → 单文件 .wizdeck.html（双击可用、可当附件发出去）。 */
export async function exportHtmlDoc(doc: unknown, title: string): Promise<{ blob: Blob; fileName: string }> {
  const res = await request('/exports/html', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ doc, title }),
  }, TIMEOUT.convert)
  if (!res.ok) {
    const payload = (await res.json().catch(() => ({}))) as { detail?: string; error?: string }
    throw new ApiError(payload.detail || `服务端返回 ${res.status}`, payload.error || `http-${res.status}`, res.status)
  }
  return {
    blob: await res.blob(),
    fileName: fileNameOf(res, safeName(title, '.wizdeck.html')),
  }
}

/* ── 浏览器侧的小工具 ──────────────────────────────────────────────────── */

/** Ask for a .pptx and hand it to the browser as a download. */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
  /* The object URL is revoked on the next tick: revoking it synchronously can
     cancel the download in some browsers before it starts. */
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}

/** A hidden file picker; returns the chosen .pptx (or null if cancelled). */
export function pickPptxFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.pptx'
    input.style.display = 'none'
    let settled = false
    const done = (file: File | null) => {
      if (settled) return
      settled = true
      input.remove()
      resolve(file)
    }
    input.addEventListener('change', () => done(input.files && input.files[0] ? input.files[0] : null))
    input.addEventListener('cancel', () => done(null))
    window.addEventListener('focus', () => setTimeout(() => done(input.files && input.files[0] ? input.files[0] : null), 400), { once: true })
    document.body.appendChild(input)
    input.click()
  })
}

/** 读一个文本文件（.md/.txt/讲稿），给「材料」框用。 */
export function pickTextFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.txt,.md,.markdown,.csv,text/plain,text/markdown'
    input.style.display = 'none'
    let settled = false
    const done = (file: File | null) => {
      if (settled) return
      settled = true
      input.remove()
      resolve(file)
    }
    input.addEventListener('change', () => done(input.files && input.files[0] ? input.files[0] : null))
    input.addEventListener('cancel', () => done(null))
    window.addEventListener('focus', () => setTimeout(() => done(input.files && input.files[0] ? input.files[0] : null), 400), { once: true })
    document.body.appendChild(input)
    input.click()
  })
}
