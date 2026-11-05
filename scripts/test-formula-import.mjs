#!/usr/bin/env node
/* ============================================================================
   scripts/test-formula-import.mjs — 公式导入回归
   ----------------------------------------------------------------------------
   验证三件事，缺一不可：

     1. **公式没有变成图片。** PowerPoint 把方程存在 mc:AlternateContent 的
        Choice（Requires="a14"，可编辑的方程）里，Fallback 里是同一张方程的
        图片。一个按「永远取 Fallback」解析 mc 的转换器，会把方程悄悄变成
        图片。这份素材的 Fallback 里写着 "E2=mc2"——取错了，一测就知道。

     2. **公式成了 LaTeX，而且落在该在的位置。** 块级公式在自己的文本框里，
        行内公式夹在句子中间。断言的是具体的 LaTeX 字符串，不是「有公式」。

     3. **公式真的画出来了。** 把导入结果塞回外壳，在 headless Chrome 里看
        DOM：必须是 MathML（math / mi / mo 节点），不是一串 "$…$" 原文。

   素材是自己造的（scripts/lib/fixture-pptx.mjs），导入走真实的后端接口。
   用法：node scripts/test-formula-import.mjs
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'
import { startServer, ROOT } from './lib/server.mjs'
import { launchCdp, waitFor } from './lib/cdp.mjs'
import { buildFormulaDeck, EXPECTED } from './lib/fixture-pptx.mjs'

const SPA = path.join(ROOT, 'slides', 'dist-web', 'index.html')

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

const cleanups = []
try {
  console.log('\n— 素材 —')
  const bytes = await buildFormulaDeck()
  console.log(`  最小 pptx ${bytes.length} B`)
  check('素材是 zip', bytes[0] === 0x50 && bytes[1] === 0x4b)

  const srv = await startServer()
  cleanups.push(() => srv.stop())

  const res = await fetch(`${srv.url}/api/v1/imports/pptx`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
    body: bytes,
  })
  const data = await res.json()
  check('导入返回 ok', data && data.ok === true, JSON.stringify(data).slice(0, 300))

  const doc = data && data.doc
  const report = data && data.report
  const texts = ((doc && doc.slides[0] && doc.slides[0].elements) || []).filter((e) => e.type === 'text')
  const htmls = texts.map((e) => e.html)
  console.log('  文本元素：' + JSON.stringify(htmls))

  const block = htmls.find((h) => h.includes('$$'))
  check('块级公式在文本里', !!block, htmls.join(' | '))
  check('块级 LaTeX 正确', !!block && block.includes(EXPECTED.block), block || '(没有)')

  const inline = htmls.find((h) => h.includes('$') && !h.includes('$$'))
  check('行内公式在文本里', !!inline, htmls.join(' | '))
  check('行内 LaTeX 正确', !!inline && inline.includes(EXPECTED.inline), inline || '(没有)')
  // The paragraph's text runs carry their OWN size (24pt = 32px in the fixture)
// while the formula inherits the default — so the text around the formula
// arrives as a span. The adjacency check reads the TEXT (tags stripped), and a
// separate assertion pins the size, so a flattening regression cannot pass by
// "the markup moved".
const plain = (h) => String(h || '').replace(/<[^>]*>/g, '')
check('行内公式夹在句子里', !!inline && /当\s*\$/.test(plain(inline)) && /\$\s*时成立/.test(plain(inline)), inline || '(没有)')
check('公式两侧的文字保住了自己的字号（24pt = 32px）', !!inline && /font-size:32px/.test(inline), inline || '(没有)')
  check('Fallback 的文字没有混进来', !htmls.some((h) => h.includes('E2=mc2')), htmls.join(' | '))

  /* The paragraph-level mc carrier: the Choice holds the equation, the
     Fallback holds the same equation as plain text. The Choice must win. */
  const blockCount = htmls.filter((h) => h.includes(EXPECTED.block)).length
  check('两个块级公式都在（直接载体 + mc 包装）', blockCount === 2, `找到 ${blockCount} 个：${htmls.join(' | ')}`)

  const codes = ((report && report.entries) || []).map((e) => e.code)
  console.log('  报告：' + JSON.stringify((report && report.entries) || []))
  check('报告写了 formula-as-latex', codes.includes('formula-as-latex'), codes.join(', '))

  const mathText = texts.find((e) => e.html.includes('$$'))
  check('公式元素的字号有值', !!mathText && mathText.fontSize > 0, String(mathText && mathText.fontSize))
  check('公式元素的颜色有值', !!mathText && !!mathText.color, String(mathText && mathText.color))

  /* ── 外壳里真的画出来了吗 ───────────────────────────────────────────── */
  console.log('\n— 外壳渲染（headless Chrome）—')
  if (!fs.existsSync(SPA)) {
    check('前端产物存在（npm run build:web）', false, SPA)
  } else {
    const cdp = await launchCdp({ width: 1600, height: 950 })
    cleanups.push(async () => cdp.close())
    await cdp.navigate(`${srv.url}/`)
    const ready = await waitFor(cdp.evaluate, `!!(window.wizdeck && window.wizdeck.doc)`, 30_000)
    check('外壳挂载完成', ready)

    if (ready && doc) {
      await cdp.evaluate(`(async () => {
        /* loadDoc takes a JSON STRING, not an object — pass the document
           serialized TWICE: once into the expression, once as the argument. */
        window.wizdeck.loadDoc(${JSON.stringify(JSON.stringify(doc))});
        await new Promise(r => setTimeout(r, 1500));
        return true;
      })()`)

      const dom = await cdp.evaluate(`(() => {
        const maths = Array.from(document.querySelectorAll('math'));
        const SUM = '\\u2211';
        const ALPHA = '\\u03b1';
        const BETA = '\\u03b2';
        const sumMaths = maths.filter((m) => (m.textContent || '').includes(SUM));
        const inlMaths = maths.filter((m) => (m.textContent || '').includes(ALPHA));
        const holders = maths.map((m) => m.closest('div,section,p') || m.parentElement).filter(Boolean);
        const rawHolders = holders.filter((n) => (n.textContent || '').includes('$'));
        return {
          mathCount: maths.length,
          slideCount: (window.wizdeck && window.wizdeck.doc ? window.wizdeck.doc.slides.length : 0),
          sumMaths: sumMaths.length,
          sumHtml: sumMaths[0] ? sumMaths[0].outerHTML.slice(0, 300) : '',
          inlineAlpha: inlMaths.length,
          inlineBeta: inlMaths.filter((m) => (m.textContent || '').includes(BETA)).length,
          rawHolders: rawHolders.length,
          rawSnippet: rawHolders[0] ? (rawHolders[0].textContent || '').slice(0, 120) : '',
        };
      })()`)
      console.log('  DOM：' + JSON.stringify(dom))
      check('画出了 MathML 节点', dom.mathCount > 0, JSON.stringify(dom))
      check('文档确实被换成了导入的那份', dom.slideCount === 1, String(dom.slideCount))
      check('块级公式渲染成了求和号', dom.sumMaths > 0, dom.sumHtml)
      check('行内公式渲染出了 α 与 β', dom.inlineAlpha > 0 && dom.inlineBeta > 0, JSON.stringify(dom))
      check('公式容器里没有残留的 $ 记号', dom.rawHolders === 0, dom.rawSnippet)
    }
  }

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
