/* 设计契约（server/core/theme.mjs）+ 契约在生成链里的强制执行。
   全程桩模型，不联网、不烧额度。 */
import { parseColor, toHex, colorDistance, typeScale, buildContract, inventorySvg, auditSvg, contractLines } from '../server/core/theme.mjs'
import { createDesigner, validateSvg } from '../server/core/design.mjs'
import { loadConvert } from '../server/core/pptx.mjs'
import { createNative } from '../server/core/native.mjs'

let pass = 0, fail = 0
const bad = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { fail++; bad.push(name); console.log('  ✗ ' + name + '   ' + (detail ?? '')) }
}

const W = 1920, H = 1080
/* 夹具：正文颜色默认跟底色一样 —— 否则清点会正确地数出第二种颜色，
   断言「只有一个颜色」就变成在测夹具而不是测代码。 */
const svg = (fill, size, textFill = fill) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
  <rect id="bg" data-pptx-role="background" x="0" y="0" width="${W}" height="${H}" fill="${fill}"/>
  <g id="t" data-pptx-bounds="96 96 1400 160"><text x="96" y="180" font-size="${size}" fill="${textFill}">标题</text></g>
</svg>`

console.log('\n[1] 颜色工具')
check('hex 解析', toHex(parseColor('#2F80ED')) === '#2f80ed')
check('3 位缩写归一', toHex(parseColor('#abc')) === '#aabbcc')
check('rgba 带 alpha', parseColor('rgba(1,2,3,.5)').a === 0.5)
check('hsl 能解', toHex(parseColor('hsl(210, 80%, 50%)')).length === 7)
check('认不出来的返回 null', parseColor('not-a-color') === null)
check('同色距离为 0', colorDistance(parseColor('#123456'), parseColor('#123456')) === 0)
check('红蓝距离显著', colorDistance(parseColor('#ff0000'), parseColor('#0000ff')) > 300)

console.log('\n[2] 字号阶梯')
const scale = typeScale(H)
check('★ 正文不小于画布 2.4%', scale[0] >= Math.round(H * 0.024), JSON.stringify(scale))
check('★ 五档且递增', scale.length === 5 && scale.every((v, i) => i === 0 || v > scale[i - 1]), JSON.stringify(scale))

console.log('\n[3] 契约生成')
const contract = buildContract({
  theme: { background: '#FFFFFF', color: '#1E293B', accent: '#2F80ED', muted: '#5A6B82', surface: '#16273E' },
  outline: [{ title: '封面' }, { title: '要点' }],
  height: H,
})
check('★ 契约含 6 个颜色', contract.colors.length === 6, JSON.stringify(contract.colors))
check('★ 契约含 5 档字号', contract.sizes.length === 5, JSON.stringify(contract.sizes))
check('★ 每页都有页型', contract.kinds.length === 2 && contract.kinds[0] === 'cover', JSON.stringify(contract.kinds))
check('契约色板含主色（大小写不敏感）', contract.colors.map((c) => c.toLowerCase()).includes('#2f80ed'), JSON.stringify(contract.colors))
check('契约文案有三行', contractLines(contract).split('\n').length === 3, contractLines(contract))

console.log('\n[4] 页面清点与审计')
const inv = inventorySvg(svg('#2F80ED', 40))
check('清点出颜色', inv.colors.length === 1 && inv.colors[0].hex === '#2f80ed', JSON.stringify(inv.colors))
check('清点出字号', inv.sizes.length === 1 && inv.sizes[0].px === 40, JSON.stringify(inv.sizes))
check('半透明不进清单', inventorySvg(svg('rgba(0,0,0,.4)', 40)).colors.length === 0)
const off = auditSvg(svg('#C4472F', 18), contract)   /* 18px 不在阶梯里（阶梯是 26/40/62/96/148） */
check('★ 越界颜色被点到，并给出最近的契约值', off.colors.length === 1 && !!off.colors[0].nearest, JSON.stringify(off.colors))
check('★ 越界字号被点到', off.sizes.length === 1, JSON.stringify(off.sizes))
check('契约内的页不报越界', auditSvg(svg('#2F80ED', contract.sizes[1]), contract).offCount === 0)

console.log('\n[5] 契约在生成链里被执行（桩模型）')
const convert = await loadConvert({ root: process.cwd(), tmpDir: 'tmp/test-theme' })
check('TS 转换器可用', convert.ok, convert.error || '')
if (convert.ok) {
  const native = createNative({ root: process.cwd(), workDir: 'tmp/test-theme-work' })
  const seen = []
  let call = 0
  const stub = {
    model: 'stub', host: 'stub',
    async complete() {
      call += 1
      /* 第一次故意越界（用契约外的颜色），第二次改回合规值 —— 模型应该被回喂后改对 */
      const color = call === 1 ? '#C4472F' : '#2F80ED'
      const size = call === 1 ? 18 : contract.sizes[1]
      return {
        text: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
          <rect id="bg" data-pptx-role="background" x="0" y="0" width="${W}" height="${H}" fill="#16273E"/>
          <g id="t" data-pptx-bounds="96 96 1400 160"><text x="96" y="180" font-size="${size}" fill="${color}">标题</text></g>
        </svg>`,
        usage: { prompt_tokens: 1, completion_tokens: 1 }, truncated: false,
      }
    },
  }
  const designer = createDesigner({ native, convert, root: process.cwd() })
  let out = null
  let err = null
  try {
    out = await designer.design({
      provider: stub, topic: 't', title: 't',
      outline: [{ title: '第一页' }],
      theme: 'night', size: { width: W, height: H }, retries: 1,
      onEvent: (e) => seen.push(e),
    })
  } catch (e) { err = e }
  check('★ 越界被判为 page-invalid 并回喂', seen.some((e) => e.type === 'page-invalid' && /色板/.test(String(e.errors))), JSON.stringify(seen.map((e) => e.type)))
  check('★ 桩模型被叫了两次（第一次越界 → 回喂 → 改对）', call === 2, String(call))
  check('★ 页面最终被接受', !!out && out.slides === 1, err ? String(err.message) : 'no out')
  if (out) {
    const used = inventorySvg(out.pages[0].svg)
    check('★ 产物的颜色在契约内', used.colors.every((c) => contract.colors.map((x) => x.toLowerCase()).includes(c.hex.toLowerCase())), JSON.stringify(used.colors))
    check('★ 产物的字号在阶梯内', used.sizes.every((s) => contract.sizes.includes(s.px)), JSON.stringify(used.sizes))
    check('回读出的文档仍带真文本', (out.doc.slides[0].elements || []).some((e) => e.type === 'text'))
  }
}

