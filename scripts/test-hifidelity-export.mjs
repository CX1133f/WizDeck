#!/usr/bin/env node
/* ============================================================================
   scripts/test-hifidelity-export.mjs — 高保真导出回归
   ----------------------------------------------------------------------------
   验证「双路并存」的第二条路真的通：

     1. **模型 → 合同 SVG。** 表格、图表、公式各自成一个带语义的组
        （data-pptx-replace-with + <metadata type="application/json">），
        普通形状和文字是平铺的根级图元 —— 这是 ppt-master 的合同。
     2. **合同 SVG → ppt-master → .pptx。** 后端的 Python 编译器吃下这些页面，
        产出的 .pptx 里必须有**原生**表格、原生图表、原生公式（m:oMath），
        而不是图片。

   素材是自己造的：一页，带一个标题、一个色块、一张真表格、一张真图表、
   一个块级公式。这样每一步都有确定的东西可以断言。

   **没有 Python 时跳过，而不是失败**：高保真是可选能力（WIZDECK_PYTHON 或
   仓库里的 .venv 有 python-pptx 才有）。跳过会把原因打出来 —— 一个因为
   本机没装依赖而红的回归，只会教人忽略红色。

   用法：node scripts/test-hifidelity-export.mjs
   ========================================================================== */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startServer, ROOT } from './lib/server.mjs'
import { launchCdp, waitFor } from './lib/cdp.mjs'
import { readZip } from '../kernel/src/convert/zip.ts'

const SPA = path.join(ROOT, 'slides', 'dist-web', 'index.html')

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

/* ── 素材：一页，带标题 / 色块 / 表格 / 图表 / 公式 ─────────────────────── */
const DECK = {
  format: 'wizdeck/slides',
  version: 1,
  docId: 'hifidelity-fixture',
  title: '高保真导出验收',
  size: { width: 1280, height: 720 },
  theme: {
    background: '#FFFFFF', color: '#1F2937', accent: '#3B6FD4',
    fontFamily: 'Microsoft YaHei, sans-serif',
  },
  assets: {},
  fonts: null,
  slides: [{
    id: 's1',
    name: '第一页',
    background: '#FFFFFF',
    transition: 'none',
    notes: '',
    elements: [
      {
        id: 'el-title', type: 'text', x: 60, y: 40, w: 900, h: 70, rotation: 0, opacity: 1,
        html: '高保真导出验收', fontSize: 40, fontFamily: 'Microsoft YaHei', fontWeight: 700,
        color: '#1F2937', align: 'left', valign: 'top', lineHeight: 1.2,
      },
      {
        id: 'el-box', type: 'shape', x: 60, y: 140, w: 320, h: 120, rotation: 0, opacity: 1,
        shape: 'rect', fill: '#DBE4F3', stroke: '#3B6FD4', strokeWidth: 2, radius: 12,
      },
      {
        id: 'el-table', type: 'table', x: 420, y: 140, w: 420, h: 160, rotation: 0, opacity: 1,
        columns: [{ w: 1 }, { w: 1 }],
        rows: [
          { cells: [{ html: '项目' }, { html: '数值' }] },
          { cells: [{ html: '收入' }, { html: '1200' }] },
          { cells: [{ html: '成本' }, { html: '800' }] },
        ],
        header: true,
        style: {
          headerBg: '#EEF2F7', headerColor: '#1F2937', borderColor: '#D7DEE8', borderWidth: 1,
          cellPadX: 8, cellPadY: 6, fontSize: 16, color: '#1F2937', radius: 0,
        },
      },
      {
        id: 'el-chart', type: 'chart', x: 60, y: 320, w: 420, h: 300, rotation: 0, opacity: 1,
        preset: 'bar',
        option: {
          xAxis: { data: ['一月', '二月', '三月'] },
          series: [{ name: '收入', data: [18, 34, 58] }],
        },
      },
      {
        id: 'el-formula', type: 'text', x: 540, y: 330, w: 420, h: 90, rotation: 0, opacity: 1,
        html: '$$E = mc^2$$', fontSize: 32, fontFamily: 'Cambria Math', fontWeight: 400,
        color: '#111C2B', align: 'left', valign: 'top', lineHeight: 1.2,
      },
    ],
  }],
}

