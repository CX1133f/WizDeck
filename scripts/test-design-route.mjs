#!/usr/bin/env node
/* ============================================================================
   scripts/test-design-route.mjs — 主线回归：ppt-master 生成原生 PPT + Bento 编辑
   ----------------------------------------------------------------------------
   这一轮引擎改造把三件事接成了一条线，回归就盯这三条：

     1. **风格**：ppt-master 的全套 style 工作区（14 套）能被服务端读出来，
        并把它的**方法层**（论证纪律、页面角色、构图/密度/装饰/颜色分工）送进
        模型的系统提示词 —— 风格不是模板，是一套贯穿全篇的方法。
     2. **原生对象**：模型画版面，引擎把数据页的槽位换成 PowerPoint 的
        **真表格 / 真图表**（`data-pptx-replace-with` + JSON 载荷），
        编译出来的 .pptx 里必须有 `<a:tbl>` 与图表部件 —— 不是画出来的格子。
     3. **回读**：那份 .pptx 读回来仍是 Bento 可编辑文档，表格 / 图表是
        TableElement / ChartElement。

   没有 Python 编译器时**跳过**（而不是失败）：高保真是可选能力。
   用法：node scripts/test-design-route.mjs
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'
import { startServer, ROOT } from './lib/server.mjs'
import { startFakeAi } from './lib/fake-ai.mjs'
import { readZip } from '../kernel/src/convert/zip.ts'

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

const MODEL = 'fake-model-for-design-route'
const SIZE = { width: 1920, height: 1080 }

const cleanups = []
try {
  const ai = await startFakeAi()
  cleanups.push(() => ai.stop())
  const srv = await startServer({
    env: {
      WIZDECK_AI_BASE_URL: ai.url,
      WIZDECK_AI_API_KEY: 'sk-fake-design-route',
      WIZDECK_AI_MODEL: MODEL,
    },
  })
  cleanups.push(() => srv.stop())

  const health = await (await fetch(`${srv.url}/api/v1/health`)).json()
  const canNative = !!(health.features && health.features.pptxNative === true)

  /* ── 1. 风格目录 ──────────────────────────────────────────────────── */
  console.log('\n— 风格目录（ppt-master 的 style 工作区）—')
  const styles = health.styles || []
  check('健康检查报出风格目录', Array.isArray(styles) && styles.length >= 14, String(styles.length))
  check('14 套风格一个不少（ppt-master 的全套）', styles.length === 14, styles.map((s) => s.id).join(','))
  check('每套风格都有 id 与说明', styles.every((s) => s.id && typeof s.summary === 'string' && s.summary.length > 10))
  check('自带色板的风格被标出来', styles.filter((s) => s.hasPalette).length >= 4,
    styles.filter((s) => s.hasPalette).map((s) => s.id).join(','))
  check('品牌三主题没有被风格目录顶掉（生成预设仍在）',
    styles.every((s) => !['brand', 'aurora', 'night'].includes(s.id)))

  if (!canNative) {
    console.log('\n— 跳过：这台机器没有可用的 Python 编译器（ppt-master）—')
    console.log('  主线的最后一段（编译成原生 PPT）本次未验证。')
    console.log('  装法：pip install -r vendor/ppt-master-main/requirements.txt，或设 WIZDECK_PYTHON。')
    console.log('\n— 跳过（不算失败）—')
  } else {

    /* ── 2. 大纲带出数据 ────────────────────────────────────────────── */
    console.log('\n— 大纲阶段把表格 / 图表的数据带出来了 —')
    const outlineRes = await fetch(`${srv.url}/api/v1/outlines`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: '季度回顾', pages: 8 }),
    })
    const outline = await outlineRes.json()
    const pages = outline.outline || []
    const tablePage = pages.find((p) => p.kind === 'table')
    const chartPage = pages.find((p) => p.kind === 'chart')
    check('大纲里有一页表格', !!tablePage, pages.map((p) => p.kind).join(','))
    check('表格页带着列与行', !!tablePage && Array.isArray(tablePage.table.columns) && tablePage.table.rows.length >= 3,
      JSON.stringify(tablePage && tablePage.table))
    check('图表页带着分类与系列', !!chartPage && chartPage.chart.categories.length >= 3 && chartPage.chart.series.length >= 1,
      JSON.stringify(chartPage && chartPage.chart))
    check('撑不起的表被降级成要点页',
      pages.some((p) => p.title === '撑不起的表' && p.kind === 'bullets') &&
      /撑不起/.test((outline.warnings || []).join('\n')),
      (outline.warnings || []).join('\n'))
    check('规划产物是上游语法的两份 Markdown',
      !!(outline.spec && outline.spec.design && outline.spec.design.includes('ppt-master-schema: design-spec/v1') &&
        outline.spec.lock && outline.spec.lock.includes('ppt-master-schema: spec-lock/v1')))
    check('spec 里每页都有 Audience move 与 Relationships',
      (outline.spec.design.match(/Audience move/g) || []).length === pages.length &&
      (outline.spec.design.match(/Relationships/g) || []).length === pages.length)
    check('锁里有每页节奏行',
      (outline.spec.lock.match(/- P\d\d: (anchor|dense|breathing)/g) || []).length === pages.length)
    check('规划带着沟通契约与叙事模式',
      !!(outline.planMeta && outline.planMeta.communication && outline.planMeta.communication.core_message && outline.planMeta.mode))

    /* ── 3. 主线：模型写版面 → ppt-master 编译 → 原生对象 ────────────── */
    console.log('\n— 主线：模型逐页写版面 → ppt-master 编译 → 真表格 / 真图表 —')
    let designRes
    let designed
    try {
      designRes = await fetch(`${srv.url}/api/v1/decks/design`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          outline: pages,
          /* 把第 1 阶段的 plan 送回去：服务端据此**以人的版本为准**重渲染
             design_spec.md / spec_lock.md，第 2 阶段才会用上游的 page-context。 */
          plan: outline.plan,
          topic: '季度回顾',
          title: outline.title,
          summary: outline.summary,
          theme: 'brand',
          style: 'mbb-consulting',
          size: SIZE,
          retries: 0,
        }),
      })
      designed = await designRes.json()
    } catch (e) {
      /* 传输层断了（ECONNRESET 之类）：这一段是全链最重的（逐页模型 + Python
         编译），整机内存吃紧时服务子进程可能先倒。裸栈看不出是谁死的 ——
         把服务端日志尾巴打出来再抛，失败要能指出是谁先倒的。 */
      console.error(`设计请求没跑完（${e && e.message}）。服务端日志尾巴：\n${srv.logs().slice(-2000)}`)
      throw e
    }
    check('设计路线返回 200', designRes.status === 200, JSON.stringify(designed).slice(0, 300))
    check('拿到课件 id', typeof designed.id === 'string' && designed.id.startsWith('dk_'), String(designed.id))

    const d = designed.designed || {}
    check('风格被记下来了', d.style === 'mbb-consulting', String(d.style))
    check('原生对象被记下来了（表格 + 图表）',
      Array.isArray(d.nativeObjects) && d.nativeObjects.some((o) => o.kind === 'table') && d.nativeObjects.some((o) => o.kind === 'chart'),
      JSON.stringify(d.nativeObjects))
    check('产物核验：包里数到了真表格与真图表',
      d.inspected && d.inspected.tables >= 1 && d.inspected.charts >= 1, JSON.stringify(d.inspected))
    check('提示里说明了原生对象', /原生对象/.test((designed.warnings || []).join('\n')), (designed.warnings || []).join('\n'))

    /* ★ 还原度的判据：这一稿必须跑在**上游项目**里，角色提示词来自上游原文，
       导出由上游 svg_to_pptx.py 完成 —— 不是宿主编译器代劳。 */
    check('生成走的是上游 ppt-master 项目路线', d.route && d.route.mode === 'ppt-master',
      JSON.stringify(d.route || {}))
    check('上游结构闸门（project_manager.py validate）没有报错', d.route && !(d.route.validateErrors || []).length,
      JSON.stringify((d.route && d.route.validateErrors) || []))
    check('角色提示词来自上游 Executor 原文',
      !!(d.route && d.route.roleFiles && d.route.roleFiles.includes('executor-base.md') && d.route.roleFiles.includes('shared-standards-core.md')),
      JSON.stringify((d.route && d.route.roleFiles) || []))
    check('上游导出闸门通过（终检没有错误）', d.route && !(d.route.gateErrors || []).length,
      JSON.stringify((d.route && d.route.gateErrors) || []).slice(0, 300))

    /* 风格的方法层真的进了模型提示词。
       判据要路线中立：两条路线（上游 Executor 角色原文 / 宿主的压缩契约）都把
       方法写进 system，但称呼不同 —— 用两条路线共有的 `data-pptx-page-role` 认。 */
    const svgCalls = ai.calls.filter((c) => /data-pptx-page-role|演示版面设计师/.test(c.system))
    const svgCall = [...svgCalls].reverse()[0]
    check('风格的方法进了系统提示词', !!svgCall && /金字塔|结论先行|叙事模式/.test(svgCall.system),
      svgCall ? svgCall.system.slice(0, 200) : '没有 SVG 阶段的调用')
    check('风格提示里写了「全篇一致」', svgCalls.some((c) => /全篇一致/.test(c.system)))
    /* 槽位协议只出现在数据页那一页的提示里，所以整批页提示里找。 */
    check('数据页给了槽位协议', svgCalls.some((c) => /wizdeck-native-slot/.test(`${c.system}\n${c.user}`)),
      `${svgCalls.length} 次页提示里都没有槽位协议`)
    /* 第 2 阶段的页 brief 来自上游的 page-context（不是我们自己编的模板）：
       提示词里应带 §IX 的 Audience move / Relationships 与本页节奏。 */
    const pageCall = [...svgCalls].reverse().find((c) => /Audience move/.test(c.user))
    check('页 brief 来自上游的 page-context（含 Audience move / Relationships）',
      !!pageCall && /Audience move/.test(pageCall.user) && /Relationships/.test(pageCall.user),
      pageCall ? pageCall.user.slice(0, 300) : '没有找到带 brief 的页提示')
    check('页 brief 带着跨页锚点（沟通契约 / 色板 / 节奏）',
      !!pageCall && /核心信息/.test(pageCall.user) && /色板/.test(pageCall.user) && /本页节奏/.test(pageCall.user),
      pageCall ? pageCall.user.slice(0, 300) : '没有找到带 brief 的页提示')
    /* 数据页：上游那一份可视化模板的**原文**要进这一页的提示（继承画法，不是发明）。 */
    check('数据页带上游模板原文进页提示',
      svgCalls.some((c) => /本页要继承的上游模板/.test(c.user) && /<svg[\s>]/.test(c.user.split('本页要继承的上游模板')[1] || '')),
      '没有一页带模板')

    /* 上游 brief 是「方法层」，**不顶掉**宿主的权威内容：人改过的大纲才是
       这一页该画什么，而且没有 Python（拿不到 brief）时它是模型唯一的内容。
       少了这一段，页提示就只剩一个标题 —— 模型画不出东西。 */
    check('页提示同时带着宿主的权威内容（第 N 页 + 页标题 + 要点）',
      !!pageCall && /第 \d+ 页/.test(pageCall.user) && /页标题：/.test(pageCall.user) && /要点/.test(pageCall.user),
      pageCall ? pageCall.user.slice(0, 600) : '没有找到带 brief 的页提示')

    /* 真的 .pptx：包里有真表格与图表部件。 */
    const dl = await fetch(`${srv.url}${d.download}`)
    const bytes = Buffer.from(await dl.arrayBuffer())
    check('可以下载这份原生 .pptx', dl.status === 200 && bytes.length > 1000 && bytes[0] === 0x50 && bytes[1] === 0x4b,
      `${dl.status} ${bytes.length}`)
    const parts = await readZip(new Uint8Array(bytes))
    const names = [...parts.keys()]
    const slideXml = names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    const chartParts = names.filter((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n))
    const body = slideXml.map((n) => Buffer.from(parts.get(n)).toString('utf8')).join('\n')
    check('产物里有原生表格（a:tbl）', body.includes('<a:tbl>'))
    check('产物里有图表部件', chartParts.length >= 1, chartParts.join(','))
    check('图表带着内嵌工作簿（数据可编辑）', names.some((n) => n.startsWith('ppt/embeddings/')),
      names.filter((n) => n.includes('embeddings')).join(','))
    check('产物里有真文本框（a:t）', body.includes('<a:t>'))
    check('下载的就是生成时那份原件（响应头标明 ppt-master）', dl.headers.get('x-wizdeck-native') === 'ppt-master',
      String(dl.headers.get('x-wizdeck-native')))
    /* 标题要一路到底：画布用主题，包里的文档属性也得是它。上游只在项目根给了
       metadata.json 时才写 dc:title（builder.py 明说「不猜标题，宁可空着」），
       空着的话回读就兜底成 'Imported deck' —— 那正是这处要钉死的东西。 */
    check('画布标题用的是主题，不是回读来的通用名',
      (designed.doc || {}).title === '季度回顾', JSON.stringify((designed.doc || {}).title))
    const coreXml = Buffer.from(parts.get('docProps/core.xml') || '').toString('utf8')
    check('上游导出的 .pptx 里 dc:title 就是这个标题', /<dc:title>季度回顾<\/dc:title>/.test(coreXml),
      coreXml.slice(0, 240))
    fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true })
    fs.writeFileSync(path.join(ROOT, 'tmp', 'design-route.pptx'), bytes)

    /* 改过文档之后：原件过期，下载按当前内容重新导出，并说明走的哪条路。 */
    const edited = await fetch(`${srv.url}/api/v1/decks/${designed.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ doc: { ...(designed.doc || {}), title: '改过的稿子' } }),
    })
    check('保存改过的稿子', edited.status === 200, String(edited.status))
    const dl2 = await fetch(`${srv.url}${d.download}`)
    const bytes2 = Buffer.from(await dl2.arrayBuffer())
    check('改过之后下载走的是零依赖导出（响应头说明）', dl2.headers.get('x-wizdeck-native') === 'zero-dependency',
      String(dl2.headers.get('x-wizdeck-native')))
    check('改过之后下载的仍然是合法 .pptx', bytes2.length > 1000 && bytes2[0] === 0x50 && bytes2[1] === 0x4b,
      `${bytes2.length}`)

    /* ── 4. 回读：Bento 可编辑文档 ─────────────────────────────────── */
    console.log('\n— 回读：原生 PPT → Bento 可编辑文档 —')
    const doc = designed.doc || {}
    const els = (doc.slides || []).flatMap((s) => s.elements || [])
    check('回读后表格仍是真表格（TableElement）', els.some((e) => e.type === 'table'),
      JSON.stringify([...new Set(els.map((e) => e.type))]))
    check('回读后图表仍是真图表（ChartElement）', els.some((e) => e.type === 'chart'))
    check('回读后有真文本（TextElement）', els.some((e) => e.type === 'text'))

    /* ── 5. 没有风格时也能走主线 ───────────────────────────────────── */
    console.log('\n— 不指定风格也能出稿 —')
    const plain = await fetch(`${srv.url}/api/v1/decks/design`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outline: pages.slice(0, 3), topic: '无风格', theme: 'brand', size: SIZE, retries: 0 }),
    })
    const plainJson = await plain.json()
    check('不指定风格也返回 200', plain.status === 200, JSON.stringify(plainJson).slice(0, 200))
    check('不指定风格时风格字段是空', (plainJson.designed || {}).style === '', String((plainJson.designed || {}).style))

    /* ── 6. 边界：槽位画在别的组里，原生对象仍要落地 ─────────────────── */
    console.log('\n— 边界：数据区画在别的组里 —')
    const { injectNativeObjects, slotXml } = await import('../server/core/native-objects.mjs')
    const { createNative } = await import('../server/core/native.mjs')
    const { inspectPptx } = await import('../server/core/pptx-inspect.mjs')
    const nested =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" width="1920" height="1080">` +
      `<rect width="1920" height="1080" fill="#FFFFFF"/>` +
      `<g id="wrap" data-pptx-bounds="100 200 1700 700">` +
      slotXml({ x: 120, y: 260, w: 1680, h: 560 }) + `</g></svg>`
    const injected = injectNativeObjects(nested, {
      kind: 'table', size: SIZE, pageIndex: 1,
      data: { columns: ['甲', '乙', '丙'], rows: [['1', '2', '3'], ['4', '5', '6'], ['7', '8', '9']] },
    })
    check('嵌套的槽位被提到根级并说明', /移到页面根级/.test(injected.warnings.join('')), injected.warnings.join(''))
    const native = createNative({ root: process.cwd(), workDir: path.join(ROOT, 'tmp', 'test-design-route-work') })
    const compiled = await native.compile({
      svgs: [{ name: 'nested', svg: injected.svg }], width: 1920, height: 1080, title: 'nested', nativeObjects: true,
    })
    const seen = inspectPptx(compiled.bytes)
    check('嵌套情况下包里仍数到真表格', seen.tables >= 1, JSON.stringify(seen))
  }

  /* ── 7. 逐页模型：画版面那一步可以换一个模型 ──────────────────────── */
  console.log('\n— 逐页模型（画版面那一步可以换一个模型）—')
  {
    /* 假上游把每次调用都记下来了（calls[].model）—— 这里就靠它看「哪一步用了哪个模型」。
       两步的系统提示词不同：画页那一步的提示词里带页面角色约定
       （data-pptx-page-role），规划那一步不带。 */
    const isPageCall = (c) => /data-pptx-page-role|演示版面设计师/.test(c.system || '')
    const FAST = 'fast-page-model'

    /* ① 没配逐页模型：两段都用主模型（行为与从前完全一样）。 */
    const aiPlain = await startFakeAi()
    const srvPlain = await startServer({
      env: { WIZDECK_AI_BASE_URL: aiPlain.url, WIZDECK_AI_API_KEY: 'sk-plain', WIZDECK_AI_MODEL: MODEL },
    })
    cleanups.push(() => aiPlain.stop(), () => srvPlain.stop())
    await fetch(`${srvPlain.url}/api/v1/outlines`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: '逐页模型', pages: 3 }),
    })
    await fetch(`${srvPlain.url}/api/v1/decks/design`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outline: [{ kind: 'cover', title: '封面', core_message: '开场' }], topic: '逐页模型', theme: 'brand', retries: 0 }),
    })
    const plainPages = aiPlain.calls.filter(isPageCall)
    const plainPlan = aiPlain.calls.filter((c) => !isPageCall(c))
    check('没配逐页模型时，画页那一步用主模型',
      plainPages.length > 0 && plainPages.every((c) => c.model === MODEL),
      `画页调用 ${plainPages.length} 次：${[...new Set(plainPages.map((c) => c.model))].join(',')}`)
    check('没配逐页模型时，规划那一步也用主模型',
      plainPlan.length > 0 && plainPlan.every((c) => c.model === MODEL),
      `规划调用 ${plainPlan.length} 次：${[...new Set(plainPlan.map((c) => c.model))].join(',')}`)

    /* ② 配了逐页模型：只有画页那一步换过去，规划仍旧用主模型。 */
    const aiFast = await startFakeAi()
    const srvFast = await startServer({
      env: {
        WIZDECK_AI_BASE_URL: aiFast.url, WIZDECK_AI_API_KEY: 'sk-fast',
        WIZDECK_AI_MODEL: MODEL, WIZDECK_AI_DESIGN_MODEL: FAST,
      },
    })
    cleanups.push(() => aiFast.stop(), () => srvFast.stop())
    await fetch(`${srvFast.url}/api/v1/outlines`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: '逐页模型', pages: 3 }),
    })
    await fetch(`${srvFast.url}/api/v1/decks/design`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outline: [{ kind: 'cover', title: '封面', core_message: '开场' }], topic: '逐页模型', theme: 'brand', retries: 0 }),
    })
    const fastPages = aiFast.calls.filter(isPageCall)
    const fastPlan = aiFast.calls.filter((c) => !isPageCall(c))
    check('配了逐页模型后，画页那一步用逐页模型',
      fastPages.length > 0 && fastPages.every((c) => c.model === FAST),
      `画页调用 ${fastPages.length} 次：${[...new Set(fastPages.map((c) => c.model))].join(',')}`)
    check('配了逐页模型后，规划那一步仍用主模型',
      fastPlan.length > 0 && fastPlan.every((c) => c.model === MODEL),
      `规划调用 ${fastPlan.length} 次：${[...new Set(fastPlan.map((c) => c.model))].join(',')}`)
  }

  console.log('')
  if (!canNative) {
    console.log('跳过（不算失败）：没有 Python 编译器，主线最后一段本次未验证')
  } else if (failures.length) {
    console.log(`✗ ${pass} 通过, ${failures.length} 失败`)
    for (const f of failures) console.log('  - ' + f)
    process.exitCode = 1
  } else {
    console.log(`全部 ${pass} 项通过`)
  }
} finally {
  for (const fn of cleanups.reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
}