console.log('\n[6] vendor 检查器的判定会被回喂（编译器同一套判定）')
/* 手写校验器测不到文本溢出、字面几何长度、组透明度这些；生成物最后要过的就是
   编译器，所以每页必须先过 vendor 的 svg_quality_checker.py。
   桩模型第一次给出「两个根组 bounds 重叠」的页 —— 契约层面完全合规（颜色字号都在
   契约内），只有检查器会拦下来。期望：判 page-invalid、回喂原文、第二次改对。 */
{
  const convert6 = await loadConvert({ root: process.cwd(), tmpDir: 'tmp/test-theme-qc' })
  const native6 = createNative({ root: process.cwd(), workDir: 'tmp/test-theme-work-qc' })
  const designer2 = createDesigner({ native: native6, convert: convert6, root: process.cwd() })
  let call2 = 0
  const seen2 = []
  const stub2 = {
    model: 'stub', host: 'stub',
    async complete() {
      call2 += 1
      const bad = call2 === 1
      /* 第一次：只有一个根组（我的校验器查不到重叠，所以放行），但文字比它的
         bounds 高出 1.6px —— 只有 vendor 检查器会拒（它连 0.8% 溢出都不放过）。
         第二次：bounds 放宽，文字完全落在里面。 */
      const a = bad
        ? '<g id="a" data-pptx-bounds="100 100 800 200"><text x="100" y="180" font-size="96" fill="#2F80ED">标题</text></g>'
        : '<g id="a" data-pptx-bounds="100 60 800 260"><text x="100" y="200" font-size="96" fill="#2F80ED">标题</text></g>'
      const b = '<g id="b" data-pptx-bounds="100 400 800 260"><text x="100" y="500" font-size="40" fill="#2F80ED">另一块</text></g>'
      return {
        text: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
          <rect id="bg" data-pptx-role="background" x="0" y="0" width="${W}" height="${H}" fill="#16273E"/>
          ${a}${b}
        </svg>`,
        usage: { prompt_tokens: 1, completion_tokens: 1 }, truncated: false,
      }
    },
  }
  let out2 = null
  try {
    out2 = await designer2.design({
      provider: stub2, topic: 't', title: 't', outline: [{ title: '第一页' }],
      theme: 'night', size: { width: W, height: H }, retries: 1,
      onEvent: (e) => seen2.push(e),
    })
  } catch { /* 下面断言 */ }
  const invalids = seen2.filter((e) => e.type === 'page-invalid')
  const allErrs = invalids.flatMap((e) => e.errors || [])
  check('★ 检查器把「文字超出 bounds」判成 page-invalid（编译器同一套判定）',
    allErrs.some((m) => /exceeds .*data-pptx-bounds/.test(String(m))),
    JSON.stringify(allErrs).slice(0, 300))
  check('★ 桩模型被回喂后重画（第二次不重叠）', call2 === 2, String(call2))
  check('★ 改对后被接受', !!out2 && out2.slides === 1, 'no out')
}

console.log('\n通过 ' + pass + '  失败 ' + fail)
if (bad.length) bad.forEach((b) => console.log('  - ' + b))
process.exit(fail ? 1 : 0)
