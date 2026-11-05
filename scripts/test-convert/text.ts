#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
// wizdeck/convert text-mapper rig.
//
//   node scripts/test-convert/text.ts        (Node ≥ 23.6 strips types natively)
//
// Hand-built p:sp fragments with hand-computed expected values, wired to the
// REAL inherit/theme resolvers (that is the deps injection working as
// designed). Each flattening trap carries a NEGATIVE control — the wrong
// implementation's answer computed inline, asserted to differ from ours:
//
//   • sz=1800 must land at 24px, not 18 (pt-as-px) and not 1800 (raw
//     centipoints) — both wrong readings are pinned as inequalities.
//   • two IDENTICALLY styled runs must NOT report run-formatting-flattened
//     (an implementation that reports whenever runs > 1 fails here — seen to
//     fail exactly that way with the variance test replaced by a run count).
//   • a paragraph buNone under an inherited buChar must stay silent, while
//     the defaults provably carry a live bullet (the merged answer).
//   • a literal '<' in a:t must come out as &lt; — the raw-emit answer would
//     open a tag (seen to fail with esc() bypassed: html gained '<script').

import { parseXml, kid, kids, attr, NS } from '../../convert/src/xml.ts'
import type { XElem } from '../../convert/src/xml.ts'
import { Report } from '../../convert/src/report.ts'
import type { ThemeCtx, InheritCtx } from '../../convert/src/types.ts'
import {
  effectivePhType, textDefaults, resolveFrame, labeledChain,
} from '../../convert/src/inherit.ts'
import { resolveColor } from '../../convert/src/theme.ts'
import { textFrom, type TextDeps } from '../../convert/src/text.ts'

let failures = 0
let checks = 0
function ok(cond: boolean, msg: string) {
  checks++
  if (!cond) { failures++; console.log(`  FAIL  ${msg}`) }
  else console.log(`  ok    ${msg}`)
}

const NBSP = ' '
const XMLNS = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'

const theme: ThemeCtx = {
  scheme: { tx1: '#101010', accent1: '#4488FF' },
  majorFont: 'TestHead', minorFont: 'TestBody',
  fillStyles: [], lineStyles: [], bgFillStyles: [],
}

// off 9525,19050 ext 952500×476250 EMU = x1 y2 w100 h50 px — hand computed.
const XFRM = '<p:spPr><a:xfrm><a:off x="9525" y="19050"/><a:ext cx="952500" cy="476250"/></a:xfrm></p:spPr>'

/** A standalone (non-placeholder) shape around one txBody. */
function makeSp(txBody: string, name = 't'): XElem {
  return parseXml(`<p:sp ${XMLNS}>
    <p:nvSpPr><p:cNvPr id="7" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
    ${XFRM}
    ${txBody}
  </p:sp>`)
}

const dummySlide = parseXml(`<p:sld ${XMLNS}><p:cSld><p:spTree/></p:cSld></p:sld>`)

const refits: string[] = []
const deps: TextDeps = {
  effectivePhType, textDefaults, resolveFrame, labeledChain, resolveColor,
  needsRefit: (id) => refits.push(id),
}

function run(sp: XElem): { out: ReturnType<typeof textFrom>; report: ReturnType<Report['build']> } {
  const report = new Report()
  const ctx: InheritCtx = { slide: dummySlide, theme, report }
  const out = textFrom(sp, ctx, deps)
  return { out, report: report.build() }
}
const has = (r: ReturnType<Report['build']>, code: string): boolean =>
  r.entries.some((e) => e.code === code)

