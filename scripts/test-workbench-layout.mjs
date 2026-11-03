#!/usr/bin/env node
/* ============================================================================
   scripts/test-workbench-layout.mjs — 四区工作台的布局验收
   ----------------------------------------------------------------------------
   这一套量的是**界面结构**，不是功能：产品重新定义之后，工作台由四块组成
   —— 顶栏 / 左栏（AI 创作）/ 中间（缩略图 + 画布）/ 右栏（属性 · 图层 · 主题）。
   这里把「它们在不在、顺序对不对、宽度够不够、切得动吗」量成数字，而不是靠
   眼睛看。

   它证明什么：
     1. 四块都在，而且从左到右是「操作面 → 目录 → 画布 → 属性」；
     2. 左栏是**一根竖栏、一个面板**（材料 → 大纲 → 成稿）：没有模式切换，
        也没有残留的「页面管理」清单；页面的清单在中间的缩略图列里；
     3. 「隐藏这一页」没有跟着页面管理一起消失 —— 它在缩略图的右键菜单里；
     4. 右栏有三个标签（属性 / 图层 / 主题），每一个都真的有内容；
     5. 顶栏按「品牌 → 项目名 → 撤销重做 → 编辑工具 → 自动保存 → 保存 →
        帮助」排开，**预览 / 演示 / 导出三个按钮都不在顶栏**（演示搬到了
        画布右下角，导出并进了「保存」的下拉菜单）；
     6. 画布没有被挤瘪（它在 1280 宽下仍然是最宽的一块）；
     7. 控制台没有报错。

   （概况数字 —— 页 / 字 / 分钟 —— 现在在**成稿简报**里，那是生成之后才出现
     的状态，所以那一条断言在 scripts/test-generate-ui.mjs 里：那里真的生成
     了一份稿子。）

   自足：自己起后端、自己开无头 Chrome、自己收摊。
   用法：node scripts/test-workbench-layout.mjs
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'
import { startServer, ROOT } from './lib/server.mjs'
import { launchCdp, waitFor } from './lib/cdp.mjs'

const SPA = path.join(ROOT, 'slides', 'dist-web', 'index.html')
if (!fs.existsSync(SPA)) {
  console.error(`没有构建好的前端：${SPA}\n先跑 npm run build:web`)
  process.exit(1)
}

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

const cleanups = []
try {
  const srv = await startServer()
  cleanups.push(() => srv.stop())
  console.log(`  后端 ${srv.url}`)

  const cdp = await launchCdp({ width: 1600, height: 1000 })
  cleanups.push(async () => cdp.close())
  console.log(`  Chrome ${cdp.chromePath}`)

  await cdp.navigate(`${srv.url}/`)
  const ready = await waitFor(cdp.evaluate, `!!document.querySelector('.ed-rail') && !!document.querySelector('.ed-thumbs')`, 30_000)
  check('工作台挂载完成（左栏 + 缩略图列都在）', ready)
  if (!ready) throw new Error('工作台没挂起来，后面的量测无从谈起')

  /* ————— 1. 四块：从左到右 ————— */
  console.log('\n四区：从左到右的顺序与宽度\n')
  const regions = await cdp.evaluate(`(() => {
    const pick = (sel) => document.querySelector(sel)
    const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), w: Math.round(r.width) } }
    return {
      rail: box(pick('.ed-rail')),
      thumbs: box(pick('.ed-thumbs')),
      canvas: box(pick('.ed-canvas-wrap')),
      props: box(pick('.ed-props')),
      bar: box(pick('.ed-topbar')),
    }
  })()`)
  check('左栏在', !!regions.rail, JSON.stringify(regions))
  check('缩略图列在', !!regions.thumbs)
  check('画布在', !!regions.canvas)
  check('属性面板在', !!regions.props)
  const ordered = regions.rail && regions.thumbs && regions.canvas && regions.props &&
    regions.rail.x < regions.thumbs.x && regions.thumbs.x < regions.canvas.x && regions.canvas.x < regions.props.x
  check('顺序是 左栏 → 缩略图 → 画布 → 属性', ordered,
    ordered ? '' : `rail ${regions.rail?.x} / thumbs ${regions.thumbs?.x} / canvas ${regions.canvas?.x} / props ${regions.props?.x}`)
  check('画布是四块里最宽的（不能被挤瘪）',
    !!regions.canvas && regions.canvas.w > (regions.rail?.w ?? 0) + (regions.thumbs?.w ?? 0) + (regions.props?.w ?? 0),
    `画布 ${regions.canvas?.w} vs 其余 ${(regions.rail?.w ?? 0) + (regions.thumbs?.w ?? 0) + (regions.props?.w ?? 0)}`)
  check('左栏宽度是 320（操作面，不做成窄条）', regions.rail?.w === 320, `${regions.rail?.w}px`)
  check('画布在 1600 宽下至少 600px', (regions.canvas?.w ?? 0) >= 600, `${regions.canvas?.w}px`)

  /* ————— 2. 左栏：一根竖栏，一个面板 ————— */
  console.log('\n左栏：AI 创作（材料 → 大纲 → 成稿）\n')
  const rail = await cdp.evaluate(`(() => {
    return {
      tabs: [...document.querySelectorAll('.ed-rail-tab')].map((b) => b.textContent.trim()),
      panels: document.querySelectorAll('.ed-rail-panel').length,
      hosts: document.querySelectorAll('.ed-rail-panel-host').length,
      hasPagesList: !!document.querySelector('.wd-pages-list'),
    }
  })()`)
  /* 「AI 创作 / 页面管理」两个模式合并成一段流程了：页面的清单在两处各有一份，
     改一处不知道另一处；生成完还要跳一次 tab 才看得到结果。所以这里断言的是
     **没有 tab、只有一个面板**。 */
  check('左栏不再有「AI 创作 / 页面管理」两个模式', rail.tabs.length === 0, rail.tabs.join(' | '))
  check('左栏只有一个面板（AI 创作）', rail.panels === 1 && rail.hosts === 1, JSON.stringify(rail))
  check('左栏里没有残留的「页面管理」清单', !rail.hasPagesList)
  /* AI 面板要先问一次服务端「能不能生成」才装进来（/health 是一次往返），
     所以这里等它，而不是假设它已经在那儿。 */
  const aiUp = await waitFor(cdp.evaluate, `!!document.querySelector('.wd-gen-upload') || !!document.querySelector('.wd-start-offline')`, 20_000)
  check('AI 创作面板装好了（能生成，或者明确说不能）', aiUp)
  const aiPanel = await cdp.evaluate(`(() => {
    const p = document.querySelector('.ed-rail-panel-host:not([hidden])')
    return { hasUpload: !!p?.querySelector('.wd-gen-upload'), hasTopic: !!p?.querySelector('.gen-topic'), hasPages: !!p?.querySelector('.gen-pages'), hasStyle: !!p?.querySelector('.gen-style') }
  })()`)
  check('AI 创作里有材料上传', aiPanel.hasUpload)
  check('AI 创作里有主题 / 页数 / 风格', aiPanel.hasTopic && aiPanel.hasPages && aiPanel.hasStyle,
    JSON.stringify(aiPanel))

  /* 页面的清单归缩略图列 —— 它本来就在那儿，而且是真正的画面。
     （原来的「页面管理」那份清单已经删掉：概况数字搬到了成稿简报里。） */
  const thumbs = await cdp.evaluate(`(() => ({
    thumbs: document.querySelectorAll('.ed-thumb').length,
    nums: [...document.querySelectorAll('.ed-thumb-num')].map((n) => n.textContent.trim()),
  }))()`)
  check('缩略图列列出每一页', thumbs.thumbs > 0, `${thumbs.thumbs} 页`)
  check('缩略图列给每一页编了号',
    thumbs.nums.length === thumbs.thumbs && thumbs.nums.every((n) => n.length > 0),
    JSON.stringify(thumbs.nums))

  /* 「隐藏这一页」以前住在页面管理的清单里。那一栏删了，所以这个能力必须
     搬到缩略图的右键菜单 —— 界面可以变，能力不能跟着消失。 */
  const ctx = await cdp.evaluate(`(() => {
    const thumb = document.querySelector('.ed-thumb')
    if (!thumb) return { err: 'no-thumb' }
    const r = thumb.getBoundingClientRect()
    thumb.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2,
    }))
    const menu = document.querySelector('.ed-ctxmenu')
    return { items: menu ? [...menu.querySelectorAll('.ed-ctxmenu-item')].map((b) => b.textContent.trim()) : [] }
  })()`)
  check('缩略图右键菜单里有「隐藏这一页」',
    (ctx.items || []).some((x) => /隐藏这一页/.test(x)), JSON.stringify(ctx.items))
  await cdp.evaluate(`(() => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); return true })()`)

  /* ————— 3. 右栏的三个标签 ————— */
  console.log('\n右栏：属性 / 图层 / 主题\n')
  const propTabs = await cdp.evaluate(`(() => [...document.querySelectorAll('.ed-props-tab')].map((b) => b.textContent.trim()))()`)
  check('右栏有 属性 / 图层 / 主题 三个标签', propTabs.length === 3, propTabs.join(' | '))
  const layers = await cdp.evaluate(`(() => {
    document.querySelector('.ed-props-tab[data-tab="layers"]').click()
    return {
      on: !!document.querySelector('.ed-props-tab[data-tab="layers"].is-on'),
      list: !!document.querySelector('.ed-layers'),
      rows: document.querySelectorAll('.ed-layer').length,
      empty: !!document.querySelector('.ed-layers .ed-hint'),
    }
  })()`)
  check('图层页有内容（列表在，空页给出提示）',
    layers.on && layers.list && (layers.rows > 0 || layers.empty),
    JSON.stringify(layers))
  const theme = await cdp.evaluate(`(() => {
    document.querySelector('.ed-props-tab[data-tab="theme"]').click()
    return { on: !!document.querySelector('.ed-props-tab[data-tab="theme"].is-on'), sections: document.querySelectorAll('.ed-section').length }
  })()`)
  check('主题页有内容', theme.on && theme.sections > 0, `sections=${theme.sections}`)

  /* ————— 4. 顶栏的顺序 ————— */
  console.log('\n顶栏：品牌 → 项目名 → 撤销重做 → 工具 → 自动保存 → 保存 → 帮助\n')
  const bar = await cdp.evaluate(`(() => {
    const bar = document.querySelector('.ed-topbar')
    const kids = [...bar.children].filter((el) => {
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    })
    const order = kids.map((el) => ({
      cls: el.className,
      x: Math.round(el.getBoundingClientRect().x),
      text: (el.textContent || '').trim().slice(0, 12),
    }))
    return {
      order,
      hasLogo: !!bar.querySelector('.ed-logo'),
      hasTitle: !!bar.querySelector('.ed-title'),
      hasHistory: !!bar.querySelector('.ed-group-history'),
      hasInsert: !!bar.querySelector('.ed-insert'),
      hasSaveChip: !!bar.querySelector('.ed-savechip'),
      // 预览 / 演示 / 导出三个按钮都已经离开顶栏了
      hasPreview: !!bar.querySelector('.ed-btn-preview'),
      hasPresent: !!bar.querySelector('.ed-present-pill'),
      hasExport: !!bar.querySelector('.ed-btn-export'),
    }
  })()`)
  check('顶栏有品牌标记', bar.hasLogo)
  check('顶栏有项目名输入框', bar.hasTitle)
  check('顶栏有撤销 / 重做', bar.hasHistory)
  check('顶栏有编辑工具', bar.hasInsert)
  check('顶栏有自动保存状态', bar.hasSaveChip)
  check('顶栏没有预览 / 演示 / 导出',
    !bar.hasPreview && !bar.hasPresent && !bar.hasExport,
    `preview=${bar.hasPreview} present=${bar.hasPresent} export=${bar.hasExport}`)
  const positions = await cdp.evaluate(`(() => {
    const bar = document.querySelector('.ed-topbar')
    const at = (sel) => { const el = bar.querySelector(sel); return el ? Math.round(el.getBoundingClientRect().x) : -1 }
    return {
      history: at('.ed-group-history'), insert: at('.ed-insert'),
      save: at('.ed-savechip'), saveGroup: at('.ed-split'),
    }
  })()`)
  check('顶栏顺序：撤销重做 → 工具 → 自动保存 → 保存',
    positions.history >= 0 && positions.history < positions.insert &&
    positions.insert < positions.save && positions.save < positions.saveGroup,
    JSON.stringify(positions))

  /* 演示：搬到了画布右下角，跟缩放条并排站着。 */
  const corner = await cdp.evaluate(`(() => {
    const c = document.querySelector('.ed-corner-br')
    if (!c) return { err: 'no-corner' }
    const pill = c.querySelector('.ed-present-pill')
    const zb = c.querySelector('.ed-zoombar')
    const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } }
    const cr = c.getBoundingClientRect()
    return {
      hasPill: !!pill, hasZoom: !!zb,
      pill: box(pill), zoom: box(zb),
      corner: { x: Math.round(cr.x), y: Math.round(cr.y), w: Math.round(cr.width), h: Math.round(cr.height) },
      children: [...c.children].map((el) => el.className),
    }
  })()`)
  check('演示按钮住在画布右下角的簇里', corner.hasPill && corner.hasZoom, JSON.stringify(corner.children))
  check('演示按钮与缩放条并排（同一行，簇的右边）',
    corner.pill && corner.zoom &&
    Math.abs((corner.pill.y + corner.pill.h / 2) - (corner.zoom.y + corner.zoom.h / 2)) <= 2 &&
    corner.pill.x + corner.pill.w <= corner.zoom.x + 2,
    JSON.stringify({ pill: corner.pill, zoom: corner.zoom }))

  /* ————— 5. 关键交互：上传 / 导出路线 / 我的课件 ————— */
  console.log('\n关键交互：上传 · 导出路线 · 我的课件\n')

  /* 上传：真的塞一个文件进去，看材料是不是被读进来了。 */
  const tmpFile = path.join(ROOT, 'tmp', 'workbench-material.txt')
  fs.mkdirSync(path.dirname(tmpFile), { recursive: true })
  fs.writeFileSync(tmpFile, '第三季度的复盘：交付周期从六周压到四周，次月留存从百分之五十五涨到六十一。', 'utf8')
  const doc = await cdp.send('DOM.getDocument', { depth: -1 })
  const node = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '.wd-gen-fileinput' })
  await cdp.send('DOM.setFileInputFiles', { files: [tmpFile], nodeId: node.nodeId })
  const uploaded = await waitFor(cdp.evaluate, `!!document.querySelector('.wd-gen-file')`, 20_000)
  check('上传的文件变成了材料卡片', uploaded)
  const material = await cdp.evaluate(`(() => ({
    name: (document.querySelector('.wd-gen-filename') || {}).textContent || '',
    meta: (document.querySelector('.wd-gen-filemeta') || {}).textContent || '',
    chars: (document.querySelector('.gen-material') || {}).value || '',
  }))()`)
  check('材料卡片上写着文件名', material.name === 'workbench-material.txt', material.name)
  check('材料字数统计跟上来了', /\d+ 字/.test(material.meta), material.meta)

  /* 预览：浮层已经整块删掉，界面上不该再有它的痕迹。 */
  const previewGone = await cdp.evaluate(`(() => ({
    button: !!document.querySelector('.ed-btn-preview'),
    overlay: !!document.querySelector('.ed-preview-overlay'),
  }))()`)
  check('预览按钮与预览浮层都不存在了',
    !previewGone.button && !previewGone.overlay, JSON.stringify(previewGone))

  /* 导出：顶栏的「导出」按钮撤掉了，四条路线并进「保存」的下拉菜单。 */
  await cdp.evaluate(`(() => { document.querySelector('.ed-split-caret').click(); return true })()`)
  const saveItems = await cdp.evaluate(`(() => {
    const m = document.querySelector('.ed-save-menu')
    return m ? [...m.querySelectorAll('.ed-btn')].map((b) => b.textContent.trim()) : []
  })()`)
  check('保存菜单里有原生 PowerPoint 路线', saveItems.some((x) => /PowerPoint/.test(x)), saveItems.join(' | '))
  check('保存菜单里有 PDF 路线', saveItems.some((x) => /PDF/.test(x)), saveItems.join(' | '))
  check('保存菜单里有单文件网页路线', saveItems.some((x) => /wizdeck\.html/.test(x)), saveItems.join(' | '))
  check('保存菜单里有图片路线', saveItems.some((x) => /图片|images/i.test(x)), saveItems.join(' | '))
  /* 关掉这个菜单要用「真的按了一下」：这些菜单的关闭逻辑挂在 pointerdown 上，
     合成一个 click 根本不会触发它 —— 菜单会一直开着，下一轮再点它的触发器就
     变成「关闭」，量出来的全是 0。 */
  await cdp.evaluate(`(() => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); return true })()`)
  const saveClosed = await waitFor(cdp.evaluate, `!document.querySelector('.ed-split > .ed-dropdown')?.classList.contains('open')`, 3_000)
  check('保存菜单能点外面关掉', saveClosed)

  /* 我的课件：左栏底部的入口能打开对话框。 */
  await cdp.evaluate(`(() => { document.querySelector('.ed-btn-decks').click(); return true })()`)
  const decksOpen = await waitFor(cdp.evaluate, `!!document.querySelector('.ed-decks-dialog')`, 5_000)
  check('「我的课件」能打开', decksOpen)
  await cdp.evaluate(`(() => { const d = document.querySelector('.ed-decks-dialog'); d.close(); d.remove(); return true })()`)

  /* ————— 6. 没有报错 ————— */
  const errors = cdp.consoleErrors || []
  check('控制台没有报错', errors.length === 0, errors.slice(0, 3).join(' | '))

  /* ————— 6. 窄一点的窗口也不能塌 ————— */
  console.log('\n1280 宽下画布仍然够用\n')
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false })
  await new Promise((r) => setTimeout(r, 400))
  const narrow = await cdp.evaluate(`(() => {
    const r = document.querySelector('.ed-canvas-wrap').getBoundingClientRect()
    const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth
    return { w: Math.round(r.width), overflow }
  })()`)
  check('1280 宽下画布 ≥ 480px', narrow.w >= 480, `${narrow.w}px`)
  check('1280 宽下没有横向溢出', narrow.overflow <= 1, `overflow=${narrow.overflow}`)

  /* ————— 7. 手机档：折叠后的菜单里，二级下拉不能浮到列表上 ————— */
  /* 折叠到手机档时，「重做 / 帮助」会被搬进 ⋯ 菜单，导出的四条路线则跟着
     「保存」那份列表一起进 ⋯。列表里还留着带变体的插入项（形状 ▾ 之类），
     它们自带二级下拉 —— 这个二级下拉必须**行内展开**、跟着列表走。早先它被
     顶栏那条 `position: fixed` 顶成了浮层，浮到屏幕右下，正压在菜单的行上 ——
     实测两行字叠在一起，谁也读不清。这条断言盯的就是「不重叠、在框内」。 */
  console.log('\n手机档：折叠后的菜单里的二级下拉\n')
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await new Promise((r) => setTimeout(r, 600))
  const phone = await cdp.evaluate(`(() => {
    const ds = [...document.querySelectorAll('.ed-topbar .ed-dropdown.ed-phone-only')]
    const more = ds[ds.length - 1]
    more.querySelector('.ed-btn').click()
    const m = more.querySelector('.ed-menu')
    const mr = m.getBoundingClientRect()
    const rows = [...m.querySelectorAll('.ed-btn')].map((b) => b.textContent.trim())
    // the ＋ menu keeps the insert family with variants (Shape ▾ …)
    const plus = ds[0]
    plus.querySelector('.ed-btn').click()
    const pm = plus.querySelector('.ed-menu')
    const nested = pm.querySelector('.ed-dropdown')
    if (!nested) return { err: 'no-nested-dropdown', more: { l: Math.round(mr.left), r: Math.round(mr.right) }, vw: innerWidth, rows }
    nested.querySelector('.ed-btn').click()
    const em = nested.querySelector('.ed-menu')
    const er = em.getBoundingClientRect()
    const tr = nested.querySelector('.ed-btn').getBoundingClientRect()
    const pr = pm.getBoundingClientRect()
    return {
      vw: innerWidth,
      more: { l: Math.round(mr.left), r: Math.round(mr.right) },
      rows,
      hasPdf: rows.some((x) => /PDF/.test(x)),
      hasPptx: rows.some((x) => /PowerPoint/.test(x)),
      hasHtml: rows.some((x) => /wizdeck\.html/.test(x)),
      hasImages: rows.some((x) => /图片|images/i.test(x)),
      ex: { l: Math.round(er.left), r: Math.round(er.right), t: Math.round(er.top) },
      plus: { l: Math.round(pr.left), r: Math.round(pr.right) },
      triggerBottom: Math.round(tr.bottom),
      pos: getComputedStyle(em).position,
    }
  })()`)
  check('手机档 ⋯ 菜单整个在屏内', phone.more && phone.more.l >= 0 && phone.more.r <= phone.vw,
    JSON.stringify(phone.more))
  check('手机档 ⋯ 里仍能走完导出的四条路线（PowerPoint / PDF / 单文件 / 图片）',
    phone.hasPptx && phone.hasPdf && phone.hasHtml && phone.hasImages,
    JSON.stringify({ pptx: phone.hasPptx, pdf: phone.hasPdf, html: phone.hasHtml, images: phone.hasImages }))
  check('二级下拉是行内展开的，不是浮层', phone.pos === 'static', phone.pos)
  check('二级下拉不与菜单的行重叠（起点在触发行之下）',
    phone.ex && phone.ex.t >= phone.triggerBottom, `menu.top=${phone.ex?.t} trigger.bottom=${phone.triggerBottom}`)
  check('二级下拉落在菜单的框内',
    phone.ex && phone.plus && phone.ex.l >= phone.plus.l - 1 && phone.ex.r <= phone.plus.r + 1,
    `menu ${phone.ex?.l}..${phone.ex?.r} vs list ${phone.plus?.l}..${phone.plus?.r}`)
} catch (e) {
  failures.push(String(e?.message || e))
  console.log('  ✗ ' + String(e?.message || e))
} finally {
  for (const fn of cleanups.reverse()) { try { await fn() } catch { /* ignore */ } }
}

console.log(`\n${pass} 通过 / ${failures.length} 失败`)
if (failures.length) {
  console.log('\n失败项：')
  for (const f of failures) console.log('  - ' + f)
  process.exit(1)
}
process.exit(0)
