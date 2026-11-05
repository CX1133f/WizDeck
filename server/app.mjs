/* ============================================================================
   server/app.mjs — 装配：把 core 的能力接成一台 HTTP 服务
   ----------------------------------------------------------------------------
   这个文件只做装配，不做业务。它产出的 `handler(req, res)` 是一个**普通的
   Node 请求处理器**：

       const { handler } = await createApp()
       http.createServer(handler).listen(4177)        // 独立运行（server/index.mjs）
       app.use('/wizdeck', handler)                    // 挂进 Express / Connect
       fastify.addHook(...)                            // 或任何吃 (req,res) 的框架

   所以「嵌进 TeacherWiz」不是一句口号：那边只需要把 handler 挂到一个路径前缀
   下，或者干脆只 import core/* 里的纯模块，连 HTTP 都不要。

   关键约定：
     · handler 永不抛 —— 所有异常都在这里收口成 JSON 错误（唯一出口 respond.sendError）；
     · 请求体只在需要时读一次（JSON 预解析，二进制由 handler 自己拉）；
     · 静态资源与 API 共用一台服务，部署只有「一个进程、一个端口」。
   ========================================================================== */
import http from 'node:http'
import { loadConfig } from './config.mjs'
import { AppError } from './core/errors.mjs'
import { Router } from './http/router.mjs'
import { readJson, readPptx } from './http/body.mjs'
import { sendBytes, sendError, sendJson, sendMethodNotAllowed, sendNotFound } from './http/respond.mjs'
import { createStatic } from './http/static.mjs'
import { createAiSettings } from './core/ai-settings.mjs'
import { createImageSettings } from './core/image-settings.mjs'
import { createPipeline } from './core/pipeline.mjs'
import { createNative } from './core/native.mjs'
import { materialBodyLimit } from './core/material-extract.mjs'
import { cleanupConvertBundle, loadConvert } from './core/pptx.mjs'
import { FileDeckStore } from './core/store.mjs'
import { registerGenerateRoutes } from './api/generate.mjs'
import { registerConvertRoutes } from './api/convert.mjs'
import { registerSettingsRoutes } from './api/settings.mjs'
import { healthHandler } from './api/health.mjs'

export const API_PREFIX = '/api/v1'

const JSON_TYPES = /^application\/(?:[\w.+-]+\+)?json\b/i
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH'])
/* 这两个接口收的是二进制 .pptx（或包着它的 JSON），不走「只吃 JSON」那条门。 */
const BINARY_ROUTES = new Set([`${API_PREFIX}/imports/pptx`, `${API_PREFIX}/imports/pptx-svg`])

/** 每个路由组的请求体上限：不该让 /outlines 也能收 96 MB。 */
function bodyLimitFor(pathname, limits) {
  /* 材料路由：文件走 base64（体积膨胀约 1/3），所以这条路由要一条**比通用
     JSON 额度更宽**的路 —— 地板 48 MB（PDF / PPTX 常见的大小），jsonBytes 更
     大时按 jsonBytes 走。上限写在 core/material-extract.mjs 里，路由层算文件
     上限时用的是同一个数，两边不会打架。 */
  if (pathname.startsWith(`${API_PREFIX}/materials/extract`)) {
    return materialBodyLimit(limits)
  }
  if (pathname.startsWith(`${API_PREFIX}/outlines`) || pathname.startsWith(`${API_PREFIX}/decks`)) {
    return Math.min(limits.jsonBytes, 16 * 1024 * 1024)
  }
  if (pathname.startsWith(`${API_PREFIX}/settings/`)) {
    return Math.min(limits.jsonBytes, 64 * 1024)
  }
  if (pathname.startsWith(`${API_PREFIX}/exports/pptx-native`)) {
    return Math.min(limits.jsonBytes, 32 * 1024 * 1024)
  }
  return limits.jsonBytes
}

