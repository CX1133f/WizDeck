/* ============================================================================
   server/core/design.mjs — 把设计交给模型：逐页产出 ppt-master 合同 SVG
   ----------------------------------------------------------------------------
   为什么要有这一步：产品原来的生成链是「模型只填槽位，版式由 expandDoc 确定性
   排出来」，所以产物结构上是原生的、观感上是模板的（实测一份生成稿：卡片文字
   填充率 8%~27%、正文 13pt、同级强调色随机）。ppt-master 的效果来自模型逐页写
   绝对坐标 SVG，而它的编译器本来就 vendored 在这里 —— 缺的只是「谁来写 SVG」。

   闭环（已实测，见 tmp/loop-check.mjs）：
     模型 → 合同 SVG → native.compile（ppt-master）→ .pptx
          → convertPptx（TS 转换器回读）→ bento 可编辑文档
   回读保住的东西：位置 / 字号 / 字族 / 字重 / 颜色 / 对齐 / groupId（分组不丢）。

   提示词只带**硬边界**，不带技巧清单：契约本身是 fail-closed 的封闭语法，
   完整语法在 vendor 的 scripts/docs/svg-contract.md，这里复述的是模型一定会
   踩的那几条 —— 每条都对应一次真实的编译拒绝或 §1/§4.3 的原文规定。
   ========================================================================== */
import { AppError } from './errors.mjs'
import { THEMES } from './build-deck.mjs'
import { auditSvg, buildContract, contractLines, inventorySvg } from './theme.mjs'
import { createQuality } from './quality.mjs'

/** 默认画布：与 compile_svg.py 的 expected_viewbox 对齐（1920×1080）。 */
export const DEFAULT_SIZE = { width: 1920, height: 1080 }

/**
 * 系统提示词。规则来源逐条标注，避免日后有人「凭感觉」加约束。
 * §1.0 / §4.3 = vendor references/shared-standards-core.md 的章节号。
 * 实测 = 本仓库跑 compile_svg.py 时被拒的真实报错。
 */
