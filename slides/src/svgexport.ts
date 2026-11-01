// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
//
// THE MODEL → ppt-master CONTRACT SVG — the high-fidelity way out.
//
// WHY A SECOND WRITER. The zero-dependency writer (convert/src/pptx-write)
// turns a deck into a .pptx with no Python and no network: real tables, real
// charts, real text boxes. What it cannot do is a real EQUATION, and it says
// so in the report instead of pretending. The high-fidelity way out is
// ppt-master: a page of SVG becomes a .pptx with native formulas, custGeom
// paths and editable tables — but it only reads one narrow SVG "contract".
//
// THE CONTRACT, IN ONE PARAGRAPH. The root <svg> carries the canvas
// ("0 0 W H"). Plain shapes and text are FLAT root primitives — a <rect>, a
// <text> — because ppt-master's flat page treats them as slide furniture, not
// as modules. Three things are NOT flat: a TABLE, a CHART and a FORMULA are
// <g> groups that carry the box they occupy (data-pptx-bounds), the kind of
// native object they are (data-pptx-replace-with), and a
// <metadata type="application/json"> payload that IS the object. The visible
// approximation inside the group is only a fallback for viewers that do not
// replace it.
//
// WHAT THIS MODULE IS NOT. It is not a renderer. It reads the MODEL for
// geometry and semantics, and asks the browser for one thing the model does
// not have: where the text lines actually fell. A deck's words are laid out
// by the browser; this file measures that layout and writes it down, so the
// text lands where the author saw it.
//
// WHAT IS APPROXIMATED, AND SAID SO. Every approximation is a warning, and
// the warnings travel with the export: a rotated shape keeps its rotation
// (the group is rotated), but an image crop, an element shadow, a blend mode
// and a code block's syntax colouring do not survive the contract. The list
// is short because the contract is short — not because the losses were
// hidden.

import { renderSlide, sanitizeHtml, resolveFields, fieldContext, assetSrc } from './render.ts'
import { resolveMathHtml } from './maths/delimiters.ts'
import type {
  ChartElement, CodeElement, ImageElement, MediaElement,
  ShapeElement, Slide, SlideElement, SvgElement, TableElement, TextElement,
  WizDeckDoc,
} from './model.ts'

const SVG_NS = 'http://www.w3.org/2000/svg'

/** One page of contract SVG. */
export interface ContractSlide {
  index: number
  name: string
  svg: string
}

export interface ContractExport {
  slides: ContractSlide[]
  /** one line per thing the contract could not carry */
  warnings: string[]
}

export interface ContractExportOpts {
  /** progress: (pageIndex, pageCount) */
  onProgress?: (i: number, n: number) => void
  /** a label for the warnings, e.g. "第 3 页" */
  label?: (i: number, n: number) => string
}

// --- small helpers ----------------------------------------------------------

const r2 = (v: number): number => Math.round(v * 100) / 100

const esc = (s: string): string =>
  String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

function attrStr(obj: Record<string, string | number | undefined>): string {
  let out = ''
  for (const k of Object.keys(obj)) {
    const v = obj[k]
    if (v === undefined || v === '') continue
    out += ` ${k}="${esc(String(v))}"`
  }
  return out
}

interface Box { x: number; y: number; w: number; h: number }

/** #rrggbb / #rgb → #rrggbb; anything else is passed through (the compiler
 *  accepts CSS colours too, but hex is what the contract prefers). */