const cleanups = []
try {
  const srv = await startServer()
  cleanups.push(() => srv.stop())

  const health = await (await fetch(`${srv.url}/api/v1/health`)).json()
  const canNative = !!(health.features && health.features.pptxNative === true)

  /* 没有 Python 就跳过。**不 process.exit**：子进程还活着，Windows 上在收摊
     前强行退出会撞上 libuv 的句柄断言，让一次「跳过」看起来像崩溃。让脚本
     自然结束，finally 里把服务停干净。 */
  if (!canNative) {
    console.log('\n— 跳过：这台机器没有可用的 Python 编译器 —')
    console.log('  这条路线需要装有 python-pptx 的解释器。设 WIZDECK_PYTHON 指向它，')
    console.log('  或在仓库里建 .venv 并 pip install -r vendor/ppt-master-main/requirements.txt。')
    console.log(`  /health 的说法：${JSON.stringify(health.python && health.python.tried)}`)
    console.log('\n— 跳过（不算失败）—')
  }

  if (canNative) {

  if (!fs.existsSync(SPA)) {
    throw new Error(`没有构建好的前端：${SPA}\n先跑 npm run build:web`)
  }

  /* ── 1. 合同 SVG（浏览器里量出来的页面） ───────────────────────────── */
  console.log('\n— 合同 SVG（浏览器里量出来的页面）—')
  const cdp = await launchCdp({ width: 1600, height: 950 })
  cleanups.push(async () => cdp.close())
  await cdp.navigate(`${srv.url}/`)
  const ready = await waitFor(cdp.evaluate, `!!(window.wizdeck && window.wizdeck.doc)`, 30_000)
  check('外壳挂载完成', ready)

  const out = await cdp.evaluate(`(async () => {
    window.wizdeck.loadDoc(${JSON.stringify(JSON.stringify(DECK))});
    await new Promise(r => setTimeout(r, 800));
    const r = await window.wizdeck.exportSvgs();
    return { slides: r.slides, warnings: r.warnings };
  })()`)
  const pages = out.slides
  const svg = pages && pages[0] ? pages[0].svg : ''
  console.log(`  页面数 ${pages ? pages.length : 0}，SVG ${svg.length} 字符`)
  console.log('  警告：' + JSON.stringify(out.warnings))

  check('产出了一页', !!pages && pages.length === 1, String(pages && pages.length))
  check('根 svg 的 viewBox 是画布', /viewBox="0 0 1280 720"/.test(svg), svg.slice(0, 200))
  check('标题成了平铺的 <text>', /<text[^>]*>高保真导出验收<\/text>/.test(svg))
  check('色块成了平铺的 <rect>', /<rect[^>]*fill="#DBE4F3"/.test(svg))
  check('表格是语义组', /data-pptx-replace-with="table"/.test(svg))
  check('表格带了 JSON 元数据', /<metadata type="application\/json">/.test(svg))
  check('图表是语义组', /data-pptx-replace-with="chart"/.test(svg))
  check('公式是语义组', /data-pptx-replace-with="formula"/.test(svg))
  check('公式的 LaTeX 在元数据里', /E = mc\^2/.test(svg), svg.slice(0, 300))
  check('语义组都带 data-pptx-bounds', (svg.match(/data-pptx-bounds="/g) || []).length >= 3)

  /* ── 2. 编译：合同 SVG → ppt-master → .pptx ────────────────────────── */
  console.log('\n— ppt-master 编译（后端 /exports/pptx-native）—')
  const res = await fetch(`${srv.url}/api/v1/exports/pptx-native`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'hifidelity',
      svgs: pages.map((p) => ({ name: p.name, svg: p.svg })),
      width: 1280,
      height: 720,
      nativeObjects: true,
    }),
  })
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}))
    check('编译返回 200', false, JSON.stringify(payload).slice(0, 300))
  } else {
    const bin = Buffer.from(await res.arrayBuffer())
    check('编译返回 200 且产物是 zip', bin.length > 1000 && bin[0] === 0x50 && bin[1] === 0x4b, `${bin.length} B`)
    console.log(`  产物 ${bin.length} B / ${res.headers.get('X-WizDeck-Slides') || '?'} 页`)
    /* The package's XML is DEFLATED, so the strings have to be looked for in
       the unpacked entries — searching the raw bytes would find nothing and
       prove nothing. */
    const parts = await readZip(new Uint8Array(bin))
    const names = [...parts.keys()]
    const slidesXml = names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    const charts = names.filter((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n))
    const body = slidesXml.map((n) => Buffer.from(parts.get(n)).toString('utf8')).join('\n')
    console.log(`  包内：${slidesXml.length} 页，${charts.length} 个图表部件`)
    check('产物里有原生表格（a:tbl）', body.includes('<a:tbl>'))
    check('产物里有原生公式（m:oMath）', /<m:oMath[ >]/.test(body), body.slice(0, 200))
    check('产物里有图表部件', charts.length > 0, names.filter((n) => n.includes('chart')).join(', '))
    check('产物里有真文本框（a:t）', body.includes('<a:t>'))
    fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true })
    fs.writeFileSync(path.join(ROOT, 'tmp', 'hifidelity.pptx'), bin)
    console.log('  已保存 tmp/hifidelity.pptx')
  }

  /* ── 3. 图标：编译目录里必须有 icons/ ──────────────────────────────────
     SVG 里带 <use data-icon="…"> 时，上游按 resource_root 找 <root>/icons
     （vendor resource_paths.py:97）。宿主兜底编译的 resource_root 是一个临时
     目录 —— 图标不搬过去，编译器就说「Project-local icon directory is
     missing」，整稿死在编译这一步（实测过一次）。 */
  console.log('\n— 图标池子：编译目录里要有 icons/ —')
  {
    const { createNative } = await import('../server/core/native.mjs')
    const nat = createNative({ root: ROOT, workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wd-native-icons-')) })
    const libIcon = path.join(ROOT, 'vendor', 'ppt-master-main', 'skills', 'ppt-master', 'templates', 'icons', 'tabler-filled', 'clock.svg')
    const page = {
      name: 'icons',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" width="1920" height="1080" data-pptx-page-role="content">'
        + '<g id="icon" data-pptx-bounds="100 100 120 120"><use data-icon="tabler-filled/clock" x="100" y="100" width="120" height="120"/></g></svg>',
    }
    let failed = null
    try {
      await nat.compile({ svgs: [page], width: 1920, height: 1080, title: 'icons-missing' })
    } catch (e) { failed = e }
    check('✗ 没有图标池子时编译失败（上游会拒）', !!failed, failed ? '' : '居然编过了')
    check('★ 失败原因说的是图标目录',
      !!failed && /icon/i.test(String(failed.detail || failed.message)),
      String(failed && (failed.detail || failed.message)).slice(0, 160))

    const iconDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-iconpool-'))
    fs.mkdirSync(path.join(iconDir, 'tabler-filled'), { recursive: true })
    fs.copyFileSync(libIcon, path.join(iconDir, 'tabler-filled', 'clock.svg'))
    const ok = await nat.compile({ svgs: [page], width: 1920, height: 1080, title: 'icons-ok', iconsDir: iconDir })
    check('★ 给了图标池子就能编过', !!ok && !!ok.bytes && ok.bytes.length > 1000, `${ok && ok.bytes && ok.bytes.length} B`)
  }
  } // if (canNative)

  console.log('')
  if (!canNative) {
    console.log('跳过（不算失败）：没有 Python 编译器，原生公式这条路线本次未验证')
  } else if (failures.length) {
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