export function contractPrompt(size, contract) {
  const { width, height } = size
  return [
    `你是一名演示版面设计师。为给定的一页产出**一份完整、可独立解析的 SVG**，画布 ${width}×${height}。`,
    `只输出 SVG 本身：不要 markdown 代码围栏，不要解释文字，不要 <html>/<body> 包裹。`,
    ``,
    `## 本次课件的设计契约（先照它做，再谈你的发挥）`,
    contract ? contractLines(contract) : '（本次没有预设契约，请自行保持全篇一致）',
    ``,
    `## 必须（违反即编译失败）`,
    `1. 根元素：\`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">\``,
    `2. SVG 是严格 XML（§1.0）：破折号、©、®、→、·、省略号、全角标点等**一律写原生 Unicode 字符**（— – © ® → · …）；`,
    `   禁止 HTML 命名实体（&mdash; &ndash; &copy; &rarr; &nbsp; &hellip; &bull; 等）。`,
    `   \`&\` \`<\` \`>\` 只能以 XML 实体出现：&amp; &lt; &gt; &quot; &apos;（例：R&amp;D、error &lt; 5%）。`,
    `3. 每个可见的**根级** \`<g>\` 必须声明 \`data-pptx-bounds="x y w h"\`（正数，根坐标系），`,
    `   它是这一格的版面模块区。根组之间**重叠不得超过 1px**（§4.3，超过即 fail）。`,
    `4. 一个逻辑单元一个根 \`<g id="...">\`：卡片 = 底板 + 图标 + 标题 + 正文；页面标题单独成组。`,
    `   背景图、整幅压色/装饰矩形可以留在根上，但要给稳定 id 与 \`data-pptx-role="background"\`/\`"decoration"\`。`,
    `5. 文字不得溢出它的模块区超过 5%（超过即 fail）。按字号估算行数再决定框高，不要靠裁切。`,
    `   ★ 更要紧的是：检查器连**文字比 bounds 高出 1.6px**（0.8%）都会拒，`,
    `   所以 data-pptx-bounds 要比文字实际占的地方**宽一圈**，四周各留 10% 余量。`,
    `6. 禁止：\`@font-face\`；\`<style>\` 里的外部字体；\`<foreignObject>\`；\`<script>\`；外链 \`<image href="http..."\`。`,
    `7. \`filter\`（阴影/模糊）只能挂在 rect / circle / image / path / polygon / text 上，`,
    `   **不能挂在 \`<g>\` 上**（实测报错：supported native targets are rect, circle, image, path, polygon, text…）。`,
    `8. 渐变（\`objectBoundingBox\` 语义）**不含描边宽度**：不要给零高度的 \`<line>\` 挂渐变描边`,
    `   （实测报错：has zero intrinsic height ... will not render）。要渐变条就写有高度的填充矩形或 path。`,
    ``,
    `## 版面判断（这是你该做的部分，不是模板给的）`,
    `- 每页先定一个视觉重心，再决定其余元素如何退让；不要「每页都是等分卡片网格」。`,
    `- ★ 一页只说一件事：最多 8 个元素（标题 / 要点 / 装饰合计）。`,
    `  这不是限制艺术性，而是让这一页真的能被一眼扫完 —— 页一多、元素一密，读者就放弃了。`,
    `- ★ SVG 要紧凑：不要写注释、不要为了换行而换行、id 取短名、不要写用不上的属性。`,
    `  同样的画面，输出短一半，上游就能快一倍。`,
    `- 字号要有层级：正文不小于画布高度的 2.4%（本页即 ${Math.round(height * 0.024)}px 起），`,
    `  标题取正文的 1.8~2.6 倍，展示级数字可以更大但要退到背景层。`,
    `- 强调色只服务语义：同一层级的并列元素要么同色，要么按序号有明确递进关系，不得随机。`,
    `- 容器高度跟着内容走：不要让容器出现大片空区（容器内文字面积占容器面积低于 40% 视为失衡）。`,
  ].join('\n')
}

/** 每页的用户提示：只给这一页要说什么 + 全页大纲（供衔接），避免一次输出过长。 */
export function pagePrompt({ topic, title, outline, index, size, theme, kind, previous }) {
  const page = outline[index] || {}
  const plan = outline
    .map((o, i) => `${i === index ? '▶' : ' '} ${i + 1}. ${o.title || o.name || ''}`)
    .join('\n')
  return [
    `课件主题：${topic || '（未给出）'}`,
    `整套课件的页序（▶ 是你要画的这页）：`,
    plan,
    ``,
    `请产出第 ${index + 1} 页的 SVG。`,
    `页标题：${page.title || page.name || ''}`,
    kind ? `本页页型：**${kind}**（页型决定这一页怎么摆：封面要有主视觉，要点页要能一眼扫完，对比页要左右分明）` : '',
    page.purpose ? `本页要说明：${page.purpose}` : '',
    Array.isArray(page.bullets) && page.bullets.length
      ? `要点（可增删合并，但要覆盖）：\n${page.bullets.map((b) => `  - ${typeof b === 'string' ? b : b.text || ''}`).join('\n')}`
      : '',
    page.note ? `演讲备注（不必画进图里）：${page.note}` : '',
    theme ? `配色基调：${theme}` : '',
    previous ? `上一页已经用了这些颜色与字号，请保持同一套（不要换色）：${previous}` : '',
    `画布 ${size.width}×${size.height}。只输出这一页的 SVG。`,
  ].filter(Boolean).join('\n')
}

/* ── 校验器 ─────────────────────────────────────────────────────────────── */