function hex(color: string): string {
  const c = String(color || '').trim()
  if (/^#[0-9a-f]{6}$/i.test(c)) return c.toUpperCase()
  if (/^#[0-9a-f]{3}$/i.test(c)) {
    return ('#' + c.slice(1).split('').map((ch) => ch + ch).join('')).toUpperCase()
  }
  return c
}

/** A file-safe page name. */
function safeName(s: string): string {
  return String(s || '').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'slide'
}

/** The plain text of an html fragment (tables carry html, the contract wants
 *  words). */
function plainText(html: string): string {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li|tr)>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

// --- the text measurement ----------------------------------------------------

interface MeasuredLine {
  text: string
  left: number
  right: number
  top: number
  bottom: number
  fontSize: number
  family: string
  weight: number
  italic: boolean
  color: string
  anchor: 'start' | 'middle' | 'end'
  letterSpacing: number
}

/**
 * Where the text actually fell.
 *
 * The model has no line boxes: the browser decides where a paragraph wraps.
 * So the lines are read back from the rendered DOM — one rectangle per line,
 * per character, grouped by the line's top edge. A character with no box (a
 * collapsed space at a line end) is skipped rather than guessed at.
 *
 * Text inside a <math> element is skipped: a formula is not prose, it is
 * exported as a native formula.
 */
function measureLines(root: HTMLElement): MeasuredLine[] {
  const doc = root.ownerDocument
  const win = doc.defaultView
  if (!doc || !win) return []
  const out: MeasuredLine[] = []
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node: Node | null
  while ((node = walker.nextNode())) {
    const text = node as Text
    const parent = text.parentElement
    if (!parent) continue
    if (parent.closest('math')) continue
    const value = text.nodeValue || ''
    if (!value.trim()) continue
    const cs = win.getComputedStyle(parent)
    const fontSize = parseFloat(cs.fontSize) || 16
    const weight = parseInt(cs.fontWeight, 10) || 400
    const anchor: MeasuredLine['anchor'] =
      cs.textAlign === 'center' ? 'middle' : (cs.textAlign === 'right' || cs.textAlign === 'end') ? 'end' : 'start'

    let cur: { start: number; end: number; left: number; right: number; top: number; bottom: number } | null = null
    let curTop = 0
    const flush = (): void => {
      if (!cur) return
      const content = value.slice(cur.start, cur.end).replace(/\s+/g, ' ').trim()
      if (content) {
        out.push({
          text: content,
          left: cur.left, right: cur.right, top: cur.top, bottom: cur.bottom,
          fontSize,
          family: (cs.fontFamily || '').split(',')[0].trim().replace(/^["']|["']$/g, '') || 'Microsoft YaHei',
          weight,
          italic: /italic|oblique/.test(cs.fontStyle || ''),
          color: hex(cs.color || '#000000'),
          anchor,
          letterSpacing: parseFloat(cs.letterSpacing || '0') || 0,
        })
      }
      cur = null
    }

    for (let i = 0; i < value.length; i++) {
      const range = doc.createRange()
      range.setStart(text, i)
      range.setEnd(text, i + 1)
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0.2 || r.height > 0.2)
      if (!rects.length) continue
      const r = rects[0]
      if (!cur) {
        cur = { start: i, end: i + 1, left: r.left, right: r.right, top: r.top, bottom: r.bottom }
        curTop = r.top
        continue
      }
      if (Math.abs(r.top - curTop) > 1.5) {
        cur.end = i
        flush()
        cur = { start: i, end: i + 1, left: r.left, right: r.right, top: r.top, bottom: r.bottom }
        curTop = r.top
        continue
      }
      cur.end = i + 1
      cur.left = Math.min(cur.left, r.left)
      cur.right = Math.max(cur.right, r.right)
      cur.top = Math.min(cur.top, r.top)
      cur.bottom = Math.max(cur.bottom, r.bottom)
    }
    flush()
  }
  return out
}

// --- the per-page context ----------------------------------------------------

interface PageCtx {
  doc: WizDeckDoc
  slide: Slide
  /** the slide surface's own box, so every coordinate is page-absolute */
  origin: DOMRect
  defs: string[]
  warnings: string[]
  gradSeq: number
  label: string
}

/** A linear gradient as a <defs> entry; returns the url(#id) reference. */
function gradientRef(g: { angle: number; stops: Array<{ at: number; color: string }> }, ctx: PageCtx): string {
  const id = `wizdeck-grad-${ctx.gradSeq++}`
  // CSS angle convention (0deg = bottom→top) → SVG gradient direction
  const rad = ((g.angle ?? 180) * Math.PI) / 180
  const dx = Math.sin(rad) / 2
  const dy = -Math.cos(rad) / 2
  const stops = g.stops.map((s) =>
    `<stop offset="${r2(Math.min(Math.max(s.at, 0), 1))}" stop-color="${esc(hex(s.color))}"/>`).join('')
  ctx.defs.push(`<linearGradient id="${id}" x1="${r2(0.5 - dx)}" y1="${r2(0.5 - dy)}" x2="${r2(0.5 + dx)}" y2="${r2(0.5 + dy)}">${stops}</linearGradient>`)
  return `url(#${id})`
}

/** The marker group a semantic object (table / chart / formula) is written
 *  as: the box, the kind, and the payload that IS the object. */
function markerGroup(kind: string, meta: unknown, box: Box, id: string, approx: string): string {
  const attrs: Record<string, string | number> = {
    id,
    'data-pptx-bounds': [r2(box.x), r2(box.y), r2(box.w), r2(box.h)].join(' '),
    'data-pptx-replace-with': kind,
  }
  if (kind === 'formula') {
    attrs['data-pptx-x'] = r2(box.x)
    attrs['data-pptx-y'] = r2(box.y)
    attrs['data-pptx-width'] = r2(box.w)
    attrs['data-pptx-height'] = r2(box.h)
  } else {
    /* The metadata and the visible approximation come from the SAME model, so
     * the JSON is the authority — no fallback hash, or the compiler would
     * refuse to replace a preview that does not match its baseline. */
    attrs['data-pptx-native-authority'] = 'json'
  }
  return `<g${attrStr(attrs)}>${approx}<metadata type="application/json">${esc(JSON.stringify(meta))}</metadata></g>`
}

// --- per-type emitters -------------------------------------------------------

function emitText(node: HTMLElement, out: string[], ctx: PageCtx): void {
  const lines = measureLines(node)
  for (const line of lines) {
    const ink = line.bottom - line.top
    const baseline = line.top + (ink - line.fontSize) / 2 + line.fontSize * 0.8
    const x = line.anchor === 'middle' ? (line.left + line.right) / 2 : line.anchor === 'end' ? line.right : line.left
    const attrs: Record<string, string | number> = {
      'font-family': line.family,
      'font-size': r2(line.fontSize),
      x: r2(x - ctx.origin.left),
      y: r2(baseline - ctx.origin.top),
      fill: line.color,
    }
    if (line.weight && line.weight !== 400) attrs['font-weight'] = String(line.weight)
    if (line.italic) attrs['font-style'] = 'italic'
    if (line.anchor !== 'start') attrs['text-anchor'] = line.anchor
    if (line.letterSpacing) attrs['letter-spacing'] = r2(line.letterSpacing)
    out.push(`<text${attrStr(attrs)}>${esc(line.text)}</text>`)
  }
}

/** The formulas in a text element, in DOCUMENT order.
 *
 * slides' own scanner finds the formulas; this asks it for the source of each
 * one. The scanner applies its display rule before its inline rule, so the
 * order it reports is not the order they appear in — so the sources are
 * stamped with placeholders and read back off the result, which IS in
 * document order.
 */
function formulasOf(el: TextElement, ctx: PageCtx): Array<{ src: string; display: boolean }> {
  const found: Array<{ src: string; display: boolean }> = []
  const html = sanitizeHtml(resolveFields(el.html, fieldContext(ctx.doc, ctx.slide)))
  let out = ''
  try {
    out = resolveMathHtml(html, (src, display) => {
      found.push({ src, display })
      return `F${found.length - 1}`
    })
  } catch {
    return []
  }
  const order: number[] = []
  const re = /F(\d+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(out))) order.push(Number(m[1]))
  return order.map((i) => found[i]).filter(Boolean)
}

function emitFormulas(node: HTMLElement, el: TextElement, out: string[], ctx: PageCtx, idx: number): void {
  const formulas = formulasOf(el, ctx)
  if (!formulas.length) return
  const maths = Array.from(node.querySelectorAll('math'))
  formulas.forEach((f, k) => {
    const m = maths[k]
    let box: Box = { x: 0, y: 0, w: el.w, h: el.h }
    if (m) {
      const r = m.getBoundingClientRect()
      box = {
        x: r.left - ctx.origin.left,
        y: r.top - ctx.origin.top,
        w: r.width,
        h: r.height,
      }
    }
    /* ppt-master's native formula path takes BLOCK formulas only. An inline
     * one is exported as its LaTeX text instead — visible, not editable as an
     * equation — and the export says so. */
    if (!f.display) {
      ctx.warnings.push(`${ctx.label}：行内公式按 LaTeX 文字导出（原生公式只支持块级）`)
      out.push(`<text${attrStr({
        'font-family': el.fontFamily || ctx.doc.theme.fontFamily,
        'font-size': r2(el.fontSize),
        x: r2(box.x), y: r2(box.y + el.fontSize * 0.9),
        fill: hex(el.color),
      })}>${esc(f.src)}</text>`)
      return
    }
    const meta = {
      latex: f.src,
      display: 'block',
      font_size: r2(el.fontSize),
      color: hex(el.color),
      align: el.align,
    }
    const approx = `<text${attrStr({
      'font-family': el.fontFamily || ctx.doc.theme.fontFamily,
      'font-size': r2(el.fontSize),
      x: r2(box.x), y: r2(box.y + el.fontSize * 0.9),
      fill: hex(el.color),
    })}>${esc(f.src)}</text>`
    out.push(markerGroup('formula', meta, box, `el-${idx}-formula-${k + 1}`, approx))
  })
}

function emitShape(el: ShapeElement, box: Box, out: string[], ctx: PageCtx): void {
  const sw = el.strokeWidth || 0
  const inset = sw / 2
  const fill = el.fillGradient && el.fillGradient.stops.length
    ? gradientRef(el.fillGradient, ctx)
    : hex(el.fill)
  const attrs: Record<string, string | number> = {}
  let tag = 'rect'
  let d = ''

  switch (el.shape) {
    case 'rect':
      attrs.x = r2(box.x + inset)
      attrs.y = r2(box.y + inset)
      attrs.width = r2(Math.max(box.w - sw, 0))
      attrs.height = r2(Math.max(box.h - sw, 0))
      if (el.radius) { attrs.rx = r2(el.radius); attrs.ry = r2(el.radius) }
      break
    case 'ellipse':
      tag = 'ellipse'
      attrs.cx = r2(box.x + box.w / 2)
      attrs.cy = r2(box.y + box.h / 2)
      attrs.rx = r2(Math.max(box.w / 2 - inset, 0))
      attrs.ry = r2(Math.max(box.h / 2 - inset, 0))
      break
    case 'triangle':
      tag = 'polygon'
      d = `${r2(box.x + box.w / 2)},${r2(box.y + inset)} ${r2(box.x + box.w - inset)},${r2(box.y + box.h - inset)} ${r2(box.x + inset)},${r2(box.y + box.h - inset)}`
      break
    case 'arrow': {
      tag = 'polygon'
      const shaftH = box.h * 0.44
      const y0 = box.y + (box.h - shaftH) / 2
      const headW = Math.min(box.w * (el.heads === 2 ? 0.3 : 0.38), box.h)
      if (el.heads === 2) {
        d = `${r2(box.x)},${r2(box.y + box.h / 2)} ${r2(box.x + headW)},${r2(box.y)} ${r2(box.x + headW)},${r2(y0)} ${r2(box.x + box.w - headW)},${r2(y0)} ${r2(box.x + box.w - headW)},${r2(box.y)} ${r2(box.x + box.w)},${r2(box.y + box.h / 2)} ${r2(box.x + box.w - headW)},${r2(box.y + box.h)} ${r2(box.x + box.w - headW)},${r2(y0 + shaftH)} ${r2(box.x + headW)},${r2(y0 + shaftH)} ${r2(box.x + headW)},${r2(box.y + box.h)}`
      } else {
        d = `${r2(box.x)},${r2(y0)} ${r2(box.x + box.w - headW)},${r2(y0)} ${r2(box.x + box.w - headW)},${r2(box.y)} ${r2(box.x + box.w)},${r2(box.y + box.h / 2)} ${r2(box.x + box.w - headW)},${r2(box.y + box.h)} ${r2(box.x + box.w - headW)},${r2(y0 + shaftH)} ${r2(box.x)},${r2(y0 + shaftH)}`
      }
      break
    }
    case 'line': {
      tag = 'line'
      const lw = Math.max(sw, 2)
      attrs.x1 = r2(box.x + inset)
      attrs.y1 = r2(box.y + box.h / 2)
      attrs.x2 = r2(box.x + box.w - inset)
      attrs.y2 = r2(box.y + box.h / 2)
      attrs.stroke = hex(el.fill)
      attrs['stroke-width'] = r2(lw)
      attrs['stroke-linecap'] = el.strokeStyle === 'dashed' ? 'butt' : 'round'
      break
    }
    case 'path': {
      tag = 'path'
      const pb = el.pathBox ?? [0, 0, box.w, box.h]
      const sx = box.w / (pb[2] || 1)
      const sy = box.h / (pb[3] || 1)
      attrs.d = el.d ?? ''
      attrs.transform = `translate(${r2(box.x - pb[0] * sx)} ${r2(box.y - pb[1] * sy)}) scale(${r2(sx)} ${r2(sy)})`
      break
    }
  }

  if (tag !== 'line') {
    attrs.fill = fill
    if (el.stroke && el.stroke !== 'transparent' && sw > 0) {
      attrs.stroke = hex(el.stroke)
      attrs['stroke-width'] = r2(sw)
      if (el.strokeStyle === 'dashed') attrs['stroke-dasharray'] = `${r2(Math.max(sw * 2.4, 7))} ${r2(Math.max(sw * 1.8, 5))}`
      if (el.strokeStyle === 'dotted') {
        attrs['stroke-dasharray'] = `0.1 ${r2(Math.max(sw * 2.2, 5))}`
        attrs['stroke-linecap'] = 'round'
      }
    }
  }
  const body = tag === 'polygon'
    ? `<polygon${attrStr(attrs)} points="${d}"/>`
    : `<${tag}${attrStr(attrs)}/>`
  out.push(body)
}

function emitImage(el: ImageElement, box: Box, out: string[], ctx: PageCtx): void {
  const src = assetSrc(ctx.doc, el.src)
  if (!src) {
    ctx.warnings.push(`${ctx.label}：有一张图片没有可用的数据，导出为占位框`)
    out.push(`<rect${attrStr({
      x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h),
      fill: '#EEF2F7', stroke: '#9AA3AD', 'stroke-width': 1,
    })}/>`)
    return
  }
  const par = el.fit === 'cover' ? 'xMidYMid slice' : el.fit === 'fill' ? 'none' : 'xMidYMid meet'
  out.push(`<image${attrStr({
    x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h),
    preserveAspectRatio: par, href: src,
  })}/>`)
  if (el.crop) ctx.warnings.push(`${ctx.label}：图片的裁剪没有带进高保真导出`)
}

function emitTable(el: TableElement, box: Box, out: string[], idx: number): void {
  const style = el.style
  const cell = (c: TableElement['rows'][number]['cells'][number], isHeader: boolean) => ({
    text: plainText(c.html),
    fill: hex(c.bg ?? (isHeader ? style.headerBg : (style.zebra ? style.zebra : '#FFFFFF'))),
    color: hex(c.color ?? (isHeader ? style.headerColor : style.color)),
    bold: !!c.bold || (isHeader && style.fontSize > 0),
    font_size: r2(style.fontSize),
    align: c.align ?? 'left',
    valign: 'middle',
  })
  const headerRow = el.header && el.rows.length ? el.rows[0].cells.map((c) => cell(c, true)) : []
  const bodyRows = (el.header && el.rows.length ? el.rows.slice(1) : el.rows)
    .map((r) => r.cells.map((c) => cell(c, false)))
  const meta = {
    schema: 'ppt-master.semantic-table.v2',
    x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h),
    columns: headerRow,
    rows: bodyRows,
    header_rows: el.header ? 1 : 0,
  }
  out.push(markerGroup('table', meta, box, `el-${idx}-table`, drawTableApprox(meta, style)))
}

