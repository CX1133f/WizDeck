// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
// Boot sequence. Order matters: capture the pristine document BEFORE any DOM
// mutation — the captured copy is what gets re-serialized on save.

import './styles.css'
import { anim } from './anim'
import { configureApp } from '../../kernel/src/app.ts'
import { ENDPOINTS } from '../../kernel/src/endpoints.ts'
import { deckWindowTitle } from './wintitle'
import { startTheme } from '../../kernel/src/theme.ts'
import { startNetGuard } from '../../kernel/src/net.ts'
import {
  capturePristine, readEmbeddedDoc, serializeFile, serializeAuto, downloadFile,
  suggestedFileName, parseEnvelope, decryptEnvelope, setEncryptionPassword,
  registerPreview, canWriteInPlace, hostCan,
} from './save'
import { maybeShowReturnGate } from './editor/returngate'
import { buildSlidePreview } from './preview'
import { APP_VERSION, checkForUpdates, buildUpdatedFile, applyUpdate, sandboxed } from './update'
import { i18nApi, t, applyDirection } from './i18n'
import { parseDoc, newDoc, type WizDeckDoc, type TextElement } from './model'
import { openServerDeck, setServerDeckId } from './serverdoc'
import { compactJson } from './compact'
import { parseDocInputReport, fitAutoHeights, restack, type LoadReport } from './compactload'
import { guardOpenedDoc } from './restoregate'
import type { Dropped } from './untrusted'

/**
 * Publish the agent-facing API on window.
 *
 * The canonical name is `window.wizdeck`. `window.bento` stays as an ALIAS —
 * the SAME object, not a copy — so agent scripts, documentation and automation
 * written against the previous name keep working after the rebrand. Two names
 * for one object is a deliberate bridge, not an oversight: the alternative is
 * every existing script breaking on day one.
 */
function publishApi(api: unknown): void {
  ;(window as any).wizdeck = api
  ;(window as any).bento = api
}

/** Say on the console what the open-file guard neutralised, if anything. */
function reportGuard(dropped: Dropped[]) {
  if (dropped.length) console.info('[wizdeck] opened file: neutralised', dropped)
}
import { validateDoc, type ValidateOpts } from './validate'
import { buildSchema } from './schema'
import { resolveThemeRefs } from './palette'
import { routeAllConnectors } from './connectors'
import { measureText, measureElement, type TextMeasureSpec } from './measure'
import { docToContractSvgs } from './svgexport'
import { injectFonts } from './fonts'
import { Store } from './store'
import { Editor } from './editor/editor'
import { startPresentation } from './present'
import { SyncSession } from './sync/session'
import { onlineTransport, startSharing, stopSharing, disconnectOnline, joinFromDoc } from './sync/online'

// Tell the kernel who this app is — must precede any kernel module use
// (window title suffix, save-picker label, update manifest + its `app` check).
//
// manifestUrl comes from the build-time endpoints (kernel/src/endpoints.ts).
// It is EMPTY unless this build was given a release channel — and an empty
// one is not "no updates found", it is "there is no channel": the updater
// treats it as up-to-date rather than as a failed fetch. A shell embedded in
// a host application must never pull a shell out from under that host.
configureApp({
  appId: 'wizdeck-slides',
  /* 人看的名字：窗口标题的后缀、保存对话框里的类型名、导出文件的中性名字。
     注意它**不是**格式标识 —— 格式是 `wizdeck/slides`，更新签名的 appId 是
     `wizdeck-slides`，两者都不能跟着改（改了会断更新通道、也不兼容旧文件）。
     改的只是「产品叫什么」。 */
  appName: 'WizDeck Studio',
  manifestUrl: ENDPOINTS.manifestUrl,
})

// Every save writes a static rendering of page one into the shell, so file
// managers thumbnail the deck instead of the boot splash (src/preview.ts).
// Registered before capturePristine only for tidiness — nothing serializes
// this early — but it must be registered before the first save.
registerPreview((doc) => buildSlidePreview(doc as WizDeckDoc))

capturePristine()

// Theme: after capturePristine, before the first paint.
//
// AFTER, because capturePristine clones the LIVE document and saves
// re-serialize that clone — so `data-theme` and `color-scheme` on <html> must
// not exist yet, or a viewer's preference would travel inside every file they
// save. Same rule applyDirection follows two lines below for dir/lang.
//
// BEFORE the paint, because applying it later renders the interface light and
// then flips it, which reads as a bug rather than a preference. Nothing here
// lays anything out — it sets two attributes on the root element.
startTheme()

