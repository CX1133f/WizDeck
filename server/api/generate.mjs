/* ============================================================================
   server/api/generate.mjs — 两个阶段 + 课件的增删改查
   ----------------------------------------------------------------------------
   路由（都在 /api/v1 之下）：

     POST   /outlines          材料/主题 → 摘要 + 可编辑大纲（数据页带数据）
     POST   /materials/extract 上传材料（Word/PDF/PPT/TXT）→ 抽成纯文本（喂给 /outlines）
     POST   /decks/design      大纲 → **模型逐页写合同 SVG** → ppt-master 编译 → 回读（主线）
     POST   /decks/design/stream  同上，SSE 逐页推事件
     POST   /decks/native      大纲 → 原生 .pptx → 完整可编辑文档（无 Python 时的兜底）
     POST   /decks             大纲 → compact 课件（给自接渲染器的宿主）
     GET    /decks             我的课件（列表，不含 doc）
     GET    /decks/:id         一份课件（含 doc）
     GET    /decks/:id/pptx    这份课件的原生 .pptx（没改过发原件，改过按当前内容重导）
     PUT    /decks/:id         保存编辑（doc / title）
     DELETE /decks/:id

   这一层只做三件事：**校验输入、调 core、决定响应形状**。真正的生成逻辑在
   core/pipeline.mjs 与 core/design.mjs，落库在 core/store.mjs —— 所以同一套
   能力可以被 TeacherWiz 的服务直接 import，而不必经过这些 HTTP 路由。
   ========================================================================== */
import { AppError } from '../core/errors.mjs'
import { DEFAULT_MATERIAL_CHARS, normalizeMaterial } from '../core/material.mjs'
import { extractMaterial, materialBodyLimit } from '../core/material-extract.mjs'
import { safeBase } from '../core/native.mjs'
import { exportPptx } from '../core/pptx.mjs'
import { nativeReportWarnings, renderNativeDeck } from '../core/native-deck.mjs'
import { createDesigner } from '../core/design.mjs'
import { summarizeDeck } from '../core/store.mjs'
import { planAnchors, applyOutlineEdits, buildArtifacts, loadVisualizationCatalog } from '../core/strategist.mjs'
import { formatForCanvas } from '../core/quality.mjs'

const asString = (v, max = 0) => {
  const s = String(v == null ? '' : v)
  return max > 0 ? s.slice(0, max) : s
}

/**
 * 素材选项（图片与旁白）。
 * 图片：'off' | 'ai' | 'web' | 'auto' —— 默认 off（取图要外部服务与时间）。
 * 旁白：{enabled, provider, voice} —— 默认关。
 */
function readAssetOptions(body) {
  const raw = typeof body.images === 'string'
    ? body.images
    : (body.images && typeof body.images === 'object'
      ? (body.images.mode || (body.images.enabled ? 'auto' : 'off'))
      : 'off')
  const mode = String(raw || '').toLowerCase()
  const nar = body.narration && typeof body.narration === 'object' ? body.narration : {}
  return {
    images: ['ai', 'web', 'auto'].includes(mode) ? mode : 'off',
    narration: {
      enabled: nar.enabled === true || nar.enabled === 'true',
      provider: asString(nar.provider, 30) || 'edge',
      voice: asString(nar.voice, 60) || '',
    },
  }
}

/**
 * 「要不要先想」：on / off / auto。
 *
 * 默认取服务端配置。请求里可以单独改（两个阶段各一个旋钮）：
 *   · 第 1 阶段（规划）—— 想得深有用但慢，实测 107.9 秒 vs 35.0 秒（3.1 倍）。
 *   · 第 2 阶段（逐页画版面）—— 相反：关掉之后版面几何大量越界（实测 3 页里
 *     2 页被打回跳过，整稿编译失败），所以默认 auto，**不建议关**。
 * auto = 不带这个字段，让端点按它自己的默认来；端点不认就自动摘掉字段重问。
 */
function readThinking(body, fallback) {
  const v = String((body && body.thinking) || '').toLowerCase()
  return ['on', 'off', 'auto'].includes(v) ? v : fallback
}

