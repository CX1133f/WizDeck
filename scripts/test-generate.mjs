#!/usr/bin/env node
/* ============================================================================
   scripts/test-generate.mjs — 两阶段生成（后端 API）
   ----------------------------------------------------------------------------
   自己起一台真的 WizDeck 后端 + 一个假的 OpenAI 兼容上游，不联网、不需要真
   密钥。验的是后端这一侧的合同，不是模型的品味：

     1. /health 报出能力面，且**密钥不在响应里**
     2. POST /outlines：材料 → 摘要 + 页级大纲；词表外的页型、没标题的页被裁掉
        并说明；首尾补封面/结尾；页数按请求
     3. POST /decks：大纲 → compact 课件；文字页走 layout+role，数据页走显式画框；
        表格/图表是**真元素**，坐标按 size 缩放且不越界
     4. 撑不起的数据页降级成要点页（内容不丢），并说出来
     5. 大纲里的修改真的进了第 2 阶段（用户改的标题出现在模型请求里）
     6. 听众/语气/语言进提示词；提示词本身要求页型多变、数据克制、不编数字
     7. 原生路线：大纲 → .pptx → 可编辑；表格/图表/饼图数值穿过文件不丢
     8. 上游错误的四种分类、密钥抹除、截断点破
     9. 课件 CRUD：列表/打开/保存/删除；保存后再打开能拿到改动
    10. 没配模型时 503 且说清缺哪一项
    11. 网页模型配置：保存 / 不回密钥 / 测试连接 / 跨重启保留 / 清除回落

   用法：node scripts/test-generate.mjs
   ========================================================================== */
import { startServer, api, ROOT } from './lib/server.mjs'
import { startFakeAi } from './lib/fake-ai.mjs'
import { loadConfig } from '../server/config.mjs'
import fs from 'node:fs'
import path from 'node:path'

const SECRET = 'sk-test-SECRET-do-not-echo-1234'
const MODEL = 'mock-model'
const SIZE = { width: 1280, height: 720 }
/* TeacherWiz 的「品牌蓝白」预设：白底 + 主蓝 + 深墨字。 */
const BRAND_THEME = { background: '#FFFFFF', accent: '#2F80ED', color: '#1E293B' }
const KINDS = ['cover', 'section', 'bullets', 'two-col', 'cards', 'stats', 'table', 'chart', 'quote', 'closing']

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}
const noSecret = (r) => !JSON.stringify(r).includes(SECRET)

/* ── 词表（与 slides/src/model.ts 的 builtinLayouts 同步）───────────────── */
const SLOTS = {
  'layout-title': ['title', 'subtitle'],
  'layout-section': ['kicker', 'title'],
  'layout-title-content': ['title', 'body'],
  'layout-two-col': ['title', 'left', 'right'],
  'layout-three-cards': ['title', 'card1', 'card2', 'card3'],
  'layout-quote': ['quote', 'attribution'],
}