// -------------------------------------------------------- single clean run
{
  const sp = makeSp(`<p:txBody><a:bodyPr><a:noAutofit/></a:bodyPr><a:lstStyle/>
    <a:p><a:r><a:rPr lang="en" sz="1800"><a:solidFill><a:srgbClr val="112233"/></a:solidFill><a:latin typeface="Calibri"/></a:rPr><a:t>Hello</a:t></a:r></a:p>
  </p:txBody>`)
  const { out, report } = run(sp)
  ok(out !== undefined, 'a clean single run emits a text element')
  if (out) {
    ok(out.html === 'Hello', 'html is the bare run text')
    ok(out.fontSize === 24, 'sz="1800" → 18pt → 24px (centipoints ÷ 100, × 4/3)')
    ok(out.fontSize !== 18, 'negative control: a pt-as-px implementation would say 18')
    ok(out.fontSize !== 1800, 'negative control: raw centipoints would say 1800')
    ok(out.color === '#112233', 'run srgbClr resolves through theme.resolveColor')
    ok(out.fontFamily === "Calibri, Carlito, sans-serif", 'Calibri maps to a metric-substitute stack')
    ok(out.x === 1 && out.y === 2 && out.w === 100 && out.h === 50, 'frame is EMU ÷ 9525 in px')
    ok(out.align === 'left' && out.valign === 'top' && out.lineHeight === 1, 'quiet defaults: left, top, single-spaced')
    ok(out.fontWeight === 400, 'no bold anywhere → weight 400')
    ok(out.id === 'txt7', 'id is txt + cNvPr@id')
  }
  ok(has(report, 'font-substituted'), 'and the substitution is reported (approximated)')
  ok(!has(report, 'run-formatting-flattened'), 'a single run never reports flattening')
}