// Watch the offline switch in OTHER tabs. `storage` fires only in the tabs
// that did not make the change — which is precisely the set that has an open
// socket it does not yet know to close (GHSA-5c3x-xqp6-g94r).
startNetGuard()

// Chrome direction follows the VIEWER's language (Arabic/Hebrew/… get an RTL
// interface). Deliberately AFTER capturePristine: saves re-serialize the
// pristine clone, so the dir/lang attributes never reach a saved file — the
// same viewer-scoped rule as 'wizdeck-lang' and reduced motion. The DOCUMENT
// never mirrors; styles.css pins every slide surface back to direction: ltr.
applyDirection()

// --- boot gates: password-encrypted files, read-only player files -----------

const embedded = readEmbeddedDoc()
const envelope = embedded ? parseEnvelope(embedded) : null
/* A front end served by the server opens a deck by id: `/?deck=dk_…`.
   This is the normal path in the front-end/back-end deployment — the document
   still arrives as FOREIGN input and goes through the same gate as any other
   opened file (parseDoc + guardOpenedDoc). */
const deckFromUrl = new URLSearchParams(location.search).get('deck')
if (envelope) {
  // Published BEFORE the gate, synchronously: the shell's loader decides the
  // app mounted by reading window.wizdeck as soon as this script returns, and an
  // app waiting for a password has no doc yet. Without this stub every loader
  // path read as refused, re-ran the app (one gate per path) and painted
  // "every loader path was refused" over the gates (1.2.4–1.2.8). bootWith
  // replaces it wholesale after unlock.
  publishApi({ format: 'wizdeck/slides', locked: true })
  void passwordGate()
} else if (deckFromUrl) {
  void bootFromServer(deckFromUrl)
} else {
  const parsed = embedded ? parseDoc(embedded) : null
  // the file's own document, guarded by value, keys and identity kept
  // (restoregate.ts guardOpenedDoc — a file may be from a newer WizDeck)
  if (parsed) reportGuard(guardOpenedDoc(parsed))
  // Whether this is an empty file or someone's document is knowable only here —
  // downstream the two are indistinguishable, and the difference is what stops
  // the return gate appearing over real work. An empty file opens a blank deck:
  // there is no built-in demo deck to fall back to any more.
  bootWith(parsed || newDoc(), !parsed)
}

/**
 * Open a deck the server holds. The document is foreign input even though it
 * came from our own back end: a deck can be written by a generator, imported
 * from PowerPoint, or edited elsewhere and saved back — so it goes through the
 * same gate as a dragged-in file, and it keeps ITS OWN identity (docId) because
 * this is not "replace the open document", it is "open this document".
 */
async function bootFromServer(id: string) {
  try {
    const r = await openServerDeck(id)
    /* COMPACT 感知的入口，不是 parseDoc：生成器写进仓库的是 compact 文档
       （只有 layout + role，没有元素坐标），parseDoc 只认完整文档 —— 用错它，
       打开服务端课件会得到一份「页数对、每页都空」的稿子。和「粘贴 JSON」
       同一条闸门，顺便把展开、量高、逐键重建都做了。 */
    const parsed = parseDocInputReport(JSON.stringify(r.doc))
    if (!parsed) throw new Error(t('这份课件读不出来'))
    const doc = parsed.doc
    if (parsed.report.dropped.length) {
      console.info('[wizdeck] opened deck report', parsed.report)
    }
    reportGuard(guardOpenedDoc(doc))
    setServerDeckId(r.deck.id, doc.docId)
    bootWith(doc)
    document.title = deckWindowTitle(doc.title || '')
  } catch (e) {
    console.warn('[wizdeck] opening deck failed:', e)
    setServerDeckId('')
    bootWith(newDoc(), true)
    /* Say it where the splash was: a silent fall back to a blank deck
       reads as "the deck vanished". */
    const bar = document.createElement('div')
    bar.className = 'ed-toast'
    bar.textContent = t('打不开这份课件：{msg}', { msg: String((e as Error)?.message || e).slice(0, 120) })
    document.body.appendChild(bar)
    setTimeout(() => bar.remove(), 6000)
  }
}

