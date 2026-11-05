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
import { completeJson, DEFAULT_TIMEOUT_MS, resolveProvider, thinkingBody } from './ai.mjs'
import { sanitizeDeck, THEMES, systemPrompt, deckUserPrompt } from './build-deck.mjs'
import {
  strategistSystemPrompt, strategistUserPrompt, planFromModel, strategistError, loadVisualStyles,
  liveOutlinePage,
} from './strategist.mjs'
import { createPlanPageScanner } from './plan-stream.mjs'
import { iconLibraries, iconVocabulary, iconConceptTable } from './icon-catalog.mjs'

/** 主题预设白名单：不认识的按「用编辑器默认主题」处理。 */
export function normalizeTheme(theme) {
  const t = String(theme || '').trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(THEMES, t) ? t : ''
}

/** 「模型返回的东西解析不了」这类错误：可以再问一次，不用判整稿失败。 */
const PARSE_ERROR_CODES = new Set(['not-json', 'bad-json', 'empty-response'])

/**
 * @param {{ ai?: object, timeouts?: {outline?: number, deck?: number} }} config
 *   ai.provider 可由宿主直接注入（TeacherWiz 的模型网关）；否则读环境变量。
 *   ai.resolve 是更动态的一层：网页配置可以在进程运行中改变它，pipeline 每次
 *   生成时重新问一次，不必重启服务。
 */