/** The visible fallback of a table: a grid of cells. */
function drawTableApprox(meta: { columns: unknown[]; rows: unknown[][]; x: number; y: number; width: number; height: number }, style: TableElement['style']): string {
  const cols = meta.columns as Array<Record<string, unknown>>
  const rows = meta.rows as Array<Array<Record<string, unknown>>>
  const all = [cols, ...rows]
  if (!cols.length) return ''
  const cw = meta.width / cols.length
  const rh = meta.height / Math.max(1, all.length)
  const out: string[] = []
  all.forEach((row, ri) => {
    for (let ci = 0; ci < cols.length; ci++) {
      const c = (row[ci] ?? {}) as Record<string, unknown>
      const x = meta.x + ci * cw
      const y = meta.y + ri * rh
      out.push(`<rect${attrStr({
        x: r2(x), y: r2(y), width: r2(cw), height: r2(rh),
        fill: String(c.fill || '#FFFFFF'), stroke: hex(style.borderColor), 'stroke-width': r2(style.borderWidth),
      })}/>`)
      const text = String(c.text || '')
      if (text) {
        const anchor = c.align === 'center' ? 'middle' : c.align === 'right' ? 'end' : 'start'
        const tx = c.align === 'center' ? x + cw / 2 : c.align === 'right' ? x + cw - 6 : x + 6
        out.push(`<text${attrStr({
          'font-size': r2(Number(c.font_size || 16)),
          fill: String(c.color || '#000000'),
          'text-anchor': anchor,
          x: r2(tx), y: r2(y + rh / 2 + (Number(c.font_size || 16)) * 0.35),
        })}>${esc(text)}</text>`)
      }
    }
  })
  return out.join('')
}

