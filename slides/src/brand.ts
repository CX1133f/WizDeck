// SPDX-License-Identifier: MIT
// Copyright (c) 2026 WizDeck authors. MIT.
//
// THE BRAND — one source of truth for WizDeck's mark and palette.
//
// WHY A MODULE. The mark used to be a 32×32 rectangle pasted into two places
// (the topbar and the About panel) and a third, hand-encoded copy in the
// favicon of index.html. Three copies of the same logo drift: a colour moved
// in one and the app stops looking like one product. The favicon cannot even
// import this module — index.html is static — so the URI below is exported
// AND asserted against index.html by scripts/test-shell-boot.mjs.
//
// THE LOOK. TeacherWiz's mark is a blue robot head rising out of an open
// book, with an orange sparkle at the top right. WizDeck wears the same
// visual language: TeacherWiz's brand blue (#2F80ED) for the robot, the warm
// orange (#F2994A) for the book and the sparkle, so the deck editor reads as
// part of TeacherWiz rather than as a separate product bolted onto it.

/** TeacherWiz's palette — the tokens the whole app now speaks. */
export const BRAND = {
  /** Primary brand blue: buttons, selection, focus. */
  accent: '#2F80ED',
  /** Accent-coloured TEXT on the chrome's own surfaces (needs AA on #F1F5FB). */
  accentInk: '#1c5bab',
  /** Accent lifted for the dark chrome, where #1c5bab would be unreadable. */
  accentInkDark: '#8AB4F0',
  /** Text sitting ON the solid accent fill. */
  accentOn: '#FFFFFF',
  /** Guidance blue: handles, guides, outlines — lighter, so it never reads
   *  as a brand fill next to --accent. */
  guide: '#4C8FF0',
  /** Warm accent: the sparkle, the update button, the book's right page. */
  warm: '#F2994A',
  /** Warm, one step deeper — used for text on the warm fill. */
  warmDeep: '#d97e30',
  /** Main foreground. */
  ink: '#1E293B',
  /** Secondary foreground. */
  ink2: '#475569',
  /** Muted foreground. */
  muted: '#64748B',
  /** Page ground. */
  chrome: '#F1F5FB',
  /** Panel ground, one step below the page. */
  chrome2: '#E8EEF7',
  /** Hairlines. */
  line: '#E2E9F1',
} as const

/**
 * The mark, as the INNER content of an <svg viewBox="0 0 32 32">.
 *
 * A robot head (blue shell, white face, two eyes, a smile, an antenna)
 * rising out of an open book — blue left page, warm right page — with the
 * warm sparkle at the top right.
 */
export const BRAND_MARK = [
  // the sparkle
  '<path d="M25.2 2.2c.44 2.26 1.06 2.88 3.32 3.32-2.26.44-2.88 1.06-3.32 3.32-.44-2.26-1.06-2.88-3.32-3.32 2.26-.44 2.88-1.06 3.32-3.32z" fill="#F2994A"/>',
  // the antenna
  '<path d="M16 5V3.2" stroke="#2F80ED" stroke-width="1.6" stroke-linecap="round"/>',
  '<circle cx="16" cy="2.2" r="1.5" fill="#F2994A"/>',
  // the head and its face
  '<rect x="6.4" y="4.6" width="19.2" height="15.4" rx="6.6" fill="#2F80ED"/>',
  '<rect x="9.4" y="8" width="13.2" height="8.6" rx="3.9" fill="#FFFFFF"/>',
  '<circle cx="13.1" cy="11.8" r="1.25" fill="#1E293B"/>',
  '<circle cx="18.9" cy="11.8" r="1.25" fill="#1E293B"/>',
  '<path d="M13.8 14.3c.62.72 1.25 1.02 2.2 1.02s1.58-.3 2.2-1.02" stroke="#1E293B" stroke-width="1.15" fill="none" stroke-linecap="round"/>',
  // the open book: blue left page, warm right page
  '<path d="M16 19.4c-3.4-2-7.4-2.5-11-1.7v8.4c3.6-.8 7.6-.3 11 1.7z" fill="#2F80ED"/>',
  '<path d="M16 19.4c3.4-2 7.4-2.5 11-1.7v8.4c-3.6-.8-7.6-.3-11 1.7z" fill="#F2994A"/>',
].join('')

/**
 * The ICON — the same mark on a brand-blue tile.
 *
 * A favicon has to survive 16px on a tab strip, where the white face of the
 * bare mark vanishes into a white tab. The tile gives it a ground.
 */
export const BRAND_ICON = [
  '<rect width="32" height="32" rx="8" fill="#2F80ED"/>',
  '<path d="M25.6 3c.4 2.06.96 2.62 3.02 3.02-2.06.4-2.62.96-3.02 3.02-.4-2.06-.96-2.62-3.02-3.02 2.06-.4 2.62-.96 3.02-3.02z" fill="#F2994A"/>',
  '<rect x="7.6" y="5.4" width="16.8" height="13.6" rx="5.8" fill="#FFFFFF"/>',
  '<rect x="10.4" y="8.4" width="11.2" height="7.4" rx="3.3" fill="#2F80ED"/>',
  '<circle cx="13.5" cy="11.7" r="1.15" fill="#1E293B"/>',
  '<circle cx="18.5" cy="11.7" r="1.15" fill="#1E293B"/>',
  '<path d="M16 20c-3-1.8-6.6-2.3-10-1.5v7.4c3.4-.8 7-.3 10 1.5z" fill="#FFFFFF"/>',
  '<path d="M16 20c3-1.8 6.6-2.3 10-1.5v7.4c-3.4-.8-7-.3-10 1.5z" fill="#F2994A"/>',
].join('')

/** The bare mark as a standalone <svg> element. */
export function brandMarkSvg(size = 24, className = 'ed-logo-mark'): string {
  return (
    `<svg class="${className}" viewBox="0 0 32 32" width="${size}" height="${size}" aria-hidden="true">` +
    BRAND_MARK +
    `</svg>`
  )
}

/** The tile icon as a standalone <svg> element. */
export function brandIconSvg(size = 24, className = 'ed-logo-mark'): string {
  return (
    `<svg class="${className}" viewBox="0 0 32 32" width="${size}" height="${size}" aria-hidden="true">` +
    BRAND_ICON +
    `</svg>`
  )
}

/** Percent-encode an SVG string for use inside a data: URI. */
export function svgDataUri(svg: string): string {
  return (
    'data:image/svg+xml,' +
    svg
      .replace(/\s+/g, ' ')
      .replace(/"/g, "'")
      .replace(/</g, '%3C')
      .replace(/>/g, '%3E')
      .replace(/#/g, '%23')
      .replace(/&/g, '%26')
  )
}

/**
 * The favicon URI, for index.html.
 *
 * index.html is static and cannot import this module, so the URI is written
 * out there too — and scripts/test-shell-boot.mjs asserts the two are the
 * same string, so the copies cannot drift.
 */
export const BRAND_ICON_URI = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${BRAND_ICON}</svg>`,
)
