/* design.mjs 的合同校验器单元测试（纯 node，不联网、不花额度）。
   每条断言都对应 vendor 契约的一条硬边界或一次实测到的编译拒绝。 */
import { validateSvg, extractSvg, contractPrompt, pagePrompt, DEFAULT_SIZE } from '../server/core/design.mjs'
import { buildContract } from '../server/core/theme.mjs'
import { THEMES } from '../server/core/build-deck.mjs'

let pass = 0, fail = 0
const bad = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { fail++; bad.push(name); console.log('  ✗ ' + name + '   ' + (detail ?? '')) }
}

const W = DEFAULT_SIZE.width, H = DEFAULT_SIZE.height
const g = (id, b, inner) => `<g id="${id}" data-pptx-bounds="${b}">${inner}</g>`
const ok = (extra = '') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
    <rect id="bg" data-pptx-role="background" x="0" y="0" width="${W}" height="${H}" fill="#0A111E"/>
    ${g('t', '96 96 1200 160', '<text x="96" y="180" font-size="72" fill="#fff">标题 — © →</text>')}
    ${g('body', '96 300 1600 500', '<text x="96" y="360" font-size="32" fill="#eee">正文 &amp; error &lt; 5%</text>')}
    ${extra}
  </svg>`

console.log('\n[1] 合法页通过')
check('合规 SVG 判定通过', validateSvg(ok()).ok, JSON.stringify(validateSvg(ok()).errors))
check('提取容忍 markdown 围栏', extractSvg('```svg\n' + ok() + '\n```').includes('<svg'))
check('提取容忍前后寒暄', extractSvg('好的，这是你要的：\n' + ok() + '\n以上。').includes('</svg>'))

console.log('\n[2] XML 形式（契约 §1.0）')
const named = validateSvg(ok().replace('标题 — © →', '标题 &mdash; &copy; &rarr;'))
check('★ HTML 命名实体被拒', !named.ok && /命名实体/.test(named.errors.join('')), named.errors.join('|'))
const bare = validateSvg(ok().replace('正文 &amp;', '正文 &'))
check('★ 裸 & 被拒', !bare.ok && /裸 &/.test(bare.errors.join('')), bare.errors.join('|'))
check('裸 & 的报错给出数量', /共 \d+ 处/.test(validateSvg(ok().replace('&amp;', '&')).errors.join('')))

console.log('\n[3] 画布与根元素')
const wrongVb = validateSvg(ok().replace(`viewBox="0 0 ${W} ${H}"`, 'viewBox="0 0 1280 720"'))
check('★ viewBox 不是 1920×1080 被拒', !wrongVb.ok && /必须是 1920×1080/.test(wrongVb.errors.join('')), wrongVb.errors.join('|'))
check('无 <svg> 被拒', !validateSvg('<g id="x" data-pptx-bounds="0 0 100 100">x</g>').ok)
const fenced = validateSvg('```svg\n' + ok() + '\n```')
check('★ 输出被围栏包住被拒', !fenced.ok && /围栏/.test(fenced.errors.join('')), fenced.errors.join('|'))

console.log('\n[4] 禁用特性（§4.3 与实测拒绝）')
check('★ <g> 上挂 filter 被拒',
  !validateSvg(ok(`<g id="e" data-pptx-bounds="0 0 10 10" filter="url(#f)"></g>`)).ok)
check('★ <line> 挂渐变描边被拒',
  !validateSvg(ok(`<line id="l" data-pptx-bounds="0 0 10 10" x1="0" y1="0" x2="900" y2="0" stroke="url(#g)" stroke-width="6"/>`)).ok)
check('★ @font-face 被拒', !validateSvg(ok(`<style>@font-face{font-family:X;src:url(y)}</style>`)).ok)
check('★ <foreignObject> 被拒', !validateSvg(ok('<foreignObject/>')).ok)
check('★ <script> 被拒', !validateSvg(ok('<script>x()</script>')).ok)
check('★ 外链 image 被拒', !validateSvg(ok('<image href="https://x/y.png" x="0" y="0" width="10" height="10"/>')).ok)
check('内链 data URI 图片允许', validateSvg(ok('<image href="data:image/png;base64,AAA" x="0" y="0" width="10" height="10"/>')).ok)

console.log('\n[5] 根组契约（§4.3）')
const noBounds = validateSvg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}"><g id="x"><text x="0" y="40">hi</text></g></svg>`)
check('缺 bounds 的报错点名 data-pptx-bounds', noBounds.errors.join(' ').includes('data-pptx-bounds'), noBounds.errors.join('|'))
const overlap = validateSvg(ok(`<g id="o" data-pptx-bounds="100 96 600 300">x</g>`))
check('★ 根组重叠超过 1px 被拒', !overlap.ok && /重叠/.test(overlap.errors.join('')), overlap.errors.join('|'))
const touch = validateSvg(ok(`<g id="o" data-pptx-bounds="96 256 600 44">x</g>`))
check('根组刚好相邻（重叠 ≤1px）放行', touch.ok, JSON.stringify(touch.errors))
check('★ 页面没有 <text> 被拒', !validateSvg(ok().replace(/<text[\s\S]*?<\/text>/g, '')).ok)
const off = validateSvg(ok(`<g id="o" data-pptx-bounds="1800 0 400 400">x</g>`))
check('模块区越界给告警不给错', off.ok && off.warnings.length > 0, JSON.stringify(off.warnings))

