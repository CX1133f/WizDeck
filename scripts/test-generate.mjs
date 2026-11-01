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
     7. 上游错误的四种分类、密钥抹除、截断点破
     8. 课件 CRUD：列表/打开/保存/删除；保存后再打开能拿到改动
     9. 没配模型时 503 且说清缺哪一项

   用法：node scripts/test-generate.mjs
   ========================================================================== */
import { startServer, api } from './lib/server.mjs'
import { startFakeAi } from './lib/fake-ai.mjs'

const SECRET = 'sk-test-SECRET-do-not-echo-1234'
const MODEL = 'mock-model'
const SIZE = { width: 1280, height: 720 }
const INK = { background: '#0A111E' }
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
  check('上游收到的是第 1 阶段提示词', /内容编辑/.test(outlineCall.system), outlineCall.system.slice(0, 40))
  check('材料进了用户提示词', outlineCall.user.includes(MATERIAL.slice(0, 40)))
  check('目标听众进了提示词', /管理层/.test(outlineCall.user))
  check('语气进了提示词', /formal/.test(outlineCall.user))
  check('语言进了提示词', /zh-Hans/.test(outlineCall.user))
  check('提示词里没有密钥', !outlineCall.system.includes(SECRET) && !outlineCall.user.includes(SECRET))
  check('第 1 阶段提示词要求「材料里没有的数据不要编」', /不要编|不要造/.test(outlineCall.system))

  const oTopic = await api(intel.url, '/outlines', { method: 'POST', body: { topic: '2026 技术趋势', pages: 6 } })
  check('只有主题也能出大纲', oTopic.status === 200 && oTopic.json.outline.length >= 3)
  check('没有材料时提示词说明了这一点', /没有材料/.test(ai.calls[ai.calls.length - 1].user))

  const oBad = await api(intel.url, '/outlines', { method: 'POST', body: { pages: 8 } })
  check('既没材料也没主题 → 400', oBad.status === 400 && oBad.json.error === 'no-input', `${oBad.status} ${oBad.json.error}`)

  /* ── 3. 第 2 阶段：大纲 → 课件 ────────────────────────────────────── */
  console.log('\n— POST /decks（第 2 阶段：大纲 → 课件）—')
  const d1 = await api(intel.url, '/decks', {
    method: 'POST',
    body: { outline: o1.json.outline, topic: '季度回顾', title: o1.json.title, summary: o1.json.summary, theme: 'ink', size: SIZE },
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
    .filter((e) => e.type === 'text' && e.color === '#5B8CFF' && Number(e.fontSize) >= 40)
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
  check('主题预设落在 doc.theme', doc.theme && doc.theme.background === INK.background, JSON.stringify(doc.theme))
  check('每页都盖了主题背景', slides.every((s) => s.background === INK.background))
  check('列表条目带页数与主题', d1.json.deck && d1.json.deck.slides === slides.length && d1.json.deck.theme === 'ink',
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
    method: 'POST', body: { outline: o1.json.outline, theme: 'ink', size: { width: 1600, height: 900 } },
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

  /* ── 4. 课件 CRUD ─────────────────────────────────────────────────── */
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
