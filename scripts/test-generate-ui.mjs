#!/usr/bin/env node
/* ============================================================================
   scripts/test-generate-ui.mjs — 真点一次「材料 → 大纲 → 原生 PPT → 可编辑」
   ----------------------------------------------------------------------------
   test-generate.mjs 测的是接口：给什么、回什么。这一套测的是**人点下去的那
   一刻**：

     · 输入材料 → 点「生成大纲」→ 真的出现可编辑的大纲（页型、标题、要点都在）
     · 改一页的标题 → 点「生成原生 PPT」→ 起始屏关掉、稿子进了编辑器
     · 稿子已经是完整文档，two-col 是并排的两栏、table/图是真元素
     · 编辑器 toast 说得出「原生 PPT 已生成」
     · 服务端真的多了一份课件（列表里能看见）
     · 上游额度用尽 → 界面给一句中文的「怎么办」，没有上游英文原文，按钮还能再按
     · 控制台没有报错

   自足：自己起假上游、自己起后端、自己开无头 Chrome、自己收摊。
   用法：node scripts/test-generate-ui.mjs
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'
import { startServer, api, ROOT } from './lib/server.mjs'
import { startFakeAi } from './lib/fake-ai.mjs'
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

const MATERIAL = '第三季度复盘：交付周期从 6 周压到 4 周；次月留存 55%→61%；单位成本 100→82。' +
  '做法是把排期流程固化成模板，减少临时插单。团队规模没有变化，靠的是流程而不是加人。'.repeat(3)

const cleanups = []
try {
  const ai = await startFakeAi()
  /* 故意不配 WIZDECK_AI_*：这一套从「网页里第一次配置模型」开始。 */
  const srv = await startServer()
  cleanups.push(() => ai.stop(), () => srv.stop())
  console.log(`  后端 ${srv.url} · 假上游 ${ai.url}`)

  const cdp = await launchCdp({ width: 1600, height: 1000 })
  cleanups.push(async () => cdp.close())
  console.log(`  Chrome ${cdp.chromePath}`)

  const openStart = async () => {
    await cdp.navigate(`${srv.url}/`)
    const ready = await waitFor(cdp.evaluate, `!!document.querySelector('.wd-gen-go')`, 30_000)
    if (!ready) throw new Error('首屏没出来（.wd-gen-go 不存在）')
  }

  /* ── 0. 网页里配置模型 ──────────────────────────────────────────────── */
  console.log('\n— 未配置模型，从网页里配置 —')
  await openStart()
  const before = await cdp.evaluate(`(() => ({
    warn: (document.querySelector('.wd-gen-ai.is-warn') || {}).textContent || '',
    hasConfig: !!document.querySelector('.wd-gen-config'),
    generateDisabled: !!document.querySelector('.wd-gen-go')?.disabled,
  }))()`)
  check('未配置时首屏给出警告和「配置模型」入口',
    /还没有配置模型/.test(before.warn) && before.hasConfig && before.generateDisabled,
    JSON.stringify(before))

  await cdp.evaluate(`(() => { document.querySelector('.wd-gen-config').click(); return true })()`)
  const cfgOpen = await waitFor(cdp.evaluate, `!!document.querySelector('.ed-aisettings')`, 10_000)
  check('点「配置模型」打开网页配置框', cfgOpen)
  await cdp.evaluate(`(() => {
    const set = (sel, v) => { const el = document.querySelector(sel); if (el) el.value = v; };
    set('.ai-base', ${JSON.stringify(ai.url)});
    set('.ai-model', 'mock-model');
    set('.ai-key', 'sk-ui-fixture');
    document.querySelector('.ai-save').click();
    return true;
  })()`)
  const configured = await waitFor(cdp.evaluate, `!document.querySelector('.ed-aisettings')
    && /mock-model/.test((document.querySelector('.wd-gen-ai b') || {}).textContent || '')
    && !document.querySelector('.wd-gen-go')?.disabled`, 20_000)
  check('保存后表单刷新为已配置、生成按钮可用', configured)
  const keyLeaked = await cdp.evaluate(`(() => {
    const key = 'sk-ui-fixture';
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (String(k).includes(key) || String(localStorage.getItem(k)).includes(key)) return true;
    }
    return (document.documentElement.innerHTML || '').includes(key);
  })()`)
  check('密钥没有留在 localStorage / 页面 DOM 里', keyLeaked === false)

  /* ── 1. 材料 → 大纲 ─────────────────────────────────────────────────── */
  console.log('\n— 输入材料，点「生成大纲」—')
  await openStart()
  const filled = await cdp.evaluate(`(() => {
    const set = (sel, v) => { const el = document.querySelector(sel); if (!el) return false; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); return true };
    return {
      material: set('.gen-material', ${JSON.stringify(MATERIAL)}),
      audience: set('.gen-audience', '管理层'),
      pages: set('.gen-pages', '9'),
    };
  })()`)
  check('首屏的表单填得上（材料 / 听众 / 页数）', filled.material && filled.audience && filled.pages, JSON.stringify(filled))
  await cdp.evaluate(`(() => { document.querySelector('.wd-gen-go').click(); return true })()`)

  /* ★ 同一套卡片，边写边填。点下去的那一屏就该是**最终那套版式**（空的、禁用
     的），不是另一套只读页卡；写完只是填值与解禁。这里钉两件事：
       1) 规划中摘要卡 / 页面结构 / 底部动作条都在场；
       2) 页卡是「添」进列表的，不是整屏重画 —— 重画会让已经在场的节点脱开
          （isConnected 变 false），用户滚到的位置也会被抹掉。 */
  const planningUp = await waitFor(cdp.evaluate, `!!document.querySelector('.wd-outline.is-planning')`, 20_000)
  check('点下去就是最终那套版式（不是另一屏只读预览）', planningUp)
  const planningShape = await cdp.evaluate(`(() => {
    const sum = document.querySelector('.wd-card .gen-summary');
    return {
      summary: !!sum,
      summaryLocked: !!sum?.disabled,
      struct: !!document.querySelector('.wd-outline-structhead'),
      retry: !!document.querySelector('.wd-outline-foot .wd-gen-back'),
      buildHidden: !!document.querySelector('.wd-gen-build')?.hidden,
      cards: document.querySelectorAll('.wd-card').length,
    };
  })()`)
  check('规划中卡片与动作条都在场（摘要禁用、「确认生成」先藏起来）',
    planningShape.summary && planningShape.summaryLocked && planningShape.struct
    && planningShape.retry && planningShape.buildHidden && planningShape.cards >= 2,
    JSON.stringify(planningShape))
  /* 钉住这一屏的那个节点：流式与写完都只能在它身上填内容。整屏重建会让它
     isConnected 变 false（用户的滚动位置也随之丢掉）—— 那正是这次要消灭的。
     不去抓「某一行的只读态」：本地假上游可能一口气全到，那一瞬间不可观察。 */
  await cdp.evaluate(`(() => { window.__shell = document.querySelector('.wd-outline'); return !!window.__shell })()`)

  /* ★ 等的是**可编辑**的大纲，不是「有 .wd-outline 这个容器」。
     规划阶段流式出来的那几页也是 .wd-outline-row（带 .is-live，只读预览）——
     等错了信号就会在流到一半时把预览行当成可编辑行来读，直接崩。 */
  const outlineUp = await waitFor(cdp.evaluate, `!!document.querySelector('.wd-outline-row:not(.is-live)')`, 60_000)
  check('点「生成大纲」之后出现了可编辑大纲', outlineUp)
  const unlocked = await cdp.evaluate(`(() => ({
    planning: !!document.querySelector('.wd-outline.is-planning'),
    summaryLocked: !!document.querySelector('.wd-card .gen-summary')?.disabled,
    liveLeft: document.querySelectorAll('.wd-outline-row.is-live').length,
    buildShown: !document.querySelector('.wd-gen-build')?.hidden,
    addShown: !document.querySelector('.wd-outline-add')?.hidden,
    shellSurvived: !!window.__shell && window.__shell.isConnected === true,
    rowsInShell: document.querySelectorAll('.wd-outline-row').length,
  }))()`)
  check('写完只是填值与解禁：规划态消失，摘要与加页可用',
    !unlocked.planning && !unlocked.summaryLocked && unlocked.liveLeft === 0
    && unlocked.buildShown && unlocked.addShown, JSON.stringify(unlocked))
  check('写完没有重建整屏（还是点下去那一屏的那个节点）',
    unlocked.shellSurvived && unlocked.rowsInShell >= 4, JSON.stringify(unlocked))
  const outline = await cdp.evaluate(`(() => {
    const rows = [...document.querySelectorAll('.wd-outline-row:not(.is-live)')].map((r) => ({
      kind: (r.querySelector('.ol-kind') || {}).value || '',
      title: (r.querySelector('.ol-title') || {}).value || '',
      points: ((r.querySelector('.ol-points') || {}).value || '').trim(),
    }));
    return {
      rows,
      summary: (document.querySelector('.gen-summary') || {}).value || '',
      keyPoints: [...document.querySelectorAll('.wd-outline-key li')].map((li) => li.textContent),
    };
  })()`)
  check('大纲不止一页', outline.rows.length >= 4, `${outline.rows.length} 页`)
  check('第一页是封面（结构由服务端补齐）', outline.rows[0] && outline.rows[0].kind === 'cover', outline.rows[0] && outline.rows[0].kind)
  check('每页都有标题', outline.rows.every((r) => r.title), JSON.stringify(outline.rows.map((r) => r.title)))
  check('摘要回填进了编辑器', outline.summary.length > 40, outline.summary.slice(0, 40))
  check('关键结论列出来了', outline.keyPoints.length >= 1, JSON.stringify(outline.keyPoints))

  /* 大纲段的新骨架：卡片分组 + 页卡 + 吸底操作条。
     「哪些能改」和「哪些是模型说的」必须分得开 —— 所以摘要、关键结论、规划
     建议各是一张卡，页面结构是另一块。 */
  const cards = await cdp.evaluate(`(() => ({
    cards: document.querySelectorAll('.wd-card').length,
    hasSummary: !!document.querySelector('.wd-card .gen-summary'),
    counter: (document.querySelector('[data-count="summary"]') || {}).textContent || '',
    key: document.querySelectorAll('.wd-outline-key li').length,
    plan: !!document.querySelector('.wd-card-plan'),
    planBadge: (document.querySelector('.wd-card-badge') || {}).textContent || '',
    struct: (document.querySelector('.wd-outline-structtitle') || {}).textContent || '',
    pill: (document.querySelector('.wd-outline-pill') || {}).textContent || '',
    addBtn: !!document.querySelector('.wd-outline-add'),
    thumbs: document.querySelectorAll('.wd-outline-thumb').length,
    tips: document.querySelectorAll('.wd-outline-tip').length,
    kinds: document.querySelectorAll('.ol-kindwrap').length,
    notes: document.querySelectorAll('.wd-outline-row .ol-note').length,
    foot: !!document.querySelector('.wd-outline-foot'),
    footButtons: document.querySelectorAll('.wd-outline-foot button').length,
    rows: document.querySelectorAll('.wd-outline-row').length,
  }))()`)
  check('大纲段分成卡片（摘要 / 关键结论 / 规划建议）', cards.cards >= 3, `${cards.cards} 张卡`)
  check('摘要在自己的卡里，还带字数计数', cards.hasSummary && /\d+\s*\/\s*500/.test(cards.counter), cards.counter)
  check('关键结论是卡片里的一个列表', cards.key >= 1, `${cards.key} 条`)
  check('AI 规划建议是可折叠的卡，徽标写明是谁生成的',
    cards.plan && /生成/.test(cards.planBadge), cards.planBadge)
  check('页面结构有自己的标题和页数', cards.struct === '页面结构' && /\d+\s*页/.test(cards.pill), `${cards.struct} / ${cards.pill}`)
  check('能加页面', cards.addBtn)
  check('每一页都有页型线稿和一条小贴士',
    cards.thumbs === cards.rows && cards.tips === cards.rows, `${cards.thumbs} 线稿 / ${cards.tips} 贴士 / ${cards.rows} 页`)
  check('每一页都有带图标的页型下拉和演讲备注',
    cards.kinds === cards.rows && cards.notes === cards.rows, `${cards.kinds} 下拉 / ${cards.notes} 备注 / ${cards.rows} 页`)
  check('底部是常驻的操作条（重新生成 + 生成 PPT）',
    cards.foot && cards.footButtons === 2, `${cards.footButtons} 个按钮`)

  /* 页型下拉的「重影」：胶囊自己有边框，下拉自己还有一条聚焦光晕，
     两个蓝框套在一起、中间夹一段白 —— 看着像控件被画了两遍。
     聚焦指示应该只有胶囊那一圈。
     聚焦方式用**键盘 Tab**：无头里 element.focus() 不会让 :focus 生效
     （量到的「没有光晕」是假的，那正是这个 bug 最初被漏掉的原因）；
     真鼠标点击又会把原生下拉的弹层留在屏幕上，那是个嵌套消息循环，
     会把渲染进程卡住 —— 后面的 Page.navigate 就永远等不到 load。 */
  const kindTitle = await cdp.evaluate(`(() => {
    const r = document.querySelector('.wd-outline-row .ol-title').getBoundingClientRect();
    return { x: r.x + 5, y: r.y + r.height / 2 };
  })()`)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: kindTitle.x, y: kindTitle.y, button: 'left', clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: kindTitle.x, y: kindTitle.y, button: 'left', clickCount: 1 })
  await new Promise((r) => setTimeout(r, 250))
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
  await new Promise((r) => setTimeout(r, 250))
  const focus = await cdp.evaluate(`(() => {
    const wrap = document.querySelector('.wd-outline-row .ol-kindwrap');
    const sel = wrap.querySelector('.ol-kind');
    return {
      focused: sel.matches(':focus'),
      selShadow: getComputedStyle(sel).boxShadow,
      wrapShadow: getComputedStyle(wrap).boxShadow,
      carets: document.querySelectorAll('.ol-kindwrap .ol-caret').length,
      caretsInRows: document.querySelectorAll('.wd-outline-row').length,
    };
  })()`)
  check('页型下拉真的被聚焦了（这一条不许空过）', focus.focused)
  check('页型下拉聚焦时只有一圈指示（下拉自己不画第二圈）',
    focus.selShadow === 'none' && focus.wrapShadow !== 'none',
    `下拉 ${focus.selShadow} / 胶囊 ${focus.wrapShadow}`)
  check('页型下拉的箭头是自己画的（不是系统那个）',
    focus.carets === focus.caretsInRows, `${focus.carets} 个箭头 / ${focus.caretsInRows} 页`)

  /* ── 2. 改一页标题，再生成原生 PPT ──────────────────────────────────── */
  console.log('\n— 改一页的标题，点「生成原生 PPT」—')
  const edited = await cdp.evaluate(`(() => {
    const rows = [...document.querySelectorAll('.wd-outline-row')];
    const idx = rows.findIndex((r, i) => i > 0 && r.querySelector('.ol-kind').value === 'bullets');
    if (idx < 0) return null;
    const input = rows[idx].querySelector('.ol-title');
    input.value = '用户改过的标题';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input.value;
  })()`)
  check('能直接改大纲里的标题', edited === '用户改过的标题', String(edited))
  const buildLabel = await cdp.evaluate(`(document.querySelector('.wd-gen-build') || {}).textContent || ''`)
  check('动作写的是「生成 PPT」', /生成\s*PPT/.test(buildLabel), buildLabel)

  await cdp.evaluate(`(() => { document.querySelector('.wd-gen-build').click(); return true })()`)
  /* 生成完成后：稿子落在中间的画布上，左栏就地给出**成稿简报**（页 / 字 /
     分钟 / 模型）。这两件事一起说明「生成 → 接着改」是一条路，不是两次跳转。 */
  const built = await waitFor(cdp.evaluate, `(() => {
    const d = window.wizdeck && window.wizdeck.doc
    const done = !!document.querySelector('.wd-done')
    return !!(d && (d.slides || []).length > 0 && done)
  })()`, 120_000)
  check('生成之后稿子进了画布，左栏也给出了成稿简报', built, '稿子没进画布，或左栏还停在大纲')
  /* 概况数字以前住在「页面管理」那一栏里。那一栏没了，数字跟着稿子走到了
     成稿简报 —— 它得是从**画布上这份真的稿子**算出来的。 */
  const done = await cdp.evaluate(`(() => ({
    stats: [...document.querySelectorAll('.wd-done-stat')].map((s) => ({
      n: (s.querySelector('b') || {}).textContent || '',
      label: (s.querySelector('span') || {}).textContent || '',
    })),
    meta: (document.querySelector('.wd-done-meta') || {}).textContent || '',
    title: (document.querySelector('.wd-done-title') || {}).textContent || '',
    back: !!document.querySelector('.wd-done-outline'),
  }))()`)
  check('成稿简报给了页 / 字 / 分钟',
    done.stats.length === 3 && done.stats.every((s) => s.n && s.label),
    JSON.stringify(done.stats))
  check('成稿简报写着用的是哪个模型', /模型/.test(done.meta), done.meta)
  check('成稿简报里能回到大纲继续改', done.back)
  const toast = await cdp.evaluate(`(document.querySelector('.ed-toast') || {}).textContent || ''`)
  check('编辑器确认生成了原生 PPT', /原生\s*PPT/.test(toast), toast)
  const stage2 = ai.calls.map((c) => c.user).join('\n')
  check('改过的标题真的进了第 2 阶段请求', stage2.includes('用户改过的标题'))

  const doc = await cdp.evaluate(`(() => {
    const d = window.wizdeck && window.wizdeck.doc;
    if (!d) return null;
    const slides = d.slides || [];
    const els = slides.flatMap((s) => s.elements || []);
    return {
      slides: slides.length,
      tables: els.filter((e) => e.type === 'table').length,
      charts: els.filter((e) => e.type === 'chart').length,
      compact: d.compact === true,
      title: d.title,
    };
  })()`)
  check('稿子进了编辑器（window.wizdeck.doc 有页）', !!(doc && doc.slides > 0), JSON.stringify(doc))
  check('编辑器拿到的是完整文档（已经过原生 PPT 回读）', !!(doc && doc.compact === false), JSON.stringify(doc))
  check('表格是真表格元素（不是图片）', !!(doc && doc.tables >= 1), JSON.stringify(doc))
  check('图表是真图表元素', !!(doc && doc.charts >= 1), JSON.stringify(doc))

  /* 主线是 ppt-master 逐页设计：页面由模型写的 SVG 量出来，所以要看的是
     「元素有真实坐标、表格图表是真对象」，而不是模板路线那种 layout 槽位。
     找的是用户刚改过标题的那一页 —— 它一定在稿子里。 */
  const editedPage = await cdp.evaluate(`(() => {
    const d = window.wizdeck && window.wizdeck.doc;
    if (!d) return null;
    const s = (d.slides || []).find((sl) => (sl.elements || []).some((e) => String(e.html || '').includes('用户改过的标题')));
    if (!s) return { found: false, titles: (d.slides || []).map((sl) => (sl.elements || []).map((e) => String(e.html || '')).join('|')).slice(0, 12) };
    const els = (s.elements || []).filter((e) => e.type === 'text');
    return {
      found: true,
      count: els.length,
      positioned: els.every((e) => ['x', 'y', 'w', 'h'].every((p) => Number.isFinite(e[p]))),
    };
  })()`)
  check('改过标题的那一页进了编辑器', !!(editedPage && editedPage.found), JSON.stringify(editedPage))
  check('页面上是模型写的版面（有真实坐标的可编辑元素）',
    !!(editedPage && editedPage.count >= 1 && editedPage.positioned), JSON.stringify(editedPage))

  /* ── 3. 服务端真的有一份课件 ────────────────────────────────────────── */
  console.log('\n— 服务端落库 —')
  const list = await api(srv.url, '/decks')
  check('后端列表里有刚生成的课件', list.json.total === 1 && list.json.items[0].slides === doc.slides, JSON.stringify(list.json.items))

  /* ── 4. 上游额度用尽：说人话，按钮还能再按 ─────────────────────────── */
  console.log('\n— 上游额度用尽（403 + 一整段英文 JSON）—')
  ai.setMode('quota')
  await openStart()
  await cdp.evaluate(`(() => {
    const el = document.querySelector('.gen-material');
    el.value = '再试一次，这次上游会拒绝';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.wd-gen-go').click();
    return true;
  })()`)
  const errReady = await waitFor(
    cdp.evaluate,
    `(document.querySelector('.ed-generr')||{}).textContent && document.querySelector('.ed-generr').textContent.trim().length > 0`,
    30_000,
  )
  const errUi = await cdp.evaluate(`(() => {
    const b = document.querySelector('.wd-gen-go');
    return { text: (document.querySelector('.ed-generr') || {}).textContent || '', disabled: b ? b.disabled : null, label: b ? b.textContent : '' };
  })()`)
  check('这次确实失败了（界面上给出了原因）', errReady && errUi.text.trim().length > 0, JSON.stringify(errUi))
  check('那句话说的是额度', /额度/.test(errUi.text), errUi.text)
  check('界面里没有上游英文原文', !/quota exhausted|billing/i.test(errUi.text), errUi.text)
  check('界面里没有那段 JSON', !/request_id|\{"error"/.test(errUi.text), errUi.text)
  check('失败之后按钮又能按了', errUi.disabled === false, JSON.stringify(errUi))
  ai.setMode('ok')

  /* ── 5. 控制台 ──────────────────────────────────────────────────────── */
  console.log('\n  控制台错误：' + cdp.consoleErrors.length + (cdp.consoleErrors.length ? `\n    ${cdp.consoleErrors.join('\n    ')}` : ''))
  check('控制台没有报错', cdp.consoleErrors.length === 0, cdp.consoleErrors.slice(0, 3).join(' | '))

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
