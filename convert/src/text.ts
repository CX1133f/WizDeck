// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
//
// p:txBody → OutText — the census's biggest domain (10,268 a:latin, 4,495
// a:buChar) and its biggest loss surface, because the two formats disagree
// about where formatting lives. PowerPoint styles per RUN; wizdeck holds ONE
// fontSize/color/family per element, and render.ts's sanitizeHtml strips every
// attribute off every surviving tag, so of per-run formatting only
// b/i/u/strike can be carried as markup. Everything else flattens to the
// DOMINANT run — dominant by character count, because the big stat number
// next to its small unit label should style the element after the number,
// not after whichever run came first — and the report says so once per
// element ('run-formatting-flattened'), which is the honest half of the deal.
//
// The ONE exception is SIZE, which now rides along as a validated inline span
// (<span style="font-size:104px">): a stat line is one paragraph with two
// runs — "18.4" at 286px, its unit label at 104px — and flattening the label
// up to the number's size makes the line three times wider than its box. The
// editor then wraps it and the second line lands on the badge below: the deck
// looks broken in the editor while the .pptx it came from is fine. Colour and
// family still flatten; the report now says so.
//
// Bullets flatten the same way: no UL/LI survives the sanitizer, so buChar
// becomes a literal glyph + NBSP baked into the line, buAutoNum is numbered
// HERE, at convert time, and frozen ('auto-number-frozen' — renumbering will
// not follow edits). buNone stays a silence, not an absence: the bullet unit
// resolved by inherit.textDefaults is overlaid by the paragraph's own pPr AS A
// UNIT, never property-merged, or the master's bullet would resurrect under a
// paragraph that turned bullets off (the trap inherit.ts documents).
//
// The one EXACT match in this domain: a:fld type="slidenum" → {{page}} (330
// census occurrences) and datetime → {{date}} — wizdeck's dynamic fields have
// the same re-resolve-on-render semantics, so these are carried, not
// approximated.
//
// Sizes: a:rPr sz is CENTIPOINTS; wizdeck fontSize is PX. pt = sz/100, px =
// pt * 4/3 (the panel shows pt = px * 0.75 — same ratio, inverted). A
// converter that skips either hop emits text at 3/4 size or 100x size, both
// of which have been "seen working" in other importers.

import { NS, kid, kids, attr, intAttr, textOf, type XElem } from './xml.ts'
import { mathZoneOf, type MathZone } from './omml.ts'
import {
  EMU_PER_PX, METRIC_SUBSTITUTES, safeFace, cssFace,
  type InheritCtx, type OutText, type ThemeCtx,
} from './types.ts'
import type { TextDefaults, ResolvedFrame, ChainLink } from './inherit.ts'
import type { ColorResult } from './theme.ts'
import type { Verdict } from './report.ts'

/**
 * The resolver functions textFrom leans on, injected so this module has no
 * runtime coupling to inherit.ts/theme.ts and the rig wires in the real ones.
 */
export interface TextDeps {
  effectivePhType(sp: XElem, ctx: InheritCtx): string
  textDefaults(sp: XElem, ctx: InheritCtx, level: number, phType: string): TextDefaults
  resolveFrame(sp: XElem, ctx: InheritCtx): ResolvedFrame
  labeledChain(sp: XElem, ctx: InheritCtx): ChainLink[]
  resolveColor(el: XElem | undefined, theme: ThemeCtx, phClr?: string): ColorResult | undefined
  /**
   * Called with the element id when the HOST must re-measure the box: the box
   * declared a:spAutoFit (grow-to-fit) or no autofit at all, and with 0/6
   * census decks embedding fonts every glyph is a substitution with different
   * metrics — the engine cannot know where the text now wraps. normAutofit is
   * NOT hinted (its fontScale is applied here); noAutofit is NOT hinted (an
   * explicitly fixed box is the author's stated intent).
   */
  needsRefit?(id: string): void
}

/** EMU → px, rounded to 1/100 px so emitted JSON stays diffable. */
const px = (emu: number): number => Math.round((emu / EMU_PER_PX) * 100) / 100

const round2 = (v: number): number => Math.round(v * 100) / 100
const round3 = (v: number): number => Math.round(v * 1000) / 1000

const flag = (v: string | undefined): boolean => v === '1' || v === 'true'

