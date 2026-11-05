#!/usr/bin/env node
/* ============================================================================
   scripts/test-slides-text-edit-gesture.mjs — 文本框编辑手势的验收
   ----------------------------------------------------------------------------
   生成的课件里，一张卡片是**一组**元素（底板 + 序号 + 标题 + 正文 + 算式，
   共用一个 groupId）。点任意一个成员，选中的是整组 —— 于是编辑这条路在
   2026-11-04 之前是断的：

     · Moveable 给多目标的编组画了一个「拖拽罩层」（.moveable-area），它铺满
       整组的外接矩形，就盖在文字上面。第一次点击把它让给 Moveable 之后，
       第二次点击的 target 就是这个罩层，`.wizdeck-el-text` 永远够不着 ——
       **卡片里的文字双击打不开**，只能先 Alt 单击拆选，再双击。
     · 同一个 press 又被 Moveable 当成拖拽起点：手在两下之间抖了几个像素，
       整张卡片就跟着走了，而且这一下在 dblclick 之前就 commit 进了撤销栈。
     · GroupMoveable 还给每个成员都套了一个控制框（只有边线没有手柄）。11 个
       成员 = 一叠蓝框：序号圆被方框套住、算式被描了两圈，看不出选中的是什么。
     · 编辑的时候选中面还是整组，右侧属性栏给的是「11 个元素 / 取消编组」，
       改一行字的字号都改不了。

   它证明什么（全部用真鼠标事件，在打包好的前端上跑）：
     1. 单击卡片里的文字 → 选中整组，但**只画一个外框**（8 个手柄）；
     2. 双击同一行字 → 进入编辑，且选中面收窄到这一行，属性栏跟着换成它的；
     3. 两下之间手抖 3 / 8 / 20 像素 → 位置一点不变，编辑照样打开；
     4. Escape 提交 → 选中的仍然是这一行（不是回到整组）；
     5. 按下拖动 → 整组一起走（修把手不能把拖拽弄坏）；
     6. 拖角手柄 → 尺寸真的变（手柄还在罩层外面，得能抓到）；
     7. Alt 单击 → 穿透到单个元素（罩层不能挡住穿透选择）；
     8. 没有编组的普通文本框，双击照旧打开；
     9. 控制台零报错。

   自足：自己起后端、自己开无头 Chrome、自己收摊。
   用法：npm run build:web && node scripts/test-slides-text-edit-gesture.mjs
   ========================================================================= */
import fs from 'node:fs'
import path from 'node:path'
import { startServer, ROOT } from './lib/server.mjs'
import { launchCdp, waitFor } from './lib/cdp.mjs'

const SPA = path.join(ROOT, 'slides', 'dist-web', 'index.html')
if (!fs.existsSync(SPA)) {
  console.error(`没有构建好的前端：${SPA}\n先跑 npm run build:web`)
  process.exit(1)
}

/* 一张卡片：底板 + 标题 + 算式共用 groupId；再来一个没编组的文本做对照。
   算式的宽度故意留窄 —— 它就是用户截图里那行会折成两行的字。 */
const DOC = JSON.stringify({
  format: 'wizdeck/slides', version: 1, compact: true, title: 'gesture fixture', width: 1280, height: 720,
  slides: [{ id: 's5', background: '#FFFFFF', elements: [
    { id: 'card', type: 'shape', x: 456, y: 140, w: 368, h: 270, groupId: 'g-card', shape: 'rect', fill: '#FFFFFF', stroke: 'rgba(90,107,130,0.4)', strokeWidth: 1.5, radius: 12 },
    { id: 'badge', type: 'shape', x: 474, y: 158, w: 52, h: 52, groupId: 'g-card', shape: 'ellipse', fill: '#2F80ED', stroke: 'transparent', strokeWidth: 0 },
    { id: 'title', type: 'text', x: 540.8, y: 165.67, w: 170.23, h: 46.2, html: '第二步 求差', fontSize: 30, fontWeight: 700, color: '#1E293B', lineHeight: 1, groupId: 'g-card' },
    { id: 'body', type: 'text', x: 479.2, y: 227.33, w: 213.6, h: 30.8, html: '比实际少了多少只脚？', fontSize: 20, color: '#5A6B82', lineHeight: 1, groupId: 'g-card' },
    { id: 'pill', type: 'shape', x: 476, y: 276, w: 328, h: 100, groupId: 'g-card', shape: 'rect', fill: 'rgba(22,39,62,0.06)', stroke: 'transparent', strokeWidth: 0, radius: 8 },
    { id: 'formula', type: 'text', x: 525.35, y: 310.67, w: 229.29, h: 46.2, html: '94 − 70 = 24 只脚', fontSize: 30, fontWeight: 700, color: '#16273E', align: 'center', lineHeight: 1, groupId: 'g-card' },
    { id: 'loose', type: 'text', x: 120, y: 470, w: 420, h: 60, html: '没有编组的一段文字', fontSize: 32, color: '#1E293B', lineHeight: 1 },
  ] }],
})

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