console.log('\n[6] 提示词')
const sys = contractPrompt(DEFAULT_SIZE)
check('★ 提示词写死画布尺寸', sys.includes('1920×1080') && sys.includes('viewBox="0 0 1920 1080"'))
check('★ 提示词复述 §4.3 的 1px 阈值', sys.includes('重叠不得超过 1px'))
check('提示词禁止 @font-face', sys.includes('@font-face'))
check('提示词带正文下限（2.4% 画高）', sys.includes('2.4%'))

/* ★ 字号这一段**不能自相矛盾**。
   实测：提示词写着「标题取正文的 1.8~2.6 倍」，正文 20px 时这一条推出来的
   是 36~52px，而阶梯只有 20/30/46/80/220 —— 一个都对不上。模型照着倍数做，
   写出的中间值必然越界，于是每一页都被打回重做一次（一次真实调用 ≈300 秒）。
   所以：只给「哪一档干什么」，不许让模型自己算倍数；提示词里出现的每一个
   字号都必须在阶梯里（模型会把提示词里的数字当可用值照抄）。 */
const contract720 = buildContract({ theme: THEMES.brand, outline: [{ title: '封面' }], height: 720 })
const sysC = contractPrompt({ width: 1280, height: 720 }, contract720, null)
check('★ 提示词不要求模型自己算字号倍数', !/\d+(?:\.\d+)?\s*[~～-]\s*\d+(?:\.\d+)?\s*倍/.test(sysC),
  (sysC.match(/.*\d+(?:\.\d+)?\s*[~～-]\s*\d+(?:\.\d+)?\s*倍.*/) || [''])[0])
check('★ 提示词明说「不要自己算倍数」', sysC.includes('不要自己算倍数'))
/* 阶梯那一行：每档「字号=用途」。用途不能空，顺序要跟阶梯一致。 */
const ladderLine = sysC.split('\n').find((l) => /字号阶梯/.test(l)) || ''
const ladderPairs = [...ladderLine.matchAll(/(\d+)px=([^/]+)/g)]
  .map((m) => ({ px: Number(m[1]), use: m[2].trim() }))
check('★ 每一档都写明了用途',
  ladderPairs.length === contract720.sizes.length
  && ladderPairs.every((p) => p.use.length > 0)
  && ladderPairs.every((p, i) => p.px === contract720.sizes[i]),
  ladderLine)
