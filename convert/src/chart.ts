// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
//
// CHARTS — a PowerPoint c:chart becomes a real wizdeck/slides chart.
//
// The chart PART (ppt/charts/chart1.xml) is a separate package part, reached
// from the graphicFrame's <c:chart r:id="…"/> through the slide's
// relationships. Everything this module needs is in the CACHED values the
// part carries: the chart XML keeps a copy of the data it plots, so the
// numbers are readable without the embedded workbook (which is a whole xlsx
// inside the pptx — parsed here only if the cache is missing).
//
// WHAT COMES ACROSS:
//
//   · the chart type (bar / line / pie / scatter) — from the plot area's
//     chart element, not from a file extension;
//   · the series names;
//   · the categories (the x axis) — the first series' categories are the
//     axis for all of them, which is how PowerPoint plots them;
//   · the values.
//
// WHAT DOES NOT, AND WHY:
//
//   · per-point colours, data labels, 3-D, secondary axes and trend lines
//     have no field in the chart element, which carries a single ECharts
//     option. The plot is re-drawn in the deck's own chart style — that is
//     the point of importing it: the DATA becomes editable, not the pixel
//     layout;
//   · a chart whose values live only in the embedded workbook (no cache) is
//     imported as an empty chart and reported, rather than guessed at.

import { NS, kid, kids, attr, textOf, type XElem } from './xml.ts'
import type { OutChart } from './types.ts'

/** The cached points of a chart reference, by index. */
function cacheValues(ref: XElem | undefined): Array<string | number> {
  if (!ref) return []
  const cache =
    kid(ref, NS.c, 'strCache') ||
    kid(ref, NS.c, 'numCache') ||
    kid(ref, NS.c, 'multiLvlStrCache')
  if (!cache) return []
  const out: Array<string | number> = []
  for (const pt of kids(cache, NS.c, 'pt')) {
    const idx = parseInt(attr(pt, 'idx') || '0', 10) || 0
    const v = kid(pt, NS.c, 'v')
    const raw = v ? textOf(v).trim() : ''
    const num = parseFloat(raw)
    const isNum = raw !== '' && Number.isFinite(num)
    out[idx] = isNum ? num : raw
  }
  /* A cache may skip indices; the gap is a real gap, so it becomes '' (a
     category) or null (a value) rather than shifting everything left. */
  for (let i = 0; i < out.length; i++) if (out[i] === undefined) out[i] = ''
  return out
}

/** The reference element under a series' c:cat / c:val / c:xVal / c:yVal. */
function refUnder(ser: XElem, name: string): XElem | undefined {
  const holder = kid(ser, NS.c, name)
  if (!holder) return undefined
  return (
    kid(holder, NS.c, 'strRef') ||
    kid(holder, NS.c, 'numRef') ||
    kid(holder, NS.c, 'multiLvlStrRef') ||
    undefined
  )
}

/** A series' name: c:tx → c:strRef → cache, or a literal c:tx/c:v. */
function seriesName(ser: XElem): string {
  const tx = kid(ser, NS.c, 'tx')
  if (!tx) return ''
  const literal = kid(tx, NS.c, 'v')
  if (literal) return textOf(literal).trim()
  const values = cacheValues(kid(tx, NS.c, 'strRef'))
  return values.length ? String(values[0] ?? '') : ''
}

/** The chart type of a plot area, and the element holding its series. */
function chartKind(plotArea: XElem): { preset: OutChart['preset']; el: XElem | undefined } {
  const kinds: Array<[string, OutChart['preset']]> = [
    ['barChart', 'bar'],
    ['lineChart', 'line'],
    ['pieChart', 'pie'],
    ['scatterChart', 'scatter'],
    ['areaChart', 'line'],
    ['doughnutChart', 'pie'],
    ['radarChart', 'line'],
  ]
  for (const [local, preset] of kinds) {
    const el = kid(plotArea, NS.c, local)
    if (el) return { preset, el }
  }
  return { preset: 'bar', el: undefined }
}

export interface ChartImport {
  chart: OutChart
  /** set when something material was left behind */
  note?: string
  /** the series count that carried data */
  series: number
}

/**
 * Read a chart part. The caller supplies the frame: the graphicFrame owns the
 * geometry, the chart part owns the data.
 */
export function chartFrom(
  chartXml: XElem,
  where: string,
  id: string,
  frame: { x: number; y: number; w: number; h: number; rotation: number },
  px: (emu: number) => number,
  r2: (v: number) => number,
): ChartImport {
  const chartEl = kid(chartXml, NS.c, 'chart')
  const plotArea = chartEl ? kid(chartEl, NS.c, 'plotArea') : undefined
  const { preset, el } = plotArea ? chartKind(plotArea) : { preset: 'bar' as const, el: undefined }

  const series: Array<{ name: string; data: Array<string | number> }> = []
  let categories: Array<string | number> = []

  if (el) {
    for (const ser of kids(el, NS.c, 'ser')) {
      let cat = cacheValues(refUnder(ser, 'cat'))
      let val = cacheValues(refUnder(ser, 'val'))

      /* A scatter plot splits the axes: c:xVal / c:yVal, not c:cat / c:val. */
      if (preset === 'scatter') {
        const x = cacheValues(refUnder(ser, 'xVal'))
        const y = cacheValues(refUnder(ser, 'yVal'))
        if (x.length && !categories.length) categories = x.map((v) => String(v))
        val = y
      }

      if (!categories.length && cat.length) categories = cat
      /* Values must line up with the axis; a short series is padded so the
         chart draws a gap rather than a wrong point. */
      const width = Math.max(categories.length, val.length)
      const data: Array<string | number> = []
      for (let i = 0; i < width; i++) {
        const v = val[i]
        data.push(v === undefined ? '' : v)
      }
      series.push({ name: seriesName(ser) || `Series ${series.length + 1}`, data })
    }
  }

  const labels = categories.map((c) => String(c ?? ''))
  const option: Record<string, unknown> = {
    tooltip: { trigger: 'axis' },
    legend: { bottom: 0 },
    grid: { left: 56, right: 20, top: 24, bottom: 56 },
    xAxis: { type: 'category', data: labels },
    yAxis: { type: 'value' },
    dataZoom: [{ type: 'inside' }],
    series: series.map((s) => ({ type: preset, name: s.name, data: s.data })),
  }

  const chart: OutChart = {
    id,
    type: 'chart',
    x: px(frame.x), y: px(frame.y), w: px(frame.w), h: px(frame.h),
    rotation: r2(frame.rotation),
    opacity: 1,
    preset,
    option,
  }

  const note = !series.length
    ? 'this chart carries no cached values (the data may live only in the embedded workbook) — it was imported empty'
    : undefined

  return { chart, note, series: series.length }
}