// --------------------------------------------------------- mixed bold/italic
{
  const sp = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p>
      <a:r><a:rPr sz="1800"/><a:t>the longest plain stretch </a:t></a:r>
      <a:r><a:rPr sz="1800" b="1"/><a:t>bold</a:t></a:r>
      <a:r><a:rPr sz="1800" i="1" u="sng" strike="sngStrike"/><a:t>ital</a:t></a:r>
    </a:p>
  </p:txBody>`)
  const { out, report } = run(sp)
  ok(out !== undefined && out.html.includes('<b>bold</b>'), 'b="1" survives as <b>')
  ok(out !== undefined && out.html.includes('<i><u><s>ital</s></u></i>'), 'i/u/strike survive as <i><u><s>')
  ok(out !== undefined && out.fontWeight === 400, 'the dominant (plain) run sets the element weight')
  ok(!has(report, 'run-formatting-flattened'),
    'bold/italic carried as tags are NOT flattening (size/colour/family all agree)')
}

// ----------------------------------- dominant-run selection + flatten report
{
  const sp = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p>
      <a:r><a:rPr sz="1800"><a:solidFill><a:srgbClr val="112233"/></a:solidFill></a:rPr><a:t>the long descriptive label</a:t></a:r>
      <a:r><a:rPr sz="4400"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:rPr><a:t>42%</a:t></a:r>
    </a:p>
  </p:txBody>`)
  const { out, report } = run(sp)
  ok(out !== undefined && out.fontSize === 24 && out.color === '#112233',
    'the element styles after the dominant run by character count')
  ok(has(report, 'run-formatting-flattened'), 'and the disagreement is reported once')

  // NEGATIVE control: identical styling across two runs must stay silent. An
  // implementation keyed on run COUNT (rather than style variance) fails this
  // — seen to fail exactly so with the variance test swapped for pieces>1.
  const same = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p>
      <a:r><a:rPr sz="1800"/><a:t>two runs, </a:t></a:r>
      <a:r><a:rPr sz="1800"/><a:t>one style</a:t></a:r>
    </a:p>
  </p:txBody>`)
  const r2 = run(same)
  ok(r2.out !== undefined && !has(r2.report, 'run-formatting-flattened'),
    'negative control: identically-styled runs do NOT report flattening')
}

// ------------------------------------------- a run's own size rides along
//
// The stat line: "18.4" at 286px beside its unit label at 104px. ONE
// paragraph, two sizes. Flattening the label up to the number's size makes
// the line three times wider than its box — the editor wraps it and the
// second line lands on the badge below, so the deck looks broken in the
// editor while the .pptx it came from is fine. The size therefore rides
// along as a validated span, and the writer reads it back.
{
  const sp = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p>
      <a:r><a:rPr sz="21450"/><a:t>18.4</a:t></a:r>
      <a:r><a:rPr sz="7800"/><a:t> </a:t></a:r>
      <a:r><a:rPr sz="7800"/><a:t>亿人次</a:t></a:r>
    </a:p>
  </p:txBody>`)
  const { out, report } = run(sp)
  ok(out !== undefined && out.fontSize === 286,
    'the element takes the dominant run size (214.5pt → 286px)')
  ok(out !== undefined && out.html === '18.4<span style="font-size:104px"> 亿人次</span>',
    'the smaller run carries its own size as a span (78pt → 104px)')
  ok(!has(report, 'run-formatting-flattened'),
    'a size difference alone is NOT flattening any more (the size is carried)')

  // NEGATIVE control: the dominant run itself never gets a span, and a
  // paragraph whose runs agree on size is left alone.
  const same = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p>
      <a:r><a:rPr sz="1800"/><a:t>one size </a:t></a:r>
      <a:r><a:rPr sz="1800"/><a:t>for both</a:t></a:r>
    </a:p>
  </p:txBody>`)
  const r2 = run(same)
  ok(r2.out !== undefined && r2.out.html === 'one size for both',
    'runs that agree on size produce plain text')
}

// ------------------------------------------------------------------ bullets
{
  const sp = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p><a:pPr><a:buFont typeface="Arial"/><a:buChar char="•"/></a:pPr><a:r><a:rPr sz="1800"/><a:t>first point</a:t></a:r></a:p>
    <a:p><a:pPr><a:buFont typeface="Arial"/><a:buChar char="•"/></a:pPr><a:r><a:rPr sz="1800"/><a:t>second point</a:t></a:r></a:p>
  </p:txBody>`)
  const { out, report } = run(sp)
  ok(out !== undefined && out.html === `•${NBSP}first point<br>•${NBSP}second point`,
    'buChar prepends glyph + NBSP per paragraph, paragraphs join with <br>')
  ok(has(report, 'bullet-flattened'), 'and the flattening is reported')

  // buAutoNum freezes to literals, honouring startAt
  const auto = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p><a:pPr><a:buAutoNum type="arabicPeriod" startAt="3"/></a:pPr><a:r><a:t>alpha</a:t></a:r></a:p>
    <a:p><a:pPr><a:buAutoNum type="arabicPeriod"/></a:pPr><a:r><a:t>beta</a:t></a:r></a:p>
  </p:txBody>`)
  const ra = run(auto)
  ok(ra.out !== undefined && ra.out.html === `3.${NBSP}alpha<br>4.${NBSP}beta`,
    'buAutoNum numbers sequentially at convert time (startAt honoured)')
  ok(has(ra.report, 'auto-number-frozen'), 'and reports the freeze')

  // buNone SILENCES an inherited buChar. The shape's own lstStyle carries a
  // live bullet — the merged (wrong) answer — and the paragraph turns it off.
  const none = makeSp(`<p:txBody><a:bodyPr/>
    <a:lstStyle><a:lvl1pPr><a:buFont typeface="Arial"/><a:buChar char="♦"/></a:lvl1pPr></a:lstStyle>
    <a:p><a:pPr><a:buNone/></a:pPr><a:r><a:t>no bullet here</a:t></a:r></a:p>
  </p:txBody>`)
  const rn = run(none)
  // negative control: prove the inherited default IS a live bullet, so a
  // property-merging implementation would prepend ♦ here.
  const mergedDefaults = (() => {
    const report = new Report()
    const ctx: InheritCtx = { slide: dummySlide, theme, report }
    return textDefaults(none, ctx, 0, '')
  })()
  ok(mergedDefaults.bullet.kind === 'char', 'negative control: the inherited default carries a live ♦ bullet')
  ok(rn.out !== undefined && rn.out.html === 'no bullet here', 'buNone silences it — no glyph')
  ok(!has(rn.report, 'bullet-flattened'), 'and nothing bullet-shaped is reported')
}

// ---------------------------------------------------------- algn and anchor
{
  const sp = makeSp(`<p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/>
    <a:p><a:pPr algn="ctr"/><a:r><a:t>centered</a:t></a:r></a:p>
  </p:txBody>`)
  const { out } = run(sp)
  ok(out !== undefined && out.align === 'center' && out.valign === 'middle',
    'algn="ctr" → center, anchor="ctr" → middle')

  const b = makeSp(`<p:txBody><a:bodyPr anchor="b"/><a:lstStyle/>
    <a:p><a:pPr algn="r"/><a:r><a:t>right-bottom</a:t></a:r></a:p>
  </p:txBody>`)
  const rb = run(b)
  ok(rb.out !== undefined && rb.out.align === 'right' && rb.out.valign === 'bottom',
    'algn="r" → right, anchor="b" → bottom')

  const just = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p><a:pPr algn="just"/><a:r><a:t>justified text goes left</a:t></a:r></a:p>
  </p:txBody>`)
  const rj = run(just)
  ok(rj.out !== undefined && rj.out.align === 'left', 'algn="just" approximates to left')
  ok(has(rj.report, 'align-approximated'), 'and is reported')

  // mixed paragraph alignment: dominant wins, disagreement reported
  const mixed = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p><a:pPr algn="ctr"/><a:r><a:t>short</a:t></a:r></a:p>
    <a:p><a:r><a:t>the much longer left-aligned body paragraph</a:t></a:r></a:p>
  </p:txBody>`)
  const rm = run(mixed)
  ok(rm.out !== undefined && rm.out.align === 'left', 'mixed alignment: the dominant paragraph wins')
  ok(has(rm.report, 'align-flattened'), 'and the disagreement is reported')
}

// -------------------------------------------- line spacing + paragraph space
{
  const sp = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p><a:pPr><a:lnSpc><a:spcPct val="150000"/></a:lnSpc><a:spcBef><a:spcPts val="600"/></a:spcBef></a:pPr><a:r><a:t>spaced</a:t></a:r></a:p>
  </p:txBody>`)
  const { out, report } = run(sp)
  ok(out !== undefined && out.lineHeight === 1.5, 'lnSpc spcPct val="150000" → 1.5')
  ok(has(report, 'paragraph-spacing-dropped'), 'spcBef presence is reported as dropped spacing')
}