check('★ 字号段里出现的每个字号都在阶梯里',
  ladderPairs.length > 0 && ladderPairs.every((p) => contract720.sizes.includes(p.px)),
  `${ladderPairs.map((p) => p.px).join('/')} vs 阶梯 ${contract720.sizes.join('/')}`)
const user = pagePrompt({ topic: '分数', outline: [{ title: '封面' }, { title: '概念', bullets: ['单位1'] }], index: 1, size: DEFAULT_SIZE })
check('★ 每页提示带页序并标出当前页', user.includes('▶') && user.includes('第 2 页'))
check('页提示带要点', user.includes('单位1'))
check('页提示带画布', user.includes('1920×1080'))

/* ★ 图标：上游要的是「库/名字」的完整标识，裸名会被整页打回
   （data-icon must be a complete project-local library/name identifier）。 */
{
  const { qualifyIconRefs } = await import('../server/core/icon-catalog.mjs')
  const withIcons = pagePrompt({
    topic: '分数',
    outline: [{ title: '概念', bullets: ['单位1'], icons: ['chart-bar', 'clock'] }],
    index: 0,
    size: DEFAULT_SIZE,
    iconLibrary: 'tabler-outline',
  })
  check('★ 页提示给的是「库/名字」的完整标识',
    withIcons.includes('tabler-outline/chart-bar') && withIcons.includes('data-icon='),
    withIcons.split('\n').filter((l) => l.includes('图标')).join(' | ').slice(0, 200))
  const q = qualifyIconRefs('<use data-icon="chart-bar" x="1"/><use data-icon="tabler-outline/clock" x="2"/>', 'tabler-outline')
  check('★ 裸图标名就地补上库名（纯元数据改动，省一次整页重问）',
    q.svg.includes('data-icon="tabler-outline/chart-bar"') && q.svg.includes('data-icon="tabler-outline/clock"')
    && q.renamed.length === 1,
    JSON.stringify(q.renamed))
}

/* ★ 页内的**抽象词**图标名也要就地翻译（用户截图里被剔掉的就是这三个）。
   上游的图标库存的是能画出来的东西，`multiply`/`row`/`grid` 四个库里都没有；
   只补库名会变成 `tabler-filled/multiply` —— 上游照样报
   「Project-local icon not found」，整页打回（一次几百秒）。
   所以补库名之前先落到本库真有的可画对象上。 */
{
  const { qualifyIconRefs, iconNames } = await import('../server/core/icon-catalog.mjs')
  const ROOT = process.cwd()
  const q = qualifyIconRefs(
    '<use data-icon="multiply" x="1"/><use data-icon="tabler-outline/grid" x="2"/><use data-icon="tabler-outline/bulb" x="3"/>',
    'tabler-filled',
    ROOT,
  )
  check('★ 页内的抽象词就地翻成本库真名（multiply → x）',
    q.svg.includes('data-icon="tabler-filled/x"'), JSON.stringify(q.renamed))
  check('★ 页内的抽象词 + 别的库名，也落到本稿选定的库（grid → layout-grid）',
    q.svg.includes('data-icon="tabler-filled/layout-grid"'), JSON.stringify(q.renamed))
  check('★ 本来就存在的引用不动（不误伤）',
    q.svg.includes('data-icon="tabler-outline/bulb"')
    && !q.renamed.some((r) => /bulb/.test(r)), JSON.stringify(q.renamed))
  check('★ 翻完的每个引用都在库里真存在（逐个核）',
    [...q.svg.matchAll(/data-icon="([^"]+)"/g)].every((m) => {
      const [lib, name] = m[1].split('/')
      return iconNames(ROOT, lib).has(name)
    }), q.svg)
}

console.log('\n[7] 端到端（桩模型，不联网不烧额度）')
/* 用一个假 provider 走完整条链：模型回复 → 校验 → ppt-master 编译 → 回读成
   bento 文档。这条链是 ppt-master 当生成器的全部实现，桩只替掉最外层那一次
   上游调用。 */
