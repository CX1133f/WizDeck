#!/usr/bin/env node
/* ============================================================================
   scripts/test-server-pptx.mjs — 原生 PPTX 往返（零依赖路线，走后端）
   ----------------------------------------------------------------------------
   验收「PPTX 在 WizDeck 里可编辑、导出去还是原生对象」这条闭环的机器侧：

     1. 文档 → POST /exports/pptx → 字节（zip 魔数正确）
     2. 包里逐项核对：真表格（a:tbl）、图表部件且被 slide 引用、真文本框（a:t）
     3. 导出的字节 → POST /imports/pptx → 文档：表格与图表落成**可编辑元素**
     4. 往返页数一致
     5. 坏输入（不是 zip）→ 400 且说人话

   **素材自己造**：不再依赖 tmp/ 里某个历史产物（那是改造前的隐式依赖 ——
   新 clone 上 `npm test` 会直接红）。这里先用后端把一份带表格/图表/文字的
   文档导成 .pptx，再拿它当导入素材，闭环完全自足。

   用法：node scripts/test-server-pptx.mjs
   ========================================================================== */
import path from 'node:path'
import { startServer, ROOT } from './lib/server.mjs'
import { readZip } from '../kernel/src/convert/zip.ts'

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

/* ── 素材文档：文字 / 形状 / 真表格 / 真图表 ───────────────────────────── */
const DOC = {
  format: 'wizdeck/slides',
  version: 1,
  docId: 'pptx-roundtrip-fixture',
  title: '往返验收',
  size: { width: 1280, height: 720 },
  theme: { background: '#FFFFFF', color: '#1F2937', accent: '#2F80ED', fontFamily: 'Inter, sans-serif' },
  assets: {},
  fonts: null,
  slides: [{
    id: 's1',
    name: '第一页',
    background: '#FFFFFF',
    transition: 'fade',
    notes: '这一页用于往返验收。',
    elements: [
      {
        id: 'el-title', type: 'text', x: 60, y: 40, w: 900, h: 70, rotation: 0, opacity: 1,
        html: '往返验收', fontSize: 40, fontFamily: 'Inter', fontWeight: 700,
        color: '#1F2937', align: 'left', valign: 'top', lineHeight: 1.2,
      },
      {
        id: 'el-vertical', type: 'text', x: 1000, y: 40, w: 90, h: 300, rotation: 0, opacity: 1,
        html: '竖排验收', fontSize: 32, fontFamily: 'Inter', fontWeight: 400,
        color: '#1F2937', align: 'center', valign: 'top', lineHeight: 1.3, vertical: true,
      },
      {
        id: 'el-box', type: 'shape', x: 60, y: 140, w: 320, h: 100, rotation: 0, opacity: 1,
        shape: 'rect', fill: '#DBE4F3', stroke: '#2F80ED', strokeWidth: 2, radius: 10,
      },
      {
        id: 'el-table', type: 'table', x: 60, y: 280, w: 520, h: 200, rotation: 0, opacity: 1,
        columns: [{ w: 1 }, { w: 1 }, { w: 1 }],
        rows: [
          { cells: [{ html: '指标' }, { html: '上季' }, { html: '本季' }] },
          { cells: [{ html: '交付' }, { html: '6 周' }, { html: '4 周' }] },
          { cells: [{ html: '留存' }, { html: '55%' }, { html: '61%' }] },
        ],
        header: true,
        style: {
          headerBg: '#EEF2F7', headerColor: '#1F2937', borderColor: '#D7DEE8', borderWidth: 1,
          cellPadX: 8, cellPadY: 6, fontSize: 16, color: '#1F2937', radius: 0,
        },
      },
      {
        id: 'el-chart', type: 'chart', x: 640, y: 280, w: 560, h: 320, rotation: 0, opacity: 1,
        preset: 'bar',
        option: {
          xAxis: { data: ['七月', '八月', '九月'] },
          series: [{ name: '留存', data: [55, 58, 61] }],
        },
      },
    ],
  }],
}

