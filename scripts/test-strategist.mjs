#!/usr/bin/env node
/* ============================================================================
   scripts/test-strategist.mjs — 规划阶段回归：产物要过**上游自己的**校验器
   ----------------------------------------------------------------------------
   这一轮把「整条生成链交给 ppt-master」，第 1 阶段就换成上游的 Strategist：
   材料 → 沟通契约 + 页面 roster → design_spec.md + spec_lock.md（上游语法）。

   这套回归盯的正是「交给上游」是否真的成立：

     1. **上游语法**：我们渲染的 design_spec.md / spec_lock.md 能通过**上游自己的**
        schema 校验（按上游的 JSON schema 驱动，不是自己写一套镜像规则）。
     2. **上游权威校验器**：`project_manager.py validate` 退出码 0
        （它查的是我们没写的那一层：沟通追溯、章节顺序、锁与 spec 的一致性）。
     3. **上游投影器**：`project_manager.py page-context` 能从这两份产物切出
        结构化页 brief —— 这是第 2 阶段要喂给执行者的东西。
     4. **越界即拒**：颜色 / 字号不在宿主给定的锚点里 → 规划阶段就报错，
        而不是让模型自己编一个 HEX 混过去。
     5. **数据撑不起就降级**：表格列行不够 → 降级成要点页，内容不丢。

   没有 Python 时**跳过**第 2、3 项（上游 CLI 是 Python 写的），其余照跑。
   用法：node scripts/test-strategist.mjs
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { ROOT } from './lib/server.mjs'
import { buildContract } from '../server/core/theme.mjs'
import { THEMES } from '../server/core/build-deck.mjs'
import {
  parsePlan, buildArtifacts, planToOutline, applyOutlineEdits, MODES, RHYTHMS,
  loadVisualizationCatalog, strategistSystemPrompt,
} from '../server/core/strategist.mjs'
import { iconNames, iconVocabulary, iconConceptTable, resolveIconName, STYLISTIC_LIBRARIES } from '../server/core/icon-catalog.mjs'
import { loadSpecSchemas, validateDesignSpec, validateSpecLock } from '../server/core/spec-schema.mjs'

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

const SIZE = { width: 1920, height: 1080 }
const work = path.join(ROOT, 'tmp', 'strategist-work')

/* 一份「模型应该给出的样子」的计划：3 页（封面 / 表格 / 收尾）。 */
function fakePlan() {
  return {
    project_name: '乘法口诀',
    communication: {
      audience: '小学三��级的学生与家长',
      communication_intent: '让学生理解乘法口诀的构成规律',
      audience_outcome: '看到任意一句口诀就能说出它对应的两个乘法算式',
      core_message: '口诀是有规律的：相邻两句的得数依次相差几',
      delivery_context: '课堂投影 + 家长课后复习',
      artifact_afterlife: '留作复习讲义',
    },
    reading_mode: 'balanced',
    mode: 'instructional',
    content_strategy: '紧贴原文：按口诀表本身的顺序讲，不重组结构',
    design_style: '清晰、克制、留白多',
    /* 图标：选一个上游风格库 + 两个真存在的名字 + 一个不存在的（须被剔掉并说明）。 */
    icon_library: 'tabler-filled',
    theme_name: '课堂讲义',
    tone: '亲切、专业',
    layout: {
      hierarchy_direction: '视觉重心在上，视线自上而下',
      composition_tendency: '一个视觉重心 + 少量陪衬',
      cross_page_continuity: '标题位置与强调色在全篇一致',
      spacing_posture: '随页面节奏变化',
      spacing_anchors: ['96px 页边距', '28px 块间距'],
    },
    pages: [
      {
        no: 1, part: '', title: '6 以内的乘法口诀', kind: 'cover', rhythm: 'anchor',
        audience_move: '从「乘法表要背」到「原来口诀有规律」',
        relationships: 'none',
        composition: '一句主视觉 + 副标题',
        core_message: '6 以内的乘法口诀是有规律的',
        content: ['给小学三年级学生的口诀课'],
        visualization: 'no-template-match',
        icons: ['clock', 'bulb', 'not-a-real-icon-name'],
      },
      {
        no: 2, part: '', title: '口诀表总览', kind: 'table', rhythm: 'dense',
        audience_move: '从「见过口诀表」到「看懂每句口诀对应哪两个数」',
        relationships: '口诀句 ↔ 乘法算式（逐行对应）',
        composition: '表格占主区，右侧一句话注解',
        core_message: '6 以内乘法共 21 句，每句对应两道乘法算式',
        content: ['左边是口诀，右边是它对应的算式'],
        visualization: 'table/record_table',
        table: {
          columns: ['口诀', '算式', '说明'],
          rows: [
            ['一一得一', '1×1=1', '最小的口诀'],
            ['一二的得二', '1×2=2', '每句口诀对应两道算式'],
            ['二三得六', '2×3=6', '相邻两句得数相差几'],
          ],
        },
      },
      {
        no: 3, part: '', title: '口诀里的规律', kind: 'closing', rhythm: 'anchor',
        audience_move: '从「会背」到「会用规律算新口诀」',
        relationships: '规律 ↔ 后续口诀（同一套算法）',
        composition: '一句落点 + 一个提醒',
        core_message: '相邻两句口诀的得数依次相差几',
        content: ['知道规律，口诀就不用死背'],
        visualization: 'no-template-match',
      },
    ],
  }
}