function emitChart(el: ChartElement, box: Box, out: string[], ctx: PageCtx, idx: number): void {
  const option = (el.option ?? {}) as Record<string, unknown>
  const seriesRaw = Array.isArray(option.series) ? option.series : []
  const series = seriesRaw.map((s) => {
    const o = (s ?? {}) as Record<string, unknown>
    const data = Array.isArray(o.data) ? o.data : []
    return {
      name: String(o.name ?? ''),
      values: data.map((v) => (Array.isArray(v) ? Number(v[1] ?? 0) : Number(v) || 0)),
    }
  })
  const xAxis = (option.xAxis ?? {}) as Record<string, unknown>
  const categories = Array.isArray(xAxis.data) ? xAxis.data.map(String) : []
  if (!series.length || !categories.length) {
    ctx.warnings.push(`${ctx.label}：图表没有可导出的数据，导出为占位框`)
    out.push(`<rect${attrStr({
      x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h),
      fill: '#F4F7FB', stroke: '#9AA3AD', 'stroke-width': 1,
    })}/>`)
    return
  }
  const preset = String(el.preset ?? 'bar')
  const type = preset === 'line' ? 'line' : preset === 'pie' ? 'pie' : preset === 'scatter' ? 'scatter' : 'column'
  const meta = {
    x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h),
    name: '图表', type, categories, series,
  }
  out.push(markerGroup('chart', meta, box, `el-${idx}-chart`, drawChartApprox(meta, series, type)))
}