// ------------------------------------------------------------------- fields
{
  const sp = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p><a:fld id="{X}" type="slidenum"><a:rPr sz="1200"/><a:t>4</a:t></a:fld><a:r><a:rPr sz="1200"/><a:t> of 12</a:t></a:r></a:p>
  </p:txBody>`)
  const { out, report } = run(sp)
  ok(out !== undefined && out.html === '{{page}} of 12', 'a:fld slidenum → {{page}} (never the cached "4")')
  ok(report.entries.length === 0, 'an exact semantic match reports NOTHING — carried, not approximated')

  const dt = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p><a:fld id="{Y}" type="datetime1"><a:t>1/1/26</a:t></a:fld></a:p>
  </p:txBody>`)
  const rd = run(dt)
  ok(rd.out !== undefined && rd.out.html === '{{date}}', 'a:fld datetime → {{date}}')
}

// -------------------------------------------------------- autofit / refit
{
  refits.length = 0
  const norm = makeSp(`<p:txBody><a:bodyPr><a:normAutofit fontScale="62500"/></a:bodyPr><a:lstStyle/>
    <a:p><a:r><a:rPr sz="3200"/><a:t>shrunk to fit</a:t></a:r></a:p>
  </p:txBody>`)
  const rn = run(norm)
  // 32pt × 4/3 = 42.6667px, × 0.625 = 26.6667 → 26.67
  ok(rn.out !== undefined && rn.out.fontSize === 26.67, 'normAutofit fontScale="62500" scales 32pt → 26.67px')
  ok(refits.length === 0, 'normAutofit does NOT ask for a refit (the scale is applied here)')

  const spa = makeSp(`<p:txBody><a:bodyPr><a:spAutoFit/></a:bodyPr><a:lstStyle/>
    <a:p><a:r><a:t>grows</a:t></a:r></a:p>
  </p:txBody>`)
  run(spa)
  ok(refits.length === 1 && refits[0] === 'txt7', 'spAutoFit emits a needsRefit hint with the element id')

  const absent = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p><a:r><a:t>unfitted</a:t></a:r></a:p>
  </p:txBody>`)
  run(absent)
  ok(refits.length === 2, 'absent autofit also hints (substituted fonts re-wrap)')

  refits.length = 0
  const no = makeSp(`<p:txBody><a:bodyPr><a:noAutofit/></a:bodyPr><a:lstStyle/>
    <a:p><a:r><a:t>fixed</a:t></a:r></a:p>
  </p:txBody>`)
  run(no)
  ok(refits.length === 0, 'noAutofit is an explicit fixed box — no hint')
}

// ------------------------------------------------------------- escaping
{
  const sp = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p><a:r><a:t>a &lt;script&gt; &amp; b</a:t></a:r></a:p>
  </p:txBody>`)
  const { out } = run(sp)
  ok(out !== undefined && out.html === 'a &lt;script&gt; &amp; b',
    'literal <, > and & in run text are entity-escaped in the emitted html')
  ok(out !== undefined && !out.html.includes('<script'),
    'negative control: a raw emitter would open a real tag here (seen to fail with esc() bypassed)')
}