/** 令牌比对：等长比较 + 定长时间，避免按字节提前返回。 */
function tokenMatches(given, expected) {
  const a = Buffer.from(String(given || ''))
  const b = Buffer.from(String(expected || ''))
  if (!a.length || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

function bearerOf(req) {
  const auth = String(req.headers.authorization || '')
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim()
  const header = req.headers['x-wizdeck-token']
  if (header) return String(header)
  /* Cookie 形态只为「同一台服务器上把 SPA 也放出来」的部署准备：网关把
     令牌放进 cookie，页面就不用自己带 header。 */
  const cookie = String(req.headers.cookie || '')
  const m = cookie.match(/(?:^|;\s*)wizdeck_token=([^;]+)/)
  return m ? decodeURIComponent(m[1]) : ''
}

export async function createApp(options = {}) {
  const env = options.env || process.env
  const config = loadConfig(env, { root: options.root, overrides: options.overrides })
  const log = config.log

  const store = options.store
    || (config.storeFactory ? await config.storeFactory(config) : await new FileDeckStore({ dir: config.decksDir }).init())

  /* 模型配置可以在网页里改：这个对象同时是 pipeline 的解析器与 /settings/ai
     的读写口。它必须在 pipeline 之前创建，且每次生成都问它一次（不缓存 provider）。 */
  const aiSettings = await createAiSettings({
    dataDir: config.dataDir,
    env,
    provider: config.ai.provider,
    /* 宿主可以单独注入「逐页模型」：TeacherWiz 的规划与画版面常常是两个模型
       （规划要想得周全，画版面要照合同执行且解码快）。没注入时逐页用主模型。 */
    designProvider: config.ai.designProvider,
    timeoutMs: config.ai.timeoutMs,
    enabled: config.ai.webConfig,
    log,
  })

  /* AI 配图住在上游的 Python 脚本里，而它只认环境变量：这一层把网页/环境里的
     配图配置 apply() 进进程环境，之后 core/images.mjs 的闸门与 image_gen.py
     读到的就是同一份事实。必须在 pipeline 之前建好 —— 生成随第一份稿子就来。 */
  const imageSettings = await createImageSettings({
    dataDir: config.dataDir,
    env,
    enabled: config.ai.webConfig,
    log,
  })
  imageSettings.apply()

  const pipeline = createPipeline({
    ai: {
      resolve: () => aiSettings.resolve(),
      /* 「逐页画版面」那一步可以换一个模型（网页配置里多一个字段）。
         没配就是主模型 —— 行为与从前完全一样。 */
      resolveDesign: () => aiSettings.resolveDesign(),
    },
    /* 第 1 阶段有自己的预算（见 config.ai.outlineTimeoutMs 的注释）：这一份计划
       本来就大，推理模型还要先「想」一会儿。**不要**再往回压到 180 秒 ——
       那会让「生成大纲」变成掷硬币。 */
    timeouts: { outline: config.ai.outlineTimeoutMs, deck: config.ai.timeoutMs },
  })

  const native = createNative({
    root: config.root,
    workDir: config.workDir,
    python: config.native.python,
    timeoutMs: config.native.timeoutMs,
  })

  /* 转换器是懒加载的：健康检查第一次问它就把 esbuild 打一次包（约 100 ms），
     之后都在内存里。加载失败不会让服务起不来 —— 导入导出报 503 就是了。 */
  let convertPromise = null
  function getConvert() {
    if (!convertPromise) convertPromise = loadConvert({ root: config.root, tmpDir: config.tmpDir })
    return convertPromise
  }

  const startedAt = new Date().toISOString()
  /* 每请求一行日志：开发时有用，测试与容器里只是噪声。WIZDECK_QUIET=1 关掉它，
     错误日志不受影响（那是另一条路）。 */
  const quietRequests = options.quiet ?? String(env.WIZDECK_QUIET || '') === '1'

  const ctx = {
    config,
    store,
    pipeline,
    native,
    aiSettings,
    imageSettings,
    log,
    startedAt,
    getConvert,
    readPptx: (req) => readPptx(req, config.limits.pptxBytes),
  }

  const router = new Router()
  registerGenerateRoutes(router, ctx, API_PREFIX)
  registerConvertRoutes(router, ctx, API_PREFIX)
  registerSettingsRoutes(router, ctx, API_PREFIX)
  router.get(`${API_PREFIX}/health`, healthHandler(ctx))
  /* 运维习惯的短地址：不必先知道 API 前缀。 */
  router.get('/health', healthHandler(ctx))
  router.get('/healthz', healthHandler(ctx))

  const serveStatic = createStatic({
    root: config.staticDir,
    shellFile: config.shellFile,
  })

  /** 同源之外要不要发 CORS：默认不发（SPA 与 API 同一个源）。 */
  function corsHeaders(req) {
    const origin = String(req.headers.origin || '')
    if (!origin || !config.cors.origins.length) return {}
    if (!config.cors.origins.includes(origin)) return {}
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-WizDeck-Token',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin',
    }
  }

  function authorized(req) {
    if (!config.auth.token) return true
    if (typeof options.authorize === 'function') return !!options.authorize(req, config)
    return tokenMatches(bearerOf(req), config.auth.token)
  }

  async function handle(req, res) {
    const t0 = Date.now()
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    const method = String(req.method || 'GET').toUpperCase()

    /* 统一的收尾：任何一条路径（含异常）都在这里打一行日志。 */
    const done = (status) => {
      if (quietRequests) return
      log(`[${status}] ${method} ${url.pathname} ${Date.now() - t0}ms`)
    }

    try {
      /* 预检与 CORS：默认配置下没有 origin 头，这一段什么都不做。 */
      const extra = corsHeaders(req)
      if (method === 'OPTIONS') {
        res.writeHead(204, { ...extra, 'Content-Length': 0 })
        res.end()
        done(204)
        return
      }
      if (Object.keys(extra).length) for (const [k, v] of Object.entries(extra)) res.setHeader(k, v)

      const match = router.match(method, url.pathname)
      if (!match) {
        /* /api/* 的未知路径必须是 JSON 404，**不能**被 SPA 回退吃掉：一个拼错的
           接口地址若返回 index.html，调用方只会看到「解析 JSON 失败」，永远
           查不出是自己拼错了。 */
        if (url.pathname.startsWith('/api/')) {
          sendNotFound(res)
          done(404)
          return
        }
        if (await serveStatic(req, res, url)) {
          done(res.statusCode || 200)
          return
        }
        sendNotFound(res)
        done(404)
        return
      }
      if (match.methodNotAllowed) {
        sendMethodNotAllowed(res)
        done(405)
        return
      }

      /* 鉴权只保护 API；前端静态资源是公开的（它自己里面没有秘密）。 */
      if (url.pathname.startsWith('/api/') && !authorized(req)) {
        sendJson(res, 401, {
          ok: false,
          error: 'unauthorized',
          detail: '这个服务要求 Bearer 令牌：设置 WIZDECK_API_TOKEN 之后，请求要带 Authorization: Bearer …',
        })
        done(401)
        return
      }

      const contentType = String(req.headers['content-type'] || '')
      let body = {}
      if (BODY_METHODS.has(method) && JSON_TYPES.test(contentType)) {
        body = await readJson(req, bodyLimitFor(url.pathname, config.limits))
      } else if (BODY_METHODS.has(method) && contentType && !BINARY_ROUTES.has(url.pathname)) {
        /* 只吃 JSON 的接口收到别的类型：说 415，而不是把它当空请求体丢掉 ——
           后者会让调用方看到「缺少材料」，永远想不到是 Content-Type 写错了。 */
        throw new AppError(415, 'unsupported-media-type', '这个接口只接受 application/json')
      }

      const result = await match.handler({
        req,
        res,
        url,
        params: match.params,
        query: url.searchParams,
        body,
        config,
        store,
        pipeline,
        native,
        log,
        getConvert,
        readPptx: ctx.readPptx,
      })

      if (res.writableEnded) {
        done(res.statusCode || 200)
        return
      }
      if (result && (result.bytes || result.data)) {
        sendBytes(res, result.bytes || result.data, {
          contentType: result.contentType,
          fileName: result.fileName,
          status: result.status || 200,
          headers: result.headers || {},
        })
        done(result.status || 200)
        return
      }
      if (result && typeof result === 'object' && result.json !== undefined) {
        sendJson(res, result.status || 200, result.json)
        done(result.status || 200)
        return
      }
      sendJson(res, 200, result === undefined ? { ok: true } : result)
      done(200)
    } catch (err) {
      sendError(res, err, { log })
      done(Number(err && err.status) || 500)
    }
  }

  /**
   * 起监听。port=0 时由系统分配（测试用），从返回值拿真实端口。
   * @returns {Promise<{server: import('node:http').Server, port: number, url: string}>}
   */
  async function listen({ port = config.port, host = config.host } = {}) {
    const server = http.createServer(handle)
    /* 大课件导出可能要一两分钟；Node 默认 5 分钟够用，但把请求超时显式写出来，
       免得以后有人以为它是无限的。 */
    server.requestTimeout = 15 * 60 * 1000
    server.headersTimeout = 60 * 1000
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    const addr = server.address()
    const realPort = typeof addr === 'object' && addr ? addr.port : port
    const shownHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
    return { server, port: realPort, url: `http://${shownHost}:${realPort}` }
  }

  async function close() {
    cleanupConvertBundle()
    await fsCleanup(config.tmpDir)
  }

  return { config, store, pipeline, native, aiSettings, imageSettings, router, handler: handle, listen, close, getConvert }
}

async function fsCleanup(dir) {
  try {
    const fsp = await import('node:fs/promises')
    await fsp.rm(dir, { recursive: true, force: true })
  } catch { /* ignore */ }
}
