/* ============================================================================
   server/core/svg-bounds.mjs — 版面越界的**就地修正**
   ----------------------------------------------------------------------------
   问题：第 2 阶段每一页都要调一次模型（实测 100~900 秒），页面一旦被打回，
   就得**整页重问**一遍 —— 又是几百秒。而实测最常见的打回原因不是颜色也不是字号，
   是**版面几何越界**：

       <text> (x=584, y=486; text='20') exceeds <g id="L"> data-pptx-bounds
       on the horizontal axis: content (584.0, 242.9)-(934.1, 586.1),
       container (96.0, 224.0)-(912.0, 744.0), overflow horizontal 2.7%…

   那是模型把自己声明的模块区（data-pptx-bounds）写小了一点：画面上真的画到了
   934.1，声明的框却只到 912。上游的检查器 5% 以内当警告、超出当错误 —— 于是
   整页被打回。

   而上游**自己给出的修法**就是扩边界（checker.py 的 repair 文案）：
       "expand the root module bounds into available non-overlapping space;
        otherwise reflow the text"

   为什么这一刀值得砍：扩边界是**纯元数据改动** —— data-pptx-bounds 不参与渲染，
   画面一个像素都不动；而「重排文字」要模型再写一遍整页，几百秒。两条路殊途同归，
   成本差两个数量级。

   什么时候**不**能就地修（这些仍然是真问题，交给模型）：
     · 文字越出画布 —— 那是版面真的排错了，扩边界也救不了；
     · 扩完之后会和旁边的根模块重叠 —— 上游明确要求「扩到没有重叠的地方」，
       硬扩只是把一个错换成另一个错；
     · 溢出量太大（超过容器尺寸的 15%）—— 那不是「写小了一点」，是排错了。

   ============================================================================ */

/** 根级 <g> 的开头标签（靠深度扫描，嵌套实现组不管）。 */
export function rootGroups(svg) {
  const out = []
  let depth = 0
  const re = /<svg\b|<\/svg>|<g\b[^>]*?(\/?)>|<\/g>/gi
  let m
  while ((m = re.exec(String(svg || '')))) {
    const tok = m[0]
    if (/^<svg\b/i.test(tok)) { depth = 1; continue }
    if (tok === '</g>') { depth = Math.max(0, depth - 1); continue }
    if (/^<g\b/i.test(tok)) {
      if (depth === 1 && !m[1]) out.push(tok)
      if (!m[1]) depth += 1
      continue
    }
  }
  return out
}

const BOUNDS_RE = /data-pptx-bounds\s*=\s*"(-?[\d.]+) (-?[\d.]+) ([\d.]+) ([\d.]+)"/
const ID_RE = /\bid\s*=\s*"([^"]*)"/
const ROLE_RE = /data-pptx-role\s*=\s*"([^"]*)"/i

/* 上游给这些角色的根组开了「重叠豁免」（checker.py 的 _STRUCTURAL_ROLES）：
   整幅底色、页眉页脚、装饰件本来就压着内容，不该拿来挡别人的边界扩展。 */
const STRUCTURAL_ROLES = new Set([
  'background', 'chrome', 'decoration', 'footer', 'header', 'logo', 'page-number', 'watermark',
])

/** 一个根模块的声明边界：{tag, id, role, x, y, w, h, right, bottom}。 */
function readModule(tag) {
  const b = BOUNDS_RE.exec(tag)
  if (!b) return null
  const idm = ID_RE.exec(tag)
  const rolem = ROLE_RE.exec(tag)
  const x = Number(b[1]), y = Number(b[2]), w = Number(b[3]), h = Number(b[4])
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null
  return {
    tag, id: idm ? idm[1] : '', role: rolem ? rolem[1].trim().toLowerCase() : '',
    x, y, w, h, right: x + w, bottom: y + h,
  }
}

/* 上游的越界文案：
     {文字标签} exceeds <g id="L"> data-pptx-bounds on the {轴} axis:
       content (l, t)-(r, b), container (ol, ot)-(or, ob), overflow horizontal …
   数字都在文案里 —— 不用自己重算字体度量（那正是上游做得比自己好的部分）。 */
const OVERFLOW_RE =
  /exceeds <g id="([^"]+)"> data-pptx-bounds on the (?:horizontal|vertical) axis: content \((-?[\d.]+), (-?[\d.]+)\)-\((-?[\d.]+), (-?[\d.]+)\), container \((-?[\d.]+), (-?[\d.]+)\)-\((-?[\d.]+), (-?[\d.]+)\)/g

/**
 * 从上游检查器的报错里挑出「根模块边界装不下自己的文字」那几条。
 * 只认这一种：容器是**带 id 的根模块**（能改）；容器是画布或推断出来的框
 * （改不了），不在这里处理。
 */
export function parseOverflowErrors(errors) {
  const out = []
  for (const raw of errors || []) {
    const text = String(raw || '')
    OVERFLOW_RE.lastIndex = 0
    let m
    while ((m = OVERFLOW_RE.exec(text))) {
      const num = (i) => Number(m[i])
      out.push({
        groupId: m[1],
        content: { l: num(2), t: num(3), r: num(4), b: num(5) },
        container: { l: num(6), t: num(7), r: num(8), b: num(9) },
        message: text,
      })
    }
  }
  return out
}

