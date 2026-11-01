// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
//
// TABLES — a PowerPoint a:tbl becomes a real wizdeck/slides table.
//
// Why a separate module: the table is the one OOXML structure that is NOT a
// shape. It lives in a p:graphicFrame, carries its own grid, its own cell
// properties and its own text bodies, and it is the structure a deck is most
// often ABOUT (a comparison, a spec, a matrix). Dropping it — which is what
// the importer used to do, with an honest "table-not-yet" in the report —
// loses the reason the deck exists.
//
// WHAT THE MODEL CANNOT HOLD, AND WHAT HAPPENS INSTEAD:
//
//   · MERGED CELLS. wizdeck/slides tables have no gridSpan/vMerge: every row
//     is a list of cells, one per column. A horizontally merged cell is
//     therefore written into its first column and the remaining columns get
//     empty cells; a vertically merged continuation is an empty cell. The
//     GRID stays aligned (which is what every later operation — column
//     resize, style change, export — needs) and the report says the merge was
//     approximated. Inventing a merge the format cannot represent would
//     produce a document the app cannot open back.
//
//   · BORDERS PER CELL. The model carries ONE border colour and width for the
//     whole table, not per edge. The first solid cell border wins; the rest
//     are reported.
//
// Everything else — text, alignment, bold, fills, column weights, the header
// row, the font size — is carried across.

import { NS, kid, kids, attr, textOf, type XElem } from './xml.ts'
import { resolveColor } from './theme.ts'
import type { InheritCtx, OutTable, OutTableCell } from './types.ts'

/** Escape for the sanitized inline subset a cell's `html` may contain. */
function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** The text of one cell: paragraphs joined by <br>, runs concatenated. */
function cellHtml(tc: XElem): string {
  const body = kid(tc, NS.a, 'txBody')
  if (!body) return ''
  const lines: string[] = []
  for (const p of kids(body, NS.a, 'p')) {
    let line = ''
    for (const node of p.children) {
      if (typeof node === 'string') { line += node; continue }
      if (node.ns !== NS.a) continue
      if (node.local === 'r' || node.local === 'fld') {
        const t = kid(node, NS.a, 't')
        if (t) line += textOf(t)
      } else if (node.local === 'br') {
        line += '\n'
      }
    }
    lines.push(line.replace(/\s+/g, ' ').trim())
  }
  return esc(lines.filter((l) => l !== '').join('<br>'))
}

/** Paragraph alignment of a cell (the first paragraph wins). */
function cellAlign(tc: XElem): OutTableCell['align'] {
  const body = kid(tc, NS.a, 'txBody')
  const p = body && kid(body, NS.a, 'p')
  const pPr = p && kid(p, NS.a, 'pPr')
  const algn = pPr ? attr(pPr, 'algn') : undefined
  if (algn === 'ctr') return 'center'
  if (algn === 'r') return 'right'
  if (algn === 'l') return 'left'
  return undefined
}

/** Is any run in the cell bold? */
function cellBold(tc: XElem): boolean {
  const body = kid(tc, NS.a, 'txBody')
  if (!body) return false
  for (const p of kids(body, NS.a, 'p')) {
    for (const r of kids(p, NS.a, 'r')) {
      const rPr = kid(r, NS.a, 'rPr')
      if (rPr && attr(rPr, 'b') === '1') return true
    }
  }
  return false
}

/** The cell's own solid fill, if it declares one. */
function cellBg(tc: XElem, ctx: InheritCtx): string | undefined {
  const tcPr = kid(tc, NS.a, 'tcPr')
  if (!tcPr) return undefined
  if (kid(tcPr, NS.a, 'noFill')) return undefined
  const fill = kid(tcPr, NS.a, 'solidFill')
  if (!fill) return undefined
  const c = resolveColor(fill, ctx.theme)
  return c ? c.css : undefined
}

/** The cell's text colour — from the first run that declares one. */
function cellColor(tc: XElem, ctx: InheritCtx): string | undefined {
  const body = kid(tc, NS.a, 'txBody')
  if (!body) return undefined
  for (const p of kids(body, NS.a, 'p')) {
    for (const r of kids(p, NS.a, 'r')) {
      const rPr = kid(r, NS.a, 'rPr')
      const fill = rPr && kid(rPr, NS.a, 'solidFill')
      if (!fill) continue
      const c = resolveColor(fill, ctx.theme)
      if (c) return c.css
    }
  }
  return undefined
}

/** The font size of the first run that declares one, in px.
 *  DrawingML's @sz is in HUNDREDTHS of a point (sz="1950" is 19.5pt), and
 *  the deck works in CSS px — so pt = sz/100, px = pt × 96/72. */
