#!/usr/bin/env node
/* ============================================================================
   scripts/test-shell-boot.mjs — 前端与外壳的冒烟
   ----------------------------------------------------------------------------
   前后端架构之后，「构建产物」有两样，两边都要验：

     A. **单文件外壳**（slides/dist-single/WizDeck.wizdeck.html）—— 导出形态
        1. 产物存在，且自包含（没有外部 script/style/font 引用）
        2. 文档块在文件里，id 与 MIME 正确，JSON 可解析或为空（新壳）
        3. 用 file:// 直接打开也能挂载：双击可用的承诺不是嘴上说的

     B. **后端托管的前端**（slides/dist-web + server）
        4. `/` 返回的是 SPA，资源同源加载
        5. 首屏出现、window.wizdeck 挂载、兼容别名、版本号
        6. `/?deck=dk_…` 能打开服务端的一份课件（文档来自后端，仍过闸门）
        7. 控制台无报错

   用法：node scripts/test-shell-boot.mjs
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { startServer, ROOT } from './lib/server.mjs'
import { launchCdp, waitFor } from './lib/cdp.mjs'

const SHELL = path.join(ROOT, 'slides', 'dist-single', 'WizDeck.wizdeck.html')
const SPA = path.join(ROOT, 'slides', 'dist-web', 'index.html')

/* 版本号的唯一来源。构建期 vite 把它烘进 __APP_VERSION__，About 面板、页脚、
   更新检查读的都是那一个值；package-lock 里必须跟它一致。 */
const APP_VERSION = (() => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'slides', 'package.json'), 'utf8'))
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'slides', 'package-lock.json'), 'utf8'))
  if (lock.version !== pkg.version || (lock.packages && lock.packages[''] && lock.packages[''].version !== pkg.version)) {
    console.error(`  版本号不一致：package ${pkg.version} / lock ${lock.version}`)
    process.exit(1)
  }
  return pkg.version
})()

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

/* ── A. 单文件外壳 ───────────────────────────────────────────────────── */
console.log('\n— 单文件外壳：文件与自包含 —')
check('外壳存在', fs.existsSync(SHELL), SHELL)
if (!fs.existsSync(SHELL)) {
  console.log(`\n✗ ${pass} 通过, ${failures.length} 失败`)
  process.exit(1)
}
const html = fs.readFileSync(SHELL, 'utf8')
console.log(`  体积 ${(Buffer.byteLength(html) / 1024).toFixed(1)} KB`)