/** Encrypted file: ask for the password (looping on failure), then boot. */
async function passwordGate() {
  const gate = document.createElement('div')
  gate.className = 'ed-pwgate'
  gate.innerHTML =
    `<div class="ed-pwcard"><div class="ed-pwmark">🔒</div>` +
    `<h1>${t('This file is encrypted.')}</h1>` +
    `<p>${t('Enter password to open this deck')}</p>` +
    `<input type="password" autocomplete="current-password">` +
    `<button>${t('Unlock')}</button><div class="ed-pwerr"></div></div>`
  document.body.appendChild(gate)
  document.getElementById('wizdeck-splash')?.remove()
  const input = gate.querySelector('input')!
  const button = gate.querySelector('button')!
  const err = gate.querySelector<HTMLElement>('.ed-pwerr')!
  const tryUnlock = async () => {
    const pass = input.value
    if (!pass) return
    button.setAttribute('disabled', '')
    const json = await decryptEnvelope(envelope!, pass)
    button.removeAttribute('disabled')
    if (json === null) {
      err.textContent = t('Wrong password — try again')
      input.select()
      return
    }
    const doc = parseDoc(json)
    if (!doc) {
      err.textContent = t('Wrong password — try again')
      return
    }
    reportGuard(guardOpenedDoc(doc)) // the password proves who can read it, not what it holds
    setEncryptionPassword(pass) // saves + updates keep writing encrypted
    gate.remove()
    bootWith(doc)
  }
  button.addEventListener('click', () => void tryUnlock())
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void tryUnlock()
  })
  input.focus()
}

function bootWith(doc: WizDeckDoc, docIsFresh = false) {
  // Derive palette-referenced colours once before anything renders. A file
  // saved by this app already carries correct literals, so this is normally a
  // no-op — it matters for a document whose JSON was written by hand or by an
  // agent, where the refs may be right and the literals stale. Editing later
  // re-derives through the editor's `doc` hook; nothing else would visit a
  // player file at all.
  resolveThemeRefs(doc)
  // Same reason, connectors (#493): a hand- or agent-written deck can name a
  // connector's from/to elements with endpoints that are stale or placeholder.
  // The editor re-routes on edits, but nothing routed a slide nobody touched,
  // and a player or audience file never meets the editor at all. Derived, not
  // an edit: it does not dirty the deck or make an undo step.
  routeAllConnectors(doc)
  if (doc.collab?.role === 'audience') audienceMode(doc)
  else if (doc.readonly) playerMode(doc)
  else editorMode(doc, docIsFresh)
}

/**
 * An AUDIENCE copy boots straight into the show and follows the presenter
 * while they are live. It is a collaborator holding a ticket: `collab.key` is
 * the per-show key, the invite is the owner-signed audience one, and the
 * session's transport connects receive-only on that role — it never mints or
 * joins a session of its own, never sends a frame. The projected deck (no
 * notes, no comments) streams in through the ordinary reader path, so the
 * slides update live as the presenter edits; the three verbs (nav, black,
 * laser) reach the overlay through the session's show events. Between shows
 * the file is a plain, working deck — leaving the show lands on a card, never
 * the editor. (docs/DECISIONS.md, the broadcast entry.)
 */