const NAMED_ENTITIES = /&(?:mdash|ndash|copy|reg|hellip|rarr|larr|harr|middot|nbsp|bull|lsquo|rsquo|ldquo|rdquo|minus|deg|plusmn|times|divide|frac12|sup2|sup3|eacute|agrave|uuml|ccedil|ordm|sect|para|dagger|permil|euro|pound|yen|cent);/g
/** 只取根级的 <g ...>：靠深度扫描，嵌套实现组不管（契约允许匿名）。 */
function rootGroups(svg) {
  const out = []
  let depth = 0
  const re = /<svg\b|<\/svg>|<g\b[^>]*?(\/?)>|<\/g>/gi
  let m
  while ((m = re.exec(svg))) {
    const tok = m[0]
    if (/^<svg\b/i.test(tok)) { depth = 1; continue }
    if (tok === '</g>') { depth = Math.max(0, depth - 1); continue }
    if (/^<g\b/i.test(tok)) {
      if (depth === 1 && !m[1]) out.push(tok)     /* 根级且非自闭合 */
      if (!m[1]) depth += 1
      continue
    }
  }
  return out
}

/**
 * 产出前的本地校验。目的是**省一次模型往返**：模型最常见的错法在这里就挡掉，
 * 并把具体原因回喂给它重试。真正的权威仍是编译器（fail-closed）。
 */