/** The visible fallback of a chart: bars, a line or a disc. */
function drawChartApprox(meta: { x: number; y: number; width: number; height: number }, series: Array<{ values: number[] }>, type: string): string {
  const pad = 30
  const w = meta.width - pad * 2
  const h = meta.height - pad * 2
  const values = series.flatMap((s) => s.values)
  const max = Math.max(1, ...values)
  const n = Math.max(1, series[0]?.values.length ?? 1)
  const colors = ['#2F80ED', '#F2994A', '#27AE60', '#E05A64']
  const out: string[] = [`<rect${attrStr({ x: r2(meta.x), y: r2(meta.y), width: r2(meta.width), height: r2(meta.height), fill: '#FFFFFF' })}/>`]
  if (type === 'pie') {
    out.push(`<ellipse${attrStr({
      cx: r2(meta.x + meta.width / 2), cy: r2(meta.y + meta.height / 2),
      rx: r2(h / 2), ry: r2(h / 2), fill: '#DBE4F3',
    })}/>`)
    return out.join('')
  }
  if (type === 'line') {
    series.forEach((s, si) => {
      const d = s.values.map((v, i) => {
        const x = meta.x + pad + (w / Math.max(1, n - 1)) * i
        const y = meta.y + pad + h - (v / max) * h
        return `${i ? 'L' : 'M'}${r2(x)},${r2(y)}`
      }).join(' ')
      out.push(`<path${attrStr({ d, fill: 'none', stroke: colors[si % colors.length], 'stroke-width': 3 })}/>`)
    })
    return out.join('')
  }
  const bw = (w / n) / Math.max(1, series.length) * 0.7
  series.forEach((s, si) => {
    s.values.forEach((v, i) => {
      const x = meta.x + pad + (w / n) * i + ((w / n) * (si + 0.15)) / Math.max(1, series.length)
      const bh = (v / max) * h
      out.push(`<rect${attrStr({
        x: r2(x), y: r2(meta.y + pad + h - bh), width: r2(bw), height: r2(bh),
        fill: colors[si % colors.length],
      })}/>`)
    })
  })
  return out.join('')
}