const { createDesigner } = await import('../server/core/design.mjs')
const { loadConvert } = await import('../server/core/pptx.mjs')
const { createNative } = await import('../server/core/native.mjs')

const convert = await loadConvert({ root: process.cwd(), tmpDir: 'tmp/test-design' })
check('TS 转换器可用（回读的前提）', convert.ok, convert.error || '')
if (convert.ok) {
  const native = createNative({ root: process.cwd(), workDir: 'tmp/test-design-work' })
  const stub = {
    model: 'stub',
    host: 'stub',
    async complete() {
      return {
        text: `这是说明文字\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
          <rect id="bg" data-pptx-role="background" x="0" y="0" width="${W}" height="${H}" fill="#0A111E"/>
          ${g('title', '96 96 1400 160', `<text x="96" y="180" font-size="72" fill="#F3F7FD">桩模型写的一页</text>`)}
          ${g('body', '96 320 1400 200', `<text x="96" y="380" font-size="32" fill="#9CAAC2">正文 &amp; 说明</text>`)}
        </svg>`,
        usage: { prompt_tokens: 10, completion_tokens: 20 },
        truncated: false,
      }
    },
  }
  const designer = createDesigner({ native, convert })
  let out = null
  try {
    out = await designer.design({
      provider: stub,
      topic: '测试',
      title: '桩测试',
      outline: [{ title: '桩测试', bullets: ['一条'] }],
      size: { width: W, height: H },
      retries: 0,
    })
  } catch (e) {
    console.log('    design 抛错：' + (e && e.message))
  }
  check('★ 桩模型 → 合同 SVG → 编译 → 回读 整链跑通', !!out && out.slides === 1, JSON.stringify(out && out.slides))
  if (out) {
    const el = (out.doc.slides[0].elements || [])
    check('回读出的文档带真文本元素', el.some((e) => e.type === 'text' && String(e.html || '').includes('桩模型写的一页')))
    check('回读出的文档带分组（groupId 保住）', el.some((e) => e.groupId))
    check('产出的 .pptx 非空', out.bytes.length > 5000, String(out.bytes.length))
    check('用量被累计', out.usage.completionTokens === 20, JSON.stringify(out.usage))
  }
}

/* ★★★ 选了配图，但规划器**一张图都没提**时，必须说出来。
   以前这里是整段跳过 —— 用户选着「AI 配图」、等了两三分钟，稿子里零张图，
   界面上只字未提（实测：用户报「选了配图生成的 ppt 仍然没有配图」）。
   这条断言盯的就是那个「只字未提」。 */
