// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
//
// Text measurement — `window.wizdeck.measure()`.
//
// WHY THIS EXISTS. The format is absolute pixels, which is what lets morph, the
// editor's drag handles and the renderer all work from one representation. The
// cost lands on whoever is generating a deck without a screen: the rendered
// height of a string, for a given font, size, weight and lineHeight, is
// unknowable without a render. So every card, caption and two-line heading is a
// guess, and overflow and collisions are downstream of that one gap.
//
// This closes it. Give it text and a width, get back the height that text needs
// — before the element exists, so an agent can size a box rather than guess it
// and correct later.
//
// It measures by RENDERING, through `renderElement`, the same path the editor,
// present mode and thumbnails use. A reimplementation — canvas measureText, a
// line-count estimate — would drift from the renderer the moment anything about
// text layout changed, and drift in a measuring tool is worse than no tool: it
// reads as authoritative and is quietly wrong.

import type { WizDeckDoc, TableElement, TextElement } from './model.ts'
import { defaultText } from './model.ts'
import { renderElement } from './render.ts'

/** What to measure. Anything omitted falls back to the deck's text defaults. */
export interface TextMeasureSpec {
  html: string
  /** box width in slide px — the thing that decides where lines wrap */
  w: number
  /** box height, if you have one and want `fits`/`overflow` computed */
  h?: number
  fontSize?: number
  fontFamily?: string
  fontWeight?: number
  lineHeight?: number
  letterSpacing?: number
  /**
   * Vertical writing. The unknown quantity flips axis: a horizontal box grows
   * DOWNWARD (how tall the lines need), a vertical one grows LEFTWARD (how many
   * columns the text needs). Measuring it as if it were horizontal would tell
   * callers to grow a height that was never the problem.
   */
  vertical?: boolean
}

export interface TextMeasurement {
  /** height this content needs at this width, in slide px, rounded up */
  height: number
  /** the width it was measured at, echoed back */
  width: number
  /** how many lines it wrapped to */
  lines: number
  /** only when `h` was supplied: does the content fit the box? */
  fits?: boolean
  /** only when `h` was supplied: px of overflow (0 when it fits) */
  overflow?: number
}

/**
 * A hidden host that is in the document (so layout runs) but paints nothing.
 *
 * visibility:hidden rather than display:none — a display:none subtree has no
 * layout at all and every height would read 0. Marked transient so
 * `serializeBody` strips it if a save ever races a measurement.
 */
function withHost<T>(fn: (host: HTMLElement) => T): T {
  const host = document.createElement('div')
  host.setAttribute('data-wizdeck-transient', '')
  host.style.cssText =
    'position:fixed;left:-10000px;top:0;visibility:hidden;pointer-events:none;contain:strict;'
  document.body.appendChild(host)
  try {
    return fn(host)
  } finally {
    host.remove()
  }
}

/**
 * Measure one text element as the renderer would lay it out.
 *
 * `doc` supplies the theme font and the embedded faces, so measuring against
 * the deck the text will live in is the whole point — the same string in
 * Fraunces and in a system stack are different heights.
 */
export function measureText(spec: TextMeasureSpec, doc: WizDeckDoc): TextMeasurement {
  return withHost((host) => measureInto(host, spec, doc))
}

/** One measurement inside an already-open host. */
function measureInto(host: HTMLElement, spec: TextMeasureSpec, doc: WizDeckDoc): TextMeasurement {
  const el = defaultText({
    ...spec,
    id: 'wizdeck-measure',
    x: 0,
    y: 0,
    w: spec.w,
    h: spec.h ?? 10,
  })
  const node = renderElement(el, doc)
  if (spec.vertical) {
    // 竖排：盒子的高度是约束，宽度才是未知量。放开 inner 的横向尺寸让它把列
    // 铺开，量「需要多宽」；高度回报成盒子自己的高度，调用方据此去长高度时
    // 就等于什么都不做（长高对竖排没有意义）。
    node.style.width = 'auto'
    host.appendChild(node)
    const inner = node.querySelector<HTMLElement>('.wizdeck-text-inner') ?? node
    const box = Math.ceil(inner.getBoundingClientRect().height)
    const need = Math.ceil(inner.getBoundingClientRect().width)
    const per = (el.fontSize ?? 16) * (el.lineHeight ?? 1.2)
    const columns = Math.max(1, Math.round(need / Math.max(per, 1)))
    node.remove()
    const out: TextMeasurement = { height: spec.h ?? box, width: spec.w, lines: columns }
    if (typeof spec.h === 'number') {
      out.fits = need <= spec.w
      out.overflow = Math.max(0, need - spec.w)
    }
    return out
  }
  // The box height is what we are trying to find, so it must not constrain the
  // measurement — let the inner text take whatever height it needs.
  node.style.height = 'auto'
  host.appendChild(node)
  const inner = node.querySelector<HTMLElement>('.wizdeck-text-inner') ?? node
  const height = Math.ceil(inner.getBoundingClientRect().height)
  // lineHeight is unitless in the model, so one line is fontSize * lineHeight
  const per = (el.fontSize ?? 16) * (el.lineHeight ?? 1.2)
  const lines = Math.max(1, Math.round(height / Math.max(per, 1)))
  node.remove()
  const out: TextMeasurement = { height, width: spec.w, lines }
  if (typeof spec.h === 'number') {
    out.fits = height <= spec.h
    out.overflow = Math.max(0, height - spec.h)
  }
  return out
}

/**
 * Measure many elements through ONE host — what `validate()` uses to check a
 * whole deck. Opening a host per element would be the same answer and a lot
 * more DOM churn on a long deck.
 */
export function measureElements(els: TextElement[], doc: WizDeckDoc): TextMeasurement[] {
  if (!els.length) return []
  return withHost((host) => els.map((el) => measureInto(host, specOf(el), doc)))
}

/** How tall a table's rows actually render, and how far past its box. */
export interface TableMeasurement {
  /** height the rows need at the element's width, in slide px, rounded up */
  height: number
  /** px the rows run past the element's `h` (0 when they fit) */
  overflow: number
}

/**
 * Measure tables the same way — rendered through `renderElement`, at the
 * element's own width and height, in one host. A table's `height:100%` is a
 * MINIMUM (a table never shrinks below its rows), so the rendered table height
 * is what the rows need. offsetHeight, not the bounding box, so a rotated
 * table measures its own height and not its rotated extent.
 */
export function measureTables(els: TableElement[], doc: WizDeckDoc): TableMeasurement[] {
  if (!els.length) return []
  return withHost((host) => els.map((el) => {
    const node = renderElement({ ...el, x: 0, y: 0 }, doc)
    host.appendChild(node)
    const table = node.querySelector<HTMLElement>('.wizdeck-table')
    const height = Math.ceil(table ? table.offsetHeight : el.h)
    node.remove()
    return { height, overflow: Math.max(0, height - el.h) }
  }))
}

const specOf = (el: TextElement): TextMeasureSpec => ({
  html: el.html,
  w: el.w,
  h: el.h,
  fontSize: el.fontSize,
  fontFamily: el.fontFamily,
  fontWeight: el.fontWeight,
  lineHeight: el.lineHeight,
  letterSpacing: el.letterSpacing,
  vertical: el.vertical,
})

/**
 * The height an existing element's content needs — the number to write into
 * `h` so the box fits its text exactly.
 */
export function measureElement(el: TextElement, doc: WizDeckDoc): TextMeasurement {
  return measureText(specOf(el), doc)
}
