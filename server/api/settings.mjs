/* ============================================================================
   server/api/settings.mjs — 网页里的模型与配图配置
   ----------------------------------------------------------------------------
     GET    /settings/ai          当前生效的模型配置（**永不回密钥**）
     PUT    /settings/ai          保存网页配置；留空 apiKey 表示沿用已保存的那把
     DELETE /settings/ai          清掉网页配置，回到环境变量 / 未配置
     POST   /settings/ai/test     用草稿值调一次上游，确认地址 / 密钥 / 模型可用

     GET    /settings/image       配图后端与能力（**永不回密钥**）
     PUT    /settings/image       保存配图配置，并立刻注入进程环境
     DELETE /settings/image       清掉配图配置，环境变量原样还原
     POST   /settings/image/test  免生成的鉴权探针：空提示词换一句人话

   这一层只做字段搬运与响应形状；校验、落盘、优先级都在 core/*-settings.mjs。
   密钥从请求体进、从不出：返回体只有 keySet，错误信息由 ai.mjs scrub() 过。
   ========================================================================== */
import { AppError } from '../core/errors.mjs'

const asString = (v, max = 0) => {
  const s = String(v == null ? '' : v)
  return max > 0 ? s.slice(0, max) : s
}

/**
 * 改模型配置是写操作：浏览器跨站发一个 text/plain 的「简单请求」也能到服务器，
 * 所以这里比普通读接口多一道同源门。白名单里的跨域部署仍然放行；curl / 服务端
 * 调用没有 Origin 头，也照常可用。
 */
function assertSameOrigin(req, config, what = '模型') {
  const origin = String(req.headers.origin || '')
  if (origin) {
    if ((config.cors.origins || []).includes(origin)) return
    try {
      if (new URL(origin).host === String(req.headers.host || '')) return
    } catch { /* 非法 Origin，落到拒绝 */ }
    throw new AppError(403, 'cross-origin', `${what}配置只能从本站页面修改`)
  }
  const site = String(req.headers['sec-fetch-site'] || '')
  if (site && site !== 'same-origin' && site !== 'none') {
    throw new AppError(403, 'cross-origin', `${what}配置只能从本站页面修改`)
  }
}

function readInput(body = {}) {
  /* 不在这里截断：core 会按上限拒绝并给出一句能照着改的话。截断一把密钥比
     报错更难查。 */
  return {
    baseUrl: asString(body.baseUrl),
    model: asString(body.model),
    /* 「逐页模型」：**没传**这一项就沿用已保存的那一份（别的客户端只改主模型时
       不该把它顺手清掉）；传了空串 = 明确要清掉（回到「用主模型」）。
       逐页地址与逐页密钥同口径 —— 支持逐页那一步换一个完全不同的厂商。 */
    designModel: body.designModel === undefined ? undefined : asString(body.designModel),
    designBaseUrl: body.designBaseUrl === undefined ? undefined : asString(body.designBaseUrl),
    designApiKey: body.designApiKey === undefined ? undefined : asString(body.designApiKey),
    apiKey: asString(body.apiKey),
  }
}

function readImageInput(body = {}) {
  return {
    backend: asString(body.backend),
    baseUrl: asString(body.baseUrl),
    model: asString(body.model),
    apiKey: asString(body.apiKey),
  }
}

export function registerSettingsRoutes(router, ctx, prefix) {
  const { aiSettings, imageSettings } = ctx

  if (aiSettings) {
    router.get(`${prefix}/settings/ai`, async () => ({
      ok: true,
      settings: aiSettings.public(),
    }))

    router.put(`${prefix}/settings/ai`, async ({ body, req, config }) => {
      assertSameOrigin(req, config)
      const settings = await aiSettings.save(readInput(body))
      return { ok: true, settings }
    })

    router.delete(`${prefix}/settings/ai`, async ({ req, config }) => {
      assertSameOrigin(req, config)
      const settings = await aiSettings.clear()
      return { ok: true, settings }
    })

    router.post(`${prefix}/settings/ai/test`, async ({ body, req, config }) => {
      assertSameOrigin(req, config)
      const test = await aiSettings.test(readInput(body))
      return { ok: true, test }
    })
  }

  /* 配图：保存即注入进程环境，上游 image_gen.py 与 core/images.mjs 同时看见。 */
  if (imageSettings) {
    router.get(`${prefix}/settings/image`, async () => ({
      ok: true,
      settings: imageSettings.public(),
    }))

    router.put(`${prefix}/settings/image`, async ({ body, req, config }) => {
      assertSameOrigin(req, config, '配图')
      const settings = await imageSettings.save(readImageInput(body))
      return { ok: true, settings }
    })

    router.delete(`${prefix}/settings/image`, async ({ req, config }) => {
      assertSameOrigin(req, config, '配图')
      const settings = await imageSettings.clear()
      return { ok: true, settings }
    })

    router.post(`${prefix}/settings/image/test`, async ({ body, req, config }) => {
      assertSameOrigin(req, config, '配图')
      const test = await imageSettings.test(readImageInput(body))
      return { ok: true, test }
    })
  }
}


