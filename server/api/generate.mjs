/* ============================================================================
   server/api/generate.mjs — 两个阶段 + 课件的增删改查
   ----------------------------------------------------------------------------
   路由（都在 /api/v1 之下）：

     POST   /outlines        材料/主题 → 摘要 + 可编辑大纲
     POST   /decks/design    大纲 → **模型逐页写合同 SVG** → ppt-master 编译 → 回读（ppt-master 当生成器）
     POST   /decks/native    大纲 → 原生 .pptx → 完整可编辑文档（首屏默认）
     POST   /decks           大纲 → compact 课件（给自接渲染器的宿主）
     GET    /decks           我的课件（列表，不含 doc）
     GET    /decks/:id      一份课件（含 doc）
     GET    /decks/:id/pptx  按当前内容下载原生 .pptx
     PUT    /decks/:id       保存编辑（doc / title）
     DELETE /decks/:id

   这一层只做三件事：**校验输入、调 core、决定响应形状**。真正的生成逻辑在
   core/pipeline.mjs，落库在 core/store.mjs —— 所以同一套能力可以被 TeacherWiz
   的服务直接 import，而不必经过这些 HTTP 路由。
   ========================================================================== */
import { AppError } from '../core/errors.mjs'
import { normalizeMaterial } from '../core/material.mjs'
import { safeBase } from '../core/native.mjs'
import { exportPptx } from '../core/pptx.mjs'
import { nativeReportWarnings, renderNativeDeck } from '../core/native-deck.mjs'
import { createDesigner } from '../core/design.mjs'
import { summarizeDeck } from '../core/store.mjs'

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
    size: body.size && typeof body.size === 'object' ? body.size : undefined,
  }
}

export function registerGenerateRoutes(router, ctx, prefix) {
  const { config, pipeline, store } = ctx
  const log = ctx.log

  router.post(`${prefix}/outlines`, async ({ body }) => {
    const input = readOutlineInput(body, config)
    const t0 = Date.now()
    const out = await pipeline.outline(input)
    const warnings = [...out.warnings]
    if (input.materialMeta.truncated) {
      warnings.unshift(`材料超过 ${config.limits.materialChars} 字，只用了前 ${config.limits.materialChars} 字`)
    }
    if (input.materialMeta.thin && input.material) {
      warnings.push('材料很短，总结可能只能覆盖到这些内容')
    }
    log(`outline ${out.outline.length} 页 / ${Date.now() - t0} ms`)
    return {
      ok: true,
      title: out.title,
      summary: out.summary,
      keyPoints: out.keyPoints,
      outline: out.outline,
      pages: out.outline.length,
      model: out.model,
      warnings,
      material: { chars: input.materialMeta.chars, truncated: input.materialMeta.truncated },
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
      source: {
        topic: input.topic,
        summary: input.summary,
        keyPoints: input.keyPoints,
        outline: input.outline,
      },
    })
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

  /* 大纲 → 模型逐页写**合同 SVG** → ppt-master 编译 → 回读成可编辑文档。
     与 /decks/native 的差别只有「谁决定版面」：那边由 expandDoc 确定性排版，
     这边是模型写绝对坐标 —— 因此能出真公式与 custGeom，代价是逐页调模型。
     单页校验不过就把原因回喂重试一次（省掉整页重做），仍不过就把该页剔除并在
     warnings 里说明，不让整批失败。 */
  router.post(`${prefix}/decks/design`, async ({ body }) => {
    const input = readDeckInput(body, config)
    const t0 = Date.now()
    const resolved = pipeline.provider()          /* {ok, provider, info}；未配模型时在这里就 503 */
    const provider = resolved.provider
    const convert = await ctx.getConvert()
    const designer = createDesigner({ native: ctx.native, convert, root: ctx.config.root })
    const out = await designer.design({
      provider,
      topic: input.topic,
      outline: input.outline,
      title: input.title,
      theme: input.theme,
      size: input.size,
      retries: Number.isFinite(body.retries) ? Number(body.retries) : 1,
      onPage: (e) => log(`design 第 ${e.index + 1} 页 ok · ${e.ms}ms`),
    })
    const warnings = []
    if (out.skipped.length) warnings.push(`${out.skipped.length} 页未通过编译前校验，已从产物中剔除`)
    const warns = out.pages.reduce((n, p) => n + p.warnings.length, 0)
    if (warns) warnings.push(`版面告警 ${warns} 处（模块区越界 / 整页只有一个根组等）`)
    const deck = await store.create({
      title: out.doc.title || input.title || input.topic || '未命名演示',
      doc: out.doc,
      theme: input.theme,
      model: provider.model,
      warnings,
      source: { topic: input.topic, summary: input.summary, keyPoints: input.keyPoints, outline: input.outline },
    })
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
      send({ type: 'stage', stage: 'start', pages: (input.outline || []).length })
      const out = await designer.design({
        provider,
        topic: input.topic,
        outline: input.outline,
        title: input.title,
        theme: input.theme,
        size: input.size,
        retries: Number.isFinite(body.retries) ? Number(body.retries) : 1,
        timeoutMs: Number.isFinite(body.timeoutMs) ? Number(body.timeoutMs) : undefined,
        onEvent: send,
      })
      const warnings = []
      if (out.skipped.length) warnings.push(`${out.skipped.length} 页未通过编译前校验，已从产物中剔除`)
      const warns = out.pages.reduce((n, p) => n + p.warnings.length, 0)
      if (warns) warnings.push(`版面告警 ${warns} 处（模块区越界 / 整页只有一个根组等）`)
      const deck = await store.create({
        title: out.doc.title || input.title || input.topic || '未命名演示',
        doc: out.doc,
        theme: input.theme,
        model: provider.model,
        warnings,
        source: { topic: input.topic, summary: input.summary, keyPoints: input.keyPoints, outline: input.outline },
      })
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

  /* 下载服务端保存的这份课件（按当前编辑内容现场导出，始终是原生对象）。 */
  router.get(`${prefix}/decks/:id/pptx`, async ({ params }) => {
    const deck = await store.get(params.id)
    if (!deck) throw new AppError(404, 'deck-not-found', '没有这份课件')
    const convert = await ctx.getConvert()
    let result
    try {
      result = await exportPptx(convert, JSON.stringify(deck.doc))
    } catch (e) {
      if (e instanceof AppError) throw e
      throw new AppError(422, 'pptx-export-failed', (e && e.message ? e.message : String(e)).slice(0, 400))
    }
    const bytes = Buffer.from(result.bytes)
    return {
      bytes,
      contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      fileName: `${safeBase(deck.title || 'wizdeck')}.pptx`,
      headers: {
        'X-WizDeck-Slides': String((result.stats && result.stats.slides) || deck.slides || 0),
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