function audienceMode(doc: WizDeckDoc) {
  document.title = deckWindowTitle(doc.title)
  if (doc.fonts?.length) injectFonts(doc)
  document.getElementById('wizdeck-splash')?.remove()

  const store = new Store(doc)
  const session = new SyncSession(store)
  joinFromDoc(session, store)

  let exited = false
  let unsubscribeDoc: (() => void) | null = null
  const exitCard = () => {
    if (exited) return
    exited = true
    disconnectOnline(session)
    unsubscribeDoc?.()
    const card = document.createElement('div')
    card.className = 'ed-player'
    card.innerHTML =
      `<div class="ed-playercard"><h1>${doc.title.replace(/</g, '&lt;')}</h1>` +
      `<p>${t('You left the show — reopen this file to rejoin')}</p></div>`
    document.body.appendChild(card)
  }

  const show = startPresentation(doc, 0, exitCard, {
    broadcast: { audience: true, onShow: (fn) => session.onShow(fn) },
    onDocChange: ({ slidesEl, deck, buildSection }) => {
      const applyDoc = () => {
        const cur = deck.getIndices().h
        const curId = doc.slides[cur]?.id
        if (doc.slides.length !== slidesEl.children.length) {
          // structural change: rebuild the section list and re-settle on the
          // same slide BY ID (an insert before it must not move the audience)
          slidesEl.replaceChildren(...doc.slides.map(buildSection))
          deck.sync()
          const back = doc.slides.findIndex((sl) => sl.id === curId)
          show.goTo(back >= 0 ? back : Math.min(cur, doc.slides.length - 1))
        } else {
          // content change: re-render the current slide in place (no fx replay —
          // the slide is already shown; entrance fx run on slidechange only).
          // The CONTENTS of a fresh section, not the section itself: a
          // <section> nested inside a <section> is a vertical slide to Reveal,
          // and the next arrow would descend into it instead of advancing.
          const section = slidesEl.children[cur] as HTMLElement | undefined
          const slide = doc.slides[cur]
          if (section && slide) section.replaceChildren(...buildSection(slide, cur).childNodes)
        }
      }
      unsubscribeDoc = store.on('doc', applyDoc)
    },
  })

  publishApi({ format: doc.format, doc })
}

/**
 * Read-only files are PLAYER files: they open straight into the show and
 * never expose the editor. Leaving the presentation lands on a minimal card.
 */
function playerMode(doc: WizDeckDoc) {
  document.title = deckWindowTitle(doc.title)
  if (doc.fonts?.length) injectFonts(doc)
  document.getElementById('wizdeck-splash')?.remove()
  const card = document.createElement('div')
  card.className = 'ed-player'
  card.innerHTML =
    `<div class="ed-playercard"><h1>${doc.title.replace(/</g, '&lt;')}</h1>` +
    `<p>${t('This is a presentation package — view and present only.')}</p>` +
    `<button class="ed-playgo">▶&nbsp; ${t('Present')}</button>` +
    `<button class="ed-playcopy">⤓&nbsp; ${t('Save a copy')}</button></div>`
  document.body.appendChild(card)
  const start = () => {
    card.style.display = 'none'
    startPresentation(doc, 0, () => {
      card.style.display = ''
    })
  }
  card.querySelector('.ed-playgo')!.addEventListener('click', start)
  card.querySelector('.ed-playcopy')!.addEventListener('click', () => {
    void serializeAuto(doc).then((html) => downloadFile(html, suggestedFileName(doc)))
  })
  publishApi({ format: doc.format, doc, readonly: true })
  start()
}

