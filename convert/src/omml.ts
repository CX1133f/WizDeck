// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
//
// Office Math (OMML) → LaTeX.
//
// A PowerPoint equation is not a picture and not a text run: it is an OMML
// TREE — fractions, radicals, n-ary operators, delimiters, matrices — that
// only becomes an equation when something renders it. wizdeck renders
// formulas from LaTeX source (slides/src/maths), so the honest way to carry
// an equation across is to convert the tree to LaTeX and let the engine
// draw it.
//
// WHY NOT THE OBVIOUS THING. The shape-tree AlternateContent that carries an
// equation holds TWO shapes: an mc:Choice requiring a14 (the editable
// equation) and an mc:Fallback (a picture of the same equation). A converter
// that resolves mc with an empty "understood" set — the safe default, and
// what this engine does everywhere else — takes the Fallback and the
// equation silently becomes a picture. ppt-master takes the Choice; so does
// this module's caller, but ONLY for a Choice that actually carries a
// formula (see pptx.ts formulaChoice) — every other AlternateContent keeps
// its Fallback, because the whole corpus depends on that.
//
// The structure mapping follows ppt-master's OMML→LaTeX reader
// (vendor/ppt-master-main, MIT, (c) 2025-2026 Hugo He) — the same vocabulary,
// same fallbacks — with two additions this engine needs:
//
//   · Unicode maths characters become LaTeX COMMANDS through slides' own
//     symbol table (byGlyph). OMML writes "α" as the character; a LaTeX
//     engine wants "\alpha". ppt-master keeps the character because it
//     converts for an LLM; we convert for a renderer.
//   · LaTeX's structural characters in a maths run are escaped, because a
//     literal "%" starts a COMMENT in the tokenizer and a literal "&" is an
//     alignment separator.
//
// What this module does NOT do: carry the equation's own colour/size. A
// wizdeck text element has ONE fontSize and ONE colour, and a formula is
// rendered by the maths engine at the element's size. The formula therefore
// takes the element's dominant run — which is the right call, because in
// practice a formula shape holds the formula and nothing else.

import { NS, kid, kids, attr, textOf, type XElem } from './xml.ts'
import { byGlyph } from '../../slides/src/maths/symbols.ts'

/** The two namespaces an equation needs: the maths one and the Office 2010
 *  drawing extension that carries it inside a slide. */
export const MATH_NS = NS.m
export const A14_NS = NS.a14

/** One equation zone: the LaTeX and whether it is display (block) maths. */
export interface MathZone {
  latex: string
  display: boolean
}

/* ── characters ─────────────────────────────────────────────────────────── */

/** LaTeX's structural characters, escaped so a maths run cannot change the
 *  meaning of the formula. "%" is a comment in the tokenizer and "&" is an
 *  alignment separator, so both must not survive raw. */
const TEX_ESCAPES: Record<string, string> = {
  '\\': '\\backslash{}',
  '{': '\\{',
  '}': '\\}',
  '%': '\\%',
  '&': '\\&',
  '#': '\\#',
  $: '\\$',
  _: '\\_',
}

/**
 * One maths character → LaTeX.
 *
 * slides' symbol table is the ONE place that knows which Unicode character
 * is which LaTeX name (byGlyph, 599 rows). It is consulted ONLY for
 * non-ASCII characters: the table also carries an entry for "&" (the HTML
 * entity, whose name is "And"), and mapping ASCII would turn a plain "&"
 * into the word "And". ASCII maths characters ("+", "=", "<") are written
 * literally by LaTeX and are left alone.
 */
function mathChar(ch: string): string {
  if (ch.codePointAt(0)! < 128) {
    const esc = TEX_ESCAPES[ch]
    return esc ?? ch
  }
  const sym = byGlyph.get(ch)
  if (sym) return '\\' + sym.tex
  return ch
}

/** A maths run's text: characters mapped, LaTeX specials escaped. */
function mathText(s: string): string {
  let out = ''
  for (const ch of s) out += mathChar(ch)
  return out
}

/* ── the OMML tree ──────────────────────────────────────────────────────── */

/** The m:val of a property inside an element's *Pr block (e.g. chr). */
function prVal(el: XElem, prop: string): string | undefined {
  for (const child of kids(el)) {
    if (!child.local.endsWith('Pr')) continue
    for (const sub of kids(child)) {
      if (sub.local === prop) {
        const v = attr(sub, 'val')
        if (v !== undefined) return v
      }
    }
  }
  return undefined
}

/** Wrap in braces so it binds as one super/subscript argument. */
const brace = (s: string): string => (s.length <= 1 ? s : '{' + s + '}')

