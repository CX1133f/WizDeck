/* ============================================================================
   server/api/health.mjs — 能力面（前端用它决定显示什么，运维用它判断死活）
   ----------------------------------------------------------------------------
   这一份响应同时服务三类读者：
     · 前端：该不该显示「生成」按钮、导出按钮走哪条路；
     · 运维：模型、Python、转换器、仓库各自的状态；
     · 接入方（TeacherWiz）：一次请求就能知道这个服务能干什么。

   纪律：**永不含密钥**。`ai` 只回 host / model / reason，这三样在 aiConfig()
   里就已经是「可以贴进工单」的信息。
   ========================================================================== */
import fs from 'node:fs'
import { styleSummaries } from '../core/styles.mjs'
import { brandSummaries } from '../core/brands.mjs'
import { narrationCapability } from '../core/narration.mjs'

export function healthHandler(ctx) {
  return async ({ query } = {}) => {
    const { config, store, pipeline, native, startedAt } = ctx
    const python = await native.resolvePython()
    /* `?convert=0`：只报「加载过没有」，不触发 esbuild 打包。测试的启动探针与
       容器 readiness 检查用这个 —— 一次健康检查不该花一秒钟打一个包。 */
    const skipConvert = !!query && query.get('convert') === '0'
    const convert = skipConvert
      ? { ok: true, error: '', loaded: false }
      : await ctx.getConvert()
    const convertOk = skipConvert ? true : !!convert.ok
    const ai = pipeline.info()
    /* 逐页画版面那一步用的模型（配了「逐页模型」时与主模型不是同一个）。
       空 = 用主模型。运维看这一眼就知道版面是谁画的。 */
    const designAi = typeof pipeline.designInfo === 'function' ? pipeline.designInfo() : ai
    /* 配图的事实只有一份：core/image-settings.mjs（网页配置 > 环境变量，且已
       apply() 进进程环境）。以前这里写死 true，等于对前端谎报能力。 */
    const images = ctx.imageSettings.capability()
    const spaIndex = `${config.staticDir}/index.html`
    const spaBuilt = fs.existsSync(spaIndex)
    const shellExists = fs.existsSync(config.shellFile)

    return {
      ok: true,
      service: config.service,
      version: config.version,
      api: 'v1',
      pid: process.pid,
      startedAt,
      uptimeMs: Date.now() - Date.parse(startedAt),
      ai: {
        ok: ai.ok, host: ai.host, model: ai.model, reason: ai.reason, source: ai.source || 'env',
        /* 逐页模型：留空 = 用主模型（与 model 相同就不重复报）。 */
        designModel: (designAi && designAi.model && designAi.model !== ai.model) ? designAi.model : '',
      },
      python: {
        ok: !!python.ok,
        version: python.version || '',
        features: python.features || {},
        tried: python.ok ? undefined : (python.tried || []).map((t) => t.reason || 'unusable'),
      },
      convert: { ok: convertOk, error: convertOk ? '' : convert.error || '' },
      /* 风格目录：ppt-master 的全套 style 工作区（方法 + 视觉默认值）。
         前端的风格选择器从这里取，**只有这一份** —— 与服务端生成时用的是同一批。 */
      styles: styleSummaries(config.root, []),
      /* 品牌目录：ppt-master 的 brand 工作区（身份：颜色/字体/Logo/语气/图标风格）。
         身份层在风格层**之上**（上游的优先级：brand 覆盖 style 的 fallback）。 */
      brands: brandSummaries(config.root),
      /* 素材能力：AI 配图要各厂商的 key（IMAGE_BACKEND），网络搜图免 key；
         旁白默认 edge（免 key，要装 edge-tts）。
         images 这份由 core/image-settings.mjs 出 —— 它是唯一口径，前端下拉与
         features.images 都从这里读，不再各说各话。 */
      assets: {
        imageBackend: images.backend,
        images,
        imageSearch: true,
        narration: narrationCapability({ env: process.env }),
      },
      store: { kind: store.kind, dir: config.dataDir },
      frontend: {
        spa: { dir: config.staticDir, built: spaBuilt },
        shell: { file: config.shellFile, exists: shellExists },
      },
      features: {
        /* 生成需要有模型；导入/导出只需要 esbuild 打出来的转换器。 */
        generate: ai.ok,
        pptxImport: convertOk,
        pptxExport: convertOk,
        pptxNative: !!python.ok,
        htmlExport: convertOk && shellExists,
        decks: true,
        /* 品牌与素材（图片 / 旁白）：配图要真的选了后端且有 key 才算有。 */
        brands: brandSummaries(config.root).length > 0,
        images: images.ready,
        narration: true,
      },
      limits: {
        materialChars: config.limits.materialChars,
        deckPages: config.limits.deckPages,
        jsonBytes: config.limits.jsonBytes,
        pptxBytes: config.limits.pptxBytes,
      },
      /* 配了 token 就要带 Authorization；前端据此提示「需要登录」而不是
         把 401 当成服务挂了。 */
      auth: { required: !!config.auth.token },
    }
  }
}