export function createPipeline(config = {}) {
  /* 第 1 阶段的默认预算：规划这一步要出一整份计划（沟通契约 + roster + 每页要点），
     推理模型还要先「想」一会儿 —— 180 秒那点时间会让它变成掷硬币。
     第 2 阶段是整份课件的 JSON，比规划还大，用普通调用的那份（DEFAULT_TIMEOUT_MS）。 */
  const timeouts = { outline: 600_000, deck: DEFAULT_TIMEOUT_MS, ...(config.timeouts || {}) }
  const ai = config.ai || {}
  const resolve = typeof ai.resolve === 'function'
    ? ai.resolve
    : () => resolveProvider(ai)
  /* 「逐页画版面」那一步可以换一个模型（部署方在网页配置里填）。
     没配的宿主没有这一层 —— resolveDesign 缺席时就用主模型。 */
  const resolveDesign = typeof ai.resolveDesign === 'function' ? ai.resolveDesign : null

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
   * 逐页画版面那一步用哪个 provider。
   *
   * 为什么能跟规划那一步分开：规划要的是「想得周全」，画版面是「照着合同执行」，
   * 而画版面是整条链最慢的一段（每页一次模型调用，实测 71~407 秒）。同一端点上
   * 解码快的模型在这一步能快好几倍 —— 宿主按需把快模型填进网页配置即可。
   * 没填就用主模型，行为与从前完全一样。
   */
  function designProvider() {
    const resolved = resolveDesign ? resolveDesign() : resolve()
    if (!resolved.ok) {
      const err = new Error(resolved.reason)
      err.code = 'ai-missing'
      err.status = 503
      throw err
    }
    return resolved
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
   *          root?: string, styleBrief?: string, brandBrief?: string,
   *          images?: boolean}} input
   */
  async function strategist(input) {
    const { provider: p } = provider()
    const pages = Math.max(3, Math.min(30, Number(input.pages) || 9))
    const root = input.root || process.cwd()
    const ctx = {
      anchors: input.anchors || {},
      catalog: input.catalog || {},
      /* 上游的视觉风格目录：锁里的 visual_style 只能取它的 id（上游硬规则）。 */
      visualStyles: loadVisualStyles(root),
      /* 上游的图标库：规划期选一个风格库，图标名按库里的真实文件名校验。 */
      iconLibraries: iconLibraries(root),
      /* 每个库一份**真实存在**的名字样本：模型照着挑就不会写出一个别的库的叫法
         （上游硬规矩：四个库的图标名不可互换；实测模型照抄骨架的 tabler-filled，
         却写了 tabler-outline 才有的 target/chart-bar/trending-up，十页图标被剔光）。 */
      iconVocabulary: iconVocabulary(root),
      /* 每个库一份「抽象词 → 本库真名」对照：上游的图标库存的是**能画出来的
         东西**，`multiply`/`row`/`grid` 这类抽象词四个库里都不存在（实测逐个
         核过）。模型照着这张表写，第一次就写对 —— 不用宿主事后替它换画法。 */
      iconConcepts: iconConceptTable(root),
      style: input.style || '',
      /* 品牌身份层（brand 工作区）：与 style 叠加，身份值优先。 */
      brandBrief: input.brandBrief || '',
      /* 这次要不要配图：不要的话规划器就不提图片要求（上游的图是可选资源）。 */
      images: !!input.images,
      pages,
      size: input.size || { width: 1920, height: 1080 },
      format: input.format || 'banner',
      root,
      language: input.language || 'zh-Hans',
      date: input.date || new Date().toISOString().slice(0, 10),
    }
    const messages = [
      { role: 'system', content: strategistSystemPrompt({ style: input.styleBrief, anchors: input.anchors, visualStyles: ctx.visualStyles, iconLibraries: ctx.iconLibraries, iconVocabulary: ctx.iconVocabulary, iconConcepts: ctx.iconConcepts, brandBrief: ctx.brandBrief, images: ctx.images }) },
      { role: 'user', content: strategistUserPrompt({ ...input, pages }) },
    ]
    let last = null
    /* 进度回调：这一阶段可能要好几分钟（推理模型先「想」再写整份计划）。
       有它，界面才能说「还在动，已收到多少字」，而不是一个不动的按钮。 */
    const onProgress = typeof input.onProgress === 'function' ? input.onProgress : null
    /* ★ 增量：模型逐页写计划，每写完一页就把那一页交出去（界面当场显示）。
       扫描器读的是**流式原文**，不改上游的提示词，也不改 JSON 的形状。
       onReset 是给重试用的：上游重发一次（传输层重试 / 校验不过后的第二轮），
       之前交出去的那几页要作废，否则用户会看到同一页出现两次。 */
    const onPage = typeof input.onPage === 'function' ? input.onPage : null
    /* 序号按**推出去的页**数（不是原文里的页号）：没标题的页会被丢掉（与
       parsePlan 同一口径），用原文页号会在中间留一个空洞 —— 界面上的「第几页」
       会对不上。 */
    let liveIndex = 0
    const scanner = createPlanPageScanner({
      onPage: (raw) => {
        if (!onPage) return
        const page = liveOutlinePage(raw, liveIndex)
        if (!page) return
        const index = liveIndex
        liveIndex += 1
        onPage(page, index)
      },
      onReset: () => {
        liveIndex = 0
        if (typeof input.onReset === 'function') input.onReset()
      },
    })
    for (let attempt = 0; attempt <= 1; attempt++) {
      if (attempt > 0 && last && last.errors.length) {
        messages.push({ role: 'assistant', content: JSON.stringify(last.plan || {}) })
        messages.push({
          role: 'user',
          content: `这份规划没有通过校验，请**只修这些问题**后重新输出完整的 JSON 计划（仍然只输出 JSON）：\n- ${last.errors.slice(0, 10).join('\n- ')}`,
        })
      }
      let r
      try {
        /* ★ 快路径先走；**没通过的那一轮自动升级成「想得深」**再问一次。
           第 1 阶段默认关思考（实测快 2.4~3.9 倍，产出结构一致），但难搞的材料
           不能因此变成死路 —— 第一轮没过校验时，用想得深的那条再试一次。
           用户显式要 auto / on 的，两轮都一样。 */
        const think = attempt === 0 ? input.thinking : (input.thinking === 'off' ? 'on' : input.thinking)
        r = await completeJson(p, messages, {
          timeoutMs: timeouts.outline,
          onProgress,
          /* 原文回调：逐页提取靠它。传的是「到目前为止的全文」快照。 */
          onText: (text, meta) => scanner.push(text, meta),
          /* 「要不要先想」：这一阶段是**决定讲什么**，想得深有用；但带 thinking 的
             模型会把它三分之二的时间花在「想」上（实测 9 页 107.9 秒 vs 37.5 秒）。
             auto = 不带这个字段，让模型按自己的默认来。 */
          body: thinkingBody(think),
        })
      } catch (e) {
        /* ★ 模型偶发写坏一份 JSON（实测：同一份规划，第一次写坏、第二次就正常）。
           一次就判整稿失败太脆 —— 用户看到的是「生成大纲失败」，其实再问一次就成了。
           只重试**解析类**的失败：被自己长度上限截断的（truncated）不重试
           （那份只能靠调小页数解决）、网络类的已经在传输层重试过了。 */
        if (attempt === 0 && PARSE_ERROR_CODES.has(e && e.code)) {
          last = { ok: false, errors: [`上一次没有返回可解析的 JSON（${e.detail || e.code}）`], plan: null }
          continue
        }
        throw e
      }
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

  /**
   * 逐页画版面那一步的能力面（不含密钥）。
   * 运维看这个就能知道「这一稿的版面是哪个模型画的」—— 配了逐页模型时它与
   * 主模型不是同一个。
   */
  function designInfo() {
    const resolved = resolveDesign ? resolveDesign() : resolve()
    return resolved.info
  }

  return { strategist, deck, provider, designProvider, info, designInfo, timeouts }
}

export { THEMES }