// ------------------------------------- defaults: bold weight + fallback ink
{
  const sp = makeSp(`<p:txBody><a:bodyPr/>
    <a:lstStyle><a:lvl1pPr><a:defRPr sz="4400" b="1"/></a:lvl1pPr></a:lstStyle>
    <a:p><a:r><a:t>a heading</a:t></a:r></a:p>
  </p:txBody>`)
  const { out } = run(sp)
  ok(out !== undefined && out.fontWeight === 700, 'defRPr b="1" from the lstStyle → element weight 700')
  ok(out !== undefined && !out.html.includes('<b>'), 'and NOT doubled as a <b> tag')
  ok(out !== undefined && out.color === '#101010', 'no colour anywhere → the theme’s tx1 ink')
  ok(out !== undefined && out.fontFamily.startsWith('TestBody'), 'no latin anywhere → the minor theme face')
}

// ------------------------------------------------------------ empty bodies
{
  const empty = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr/><a:endParaRPr lang="en"/></a:p></p:txBody>`)
  const { out, report } = run(empty)
  ok(out === undefined, 'a txBody with no visible text emits nothing')
  ok(report.entries.length === 0, 'and leaves no reports about the element it never was')

  const noBody = parseXml(`<p:sp ${XMLNS}><p:nvSpPr><p:cNvPr id="9" name="pic-ish"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>${XFRM}</p:sp>`)
  ok(run(noBody).out === undefined, 'a shape without p:txBody emits nothing')
}

// -------------------------------------------------- a:br and blank paragraphs
{
  const sp = makeSp(`<p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p><a:r><a:t>line one</a:t></a:r><a:br/><a:r><a:t>line two</a:t></a:r></a:p>
    <a:p/>
    <a:p><a:r><a:t>after the gap</a:t></a:r></a:p>
    <a:p><a:endParaRPr/></a:p>
  </p:txBody>`)
  const { out } = run(sp)
  ok(out !== undefined && out.html === 'line one<br>line two<br><br>after the gap',
    'a:br is <br>, an interior empty paragraph is a blank line, trailing empties are trimmed')
}

// ------------------------------------------- absolute line spacing (a:spcPts)
//
// A REAL deck, not a synthetic one. The upstream SVG→PPTX writer gives a text
// shape an EXACT line spacing (a:spcPts, in points): 33.75pt for a 22.5pt run,
// i.e. 1.5 lines. Coming back, that absolute spacing has to become a
// multiplier again — and the only honest divisor is the size the text is
// ACTUALLY drawn at.
//
// THE TRAP: the LIST LEVEL's default size (the master's placeholder size —
// 15pt here) is not that size. Dividing by it inflates the multiplier from 1.5
// to 2.25, the text overflows the box it was measured against, and it lands on
// top of whatever sits below it. Seen in the field: 92 elements across 26
// generated decks; the worst case pushed a second line 44px down onto the
// next element, which is what "this deck did not render" looked like.
{
  const sp = makeSp(`<p:txBody><a:bodyPr><a:spAutoFit/></a:bodyPr>
    <a:lstStyle><a:lvl1pPr><a:defRPr sz="1500"/></a:lvl1pPr></a:lstStyle>
    <a:p>
      <a:pPr><a:lnSpc><a:spcPts val="3375"/></a:lnSpc></a:pPr>
      <a:r><a:rPr sz="2250"/><a:t>乘法口诀表是有逻辑的建筑，不是杂乱的清单。</a:t></a:r>
    </a:p>
  </p:txBody>`)
  const { out } = run(sp)
  ok(out !== undefined && out.fontSize === 30, 'the run’s OWN size wins: sz="2250" → 22.5pt → 30px')
  ok(out !== undefined && out.lineHeight === 1.5,
    'a:spcPts 3375 (33.75pt) ÷ the size the text is drawn at (22.5pt) = 1.5')
  ok(out !== undefined && out.lineHeight !== 2.25,
    'negative control: dividing by the LIST LEVEL default (15pt) would say 2.25 — the bug this pins')
  // two lines at 30px × 1.5 = 90px — the box the shape was measured against
  ok(out !== undefined && out.lineHeight * out.fontSize * 2 <= 91.2,
    'two lines now fit the box the upstream measured (90px ≤ 91.2px)')
}

// a percentage spacing is self-contained: the level default must NOT touch it
{
  const sp = makeSp(`<p:txBody><a:bodyPr/>
    <a:lstStyle><a:lvl1pPr><a:defRPr sz="1500"/></a:lvl1pPr></a:lstStyle>
    <a:p>
      <a:pPr><a:lnSpc><a:spcPct val="150000"/></a:lnSpc></a:pPr>
      <a:r><a:rPr sz="2250"/><a:t>同样的字，换成百分比行距</a:t></a:r>
    </a:p>
  </p:txBody>`)
  const { out } = run(sp)
  ok(out !== undefined && out.lineHeight === 1.5, 'a:spcPct 150000 → 1.5, whatever the level default is')
}

// a run with no size of its own falls back to the level default — and then
// that default IS the size the text is drawn at, so the ratio is unchanged
{
  const sp = makeSp(`<p:txBody><a:bodyPr/>
    <a:lstStyle><a:lvl1pPr><a:defRPr sz="1500"/></a:lvl1pPr></a:lstStyle>
    <a:p>
      <a:pPr><a:lnSpc><a:spcPts val="2250"/></a:lnSpc></a:pPr>
      <a:r><a:t>没有自己的字号</a:t></a:r>
    </a:p>
  </p:txBody>`)
  const { out } = run(sp)
  ok(out !== undefined && out.fontSize === 20, 'no run size → the level default (15pt → 20px)')
  ok(out !== undefined && out.lineHeight === 1.5, 'spcPts 2250 (22.5pt) ÷ 15pt = 1.5')
}

// sanity: the deps object really is wired to the shipping resolvers
{
  const chain = labeledChain(makeSp('<p:txBody><a:bodyPr/><a:p/></p:txBody>'), {
    slide: dummySlide, theme, report: new Report(),
  })
  ok(chain.length === 1 && chain[0].from === 'own', 'deps wire the real inherit resolver (not a stub)')
}

console.log(`\n${checks - failures}/${checks} checks passed`)
if (failures) process.exit(1)
