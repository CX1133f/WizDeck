// 探针：slides 的数学引擎到底认哪些 LaTeX 写法（给 OMML→LaTeX 定映射用）
import { renderMath } from '../../slides/src/maths/index.ts'

const cases = [
  'x \\le y',
  'x \\leq y',
  'a \\% b',
  'a \\& b',
  'a \\# b',
  'a\\_b',
  'x^2 + \\sqrt{y}',
  '\\frac{a}{b}',
  '\\sum_{i=1}^{n} i',
  '\\int_0^1 x dx',
  '\\to',
  '\\rightarrow',
  'E = mc^2',
  '\\alpha \\times \\beta',
  '\\left( \\frac{a}{b} \\right)',
  '\\overline{x}',
  '\\hat{x}',
  '\\vec{v}',
  '\\begin{matrix} a & b \\\\ c & d \\end{matrix}',
  '\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}',
  '\\text{if } x > 0',
  '\\mathbb{R}',
  '\\operatorname{sin}',
  '\\ln x',
  '\\lim_{n \\to \\infty}',
  '\\boxed{x}',
  '\\underbrace{a+b}',
  '\\overbrace{a+b}',
  '\\dot{x}',
  '\\ddot{x}',
  '\\lceil x \\rceil',
  '\\lfloor x \\rfloor',
  '\\langle x \\rangle',
  '\\partial x',
  '\\nabla f',
  '\\infty',
  '\\cdot',
  '\\pm',
  '\\times',
  '\\div',
  '\\neq',
  '\\approx',
  '\\equiv',
  '\\subset',
  '\\cup',
  '\\cap',
  '\\in',
  '\\notin',
  '\\forall x',
  '\\exists y',
  '\\neg',
  '\\ldots',
  '\\cdots',
  '\\vdots',
  '\\cdots',
  '\\sqrt[3]{x}',
  '\\binom{n}{k}',
  '\\choose',
  'x \\cdot 10^{-6}',
  '\\overline{AB} \\parallel \\overline{CD}',
  '\\angle ABC',
  '\\therefore',
  '\\because',
  '\\%',
  '\\&',
]

for (const c of cases) {
  let out = null
  let err = null
  try {
    out = renderMath(c, { display: false, lenient: true })
  } catch (e) {
    err = String((e && e.message) || e)
  }
  const mark = err ? 'ERR ' : out ? 'ok  ' : 'NULL'
  const detail = err ? err : out ? `${out.length} chars` : 'no output'
  console.log(`${mark} ${JSON.stringify(c)} -> ${detail}`)
}