/* 宿主给模型的锚点：色板与字号阶梯（模型不选色、不选字号）。 */
function anchors() {
  const contract = buildContract({ theme: THEMES.brand, outline: [], height: SIZE.height })
  const r = contract.roles
  return {
    colors: contract.colors,
    sizes: contract.sizes,
    colorRoles: {
      background: r.field,
      secondary_background: r.surface,
      primary: r.dominant,
      accent: r.accent,
      secondary_accent: r.accent2,
      body_text: r.ink,
      secondary_text: r.muted,
      divider: r.border,
    },
    paletteLine: `本次课件的色板（只能用这些）：${contract.colors.join(' ')}`,
    scaleLine: `字号阶梯（只能用这几档）：${contract.sizes.join(' / ')} px`,
  }
}

try {
  const a = anchors()
  const ctx = {
    anchors: a, pages: 3, size: SIZE, format: 'banner', root: ROOT,
    language: 'zh-Hans', date: '2026-11-02', catalog: loadVisualizationCatalog(ROOT),
  }

  /* ── 1. 计划解析 ──────────────────────────────────────────────────── */
  console.log('\n— 规划阶段：模型的计划 → 规整 —')
  const parsed = parsePlan(fakePlan(), ctx)
  check('计划解析通过', parsed.ok, parsed.errors.join(' / '))
  check('沟通契约六问都在', ['audience', 'communication_intent', 'audience_outcome', 'core_message', 'delivery_context', 'artifact_afterlife']
    .every((k) => parsed.plan.communication[k]))
  check('叙事模式取自上游词表', MODES.includes(parsed.plan.mode), parsed.plan.mode)
  check('每页都有节奏标签', parsed.plan.pages.every((p) => RHYTHMS.includes(p.rhythm)))
  check('每页都有 Audience move', parsed.plan.pages.every((p) => p.audience_move))
  check('每页都有 Relationships', parsed.plan.pages.every((p) => p.relationships))
  check('表格数据被保留', !!(parsed.plan.pages[1] && parsed.plan.pages[1].table && parsed.plan.pages[1].table.rows.length === 3))

  /* ── 2. 上游语法产物 ──────────────────────────────────────────────── */
  console.log('\n— 产物：上游语法的 design_spec.md / spec_lock.md —')
  const art = buildArtifacts(parsed.plan, ctx)
  check('按上游 schema 校验通过', art.ok, art.errors.join(' / '))
  check('design_spec.md 带上游标记', art.designSpec.includes('ppt-master-schema: design-spec/v1'))
  check('spec_lock.md 带上游标记', art.specLock.includes('ppt-master-schema: spec-lock/v1'))
  check('design_spec 里有完整的 §IX roster', /## IX\. Content Outline/.test(art.designSpec) && /#### Slide 01/.test(art.designSpec))
  check('每页都写了 Audience move / Relationships',
    (art.designSpec.match(/Audience move/g) || []).length === 3 && (art.designSpec.match(/Relationships/g) || []).length === 3)
  check('锁里有每页节奏行', (art.specLock.match(/- P\d\d: (anchor|dense|breathing)/g) || []).length === 3)
  check('锁里有沟通段（上游的沟通追溯靠它）', /^## communication$/m.test(art.specLock))
  check('锁里有页面可视化引用', /^## page_visualizations$/m.test(art.specLock) && /- P02: table\/record_table/.test(art.specLock))
  /* 图标：库与清单进锁，§VI 有逐图标的场景行，库里没有的名字在规划期就被剔掉。 */
  check('锁里的图标库是选定的那一个', /^- library: tabler-filled$/m.test(art.specLock), art.specLock.split(/\r?\n/).filter((l) => /^(## |- library|- inventory)/.test(l)).join(' | '))
  check('锁里的图标清单只含库里真存在的名字',
    /- inventory: clock, bulb/.test(art.specLock) && !/not-a-real-icon-name/.test(art.specLock))
  check('§VI 列出每个图标的用途行', /`tabler-filled\/clock`/.test(art.designSpec) && /`tabler-filled\/bulb`/.test(art.designSpec))
  check('越界的图标名被说出来（不静默改）',
    (parsed.warnings || []).some((w) => /不在 tabler-filled 库里/.test(w)), (parsed.warnings || []).join(' / '))
  check('禁用项用的是上游技术基线', /## forbidden/.test(art.specLock) && /foreignObject/.test(art.specLock))

  /* ★ 图标库与图标名**互相矛盾**时的自愈（实测踩到：模型照抄骨架里的
     tabler-filled，却写了 tabler-outline 才有的 target/chart-bar/trending-up，
     十页的图标几乎被剔光 —— 上游 README 明说四个库的图标名不可互换）。
     这里断言：库按「真能装下这些名字」校准，近名回退得回来，
     且被剔的名字仍然会说出来（不静默）。 */
  {
    const mixed = fakePlan()
    mixed.icon_library = 'tabler-filled'
    /* 名字顺序有讲究：规划期每页只留前 4 个图标名（上游 §VI 的上限），
       所以这四个位置要分别覆盖：跨库名、近名、抽象词、真幻觉名。 */
    mixed.pages[0].icons = ['lightbulb', 'target', 'chart-bar', 'not-a-real-icon-name']
    const r = parsePlan(mixed, ctx)
    check('★ 库与名字矛盾时按名字自洽的库校准（不再死守 tabler-filled）',
      r.plan.icon_library !== 'tabler-filled'
      && iconNames(ROOT, r.plan.icon_library).size > 0, `库=${r.plan.icon_library}`)
    check('★ 校准后图标保住了（不再是空清单）',
      (r.plan.icon_inventory || []).length >= 3, JSON.stringify(r.plan.icon_inventory))
    check('★ 近名回退：库里没有 lightbulb 时改成同库的 bulb',
      resolveIconName(ROOT, 'tabler-outline', 'lightbulb')?.name === 'bulb',
      JSON.stringify(resolveIconName(ROOT, 'tabler-outline', 'lightbulb')))
    check('★ 近名回退：单数 → 复数（column → columns）',
      resolveIconName(ROOT, 'tabler-outline', 'column')?.name === 'columns',
      JSON.stringify(resolveIconName(ROOT, 'tabler-outline', 'column')))
    /* ★ 抽象词 → 库内真名（用户截图里被剔掉的就是 multiply/row/grid）。
       上游 README 的硬规矩是「按能画出来的东西找图标，不按抽象概念找」——
       所以这些词在四个库里**都不存在**（实测逐个核过）。但它们不是幻觉：
       模型想画的东西是有的（乘号、一行、网格），只是叫法不对。
       所以宿主把它们落到同库里真有的可画对象上，而不是剔掉。 */
    check('★ 抽象词 multiply 被救回（落到库里的 ×）',
      resolveIconName(ROOT, 'tabler-outline', 'multiply')?.name === 'x',
      JSON.stringify(resolveIconName(ROOT, 'tabler-outline', 'multiply')))
    check('★ 抽象词 row 被救回（落到库里的行图标）',
      resolveIconName(ROOT, 'tabler-outline', 'row')?.name === 'layout-rows',
      JSON.stringify(resolveIconName(ROOT, 'tabler-outline', 'row')))
    check('★ 抽象词 grid 被救回（落到库里的网格图标）',
      resolveIconName(ROOT, 'tabler-outline', 'grid')?.name === 'layout-grid',
      JSON.stringify(resolveIconName(ROOT, 'tabler-outline', 'grid')))
    check('★ 抽象词在**每一个**库都救得回（不是只在一个库能用）',
      STYLISTIC_LIBRARIES.every((lib) => ['multiply', 'row', 'grid']
        .every((n) => !!resolveIconName(ROOT, lib, n))),
      STYLISTIC_LIBRARIES.map((lib) => `${lib}:${['multiply', 'row', 'grid']
        .map((n) => resolveIconName(ROOT, lib, n)?.name || 'NONE').join('/')}`).join(' '))
    check('★ 救回来的名字真的在库里（逐个核）',
      STYLISTIC_LIBRARIES.every((lib) => ['multiply', 'row', 'grid']
        .every((n) => {
          const h = resolveIconName(ROOT, lib, n)
          return h && iconNames(ROOT, lib).has(h.name)
        })))
    check('★ 真的没有的名字仍被剔掉并说明（概念翻译不是万能挡箭牌）',
      (r.plan.icon_inventory || []).includes('not-a-real-icon-name') === false
      && (r.warnings || []).some((w) => /not-a-real-icon-name/.test(w)),
      (r.warnings || []).join(' / '))
    check('★ 校准这件事本身要说出来（不静默换库）',
      (r.warnings || []).some((w) => /图标库已从/.test(w)), (r.warnings || []).join(' / '))
  }

  /* ★ 规划期端到端：抽象词图标名**不再被剔掉**。
     用户截图里被剔的 8 条就是这一类（`multiply` / `row` / `grid` 之类）——
     它们不是幻觉，是模型想画的东西，只是上游的库用「可画对象」命名。 */
  {
    const withConcepts = fakePlan()
    withConcepts.icon_library = 'tabler-filled'
    withConcepts.pages[0].icons = ['multiply', 'row', 'grid']
    const r = parsePlan(withConcepts, ctx)
    const inv = r.plan.icon_inventory || []
    check('★★ 规划期：抽象词图标全部保住（不再被剔）',
      inv.length === 3, JSON.stringify(inv))
    check('★★ 规划期：保住的都换成了库里的真名',
      inv.every((n) => iconNames(ROOT, r.plan.icon_library).has(n)),
      `${r.plan.icon_library}: ${inv.join('、')}`)
    check('★★ 规划期：换了名字要说出来（不静默）',
      (r.warnings || []).some((w) => /图标/.test(w) && /真实名字|改了/.test(w)),
      (r.warnings || []).join(' / '))
    check('★★ 规划期：不再出现「这些图标名不在库里，已剔掉」',
      !(r.warnings || []).some((w) => /已剔掉/.test(w)),
      (r.warnings || []).join(' / '))
  }

  /* ★ 提示词自洽：它教给模型的图标名，必须真的在它指的那个库里。
     （原来的提示词给的例子是 tabler-outline 的名字，骨架却写着 tabler-filled
      —— 模型照抄两份，于是十页的图标全被剔掉。） */
  {
    const vocab = iconVocabulary(ROOT, 12)
    const prompt = strategistSystemPrompt({
      anchors: a,
      iconLibraries: vocab.map((v) => ({ lib: v.lib, count: v.count })),
      iconVocabulary: vocab,
    })
    const bad = []
    for (const v of vocab) {
      const pool = iconNames(ROOT, v.lib)
      for (const n of v.sample) if (!pool.has(n)) bad.push(`${v.lib}/${n}`)
    }
    check('★ 提示词给的每个图标名都真实存在（逐个核库）', bad.length === 0, bad.join('、'))
    check('★ 提示词给每个库都附了真实词汇表',
      vocab.length >= 3 && vocab.every((v) => v.sample.length >= 5),
      JSON.stringify(vocab.map((v) => `${v.lib}:${v.sample.length}`)))
    const skel = /"icon_library":\s*"([^"]+)"/.exec(prompt)
    const ex = /"icons":\s*\["([^"]+)"\]/.exec(prompt)
    check('★ 骨架里的库与示例图标名同库（提示词不自相矛盾）',
      !!skel && !!ex && iconNames(ROOT, skel[1]).has(ex[1]),
      `${skel && skel[1]} / ${ex && ex[1]}`)
  }

  /* ★ 提示词带「抽象词 → 本库真名」对照表。
     上游的图标库存的是**能画出来的东西**，`multiply`/`row`/`grid` 这些抽象词
     四个库里都不存在（实测逐个核过）。模型照着这张表写，第一次就写对 ——
     不用宿主事后替它换画法（换了画法，语义只能近似）。 */
  {
    const concepts = iconConceptTable(ROOT)
    const prompt = strategistSystemPrompt({
      anchors: a,
      iconLibraries: concepts.map((v) => ({ lib: v.lib, count: iconNames(ROOT, v.lib).size })),
      iconVocabulary: iconVocabulary(ROOT, 12),
      iconConcepts: concepts,
    })
    check('★ 对照表覆盖了用户点名的那三个抽象词',
      concepts.length >= 3 && concepts.every((t) => ['multiply', 'row', 'grid']
        .every((c) => t.pairs.some((p) => p.concept === c))),
      JSON.stringify(concepts.map((t) => `${t.lib}:${t.pairs.length}`)))
    check('★ 对照表里的每一个真名都真实存在（逐个核库）',
      concepts.every((t) => t.pairs.every((p) => iconNames(ROOT, t.lib).has(p.name))),
      concepts.flatMap((t) => t.pairs.filter((p) => !iconNames(ROOT, t.lib).has(p.name)).map((p) => `${t.lib}/${p.name}`)).join('、'))
    check('★ 提示词里带上了这张对照表（模型第一次就写对）',
      /multiply/.test(prompt) && /→/.test(prompt),
      prompt.split(/\r?\n/).filter((l) => /multiply/.test(l)).join(' | '))
    check('★ 提示词说明了「抽象词在库里不存在」（模型别再凭记忆写）',
      /抽象词/.test(prompt) && /根本不存在/.test(prompt))
  }

  /* 校验器本身也要能判错（否则「通过」没有意义）。 */
  const schemas = loadSpecSchemas(ROOT)
  const broken = art.designSpec.replace('- **Audience move**:', '- **audience move**:')
  const brokenRes = validateDesignSpec(broken, schemas.design)
  check('校验器会拒「Audience move 拼错」的 spec', !brokenRes.ok, brokenRes.errors.join(' / '))
  const withFill = art.designSpec.replace('## X. Speaker Notes Requirements', '## X. Speaker Notes Requirements\n\n- **Generation**: [fill]')
  check('校验器会拒残留的 [fill] 占位符', !validateDesignSpec(withFill, schemas.design).ok)
  const badLock = art.specLock.replace('- mode: flat', '- mode: sideways')
  check('校验器会拒非法枚举', !validateSpecLock(badLock, schemas.lock).ok)
  /* ★ 命中「条件」的锁：上游 schema 里 required_fields[].fields 是**数组**。
     这里原来按字符串 split，于是命中条件就抛 `split is not a function` ——
     整条规划以 500 崩掉，而不是给出一句「这份锁不合规」。 */
  const condLock = art.specLock.replace('- library: tabler-filled', '- library: tabler-outline')
  const condRes = validateSpecLock(condLock, schemas.lock)
  check('★ 命中条件的锁不会把校验器打崩（改成报不合规）',
    condRes && condRes.ok === false && Array.isArray(condRes.errors), JSON.stringify(condRes && condRes.errors))
  check('★ 缺的那个条件字段被点名', condRes.errors.some((e) => /stroke_width/.test(e)), condRes.errors.join(' / '))

  /* ── 3. 规划缺口即拒 / 死引用即改 ────────────────────────────────── */
  console.log('\n— 规划：缺口即拒，死引用即改 —')
  const noMove = fakePlan()
  delete noMove.pages[1].audience_move
  const noMoveRes = parsePlan(noMove, ctx)
  check('缺 Audience move 的计划被拒', !noMoveRes.ok && noMoveRes.errors.some((e) => e.includes('Audience move')), noMoveRes.errors.join(' / '))
  const noRel = fakePlan()
  delete noRel.pages[2].relationships
  const noRelRes = parsePlan(noRel, ctx)
  check('缺 Relationships 的计划被拒', !noRelRes.ok && noRelRes.errors.some((e) => e.includes('Relationships')), noRelRes.errors.join(' / '))
  const badRef = fakePlan()
  badRef.pages[1].visualization = 'table/not_a_real_table'
  const badRefRes = parsePlan(badRef, ctx)
  check('不在上游目录里的可视化引用被换成默认', badRefRes.plan.pages[1].visualization === 'table/record_table', badRefRes.plan.pages[1].visualization)
  check('换引用有 warning 说明', badRefRes.warnings.some((w) => w.includes('不在上游目录里')))
  check('颜色由宿主给定（模型碰不到）', badRefRes.plan.colors.background === a.colorRoles.background, badRefRes.plan.colors.background)
  check('字号由宿主给定（模型碰不到）', badRefRes.plan.typography.body === a.sizes[0], String(badRefRes.plan.typography.body))

  /* ── 4. 数据撑不起就降级 ──────────────────────────────────────────── */
  console.log('\n— 数据页：撑不起就降级 —')
  const thin = fakePlan()
  thin.pages[1].table.rows = [['一一得一', '1×1=1', '最小的口诀']]
  const thinRes = parsePlan(thin, ctx)
  check('只有 1 行的表被降级成要点页', thinRes.plan.pages[1].kind === 'bullets', thinRes.plan.pages[1].kind)
  check('降级时内容没丢', thinRes.plan.pages[1].content.length > 0)

  /* ── 5. 人大纲改动回写计划 ────────────────────────────────────────── */
  console.log('\n— 人的改动优先 —')
  const outline = planToOutline(parsed.plan)
  outline[1].title = '口诀表（改过的标题）'
  outline[1].points = ['这一行是我自己写的']
  const patched = applyOutlineEdits(parsed.plan, outline)
  check('改过的标题回写到计划', patched.pages[1].title === '口诀表（改过的标题）', patched.pages[1].title)
  check('改过的要点回写到计划', patched.pages[1].content[0] === '这一行是我自己写的')
  check('没改的页保持原样', patched.pages[0].title === '6 以内的乘法口诀')

  /* ── 6. 上游权威校验器 + 投影器（需要 Python） ───────────────────── */
  console.log('\n— 上游自己的 CLI —')
  fs.rmSync(work, { recursive: true, force: true })
  fs.mkdirSync(path.join(work, 'svg_output'), { recursive: true })
  fs.writeFileSync(path.join(work, 'design_spec.md'), art.designSpec, 'utf8')
  fs.writeFileSync(path.join(work, 'spec_lock.md'), art.specLock, 'utf8')
  const pm = path.join(ROOT, 'vendor', 'ppt-master-main', 'skills', 'ppt-master', 'scripts', 'project_manager.py')
  let hasPy = false
  try {
    execFileSync('python', ['--version'], { stdio: 'ignore' })
    hasPy = true
  } catch { hasPy = false }

  if (!hasPy) {
    console.log('  · 没有 Python，跳过上游 CLI 两项（上游 CLI 是 Python 写的）')
  } else {
    let validateOut = ''
    let validateCode = 0
    try {
      validateOut = execFileSync('python', [pm, 'validate', work], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      validateCode = e.status === undefined ? 1 : e.status
      validateOut = `${e.stdout || ''}${e.stderr || ''}`
    }
    check('上游 project_manager.py validate 退出码 0', validateCode === 0, validateOut.slice(0, 400))
    check('上游校验没有报 ERROR', !/\[ERROR\]/.test(validateOut), (validateOut.match(/\[ERROR\][\s\S]{0,300}/) || [''])[0])

    let ctxJson = null
    try {
      const out = execFileSync('python', [pm, 'page-context', work, 'P02', '--pretty'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      ctxJson = JSON.parse(out)
    } catch (e) {
      console.log('  ! page-context 失败：' + `${e.stdout || ''}${e.stderr || ''}`.slice(0, 300))
    }
    check('上游 page-context 切出了页 brief', !!(ctxJson && ctxJson.page_context), ctxJson ? Object.keys(ctxJson).join(',') : '无输出')
    if (ctxJson && ctxJson.page_context) {
      check('页 brief 里有 Audience move', !!(ctxJson.page_context.brief_markdown || '').includes('Audience move'))
      check('页 brief 里有节奏标签', !!ctxJson.page_context.rhythm, String(ctxJson.page_context.rhythm))
      check('deck 级上下文里有沟通契约', !!(ctxJson.global && ctxJson.global.communication))
      check('deck 级上下文里有色板与字体', !!(ctxJson.global && ctxJson.global.colors && ctxJson.global.typography))
      check('deck 级上下文里有画布', !!(ctxJson.global && ctxJson.global.canvas && ctxJson.global.canvas.viewBox))
    }
  }
} catch (e) {
  failures.push('测试自身出错：' + (e && e.stack ? e.stack : String(e)))
  console.log('  ✗ 测试自身出错：' + (e && e.stack ? e.stack : String(e)))
} finally {
  try { fs.rmSync(work, { recursive: true, force: true }) } catch { /* ignore */ }
}

console.log(`\n${failures.length ? '✗' : '✓'} ${pass} 项通过${failures.length ? `，${failures.length} 项失败` : ''}`)
if (failures.length) {
  for (const f of failures) console.log('  - ' + f)
  process.exit(1)
}