/** &, <, > only — the emitted html is markup we build, quotes never matter. */
const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * Does this paragraph carry anything besides an equation?
 *
 * An equation is prose-free: a paragraph that holds ONLY a formula is block
 * maths ($$…$$), and a formula inside a sentence is inline maths ($…$).
 * slides' maths engine draws the two differently, so the importer has to
 * know which one it is looking at.
 */
function proseIn(p: XElem): boolean {
  for (const c of kids(p, NS.a)) {
    if (c.local !== 'r') continue
    const t = kid(c, NS.a, 't')
    if (t && textOf(t).trim()) return true
  }
  return false
}

/** Report `where` for one shape: its cNvPr name when it has one. */
function whereOf(shape: XElem): string {
  for (const c of kids(shape)) {
    const cnv = kid(c, NS.p, 'cNvPr')
    if (cnv) {
      const name = attr(cnv, 'name')
      return name ? `sp "${name}"` : `sp ${attr(cnv, 'id') ?? '?'}`
    }
  }
  return 'sp'
}

function cnvIdOf(shape: XElem): string {
  for (const c of kids(shape)) {
    const cnv = kid(c, NS.p, 'cNvPr')
    if (cnv) return attr(cnv, 'id') ?? '?'
  }
  return '?'
}

/** CSS font-family token: quote anything a bare identifier cannot say. */

/** ST_TextAutonumberScheme → the literal a frozen list shows. Census carries
 *  only arabicPeriod (46), but alpha/roman are cheap enough to number right —
 *  the FREEZING is the loss, not the numeral system. */