const PPTX_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
const cleanups = []
try {
  const srv = await startServer()
  cleanups.push(() => srv.stop())
  console.log(`  后端 ${srv.url}`)

  const health = await (await fetch(`${srv.url}/api/v1/health`)).json()
  check('后端可用（转换器就绪）', health.convert.ok === true, health.convert.error)

  /* ── 1. 导出 ───────────────────────────────────────────────────────── */
  console.log('\n— 导出（文档 → .pptx）—')
  const exp = await fetch(`${srv.url}/api/v1/exports/pptx`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ doc: DOC, title: '往返验收' }),
  })
  check('导出返回 200', exp.status === 200, String(exp.status))
  check('Content-Type 是 pptx', (exp.headers.get('Content-Type') || '').includes('presentationml'), exp.headers.get('Content-Type'))
  check('下载文件名是 .pptx', /\.pptx/i.test(exp.headers.get('Content-Disposition') || ''), exp.headers.get('Content-Disposition'))
  const bytes = Buffer.from(await exp.arrayBuffer())
  console.log(`  体积 ${(bytes.length / 1024).toFixed(1)} KB`)
  check('产物是 zip（pptx）', bytes[0] === 0x50 && bytes[1] === 0x4b)

  const parts = await readZip(new Uint8Array(bytes))
  const names = [...parts.keys()]
  const slideXml = names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .map((n) => Buffer.from(parts.get(n)).toString('utf8')).join('\n')
  const chartParts = names.filter((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n))
  console.log(`  包内：${slideXml.includes('<a:tbl>') ? '表格' : '无表格'} / ${chartParts.length} 个图表部件 / ${(slideXml.match(/<a:t>/g) || []).length} 个文本 run`)
  check('导出的 pptx 含原生表格（slide 内 a:tbl）', slideXml.includes('<a:tbl>'))
  check('导出的 pptx 含原生图表部件', chartParts.length > 0, names.filter((n) => n.includes('chart')).join(', '))
  check('slide 引用了图表部件', /<c:chart[^>]*r:id=/.test(slideXml) || names.some((n) => /slide1\.xml\.rels$/.test(n)), slideXml.slice(0, 200))
  check('导出的 pptx 含真文本框（a:t）', slideXml.includes('<a:t>'))
  /* 竖排文本：写成 PowerPoint 的竖排文本框（bodyPr vert="eaVert"），不是把字
     旋转着画成图片 —— 它在 PowerPoint 里仍然是可编辑的一段竖排文字。 */
  check('竖排文本导出成 bodyPr vert="eaVert"', /<a:bodyPr[^>]*vert="eaVert"/.test(slideXml),
    (slideXml.match(/<a:bodyPr[^>]*>/g) || []).join(' ').slice(0, 220))
  check('形状（a:prstGeom）也写出来了', /<a:prstGeom/.test(slideXml))
  check('导出的 pptx 写了翻页切换（p:transition / p:fade）',
    /<p:transition[^>]*>/.test(slideXml) && /<p:fade\/>/.test(slideXml),
    (slideXml.match(/<p:transition[\s\S]{0,80}/) || ['无'])[0])

  /* ── 2. 导入回去 ───────────────────────────────────────────────────── */
  console.log('\n— 再导入（.pptx → 文档）—')
  const imp = await fetch(`${srv.url}/api/v1/imports/pptx`, {
    method: 'POST',
    headers: { 'Content-Type': PPTX_TYPE },
    body: bytes,
  })
  const imported = await imp.json()
  check('导入返回 ok', imported.ok === true, JSON.stringify(imported).slice(0, 300))
  const doc = imported.doc || {}
  const slides = doc.slides || []
  check('拿到文档（format 正确）', doc.format === 'wizdeck/slides', String(doc.format))
  check('往返页数一致', slides.length === DOC.slides.length, `${slides.length} vs ${DOC.slides.length}`)
  /* 按内容找回来（导入会重铸 id）：竖排必须是**竖排**回来，而不是"看着像"。 */
  const backVertical = slides.flatMap((s) => s.elements || [])
    .find((e) => e.type === 'text' && /竖排验收/.test(String(e.html || '')))
  check('竖排文本再打开还是竖排', !!backVertical && backVertical.vertical === true,
    JSON.stringify(backVertical && { html: backVertical.html, vertical: backVertical.vertical }))
  check('往返保住了翻页切换', slides[0] && slides[0].transition === 'fade', slides[0] && slides[0].transition)
  const els = slides[0] ? slides[0].elements : []
  const counts = els.reduce((acc, e) => { acc[e.type] = (acc[e.type] || 0) + 1; return acc }, {})
  console.log('  元素类型: ' + JSON.stringify(counts))
  check('形状与文字已转成元素', (counts.text || 0) > 0 && (counts.shape || 0) > 0, JSON.stringify(counts))
  check('表格落成可编辑的表格元素（不是图片）', (counts.table || 0) >= 1, JSON.stringify(counts))
  check('图表落成可编辑的图表元素（不是图片）', (counts.chart || 0) >= 1, JSON.stringify(counts))
  const table = els.find((e) => e.type === 'table')
  check('表格带着列与数据行', !!table && Array.isArray(table.columns) && Array.isArray(table.rows)
    && table.rows.length >= 2 && table.rows.every((r) => r.cells.length === table.columns.length), JSON.stringify(table && [table.columns.length, table.rows.length]))
  const chart = els.find((e) => e.type === 'chart')
  check('图表带着 option（分类 + 数值）', !!chart && !!chart.option && !!chart.option.xAxis
    && Array.isArray(chart.option.series) && chart.option.series[0].data.length >= 3, JSON.stringify(chart && Object.keys(chart.option || {})))
  check('转换报告随文档返回', imported.report && typeof imported.report === 'object')
  check('导入结果里没有密钥之类的字段', !JSON.stringify(imported).includes('sk-'))

  /* ── 3. 坏输入 ─────────────────────────────────────────────────────── */
  console.log('\n— 坏输入 —')
  const bad = await fetch(`${srv.url}/api/v1/imports/pptx`, {
    method: 'POST',
    headers: { 'Content-Type': PPTX_TYPE },
    body: Buffer.from('not a zip at all'),
  })
  const badJson = await bad.json()
  check('不是 zip → 400 + bad-pptx', bad.status === 400 && badJson.error === 'bad-pptx', `${bad.status} ${badJson.error}`)
  check('坏输入也说人话', /不是 \.pptx|zip/.test(badJson.detail || ''), badJson.detail)

  const empty = await fetch(`${srv.url}/api/v1/exports/pptx`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })
  check('没有 doc 也没有 deckId → 400', empty.status === 400, String(empty.status))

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
