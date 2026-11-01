/* design.mjs 的合同校验器单元测试（纯 node，不联网、不花额度）。
   每条断言都对应 vendor 契约的一条硬边界或一次实测到的编译拒绝。 */
import { validateSvg, extractSvg, contractPrompt, pagePrompt, DEFAULT_SIZE } from '../server/core/design.mjs'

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
const user = pagePrompt({ topic: '分数', outline: [{ title: '封面' }, { title: '概念', bullets: ['单位1'] }], index: 1, size: DEFAULT_SIZE })
check('★ 每页提示带页序并标出当前页', user.includes('▶') && user.includes('第 2 页'))
check('页提示带要点', user.includes('单位1'))
check('页提示带画布', user.includes('1920×1080'))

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

console.log('\n通过 ' + pass + '  失败 ' + fail)
if (bad.length) bad.forEach((b) => console.log('  - ' + b))
process.exit(fail ? 1 : 0)
