/* ============================================================================
   server/core/pipeline.mjs — 两阶段生成：大纲 → 课件
   ----------------------------------------------------------------------------
   这是「输入材料 → 自动总结 → 生成 PPT」的中枢，也是唯一把 AI 与排版接起来
   的地方。它不认识 HTTP：`createPipeline()` 拿一个 provider 和一份 limits，
   返回两个方法。宿主（server/api/* 或 TeacherWiz 自己的服务）直接调方法即可，
   不必经过 WizDeck 的 REST 层。

   为什么分两步而不是一步：
     第 1 步把「理解材料」的产物（摘要 + 页级大纲）交出去，用户可以改；
     第 2 步只负责「把已定稿的大纲写满」。两步的提示词不同、超时预算不同、
     失败时的补救也不同（大纲失败可以重试，成稿失败可以只重写一页）。
   ========================================================================== */
import { completeJson, DEFAULT_TIMEOUT_MS, resolveProvider } from './ai.mjs'
import { sanitizeDeck, THEMES, systemPrompt, deckUserPrompt } from './build-deck.mjs'
import { normalizeOutline, outlineSystemPrompt, outlineUserPrompt } from './summarize.mjs'
import {
  strategistSystemPrompt, strategistUserPrompt, planFromModel, strategistError,
} from './strategist.mjs'

/** 主题预设白名单：不认识的按「用编辑器默认主题」处理。 */
export function normalizeTheme(theme) {
  const t = String(theme || '').trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(THEMES, t) ? t : ''
}

/**
 * @param {{ ai?: object, timeouts?: {outline?: number, deck?: number} }} config
 *   ai.provider 可由宿主直接注入（TeacherWiz 的模型网关）；否则读环境变量。
 *   ai.resolve 是更动态的一层：网页配置可以在进程运行中改变它，pipeline 每次
 *   生成时重新问一次，不必重启服务。
 */
export function createPipeline(config = {}) {
  const timeouts = { outline: 180_000, deck: DEFAULT_TIMEOUT_MS, ...(config.timeouts || {}) }
  const ai = config.ai || {}
  const resolve = typeof ai.resolve === 'function'
    ? ai.resolve
    : () => resolveProvider(ai)

  /** 这一次请求用哪个 provider；没有就抛 503，措辞点明缺哪一项。 */
  function provider() {
    const resolved = resolve()
    if (!resolved.ok) {
      const err = new Error(resolved.reason)
      err.code = 'ai-missing'
      err.status = 503
      throw err
    }
    return resolved
  }

  /**
   * 第 1 阶段：材料 → 摘要 + 大纲。
   * @param {{topic?: string, material?: string, pages?: number, audience?: string,
   *          tone?: string, language?: string, brief?: string}} input
   */
  async function outline(input) {
    const { provider: p } = provider()
    const pages = Math.max(3, Math.min(30, Number(input.pages) || 9))
    const messages = [
      { role: 'system', content: outlineSystemPrompt() },
      { role: 'user', content: outlineUserPrompt({ ...input, pages }) },
    ]
    const r = await completeJson(p, messages, { timeoutMs: timeouts.outline })
    const normalized = normalizeOutline(r.json, { pages })
    return { ...normalized, pages, model: r.model, host: r.host, usage: r.usage, ms: 0 }
  }

  /**
   * 第 1 阶段（规划）：材料 → **ppt-master 的 Strategist 产物**。
   *
   * 产出三样：
   *   · design_spec.md / spec_lock.md（上游语法，按上游 schema 校验）
   *   · outline（宿主可编辑的大纲投影）
   *   · plan（机器可读的计划，后面第 2 阶段要用来定原生对象的 key）
   *
   * 校验不过就把**具体原因**回喂给模型让它自己改（和省掉整轮重做同一个道理），
   * 仍不过就报错 —— 不产出「看起来像但没过尺子」的稿子。
   *
   * @param {{material?: string, topic?: string, pages?: number, audience?: string,
   *          tone?: string, language?: string, brief?: string,
   *          anchors?: object, catalog?: object, size?: object, format?: string,
   *          root?: string, styleBrief?: string}} input
   */
  async function strategist(input) {
    const { provider: p } = provider()
    const pages = Math.max(3, Math.min(30, Number(input.pages) || 9))
    const ctx = {
      anchors: input.anchors || {},
      catalog: input.catalog || {},
      pages,
      size: input.size || { width: 1920, height: 1080 },
      format: input.format || 'banner',
      root: input.root || process.cwd(),
      language: input.language || 'zh-Hans',
      date: input.date || new Date().toISOString().slice(0, 10),
    }
    const messages = [
      { role: 'system', content: strategistSystemPrompt({ style: input.styleBrief, anchors: input.anchors }) },
      { role: 'user', content: strategistUserPrompt({ ...input, pages }) },
    ]
    let last = null
    for (let attempt = 0; attempt <= 1; attempt++) {
      if (attempt > 0 && last && last.errors.length) {
        messages.push({ role: 'assistant', content: JSON.stringify(last.plan || {}) })
        messages.push({
          role: 'user',
          content: `这份规划没有通过校验，请**只修这些问题**后重新输出完整的 JSON 计划（仍然只输出 JSON）：\n- ${last.errors.slice(0, 10).join('\n- ')}`,
        })
      }
      const r = await completeJson(p, messages, { timeoutMs: timeouts.outline })
      last = planFromModel(r.json, ctx)
      last.model = r.model
      last.host = r.host
      last.usage = r.usage
      if (last.ok) return last
    }
    throw strategistError(last ? last.errors : ['模型没有返回规划'])
  }

  /**
   * 第 2 阶段：大纲 → compact 课件。
   * @param {{outline: object[], topic?: string, title?: string, summary?: string,
   *          theme?: string, size?: {width:number,height:number}}} input
   */
  async function deck(input) {
    const { provider: p } = provider()
    const outlineIn = Array.isArray(input.outline) ? input.outline : []
    if (!outlineIn.length) {
      const err = new Error('先把大纲定下来再生成课件')
      err.code = 'no-outline'
      err.status = 400
      throw err
    }
    const pages = Math.max(3, Math.min(30, outlineIn.length))
    const theme = normalizeTheme(input.theme)
    const size = input.size && typeof input.size === 'object' ? input.size : undefined
    const topic = String(input.topic || '')
    const messages = [
      { role: 'system', content: systemPrompt() },
      {
        role: 'user',
        content: deckUserPrompt({
          topic,
          title: input.title || '',
          summary: input.summary || '',
          outline: outlineIn,
        }),
      },
    ]
    const r = await completeJson(p, messages, { timeoutMs: timeouts.deck })
    const built = sanitizeDeck(r.json, { pages, theme, size, topic })
    return { ...built, model: r.model, host: r.host, usage: r.usage }
  }

  /** 前端/宿主要知道的公开能力面（不含密钥）。 */
  function info() {
    const resolved = resolve()
    return resolved.info
  }

  return { outline, strategist, deck, provider, info, timeouts }
}

export { THEMES }