/** 大纲请求的公共校验：必须给材料或主题。 */
function readOutlineInput(body, config) {
  const material = normalizeMaterial(
    body.material != null ? body.material : { text: body.text },
    { maxChars: config.limits.materialChars },
  )
  const topic = asString(body.topic, 500).trim()
  if (!material.text && !topic) {
    throw new AppError(400, 'no-input', '给一段材料，或者至少给一个主题')
  }
  const pages = Math.max(3, Math.min(config.limits.deckPages, Number(body.pages) || 9))
  return {
    topic,
    material: material.text,
    pages,
    audience: asString(body.audience, 200).trim(),
    tone: asString(body.tone, 120).trim(),
    language: asString(body.language, 60).trim(),
    brief: asString(body.brief, 1500).trim(),
    theme: asString(body.theme, 40),
    /* 风格：ppt-master 的 style 工作区 id。第 1 阶段就要知道它 —— 风格决定的
       不只是「怎么画」，还有「怎么讲」（论证纪律、页面角色、叙事节奏）。 */
    style: asString(body.style, 60),
    /* 品牌身份：ppt-master 的 brand 工作区 id（颜色/字体/语气/图标家族）。 */
    brand: asString(body.brand, 60),
    ...readAssetOptions(body),
    size: body.size && typeof body.size === 'object' ? body.size : undefined,
    materialMeta: { chars: material.chars, truncated: material.truncated, thin: material.thin, title: material.title },
  }
}

/** 大纲 → 课件的公共校验；两条路线（compact / native）都用它。 */
function readDeckInput(body, config) {
  const outline = Array.isArray(body.outline) ? body.outline : []
  if (!outline.length) throw new AppError(400, 'no-outline', '先把大纲定下来再生成课件')
  if (outline.length > config.limits.deckPages) {
    throw new AppError(400, 'too-many-pages', `一份课件最多 ${config.limits.deckPages} 页`)
  }
  return {
    outline,
    topic: asString(body.topic, 500),
    title: asString(body.title, 200),
    summary: asString(body.summary, 2000),
    keyPoints: Array.isArray(body.keyPoints) ? body.keyPoints.slice(0, 8) : [],
    theme: asString(body.theme, 40),
    /* 风格：ppt-master 的 style 工作区 id（mbb-consulting / science-explainer…）。
       空 = 不指定风格，走主题预设的默认契约。 */
    style: asString(body.style, 60),
    /* 品牌身份 + 素材选项（图片 / 旁白）。 */
    brand: asString(body.brand, 60),
    ...readAssetOptions(body),
    size: body.size && typeof body.size === 'object' ? body.size : undefined,
  }
}

/**
 * 被剔除的页要说清是**哪一种**被剔除。
 *
 * 「没调到模型」（网络断了 / 上游挂了）和「版面不合规」（模型画了，但颜色越界、
 * 文字溢出）是两件事：前者要修连接或换模型，后者要改提示词。混成一句
 * 「未通过编译前校验」会把人引到错误的那一头去。
 */
function skippedWarning(skipped) {
  const list = Array.isArray(skipped) ? skipped : []
  const callFails = list.filter((s) => s && s.reason === 'model-call').length
  if (callFails && callFails === list.length) {
    return `${list.length} 页没能从模型拿到内容（模型没调通，不是版面不合规），已从产物中剔除`
  }
  if (callFails) {
    return `${list.length} 页被剔除：其中 ${callFails} 页是模型没调通，其余 ${list.length - callFails} 页版面不合规`
  }
  return `${list.length} 页未通过编译前校验，已从产物中剔除`
}