const cleanups = []
try {
  const srv = await startServer()
  cleanups.push(() => srv.stop())
  console.log(`  后端 ${srv.url}`)

  const cdp = await launchCdp({ width: 1440, height: 900 })
  cleanups.push(async () => cdp.close())
  console.log(`  Chrome ${cdp.chromePath}`)

  const mouse = (type, x, y, clickCount, buttons, modifiers = 0) =>
    cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount, buttons, modifiers })
  const tap = async (x, y) => { await mouse('mousePressed', x, y, 1, 1); await mouse('mouseReleased', x, y, 1, 0) }
  const drag = async (x, y, dx, dy) => {
    await mouse('mousePressed', x, y, 1, 1)
    await mouse('mouseMoved', x + dx / 2, y + dy / 2, 1, 1); await wait(70)
    await mouse('mouseMoved', x + dx, y + dy, 1, 1); await wait(70)
    await mouse('mouseReleased', x + dx, y + dy, 1, 0)
    await wait(400)
  }
  const dblclick = async (x, y, dx = 0, dy = 0) => {
    await tap(x, y); await wait(60)
    await mouse('mousePressed', x, y, 2, 1)
    if (dx || dy) { await mouse('mouseMoved', x + dx, y + dy, 2, 1); await wait(70) }
    await mouse('mouseReleased', x + dx, y + dy, 2, 0)
    await wait(400)
  }
  const key = async (k) => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k })
    await wait(350)
  }
  const centre = (id) => cdp.evaluate(`(() => { const r = document.querySelector('.ed-stage-scale [data-el-id="${id}"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
  const state = () => cdp.evaluate(`(() => {
    const stage = document.querySelector('.ed-stage-scale')
    const painted = (b) => getComputedStyle(b).display !== 'none' && getComputedStyle(b).visibility !== 'hidden'
      && b.querySelectorAll('.moveable-control,.moveable-line').length > 0
    const boxes = Array.from(stage.querySelectorAll('.moveable-control-box'))
    const ed = stage.querySelector('.wizdeck-editing')
    const pos = {}
    for (const e of window.wizdeck.doc.slides[0].elements) pos[e.id] = [Math.round(e.x), Math.round(e.y), Math.round(e.w), Math.round(e.h)]
    return {
      sel: window.wizdeck.selection.slice(),
      editing: ed ? ed.dataset.elId : null,
      frames: boxes.filter(painted).length,
      handles: boxes.filter(painted).reduce((n, b) => n + b.querySelectorAll('.moveable-control').length, 0),
      panel: (document.querySelector('.ed-props-body')?.textContent || '').replace(/\\s+/g, ' ').slice(0, 24),
      pos,
    }
  })()`)

  await cdp.navigate(`${srv.url}/`)
  const ready = await waitFor(cdp.evaluate, `!!document.querySelector('.ed-stage-scale') && !!window.wizdeck?.doc`, 30_000)
  check('编辑器挂载完成', ready)
  if (!ready) throw new Error('编辑器没挂起来，后面的量测无从谈起')

  await cdp.evaluate(`window.wizdeck.loadDoc(${JSON.stringify(DOC)})`)
  await wait(700)
  const start = await state()
  check('夹具就位：卡片 6 个成员 + 1 个没编组的文本', start.pos.card && start.pos.loose, JSON.stringify(Object.keys(start.pos)))

  /* ————— 1 · 单击：选中整组，只画一个框 ————— */
  console.log('\n单击卡片里的标题：选中面与外框\n')
  const t = await centre('title')
  await tap(t.x, t.y); await wait(400)
  let s = await state()
  check('点一个成员 = 选中整组（6 个元素）', s.sel.length === 6, `${s.sel.length} 个：${s.sel.join(',')}`)
  check('只画一个外框（改前是每个成员一个蓝框，共 6 个）', s.frames === 1, `${s.frames} 个框在画`)
  check('外框带 8 个手柄', s.handles === 9, `${s.handles} 个（8 个方向 + 1 个旋转）`)

  /* ————— 2 · 双击：打开这一行字，选中面收窄 ————— */
  console.log('\n双击同一行字\n')
  await dblclick(t.x, t.y)
  s = await state()
  check('双击打开的是被点的那一行（改前：被拖拽罩层吃掉，什么都打不开）', s.editing === 'title', `editing=${s.editing}`)
  check('选中面收窄到这一行', s.sel.length === 1 && s.sel[0] === 'title', JSON.stringify(s.sel))
  check('右侧属性栏换成这个文本的（不再是「6 个元素」）', !s.panel.includes('个元素'), s.panel)
  await key('Escape')
  s = await state()
  check('提交后选中的仍然是这一行', s.editing === null && s.sel.length === 1 && s.sel[0] === 'title', JSON.stringify(s.sel))

  /* ————— 3 · 手抖：双击不能把卡片挪走 ————— */
  console.log('\n两下之间手抖 3 / 8 / 20 像素\n')
  for (const d of [3, 8, 20]) {
    await tap(t.x, t.y); await wait(250)
    const before = (await state()).pos
    await dblclick(t.x, t.y, d, Math.round(d * 0.7))
    s = await state()
    const moved = Object.keys(s.pos).filter((k) => s.pos[k][0] !== before[k][0] || s.pos[k][1] !== before[k][1])
    check(`抖 ${d}px：一个元素都没挪`, moved.length === 0, moved.join(','))
    check(`抖 ${d}px：编辑照样打开`, s.editing === 'title', `editing=${s.editing}`)
    await key('Escape')
  }

  /* ————— 4 · 没编组的文本照旧 ————— */
  console.log('\n没编组的文本框\n')
  const l = await centre('loose')
  await dblclick(l.x, l.y)
  s = await state()
  check('普通文本框双击仍然进入编辑', s.editing === 'loose', `editing=${s.editing}`)
  await key('Escape')

  /* ————— 5 · 回归：拖拽与手柄 ————— */
  console.log('\n回归：拖动整组 / 拖角手柄 / Alt 穿透\n')
  await tap(t.x, t.y); await wait(300)          // 重新选中整组
  s = await state()
  check('单击仍然把整组捞回来（收窄不影响选择）', s.sel.length === 6, `${s.sel.length} 个`)
  const g0 = (await state()).pos.card
  await drag(t.x, t.y, 60, 40)
  const g1 = (await state()).pos.card
  check('按下并拖动 = 整组一起走', g1[0] > g0[0] + 40 && g1[1] > g0[1] + 20, `${g0} → ${g1}`)
  await cdp.evaluate(`window.wizdeck.undo()`); await wait(350)

  const handle = await cdp.evaluate(`(() => { const b = Array.from(document.querySelectorAll('.ed-stage-scale .moveable-control-box')).find((x) => x.querySelectorAll('.moveable-control').length); const c = b.querySelector('.moveable-se').getBoundingClientRect(); return { x: c.x + c.width / 2, y: c.y + c.height / 2 } })()`)
  const r0 = (await state()).pos.card
  await drag(handle.x, handle.y, 40, 30)
  const r1 = (await state()).pos.card
  check('拖右下角手柄 = 真的在改尺寸', r1[2] > r0[2] + 20 && r1[3] > r0[3] + 20, `${r0} → ${r1}`)
  await cdp.evaluate(`window.wizdeck.undo()`); await wait(350)

  await tap(t.x, t.y); await wait(300)          // 整组选中，罩层盖在文字上
  await mouse('mousePressed', t.x, t.y, 1, 1, 1)
  await mouse('mouseReleased', t.x, t.y, 1, 0, 1)
  await wait(350)
  s = await state()
  check('Alt 单击穿透到单个元素（改前：罩层让它直接返回）', s.sel.length === 1, JSON.stringify(s.sel))

  check('控制台没有报错', cdp.consoleErrors.length === 0, cdp.consoleErrors.slice(0, 2).join(' / '))
} finally {
  for (const fn of cleanups) { try { await fn() } catch { /* 收摊失败不算验收失败 */ } }
}

console.log(`\n${pass}/${pass + failures.length} 项通过`)
if (failures.length) {
  console.log('未通过：')
  for (const f of failures) console.log('  · ' + f)
  process.exit(1)
}
