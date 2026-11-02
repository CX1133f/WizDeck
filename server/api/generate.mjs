/* ============================================================================
   server/api/generate.mjs — 两个阶段 + 课件的增删改查
   ----------------------------------------------------------------------------
   路由（都在 /api/v1 之下）：

     POST   /outlines          材料/主题 → 摘要 + 可编辑大纲（数据页带数据）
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
import { normalizeMaterial } from '../core/material.mjs'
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
    size: body.size && typeof body.size === 'object' ? body.size : undefined,
  }
}

export function registerGenerateRoutes(router, ctx, prefix) {
  const { config, pipeline, store } = ctx
  const log = ctx.log

  /* 第 1 阶段：材料 → **ppt-master 的规划产物**。
     这一步换掉了宿主自己那套「摘要 + 十页型大纲」提示词：现在由上游的
     Strategist 方法产出沟通契约、叙事模式、页面 roster 与节奏，并渲染成上游
     语法的 design_spec.md / spec_lock.md（按上游 schema 校验）。
     交给人的仍是那份可编辑的大纲 —— 它是 §IX roster 的机器可读投影。 */
  router.post(`${prefix}/outlines`, async ({ body }) => {
    const input = readOutlineInput(body, config)
    const t0 = Date.now()
    const size = input.size || { width: 1920, height: 1080 }
    const anchors = planAnchors({
      theme: input.theme,
      style: input.style,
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
        communication: comm,
        designStyle: out.plan.design_style,
      },
      ms: Date.now() - t0,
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
      title: built.doc.title || input.title,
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
    const resolved = pipeline.provider()          /* {ok, provider, info}；未配模型时在这里就 503 */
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
      size: input.size,
      spec: built.spec,
      plan: built.plan,
      retries: Number.isFinite(body.retries) ? Number(body.retries) : 1,
      onPage: (e) => log(`design 第 ${e.index + 1} 页 ok · ${e.ms}ms`),
    })
    const warnings = []
    if (out.skipped.length) warnings.push(`${out.skipped.length} 页未通过编译前校验，已从产物中剔除`)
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
      title: out.doc.title || input.title || input.topic || '未命名演示',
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
    try {
      const input = readDeckInput(body, config)
      const resolved = pipeline.provider()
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
        size: input.size,
        spec: built.spec,
        plan: built.plan,
        retries: Number.isFinite(body.retries) ? Number(body.retries) : 1,
        timeoutMs: Number.isFinite(body.timeoutMs) ? Number(body.timeoutMs) : undefined,
        onEvent: send,
      })
      const warnings = []
      if (out.skipped.length) warnings.push(`${out.skipped.length} 页未通过编译前校验，已从产物中剔除`)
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
        title: out.doc.title || input.title || input.topic || '未命名演示',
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