/** The named OMML child (e/num/den/sup/sub/…) converted to LaTeX. */
function part(el: XElem, name: string): string {
  const child = kid(el, NS.m, name)
  return child ? ommlToLatex(child) : ''
}

/** Convert one OMML element subtree to LaTeX. */
export function ommlToLatex(el: XElem): string {
  const local = el.local

  if (local === 't') return mathText(textOf(el))
  if (local === 'r') {
    let out = ''
    for (const c of kids(el, NS.m, 't')) out += mathText(textOf(c))
    return out
  }

  switch (local) {
    case 'oMath':
    case 'oMathPara':
    case 'e':
    case 'num':
    case 'den':
    case 'sup':
    case 'sub':
    case 'deg':
    case 'fName':
    case 'lim':
      return childrenLatex(el)

    case 'sSup':
      return brace(part(el, 'e')) + '^' + brace(part(el, 'sup'))
    case 'sSub':
      return brace(part(el, 'e')) + '_' + brace(part(el, 'sub'))
    case 'sSubSup':
      return brace(part(el, 'e')) + '_' + brace(part(el, 'sub')) + '^' + brace(part(el, 'sup'))
    case 'sPre':
      return '{}_' + brace(part(el, 'sub')) + '^' + brace(part(el, 'sup')) + brace(part(el, 'e'))

    case 'f':
      return '\\frac{' + part(el, 'num') + '}{' + part(el, 'den') + '}'

    case 'rad': {
      const deg = kid(el, NS.m, 'deg')
      const degLatex = deg ? ommlToLatex(deg) : ''
      const body = part(el, 'e')
      return degLatex ? `\\sqrt[${degLatex}]{${body}}` : `\\sqrt{${body}}`
    }

    case 'd': {
      const beg = delimiterChar(prVal(el, 'begChr'), '(')
      const end = delimiterChar(prVal(el, 'endChr'), ')')
      const sep = delimiterChar(prVal(el, 'sepChr'), '|')
      let inner = ''
      const es = kids(el, NS.m, 'e')
      es.forEach((e, i) => {
        if (i) inner += sep
        inner += ommlToLatex(e)
      })
      return `\\left${beg}${inner}\\right${end}`
    }

    case 'nary': {
      const chr = prVal(el, 'chr') ?? '∫'
      const sym = byGlyph.get(chr)
      const op = sym ? '\\' + sym.tex : mathChar(chr)
      const sub = kid(el, NS.m, 'sub')
      const sup = kid(el, NS.m, 'sup')
      let out = op
      if (sub) {
        const s = ommlToLatex(sub)
        if (s) out += '_' + brace(s)
      }
      if (sup) {
        const s = ommlToLatex(sup)
        if (s) out += '^' + brace(s)
      }
      return out + brace(part(el, 'e'))
    }

    case 'func': {
      const name = part(el, 'fName').trim()
      const arg = brace(part(el, 'e'))
      if (!name) return arg
      // a multi-word name is not a command; only a single word can be "\sin"
      if (/^[A-Za-z]+$/.test(name)) return '\\' + name + arg
      return name + arg
    }

    case 'limLow':
      return brace(part(el, 'e')) + '_' + brace(part(el, 'lim'))
    case 'limUpp':
      return brace(part(el, 'e')) + '^' + brace(part(el, 'lim'))

    case 'bar': {
      const cmd = prVal(el, 'pos') === 'bot' ? '\\underline' : '\\overline'
      return cmd + '{' + part(el, 'e') + '}'
    }

    case 'acc': {
      const chr = prVal(el, 'chr') ?? '̂'
      const cmd = ACCENTS[chr] ?? '\\hat'
      return cmd + '{' + part(el, 'e') + '}'
    }

    case 'groupChr': {
      const chr = prVal(el, 'chr') ?? '⏟'
      const pos = prVal(el, 'pos') ?? 'bot'
      const body = part(el, 'e')
      if ((chr === '⏞' && pos === 'top') || (chr === '⏟' && pos === 'bot')) {
        return (pos === 'top' ? '\\overbrace' : '\\underbrace') + '{' + body + '}'
      }
      const cmd = pos === 'top' ? '\\overset' : '\\underset'
      return cmd + '{\\text{' + mathText(chr) + '}}{' + body + '}'
    }

    case 'borderBox':
      return '\\boxed{' + part(el, 'e') + '}'
    case 'box':
    case 'phant':
      return childrenLatex(el)

    case 'm':
      return matrixLatex(el, 'matrix')
    case 'eqArr':
      return matrixLatex(el, 'aligned')

    default:
      return childrenLatex(el)
  }
}

