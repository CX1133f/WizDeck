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
  loadVisualizationCatalog,
} from '../server/core/strategist.mjs'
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