function editorMode(doc: WizDeckDoc, docIsFresh = false) {

document.title = deckWindowTitle(doc.title)

// Embedded fonts: register @font-face rules from the asset table so text
// elements can use bundled families in the editor, presenter and thumbnails.
if (doc.fonts?.length) injectFonts(doc)

const store = new Store(doc)
const editor = new Editor(document.getElementById('app')!, store)

// A returning visitor who saved from this origin before is told so, rather
// than handed a silent blank starter that reads as lost work. No-ops off the
// web, for a first-time visitor, and over any real document.
maybeShowReturnGate({ docIsFresh, fsAccess: canWriteInPlace(), canWrite: hostCan('write') })

// Live collaboration (wizdeck-sync): same-machine tabs sync automatically over
// BroadcastChannel; the online relay transport joins via the Share UI.
const session = new SyncSession(store)
editor.connectSync(session)

// Opening a link ending in #present starts the show immediately (player mode).
if (location.hash === '#present') {
  editor.present(true)
}

// Dismiss the boot splash (inline in index.html so it paints before this
// bundle parses). The pristine capture ran before this, so saved files keep
// the splash for their own next boot. Visible, it is held briefly so the
// assemble animation reads as a brand moment instead of a flicker — but
// the hold is a capped timer that a visibility change cuts short, and
// removal never waits on an animation or transition: a HIDDEN document
// (a background tab; a viewer rendering the file off-screen for a preview
// card) freezes CSS animations at their first frame, delivers no frames,
// and throttles timers to a wakeup a second or none at all — so a splash
// that waited for its own fade to end stayed over the mounted editor for
// as long as nobody looked, and Teams' preview card showed the splash with
// the mark still at opacity 0 (measured: identical bytes previewed on one
// upload and not the next, the race being the pane's capture against a
// throttled timer). Hidden, the splash goes the moment the editor exists.
dismissSplash()


// Small scripting surface for tooling and automation: read/replace the
// document model and serialize the full .wizdeck.html file.
publishApi({
  format: doc.format,
  get doc() {
    return store.doc
  },
  serialize: () => {
    session.stampInto(store.doc)
    return serializeFile(store.doc)
  },
  undo: () => store.undo(),
  redo: () => store.redo(),
  get selection() {
    return store.selection.slice()
  },
  /** animation engine, exposed for scripting/diagnostics */
  anim,
  /** i18n: t/locale/setLocale/choices — setLocale('x-pseudo') audits the sweep */
  i18n: i18nApi,
  /** live-collaboration session: actor id, connected peers, force a diff-flush */
  sync: {
    get actor() {
      return session.actor
    },
    peers: () => session.peers(),
    flush: () => session.flush(),
    transports: () => session.transportKinds,
    /** start an online session (mints doc.collab, connects the relay) */
    share: () => {
      // same guard as editor.goLive(): an audience copy never mints a session
      if (store.doc.collab?.role !== 'audience') void startSharing(session, store)
      return store.doc.collab
    },
    unshare: () => stopSharing(session, store),
    online: () => onlineTransport()?.status ?? 'off',
  },
  /**
   * AI/tooling round-trip: replace the whole document from a JSON string
   * (the contents of #wizdeck-doc, or a COMPACT document — `"compact": true`
   * with defaults omitted, nested element arrays and missing ids allowed; see
   * src/compact.ts). The input passes the untrusted document gate (unknown or
   * malformed fields are dropped and listed in the report) and keeps the open
   * deck's docId, live session and file mode; returns false and changes
   * nothing on invalid input. Undoable in the editor.
   *
   * On success returns the LOAD REPORT (truthy, so `if (loadDoc(j))` still
   * reads as before): `{ ok: true, compact, dropped: [{path, reason}],
   * expanded, fitted, findings, refit }` — what the gate discarded and why,
   * how many fields the compact expansion filled, how many text boxes were
   * fitted to their text, and validate()'s findings on the loaded document.
   * An agent's loop: load → read dropped/findings → fix → load again.
   */
  loadDoc(json: string): LoadReport | false {
    // foreign input, gated like "Replace from JSON…"; it replaces the OPEN
    // deck's content, so the open deck's identity (docId, collab, readonly)
    // is kept — see compactload.ts
    const parsed = parseDocInputReport(json, { live: store.doc })
    if (!parsed) return false
    store.replaceDoc(parsed.doc)
    // Heights measured while a deck font was still downloading are measured
    // against the fallback face. Once the fonts settle, fit those boxes
    // again as one undoable step — the report says which they were.
    if (parsed.report.refit.length) {
      void document.fonts.ready.then(() => {
        if (store.doc !== parsed.doc) return // the deck moved on
        const n = fitAutoHeights(store.doc, { autoHeight: parsed.report.refit })
        if (n) { restack(store.doc, { stacks: parsed.report.stacks }); store.commit(() => {}) }
      })
    }
    return parsed.report
  },
  /**
   * The document as compact JSON: every field equal to what the editor would
   * have inserted left out. The shape an agent should write; loadDoc and
   * "Replace from JSON…" take it back. The FILE is always saved full.
   */
  compact: () => compactJson(store.doc),
  /**
   * Report what the runtime would otherwise swallow: unknown keys, text that
   * overflows its box, elements off the canvas, effects that can never run,
   * broken links and asset refs, chart options charts-lite ignores. Read-only
   * — it never changes the document. Pass a doc to check one you have not
   * loaded; defaults to the open one.
   */
  validate(target?: WizDeckDoc, opts?: ValidateOpts) {
    return validateDoc(target ?? store.doc, opts)
  },
  /**
   * How tall does this text need to be? The format is absolute pixels, so
   * without a screen the height of a string is a guess — this answers it by
   * rendering through the real renderer.
   *
   * Pass an element id to measure one that exists, or a spec
   * ({html, w, fontSize, …}) to size text BEFORE creating the element, which
   * is the point: an agent can lay a slide out correctly the first time
   * instead of writing it, checking, and correcting.
   *
   * Returns {height, width, lines} — plus {fits, overflow} when you supply `h`.
   */
  measure(target: string | TextMeasureSpec, opts?: { doc?: WizDeckDoc }) {
    const doc = opts?.doc ?? store.doc
    if (typeof target !== 'string') return measureText(target, doc)
    for (const s of doc.slides) {
      const el = s.elements.find((e) => e.id === target && e.type === 'text')
      if (el) return measureElement(el as TextElement, doc)
    }
    return null
  },
  /**
   * The deck as ppt-master CONTRACT SVG — one page per slide.
   *
   * This is the high-fidelity way out: the pages carry native-table,
   * native-chart and native-formula markers, and the server's PowerPoint
   * compiler turns them into a .pptx whose tables, charts and
   * equations stay editable in PowerPoint. The pages are also a plain,
   * inspectable description of the deck — an agent can read one instead of
   * guessing at the model.
   *
   * It measures the deck in the browser (where the words actually fell), so
   * it is asynchronous and it needs a laid-out page.
   */
  async exportSvgs(opts?: { doc?: WizDeckDoc }) {
    const doc = opts?.doc ?? store.doc
    const { slides, warnings } = await docToContractSvgs(doc)
    return { slides, warnings }
  },
  /**
   * Self-update surface (all user/tooling-initiated, never automatic):
   * check() fetches + signature-verifies the release manifest; build()
   * returns the updated file's html (this doc inside the new shell);
   * apply() downloads it. check(url) accepts an override for testing.
   */
  /** true inside an embedded view (a sandboxed frame — Teams, SharePoint):
   *  no update check, no network at all from the app; storage does not
   *  persist. Decided once at boot by kernel net.ts sandboxed(). */
  sandboxed: sandboxed(),
  updates: {
    version: APP_VERSION,
    check: (url?: string) => checkForUpdates(url),
    build: (release: any) => {
      session.stampInto(store.doc)
      return buildUpdatedFile(release, store.doc)
    },
    apply: (release: any) => {
      session.stampInto(store.doc)
      return applyUpdate(release, store.doc)
    },
  },
  /**
   * Flat list of every review comment thread — the entry point for tooling
   * and AI agents processing the deck ("fix everything people flagged"):
   * each item carries the slide, a typed anchor (element / point / slide),
   * author, text, replies and resolved state.
   */
  /**
   * The document schema (JSON Schema 2020-12), built from the gate's own
   * tables — the same JSON as https://WizDeck/schema/slides.json for
   * this version. For an agent driving the browser; a text reader takes
   * the URL from the Tooling comment or the deck's `$schema` key instead.
   */
  schema() {
    return buildSchema(APP_VERSION)
  },
  comments() {
    return store.doc.slides.flatMap((s, slideIndex) =>
      (s.comments ?? []).map((c) => ({
        slideId: s.id,
        slideIndex,
        id: c.id,
        anchor: c.elementId
          ? { type: 'element' as const, elementId: c.elementId }
          : typeof c.x === 'number'
            ? { type: 'point' as const, x: c.x, y: c.y }
            : { type: 'slide' as const },
        author: c.author,
        at: c.at,
        text: c.text,
        replies: c.replies ?? [],
        resolved: !!c.resolved,
      })),
    )
  },
})

} // editorMode

/**
 * Remove the boot splash: at once when the document is hidden, else after a
 * capped hold that a visibilitychange cuts short. The fade is a CSS
 * transition; removal follows it by a timer OR transitionend, whichever
 * comes first, and never depends on either alone.
 */
function dismissSplash() {
  const splash = document.getElementById('wizdeck-splash')
  if (!splash) return
  let gone = false
  const remove = () => {
    if (gone) return
    gone = true
    document.removeEventListener('visibilitychange', onVisibility)
    splash.remove()
  }
  const fade = () => {
    if (gone) return
    if (document.hidden) { remove(); return }
    splash.classList.add('done')
    splash.addEventListener('transitionend', remove, { once: true })
    setTimeout(remove, 550)
  }
  const onVisibility = () => { if (document.hidden) remove() }
  document.addEventListener('visibilitychange', onVisibility)
  if (document.hidden) { remove(); return }
  // the brand hold, at most: 800 ms after navigation, visible only
  setTimeout(fade, Math.max(0, 800 - performance.now()))
}