const overlaps = (a, b) => {
  const w = Math.min(a.r, b.r) - Math.max(a.l, b.l)
  const h = Math.min(a.b, b.b) - Math.max(a.t, b.t)
  return { w, h }
}

/**
 * 把根模块的边界扩到刚好装下它的内容（并进还没被邻居占的地方）。
 *
 * @returns {{svg: string, applied: Array<{id:string, from:string, to:string}>, skipped: Array<{id:string, why:string}>}}
 */
export function expandModuleBounds(svg, fixes, opts = {}) {
  const size = opts.size || { width: 1920, height: 1080 }
  /* 扩太多的不修：超过容器尺寸这个比例就不是「写小了一点」，是排错了。
     25% 是实测出来的分界：实测两种没修上的情形 —— ①扩过去会压到旁边的根模块
     （那是真的没地方放，扩了只是把一个错换成另一个错）；②内容已经越过画布。
     这两种由下面两条规则挡住，与这个比例无关。 */
  const maxGrow = opts.maxGrowRatio === undefined ? 0.25 : opts.maxGrowRatio
  const tolerance = opts.tolerance === undefined ? 1 : opts.tolerance
  let out = String(svg || '')
  const applied = []
  const skipped = []

  for (const fix of fixes || []) {
    const { groupId, content, container } = fix
    const box = {
      l: Math.min(container.l, content.l),
      t: Math.min(container.t, content.t),
      r: Math.max(container.r, content.r),
      b: Math.max(container.b, content.b),
    }
    /* 越出画布的救不了：那是版面真的排错了。 */
    if (box.l < -tolerance || box.t < -tolerance || box.r > size.width + tolerance || box.b > size.height + tolerance) {
      skipped.push({ id: groupId, why: '内容越出画布，扩边界也救不了' })
      continue
    }
    const cw = container.r - container.l
    const ch = container.b - container.t
    /* 溢出量四个方向都要算：内容向左/上越界同样是溢出，只查右/下会让
       「往左排错了」绕过 maxGrow 阈值被直接扩界。 */
    const growW = cw > 0 ? Math.max(box.r - container.r, container.l - box.l) / cw : 0
    const growH = ch > 0 ? Math.max(box.b - container.b, container.t - box.t) / ch : 0
    if (growW > maxGrow || growH > maxGrow) {
      skipped.push({ id: groupId, why: `溢出量过大（横向 ${(growW * 100).toFixed(0)}% / 纵向 ${(growH * 100).toFixed(0)}%）` })
      continue
    }
    /* 找一个能放下的位置：先按「往内收」试，收不动就跳过（那是真重叠）。 */
    const target = { l: box.l, t: box.t, r: box.r, b: box.b }
    const modules = rootGroups(out).map(readModule).filter(Boolean)
    const me = modules.find((x) => x.id === groupId)
    if (!me) {
      skipped.push({ id: groupId, why: '页面上找不到这个根模块' })
      continue
    }
    const others = modules.filter((x) => x !== me)
    let blocked = null
    for (const o of others) {
      /* 结构性根组（整幅底色等）不参与重叠判定 —— 与上游同一份名单。 */
      if (STRUCTURAL_ROLES.has(o.role)) continue
      const ov = overlaps(target, { l: o.x, t: o.y, r: o.right, b: o.bottom })
      if (ov.w > tolerance && ov.h > tolerance) { blocked = o; break }
    }
    if (blocked) {
      skipped.push({ id: groupId, why: `扩过去会压到根模块 ${blocked.id || '(无 id)'}` })
      continue
    }
    /* 改写这个根模块的 data-pptx-bounds。
       ★ 属性顺序不能假设：模型可能写 <g id="x" data-pptx-bounds=…>，也可能写
       <g data-pptx-bounds=… id="x">。早先按「id 在前」去匹配，后一种写法就改不动
       （实测：页面照样被打回，而日志里看不出为什么没修上）。这里改成扫标签、
       按 id 认人，再在标签内部替换 bounds。 */
    const next = `${Math.round(target.l * 10) / 10} ${Math.round(target.t * 10) / 10} ` +
      `${Math.round((target.r - target.l) * 10) / 10} ${Math.round((target.b - target.t) * 10) / 10}`
    let patched = false
    out = out.replace(/<g\b[^>]*>/gi, (tag) => {
      if (patched) return tag
      const m = readModule(tag)
      if (!m || m.id !== groupId) return tag
      if (!/data-pptx-bounds\s*=\s*"/i.test(tag)) return tag
      patched = true
      return tag.replace(/data-pptx-bounds\s*=\s*"[^"]*"/i, `data-pptx-bounds="${next}"`)
    })
    if (!patched) {
      skipped.push({ id: groupId, why: '改不动这个根模块的边界属性' })
      continue
    }
    applied.push({ id: groupId, from: `${me.x} ${me.y} ${me.w} ${me.h}`, to: next })
  }
  return { svg: out, applied, skipped }
}