function cellFontSize(tc: XElem): number | undefined {
  const body = kid(tc, NS.a, 'txBody')
  if (!body) return undefined
  for (const p of kids(body, NS.a, 'p')) {
    for (const r of kids(p, NS.a, 'r')) {
      const rPr = kid(r, NS.a, 'rPr')
      const sz = rPr ? attr(rPr, 'sz') : undefined
      if (!sz) continue
      const pt = parseFloat(sz) / 100
      if (!Number.isFinite(pt) || pt <= 0) continue
      return Math.round(pt * (96 / 72) * 100) / 100
    }
  }
  return undefined
}

/** The table's grid: fractional column weights from a:tblGrid. */
function columnWeights(tbl: XElem): Array<{ w: number }> {
  const grid = kid(tbl, NS.a, 'tblGrid')
  const cols = grid ? kids(grid, NS.a, 'gridCol') : []
  if (!cols.length) return []
  const widths = cols.map((c) => {
    const w = parseFloat(attr(c, 'w') || '0')
    return Number.isFinite(w) && w > 0 ? w : 0
  })
  const total = widths.reduce((a, b) => a + b, 0)
  if (total <= 0) return widths.map(() => ({ w: 1 }))
  return widths.map((w) => ({ w: Math.round((w / total) * 1000) / 1000 }))
}

export interface TableImport {
  table: OutTable
  /** how many cells carried a merge the model cannot hold */
  mergedCells: number
  /** the font size the table's own runs declared, if any */
  fontSize?: number
}

/**
 * Read an a:tbl. The caller supplies the frame (position and size): the
 * graphicFrame owns the geometry, the table owns the content.
 */
export function tableFrom(
  tbl: XElem,
  ctx: InheritCtx,
  where: string,
  id: string,
  frame: { x: number; y: number; w: number; h: number; rotation: number },
  px: (emu: number) => number,
  r2: (v: number) => number,
): TableImport {
  const rows: Array<{ cells: OutTableCell[] }> = []
  let mergedCells = 0
  let fontSize: number | undefined
  let headerBg: string | undefined
  let headerColor: string | undefined
  let bodyColor: string | undefined
  let borderColor: string | undefined

  const trs = kids(tbl, NS.a, 'tr')
  for (let ri = 0; ri < trs.length; ri++) {
    const tr = trs[ri]
    const cells: OutTableCell[] = []
    for (const tc of kids(tr, NS.a, 'tc')) {
      const tcPr = kid(tc, NS.a, 'tcPr')
      const span = tcPr ? Math.max(1, parseInt(attr(tcPr, 'gridSpan') || '1', 10) || 1) : 1
      const vMerge = tcPr ? attr(tcPr, 'vMerge') : undefined
      if (span > 1 || (vMerge && vMerge !== '1')) mergedCells++

      const cell: OutTableCell = { html: cellHtml(tc) }
      const align = cellAlign(tc)
      if (align) cell.align = align
      const bold = cellBold(tc)
      if (bold) cell.bold = true
      const bg = cellBg(tc, ctx)
      if (bg) {
        cell.bg = bg
        if (ri === 0 && !headerBg) headerBg = bg
      }
      const fg = cellColor(tc, ctx)
      if (fg) {
        cell.color = fg
        if (ri === 0 && !headerColor) headerColor = fg
        else if (ri > 0 && !bodyColor) bodyColor = fg
      }
      const fs = cellFontSize(tc)
      if (fs && fontSize === undefined) fontSize = fs

      // The first solid border anywhere becomes the table's border colour.
      if (!borderColor && tcPr) {
        for (const edge of ['lnL', 'lnR', 'lnT', 'lnB']) {
          const ln = kid(tcPr, NS.a, edge)
          const fill = ln && kid(ln, NS.a, 'solidFill')
          if (!fill) continue
          const c = resolveColor(fill, ctx.theme)
          if (c) { borderColor = c.css; break }
        }
      }

      cells.push(cell)
      // A merged cell occupies several columns; the model has one cell per
      // column, so the remaining ones are empty (see the header note).
      for (let s = 1; s < span; s++) cells.push({ html: '' })
    }
    rows.push({ cells })
  }

  const columns = columnWeights(tbl)
  const width = columns.length || Math.max(1, rows[0]?.cells.length || 1)

  const table: OutTable = {
    id,
    type: 'table',
    x: px(frame.x), y: px(frame.y), w: px(frame.w), h: px(frame.h),
    rotation: r2(frame.rotation),
    opacity: 1,
    columns: columns.length ? columns : Array.from({ length: width }, () => ({ w: 1 })),
    rows,
    header: attr(kid(tbl, NS.a, 'tblPr') || tbl, 'firstRow') === '1',
    style: {
      headerBg: headerBg || '#F1F5F9',
      headerColor: headerColor || '#1F2937',
      borderColor: borderColor || '#D7DEE8',
      borderWidth: 1,
      cellPadX: 8,
      cellPadY: 6,
      fontSize: fontSize || 14,
      color: bodyColor || '#1F2937',
      radius: 0,
    },
  }

  return { table, mergedCells, fontSize }
}