export function validateSvg(svg, size = DEFAULT_SIZE) {
  const errors = []
  const warnings = []
  const text = String(svg || '')

  if (!/<svg[\s>]/i.test(text)) errors.push('没有 <svg> 根元素')
  if (text.trim().startsWith('```')) errors.push('输出被 markdown 围栏包住了')
  if (!/viewBox\s*=\s*"0 0 \d+ \d+"/.test(text)) errors.push('缺少 viewBox="0 0 W H"')
  else {
    const vb = /viewBox\s*=\s*"0 0 (\d+) (\d+)"/.exec(text)
    if (vb && (Number(vb[1]) !== size.width || Number(vb[2]) !== size.height)) {
      errors.push(`viewBox 是 ${vb[1]}×${vb[2]}，必须是 ${size.width}×${size.height}`)
    }
  }
  const named = text.match(NAMED_ENTITIES)
  if (named) errors.push(`用了 HTML 命名实体（§1.0 禁止，改写成原生 Unicode 字符）：${[...new Set(named)].slice(0, 6).join(' ')}`)
  const bare = text.match(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g)
  if (bare) errors.push(`有裸 & —— XML 里必须写 &amp;（共 ${bare.length} 处）`)
  if (/@font-face/i.test(text)) errors.push('禁止 @font-face')
  if (/<foreignObject/i.test(text)) errors.push('禁止 <foreignObject>')
  if (/<script/i.test(text)) errors.push('禁止 <script>')
  if (/<image[^>]*href\s*=\s*"https?:/i.test(text)) errors.push('禁止外链 <image href="http…">')

  const gFilter = /<g\b[^>]*\sfilter\s*=/i.test(text)
  if (gFilter) errors.push('<g> 上不能挂 filter（只允许 rect/circle/image/path/polygon/text）')
  const lineGrad = /<line\b[^>]*stroke\s*=\s*"url\(/i.test(text)
  if (lineGrad) errors.push('给 <line> 挂了渐变描边（objectBoundingBox 不含描边宽度，零高度不会渲染）——改用有高度的填充矩形')

  if (!/<text[\s>]/i.test(text)) errors.push('页面上没有任何 <text> 内容')

  const groups = rootGroups(text)
  const noBounds = groups.filter((g) => !/data-pptx-bounds\s*=/.test(g))
  if (noBounds.length) {
    errors.push(`${noBounds.length} 个根级 <g> 缺 data-pptx-bounds="x y w h"（§4.3 必须）`)
  }
  /* 根组重叠：契约超过 1px 就 fail，这里提前拦，省一次编译往返 */
  const zones = groups.map((g) => {
    const m = /data-pptx-bounds\s*=\s*"(-?[\d.]+) (-?[\d.]+) ([\d.]+) ([\d.]+)"/.exec(g)
    return m ? { x: +m[1], y: +m[2], w: +m[3], h: +m[4] } : null
  }).filter(Boolean)
  for (let i = 0; i < zones.length; i++) {
    for (let j = i + 1; j < zones.length; j++) {
      const a = zones[i], b = zones[j]
      const ow = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      const oh = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
      if (ow > 1 && oh > 1) {
        errors.push(`根组 ${i + 1} 与 ${j + 1} 重叠 ${Math.round(ow)}×${Math.round(oh)}px（§4.3 超过 1px 即失败）`)
        break
      }
    }
  }
  const off = zones.filter((z) => z.x < -1 || z.y < -1 || z.x + z.w > size.width + 1 || z.y + z.h > size.height + 1)
  if (off.length) warnings.push(`${off.length} 个模块区超出画布边界`)
  if (groups.length && groups.length < 2) warnings.push('整页只有一个根组，编辑时无法分块选中')

  return { ok: errors.length === 0, errors, warnings }
}

/** 从模型回复里剥出 SVG 文本（容忍围栏与前后寒暄）。 */
export function extractSvg(raw) {
  let s = String(raw || '').trim()
  const fence = /```(?:svg|xml|html)?\s*([\s\S]*?)```/i.exec(s)
  if (fence) s = fence[1].trim()
  const start = s.indexOf('<svg')
  const end = s.lastIndexOf('</svg>')
  if (start < 0 || end < 0) throw new AppError(422, 'no-svg', '模型没有返回 SVG 内容')
  return s.slice(start, end + 6)
}

/* ── 生成器 ─────────────────────────────────────────────────────────────── */

/** 压成安全的文件名主干（compile_svg.py 按 NN_<name>.svg 排序取页序）。 */
function safeName(s, fallback) {
  const cleaned = String(s || '').trim().toLowerCase()
    .replace(/[^a-z0-9一-龥_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return cleaned || fallback
}

/** 把「越界」翻译成一句能照着改的话（给模型回喂用）。 */
function softErrors(off) {
  const out = []
  for (const c of off.colors || []) {
    out.push(`颜色 ${c.value} 不在色板里，请改用 ${c.nearest || '色板里的某个值'}`)
  }
  for (const s of off.sizes || []) {
    out.push(`字号 ${s.value}px 不在字号阶梯里，请改用 ${s.nearest || '阶梯里的某一档'}px`)
  }
  return out
}

/**
 * @param {{native: object, convert: {ok:boolean, mod?:object, error?:string}}} deps
 */
export function createDesigner(deps) {
  const { native, convert } = deps
  /* 权威校验器：vendor 的 ppt-master 检查器（和编译器同一套判定）。
     没有它就只剩手写的那套 —— 实测比编译器松，产物过得了我的校验、过不了编译。 */
  const quality = deps.quality || (deps.root ? createQuality({ root: deps.root }) : null)

  /**
   * 逐页设计 → 合同 SVG → 原生 .pptx → 回读成 bento 可编辑文档。
   *
   * @param {object} input
   * @param {{complete:Function, model?:string, host?:string}} input.provider 注入的模型通道
   * @param {Array<{title?:string, bullets?:string[], purpose?:string, note?:string}>} input.outline
   * @param {number} [input.retries] 单页校验不过时的回喂重试次数
   * @param {(e:{index:number,ok:boolean,errors:string[],ms:number})=>void} [input.onPage]
   */
  async function design(input) {
    if (!convert || !convert.ok || !convert.mod || typeof convert.mod.convertPptx !== 'function') {
      throw new AppError(503, 'converter-missing',
        `TS 转换器没有加载，无法把原生 PPT 回读成可编辑文档：${(convert && convert.error) || '未知原因'}`)
    }
    const outline = Array.isArray(input.outline) ? input.outline.filter(Boolean) : []
    if (!outline.length) throw new AppError(400, 'no-outline', '先把大纲定下来再设计')

    const size = { ...DEFAULT_SIZE, ...(input.size || {}) }
    const retries = Number.isFinite(input.retries) ? Math.max(0, input.retries) : 1
    /* 每页的上游超时单独给。默认 300 秒是 ai.mjs 的通用值，对「写一整页 SVG」
       这种长输出太紧 —— 实测一次真实调用正好卡在这条线上（超过 300 秒没有响应）。
       提示词已经压到「一页最多 8 个元素 + 紧凑 SVG」，输出量比初版小一半。 */
    const pageTimeoutMs = Number.isFinite(input.timeoutMs) ? input.timeoutMs : 900_000
    /* 设计契约：主题预设 + 大纲 → 色板 / 字号阶梯 / 每页页型。
       契约比没有契约好，哪怕它不完美 —— ppt-master 的样板就是靠一份这样的约束
       把 12 种颜色和 71 个逻辑分组管住的。 */
    const themeKey = String(input.theme || 'brand')
    const themePreset = THEMES[themeKey] || THEMES.brand
    const contract = input.contract || buildContract({ theme: themePreset, outline, height: size.height })
    const system = contractPrompt(size, contract)
    /* 权威校验器要一个能跑 python-pptx 的解释器；解析一次就够（native 内部有缓存）。
       没有 Python 就退回手写校验，不阻断生成。 */
    let pythonPath = ''
    try {
      const py = await native.resolvePython()
      if (py && py.ok) pythonPath = py.path
    } catch { /* ignore */ }
    const pages = []
    const failures = []
    let usage = { promptTokens: 0, completionTokens: 0 }

    /* 事件流：调用方（HTTP SSE / 宿主）拿它把「正在做什么」讲给人听 */
    const emit = (event) => {
      if (typeof input.onEvent === 'function') {
        try { input.onEvent(event) } catch { /* 观察者出错不该影响生成 */ }
      }
    }
    emit({ type: 'stage', stage: 'design', pages: outline.length })

    let previous = ''
    for (let i = 0; i < outline.length; i++) {
      const kind = (outline[i] && outline[i].kind) || (contract.kinds && contract.kinds[i]) || ''
      const messages = [{ role: 'system', content: system }]
      messages.push({ role: 'user', content: pagePrompt({ topic: input.topic, outline, index: i, size, theme: input.theme, kind, previous }) })

      let svg = ''
      let soft = []
      let verdict = { ok: false, errors: ['未产出'], warnings: [] }
      const t0 = Date.now()
      emit({ type: 'page-start', index: i, title: outline[i].title || '' })
      for (let attempt = 0; attempt <= retries; attempt++) {
        let r
        try {
          r = await input.provider.complete(messages, { timeoutMs: pageTimeoutMs })
        } catch (e) {
          /* 单页的上游失败（超时 / 拒答 / 网关错误）不该整批失败：
             记成这一页被跳过，继续下一页，最后在 warnings 里说明。 */
          const detail = (e && e.detail) || (e && e.message) || String(e)
          verdict = { ok: false, errors: [`模型调用失败：${detail}`], warnings: [] }
          emit({ type: 'page-error', index: i, attempt, detail })
          break
        }
        if (r.usage) {
          usage.promptTokens += Number(r.usage.prompt_tokens || r.usage.promptTokens || 0)
          usage.completionTokens += Number(r.usage.completion_tokens || r.usage.completionTokens || 0)
        }
        let parsed
        try {
          parsed = extractSvg(r.text)
        } catch (e) {
          verdict = { ok: false, errors: [e.message || String(e)], warnings: [] }
        }
        if (parsed) {
          verdict = validateSvg(parsed, size)
          if (verdict.ok && quality && quality.available && pythonPath) {
            /* 权威判定：这一步给出的 message 就是编译器会说的话，原样回喂给模型。
               手写校验器测不到文本溢出、字面几何长度、组透明度这些。 */
            const qc = await quality.check(parsed, pythonPath)
            if (!qc.ok) verdict = { ok: false, errors: qc.errors, warnings: qc.warnings }
            else if (qc.warnings.length) verdict.warnings = [...verdict.warnings, ...qc.warnings]
          }
          if (verdict.ok) {
            /* 契约是「会被打回」的约束，不是建议：越界的颜色与字号也要回喂给模型改。
               硬错（编译不过）与软错（越界）分开处理 —— 硬错这页不能用，软错只是
               不一致，最后一轮仍不改就接受并记账：丢一页内容比多一种颜色严重。 */
            const off = auditSvg(parsed, contract)
            if (off.offCount) soft = softErrors(off)
          }
        }
        if (verdict.ok && !soft.length) { svg = parsed; break }
        const problems = [...verdict.errors, ...soft]
        emit({ type: 'page-invalid', index: i, attempt, errors: problems })
        /* 把具体原因回喂：这是省掉「整页重做」的关键，也是唯一能让模型学会本页约束的方式 */
        messages.push({ role: 'assistant', content: parsed || '' })
        messages.push({
          role: 'user',
          content: `这份 SVG 没有通过检查，请**只修这些问题**后重新输出完整 SVG（仍然只输出 SVG 本身）：\n- ${problems.join('\n- ')}`,
        })
        svg = parsed || ''
        if (attempt === retries) {
          if (verdict.errors.length) verdict = { ok: false, errors: verdict.errors, warnings: [] }
          else { verdict = { ok: true, errors: [], warnings: [...verdict.warnings, ...soft] }; svg = parsed || '' }
        }
      }

      if (!verdict.ok) {
        failures.push({ page: i + 1, title: outline[i].title || '', errors: verdict.errors })
        emit({ type: 'page-skipped', index: i, errors: verdict.errors })
        continue
      }
      pages.push({
        name: safeName(outline[i].title, `page-${i + 1}`),
        svg,
        notes: outline[i].note || '',
        warnings: verdict.warnings,
      })
      emit({ type: 'page-ok', index: i, warnings: verdict.warnings, ms: Date.now() - t0 })
      if (input.onPage) input.onPage({ index: i, ok: true, warnings: verdict.warnings, ms: Date.now() - t0 })
      /* 跨页连贯性：把这一页真正落定的颜色与字号告诉下一页。
         契约锁住了「允许什么」，这一句锁住「上一页用了什么」—— 两件事不同。 */
      const used = inventorySvg(svg)
      previous = `颜色 ${used.colors.slice(0, 3).map((c) => c.hex).join(' ')}；` +
        `字号 ${used.sizes.slice(0, 3).map((s) => `${s.px}px`).join(' ')}`
    }

    if (!pages.length) {
      throw new AppError(422, 'design-all-failed',
        `${outline.length} 页都没有通过编译前校验。第一页的原因：${(failures[0] && failures[0].errors.join('；')) || '未知'}`)
    }

    emit({ type: 'stage', stage: 'compile', pages: pages.length })
    const compiled = await native.compile({
      svgs: pages,
      width: size.width,
      height: size.height,
      title: input.title || input.topic || 'wizdeck-designed',
      notes: Object.fromEntries(pages.map((p, i) => [`${String(i + 1).padStart(2, '0')}_${p.name}`, p.notes])),
      nativeObjects: false,
      transition: 'fade',
    })
    emit({ type: 'stage', stage: 'readback' })
    const read = await convert.mod.convertPptx(compiled.bytes)
    const doc = read && read.doc
    if (!doc || !Array.isArray(doc.slides) || !doc.slides.length) {
      throw new AppError(502, 'native-readback-empty', 'SVG 已编译成 .pptx，但回读后没有可编辑页面')
    }
    if (input.title && !String(doc.title || '').trim()) doc.title = input.title

    return {
      doc,
      bytes: Buffer.from(compiled.bytes),
      pages,
      slides: doc.slides.length,
      skipped: failures,
      compileMs: compiled.ms,
      usage,
      importReport: read.report,
    }
  }

  return { design }
}