const externalRefs = html.match(/(?:src|href)\s*=\s*["'](?:https?:)?\/\/[^"']+/gi) || []
check('无外部脚本/样式引用', externalRefs.length === 0, externalRefs.slice(0, 3).join(' | '))
check('无外部样式表链接', !/<link[^>]+rel=["']stylesheet["']/i.test(html))

console.log('\n— 单文件外壳：文档块 —')
const blockRe = /<script type="application\/wizdeck\+json" id="wizdeck-doc">([\s\S]*?)<\/script>/
const m = blockRe.exec(html)
check('文档块存在且 MIME/id 正确', !!m)
if (m) {
  const raw = m[1].trim()
  /* An EMPTY block is the fresh-shell state, not a defect: the shell boots the
     starter deck and writes the document into the block on the first save. */
  if (raw === '') {
    check('文档块为空（新壳，运行时载入 starter deck）', true)
    console.log('  （空文档块：运行时由 starter deck 填充）')
  } else {
    let doc = null
    try { doc = JSON.parse(raw) } catch { /* reported below */ }
    check('文档块 JSON 可解析', !!doc)
    if (doc) {
      check('format = wizdeck/slides', doc.format === 'wizdeck/slides', String(doc.format))
      check('有 slides 数组', Array.isArray(doc.slides) && doc.slides.length > 0)
    }
  }
  check('文档块内无字面量 </script>', !m[1].includes('</script'))
}

/* ── B. 后端托管的前端 ───────────────────────────────────────────────── */
console.log('\n— 后端托管的前端（SPA）—')
check('前端产物存在（npm run build:web）', fs.existsSync(SPA), SPA)

const srv = await startServer()
let cdp = null
try {
  const rootRes = await fetch(`${srv.url}/`)
  const rootHtml = await rootRes.text()
  check('/ 返回 HTML', rootRes.status === 200 && /text\/html/.test(rootRes.headers.get('content-type') || ''))
  check('/ 返回的是 SPA（不带内联运行时）', /assets\/index-[\w-]+\.js/.test(rootHtml), rootHtml.slice(0, 160))
  check('SPA 的脚本是同源相对路径', !/src="https?:\/\//.test(rootHtml))
  const assetPath = (rootHtml.match(/assets\/index-[\w-]+\.js/) || [])[0]
  const assetRes = await fetch(`${srv.url}/${assetPath}`)
  check('SPA 的脚本能取到（静态托管可用）', assetRes.status === 200, String(assetRes.status))
  const shellRes = await fetch(`${srv.url}/shell`)
  check('/shell 仍然给出单文件外壳', shellRes.status === 200 && (await shellRes.text()).includes('wizdeck-doc'))

  if (!fs.existsSync(SPA)) throw new Error('没有前端产物')
  cdp = await launchCdp({ width: 1600, height: 950 })

  /* 1) SPA 首屏 */
  await cdp.navigate(`${srv.url}/`)
  const ready = await waitFor(cdp.evaluate, `!!(window.wizdeck && window.wizdeck.doc)`, 30_000)
  check('SPA 挂载完成（window.wizdeck.doc）', ready)
  /* 工作台就是第一屏：独立的首屏（生成工位）已经并进左栏的「AI 创作」。 */
  const workbenchReady = await waitFor(cdp.evaluate, `!!document.querySelector('.ed-rail') && !!document.querySelector('.ed-thumbs')`, 15_000)
  check('工作台出现了（左栏 + 缩略图列 + 画布 + 属性）', workbenchReady)
  if (ready) {
    const info = await cdp.evaluate(`(() => {
      const w = window.wizdeck;
      return {
        format: w.format,
        slides: (w.doc && w.doc.slides || []).length,
        hasAlias: !!window.bento,
        aliasSame: window.bento === w,
        hasSerialize: typeof w.serialize === 'function',
        hasLoadDoc: typeof w.loadDoc === 'function',
        hasMeasure: typeof w.measure === 'function',
        version: (w.updates && w.updates.version) || '',
        workbench: !!document.querySelector('.ed-rail'),
        startOverlay: !!document.querySelector('.wd-start'),
      };
    })()`)
    check('window.wizdeck.format 正确', info.format === 'wizdeck/slides', String(info.format))
    check('starter deck 有页面', info.slides > 0, `${info.slides} 页`)
    check('window.bento 兼容别名存在', info.hasAlias === true)
    check('别名与主对象同一引用', info.aliasSame === true)
    check('serialize() 可用', info.hasSerialize === true)
    check('loadDoc() 可用', info.hasLoadDoc === true)
    check('measure() 可用', info.hasMeasure === true)
    check('运行时版本号 = slides/package.json', info.version === APP_VERSION, `运行时 ${info.version} / package ${APP_VERSION}`)
    check('不再有独立的起始屏（生成已并进左栏）', info.startOverlay === false, JSON.stringify(info))
  }

  /* 2) 按 id 打开服务端的课件：/  ?deck=dk_… */
  console.log('\n— 按 id 打开服务端课件 —')
  const created = await fetch(`${srv.url}/api/v1/decks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      doc: {
        format: 'wizdeck/slides',
        version: 1,
        docId: 'shell-boot-fixture',
        title: '从后端打开的课件',
        size: { width: 1280, height: 720 },
        theme: { background: '#FFFFFF', color: '#1F2937', accent: '#2F80ED', fontFamily: 'Inter, sans-serif' },
        assets: {},
        fonts: null,
        slides: [{
          id: 's1',
          name: '第一页',
          background: '#FFFFFF',
          transition: 'none',
          notes: '',
          elements: [{
            id: 'el-1', type: 'text', x: 80, y: 80, w: 800, h: 120, rotation: 0, opacity: 1,
            html: '从后端打开的课件', fontSize: 44, fontFamily: 'Inter', fontWeight: 700,
            color: '#1F2937', align: 'left', valign: 'top', lineHeight: 1.2,
          }],
        }],
      },
    }),
  }).then((r) => r.json())
  check('能用 POST /decks 直接存一份文档（不经模型）', created.ok === true && /^dk_/.test(created.id || ''), JSON.stringify(created).slice(0, 200))

  await cdp.navigate(`${srv.url}/?deck=${created.id}`)
  const opened = await waitFor(cdp.evaluate, `!!(window.wizdeck && window.wizdeck.doc && window.wizdeck.doc.title === '从后端打开的课件')`, 30_000)
  check('?deck=… 打开了服务端那份课件', opened)
  const openedInfo = await cdp.evaluate(`(() => ({
    title: window.wizdeck && window.wizdeck.doc ? window.wizdeck.doc.title : '',
    slides: window.wizdeck && window.wizdeck.doc ? window.wizdeck.doc.slides.length : 0,
    docTitle: document.title,
    workbench: !!document.querySelector('.ed-rail'),
    startOverlay: !!document.querySelector('.wd-start'),
  }))()`)
  check('打开的是那份稿子（标题与页数对得上）', openedInfo.slides === 1 && openedInfo.title === '从后端打开的课件', JSON.stringify(openedInfo))
  check('打开课件时不再弹首屏', openedInfo.startOverlay === false, JSON.stringify(openedInfo))
  check('打开课件时工作台已就位（直接落在画布上）', openedInfo.workbench === true, JSON.stringify(openedInfo))

  /* 2b) COMPACT 课件：生成器落库的就是这种形状（只有 layout + role）。
         用 parseDoc 而不是 compact 感知的入口去打开它，会得到一份「页数对、
         每页都空」的稿子 —— 界面看起来像没生成成功，实际是读错了形状。 */
  console.log('\n— 按 id 打开 compact（生成器写的形状）—')
  const compact = await fetch(`${srv.url}/api/v1/decks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      doc: {
        format: 'wizdeck/slides',
        version: 1,
        compact: true,
        title: '紧凑稿',
        size: { width: 1280, height: 720 },
        slides: [
          {
            layout: 'layout-title',
            elements: [
              { type: 'text', role: 'title', md: '紧凑稿标题' },
              { type: 'text', role: 'subtitle', md: '副标题也在' },
            ],
          },
          {
            layout: 'layout-title-content',
            elements: [
              { type: 'text', role: 'title', md: '第二页' },
              { type: 'text', role: 'body', md: '- 一条\n- 两条' },
            ],
          },
        ],
      },
    }),
  }).then((r) => r.json())
  check('compact 文档能直接存进仓库', compact.ok === true && /^dk_/.test(compact.id || ''), JSON.stringify(compact).slice(0, 160))

  await cdp.navigate(`${srv.url}/?deck=${compact.id}`)
  await waitFor(cdp.evaluate, `!!(window.wizdeck && window.wizdeck.doc && window.wizdeck.doc.title === '紧凑稿')`, 30_000)
  const compactInfo = await cdp.evaluate(`(() => {
    const d = window.wizdeck && window.wizdeck.doc;
    if (!d) return null;
    return {
      slides: d.slides.length,
      perSlide: d.slides.map((s) => (s.elements || []).length),
      hasTitle: d.slides.some((s) => (s.elements || []).some((e) => String(e.html || '').includes('紧凑稿标题'))),
      body: d.slides.some((s) => (s.elements || []).some((e) => String(e.html || '').includes('一条'))),
    };
  })()`)
  check('compact 课件展开后每页都有元素', !!compactInfo && compactInfo.perSlide.every((n) => n > 0),
    JSON.stringify(compactInfo))
  check('compact 课件的文字落进了元素', !!compactInfo && compactInfo.hasTitle && compactInfo.body, JSON.stringify(compactInfo))
  check('compact 课件的页数保留', !!compactInfo && compactInfo.slides === 2, String(compactInfo && compactInfo.slides))

  /* 3) 单文件外壳用 file:// 直接打开（双击可用） */
  console.log('\n— 单文件外壳：file:// 直接打开 —')
  await cdp.navigate(pathToFileURL(SHELL).href)
  const fileReady = await waitFor(cdp.evaluate, `!!(window.wizdeck && window.wizdeck.doc)`, 30_000)
  check('file:// 打开也能挂载', fileReady)

  await new Promise((r) => setTimeout(r, 600))
  console.log(`\n  控制台错误：${cdp.consoleErrors.length}${cdp.consoleErrors.length ? `\n    ${cdp.consoleErrors.join('\n    ')}` : ''}`)
  check('无控制台错误', cdp.consoleErrors.length === 0, cdp.consoleErrors.slice(0, 2).join(' | '))
} finally {
  if (cdp) cdp.close()
  await srv.stop()
}

console.log(`\n${failures.length ? '✗' : '✓'} ${pass} 通过, ${failures.length} 失败`)
failures.forEach((f) => console.log('   - ' + f))
process.exit(failures.length === 0 ? 0 : 1)