function formatAutoNum(scheme: string, n: number): string {
  const alpha = (v: number): string => {
    let s = ''
    while (v > 0) { v--; s = String.fromCharCode(65 + (v % 26)) + s; v = Math.floor(v / 26) }
    return s
  }
  const ROMAN: Array<[number, string]> = [
    [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
    [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
  ]
  const roman = (v: number): string => {
    let s = ''
    for (const [val, sym] of ROMAN) while (v >= val) { s += sym; v -= val }
    return s
  }
  const body = scheme.startsWith('alphaLc') ? alpha(n).toLowerCase()
    : scheme.startsWith('alphaUc') ? alpha(n)
    : scheme.startsWith('romanLc') ? roman(n).toLowerCase()
    : scheme.startsWith('romanUc') ? roman(n)
    : String(n)
  return scheme.includes('ParenBoth') ? `(${body})`
    : scheme.endsWith('ParenR') ? `${body})`
    : scheme.endsWith('Period') ? `${body}.`
    : body
}

/** One run's contribution: pre-escaped html + the style facts that decide
 *  dominance. `<br>` pieces carry zero chars and no flags. */
interface Piece {
  html: string
  chars: number
  sizePt: number
  color: string
  family: string
  bold: boolean
  italic: boolean
  underline: boolean
  strike: boolean
}

interface Para {
  pieces: Piece[]
  chars: number
  align: OutText['align']
  lineHeight: number
  /**
   * a:spcPts — an ABSOLUTE line spacing, in centipoints. It only becomes a
   * multiplier once you divide it by the size the text is ACTUALLY drawn at,
   * and that size is only known once the whole shape is read (the dominant
   * run's own size). Kept raw here; resolved at assembly time.
   */
  spcPts?: number
  /** already-escaped bullet/number prefix, '' when none */
  prefix: string
}

/**
 * One p:sp's txBody as a wizdeck text element, or undefined when there is no
 * visible text at all (empty placeholder prompts, decoration-only shapes) —
 * the caller simply emits no text half.
 *
 * The frame comes from deps.resolveFrame (own → layout ph → master ph), in px.
 * A shape that pairs with a fill (the rect-with-text split) shares that frame;
 * the id is 'txt' + cNvPr@id — unique per slide only, the identity pass may
 * rewrite it, and it is what needsRefit reports.
 */
export function textFrom(sp: XElem, ctx: InheritCtx, deps: TextDeps): OutText | undefined {
  const txBody = kid(sp, NS.p, 'txBody')
  if (!txBody) return undefined
  const where = whereOf(sp)
  const phType = deps.effectivePhType(sp, ctx)

  const defCache = new Map<number, TextDefaults>()
  const defsFor = (lvl: number): TextDefaults => {
    let d = defCache.get(lvl)
    if (!d) { d = deps.textDefaults(sp, ctx, lvl, phType); defCache.set(lvl, d) }
    return d
  }

  // bodyPr facts up the chain: anchor per-attribute, autofit AS A UNIT (a
  // nearer bodyPr declaring any autofit settles the question for all three).
  const bodyPrs: XElem[] = []
  for (const link of deps.labeledChain(sp, ctx)) {
    const tb = kid(link.el, NS.p, 'txBody')
    const bp = tb ? kid(tb, NS.a, 'bodyPr') : undefined
    if (bp) bodyPrs.push(bp)
  }
  let anchor: string | undefined
  for (const bp of bodyPrs) {
    const a = attr(bp, 'anchor')
    if (a !== undefined) { anchor = a; break }
  }
  // 书写方向与 anchor 同一条规矩：就近的 bodyPr 说了才算。`eaVert` / `vert` 是
  // 竖排（中日韩直立、拉丁转 90°），对应画布上的 writing-mode: vertical-rl；
  // `vert270` 是「整行旋转的横排」，不是竖排，留成横排而不是假装认得。
  let vert: string | undefined
  for (const bp of bodyPrs) {
    const v = attr(bp, 'vert')
    if (v !== undefined) { vert = v; break }
  }
  let fontScale = 1
  let lnScale = 1
  let autofit: 'norm' | 'sp' | 'no' | 'absent' = 'absent'
  for (const bp of bodyPrs) {
    const norm = kid(bp, NS.a, 'normAutofit')
    if (norm) {
      autofit = 'norm'
      fontScale = intAttr(norm, 'fontScale', 100000) / 100000
      lnScale = 1 - intAttr(norm, 'lnSpcReduction', 0) / 100000
      break
    }
    if (kid(bp, NS.a, 'spAutoFit')) { autofit = 'sp'; break }
    if (kid(bp, NS.a, 'noAutofit')) { autofit = 'no'; break }
  }

  // Findings are queued until we know the element is real — an all-empty
  // txBody must not leave reports about an element that was never emitted.
  const pending: Array<{ v: Verdict; code: string; detail: string }> = []
  const note = (v: Verdict, code: string, detail: string): void => { pending.push({ v, code, detail }) }

  /** Effective ink for one run: rPr solidFill → level defaults → p:style
   *  a:fontRef (1,775 census — the base ink of style-referenced shapes) →
   *  theme tx1 → black. A colour that EXISTS but fails to resolve is reported
   *  and falls through; absence falls through silently. */
  const inkFor = (rPr: XElem | undefined, d: TextDefaults): string => {
    const own = rPr ? kid(rPr, NS.a, 'solidFill') : undefined
    if (own) {
      const c = deps.resolveColor(own, ctx.theme)
      if (c) return c.css
      note('dropped', 'text-color-unresolved', 'a run colour reference did not resolve; the next source in the cascade was used')
    }
    if (d.color) {
      const c = deps.resolveColor(d.color, ctx.theme)
      if (c) return c.css
      note('dropped', 'text-color-unresolved', 'a run colour reference did not resolve; the next source in the cascade was used')
    }
    const style = kid(sp, NS.p, 'style')
    const fontRef = style ? kid(style, NS.a, 'fontRef') : undefined
    if (fontRef) {
      const c = deps.resolveColor(fontRef, ctx.theme)
      if (c) return c.css
    }
    return ctx.theme.scheme['tx1'] ?? '#000000'
  }

  const runPiece = (rPr: XElem | undefined, text: string, d: TextDefaults, preEscaped: boolean): Piece => {
    const szRaw = rPr ? attr(rPr, 'sz') : undefined
    const szNum = szRaw !== undefined ? parseInt(szRaw, 10) : NaN
    const sizePt = Number.isFinite(szNum) ? szNum / 100 : d.fontSize
    const bAttr = rPr ? attr(rPr, 'b') : undefined
    const bold = bAttr !== undefined ? flag(bAttr) : d.bold
    const u = rPr ? attr(rPr, 'u') : undefined
    const st = rPr ? attr(rPr, 'strike') : undefined
    const latin = rPr ? kid(rPr, NS.a, 'latin') : undefined
    const face = (latin ? attr(latin, 'typeface') : undefined) ?? d.font
    const family = face === '+mj-lt' ? ctx.theme.majorFont : face === '+mn-lt' ? ctx.theme.minorFont : face
    return {
      html: preEscaped ? text : esc(text),
      chars: text.length,
      sizePt,
      color: inkFor(rPr, d),
      family,
      bold,
      italic: rPr !== undefined && flag(attr(rPr, 'i')),
      underline: u !== undefined && u !== 'none',
      strike: st !== undefined && st !== 'noStrike',
    }
  }

  // ------------------------------------------------------------- paragraphs
  const paras: Para[] = []
  const counters = new Map<number, number>() // frozen autoNum, keyed by level
  let spacingSeen = false

  for (const p of kids(txBody, NS.a, 'p')) {
    const pPr = kid(p, NS.a, 'pPr')
    const lvl = pPr ? intAttr(pPr, 'lvl', 0) : 0
    const d = defsFor(lvl)

    let align: OutText['align'] = d.align
    let alignRaw = d.alignRaw
    const ownAlgn = pPr ? attr(pPr, 'algn') : undefined
    if (ownAlgn !== undefined) {
      align = ownAlgn === 'ctr' ? 'center' : ownAlgn === 'r' ? 'right' : 'left'
      alignRaw = ownAlgn !== 'l' && ownAlgn !== 'ctr' && ownAlgn !== 'r' ? ownAlgn : undefined
    }
    if (alignRaw !== undefined) {
      note('approximated', 'align-approximated', `algn="${alignRaw}" has no wizdeck equivalent; emitted left-aligned`)
    }

    let lineHeight = d.lineHeight
    let spcPts: number | undefined
    const lnSpc = pPr ? kid(pPr, NS.a, 'lnSpc') : undefined
    if (lnSpc) {
      const spcPct = kid(lnSpc, NS.a, 'spcPct')
      const spcPtsEl = kid(lnSpc, NS.a, 'spcPts')
      if (spcPct) lineHeight = intAttr(spcPct, 'val', 100000) / 100000
      else if (spcPtsEl) spcPts = intAttr(spcPtsEl, 'val', d.fontSize * 100)
    }

    if (d.hasSpcBef || d.hasSpcAft || (pPr && (kid(pPr, NS.a, 'spcBef') || kid(pPr, NS.a, 'spcAft')))) {
      spacingSeen = true
    }

    // bullet: the paragraph's own declaration overlays the resolved default
    // AS A UNIT — a pPr buNone silences an inherited buChar, never merges.
    let bullet: { kind: 'none' | 'char' | 'autoNum'; char?: string; scheme?: string; startAt?: number } = d.bullet
    if (pPr) {
      if (kid(pPr, NS.a, 'buNone')) bullet = { kind: 'none' }
      else {
        const auto = kid(pPr, NS.a, 'buAutoNum')
        const ch = kid(pPr, NS.a, 'buChar')
        if (auto) bullet = { kind: 'autoNum', scheme: attr(auto, 'type') ?? 'arabicPeriod', startAt: intAttr(auto, 'startAt', 1) }
        else if (ch) bullet = { kind: 'char', char: attr(ch, 'char') ?? '•' }
      }
    }

    const pieces: Piece[] = []
    let chars = 0
    /* An EQUATION in this paragraph. PowerPoint keeps it in an a14:m carrier
       (or a bare m:oMath) as a sibling of the text runs; a maths zone is
       prose-free, so the paragraph is either "just the formula" (block maths)
       or "a sentence with a formula in it" (inline maths). */
    const hasProse = proseIn(p)
    for (const c of kids(p)) {
      if (c.ns === NS.a) {
        if (c.local === 'r') {
          const t = kid(c, NS.a, 't')
          const text = t ? textOf(t) : ''
          if (!text) continue
          const piece = runPiece(kid(c, NS.a, 'rPr'), text, d, false)
          pieces.push(piece)
          chars += piece.chars
        } else if (c.local === 'br') {
          pieces.push({ html: '<br>', chars: 0, sizePt: d.fontSize, color: '', family: '', bold: false, italic: false, underline: false, strike: false })
        } else if (c.local === 'fld') {
          // {{page}}/{{date}} re-resolve at render time exactly like the source
          // field — an EXACT semantic match, carried without a report. Unknown
          // field types freeze to their cached text.
          const type = attr(c, 'type') ?? ''
          let token: string
          if (type === 'slidenum') token = '{{page}}'
          else if (type.startsWith('datetime')) token = '{{date}}'
          else {
            const t = kid(c, NS.a, 't')
            token = esc(t ? textOf(t) : '')
            if (!token) continue
            note('approximated', 'field-frozen', `a:fld type="${type}" has no wizdeck field; frozen to its cached text`)
          }
          const piece = runPiece(kid(c, NS.a, 'rPr'), token, d, true)
          pieces.push(piece)
          chars += piece.chars
        }
        continue
      }
      /* An equation. The zone's own LaTeX is the payload; the delimiters are
         the ones slides' maths engine reads — "$$" for block maths, "$" for a
         formula inside a sentence. */
      const zone = mathZoneOf(c)
      if (!zone) continue
      const delim = zone.display || !hasProse ? '$$' : '$'
      pieces.push({
        html: esc(delim + zone.latex + delim),
        chars: zone.latex.length,
        sizePt: d.fontSize,
        color: inkFor(undefined, d),
        family: d.font,
        bold: d.bold,
        italic: false,
        underline: false,
        strike: false,
      })
      chars += zone.latex.length
      note('approximated', 'formula-as-latex',
        'an Office Math formula was converted to LaTeX — the deck shows a live formula, but writing it back to .pptx produces text, not a native equation')
    }

    // PowerPoint paints no bullet on an empty paragraph; neither do we.
    // Both prefixes below end in a LITERAL NBSP (U+00A0) before the backtick —
    // a plain space would collapse against the glyph in html, and the char
    // does not survive retyping (edit these lines with line-targeted tools).
    let prefix = ''
    if (chars > 0 && bullet.kind === 'char') {
      prefix = `${esc(bullet.char ?? '•')} `
      note('approximated', 'bullet-flattened', 'bullet glyphs are baked into the text — no list structure, so bullet colour/size and hanging indent are lost')
    } else if (chars > 0 && bullet.kind === 'autoNum') {
      const n = counters.get(lvl) ?? bullet.startAt ?? 1
      counters.set(lvl, n + 1)
      prefix = `${esc(formatAutoNum(bullet.scheme ?? 'arabicPeriod', n))} `
      note('approximated', 'auto-number-frozen', 'auto-numbered list frozen to literal numbers at convert time; renumbering will not follow edits')
    }

    paras.push({ pieces, chars, align, lineHeight, spcPts, prefix })
  }

  // Trailing empty paragraphs are producer noise (a bare endParaRPr closes
  // most txBodies); interior empties are deliberate blank lines and stay.
  while (paras.length && paras[paras.length - 1].chars === 0 && paras[paras.length - 1].pieces.length === 0) {
    paras.pop()
  }

  const total = paras.reduce((s, p) => s + p.chars, 0)
  if (total === 0) return undefined
  for (const f of pending) ctx.report.add(f.v, f.code, where, f.detail)

  // ------------------------------------------------- dominance + flattening
  let dom: Piece | undefined
  for (const p of paras) for (const piece of p.pieces) {
    if (piece.chars > 0 && (!dom || piece.chars > dom.chars)) dom = piece
  }
  if (!dom) return undefined // unreachable given total > 0; satisfies narrowing

  /* The SIZE of a run survives as markup; the COLOUR and the FAMILY do not.
     A stat line is the case that matters: "18.4" set at 286px next to its
     unit label at 104px is one paragraph with two runs, and flattening the
     label up to 286px makes the line three times wider than its box — the
     editor then wraps it and the second line lands on the badge below. The
     size therefore rides along as a validated inline span (the one style
     declaration the sanitizer lets through); colour and family still
     flatten to the dominant run, and THAT is what the report says. */
  const sizePx = (sizePt: number): number => round2(sizePt * (4 / 3) * fontScale)
  const domPx = sizePx(dom.sizePt)

  let flattened = false
  for (const p of paras) for (const piece of p.pieces) {
    if (piece.chars === 0) continue
    // bold/italic/underline/strike survive as tags — only the properties the
    // sanitizer cannot carry count as loss, plus the one inexpressible bold
    // case (a lighter run inside a bold-dominant element).
    if (piece.color !== dom.color || piece.family !== dom.family
      || (dom.bold && !piece.bold)) flattened = true
  }
  if (flattened) {
    ctx.report.add('approximated', 'run-formatting-flattened', where,
      'runs disagree on colour/family; the element carries the dominant run (by character count) and the rest adopt its styling')
  }

  let domPara = paras[0]
  for (const p of paras) if (p.chars > domPara.chars) domPara = p
  if (paras.some((p) => p.chars > 0 && p.align !== domPara.align)) {
    ctx.report.add('approximated', 'align-flattened', where,
      'paragraphs disagree on alignment; the element carries the dominant paragraph’s')
  }
  if (spacingSeen) {
    ctx.report.add('approximated', 'paragraph-spacing-dropped', where,
      'spcBef/spcAft have no wizdeck equivalent; paragraphs are joined at uniform line height')
  }

  // ------------------------------------------------------------- assembly
  const elementBold = dom.bold
  const html = paras.map((p) => {
    let out = p.prefix
    // Consecutive runs of the SAME non-dominant size share one span: the
    // unit label of a stat line is often two runs (a space + the word), and
    // two spans would read as two separate thoughts in the markup.
    let openSize: number | undefined
    const closeSpan = () => {
      if (openSize !== undefined) { out += '</span>'; openSize = undefined }
    }
    for (const piece of p.pieces) {
      let h = piece.html
      if (piece.strike) h = `<s>${h}</s>`
      if (piece.underline) h = `<u>${h}</u>`
      if (piece.italic) h = `<i>${h}</i>`
      if (piece.bold && !elementBold && piece.chars > 0) h = `<b>${h}</b>`
      // A run whose size differs from the element's own size carries it as a
      // span. The OUTERMOST position is deliberate: the size then applies to
      // the whole styled chunk, and the writer's style stack reads it before
      // the bold/italic flags, so a small bold unit stays small AND bold.
      if (piece.chars > 0) {
        const piecePx = sizePx(piece.sizePt)
        if (piecePx === domPx) {
          closeSpan()
          out += h
        } else if (openSize === piecePx) {
          out += h
        } else {
          closeSpan()
          out += `<span style="font-size:${piecePx}px">${h}`
          openSize = piecePx
        }
      } else {
        closeSpan()
        out += h
      }
    }
    closeSpan()
    return out
  }).join('<br>')

  // A typeface name is source-file text headed for CSS (types.ts safeFace).
  const face = safeFace(dom.family)
  if (dom.family && !face) {
    ctx.report.add('dropped', 'font-name-unsafe', 'font',
      'a typeface name contained characters that are not safe in CSS — the text uses a default face')
  }
  const sub = face ? METRIC_SUBSTITUTES[face] : undefined
  if (sub) {
    ctx.report.add('approximated', 'font-substituted', `font "${dom.family}"`,
      `'${dom.family}' is not embedded; emitted as a metric-compatible stack with '${sub}'`)
  }
  const fontFamily = !face ? 'sans-serif' : sub ? `${cssFace(face)}, ${cssFace(sub)}, sans-serif` : `${cssFace(face)}, sans-serif`

  const frame = deps.resolveFrame(sp, ctx)
  const id = `txt${cnvIdOf(sp)}`
  if (autofit === 'sp' || autofit === 'absent') deps.needsRefit?.(id)

  /* an ABSOLUTE line spacing (a:spcPts, in points) becomes a multiplier only
     when you divide it by the size the text is ACTUALLY drawn at: the
     dominant run's own size, scaled by any autofit shrink. Dividing by the
     LIST LEVEL's default instead — the master's placeholder size, 15/18pt,
     which has nothing to do with a 60pt headline — inflates the multiplier
     two to four times. The text then overflows the box it was measured
     against and lands on top of whatever sits below it: the deck looks like
     it failed to render. */
  let rawLineHeight = domPara.lineHeight
  if (domPara.spcPts !== undefined) {
    const drawnAt = dom.sizePt * (fontScale > 0 ? fontScale : 1)
    if (drawnAt > 0) rawLineHeight = (domPara.spcPts / 100) / drawnAt
  }

  return {
    type: 'text',
    id,
    x: px(frame.x), y: px(frame.y), w: px(frame.w), h: px(frame.h),
    rotation: frame.rotation,
    opacity: 1,
    html,
    fontSize: domPx,
    fontFamily,
    fontWeight: elementBold ? 700 : 400,
    color: dom.color,
    align: domPara.align,
    valign: anchor === 'ctr' ? 'middle' : anchor === 'b' ? 'bottom' : 'top',
    ...(vert === 'eaVert' || vert === 'vert' ? { vertical: true } : {}),
    lineHeight: round3(rawLineHeight * lnScale),
  }
}