console.log('\n[7b] 选了配图却零张图：要出声')
{
  const { createDesigner: createDesigner2 } = await import('../server/core/design.mjs')
  const { loadConvert: loadConvert2 } = await import('../server/core/pptx.mjs')
  const { createNative: createNative2 } = await import('../server/core/native.mjs')
  const { buildArtifacts } = await import('../server/core/strategist.mjs')
  const convert2 = await loadConvert2({ root: process.cwd(), tmpDir: 'tmp/test-design' })
  /* 取图那一段只在走**上游项目**那条路时才跑（要 spec + Python），
     所以这里得给一份真的规划产物 —— 否则测的是兜底编译器，跟取图无关。 */
  const plan2 = {
    project_name: '零图测试',
    communication: { audience: '老师', communication_intent: '讲清楚', audience_outcome: '懂了', core_message: '一句话', delivery_context: '课堂', artifact_afterlife: '复习' },
    reading_mode: 'balanced', mode: 'pyramid', content_strategy: '平衡重组',
    design_style: '克制', visual_style: 'swiss-minimal', icon_library: 'tabler-filled',
    icon_inventory: [], theme_name: '默认主题', tone: '专业',
    colors: { primary: '#16273E', secondary: '#2F80ED', accent: '#F2994A', background: '#FFFFFF', text: '#16273E' },
    typography: {
      title_stack: 'Arial, sans-serif',
      body_stack: 'Arial, sans-serif',
      body: 26, subtitle: 32, title: 60, annotation: 18,
      ladder: [18, 26, 32, 60],
      roles: { annotation: 18, body: 26, subtitle: 32, title: 60 },
    },
    layout: { hierarchy_direction: '左对齐', composition_tendency: '上下' },
    images: [],
    pages: [{
      no: 1, kind: 'cover', title: '零图测试', content: ['一条'], icons: [], images: [],
      audience_move: '看完知道封面', relationships: 'none', composition: '上下', rhythm: 'anchor',
      visualization: 'no-template-match', part: '',
    }],
  }
  const art2 = buildArtifacts(plan2, {
    pages: 1, size: { width: W, height: H }, format: 'ppt169',
    root: process.cwd(), language: 'zh-Hans', date: '2026-01-01',
  })
  check('★ 零图那一档的规划产物造得出来（上游 schema 校验要过）', art2.ok, (art2.errors || []).join(' / '))
  if (convert2.ok && art2.ok) {
    const native2 = createNative2({ root: process.cwd(), workDir: 'tmp/test-design-work' })
    const stub2 = {
      model: 'stub', host: 'stub',
      async complete() {
        return {
          text: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
            <rect id="bg" data-pptx-role="background" x="0" y="0" width="${W}" height="${H}" fill="#16273E"/>
            ${g('title', '96 96 1400 160', `<text x="96" y="180" font-size="60" fill="#F3F7FD">零图那一页</text>`)}
          </svg>`,
          usage: { prompt_tokens: 10, completion_tokens: 20 },
          truncated: false,
        }
      },
    }
    const designer2 = createDesigner2({ native: native2, convert: convert2 })
    let out2 = null
    try {
      out2 = await designer2.design({
        provider: stub2,
        topic: '测试',
        title: '零图测试',
        outline: [{ title: '零图测试', bullets: ['一条'] }],
        size: { width: W, height: H },
        retries: 0,
        /* ★ 明确要配图（ai），但 plan 里**没有**任何图片请求。 */
        images: 'ai',
        spec: { designSpec: art2.designSpec, specLock: art2.specLock },
        plan: plan2,
      })
    } catch (e) {
      console.log('    design 抛错：' + (e && e.message))
    }
    const warns2 = out2 ? out2.pages.flatMap((p) => p.warnings || []) : []
    check('★★★ 选了配图却零张图时必须报警',
      warns2.some((w) => /配图/.test(w) && /没有/.test(w)),
      JSON.stringify(warns2))
    check('★★★ 报警里说了是规划器没给图片请求（说清是哪一环）',
      warns2.some((w) => /规划器/.test(w)), JSON.stringify(warns2))
  }
}

/* ── 引擎自画的原生对象：列宽与表头对比度 ───────────────────────────── */
console.log('\n[8] 原生表格的列宽与表头配色')
{
  const { tableColumnWidths, headerTextColor } = await import('../server/core/native-objects.mjs')
  const columns = ['几的口诀', '口诀内容', '句数', '得数规律与记忆抓手']
  const rows = [
    ['1的口诀', '一一得一', '1句', '几乘1还得几，最轻松的一行'],
    ['6的口诀', '一六得六、二六十二、三六十八、四六二十四', '6句', '得数依次多6，本单元最高峰'],
  ]
  const w = tableColumnWidths({ columns, rows, boxW: 1152 })
  check('列宽总宽精确等于框宽', w.reduce((a, b) => a + b, 0) === 1152, JSON.stringify(w))
  check('没有任何一列被挤成下限', Math.min(...w) > 24, JSON.stringify(w))
  check('内容长的列拿到更多宽度', w[1] > w[2] && w[3] > w[2], JSON.stringify(w))
  const narrow = tableColumnWidths({ columns, rows, boxW: 60 })
  check('框窄到放不下最小列宽时仍等于框宽', narrow.reduce((a, b) => a + b, 0) === 60, JSON.stringify(narrow))
  check('深底表头翻成浅字（实测 #16273E + #1E293B 看不见）',
    headerTextColor('#16273E', '#1E293B') === '#FFFFFF', headerTextColor('#16273E', '#1E293B'))
  check('浅底表头保留契约给的字色', headerTextColor('#EEF2F7', '#1E293B') === '#1E293B')
}

/* ── 就地修正：差一点的越界不该花一次模型调用去改 ─────────────────── */
console.log('\n[9] 就地修正越界值（省掉整页重问）')
{
  const { repairSvg } = await import('../server/core/theme.mjs')
  const contract = { colors: ['#FFFFFF', '#0A111E', '#2F80ED'], sizes: [20, 30, 46, 80] }
  /* 实测被打回过的两个值：#f4f7fb 该用 #FFFFFF、22px 该用 20px */
  const near = repairSvg('<svg><rect fill="#f4f7fb"/><text font-size="22">x</text></svg>', contract)
  check('差一点的颜色换成最近的合法值', near.svg.includes('fill="#FFFFFF"') && !near.svg.includes('#f4f7fb'), near.svg)
  check('差一点的字号换成最近的一档', near.svg.includes('font-size="20"'), near.svg)
  check('修正被记下来了', near.repairs.length === 2 && near.repairs[0].kind === 'color', JSON.stringify(near.repairs))

  const far = repairSvg('<svg><rect fill="#FF0000"/></svg>', contract)
  check('差得远的颜色不动（换色会改掉意思）', far.svg.includes('#FF0000'), far.svg)

  const none = repairSvg('<svg><rect fill="none"/><text font-size="46">x</text></svg>', contract)
  check('none 与合法值都不动', none.svg.includes('fill="none"') && none.svg.includes('font-size="46"'), none.svg)
  check('没有要改的就一条不记', none.repairs.length === 0, JSON.stringify(none.repairs))

  /* 上游没登记的 font-* / text-* 属性会让整页被打回（text-rendering 实测一列） */
  const prop = repairSvg('<svg text-rendering="geometricPrecision"><text font-weight="700">x</text></svg>', contract)
  check('★ 没登记的 text-rendering 被删掉（上游会判整页重问）', !prop.svg.includes('text-rendering'), prop.svg)
  check('登记过的 font-weight 保留', prop.svg.includes('font-weight="700"'), prop.svg)

  const style = repairSvg('<svg><text style="font-size:22px;text-rendering:auto">x</text></svg>', contract)
  check('内联样式里的字号也换到阶梯上', style.svg.includes('font-size:20px'), style.svg)
  check('内联样式里的未登记属性被删掉', !style.svg.includes('text-rendering'), style.svg)

  const inl = repairSvg('<svg><text font-size="22px">x</text></svg>', contract)
  /* 带 px 的属性写法：只换数字，单位与写法原样保留（上游两种写法都认） */
  check('带 px 的属性写法也能换到阶梯上', inl.svg.includes('font-size="20px"') && !inl.svg.includes('22px'), inl.svg)
}

/* ── 就地修正：版面越界（最常见的打回原因） ────────────────────────────── */
console.log('\n[10] 版面越界就地修（省掉整页重问）')
{
  const { expandModuleBounds, parseOverflowErrors, rootGroups } = await import('../server/core/svg-bounds.mjs')
  const SIZE = { width: 1920, height: 1080 }
  /* 真实上游报错（qwen3.8-27b 跑批实测，原文照抄） */
  const err = "<text> (x=584, y=486; text='20') exceeds <g id=\"L\"> data-pptx-bounds " +
    'on the horizontal axis: content (584.0, 242.9)-(934.1, 586.1), container (96.0, 224.0)-(912.0, 744.0), ' +
    'overflow horizontal 2.7%, vertical 0.0% (error above 5%); expand the root module bounds into ' +
    'available non-overlapping space; otherwise reflow the text'

  const page = (rightX) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" width="1920" height="1080">
  <g id="L" data-pptx-bounds="96 224 816 520"><text x="584" y="486" font-size="337" fill="#fff">20</text></g>
  <g id="R" data-pptx-bounds="${rightX} 224 816 520"><text x="${rightX}" y="300" font-size="46" fill="#fff">右栏</text></g>
</svg>`

  const fixes = parseOverflowErrors([err])
  check('★ 上游的越界报错被认出来', fixes.length === 1 && fixes[0].groupId === 'L', JSON.stringify(fixes))
  check('容器与内容的数字被读进来了', fixes[0].container.r === 912 && fixes[0].content.r === 934.1, JSON.stringify(fixes[0]))

  const grown = expandModuleBounds(page(1008), fixes, { size: SIZE })
  check('★ 根模块的边界被扩到装得下内容', grown.svg.includes('data-pptx-bounds="96 224 838.1 520"'), grown.svg)
  check('旁边的根模块一个像素都没动', grown.svg.includes('data-pptx-bounds="1008 224 816 520"'), grown.svg)
  check('画面元素没有被改动', grown.svg.includes('<text x="584" y="486" font-size="337"'), grown.svg)
  check('改了什么被记下来了', grown.applied.length === 1 && grown.applied[0].id === 'L', JSON.stringify(grown.applied))

  /* 扩过去会压到邻居 —— 上游明确要求「扩到没有重叠的地方」，那就别扩。 */
  const blocked = expandModuleBounds(page(900), fixes, { size: SIZE })
  check('★ 扩过去会压到邻居就不扩（交给模型重排）', blocked.applied.length === 0 && blocked.skipped.length === 1, JSON.stringify(blocked))
  check('没扩的时候 SVG 原样返回', blocked.svg.includes('data-pptx-bounds="96 224 816 520"'), blocked.svg)

  /* 越出画布：版面真的排错了，扩边界救不了。 */
  const offCanvas = parseOverflowErrors([err.replace('content (584.0, 242.9)-(934.1, 586.1)', 'content (584.0, 242.9)-(1934.1, 586.1)')])
  const off = expandModuleBounds(page(1008), offCanvas, { size: SIZE })
  check('越出画布的不修', off.applied.length === 0 && /画布/.test(off.skipped[0]?.why || ''), JSON.stringify(off.skipped))

  /* 溢出太大：那不是「写小了一点」，是排错了。 */
  const big = parseOverflowErrors([err.replace('content (584.0, 242.9)-(934.1, 586.1)', 'content (584.0, 242.9)-(1244.1, 586.1)')])
  const bigOut = expandModuleBounds(page(1400), big, { size: SIZE })
  check('溢出过大的不修', bigOut.applied.length === 0 && /过大/.test(bigOut.skipped[0]?.why || ''), JSON.stringify(bigOut.skipped))

  check('根级 <g> 的扫描没变（根级两个、嵌套的不算）', rootGroups(page(1008)).length === 2, String(rootGroups(page(1008)).length))
}

/* ── 检查器的口径：只有 blocking 才拦页面 ───────────────────────────────── */
console.log('\n[11] 上游报告的二分口径（警告不该变成整页重问）')
{
  const { issuesFromReport } = await import('../server/core/pm-project.mjs')
  /* 上游报告的三类（checker.py 的 _provenance_categories）：
     blocking = 错误，introduced = 警告，inherited = 继承来的。 */
  const report = {
    categories: {
      blocking: { issues: [{ message: 'undeclared font-size 84 exceeds the sparse-display limit' }] },
      introduced: { issues: [{ message: 'Detected 1 paragraph-like line run(s) split across sibling <text> elements' }] },
      inherited: { issues: [{ message: 'prototype geometry inherited from the mirror source' }] },
    },
  }
  const r = issuesFromReport(report)
  check('★ blocking 才算错误', r.errors.length === 1 && /undeclared font-size/.test(r.errors[0]), JSON.stringify(r.errors))
  check('★ introduced（上游的警告）不当错误', r.errors.length === 1 && r.warnings.some((w) => /paragraph-like/.test(w)), JSON.stringify(r.warnings))
  check('inherited 只作提示', r.warnings.some((w) => /prototype geometry/.test(w)), JSON.stringify(r.warnings))

  /* 结构性根组（整幅底色）与上游一样不参与重叠判定。 */
  const { validateSvg } = await import('../server/core/design.mjs')
  const withBg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" width="1920" height="1080">
  <g id="bg" data-pptx-role="background" data-pptx-bounds="0 0 1920 1080"><rect x="0" y="0" width="1920" height="1080" fill="#0A111E"/></g>
  <g id="card" data-pptx-bounds="96 224 816 520"><text x="96" y="300" font-size="46" fill="#fff">正文</text></g>
</svg>`
  const bgVerdict = validateSvg(withBg, { width: 1920, height: 1080 }, [])
  check('★ 整幅底色压着内容不算重叠（与上游同一份名单）', bgVerdict.ok, JSON.stringify(bgVerdict.errors))
  const twoCards = withBg.replace('data-pptx-role="background" ', '').replace('0 0 1920 1080', '96 224 816 520')
  const cardsVerdict = validateSvg(twoCards, { width: 1920, height: 1080 }, [])
  check('两个内容根组重叠仍然算错', !cardsVerdict.ok && cardsVerdict.errors.some((e) => /重叠/.test(e)), JSON.stringify(cardsVerdict.errors))
}

/* ── 快路径不行时，升级成「想得深」再画一遍（不丢页） ──────────────────── */
console.log('\n[12] 关思考时画不出来 → 升级成想得深的慢路径')
if (convert.ok) {
  const native2 = createNative({ root: process.cwd(), workDir: 'tmp/test-design-work' })
  const seen = []
  const badStub = {
    model: 'stub',
    host: 'stub',
    async complete(messages, opts) {
      seen.push(opts && opts.body ? JSON.stringify(opts.body) : '(没有 body)')
      /* 永远给不出合格的 SVG：快路径与慢路径都会失败。 */
      return { text: '这不是 SVG', usage: { prompt_tokens: 1, completion_tokens: 1 }, truncated: false }
    },
  }
  const designer2 = createDesigner({ native: native2, convert })
  let out2 = null
  let thrown = null
  try {
    out2 = await designer2.design({
      provider: badStub,
      topic: '测试',
      title: '升级路径',
      outline: [{ title: '一页', bullets: ['一条'] }],
      size: { width: W, height: H },
      retries: 0,
      thinking: 'off',
    })
  } catch (e) {
    thrown = e
  }
  check('★ 快路径与慢路径各调过一次（画不出来就升级）', seen.length === 2, JSON.stringify(seen))
  check('★ 第一次是关思考、第二次是想得深',
    /"enable_thinking":false/.test(seen[0] || '') && /"enable_thinking":true/.test(seen[1] || ''), JSON.stringify(seen))
  /* 唯一一页画不出来时，整稿是**明确报错**（fail-closed），不是悄悄出一份残稿。 */
  check('画不出来时整稿明确报错（不静默出半份稿）',
    !!thrown && /没有通过编译前校验/.test(String(thrown.message || '')), String((thrown && thrown.message) || out2))
}

console.log('\n通过 ' + pass + '  失败 ' + fail)
if (bad.length) bad.forEach((b) => console.log('  - ' + b))
process.exit(fail ? 1 : 0)