export function registerGenerateRoutes(router, ctx, prefix) {
  const { config, pipeline, store } = ctx
  const log = ctx.log

  /* 上传材料 → 抽成纯文本。
     前端左栏把 Word / PDF / PPT / TXT 传上来，这里把它变成一段纯文本 —— 也就是
     /outlines 的 material 字段要的东西。抽在服务端有两个理由：浏览器读不了
     二进制格式的正文，而这条服务只准用 Node 标准库（不引第三方解析器）；而且
     「文件太大 / 这不是真 PDF」这类判断只在一处做，前后端不必各写一遍。
     注意：返回 ok:true 但 text 为空是**合法结果**（扫描件 PDF 没有文字层），
     这种情况下 warnings 里会说清原因，不要当成失败。 */
  router.post(`${prefix}/materials/extract`, async ({ body }) => {
    /* 上限取两个里小的那个：DEFAULT 是 4 万字的硬顶，配置可以调低、不该调高
       （调高了，模型那一侧的上下文也接不住）。 */
    const maxChars = Math.min(DEFAULT_MATERIAL_CHARS, config.limits.materialChars)
    /* base64 会把体积放大约 1/3：文件上限 = 请求体上限 ÷ 1.4，这样「收得下这个
       文件」与「这个请求体装得下」永远一致，不会出现收下了却解不开的情况。 */
    const maxBytes = Math.floor(materialBodyLimit(config.limits) / 1.4)
    const out = extractMaterial(body, { maxChars, maxBytes })
    log(`material ${out.kind} ${out.chars} 字${out.truncated ? '（已截断）' : ''} · ${out.warnings.length} 条提示`)
    return out
  })

  /* 第 1 阶段：材料 → **ppt-master 的规划产物**。
     这一步换掉了宿主自己那套「摘要 + 十页型大纲」提示词：现在由上游的
     Strategist 方法产出沟通契约、叙事模式、页面 roster 与节奏，并渲染成上游
     语法的 design_spec.md / spec_lock.md（按上游 schema 校验）。
     交给人的仍是那份可编辑的大纲 —— 它是 §IX roster 的机器可读投影。

     做成一个函数是有原因的：**流式与非流式共用同一段逻辑**，两条路给出的
     大纲必须一模一样（否则用户会碰到「有时有进度有时没有」这种怪事）。 */
  const buildOutline = async (body, onProgress, onPage, onReset) => {
    const input = readOutlineInput(body, config)
    const t0 = Date.now()
    const size = input.size || { width: 1920, height: 1080 }
    const anchors = planAnchors({
      theme: input.theme,
      style: input.style,
      brand: input.brand,
      height: size.height,
      root: ctx.config.root,
    })
    const out = await pipeline.strategist({
      ...input,
      anchors,
      catalog: loadVisualizationCatalog(ctx.config.root),
      size,
      format: formatForCanvas(size) || 'banner',
      root: ctx.config.root,
      styleBrief: anchors.styleBrief,
      brandBrief: anchors.brandBrief,
      /* 只有明确要配图时，规划器才会提图片要求。 */
      images: input.images !== 'off',
      /* 「要不要先想」：这一阶段决定讲什么，默认 auto（端点不认就自动摘掉）。 */
      thinking: readThinking(body, config.ai.thinkingOutline),
      onProgress,
      /* ★ 增量：模型逐页写计划，写完一页就推一页（界面当场显示）。
         onReset 用来作废上一轮（上游重发时）。 */
      onPage,
      onReset,
    })
    const warnings = [...out.warnings]
    if (input.materialMeta.truncated) {
      warnings.unshift(`材料超过 ${config.limits.materialChars} 字，只用了前 ${config.limits.materialChars} 字`)
    }
    if (input.materialMeta.thin && input.material) {
      warnings.push('材料很短，总结可能只能覆盖到这些内容')
    }
    /* 摘要与关键结论：上游没有这两个字段，它们是沟通契约与每页 Core message
       的投影 —— 给人看的「这份稿子要干什么」。 */
    const comm = out.plan.communication || {}
    const summary = [comm.communication_intent, comm.audience_outcome].filter(Boolean).join('。')
    const keyPoints = (out.outline || [])
      .filter((p) => p && p.kind !== 'cover' && p.kind !== 'closing')
      .map((p) => p.core_message || (p.points || [])[0] || '')
      .filter(Boolean)
      .slice(0, 5)
    log(`outline ${out.outline.length} 页 / ${Date.now() - t0} ms · 规划模式 ${out.plan.mode}`)
    return {
      ok: true,
      title: out.plan.project_name,
      summary,
      keyPoints,
      outline: out.outline,
      pages: out.outline.length,
      model: out.model,
      warnings,
      material: { chars: input.materialMeta.chars, truncated: input.materialMeta.truncated },
      /* 规划产物：上游语法的两份 Markdown + 机器可读的计划。 */
      spec: { design: out.designSpec, lock: out.specLock },
      plan: out.plan,
      planMeta: {
        mode: out.plan.mode,
        readingMode: out.plan.reading_mode,
        style: input.style || '',
        /* 身份层：选了哪家 brand（brand 覆盖 style 的 fallback）。 */
        brand: input.brand || '',
        communication: comm,
        designStyle: out.plan.design_style,
      },
      ms: Date.now() - t0,
    }
  }

  router.post(`${prefix}/outlines`, async ({ body }) => buildOutline(body))

  /* 第 1 阶段 · 流式版。
     为什么要有这一条路：规划这一步要好几分钟（推理模型先「想」再写整份计划）。
     实测过：**浏览器自己不会掐断**「服务端一直不回字节」的请求（Chrome 对一个
     330 秒零字节的响应等到 340 秒照样正常返回），所以光放宽超时其实够用。
     但这一条路还是要留着，两个理由：
       ① 中间的反向代理会掐。nginx 的 proxy_read_timeout 默认 60 秒，一个三分钟
          不动的连接会被它掐掉；让服务端一直有字节流动，连接就不会被判死。
       ② 用户在等的时候得看得见它在干活 —— progress 事件带着「已收到多少字」。
     字节流动这件事，交给流式；等多久，交给我们自己的预算（见 outlineTimeoutMs）。 */
  router.post(`${prefix}/outlines/stream`, async ({ body, res }) => {
    /* 先开流，再做入参校验：流式端点如果在校验失败时直接返回 400，客户端拿到的
       就是一个没有事件流的裸错误，界面什么也显示不出来。顺序反过来之后，任何
       问题都变成流里的一条 error 事件。 */
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      /* 关掉反向代理的缓冲，否则事件会被攒着一起发，流式就没了 */
      'X-Accel-Buffering': 'no',
    })
    const send = (event) => {
      try { res.write(`data: ${JSON.stringify(event)}\n\n`) } catch { /* 客户端已断开 */ }
    }
    /* ★ 保活：模型慢的时候（实测一页 400~640 秒），流上会**一个字节都没有**
       地静默好几分钟。客户端与代理的空闲超时会把这���流掐断 ——
       undici 的 body timeout 是 300 秒，nginx 的 proxy_read_timeout 默认 60 秒。
       每 15 秒写一个 SSE 注释行：注释对客户端不可见（只认 data: 行），
       但足以让连接不被判死。 */
    const keepalive = setInterval(() => {
      try { res.write(': keepalive\n\n') } catch { /* 客户端已断开 */ }
    }, 15_000)
    if (typeof keepalive.unref === 'function') keepalive.unref()
    try {
      send({ type: 'stage', stage: 'plan' })
      const out = await buildOutline(body, (x) => send({
        type: 'progress',
        chars: x.chars,
        /* 思考了多少字：推理模型先「想」再写正文，只报正文的话这段是空白。 */
        reasoningChars: x.reasoningChars || 0,
        ms: x.ms,
      }), (page, index) => {
        /* 一页写完了 —— 立刻推出去，界面不用等整份计划。 */
        send({ type: 'outline-page', index, page })
      }, () => {
        /* 上游把这一轮推倒了重来：之前推出去的页作废。 */
        send({ type: 'outline-restart' })
      })
      send({ type: 'done', ...out })
    } catch (e) {
      send({
        type: 'error',
        error: (e && e.code) || 'outline-failed',
        detail: (e && (e.detail || e.message)) || '规划没有成功',
      })
    } finally {
      clearInterval(keepalive)
      try { res.end() } catch { /* ignore */ }
    }
  })

  router.post(`${prefix}/decks`, async ({ body }) => {
    /* 直接存一份已经成形的文档（不经模型）。这是给宿主用的：TeacherWiz 自己的
       编辑器写出来的稿子，或一次导入的结果，都可以这样落库 —— 于是「我的课件」
       列表里不会只有模型生成的稿子。 */
    if (body.doc !== undefined && body.outline === undefined) {
      const doc = typeof body.doc === 'string' ? JSON.parse(body.doc) : body.doc
      if (!doc || typeof doc !== 'object' || !Array.isArray(doc.slides)) {
        throw new AppError(400, 'bad-doc', 'doc 必须是带 slides 数组的文档对象')
      }
      if (doc.slides.length > config.limits.deckPages * 4) {
        throw new AppError(400, 'too-many-pages', '这份文档页数过多，不是一份课件')
      }
      const deck = await store.create({
        title: doc.title || asString(body.title, 200) || '未命名演示',
        doc,
        theme: asString(body.theme, 40) || (doc.theme && doc.theme.background ? 'custom' : ''),
        model: '',
        warnings: [],
        source: null,
      })
      log(`deck ${deck.id} imported ${deck.slides} 页`)
      return { ok: true, id: deck.id, deck: summarizeDeck(deck), doc: deck.doc, slides: deck.slides, title: deck.title }
    }

    const input = readDeckInput(body, config)
    const t0 = Date.now()
    const built = await pipeline.deck({
      outline: input.outline,
      topic: input.topic,
      title: input.title,
      summary: input.summary,
      theme: input.theme,
      size: input.size,
    })
    const deck = await store.create({
      title: built.doc.title || input.title || '未命名演示',
      doc: built.doc,
      theme: built.theme || input.theme,
      model: built.model,
      warnings: built.warnings,
      source: {
        topic: input.topic,
        summary: input.summary,
        keyPoints: input.keyPoints,
        outline: input.outline,
      },
    })
    log(`deck ${deck.id} ${deck.slides} 页 / ${Date.now() - t0} ms`)
    return {
      ok: true,
      id: deck.id,
      deck: summarizeDeck(deck),
      doc: deck.doc,
      slides: deck.slides,
      title: deck.title,
      model: built.model,
      warnings: built.warnings,
      ms: Date.now() - t0,
    }
  })

  /* 大纲 → **原生 .pptx** → 可编辑文档。
     这是前端首屏默认走的那条路：先把稿子写成真正的 PowerPoint，再读回来交给
     编辑器。返回的 doc 已经是完整文档（带坐标），不是 compact；表格、图表在
     .pptx 里和编辑器里都是原生对象。 */
  router.post(`${prefix}/decks/native`, async ({ body }) => {
    const input = readDeckInput(body, config)
    const t0 = Date.now()
    const built = await pipeline.deck({
      outline: input.outline,
      topic: input.topic,
      title: input.title,
      summary: input.summary,
      theme: input.theme,
      size: input.size,
    })
    const convert = await ctx.getConvert()
    const native = await renderNativeDeck(convert, built.doc, {
      /* 标题的规则：填了主题用主题，没填才用 AI 总结的那一个。 */
      title: String(input.topic || '').trim() || input.title || built.doc.title,
    })
    const warnings = [...built.warnings, ...nativeReportWarnings(native)]
    const deck = await store.create({
      title: native.doc.title || built.doc.title || input.title || '未命名演示',
      doc: native.doc,
      theme: built.theme || input.theme,
      model: built.model,
      warnings,
      native: true,
      source: {
        topic: input.topic,
        summary: input.summary,
        keyPoints: input.keyPoints,
        outline: input.outline,
      },
    })
    if (typeof store.putNative === 'function') {
      try { await store.putNative(deck.id, native.bytes) } catch (e) { log(`native file store failed: ${e && e.message}`) }
    }
    log(`native deck ${deck.id} ${deck.slides} 页 · ${(native.bytes.length / 1024).toFixed(1)} KB / ${Date.now() - t0} ms`)
    return {
      ok: true,
      id: deck.id,
      deck: summarizeDeck(deck),
      doc: native.doc,
      slides: native.slides,
      title: deck.title,
      model: built.model,
      warnings,
      native: {
        generated: true,
        editable: true,
        slides: native.slides,
        bytes: native.bytes.length,
        width: native.doc.size && native.doc.size.width,
        height: native.doc.size && native.doc.size.height,
        download: `${prefix}/decks/${deck.id}/pptx`,
        export: native.exportReport && native.exportReport.counts,
        import: native.importReport && native.importReport.counts,
      },
      ms: Date.now() - t0,
    }
  })

  /* 规划产物 → 重新渲染。
     客户端把第 1 阶段拿到的 plan 与（人改过的）outline 送回来；服务端以**人的
     版本为准**重渲染 design_spec.md / spec_lock.md —— 单一事实源，spec 不会
     和人看到的页对不上。渲染完再按上游 schema 校验一次，不过就报错（不硬上）。 */
  function rebuildArtifacts(body, input) {
    if (!body.plan || typeof body.plan !== 'object') return { spec: null, plan: null }
    const plan = applyOutlineEdits(body.plan, input.outline)
    const size = input.size || { width: 1920, height: 1080 }
    const art = buildArtifacts(plan, {
      pages: plan.pages.length,
      size,
      format: formatForCanvas(size) || 'banner',
      root: ctx.config.root,
      language: body.language || 'zh-Hans',
      date: new Date().toISOString().slice(0, 10),
      /* 旁白开着时，§I 的 Narration Audio 要写 enabled —— 上游按这一行决定
         有没有旁白（workflows/routing.md:59）。 */
      narration: !!(input.narration && input.narration.enabled),
    })
    if (!art.ok) {
      throw new AppError(422, 'spec-invalid',
        `规划产物没有通过校验：\n- ${art.errors.slice(0, 8).join('\n- ')}`)
    }
    return { spec: { designSpec: art.designSpec, specLock: art.specLock }, plan }
  }

  /* 大纲 → 模型逐页写**合同 SVG** → ppt-master 编译 → 回读成可编辑文档。
     这是**主线**：ppt-master 当生成器 —— 模型负责版面，引擎负责把数据页换成
     原生表格 / 原生图表，编译器产出真正的 PowerPoint 对象（真表格、真图表、
     真文本框），再读回来交给 Bento 编辑器。
     与 /decks/native 的差别只有「谁决定版面」：那边由 expandDoc 确定性排版
     （快、稳，但观感是模板的），这边是模型写绝对坐标 —— 因此能出真公式与
     custGeom，代价是逐页调模型。
     单页校验不过就把原因回喂重试一次（省掉整页重做），仍不过就把该页剔除并在
     warnings 里说明，不让整批失败。 */
  router.post(`${prefix}/decks/design`, async ({ body }) => {
    const input = readDeckInput(body, config)
    const t0 = Date.now()
    /* 这一步可以用**另一个模型**（网页配置里的「逐页模型」）：画版面是照着合同
       执行，而它是整条链最慢的一段。未配逐页模型时就是主模型，行为不变。 */
    const resolved = pipeline.designProvider()     /* {ok, provider, info}；未配模型时在这里就 503 */
    const provider = resolved.provider
    const convert = await ctx.getConvert()
    const designer = createDesigner({ native: ctx.native, convert, root: ctx.config.root })
    const built = rebuildArtifacts(body, input)
    const out = await designer.design({
      provider,
      topic: input.topic,
      outline: input.outline,
      title: input.title,
      theme: input.theme,
      style: input.style,
      brand: input.brand,
      images: input.images,
      narration: input.narration,
      size: input.size,
      spec: built.spec,
      plan: built.plan,
      retries: Number.isFinite(body.retries) ? Number(body.retries) : 1,
      /* 逐页并发的档位由**服务端配置**定，不听请求里的 —— 请求方没有理由
         把同一个上游端点压到更狠（限流会触发重试，反而更慢）。 */
            concurrency: config.design?.concurrency,
      /* 「要不要先想」：逐页画版面是照合同执行，默认 auto（实测关掉会大面积越界）。 */
      thinking: readThinking(body, config.ai.thinkingDesign),
      onPage: (e) => log(`design 第 ${e.index + 1} 页 ok · ${e.ms}ms`),
    })
    const warnings = []
    if (out.skipped.length) warnings.push(skippedWarning(out.skipped))
    const warns = out.pages.reduce((n, p) => n + p.warnings.length, 0)
    if (warns) warnings.push(`版面告警 ${warns} 处（模块区越界 / 整页只有一个根组等）`)
    if (out.nativeObjects.length) {
      const kinds = out.nativeObjects.reduce((m, o) => {
        m[o.kind] = (m[o.kind] || 0) + 1
        return m
      }, {})
      const parts = []
      if (kinds.table) parts.push(`${kinds.table} 个真表格`)
      if (kinds.chart) parts.push(`${kinds.chart} 个真图表`)
      warnings.push(`原生对象：${parts.join('、')}（在 PowerPoint 里可编辑、可改数）`)
    } else {
      warnings.push('这一稿没有原生表格 / 图表：材料里没有成组的可比数据')
    }
    const deck = await store.create({
      title: out.doc.title || input.topic || input.title || '未命名演示',
      doc: out.doc,
      theme: input.theme,
      model: provider.model,
      warnings,
      native: true,
      source: { topic: input.topic, summary: input.summary, keyPoints: input.keyPoints, outline: input.outline },
    })
    /* 生成时那份 ppt-master 编译出来的原生 .pptx 原样存下来：
       用户下载时拿到的就是这一份（没改过文档之前，字节级相同）。 */
    if (typeof store.putNative === 'function') {
      try { await store.putNative(deck.id, out.bytes) } catch (e) { log(`native file store failed: ${e && e.message}`) }
    }
    log(`design deck ${deck.id} ${out.slides} 页 · ${out.pages.length} 页合同 SVG · ${(out.bytes.length / 1024).toFixed(1)} KB / ${Date.now() - t0} ms`)
    return {
      ok: true,
      id: deck.id,
      deck: summarizeDeck(deck),
      doc: out.doc,
      slides: out.slides,
      title: deck.title,
      model: provider.model,
      warnings,
      designed: {
        generated: true,
        editable: true,
        slides: out.slides,
        pages: out.pages.length,
        skipped: out.skipped,
        bytes: out.bytes.length,
        compileMs: out.compileMs,
        usage: out.usage,
        style: out.style,
        nativeObjects: out.nativeObjects,
        inspected: out.inspected,
        /* 这一稿走的是哪条路：ppt-master（上游项目 + 上游导出）还是宿主兜底。 */
        route: out.route,
        width: out.doc.size && out.doc.size.width,
        height: out.doc.size && out.doc.size.height,
        download: `${prefix}/decks/${deck.id}/pptx`,
      },
      ms: Date.now() - t0,
    }
  })

  /* 设计路线 · 流式：把「正在做什么」逐条推给前端。
     用 SSE 而不是 WebSocket：单向、零依赖、自带断线语义，而且这个服务要能挂进
     别人的框架 —— SSE 只需要能写裸响应（ctx 里带了 res）。
     事件：stage（阶段）/ page-start / page-invalid（校验没过，带原因）/ page-retry /
     page-ok / page-skipped / page-error（上游失败）/ done / error。 */
  router.post(`${prefix}/decks/design/stream`, async ({ body, res }) => {
    /* 先开流，再做入参校验：流式端点如果在校验失败时直接返回 400，
       客户端拿到的就是一个没有事件流的裸错误，右栏什么也显示不出来。
       顺序反过来之后，任何问题都变成流里的一条 error 事件。 */
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      /* 关掉反向代理的缓冲，否则事件会被攒着一起发，流式就没了 */
      'X-Accel-Buffering': 'no',
    })
    const send = (event) => {
      try { res.write(`data: ${JSON.stringify(event)}\n\n`) } catch { /* 客户端已断开 */ }
    }
    /* ★ 保活：这一段最安静 —— 模型画一页要几百秒（慢模型实测 400~640 秒），
       流上会一个字节都没有地静默好几分钟。客户端与代理的空闲超时会把它掐断
       （undici 的 body timeout 300 秒、nginx 的 proxy_read_timeout 60 秒）。
       每 15 秒写一个 SSE 注释行：注释对客户端不可见（只认 data: 行），
       但足以让连接不被判死。 */
    const keepalive = setInterval(() => {
      try { res.write(': keepalive\n\n') } catch { /* 客户端已断开 */ }
    }, 15_000)
    if (typeof keepalive.unref === 'function') keepalive.unref()
    try {
      const input = readDeckInput(body, config)
      /* 同非流式那条：逐页画版面可以用另一个模型（网页配置里的「逐页模型」）。 */
      const resolved = pipeline.designProvider()
      const provider = resolved.provider
      const convert = await ctx.getConvert()
      const designer = createDesigner({ native: ctx.native, convert, root: ctx.config.root })
      const built = rebuildArtifacts(body, input)
      send({ type: 'stage', stage: 'start', pages: (input.outline || []).length })
      const out = await designer.design({
        provider,
        topic: input.topic,
        outline: input.outline,
        title: input.title,
        theme: input.theme,
        style: input.style,
        brand: input.brand,
        images: input.images,
        narration: input.narration,
        size: input.size,
        spec: built.spec,
        plan: built.plan,
        retries: Number.isFinite(body.retries) ? Number(body.retries) : 1,
        timeoutMs: Number.isFinite(body.timeoutMs) ? Number(body.timeoutMs) : undefined,
        /* 逐页并发的档位由**服务端配置**定，不听请求里的（见非流式那条）。 */
        concurrency: config.design?.concurrency,
        /* 「要不要先想」：逐页画版面是照合同执行，默认 auto（实测关掉会大面积越界）。 */
        thinking: readThinking(body, config.ai.thinkingDesign),
        onEvent: send,
      })
      const warnings = []
      if (out.skipped.length) warnings.push(skippedWarning(out.skipped))
      const warns = out.pages.reduce((n, p) => n + p.warnings.length, 0)
      if (warns) warnings.push(`版面告警 ${warns} 处（模块区越界 / 整页只有一个根组等）`)
      if (out.nativeObjects.length) {
        const kinds = out.nativeObjects.reduce((m, o) => {
          m[o.kind] = (m[o.kind] || 0) + 1
          return m
        }, {})
        const parts = []
        if (kinds.table) parts.push(`${kinds.table} 个真表格`)
        if (kinds.chart) parts.push(`${kinds.chart} 个真图表`)
        warnings.push(`原生对象：${parts.join('、')}（在 PowerPoint 里可编辑、可改数）`)
      }
      const deck = await store.create({
        title: out.doc.title || input.topic || input.title || '未命名演示',
        doc: out.doc,
        theme: input.theme,
        model: provider.model,
        warnings,
        native: true,
        source: { topic: input.topic, summary: input.summary, keyPoints: input.keyPoints, outline: input.outline },
      })
      if (typeof store.putNative === 'function') {
        try { await store.putNative(deck.id, out.bytes) } catch (e) { log(`native file store failed: ${e && e.message}`) }
      }
      send({
        type: 'done',
        id: deck.id,
        deck: summarizeDeck(deck),
        doc: out.doc,
        slides: out.slides,
        title: deck.title,
        model: provider.model,
        warnings,
        designed: {
          pages: out.pages.length,
          skipped: out.skipped,
          bytes: out.bytes.length,
          compileMs: out.compileMs,
          usage: out.usage,
          style: out.style,
          nativeObjects: out.nativeObjects,
          inspected: out.inspected,
          route: out.route,
          width: out.doc.size && out.doc.size.width,
          height: out.doc.size && out.doc.size.height,
          download: `${prefix}/decks/${deck.id}/pptx`,
        },
      })
    } catch (e) {
      send({
        type: 'error',
        error: (e && e.code) || 'internal-error',
        detail: (e && e.detail) || (e && e.message) || '服务内部出错',
      })
    } finally {
      clearInterval(keepalive)
      try { res.end() } catch { /* ignore */ }
    }
  })

  router.get(`${prefix}/decks`, async ({ query }) => {
    const limit = Math.max(1, Math.min(200, Number(query.get('limit')) || 50))
    const offset = Math.max(0, Number(query.get('offset')) || 0)
    const r = await store.list({ limit, offset })
    return { ok: true, items: r.items, total: r.total, limit, offset }
  })

  /* 下载这份课件的原生 .pptx。
     两件事要分清：
       · **没改过**（文档版本 == 生成时的版本）→ 直接发生成时那份文件：
         ppt-master 编译出来的原件，字节级相同（真表格 / 真图表 / 真公式都在）。
       · **改过了** → 那份原件已经过期，按当前文档重新导出（零依赖写入器：
         真表格真图表仍在，公式会变成文字），并在响应头说明走的哪条路。
     改过的稿子想要高保真，走编辑器里的「导出」—— 那边在浏览器里量过版面，
     再交给 ppt-master 编译。 */
  router.get(`${prefix}/decks/:id/pptx`, async ({ params }) => {
    const deck = await store.get(params.id)
    if (!deck) throw new AppError(404, 'deck-not-found', '没有这份课件')
    const PPTX_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    if (deck.nativeVersion && deck.nativeVersion === deck.version && typeof store.getNative === 'function') {
      const stored = await store.getNative(params.id).catch(() => null)
      if (stored && stored.length) {
        log(`deck ${params.id} native file (ppt-master, 原件)`)
        return {
          bytes: Buffer.from(stored),
          contentType: PPTX_TYPE,
          fileName: `${safeBase(deck.title || 'wizdeck')}.pptx`,
          headers: {
            'X-WizDeck-Slides': String(deck.slides || 0),
            'X-WizDeck-Native': 'ppt-master',
          },
        }
      }
    }
    const convert = await ctx.getConvert()
    let result
    try {
      result = await exportPptx(convert, JSON.stringify(deck.doc))
    } catch (e) {
      if (e instanceof AppError) throw e
      throw new AppError(422, 'pptx-export-failed', (e && e.message ? e.message : String(e)).slice(0, 400))
    }
    const bytes = Buffer.from(result.bytes)
    log(`deck ${params.id} export ${(bytes.length / 1024).toFixed(1)} KB / zero-dependency`)
    return {
      bytes,
      contentType: PPTX_TYPE,
      fileName: `${safeBase(deck.title || 'wizdeck')}.pptx`,
      headers: {
        'X-WizDeck-Slides': String((result.stats && result.stats.slides) || deck.slides || 0),
        'X-WizDeck-Native': 'zero-dependency',
      },
    }
  })

  router.get(`${prefix}/decks/:id`, async ({ params }) => {
    const deck = await store.get(params.id)
    if (!deck) throw new AppError(404, 'deck-not-found', '没有这份课件')
    return { ok: true, deck: summarizeDeck(deck), doc: deck.doc }
  })

  router.put(`${prefix}/decks/:id`, async ({ params, body }) => {
    const current = await store.get(params.id)
    if (!current) throw new AppError(404, 'deck-not-found', '没有这份课件')
    const patch = {}
    if (body.doc !== undefined) {
      if (!body.doc || typeof body.doc !== 'object' || !Array.isArray(body.doc.slides)) {
        throw new AppError(400, 'bad-doc', 'doc 必须是带 slides 数组的文档对象')
      }
      patch.doc = body.doc
    }
    if (body.title !== undefined) patch.title = asString(body.title, 200).trim() || current.title
    if (!Object.keys(patch).length) throw new AppError(400, 'nothing-to-update', '没有要保存的内容')
    const next = await store.update(params.id, patch)
    log(`deck ${params.id} saved v${next.version}`)
    return { ok: true, deck: summarizeDeck(next), updatedAt: next.updatedAt, version: next.version }
  })

  router.delete(`${prefix}/decks/:id`, async ({ params }) => {
    const removed = await store.remove(params.id)
    if (!removed) throw new AppError(404, 'deck-not-found', '没有这份课件')
    return { ok: true, deleted: params.id }
  })
}

export { readOutlineInput }