function emitCode(el: CodeElement, box: Box, out: string[], ctx: PageCtx): void {
  ctx.warnings.push(`${ctx.label}：代码块按纯文本导出（语法高亮不保留）`)
  const family = el.fontFamily || 'Consolas, Menlo, monospace'
  const lines = String(el.content || '').split('\n')
  const lh = el.fontSize * (el.lineHeight || 1.4)
  lines.forEach((line, i) => {
    if (!line.trim()) return
    out.push(`<text${attrStr({
      'font-family': family,
      'font-size': r2(el.fontSize),
      x: r2(box.x + 10),
      y: r2(box.y + el.fontSize + i * lh),
      fill: hex(el.color),
    })}>${esc(line)}</text>`)
  })
}

function emitSvg(el: SvgElement, box: Box, out: string[], ctx: PageCtx): void {
  const markup = el.markup || ''
  if (!markup.trim()) {
    ctx.warnings.push(`${ctx.label}：有一个空的 SVG 元素，导出为占位框`)
    return
  }
  ctx.warnings.push(`${ctx.label}：SVG 元素导出为图片（不再是可编辑的矢量形状）`)
  const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`
  out.push(`<image${attrStr({
    x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h),
    preserveAspectRatio: 'xMidYMid meet', href: src,
  })}/>`)
}

function emitMedia(el: MediaElement, box: Box, out: string[], ctx: PageCtx): void {
  if (el.poster) {
    const src = assetSrc(ctx.doc, el.poster)
    if (src) {
      out.push(`<image${attrStr({
        x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h),
        preserveAspectRatio: 'xMidYMid meet', href: src,
      })}/>`)
      return
    }
  }
  ctx.warnings.push(`${ctx.label}：媒体元素没有封面，导出为占位框`)
  out.push(`<rect${attrStr({
    x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h),
    fill: '#0B0F14', stroke: '#4C8FF0', 'stroke-width': 1,
  })}/>`)
}

function emitEmbed(box: Box, out: string[], ctx: PageCtx): void {
  ctx.warnings.push(`${ctx.label}：嵌入的应用导出为占位框（.pptx 里没有它）`)
  out.push(`<rect${attrStr({
    x: r2(box.x), y: r2(box.y), width: r2(box.w), height: r2(box.h),
    fill: '#F4F7FB', stroke: '#9AA3AD', 'stroke-width': 1,
  })}/>`)
}

// --- the page ----------------------------------------------------------------

/** One page of the model → one page of contract SVG. */
async function slideToContractSvg(doc: WizDeckDoc, slide: Slide, index: number): Promise<{ svg: string; warnings: string[] }> {
  const label = `第 ${index} 页`
  const warnings: string[] = []
  const host = document.createElement('div')
  host.style.cssText =
    `position:fixed;left:-30000px;top:0;width:${doc.size.width}px;height:${doc.size.height}px;` +
    'overflow:hidden;visibility:hidden;pointer-events:none;'
  const surface = renderSlide(slide, doc, { fields: fieldContext(doc, slide) })
  host.appendChild(surface)
  document.body.appendChild(host)

  try {
    /* Fonts settle → the line boxes settle → measure. A fallback face has
     * different metrics, so measuring before the fonts land would put every
     * line in the wrong place. */
    if (document.fonts && document.fonts.ready) {
      try { await document.fonts.ready } catch { /* ignore */ }
    }
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 30)))

    const origin = surface.getBoundingClientRect()
    const ctx: PageCtx = { doc, slide, origin, defs: [], warnings, gradSeq: 0, label }
    const body: string[] = []

    /* The background: one flat rect at the very bottom. */
    const bg = slide.background
    if (bg && bg !== 'transparent') {
      body.push(`<rect${attrStr({ width: r2(doc.size.width), height: r2(doc.size.height), fill: hex(bg) })}/>`)
    }

    const nodes = Array.from(surface.children) as HTMLElement[]
    nodes.forEach((node, i) => {
      const el = slide.elements[i] as SlideElement | undefined
      if (!el) return
      const rect = node.getBoundingClientRect()
      const box: Box = {
        x: rect.left - origin.left,
        y: rect.top - origin.top,
        w: rect.width,
        h: rect.height,
      }
      if (box.w < 0.5 || box.h < 0.5) return
      const out: string[] = []
      const idx = i + 1

      switch (el.type) {
        case 'text':
          emitText(node, out, ctx)
          emitFormulas(node, el, out, ctx, idx)
          break
        case 'shape':
          emitShape(el, box, out, ctx)
          break
        case 'image':
          emitImage(el, box, out, ctx)
          break
        case 'table':
          emitTable(el, box, out, idx)
          break
        case 'chart':
          emitChart(el, box, out, ctx, idx)
          break
        case 'code':
          emitCode(el, box, out, ctx)
          break
        case 'svg':
          emitSvg(el, box, out, ctx)
          break
        case 'media':
          emitMedia(el, box, out, ctx)
          break
        case 'embed':
          emitEmbed(box, out, ctx)
          break
        default:
          ctx.warnings.push(`${label}：有一个未知类型的元素被跳过`)
          return
      }

      if (!out.length) return
      /* Rotation and opacity belong to the whole element, so they belong to a
       * group around it — the contract's flat page is about the primitives,
       * not about forbidding a group. */
      const attrs: Record<string, string | number> = {}
      if (el.rotation) {
        const cx = r2(box.x + box.w / 2)
        const cy = r2(box.y + box.h / 2)
        attrs.transform = `rotate(${r2(el.rotation)} ${cx} ${cy})`
      }
      if (el.opacity !== undefined && el.opacity < 0.999) attrs.opacity = r2(el.opacity)
      body.push(Object.keys(attrs).length ? `<g${attrStr(attrs)}>${out.join('')}</g>` : out.join(''))
    })

    const svg = '<?xml version="1.0" encoding="UTF-8"?>\n' +
      `<svg xmlns="${SVG_NS}" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
      `width="${r2(doc.size.width)}" height="${r2(doc.size.height)}" ` +
      `viewBox="0 0 ${r2(doc.size.width)} ${r2(doc.size.height)}">\n` +
      (ctx.defs.length ? `<defs>${ctx.defs.join('')}</defs>\n` : '') +
      body.join('\n') + '\n</svg>\n'
    return { svg, warnings }
  } finally {
    host.remove()
  }
}

/** The whole deck → one contract SVG per page. */
export async function docToContractSvgs(doc: WizDeckDoc, opts: ContractExportOpts = {}): Promise<ContractExport> {
  const slides: ContractSlide[] = []
  const warnings: string[] = []
  const total = doc.slides.length
  for (let i = 0; i < total; i++) {
    const slide = doc.slides[i]
    try {
      const r = await slideToContractSvg(doc, slide, i + 1)
      slides.push({
        index: i + 1,
        name: `${String(i + 1).padStart(2, '0')}_${safeName(slide.name || doc.title || `slide-${i + 1}`)}`,
        svg: r.svg,
      })
      warnings.push(...r.warnings)
    } catch (e) {
      warnings.push(`第 ${i + 1} 页导出失败：${(e && (e as Error).message) || String(e)}`)
    }
    opts.onProgress?.(i + 1, total)
  }
  return { slides, warnings }
}