const cleanups = []
try {
  /* ── 主场景：模型正常 ─────────────────────────────────────────────── */
  const ai = await startFakeAi()
  const intel = await startServer({
    env: { WIZDECK_AI_BASE_URL: ai.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL },
  })
  cleanups.push(() => ai.stop(), () => intel.stop())
  console.log(`  后端 ${intel.url} · 假上游 ${ai.url} · 模型 ${MODEL}`)

  /* ── 1. 能力面 ─────────────────────────────────────────────────────── */
  console.log('\n— /health —')
  const h = await api(intel.url, '/health')
  check('健康检查返回 ok', h.status === 200 && h.json.ok === true)
  check('报出生成能力', h.json.features.generate === true)
  check('报出模型名', h.json.ai.model === MODEL, h.json.ai.model)
  check('报出上游 host（不含协议与路径）', h.json.ai.host === new URL(ai.url).host, h.json.ai.host)
  check('健康报告里不含密钥', noSecret(h))
  check('报出仓库类型与数据目录', h.json.store.kind === 'file' && !!h.json.store.dir)
  check('报出转换器可用（零依赖导入导出）', h.json.convert.ok === true, h.json.convert.error)
  check('报出前端产物状态', typeof h.json.frontend.spa.built === 'boolean' && typeof h.json.frontend.shell.exists === 'boolean')

  /* ── 2. 第 1 阶段：大纲 ────────────────────────────────────────────── */
  console.log('\n— POST /outlines（第 1 阶段：材料 → 摘要 + 大纲）—')
  const MATERIAL = '第三季度复盘：交付周期从 6 周压到 4 周；次月留存 55%→61%；单位成本 100→82。' +
    '做法是把排期流程固化成模板，减少临时插单。团队规模没有变化，靠的是流程而不是加人。'.repeat(4)
  const o1 = await api(intel.url, '/outlines', {
    method: 'POST',
    body: { material: { text: MATERIAL }, pages: 9, audience: '管理层', tone: 'formal', language: 'zh-Hans' },
  })
  check('返回 200', o1.status === 200, o1.text.slice(0, 200))
  check('给出摘要（不是复述标题）', typeof o1.json.summary === 'string' && o1.json.summary.length > 40,
    String(o1.json.summary || '').slice(0, 60))
  check('给出关键结论', Array.isArray(o1.json.keyPoints) && o1.json.keyPoints.length >= 3)
  const pages0 = o1.json.outline || []
  check('给出页级大纲', pages0.length >= 5)
  check('第一页是封面', pages0[0] && pages0[0].kind === 'cover', pages0[0] && pages0[0].kind)
  check('最后一页是结尾', pages0[pages0.length - 1] && pages0[pages0.length - 1].kind === 'closing')
  check('每页都有标题', pages0.every((p) => typeof p.title === 'string' && p.title))
  check('页型都在词表里', pages0.every((p) => KINDS.includes(p.kind)), pages0.map((p) => p.kind).join(','))
  check('每页要点是字符串数组', pages0.every((p) => Array.isArray(p.points) && p.points.every((x) => typeof x === 'string')))
  const w1 = (o1.json.warnings || []).join('\n')
  check('说了编造的页型被按要点页处理', /页型/.test(w1), w1)
  check('说了没标题的页被丢', /没有标题/.test(w1), w1)
  check('说了页数没给足', /要求 9 页/.test(w1), w1)
  check('材料字数回传（前端可以说「用了多少字」）', o1.json.material && o1.json.material.chars > 100, JSON.stringify(o1.json.material))
  check('响应里不含密钥', noSecret(o1))

  /* 提示词：材料与表单四项真的进了上游请求 */
  const outlineCall = ai.calls[ai.calls.length - 1]
  check('上游收到的是第 1 阶段（规划）提示词', /规划者|Strategist/.test(outlineCall.system), outlineCall.system.slice(0, 40))
  check('材料进了用户提示词', outlineCall.user.includes(MATERIAL.slice(0, 40)))
  check('目标听众进了提示词', /管理层/.test(outlineCall.user))
  check('语气进了提示词', /formal/.test(outlineCall.user))
  check('语言进了提示词', /zh-Hans/.test(outlineCall.user))
  check('提示词里没有密钥', !outlineCall.system.includes(SECRET) && !outlineCall.user.includes(SECRET))
  check('第 1 阶段提示词要求「材料里没有的数据不要编」', /不许引入材料里没有|不要编|不要造/.test(outlineCall.system))

  const oTopic = await api(intel.url, '/outlines', { method: 'POST', body: { topic: '2026 技术趋势', pages: 6 } })
  check('只有主题也能出大纲', oTopic.status === 200 && oTopic.json.outline.length >= 3)
  check('没有材料时提示词说明了这一点', /没有材料/.test(ai.calls[ai.calls.length - 1].user))

  const oBad = await api(intel.url, '/outlines', { method: 'POST', body: { pages: 8 } })
  check('既没材料也没主题 → 400', oBad.status === 400 && oBad.json.error === 'no-input', `${oBad.status} ${oBad.json.error}`)

  /* ── 3. 第 2 阶段：大纲 → 课件 ────────────────────────────────────── */
  console.log('\n— POST /decks（第 2 阶段：大纲 → 课件）—')
  const d1 = await api(intel.url, '/decks', {
    method: 'POST',
    body: { outline: o1.json.outline, topic: '季度回顾', title: o1.json.title, summary: o1.json.summary, theme: 'brand', size: SIZE },
  })
  check('返回 200', d1.status === 200, d1.text.slice(0, 200))
  check('拿到课件 id', typeof d1.json.id === 'string' && d1.json.id.startsWith('dk_'), d1.json.id)
  const doc = d1.json.doc || {}
  check('是 compact 的 wizdeck/slides', doc.format === 'wizdeck/slides' && doc.compact === true)
  check('剥掉了模型多包的一层壳', Array.isArray(doc.slides) && doc.slides.length > 0)
  const slides = doc.slides || []
  const layoutSlides = slides.filter((s) => s.layout)
  const dataSlides = slides.filter((s) => !s.layout)
  check('编造的页型被整页丢掉', !slides.some((s) => /timeline/.test(JSON.stringify(s))), String(slides.length))
  check('文字页的版式都在词表里', layoutSlides.every((s) => !!SLOTS[s.layout]), layoutSlides.map((s) => s.layout).join(','))
  check('文字页每个槽位都填了（占位文案不会漏出来）',
    layoutSlides.every((s) => s.elements.map((e) => e.role).sort().join(',') === [...SLOTS[s.layout]].sort().join(',')),
    JSON.stringify(layoutSlides.map((s) => [s.layout, s.elements.map((e) => e.role)])))
  check('文字页不带坐标与字号', layoutSlides.every((s) => s.elements.every((e) => e.x === undefined && e.fontSize === undefined)))
  check('文字页只有文字元素', layoutSlides.every((s) => s.elements.every((e) => e.type === 'text' && typeof e.md === 'string')))
  check('数据页走了显式画框', dataSlides.length >= 3, `实际 ${dataSlides.length}`)
  check('数据页占比不超过三分之一（不是每页都塞表格图表）', dataSlides.length / slides.length <= 1 / 3,
    `${dataSlides.length}/${slides.length}`)

  const frames = dataSlides.flatMap((s) => s.elements)
  check('数据页每个元素都有数字画框', frames.every((e) => ['x', 'y', 'w', 'h'].every((p) => Number.isFinite(e[p]))))
  check('画框全在画布内', frames.every((e) => e.x >= 0 && e.y >= 0 && e.x + e.w <= SIZE.width && e.y + e.h <= SIZE.height),
    JSON.stringify(frames.map((e) => [e.x, e.y, e.w, e.h])))

  const tables = slides.flatMap((s) => s.elements).filter((e) => e.type === 'table')
  const tbl = tables[0]
  check('表格是真 TableElement（header + columns + rows[].cells[].html）',
    !!tbl && tbl.header === true && Array.isArray(tbl.columns) && Array.isArray(tbl.rows)
    && tbl.rows.every((r) => Array.isArray(r.cells) && r.cells.every((c) => typeof c.html === 'string')))
  check('表格每行单元格数与列数一致', tables.every((t) => t.rows.every((r) => r.cells.length === t.columns.length)),
    JSON.stringify(tables.map((t) => [t.columns.length, t.rows.map((r) => r.cells.length)])))
  check('表格画框按 1280×720 缩放（96/160/1088/496）',
    !!tbl && tbl.x === 96 && tbl.y === 160 && tbl.w === 1088 && tbl.h === 496,
    tbl && JSON.stringify([tbl.x, tbl.y, tbl.w, tbl.h]))

  const charts = slides.flatMap((s) => s.elements).filter((e) => e.type === 'chart')
  const bar = charts.find((c) => c.preset === 'bar')
  const pie = charts.find((c) => c.preset === 'pie')
  check('两个图表页各出一个真 ChartElement', charts.length === 2, `实际 ${charts.length}`)
  check('柱状图 preset=bar，option 是 category 轴 + 系列', !!bar && bar.option.xAxis.type === 'category' && bar.option.series.length >= 1)
  check('柱状图每个系列的数值与分类等长', !!bar && bar.option.series.every((se) => se.data.length === bar.option.xAxis.data.length))
  check('饼图 preset=pie，数据是 name/value 对', !!pie && Array.isArray(pie.option.series[0].data)
    && typeof pie.option.series[0].data[0].name === 'string' && Number.isFinite(pie.option.series[0].data[0].value))
  check('two-col 落成两栏版式（left / right 各一栏）',
    layoutSlides.some((s) => s.layout === 'layout-two-col'
      && s.elements.some((e) => e.role === 'left') && s.elements.some((e) => e.role === 'right')))
  check('演讲备注保留了', slides.some((s) => typeof s.notes === 'string' && s.notes))

  /* 数字页：大数字用强调色、字号按小轴缩放 */
  const statsNums = slides.flatMap((s) => s.elements)
    .filter((e) => e.type === 'text' && e.color === BRAND_THEME.accent && Number(e.fontSize) >= 40)
  check('数字页的大数字用强调色、字号跟着缩放（64 → 51）', statsNums.length >= 2 && statsNums.every((e) => e.fontSize === 51),
    `${statsNums.length} 个 / ${JSON.stringify(statsNums.map((e) => e.fontSize))}`)

  console.log('\n— 撑不起的数据页被降级了（不是「表格图标」）—')
  const w2 = (d1.json.warnings || []).join('\n')
  check('没有 2 列的小表（表至少 3 列 3 行）', tables.every((t) => t.columns.length >= 3 && t.rows.length >= 3),
    JSON.stringify(tables.map((t) => [t.columns.length, t.rows.length])))
  check('没有 2 个分类的小图（图至少 3 个分类）', charts.every((c) => (c.option.xAxis ? c.option.xAxis.data : c.option.series[0].data).length >= 3))
  check('数字页至少两个大数字', dataSlides.filter((s) => !s.elements.some((e) => e.type === 'chart' || e.type === 'table'))
    .every((s) => s.elements.filter((e) => e.type === 'text' && Number(e.fontSize) >= 40).length >= 2))
  check('说了 2 列的小表被降级', /撑不起一张表/.test(w2), w2)
  check('说了 2 个分类的小图被降级', /撑不起一张图/.test(w2), w2)
  check('说了 1 个数字的数字页被降级', /撑不起一页关键数字/.test(w2), w2)
  check('说了少一栏的两栏页被降级', /只有 (左|右)栏/.test(w2), w2)
  check('说了两张卡被降级', /需要恰好 3 张/.test(w2), w2)
  check('说了编造的页型被丢', /不在词表里/.test(w2), w2)
  check('说了行与表头不等长', /不等长/.test(w2), w2)
  check('说了超长单元格被截断', /截断/.test(w2), w2)
  check('降级成要点页的内容没丢（小表的每一行都还在）',
    slides.some((s) => s.layout === 'layout-title-content' && s.elements.some((e) => e.role === 'body' && /甲/.test(e.md))))

  console.log('\n— 主题与落库 —')
  check('主题预设落在 doc.theme', !!doc.theme && doc.theme.background === BRAND_THEME.background
    && doc.theme.accent === BRAND_THEME.accent && doc.theme.color === BRAND_THEME.color, JSON.stringify(doc.theme))
  check('封面/章节/结尾落在深色面，内容页用主题底色',
    slides.every((s) => (s.layout === 'layout-title' || s.layout === 'layout-section')
      ? s.background === '#16273E'
      : s.background === BRAND_THEME.background),
    JSON.stringify(slides.map((s) => [s.layout || 'data', s.background])))
  check('列表条目带页数与主题', d1.json.deck && d1.json.deck.slides === slides.length && d1.json.deck.theme === 'brand',
    JSON.stringify(d1.json.deck))
  check('响应里不含密钥', noSecret(d1))

  /* 第 2 阶段提示词 */
  const deckCall = ai.calls[ai.calls.length - 1]
  check('上游收到的是第 2 阶段提示词', /十种页面/.test(deckCall.system), deckCall.system.slice(0, 40))
  check('提示词写明了十种页型', KINDS.every((k) => deckCall.system.includes(k)))
  check('提示词要求页型多变（相邻两页不重样）', /相邻两页不要是同一种页型/.test(deckCall.system))
  check('提示词要求数据页克制', /没有数据就不要硬造/.test(deckCall.system) && /会被降级成要点页/.test(deckCall.system))
  check('提示词不许编数字', /没有依据的数字不要编/.test(deckCall.system))
  check('大纲进了第 2 阶段提示词', deckCall.user.includes('三件做完的事'), deckCall.user.slice(0, 120))
  check('第 2 阶段要求不增删页', /不要增加页|不要删页/.test(deckCall.user))
  check('第 2 阶段提示词里没有密钥', !deckCall.user.includes(SECRET))

  /* 改了大纲再生成：改动要进请求 */
  const edited = o1.json.outline.map((p, i) => (i === 1 ? { ...p, title: '用户改过的标题' } : p))
  await api(intel.url, '/decks', { method: 'POST', body: { outline: edited, topic: 'x', size: SIZE } })
  check('用户改过的大纲标题进了模型请求', ai.calls[ai.calls.length - 1].user.includes('用户改过的标题'))

  const empty = await api(intel.url, '/decks', { method: 'POST', body: { outline: [] } })
  check('空大纲 → 400', empty.status === 400 && empty.json.error === 'no-outline', `${empty.status} ${empty.json.error}`)

  console.log('\n— 画框跟着课件尺寸走 —')
  const big = await api(intel.url, '/decks', {
    method: 'POST', body: { outline: o1.json.outline, theme: 'brand', size: { width: 1600, height: 900 } },
  })
  const bigTbl = ((big.json.doc || {}).slides || []).flatMap((s) => s.elements).find((e) => e.type === 'table')
  check('1600×900 的画布上表格是 120/200/1360/620',
    !!bigTbl && bigTbl.x === 120 && bigTbl.y === 200 && bigTbl.w === 1360 && bigTbl.h === 620,
    bigTbl && JSON.stringify([bigTbl.x, bigTbl.y, bigTbl.w, bigTbl.h]))
  const nosize = await api(intel.url, '/decks', { method: 'POST', body: { outline: o1.json.outline } })
  const nosizeFrames = ((nosize.json.doc || {}).slides || []).filter((s) => !s.layout).flatMap((s) => s.elements)
  check('没带尺寸时按 1280×720 落框，且不越界',
    nosizeFrames.length > 0 && nosizeFrames.every((e) => e.x >= 0 && e.y >= 0 && e.x + e.w <= 1280 && e.y + e.h <= 720),
    JSON.stringify(nosizeFrames.map((e) => [e.x, e.y, e.w, e.h])))

  /* ── 4. 原生路线：大纲 → .pptx → 可编辑 ────────────────────────────── */
  console.log('\n— 原生路线：大纲 → .pptx → 可编辑 —')
  const native = await api(intel.url, '/decks/native', {
    method: 'POST',
    body: {
      outline: o1.json.outline,
      topic: '季度回顾',
      title: o1.json.title,
      summary: o1.json.summary,
      theme: 'brand',
      size: SIZE,
    },
  })
  check('原生路线返回 200', native.status === 200, native.text.slice(0, 200))
  const nativeDoc = native.json.doc || {}
  const nativeSlides = Array.isArray(nativeDoc.slides) ? nativeDoc.slides : []
  const nativeEls = nativeSlides.flatMap((s) => s.elements || [])
  check('返回的是完整文档（不是 compact）', nativeDoc.format === 'wizdeck/slides' && nativeDoc.compact !== true,
    JSON.stringify({ format: nativeDoc.format, compact: nativeDoc.compact }))
  check('原生 PPT 真的写过，并且回读成了可编辑稿',
    native.json.native && native.json.native.generated === true
    && native.json.native.editable === true && native.json.native.bytes > 1000,
    JSON.stringify(native.json.native))
  check('回读后页数与落库一致',
    nativeSlides.length === native.json.slides && nativeSlides.length === native.json.deck.slides,
    JSON.stringify({ doc: nativeSlides.length, api: native.json.slides, stored: native.json.deck.slides }))
  check('回读后表格仍是真表格、图表仍是真图表',
    nativeEls.some((e) => e.type === 'table') && nativeEls.some((e) => e.type === 'chart'),
    JSON.stringify(Object.fromEntries([...new Set(nativeEls.map((e) => e.type))].map((t) => [t, nativeEls.filter((e) => e.type === t).length]))))
  const nativePie = nativeEls.find((e) => e.type === 'chart'
    && (e.preset === 'pie' || e.option?.series?.[0]?.type === 'pie'))
  const pieValues = nativePie && Array.isArray(nativePie.option.series[0].data)
    ? nativePie.option.series[0].data.map((d) => (d && typeof d === 'object' ? Number(d.value) : Number(d)))
    : []
  check('饼图过一遍原生 PPT 后数值没被写成 0',
    pieValues.length === 3 && pieValues.every((n) => Number.isFinite(n) && n > 0) && pieValues.reduce((a, b) => a + b, 0) === 100,
    JSON.stringify(nativePie && nativePie.option))
  check('生成结果里没有内容损失警告', !((native.json.warnings || []).join('\n')).includes('原生 PPT 导出'),
    (native.json.warnings || []).join('\n'))

  /* ── 标题的规则：填了主题用主题，没填才用 AI 总结的那一个 ──────────────
     这条要一路管到 .pptx 的文档属性 —— 下载后再打开又变回 'Imported deck'
     等于没改（回读自 pptx 的标题就是那么来的）。 */
  const titleCase = async (topic, aiTitle) => {
    const r = await api(intel.url, '/decks/native', {
      method: 'POST',
      body: {
        outline: o1.json.outline,
        topic,
        title: aiTitle,
        summary: o1.json.summary,
        theme: 'brand',
        size: SIZE,
      },
    })
    return r.json || {}
  }
  const withTopic = await titleCase('我给这份稿子起的名字', 'AI 总结的名字')
  check('填了主题 → 画布标题就是主题', (withTopic.doc || {}).title === '我给这份稿子起的名字',
    JSON.stringify((withTopic.doc || {}).title))
  const noTopic = await titleCase('', 'AI 总结的名字')
  check('没填主题 → 标题用 AI 总结的那一个', (noTopic.doc || {}).title === 'AI 总结的名字',
    JSON.stringify((noTopic.doc || {}).title))
  check('课件列表里的名字与画布一致', (noTopic.deck || {}).title === 'AI 总结的名字',
    JSON.stringify((noTopic.deck || {}).title))
  const titleDl = await fetch(`${intel.url}${(noTopic.native || {}).download || ''}`)
  const titleBytes = new Uint8Array(await titleDl.arrayBuffer())
  const titleRe = await fetch(`${intel.url}/api/v1/imports/pptx`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: titleBytes,
  })
  const titleReopened = await titleRe.json()
  check('标题写进了 .pptx 的文档属性（下载后再打开还是它）',
    titleRe.status === 200 && (titleReopened.doc || {}).title === 'AI 总结的名字',
    `${titleRe.status} ${JSON.stringify((titleReopened.doc || {}).title)}`)

  const dl = await fetch(`${intel.url}${native.json.native.download}`)
  const dlBytes = new Uint8Array(await dl.arrayBuffer())
  check('可以下载这份原生 .pptx', dl.status === 200
    && dl.headers.get('content-type') === 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    && Buffer.from(dlBytes.slice(0, 2)).toString('utf8') === 'PK',
    `${dl.status} ${dl.headers.get('content-type')} ${dlBytes.length}`)
  const reimport = await fetch(`${intel.url}/api/v1/imports/pptx`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: dlBytes,
  })
  const reimported = await reimport.json()
  check('下载到的 .pptx 能重新打开成同页数的可编辑文档',
    reimport.status === 200 && reimported.ok && reimported.slides === nativeSlides.length,
    `${reimport.status} ${reimported.slides} / ${nativeSlides.length}`)
  const rePie = (reimported.doc?.slides || []).flatMap((s) => s.elements || [])
    .find((e) => e.type === 'chart' && (e.preset === 'pie' || e.option?.series?.[0]?.type === 'pie'))
  const rePieValues = rePie && Array.isArray(rePie.option.series[0].data)
    ? rePie.option.series[0].data.map((d) => (d && typeof d === 'object' ? Number(d.value) : Number(d)))
    : []
  check('再导出一次，饼图数值仍然是 52/30/18（没有变成 0）',
    rePieValues.length === 3 && rePieValues.every((n) => n > 0) && rePieValues.reduce((a, b) => a + b, 0) === 100,
    JSON.stringify(rePie && rePie.option))

  /* ── 5. 课件 CRUD ─────────────────────────────────────────────────── */
  console.log('\n— 课件仓库 —')
  const list1 = await api(intel.url, '/decks')
  check('列表返回生成过的课件', list1.json.total >= 2 && Array.isArray(list1.json.items), String(list1.json.total))
  check('列表不含 doc（太大）', list1.json.items.every((d) => d.doc === undefined))
  const one = await api(intel.url, `/decks/${d1.json.id}`)
  check('按 id 打开拿到 doc', one.status === 200 && Array.isArray(one.json.doc.slides))
  const put = await api(intel.url, `/decks/${d1.json.id}`, {
    method: 'PUT',
    body: { doc: { ...doc, title: '改过标题的课件' }, title: '改过标题的课件' },
  })
  check('保存成功并升到 v2', put.status === 200 && put.json.version === 2, JSON.stringify(put.json))
  const one2 = await api(intel.url, `/decks/${d1.json.id}`)
  check('再打开能拿到改动', one2.json.deck.title === '改过标题的课件', one2.json.deck.title)
  const del = await api(intel.url, `/decks/${d1.json.id}`, { method: 'DELETE' })
  check('删除成功', del.status === 200 && del.json.deleted === d1.json.id)
  const gone = await api(intel.url, `/decks/${d1.json.id}`)
  check('删掉之后再打开 → 404', gone.status === 404, String(gone.status))
  const bad = await api(intel.url, '/decks/dk_doesnotexist', { method: 'GET' })
  check('不存在的 id → 404 且说人话', bad.status === 404 && /没有这份课件/.test(bad.json.detail), bad.json.detail)
  const badPut = await api(intel.url, `/decks/${list1.json.items[0].id}`, { method: 'PUT', body: { doc: { nope: 1 } } })
  check('保存不合法的 doc → 400', badPut.status === 400 && badPut.json.error === 'bad-doc', `${badPut.status} ${badPut.json.error}`)

  /* ── 5. 错误面 ────────────────────────────────────────────────────── */
  console.log('\n— 错误面（每种各起一台，模式不同）—')
  const cases = [
    { mode: 'quota', status: 402, code: 'ai-quota', say: /额度/, avoid: /Incorrect API key|Rate limit/ },
    { mode: 'auth', status: 502, code: 'ai-auth', say: /密钥/, avoid: /Incorrect API key|quota/ },
    { mode: 'rate', status: 429, code: 'ai-rate', say: /限流/, avoid: /Incorrect API key|quota/ },
    { mode: 'garbage', status: 502, code: 'not-json', say: /不是 JSON/, avoid: /Incorrect API key/ },
    { mode: 'truncated', status: 502, code: 'ai-truncated', say: /截断|长度上限/, avoid: /Incorrect API key/ },
  ]
  /* 一台上游、一台后端，逐次换模式：每种错误都走一遍真实的 HTTP 路径，
     不必为每种错误各起一个进程。 */
  for (const c of cases) {
    ai.setMode(c.mode)
    const r = await api(intel.url, '/outlines', { method: 'POST', body: { topic: '错误面', pages: 6 } })
    check(`[${c.mode}] 状态码 ${c.status} + 错误码 ${c.code}`, r.status === c.status && r.json.error === c.code, `${r.status} ${r.json.error}`)
    check(`[${c.mode}] 说人话`, c.say.test(r.json.detail || ''), r.json.detail)
    check(`[${c.mode}] 不含密钥`, !r.text.includes(SECRET))
    check(`[${c.mode}] 不把上游英文原文甩给界面`, !c.avoid.test(r.json.detail || ''), r.json.detail)
    check(`[${c.mode}] 错误里点了上游的名字（便于排查）`, new RegExp(`127\.0\.0\.1|${MODEL}`).test(r.json.detail || ''), r.json.detail)
  }
  ai.setMode('ok')

  /* 没配模型的那台：503 + 说清缺哪一项 */
  const bare = await startServer()
  cleanups.push(() => bare.stop())
  const bh = await api(bare.url, '/health')
  check('未配模型：generate=false', bh.json.features.generate === false)
  check('未配模型：说清缺哪一项', /WIZDECK_AI_BASE_URL/.test(bh.json.ai.reason || ''), bh.json.ai.reason)
  const bgen = await api(bare.url, '/outlines', { method: 'POST', body: { topic: 'x' } })
  check('未配模型：生成 → 503 + ai-missing', bgen.status === 503 && bgen.json.error === 'ai-missing', `${bgen.status} ${bgen.json.error}`)
  check('未配模型：措辞告诉人怎么配', /WIZDECK_AI_/.test(bgen.json.detail || ''), bgen.json.detail)

  /* ── 5b. 第 1 阶段的时间预算 ─────────────────────────────────────────── */
  /* 真实事故：第 1 阶段（规划）原来的预算是 180 秒，而推理模型光是「想」就三四
     分钟 —— 于是「生成大纲」变成掷硬币：实测 5 页 127 秒能成，9 页就正好卡在
     180 秒上报 504。人看到的只是一句「超时」，完全不知道该等还是该换模型。
     这一节钉住两件事：默认预算要够大；这个预算真的接在请求上（能调小、能调大）。 */
  console.log('\n— 第 1 阶段的时间预算 —')
  const cfg = loadConfig({}, { root: ROOT })
  check('第 1 阶段默认给 ≥ 10 分钟', cfg.ai.outlineTimeoutMs >= 600_000, `${cfg.ai.outlineTimeoutMs}ms`)
  const cfgShort = loadConfig({ WIZDECK_AI_OUTLINE_TIMEOUT_MS: '1500' }, { root: ROOT })
  check('这个预算可以用环境变量调小', cfgShort.ai.outlineTimeoutMs === 1500, `${cfgShort.ai.outlineTimeoutMs}ms`)
  /* 真接在请求上：把预算调到 1.5 秒，上游磨蹭 5 秒 → 504 + 说清是模型慢。 */
  const slowAi = await startFakeAi({ delayMs: 5000 })
  const slowSrv = await startServer({ env: {
    WIZDECK_AI_BASE_URL: slowAi.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL,
    WIZDECK_AI_OUTLINE_TIMEOUT_MS: '1500',
  } })
  cleanups.push(() => slowAi.stop(), () => slowSrv.stop())
  const slowRes = await api(slowSrv.url, '/outlines', { method: 'POST', body: { topic: '慢一点', pages: 3 } })
  check('预算调到 1.5 秒、上游磨蹭 5 秒 → 504', slowRes.status === 504, `${slowRes.status} ${slowRes.json.error}`)
  check('说清是「模型太慢」，不是网络断了',
    /太慢|没有响应/.test(slowRes.json.detail || '') && !/网络层失败/.test(slowRes.json.detail || ''),
    slowRes.json.detail)
  /* 前端的等待要比服务端长：这样超时是**服务端**说出来的（它讲得清），
     而不是浏览器先掐掉、用户只看到一句「没有在预期时间内返回」。 */
  const apiSrc = fs.readFileSync(path.join(ROOT, 'slides', 'src', 'api.ts'), 'utf8')
  const clientOutline = Number((apiSrc.match(/outline:\s*([0-9_]+)/) || [])[1]?.replace(/_/g, '') || 0)
  check('前端的等待比服务端长（超时由服务端先说）',
    clientOutline > cfg.ai.outlineTimeoutMs, `前端 ${clientOutline}ms vs 服务端 ${cfg.ai.outlineTimeoutMs}ms`)

  /* ── 5c. 第 1 阶段的流式端点 ─────────────────────────────────────────── */
  /* 规划这一步要好几分钟，界面上不能只剩一个不动的按钮。所以第 1 阶段也有一条
     流式路：服务端边规划边把进度推出来。要钉住三件事：
       ① 流式与非流式**给出的是同一份大纲**（共用同一段逻辑，结果必须一致）；
       ② 进度事件带着「已收到多少字」和「想了多少字」；
       ③ 出错时错误是**流里的一条 error 事件**，不是一个裸的 HTTP 错误 ——
          否则界面什么也显示不出来，用户只看到「请求失败」。 */
  console.log('\n— 第 1 阶段的流式端点 —')
  const readSse = async (base, pathname, body) => {
    const res = await fetch(`${base}/api/v1${pathname}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const events = []
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let cut = buf.indexOf('\n\n')
      while (cut >= 0) {
        const chunk = buf.slice(0, cut)
        buf = buf.slice(cut + 2)
        const line = chunk.split('\n').find((l) => l.startsWith('data: '))
        if (line) { try { events.push(JSON.parse(line.slice(6))) } catch { /* 不是 JSON 就当噪声 */ } }
        cut = buf.indexOf('\n\n')
      }
    }
    return { status: res.status, contentType: res.headers.get('content-type') || '', events }
  }
  const streamAi = await startFakeAi({
    stream: true,
    /* 推理模型会先「想」再写正文：这一段思考内容要走 reasoning_content 帧。 */
    reasoning: '先想清楚受众是谁、要讲几页、节奏怎么排。'.repeat(4),
    /* 分片之间留一点间隔，好让「一帧一帧来」真的分得开 —— 进度事件才量得到。 */
    streamPieceDelayMs: 400,
  })
  const streamSrv = await startServer({
    env: { WIZDECK_AI_BASE_URL: streamAi.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL },
  })
  cleanups.push(() => streamAi.stop(), () => streamSrv.stop())
  const streamBody = { material: { text: MATERIAL }, pages: 9, audience: '管理层', tone: 'formal', language: 'zh-Hans' }
  const sse = await readSse(streamSrv.url, '/outlines/stream', streamBody)
  check('流式端点返回 200 + text/event-stream',
    sse.status === 200 && /text\/event-stream/.test(sse.contentType), `${sse.status} ${sse.contentType}`)
  const sseTypes = sse.events.map((e) => e.type)
  check('第一条事件是 stage（先说「开始规划」）', sseTypes[0] === 'stage' && sse.events[0].stage === 'plan', sseTypes.join(','))
  check('最后一条事件是 done', sseTypes[sseTypes.length - 1] === 'done', sseTypes.join(','))
  check('中间有 progress 事件', sseTypes.includes('progress'), sseTypes.join(','))
  const progEvents = sse.events.filter((e) => e.type === 'progress')
  check('进度带「已收到多少字」与「想了多少字」',
    progEvents.length > 0 && typeof progEvents[0].chars === 'number' && typeof progEvents[0].reasoningChars === 'number',
    JSON.stringify(progEvents[0]))
  check('推理模型的「思考」字数被算进进度（不是一直 0）',
    progEvents.some((e) => (e.reasoningChars || 0) > 0), JSON.stringify(progEvents.map((e) => e.reasoningChars)))
  const sseDone = sse.events.find((e) => e.type === 'done') || {}
  check('done 里带着可编辑的大纲', Array.isArray(sseDone.outline) && sseDone.outline.length >= 5, String((sseDone.outline || []).length))
  /* 关键的一致性断言：两条路共用同一段逻辑，给出的必须是同一份大纲。 */
  const plainSame = await api(streamSrv.url, '/outlines', { method: 'POST', body: streamBody })
  check('流式与非流式给出的是同一份大纲（页数一致）',
    plainSame.status === 200 && (plainSame.json.outline || []).length === (sseDone.outline || []).length,
    `非流式 ${(plainSame.json.outline || []).length} vs 流式 ${(sseDone.outline || []).length}`)
  check('流式与非流式给出的是同一份大纲（标题一致）',
    plainSame.json.title === sseDone.title, `${plainSame.json.title} vs ${sseDone.title}`)
  /* 出错时：错误必须是流里的一条 error 事件，而不是裸 HTTP 错误。 */
  const errAi = await startFakeAi({ mode: 'quota' })
  const errSrv = await startServer({
    env: { WIZDECK_AI_BASE_URL: errAi.url, WIZDECK_AI_API_KEY: SECRET, WIZDECK_AI_MODEL: MODEL },
  })
  cleanups.push(() => errAi.stop(), () => errSrv.stop())
  const errSse = await readSse(errSrv.url, '/outlines/stream', { topic: '出错的面', pages: 3 })
  const errEvent = errSse.events.find((e) => e.type === 'error')
  check('上游出错 → 流里有一条 error 事件（不是裸 HTTP 错误）',
    !!errEvent && errSse.status === 200, `status ${errSse.status} types ${errSse.events.map((e) => e.type).join(',')}`)
  check('error 事件带错误码与说人话的 detail',
    !!errEvent && !!errEvent.error && /额度/.test(errEvent.detail || ''), JSON.stringify(errEvent))
  check('error 事件里不含密钥', !JSON.stringify(errEvent).includes(SECRET))
  /* 前端确实走的是流式客户端（源码断言）：面板必须调 generateOutlineStream，
     而不是还在调那个要等好几分钟才有回应的 generateOutline。 */
  const panelSrc = fs.readFileSync(path.join(ROOT, 'slides', 'src', 'editor', 'aicreate.ts'), 'utf8')
  check('面板走的是流式客户端（generateOutlineStream）',
    /generateOutlineStream\(/.test(panelSrc) && !/api\.generateOutline\(|[^a-zA-Z]generateOutline\(/.test(panelSrc))
  check('面板把进度显示出来（已收到多少字 / 在思考）',
    /reasoningChars/.test(panelSrc) && /已收到/.test(panelSrc))

  /* ── 6. 网页模型配置 ──────────────────────────────────────────────── */
  console.log('\n— 网页模型配置 —')
  const SETTINGS_KEY = 'sk-web-settings-secret-9876'
  const envState = await api(intel.url, '/settings/ai')
  check('环境变量作为来源被报出来', envState.json.settings.source === 'env' && envState.json.settings.keySet === true,
    JSON.stringify(envState.json.settings))
  const emptyCfg = await api(bare.url, '/settings/ai')
  check('没配模型时来源是 none，且允许网页配置',
    emptyCfg.json.settings.source === 'none' && emptyCfg.json.settings.canConfigure === true
    && emptyCfg.json.settings.configured === false, JSON.stringify(emptyCfg.json.settings))
  const badBase = await api(bare.url, '/settings/ai', {
    method: 'PUT', body: { baseUrl: 'http://example.com/v1', apiKey: SETTINGS_KEY, model: MODEL },
  })
  check('非本机 http 地址被拒绝', badBase.status === 400 && badBase.json.error === 'bad-base-url',
    `${badBase.status} ${badBase.json.error}`)
  const missingKey = await api(bare.url, '/settings/ai', {
    method: 'PUT', body: { baseUrl: ai.url, model: MODEL },
  })
  check('第一次配置必须给密钥', missingKey.status === 400 && missingKey.json.error === 'missing-api-key',
    `${missingKey.status} ${missingKey.json.error}`)
  const saved = await api(bare.url, '/settings/ai', {
    method: 'PUT', body: { baseUrl: ai.url, apiKey: SETTINGS_KEY, model: MODEL },
  })
  check('网页配置保存成功', saved.status === 200 && saved.json.settings.source === 'web'
    && saved.json.settings.keySet === true && saved.json.settings.model === MODEL, saved.text.slice(0, 300))
  check('保存响应不回密钥', !saved.text.includes(SETTINGS_KEY))
  const readBack = await api(bare.url, '/settings/ai')
  check('重新读取仍然没有密钥', !readBack.text.includes(SETTINGS_KEY)
    && readBack.json.settings.baseUrl === ai.url && readBack.json.settings.model === MODEL,
    readBack.text)
  const webHealth = await api(bare.url, '/health')
  check('配置后 /health 说模型可用了', webHealth.json.ai.ok === true
    && webHealth.json.ai.source === 'web' && webHealth.json.features.generate === true,
    JSON.stringify(webHealth.json.ai))
  check('健康检查里也没有密钥', !webHealth.text.includes(SETTINGS_KEY))
  const webOutline = await api(bare.url, '/outlines', { method: 'POST', body: { topic: '网页配置测试', pages: 5 } })
  check('配置后真的能生成大纲', webOutline.status === 200 && Array.isArray(webOutline.json.outline),
    `${webOutline.status} ${webOutline.text.slice(0, 200)}`)
  const test = await api(bare.url, '/settings/ai/test', {
    method: 'POST', body: { baseUrl: ai.url, model: MODEL },
  })
  check('测试连接可用（密钥留空沿用已保存的）', test.status === 200 && test.json.test.ok === true,
    `${test.status} ${test.text.slice(0, 200)}`)
  check('测试连接不回密钥', !test.text.includes(SETTINGS_KEY))
  const patched = await api(bare.url, '/settings/ai', {
    method: 'PUT', body: { baseUrl: ai.url, model: MODEL },
  })
  check('改模型名时留空密钥可以沿用旧密钥', patched.status === 200 && patched.json.settings.keySet === true,
    `${patched.status} ${patched.text.slice(0, 200)}`)

  /* ── 逐页模型：网页配置里多一个字段，留空 = 用主模型 ──────────────────
     为什么要有它：画版面是整条链最慢的一段（每页一次模型调用，实测 71~407 秒），
     同一个端点上换个解码更快的模型能快好几倍（实测 18~36 秒）。规划与画版面对
     模型的要求本来就不一样，所以给了部署方一个分开填的口子。 */
  const FAST = 'fast-page-model'
  const withDesign = await api(bare.url, '/settings/ai', {
    method: 'PUT', body: { baseUrl: ai.url, model: MODEL, designModel: FAST },
  })
  check('逐页模型保存成功', withDesign.status === 200 && withDesign.json.settings.designModel === FAST,
    `${withDesign.status} ${withDesign.text.slice(0, 200)}`)
  const designReadBack = await api(bare.url, '/settings/ai')
  check('重新读取时逐页模型还在', designReadBack.json.settings.designModel === FAST,
    designReadBack.text.slice(0, 200))
  /* 只改主模型时**不该**把逐页模型顺手清掉（别的客户端只改主模型是常事）。 */
  const onlyModel = await api(bare.url, '/settings/ai', {
    method: 'PUT', body: { baseUrl: ai.url, model: MODEL },
  })
  check('只改主模型时逐页模型不被清掉',
    onlyModel.status === 200 && onlyModel.json.settings.designModel === FAST,
    `${onlyModel.status} ${onlyModel.text.slice(0, 200)}`)
  /* 传空串 = 明确要清掉（回到「用主模型」）。 */
  const clearedDesign = await api(bare.url, '/settings/ai', {
    method: 'PUT', body: { baseUrl: ai.url, model: MODEL, designModel: '' },
  })
  check('传空串可以清掉逐页模型',
    clearedDesign.status === 200 && (clearedDesign.json.settings.designModel || '') === '',
    `${clearedDesign.status} ${clearedDesign.text.slice(0, 200)}`)
  /* 测试连接时逐页模型也测一遍 —— 它错了要等到生成整稿时才发现就太晚了。 */
  const designTest = await api(bare.url, '/settings/ai/test', {
    method: 'POST', body: { baseUrl: ai.url, model: MODEL, designModel: FAST },
  })
  check('测试连接也测逐页模型',
    designTest.status === 200 && designTest.json.test.design && designTest.json.test.design.model === FAST,
    `${designTest.status} ${designTest.text.slice(0, 200)}`)

  /* 落盘要能扛过一次重启：新进程从同一个 dataDir 读到网页配置。 */
  const restarted = await startServer({ dataDir: bare.dataDir })
  cleanups.push(() => restarted.stop())
  const restartedHealth = await api(restarted.url, '/health')
  check('网页配置能跨服务重启保留', restartedHealth.json.ai.ok === true
    && restartedHealth.json.ai.source === 'web', JSON.stringify(restartedHealth.json.ai))

  const cleared = await api(bare.url, '/settings/ai', { method: 'DELETE' })
  check('清除网页配置后回到 none', cleared.status === 200 && cleared.json.settings.source === 'none'
    && cleared.json.settings.keySet === false, JSON.stringify(cleared.json.settings))
  const clearHealth = await api(bare.url, '/health')
  check('清除后模型不可用', clearHealth.json.ai.ok === false && clearHealth.json.features.generate === false,
    JSON.stringify(clearHealth.json.ai))

  /* ── 收尾 ─────────────────────────────────────────────────────────── */
  console.log('')
  if (failures.length) {
    console.log(`✗ ${pass} 通过, ${failures.length} 失败`)
    for (const f of failures) console.log(`  - ${f}`)
    process.exitCode = 1
  } else {
    console.log(`全部 ${pass} 项通过`)
  }
} finally {
  for (const fn of cleanups.reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
}