/** All non-property children, in order. Unknown elements degrade to their
 *  children rather than to nothing: a rare construct loses markup, never
 *  content. */
function childrenLatex(el: XElem): string {
  let out = ''
  for (const c of kids(el)) {
    if (c.local.endsWith('Pr')) continue
    out += ommlToLatex(c)
  }
  return out
}

/** A matrix (m:m) or an equation array (m:eqArr) as a LaTeX environment. */
function matrixLatex(el: XElem, environment: string): string {
  const rows: string[] = []
  for (const row of kids(el)) {
    if (row.local === 'e') {
      rows.push(ommlToLatex(row))
      continue
    }
    if (row.local !== 'mr') continue
    const cells: string[] = []
    for (const cell of kids(row, NS.m, 'e')) cells.push(ommlToLatex(cell))
    rows.push(cells.join(' & '))
  }
  return `\\begin{${environment}} ${rows.join(' \\\\ ')} \\end{${environment}}`
}

/** A delimiter character, with LaTeX's structural ones escaped. "none" and
 *  the empty string mean an INVISIBLE delimiter ("\left."). */
function delimiterChar(v: string | undefined, dflt: string): string {
  if (v === undefined) return dflt
  if (v === '' || v === 'none') return '.'
  if (v === '{') return '\\{'
  if (v === '}') return '\\}'
  return mathText(v)
}

/** OMML accent characters → LaTeX accent commands. */
const ACCENTS: Record<string, string> = {
  '̂': '\\hat',
  '̃': '\\tilde',
  '̄': '\\bar',
  '→': '\\vec',
  '⃗': '\\vec',
  '̇': '\\dot',
  '̈': '\\ddot',
  '̌': '\\check',
  '́': '\\acute',
  '̀': '\\grave',
  '̆': '\\breve',
}

/* ── the carrier ────────────────────────────────────────────────────────── */

/**
 * The equation zone inside an a14:m carrier (or a bare m:oMath).
 *
 * Returns null when the carrier holds no maths — an a14:m with no oMath is
 * a malformed carrier, not an equation.
 */
export function mathZoneOf(carrier: XElem): MathZone | null {
  const zone = findZone(carrier)
  if (!zone) return null
  const latex = ommlToLatex(zone).trim()
  if (!latex) return null
  return { latex, display: zone.local === 'oMathPara' }
}

/**
 * Where the equation zone is inside a carrier.
 *
 * The zone itself is an m:oMath (inline) or an m:oMathPara (block); the
 * carrier is the a14:m that holds it. Some producers wrap the whole thing in
 * an mc:AlternateContent — and there the CHOICE is the one that matters: the
 * Fallback holds a picture of the equation, and taking it would undo the
 * whole point. So the Fallback is never descended into.
 */
function findZone(el: XElem): XElem | undefined {
  if (el.ns === NS.m && (el.local === 'oMath' || el.local === 'oMathPara')) return el
  if (el.ns === NS.a14 && el.local === 'm') {
    for (const c of kids(el)) {
      if (c.ns === NS.m && (c.local === 'oMath' || c.local === 'oMathPara')) return c
    }
    return undefined
  }
  if (el.ns === NS.mc && el.local === 'AlternateContent') {
    for (const c of kids(el, NS.mc, 'Choice')) {
      const z = findZone(c)
      if (z) return z
    }
    return undefined
  }
  if (el.ns === NS.mc && el.local === 'Choice') {
    for (const c of kids(el)) {
      const z = findZone(c)
      if (z) return z
    }
    return undefined
  }
  /* A plain container: the carrier is one level down. */
  for (const c of kids(el)) {
    if (c.ns === NS.a14 && c.local === 'm') {
      const z = findZone(c)
      if (z) return z
    }
    if (c.ns === NS.m && (c.local === 'oMath' || c.local === 'oMathPara')) return c
  }
  return undefined
}

/**
 * Does this element tree hold an equation zone?
 *
 * Used to decide whether an mc:Choice is a formula carrier — the one case
 * where the Choice beats the Fallback. A Choice that merely mentions a14
 * (an ink effect, a text outline) is NOT a formula and must not win.
 */
export function holdsFormula(el: XElem): boolean {
  for (const c of kids(el)) {
    if (c.ns === NS.a14 && c.local === 'm') return true
    if (c.ns === NS.m && (c.local === 'oMath' || c.local === 'oMathPara')) return true
    if (holdsFormula(c)) return true
  }
  return false
}
