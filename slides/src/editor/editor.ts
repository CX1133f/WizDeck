// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
// Editor shell: topbar, slide sidebar, canvas, properties panel, keyboard
// shortcuts, save & present wiring.

import type { Store } from '../store'
import {
  MEDIA_EMBED_BUDGET,
  applyChartPalette, applyLayout, builtinLayouts, defaultChart, defaultCode, defaultImage, defaultMedia, defaultShape, defaultTable, defaultText,
  instantiateLayout, isLightBg, layoutElementIds, newDocId, parseDoc, readableInk, syncLinkedChart, uid,
  paginates, inLinearFlow,
  type ChartElement, type ShapeKind, type Slide, type SlideElement, type TableElement } from '../model'
import { ENDPOINTS } from '../../../kernel/src/endpoints.ts'
import { serverStatus, importPptxFile, exportPptxDoc, compileContractSvgs, exportHtmlDoc, downloadBlob, pickPptxFile } from '../api'
import { rememberLastSession, lastSession, openDeckList } from './decks'
import { createAiPanel, type AiPanelApplyMeta } from './aicreate'
import { deckStats } from './deckstats'
import { createRail, type RailHandle } from './rail'
import { openAiSettingsDialog } from '../aisettings'
import { setServerDeckId, openServerDeck, scheduleServerSync } from '../serverdoc'
import { docToContractSvgs } from '../svgexport'
import { brandMarkSvg } from '../brand'
import { offlineEnabled, sandboxed } from '../update'
import { CHART_PRESETS } from '../charts'
import { cssColor, renderSlide, renderThumbnail } from '../render'
import { openExportImagesDialog } from './exportimages'
import { paletteSignature, resolveThemeRefs } from '../palette'
import { SlideCanvas } from './canvas'
import { PropsPanel } from './panels'
import { openCtxMenu, type CtxItem } from './ctxmenu'
import { startPresentation } from '../present'
// serializeFile (plain output) is deliberately NOT imported here: every path
// in this file writes a real file for a person, so all of them must inherit an
// active password. serializeAuto is the only encryption-aware serializer.
import { adoptFileHandle, canWriteInPlace, currentFileName, fileBase, hasFileHandle, hostCan, isBodySealed, isEncryptionActive, openedFileName, saveFile, serializeAuto, setEncryptionPassword, suggestedFileName, writeUpdatedFile } from '../save'
import { createSaveQueue, saveRevision } from '../saving'
import type { SaveQueue } from '../../../kernel/src/savequeue.ts'
import { noteSavedFromWeb } from './returngate'
import { addVersion, clearRecovery, clearVersions, docContentKey, getRecovery, listVersions, onRecoveryOff, pruneOld, putRecovery, recoveryLooksOlder, type Snapshot } from '../autosave'
import { insertElements, insertSlides, parseClip, serializeElements, serializeSlides } from './clipboard'
import { estimatedFrames, fencedElements, splitFences } from './codefence'
import { openSpeakerWindow, speakerIdleBody, speakerWindow } from '../screens'
import { neutralWindowTitle, speakerWindowTitle, titleSealed } from '../wintitle'
import { routeAllConnectors } from '../connectors'
import { ICONS } from '../icons'
import { t, isRtl } from '../i18n'
import { stepOf } from '../steps'
import { markFileSaved } from '../packs'
import { injectFonts } from '../fonts'
import { appConfig } from '../../../kernel/src/app.ts'
import { joinFromDoc, mintCollab, mintInvite, mintRoomKey, onlineTransport, sharingOn, startSharing } from '../sync/online'
import { projectDoc, projectOp, type AudienceTicket } from '../audience'
import { stripEmbeddedEnvelopes } from '../envelope'
import { compactJson } from '../compact'
import { parseDocInputReport } from '../compactload'
import { gateRestored, guardOpenedDoc } from '../restoregate'
import { lsGet, lsJson, lsSet } from '../../../kernel/src/storage.ts'
import { shrinkImageFile, shrinkNote, type ShrinkResult } from './shrink'
import { deletePlan, expand, moveBlock, parents as selParents, range as selRange, toggle as selToggle } from './slidesel'
import '../../../kernel/src/ui/dialog.css'
import { PresenceToasts } from './presencetoasts'

const i18nT = t

/** Per-BROWSER, not per-deck: whether the "this browser can't rewrite files"
 *  notice has been acknowledged. It is a property of the browser. */
const SAVE_NOTICE_KEY = 'wizdeck-save-notice'

/** How long a finger must rest before a press becomes a menu. 500ms is what
 *  iOS itself uses for the callout, so it matches the muscle memory already on
 *  the device. */
const LONG_PRESS_MS = 500
/** …and how far it may wander first. Past this it was a drag or a pan. */
const LONG_PRESS_SLOP = 10

/** The message of a caught value, whatever it turned out to be. */
function errMessage(e: unknown): string {
  if (e && typeof e === 'object' && 'message' in e) {
    const m = (e as { message?: unknown }).message
    if (typeof m === 'string') return m
  }
  return String(e)
}

/** 服务端给的一段说明（可能是它自己写的，也可能是连接失败的原文）。 */
function escapeHtml(s: string): string {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 「AI 创作」那个小图标（顶栏手机档与抽屉开关用）。 */
const ICON_AI = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v3M12 18v3M4.2 7.5l2.6 1.5M17.2 15l2.6 1.5M4.2 16.5l2.6-1.5M17.2 9l2.6-1.5"/><circle cx="12" cy="12" r="3.2"/></svg>`

const SHAPE_MENU: Array<{ kind: ShapeKind; label: string; icon: string; heads?: 2; draw?: 'line' | 'path' | 'connector' | 'curve-connector' | 'free' | 'poly'; tip: string }> = [
  { kind: 'rect', label: 'Rectangle', icon: ICONS.rect, tip: 'A rectangle — rounded corners, fills, gradients and shadows in the panel' },
  { kind: 'ellipse', label: 'Ellipse', icon: ICONS.ellipse, tip: 'An ellipse or circle' },
  { kind: 'triangle', label: 'Triangle', icon: ICONS.triangle, tip: 'A triangle' },
  { kind: 'arrow', label: 'Arrow', icon: ICONS.arrow, tip: 'A solid arrow shape' },
  { kind: 'arrow', label: 'Double arrow', icon: ICONS.arrow2, heads: 2, tip: 'A solid arrow with a head at both ends' },
  { kind: 'line', label: 'Line', icon: ICONS.line, draw: 'line', tip: 'Drag on the slide to draw a straight line — drag its endpoints to adjust' },
  { kind: 'path', label: 'Curved line', icon: ICONS.curve, draw: 'path', tip: 'Drag to draw a curve — then drag its points; double-click to add or remove one' },
  { kind: 'line', label: 'Connector', icon: ICONS.connector, draw: 'connector', tip: 'Drag between two elements — the ends snap on and re-route when they move' },
  { kind: 'path', label: 'Curved connector', icon: ICONS.curveConnector, draw: 'curve-connector', tip: 'A curved line between two elements — the ends snap on and re-route, the tip follows the curve' },
  { kind: 'path', label: 'Freeform', icon: ICONS.freeform, draw: 'free', tip: 'Draw by hand — the stroke smooths into an editable curve' },
  { kind: 'path', label: 'Polygon', icon: ICONS.polygon, draw: 'poly', tip: 'Click to place corners; click the first point (or double-click) to close the shape' },
]

/**
 * PowerPoint in and out, through the back end.
 *
 * 改造前这里有两个「站点地址」常量：配了站点就把用户送到别人的转换页上。
 * 现在没有那个分支了 —— 前后端分离以后，转换是**这台服务器的**能力
 * （slides/src/api.ts → /api/v1/exports/pptx）。于是：
 *
 *   · 菜单项永远指向本机后端，不再有「打开一个不属于我们的页面」这条路；
 *   · 能不能用是运行时的问题（后端有没有装 esbuild / Python），由 /health
 *     回答；菜单只列能力，动作当场问。
 */

/**
 * May this copy write? An ALLOWLIST that fails closed: a deck with no live
 * session, or one whose role is absent (owner and legacy writer copies) or
 * 'writer'. Every other role — 'reader', 'audience', and any role a later
 * version adds — is read-only here. It used to be `role !== 'reader'`, a
 * denylist that answered yes for the broadcast 'audience' role, so an audience
 * copy dropped onto a running editor got "Invite to edit…", "Reset access…"
 * and an Editor label. (The relay refused its writes all along; this was the
 * chrome, not the capability.)
 */
export function canWriteDeck(collab: { role?: string } | undefined): boolean {
  return !collab || collab.role === undefined || collab.role === 'writer'
}

/**
 * A menu row's label and its description (maintainer ruling D2, as revised
 * 2026-09-26: "all the extra text describing the entry can be mouseovers").
 * The row stays ONE 30px line; the description is its hover tooltip (the
 * native `title`) and, because a tooltip is not announced reliably and never
 * appears on a phone, also its accessible DESCRIPTION via aria-describedby on
 * a visually-hidden node. The name keeps an element of its own and is the
 * row's accessible NAME. The hidden node sits inside the label span so the
 * bar's compact tier, which hides and restores `.ed-btn > span`, carries it
 * along. An empty description adds nothing.
 */
let menuDescSeq = 0
function menuLabel(label: string, desc: string, row: HTMLElement): HTMLSpanElement {
  if (!desc) return Object.assign(document.createElement('span'), { textContent: label })
  const span = document.createElement('span')
  const name = Object.assign(document.createElement('span'), { className: 'ed-mi-name', textContent: label })
  const note = Object.assign(document.createElement('span'), { className: 'ed-sr-only', textContent: desc, id: `ed-mi-desc-${++menuDescSeq}` })
  span.append(name, note)
  row.title = desc
  row.setAttribute('aria-label', label)
  row.setAttribute('aria-describedby', note.id)
  return span
}

export class Editor {
  private canvas!: SlideCanvas
  private panel!: PropsPanel
  /** Sidebar multi-selection: PARENT indices (slidesel.ts). The current slide
   *  is the anchor and the canvas slide; this set is what a drag moves and
   *  Delete removes. Empty = just the current slide, as before. */
  private thumbSel: number[] = []
  /** 中间的缩略图列：这一份稿子的画面目录 */
  private thumbs!: HTMLElement
  /** 左栏：AI 创作（材料 → 大纲 → 成稿，一段流程） */
  private rail!: HTMLElement
  private railHandle!: RailHandle
  private props!: HTMLElement
  private dirtyDot!: HTMLElement
  /** 顶栏的自动保存状态（常驻小字，不是 toast） */
  private saveChip!: HTMLElement
  private fileChip?: HTMLElement
  /** Name of a deck opened by DROP when no writable handle came with it. */
  private openedAs?: string
  private thumbTimer = 0
  /** The slide the list last scrolled into view (highlightSidebar). */
  private thumbRevealed = -1
  private presenting = false
  private avatarsBox!: HTMLElement
  /** the popover's "pictures still uploading" poll — runs only while it is open */
  private session: import('../sync/session').SyncSession | null = null
  /** side panel widths (px) — user-resizable, persisted per browser */
  private panelW = { left: 188, right: 236 }

  constructor(
    private root: HTMLElement,
    private store: Store,
  ) {
    this.build()
    this.wireKeyboard()
    // a slide-list change makes the sidebar selection's indices stale: drop it
    // (a drag re-selects the moved block by id right after its commit)
    store.on('slides', () => { this.thumbSel = []; this.rebuildSidebar() })
    store.on('current', () => this.highlightSidebar())
    store.on('doc', () => this.scheduleThumbs())
    store.on('dirty', () => {
      this.dirtyDot.classList.toggle('on', store.dirty)
    })
    window.addEventListener('beforeunload', (ev) => {
      if (store.dirty) ev.preventDefault()
    })
    this.wireAutosave()
    this.wirePaste()
    this.wireContextMenu()
    store.on('doc', () => this.syncLinkedCharts())
    store.on('doc', () => this.syncConnectors())
    store.on('doc', () => this.syncThemeRefs())
    store.on('doc', () => this.syncFonts())
    this.syncFonts()
    // A document that cannot write can ARRIVE in a running editor, not only boot
    // in one — an audience or reader copy dropped onto it, or loaded by script.
    // The build-time check never sees those, so the lock follows the document.
    store.on('doc', () => { if (!store.readOnly && !canWriteDeck(store.doc.collab)) this.enterReaderMode() })
    document.addEventListener('wizdeck:apply-layout', ((ev: CustomEvent) => {
      this.openLayoutPicker(ev.detail.anchor as HTMLElement, { kind: 'apply' })
    }) as EventListener)
    this.rebuildSidebar()
    /* 工作台的第一屏就是工作台本身：左边一栏「AI 创作」把材料变成稿子，
       中间的画布就是那份稿子，右边一栏改它的属性。没有第二道门。 */
  }

  /** wire the live-collaboration session (avatars, remote selections, relay) */
  connectSync(session: import('../sync/session').SyncSession) {
    this.session = session
    // presence arrivals/departures get a quiet heads-up — said once per REAL
    // arrival and departure (presencetoasts.ts: a departure must last, a
    // return within minutes is a flap of a throttled tab, not a join), and
    // not at all in a crowded room, where the per-peer toasts would storm
    const toasts = new PresenceToasts({
      toast: (kind, name) => this.toast(kind === 'joined' ? t('{name} joined', { name }) : t('{name} left', { name })),
    }, session.peers())
    session.onPeers(() => {
      this.renderAvatars()
      this.canvas.setRemotePeers(session.peers())
      toasts.update(session.peers())
    })
    // the relay refused something (too big, room full, throttled) — the user
    // needs to know, because for the permanent codes their change stays in
    // this copy and never reaches anyone else
    session.onNotice((n) => {
      let text = syncNoticeText(n)
      // pictures still uploading are informational here (see syncNoticeText)
      const pending = n.snapshot ? session.pendingBlobUploads() : 0
      if (pending > 0) text += ' ' + (pending === 1 ? t('1 picture is still uploading; it will follow.') : t('{n} pictures are still uploading; they will follow.', { n: pending }))
      this.toast(text)
    })
    this.canvas.onTextEditChange = (elId) => session.setEditing(elId)
    this.store.on('current', () => this.canvas.setRemotePeers(session.peers()))
    // a document that carries collab config joins its relay session — at
    // boot AND whenever one is loaded (Replace-from-JSON, update splice…),
    // but only when it is share-eligible (arrived with creds, or the user
    // opted in). A never-saved demo/template stays off the relay.
    this.tryJoin()
    this.store.on('doc', () => this.tryJoin())
  }

  /** Connect to the relay if the current doc is live AND share-eligible. */
  private tryJoin() {
    if (!this.session) return
    // an embedded view blocks every connection: no relay socket, no retry loop
    if (sandboxed()) return
    if (sharingOn(this.store) && this.session.shareEligible() && !onlineTransport()) {
      joinFromDoc(this.session, this.store)
    }
  }

  private renderAvatars() {
    if (!this.session) return
    this.avatarsBox.innerHTML = ''
    const peers = this.session.peers()
    // cap the strip so a crowded room can't blow out the topbar — show a few
    // overlapping avatars, then a "+N" pill that opens the Live panel (which
    // lists everyone, scrollable). Without this, N peers = N×28px of hard width.
    // MAX=3 keeps the strip < 100px so even a 1280px laptop topbar never
    // overflows (4+ clips the corner controls at that width — measured).
    const MAX = 3
    for (const peer of peers.slice(0, MAX)) {
      const chip = document.createElement('button')
      chip.className = 'ed-avatar'
      chip.style.background = cssColor(peer.color, '#888') // a peer's colour: gated
      chip.textContent = (peer.name || '?').trim().charAt(0).toUpperCase() || '?'
      const idx = this.store.doc.slides.findIndex((s) => s.id === peer.slide)
      chip.title =
        idx >= 0
          ? t('{name} — on slide {n} (click to follow)', { name: peer.name, n: idx + 1 })
          : peer.name
      chip.addEventListener('click', () => {
        const i = this.store.doc.slides.findIndex((s) => s.id === peer.slide)
        if (i >= 0) this.store.goTo(i)
      })
      this.avatarsBox.appendChild(chip)
    }
    const extra = peers.length - MAX
    if (extra > 0) {
      const more = document.createElement('span')
      more.className = 'ed-avatar ed-avatar-more'
      more.textContent = `+${extra}`
      more.title = t('{n} more in this room', { n: extra })
      this.avatarsBox.appendChild(more)
    }
  }

  // --- DOM ----------------------------------------------------------------

  private build() {
    // Everything the previous build hung on window, document or the store dies
    // with its DOM. build() runs again on every language switch, and each run
    // used to add another resize listener, another ResizeObserver and eight
    // outside-press listeners that kept the old bar alive and re-fitted it.
    this.buildScope.abort()
    this.buildScope = new AbortController()
    for (const o of this.buildObservers) o.disconnect()
    this.buildObservers = []
    this.root.innerHTML = ''
    this.root.className = 'ed-root'

    // topbar
    const bar = div('ed-topbar')
    // 标志是品牌标记，不是按钮：以前点它会弹「关于」，那在桌面应用里成立，
    // 在一个嵌进宿主的编辑器里读起来像 bug。现在它是惰性的，关于面板连同
    // 它承载的东西（版本、更新、离线、压缩图片、外观、文档属性）一起删掉了。
    const logo = document.createElement('span')
    logo.className = 'ed-logo'
    logo.innerHTML = brandMarkSvg(24) + ' <b>WizDeck</b>'
    const title = document.createElement('input')
    title.className = 'ed-title'
    title.title = t('Deck title — shown in the tab, on {{title}} fields, and as the suggested file name')
    title.value = this.store.doc.title
    title.spellcheck = false
    title.addEventListener('change', () => {
      this.store.commit(() => { this.store.doc.title = title.value || 'Untitled' })
      this.syncWindowTitle()
    })
    // remote/programmatic title changes reflect live (unless being typed in)
    const offTitle = this.store.on('doc', () => {
      if (document.activeElement !== title && title.value !== this.store.doc.title) {
        title.value = this.store.doc.title
        this.syncWindowTitle()
      }
    })
    this.buildScope.signal.addEventListener('abort', offTitle)

    // The FILE this deck is open as — deliberately separate from the deck
    // title above, because the two drift apart constantly (rename the deck and
    // the file on disk keeps its old name) and only one of them answers "what
    // does ⌘S overwrite?". Absent until the answer is knowable: a never-saved
    // deck has no file, and saying so would be noise.
    this.fileChip = div('ed-filechip')
    this.fileChip.hidden = true
    this.dirtyDot = div('ed-dirty')
    // Capability-aware: on Safari/Firefox (and every iOS browser) there is no
    // File System Access API, so ⌘S CANNOT rewrite this file — it hands back a
    // copy. Promising in-place saving and retracting it in a toast after the
    // first save is worse than saying the true thing before any work is lost.
    this.dirtyDot.title = canWriteInPlace()
      ? t('Unsaved changes — ⌘S saves this file in place')
      : t('Unsaved changes — ⌘S downloads an updated copy (this browser can’t rewrite the file)')

    const insert = div('ed-group ed-insert')
    insert.append(
      this.textDropdown(),
      this.shapeDropdown(),
      btn(ICONS.image, t('Image'), () => this.pickImage(),
        t('Add an image — or just paste one (⌘V) straight onto the slide')),
      this.mediaDropdown(),
      btn(ICONS.table, t('Table'), () => this.canvas.insert(this.newTable()),
        t('Add a table — edit cells inline; turn it into a live chart from the panel')),
      btn(ICONS.chart, t('Chart'), () => this.canvas.insert(defaultChart(applyChartPalette(CHART_PRESETS.bar(), this.store.doc.theme))),
        t('Add a chart — edit it visually or link it to a table so it updates live')),
      btn(ICONS.code, t('Code'), () => this.canvas.insert(defaultCode({ color: readableInk(this.store.slide.background) }), true),
        t('Add a code snippet')),
    )

    const actions = div('ed-group ed-group-right')
    const undoB = btn(ICONS.undo, '', () => this.store.undo(), t('Undo (⌘Z)'))
    const redoB = btn(ICONS.redo, '', () => this.store.redo(), t('Redo (⇧⌘Z)'))
    const saveB = btn(ICONS.save, t('Save'), () => this.save(false), canWriteInPlace()
      ? t('Save — rewrite this file in place (⌘S)')
      : t('Save — download an updated copy (⌘S). This browser can’t rewrite the open file.'))
    saveB.appendChild(this.dirtyDot) // the amber unsaved-changes dot lives ON Save
    const helpB = btn('<b class="ed-help-q">?</b>', '', () => this.openHelp(), t('Shortcuts & tips (?)'))
    helpB.classList.add('ed-btn-help')
    this.avatarsBox = div('ed-avatars')
    // Intuitive grouping: LEFT = the document (identity · title · save-state ·
    // undo/redo history) · CENTRE = insert tools · RIGHT = output & sharing
    // (print · collaborators · Live · Save · more) with help pinned to the corner.
    const history = div('ed-group ed-group-history')
    history.append(undoB, redoB)
    const saveGroup = div('ed-split')
    saveGroup.append(saveB, this.saveDropdown())

    /* 自动保存状态：一条常驻的小字，不是弹出来的 toast。
       改动一直在被存下去，这件事应该是「看得见的安心」，而不是一个需要被
       注意到的瞬间 —— 所以它不闪、不跳，只是安静地把上次存下的时间放在那里。 */
    this.saveChip = div('ed-savechip')
    this.saveChip.title = t('改动会自动存进这个浏览器；如果这份稿子存在服务端，也会同步过去。')
    this.setSaveState('idle')

    /* 顶栏右侧只留「关于这份稿子本身」的东西：自动保存状态、协作者、保存、
       帮助。原来的预览 / 演示 / 导出三个按钮都搬走了 —— 预览浮层整块删掉，
       演示搬到画布右下角（缩放条旁边），四条导出路线并进「保存」的下拉菜单。
       顶栏不再承担「出口」，它只负责「编辑」。 */
    actions.append(this.saveChip, this.avatarsBox, saveGroup, helpB)

    // Phone chrome: two menus that stay EMPTY on a wide screen. Nothing is
    // duplicated — applyPhoneChrome moves the real buttons in and out, so every
    // listener, tooltip and live reference (dirtyDot) keeps working wherever
    // the button currently sits.
    const insertMenu = div('ed-menu')
    const insertD = div('ed-dropdown ed-phone-only')
    insertD.append(
      btn(ICONS.plus, t('Insert'), () => insertD.classList.toggle('open'), t('Insert — text, shapes, images, media, tables, charts')),
      insertMenu)
    // These two were the only dropdowns in the bar without an outside-press
    // dismissal, and they are the two that exist ONLY on a phone — so the menus
    // hardest to escape were the ones a thumb could not escape at all. Picking
    // an item closes them; anything else left them standing over the canvas.
    this.closeOnOutsidePress(insertD)
    const moreMenu = div('ed-menu')
    const moreD = div('ed-dropdown ed-phone-only')
    moreD.append(
      btn('<b>⋯</b>', t('More'), () => {
        // Fill BEFORE opening: the save-as list reflects live state (is this
        // file encrypted?) and must be current the moment it becomes visible.
        if (!moreD.classList.contains('open')) this.fillPhoneSaveAs(moreMenu, moreD)
        moreD.classList.toggle('open')
      }, t('More actions')),
      moreMenu)
    this.closeOnOutsidePress(moreD)
    const slidesB = btn(ICONS.panelLeft, t('Slides'), () => this.togglePanel('left'), t('Slides — show or hide the slide list'))
    slidesB.classList.add('ed-phone-only')
    const formatB = btn(ICONS.panelRight, t('Format'), () => this.togglePanel('right'), t('Format — show or hide the properties panel'))
    formatB.classList.add('ed-phone-only')
    /* 左栏在手机上也是抽屉，所以它也要有一个开关 —— 它是「生成」这件事的
       入口，不能只藏在别处。 */
    const railB = btn(ICON_AI, t('AI 创作'), () => this.togglePanel('rail'), t('AI 创作 — 从材料生成大纲与课件'))
    railB.classList.add('ed-phone-only')
    const phoneTools = div('ed-phone-tools')
    phoneTools.append(railB, slidesB, insertD, history)

    this.syncWindowTitle()

    this.phoneChrome = {
      insertD, insertMenu, moreD, moreMenu, slidesB, formatB, insert, actions, history,
      // order matters: this is the order they appear in the ⋯ menu
      demote: [redoB, helpB],
      // filled in once the bar is fully assembled (formatB lands last)
      authored: new Map(), homeOf: new Map(),
    }

    bar.append(logo, title, this.fileChip, phoneTools, insert, actions, moreD)

    // main area
    const main = div('ed-main')
    /* 左栏：一根竖栏，一个面板。
       面板本身在 rail.ts 里搭；这里只给它一块空地 —— AI 创作那一块要等服务端
       的能力面（/health）才知道能不能生成，所以它是异步填的。 */
    const aiHost = div('ed-rail-panel-host')
    const railFoot = div('ed-rail-foot')
    this.railHandle = createRail({ panel: aiHost, footer: railFoot })
    this.rail = this.railHandle.el
    /* 中间的缩略图列：以前它是最左边的侧栏，现在它站在画布左边 —— 左边
       留给「怎么做出这份稿子」，缩略图只负责「这份稿子有哪些页」。 */
    this.thumbs = div('ed-thumbs')
    const canvasWrap = div('ed-canvas-wrap')
    /* 演示：全屏放映。它住在画布右下角、缩放条旁边 —— 「讲」的是这份稿子，
       稿子就在眼前，所以按钮也该站在稿子旁边，而不是远在顶栏。 */
    const pill = div('ed-dropdown ed-present-pill')
    const showB = btn(ICONS.slideshow, t('演示'), () => this.present(false, true),
      t('Start the slideshow fullscreen — F toggles fullscreen, S opens speaker view, Esc ends'))
    showB.classList.add('ed-pill-main')
    // Nudge: newcomers don't always spot how to start a show — run the neon
    // runner around the Slideshow pill on EVERY editor load until they've
    // actually started a slideshow once (flag set in present(), not when the
    // hint merely plays — so it keeps nudging until it's used). Hover replays it
    // any time (CSS :hover). When the laps finish fading, just drop the class so
    // hover takes over cleanly (a lingering class would replay on mouse-out).
    if (!lsGet('wizdeck-slideshow-started')) pill.classList.add('ed-hint-pulse')
    pill.addEventListener('animationend', (e) => {
      if ((e as AnimationEvent).animationName !== 'ed-runner-fade') return
      pill.classList.remove('ed-hint-pulse')
    })
    const caret = btn('<span class="ed-caret" aria-hidden="true">▴</span>', '', () => pill.classList.toggle('open'),
      t('More ways to present'))
    caret.classList.add('ed-pill-caret')
    const pmenu = div('ed-menu')
    const pItem = (icon: string, label: string, title: string, onClick: () => void) => {
      const b = btn(icon, label, () => { pill.classList.remove('open'); onClick() }, title)
      pmenu.appendChild(b)
    }
    pItem(ICONS.window, t('Present in this tab'), t('Fills this tab instead of going fullscreen — handy for testing or sharing a window'), () => this.present(false, false))
    pItem(ICONS.presenter, t('Open speaker view'), t('Notes, controls and slide thumbnails in a separate window — drag it to a second screen. On macOS, open it before going fullscreen.'), () => this.openSpeakerView())
    pill.append(showB, caret, pmenu)
    document.addEventListener('pointerdown', (ev) => {
      if (!pill.contains(ev.target as Node)) pill.classList.remove('open')
    }, { signal: this.buildScope.signal })
    // shared bottom-right cluster: [Slideshow pill] [zoom pill] — the canvas
    // appends its zoombar to canvasWrap; we adopt it into the cluster below.
    const corner = div('ed-corner-br')
    corner.appendChild(pill)
    canvasWrap.appendChild(corner)
    queueMicrotask(() => {
      const zb = canvasWrap.querySelector('.ed-zoombar')
      if (zb) corner.appendChild(zb)
    })
    this.props = div('ed-props')
    main.append(this.rail, this.makeResizer('left'), this.thumbs, canvasWrap, this.makeResizer('right'), this.props)

    this.root.append(bar, main)

    // phones/small windows: start with both panels collapsed so the CANVAS
    // is what you see — the topbar toggles (and [ / ]) bring them back
    if (window.innerWidth < 700) {
      this.thumbs.classList.add('ed-collapsed')
      this.props.classList.add('ed-collapsed')
      this.rail.classList.add('ed-collapsed')
    }

    actions.insertBefore(formatB, saveGroup)

    // The authored desktop layout, captured once the bar is fully assembled.
    // Unfolding REPLAYS this instead of guessing where each button belongs.
    // Guessing is what the old restore did — everything except demote[0] went
    // back to `actions` immediately before formatB — and it could not be right:
    // Comment is authored into the INSERT group, so it changed groups entirely,
    // and pdf/share/lang/help landed in a row after Save instead of interleaved
    // with the avatars strip, leaving Save sitting after Help.
    for (const g of [history, insert, actions]) {
      this.phoneChrome.authored.set(g, [...g.children] as HTMLElement[])
    }
    for (const [g, kids] of this.phoneChrome.authored) {
      for (const k of kids) this.phoneChrome.homeOf.set(k, g)
    }

    // drive it now and whenever the bar's size or content changes.
    // build() has just re-authored the bar, so whatever folding state a PREVIOUS
    // bar was in no longer describes this DOM. Without this reset a rebuild on a
    // phone (switching language, say) would early-return on `true === true` and
    // leave the freshly authored DESKTOP bar in place — overflowing, with Save
    // off-screen again.
    this.phoneChromeOn = null
    this.topbar = bar
    this.fitTopbar()
    // A ResizeObserver on the bar itself is the primary width signal. It fires
    // for every viewport change (matchMedia change events do not fire at all
    // under CDP-driven viewport changes, and a phone ROTATING is exactly this
    // path); the plain resize listener is belt and braces on top. fitTopbar
    // is idempotent, so the overlap costs a few reads.
    const signal = this.buildScope.signal
    this.barRO = new ResizeObserver(() => this.fitTopbar())
    this.barRO.observe(bar)
    window.addEventListener('resize', () => this.fitTopbar(), { signal })
    // The bar's CONTENT changes width too, at a constant viewport (avatars
    // join, the update chip appears, the file chip fills in, the "Saved" tag
    // flashes), and each of these used to clip the end of the bar. fitTopbar
    // drops the records its own mutations queue, so this cannot loop.
    this.barMO = new MutationObserver(() => this.fitTopbar())
    this.barMO.observe(bar, {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['style', 'hidden'],
    })

    // On a narrow phone the bar scrolls sideways, which makes it a clipping
    // container — so the menus hanging off ＋ and ⋯ are positioned against the
    // VIEWPORT instead (styles.css). The one thing they cannot read from CSS is
    // where the bar ends: its height moves with the safe-area insets, which
    // differ per device and change when the phone rotates.
    const publishBarBottom = () =>
      this.root.style.setProperty('--ed-bar-bottom', `${Math.round(bar.getBoundingClientRect().bottom)}px`)
    const bottomRO = new ResizeObserver(publishBarBottom)
    bottomRO.observe(bar)
    window.addEventListener('resize', publishBarBottom, { signal })
    this.buildObservers.push(this.barRO, this.barMO, bottomRO)
    publishBarBottom()

    this.wireDrawerDismiss()
    this.restorePanelWidths()
    this.canvas = new SlideCanvas(canvasWrap, this.store)
    this.canvas.onSlideNav = (dir) => this.store.goToLinear(dir)
    this.panel = new PropsPanel(this.props, this.store)
    this.panel.onListIndent = (dir) => { this.canvas.indentList(dir) }

    /* 左栏：AI 创作。它要问一次服务端「能不能生成」，所以是异步的 ——
       在那之前，先放一句话，别留一块空白让人以为坏了。 */
    this.mountAiPanel(aiHost)

    /* 左栏底部：我的课件（服务端仓库里的那些稿子）。 */
    const decksBtn = btn(ICONS.front, t('我的课件'), () => this.openDeckListDialog(), t('打开服务端保存的课件'))
    decksBtn.classList.add('ed-btn-decks')
    railFoot.appendChild(decksBtn)

    if (!canWriteDeck(this.store.doc.collab)) this.enterReaderMode()
  }

  /**
   * 左栏「AI 创作」面板：先问服务端能不能生成，再把面板装进去。
   *
   * 服务端不可达时不假装能用：面板上写明缺什么、给出启动命令 —— 一个点了没
   * 反应的按钮比一句实话更让人费时间。
   */
  private async mountAiPanel(host: HTMLElement) {
    const status = await serverStatus()
    if (!status.ok) {
      host.innerHTML =
        `<div class="wd-start-offline">` +
          `<b>${t('连不上服务端')}</b>` +
          `<p>${escapeHtml(status.reason || '')}</p>` +
          `<code>npm start</code>` +
          `<p class="wd-start-offlinenote">${t('这个页面必须由 WizDeck 服务托管才能生成与导出；单文件 .wizdeck.html 仍然可以离线编辑。')}</p>` +
        `</div>`
      return
    }
    const panel = createAiPanel({
      size: () => this.store.doc.size,
      apply: (doc, meta) => this.applyGeneratedDeck(doc, meta),
      configureAi: async () => {
        /* 模型与配图是两份配置：只动了配图也要刷新能力，否则「配图」下拉还写着
           上一份事实。 */
        let touched = false
        const saved = await openAiSettingsDialog({ onImages: () => { touched = true } })
        return (saved || touched) ? serverStatus(true) : null
      },
      /* 成稿简报里的数字来自**画布上这份真的稿子**，不是生成时的估算 ——
         生成之后用户可能又改了几页，字数早就不一样了。 */
      deckStats: () => deckStats(this.store.doc),
      /* 成稿已经落在中间的画布上了。左栏不再切到别的地方（以前是切到
         「页面管理」），它就地进入成稿状态。 */
      onGenerated: () => { /* 画布已经更新，这里不需要额外动作 */ },
      /* ★ 逐页实时预览：模型画完一页 → 这一页当场铺到画布上。 */
      previewPage: (index, svg, title, total) => this.previewDesignPage(index, svg, title, total),
      /* 这一轮没成：把用户原来的稿子还回去（别把一堆预览页留在画布上）。 */
      previewFailed: () => this.restoreDesignPreview(),
    }, status)
    host.appendChild(panel.el)
  }

  /** Live viewer: block user edits (store.readOnly), hide editing chrome, and
   *  show a banner. Remote ops still apply — the deck updates as others edit. */
  private enterReaderMode() {
    this.store.readOnly = true
    document.body.classList.add('ed-reader')
    const banner = div('ed-reader-banner')
    banner.innerHTML = `<span class="ed-reader-dot"></span>${t('Read-only — viewing this live session. You can watch and present, but not edit.')}`
    document.body.appendChild(banner)
  }

  // --- resizable side panels ------------------------------------------------

  private static PANEL_BOUNDS = { left: [110, 400], right: [190, 520] } as const
  private static PANEL_DEFAULTS = { left: 188, right: 236 } as const

  private restorePanelWidths() {
    try {
      const saved = lsJson<Record<string, number>>('wizdeck-ed-panels', {})
      for (const side of ['left', 'right'] as const) {
        const [min, max] = Editor.PANEL_BOUNDS[side]
        if (typeof saved[side] === 'number') this.panelW[side] = Math.min(max, Math.max(min, saved[side]))
      }
    } catch { /* corrupt storage — keep defaults */ }
    this.applyPanelWidths()
  }

  private applyPanelWidths() {
    this.thumbs.style.setProperty('--panew', `${this.panelW.left}px`)
    this.props.style.setProperty('--panew', `${this.panelW.right}px`)
  }

  private panelToggles: { left?: HTMLElement; right?: HTMLElement } = {}

  private updatePanelChevrons() {
    const glyph = (side: 'left' | 'right') => {
      const collapsed = (side === 'left' ? this.thumbs : this.props).classList.contains('ed-collapsed')
      // chevron points where clicking will move the boundary. 'left'/'right'
      // name the DOM order, not the screen: under an RTL chrome the slide list
      // sits on the right, so the arrow that means "open me" turns around too.
      const g = side === 'left' ? (collapsed ? '›' : '‹') : (collapsed ? '‹' : '›')
      return isRtl() ? (g === '›' ? '‹' : '›') : g
    }
    for (const side of ['left', 'right'] as const) {
      const b = this.panelToggles[side]
      if (b) {
        b.textContent = glyph(side)
        const collapsed = (side === 'left' ? this.thumbs : this.props).classList.contains('ed-collapsed')
        b.title = collapsed
          ? side === 'left' ? t('Show slide list ([)') : t('Show properties (])')
          : side === 'left' ? t('Hide slide list ([)') : t('Hide properties (])')
      }
    }
  }

  private makeResizer(side: 'left' | 'right'): HTMLElement {
    const handle = div('ed-resizer')
    handle.title = t('Drag to resize · double-click to reset')
    const toggle = document.createElement('button')
    toggle.className = 'ed-panel-toggle'
    toggle.addEventListener('click', (ev) => {
      ev.stopPropagation()
      this.togglePanel(side)
    })
    this.panelToggles[side] = toggle
    handle.appendChild(toggle)
    queueMicrotask(() => this.updatePanelChevrons())
    const commit = () => {
      lsSet('wizdeck-ed-panels', JSON.stringify(this.panelW))
      // thumbnails render at a width derived from the sidebar — refit them
      if (side === 'left') this.rebuildSidebar()
    }
    handle.addEventListener('mousedown', (down) => {
      if (down.target === toggle) return // the chevron is a click, not a drag
      const panel = side === 'left' ? this.thumbs : this.props
      if (panel.classList.contains('ed-collapsed')) return
      down.preventDefault()
      const startX = down.clientX
      const startW = this.panelW[side]
      const [min, max] = Editor.PANEL_BOUNDS[side]
      panel.classList.add('ed-noanim')
      document.body.classList.add('ed-col-resizing')
      const move = (ev: MouseEvent) => {
        const dx = ev.clientX - startX
        // clientX is physical; which way widens the panel depends on which
        // screen edge it is docked to, and RTL swaps the two panels over.
        const widens = (side === 'left') !== isRtl() ? dx : -dx
        this.panelW[side] = Math.min(max, Math.max(min, startW + widens))
        this.applyPanelWidths()
      }
      const up = () => {
        window.removeEventListener('mousemove', move)
        window.removeEventListener('mouseup', up)
        panel.classList.remove('ed-noanim')
        document.body.classList.remove('ed-col-resizing')
        commit()
      }
      window.addEventListener('mousemove', move)
      window.addEventListener('mouseup', up)
    })
    handle.addEventListener('dblclick', () => {
      this.panelW[side] = Editor.PANEL_DEFAULTS[side]
      this.applyPanelWidths()
      commit()
    })
    return handle
  }

  /** Collapse/expand the slide list or the properties panel. */
  private phoneChrome: {
    insertD: HTMLElement; insertMenu: HTMLElement
    moreD: HTMLElement; moreMenu: HTMLElement
    slidesB: HTMLElement; formatB: HTMLElement
    insert: HTMLElement; actions: HTMLElement; history: HTMLElement
    demote: HTMLElement[]
    /** each group's children in authored desktop order — replayed on unfold */
    authored: Map<HTMLElement, HTMLElement[]>
    /** which group each button was authored into */
    homeOf: Map<HTMLElement, HTMLElement>
  } | null = null

  /**
   * Fold the topbar into menus, and unfold it again when there is room.
   * Driven by fitTopbar (every phone, plus any window where even the icon
   * tier overflows). REPARENTS the existing buttons rather than building
   * phone copies: a duplicate would need its own listeners and would desync
   * from live state (the dirty dot lives ON the save button; the comment
   * button carries an armed class). Moving a node keeps all of that by
   * construction.
   */
  private applyPhoneChrome(on: boolean) {
    const p = this.phoneChrome
    if (!p || this.phoneChromeOn === on) return
    // A FRESH bar is already in its authored desktop order, so there is nothing
    // to put back — and running the restore below anyway does not just waste
    // work, it REORDERS: every demoted button lands before formatB regardless
    // of where it started, so Comment and Export PDF jumped groups and Save
    // ended up after Help. Switching language then *fixed* it, because build()
    // re-authors the bar and this call early-returns second time around, which
    // is why the bug read as "the order changes when I switch language" when it
    // was the first load that was wrong.
    const fresh = this.phoneChromeOn === null
    this.phoneChromeOn = on
    if (on) {
      // the six insert tools + comment go under ＋
      while (p.insert.firstChild) p.insertMenu.appendChild(p.insert.firstChild)
      for (const b of p.demote) {
        if (!b.parentElement) continue
        // Undo/redo/PDF are icon-only BY DESIGN in the bar (no <span> at all),
        // so the menu's label rule has nothing to reveal and they would sit in
        // ⋯ as mystery glyphs. Borrow the tooltip, minus its shortcut: "Redo
        // (⇧⌘Z)" -> "Redo". No new strings, and desktop is untouched.
        // A demoted DROPDOWN is a wrapper, so label its TRIGGER and ask the
        // trigger alone whether it already has one. Asking the wrapper always
        // answers yes — it contains the menu it hides, and that menu is full of
        // spans. Language lost its label to exactly that: it sat in ⋯ as a bare
        // globe while everything around it was captioned.
        const face = b.classList.contains('ed-dropdown')
          ? (b.firstElementChild as HTMLElement | null)
          : b
        if (face && !face.querySelector('span') && face.title) {
          const lab = document.createElement('span')
          lab.dataset.phoneLabel = '1'
          // "Redo (⇧⌘Z)" -> "Redo"; "Not sharing yet — click…" -> "Not sharing yet"
          lab.textContent = face.title.split('(')[0].split('—')[0].trim()
          face.appendChild(lab)
        }
        p.moreMenu.appendChild(b)
      }
    } else if (!fresh) {
      while (p.insertMenu.firstChild) p.insert.appendChild(p.insertMenu.firstChild)
      for (const lab of p.moreMenu.querySelectorAll('[data-phone-label]')) lab.remove()
      // The save-as rows are a phone-only copy; on a wide screen the split
      // button's caret is back and owns that list again.
      for (const row of p.moreMenu.querySelectorAll('[data-phone-saveas]')) row.remove()
      // Back to their authored homes, in their authored order.
      //
      // Both halves matter. Sending each button to the group it was authored
      // into is what keeps Comment in the INSERT group instead of migrating it
      // to actions; replaying the captured order is what stops pdf/share/lang/
      // help from landing in a row and pushing Save past Help. Re-appending in
      // order is deliberately not "insert before the sibling I remember" —
      // that sibling may itself be demoted and not back yet.
      for (const b of p.demote) p.homeOf.get(b)?.appendChild(b)
      for (const [group, order] of p.authored) {
        for (const child of order) {
          if (child.parentElement === group) group.appendChild(child)
        }
      }
      p.moreD.classList.remove('open')
      p.insertD.classList.remove('open')
    }
  }

  private phoneChromeOn: boolean | null = null
  private topbar: HTMLElement | null = null
  private barRO: ResizeObserver | null = null
  private barMO: MutationObserver | null = null
  /** Scope of one build(): aborted by the next, so the window/document/store
   *  listeners the bar and its dropdowns register never outlive their DOM. */
  private buildScope = new AbortController()
  private buildObservers: (ResizeObserver | MutationObserver)[] = []

  /**
   * Size the topbar by MEASURING it, not by width breakpoints. Breakpoints
   * in px were wrong here: browser zoom, OS text scaling, wider translations
   * and live content (avatars, the update chip) all change how much room the
   * same buttons need at the same viewport width, and each of those cases
   * used to clip the end of the bar. Instead, start from the widest layout
   * and step down a tier while the bar still overflows its own box. First
   * ed-bar-compact hides the button labels, then ed-bar-tight drops the
   * wordmark, then ed-bar-fold moves buttons into menus (applyPhoneChrome).
   */
  private fitTopbar() {
    const bar = this.topbar
    if (!bar || !bar.isConnected) return
    this.syncDrawerMode()
    const tiers = ['ed-bar-compact', 'ed-bar-tight', 'ed-bar-fold']
    // Phones fold unconditionally. The 700px media query is also what turns
    // the panels into overlay drawers, and the folded bar belongs with it.
    if (window.innerWidth <= 700) {
      bar.classList.add(...tiers)
      this.applyPhoneChrome(true)
      this.barMO?.takeRecords()
      return
    }
    // Re-fitting starts by unfolding, which reparents buttons and would slam
    // shut a dropdown the user is reading. Skip while one is open; the next
    // resize or content change runs this again.
    if (bar.querySelector('.ed-dropdown.open')) return
    // scrollWidth counts content that sticks out of the padding box even with
    // overflow visible, so "scrollWidth > clientWidth" IS the clipped-buttons
    // condition (ed-root clips whatever leaks). The 1px slack absorbs
    // subpixel rounding at fractional zoom levels.
    const overflow = () => bar.scrollWidth - bar.clientWidth > 1
    // The title input is the bar's only shrinkable item, so flexbox crushes
    // it toward its 48px floor before anything overflows. Waiting for hard
    // overflow would mean full button labels beside an unusable title, so
    // step down while the title is squeezed badly, not only on true overflow.
    const title = bar.querySelector<HTMLElement>('.ed-title')
    const cramped = () => overflow() || (!!title && title.getBoundingClientRect().width < 120)
    bar.classList.remove(...tiers)
    this.applyPhoneChrome(false)
    if (cramped()) bar.classList.add('ed-bar-compact')
    if (cramped()) bar.classList.add('ed-bar-tight')
    if (overflow()) {
      bar.classList.add('ed-bar-fold')
      this.applyPhoneChrome(true)
    }
    // the class flips and reparenting above queued mutation records of their
    // own; drop them, or the observer re-runs this forever
    this.barMO?.takeRecords()
  }

  /** 三根竖栏：缩略图（left）、左栏（rail）、属性（right）。 */
  private panelEl(side: 'left' | 'right' | 'rail'): HTMLElement {
    return side === 'left' ? this.thumbs : side === 'rail' ? this.rail : this.props
  }

  togglePanel(side: 'left' | 'right' | 'rail') {
    this.panelEl(side).classList.toggle('ed-collapsed')
    this.updatePanelChevrons()
    // the canvas wrap resizes; its ResizeObserver re-fits the stage
  }

  /**
   * Below 700px the two side panels stop being columns and become overlay
   * DRAWERS (styles.css) — they cover the canvas rather than sitting beside it.
   * That is the width at which "leave the panel open" stops being free.
   */
  private get panelsAreDrawers(): boolean {
    // The 700px here is the SAME constant as fitTopbar()'s phone check and the
    // `@media (max-width: 700px)` block that turns the panels into drawers —
    // this asks the panel question, not the topbar one. #239 replaced the bar's
    // width-breakpoint machinery (a matchMedia `phoneQuery`) with measuring, and
    // that is why the old `phoneQuery?.matches ??` prefix that used to sit here
    // no longer compiles. It was only ever a cache of this same comparison.
    return window.innerWidth <= 700
  }

  /** 上一次判断「现在是不是抽屉模式」。null = 还没判断过。 */
  private lastDrawerMode: boolean | null = null

  /**
   * 窗口变窄时把三根竖栏收起来，变宽时再放出来。
   *
   * 为什么要在**跨过**的那一刻做，而不是一直盯着：桌面窗口拖窄到手机宽度时，
   * 属性面板还开着的话，它会盖住画布 —— 用户看到的整个屏幕是一张属性表，
   * 而不是他正在改的那一页。收起来只是一次「换形态」，不是把他正在做的事
   * 取消掉（面板里的内容都还在，随时能再打开）。
   */
  private syncDrawerMode() {
    const drawers = this.panelsAreDrawers
    if (this.lastDrawerMode === drawers) return
    const first = this.lastDrawerMode === null
    this.lastDrawerMode = drawers
    if (first) return // build() 已经按初始宽度摆过一次
    if (drawers) {
      this.closePanel('left')
      this.closePanel('right')
      this.closePanel('rail')
    } else {
      this.thumbs.classList.remove('ed-collapsed')
      this.props.classList.remove('ed-collapsed')
      this.rail.classList.remove('ed-collapsed')
    }
    this.updatePanelChevrons()
  }

  /** Close a panel if it is open — idempotent, unlike togglePanel. */
  private closePanel(side: 'left' | 'right' | 'rail') {
    const el = this.panelEl(side)
    if (el.classList.contains('ed-collapsed')) return
    el.classList.add('ed-collapsed')
    this.updatePanelChevrons()
  }

  /** Open a panel if it is closed — idempotent, unlike togglePanel. */
  private openPanel(side: 'left' | 'right' | 'rail') {
    const el = this.panelEl(side)
    if (!el.classList.contains('ed-collapsed')) return
    el.classList.remove('ed-collapsed')
    this.updatePanelChevrons()
  }

  /** Dismiss an open dropdown when a press lands outside it — the behaviour the
   *  bar's other menus already wire up one by one. */
  private closeOnOutsidePress(wrap: HTMLElement) {
    document.addEventListener('pointerdown', (ev) => {
      if (!wrap.contains(ev.target as Node)) wrap.classList.remove('open')
    }, { signal: this.buildScope.signal })
  }

  /**
   * Tapping away from a drawer dismisses it — the gesture every sheet on a
   * phone answers to, and the only one available when the drawer covers the
   * control that opened it.
   *
   * Two conditions keep it honest. It only runs while the panels ARE drawers:
   * on a wide screen they are columns beside the canvas, where a click on the
   * canvas is just a click on the canvas. And a press inside the topbar is
   * exempt, because ☰ and Format must keep working as TOGGLES — closing on
   * their pointerdown would let the click that follows reopen what it just
   * closed, and the buttons would never shut anything.
   */
  private wireDrawerDismiss() {
    document.addEventListener('pointerdown', (ev) => {
      if (!this.panelsAreDrawers) return
      const target = ev.target as Node
      if (target instanceof Element && target.closest('.ed-topbar')) return
      if (!this.thumbs.contains(target)) this.closePanel('left')
      if (!this.props.contains(target)) this.closePanel('right')
      if (!this.rail.contains(target)) this.closePanel('rail')
    }, { capture: true, signal: this.buildScope.signal })
  }

  // --- Save dropdown: copy / new deck / template -----------------------------

  private saveDropdown(): HTMLElement {
    const wrap = div('ed-dropdown')
    const menu = div('ed-menu ed-save-menu')
    const trigger = btn('<span class="ed-caret" aria-hidden="true">▾</span>', '', () => {
      wrap.classList.toggle('open')
      if (wrap.classList.contains('open')) rebuild()
    }, t('Save as… — copy, new deck, password'))
    trigger.classList.add('ed-split-caret')
    const rebuild = () => {
      menu.textContent = ''
      this.buildSaveAsItems(menu, () => wrap.classList.remove('open'))
    }
    wrap.append(trigger, menu)
    document.addEventListener('pointerdown', (ev) => {
      if (!wrap.contains(ev.target as Node)) wrap.classList.remove('open')
    }, { signal: this.buildScope.signal })
    return wrap
  }

  /**
   * The Save-as list, built into `into`.
   *
   * Rebuilt on every open because it reflects live state: an encrypted file
   * offers Change/Remove password where a plain one offers Encrypt.
   *
   * It takes a container so ONE list can serve two homes — the desktop split
   * button's dropdown, and the ⋯ menu on a phone, where the caret that opens
   * this list does not fit beside a 44px Save button. `mark` tags what it
   * creates so the phone copy can be torn down again without disturbing the
   * real toolbar buttons parked in that same menu.
   */
  private buildSaveAsItems(into: HTMLElement, close: () => void, mark = false) {
    const tag = <T extends HTMLElement>(el: T): T => {
      if (mark) el.dataset.phoneSaveas = '1'
      return el
    }
    const item = (icon: string, label: string, title: string, onClick: () => void) => {
      const b = document.createElement('button')
      b.className = 'ed-btn'
      if (icon) b.innerHTML = icon
      b.appendChild(menuLabel(label, title, b))
      b.addEventListener('click', () => {
        close()
        onClick()
      })
      into.appendChild(tag(b))
    }
    {
      // FILE operations only — everything that goes to OTHER PEOPLE lives in
      // the Share panel (one mental model: Save = for me, Share = for others).
      item(ICONS.copy, t('Save a copy…'),
        t('A backup of this deck for yourself — same deck, same live session.'),
        () => void this.save(true))
      item(ICONS.plus, t('Duplicate as new deck…'),
        t('A separate deck for you — same content, new identity; it never syncs with this one.'),
        () => this.saveAsNewDeck())
      if (isEncryptionActive()) {
        item(ICONS.lock, t('Change password…'),
          t('Pick a new password for this file — takes effect on the next save.'),
          () => void this.setFilePassword())
        item(ICONS.lock, t('Remove password'),
          t('Stop encrypting this file — the next save writes it as plain, readable JSON again.'),
          () => {
            setEncryptionPassword(null)
            this.syncWindowTitle() // the deck title may return to the tab
            this.toast(t('Password removed — the next save writes an unencrypted file'))
            void this.save(false)
          })
      } else {
        item(ICONS.lock, t('Encrypt with password…'),
          t('Protect this file with a password: the document (collaboration keys included) is encrypted at rest with AES-256. The password cannot be recovered.'),
          () => void this.setFilePassword())
      }
      // the document AS DATA — history and the AI/JSON round-trip live with
      // the other file operations now (they were buried in the About dialog)
      into.appendChild(tag(div('ed-menu-sep')))
      item(ICONS.history, t('Version history…'),
        t('Restore an earlier auto-saved version of this deck (kept locally in this browser).'),
        () => void this.openVersionHistory())
      item(ICONS.code, t('Copy document JSON'),
        t('Copies this deck as plain JSON — content only, no live-session keys. Edit it in another tool, then bring it back with Replace from JSON.'),
        () => void this.copyDocJson())
      item(ICONS.code, t('Copy compact JSON (for agents)'),
        t('The same deck with every default left out — the shape an AI agent should write. Replace from JSON takes it back; the saved file is always full.'),
        () => void this.copyDocJson(true))
      item(ICONS.code, t('Replace from JSON…'),
        t('Paste edited document JSON to replace this deck’s content — ⌘Z undoes.'),
        () => this.openReplaceJson())
      /* 模型配置：密钥只发给同源后端；页面不保存它。 */
      item(ICONS.key, t('Model settings'),
        t('Configure the OpenAI-compatible endpoint, model and API key. The key is sent to this server and is not returned to the page.'),
        () => void this.openAiSettings())
      /* 生成：材料 → 摘要 + 大纲（可改）→ 原生 .pptx → 可编辑稿。 */
      item(ICONS.plus, t('Generate presentation…'),
        t('Give it material or a topic: the server summarises it into an editable outline, then writes the deck into built-in layouts — edit it here, or export a native .pptx.'),
        () => void this.openGenerateDialog())
      /* 导出：顶栏那个「导出」按钮已经撤掉，四条路线并进了这份菜单 —— 原生
         PowerPoint、PDF、单文件网页、图片。它们的区别只在「导成什么」，所以
         该共用一个入口，而不是各占顶栏一个位置。
         PowerPoint 有两条路：零依赖那条随时可用，高保真那条要后端的 Python，
         买到原生公式。菜单只列能力，能不能用由动作当场问 /health。 */
      item(ICONS.importDoc, t('Import PowerPoint…'),
        t('Reads a .pptx on the server and turns it into an editable deck — tables and charts become editable elements, not pictures.'),
        () => { void this.importPptxInApp() })
      item(ICONS.exportDoc, t('Export for PowerPoint…'),
        t('Writes a .pptx on the server through ppt-master — native tables, charts and equations. Falls back to the zero-dependency writer when the server has no Python.'),
        () => { void this.exportPptxInApp() })
      item(ICONS.exportDoc, t('Export high-fidelity PowerPoint…'),
        t('Writes a .pptx through ppt-master — native equations, editable tables and charts. Needs Python with python-pptx on the server.'),
        () => { void this.exportPptxHighFidelity() })
      item(ICONS.pdf, t('导出 PDF…'),
        t('通过浏览器的打印管线导出，适合直接发给别人看。'),
        () => this.exportPdf())
      item(ICONS.exportDoc, t('导出单文件 .wizdeck.html…'),
        t('把当前课件导出成一个自包含的 HTML：双击可用、可离线打开、可当附件发出去。'),
        () => { void this.exportSingleFile() })
      // the dialog explains itself; a tooltip here would say the same twice
      item(ICONS.image, t('Export slides as images…'), '', () => this.exportImages())
      item(ICONS.template, t('Start from scratch…'),
        t('Replace every slide with one blank slide. Keeps the deck’s theme, name and live session — ⌘Z undoes.'),
        () => this.startFromScratch())
    }
  }

  /**
   * 自动保存状态条。
   *
   * 三种状态：idle（还没存过 / 存完了）、saving（正在存）、off（存不了）。
   * 「off」必须说出来：这个浏览器不能就地写文件时，自动保存退回到浏览器本地
   * 备份 —— 那是有价值的，但不是同一件事，不能让人以为文件已经写回去了。
   */
  private setSaveState(state: 'idle' | 'saving' | 'off', at = Date.now()) {
    const chip = this.saveChip
    if (!chip) return
    chip.classList.toggle('is-saving', state === 'saving')
    chip.classList.toggle('is-off', state === 'off')
    if (state === 'saving') {
      chip.textContent = t('正在保存…')
      chip.title = t('改动正在存进这个浏览器')
      return
    }
    if (state === 'off') {
      chip.textContent = t('自动保存已关闭')
      chip.title = t('这个浏览器不能就地写文件，自动保存只留一份浏览器内的备份')
      return
    }
    const when = new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    chip.textContent = t('已自动保存 {time}', { time: when })
    chip.title = t('上次保存：{time}', { time: when })
  }

  /**
   * Put the save-as list at the bottom of ⋯ on a phone.
   *
   * The split button's caret is hidden there — it does not fit beside a 44px
   * Save target — which left Save a copy, Duplicate as new deck, every password
   * action, Version history and the whole JSON round-trip with NO route on a
   * phone at all. They are file operations, so ⋯ ("everything occasional") is
   * where they belong rather than a second nested dropdown, which on glass is
   * a worse answer than a long list.
   *
   * Rebuilt on each open (the list is state-dependent) and torn down BY TAG:
   * the buttons sharing this menu are the real toolbar nodes on loan from the
   * bar, and clearing the container would destroy them.
   */
  private fillPhoneSaveAs(menu: HTMLElement, wrap: HTMLElement) {
    for (const stale of Array.from(menu.querySelectorAll('[data-phone-saveas]'))) stale.remove()
    if (!this.phoneChromeOn) return
    // `el.dataset.x = …`, never Object.assign(el, {dataset}) — dataset is a
    // getter-only accessor, so assigning it wholesale THROWS. It type-checks
    // either way, and the throw here landed before the menu's own toggle, so
    // the symptom was ⋯ refusing to open at all rather than anything about
    // save-as.
    const sep = div('ed-menu-sep')
    sep.dataset.phoneSaveas = '1'
    menu.appendChild(sep)
    this.buildSaveAsItems(menu, () => wrap.classList.remove('open'), true)
  }

  /**
   * Clear the deck back to a single blank slide (issue #31). Starting a fresh
   * presentation meant deleting every slide by hand, then stripping the one
   * the deck refuses to delete.
   *
   * CONTENT ONLY: docId, theme, size, layouts and the live session all stay.
   * "Duplicate as new deck…" (above) is the action that changes IDENTITY, and
   * conflating the two here would be the surprising choice — under collab this
   * lands as an ordinary edit everyone sees, which is what "let's start over
   * on this deck" means. One commit, so ⌘Z brings the whole deck back.
   */
  private startFromScratch() {
    const n = this.store.doc.slides.length
    if (!window.confirm(t('Replace all {n} slides with one blank slide? ⌘Z undoes this.', { n: String(n) }))) return
    const blank = builtinLayouts().find((l) => l.id === 'layout-blank')
    if (!blank) return
    this.canvas.commitTextEdit() // a live text edit would commit ONTO the new slide
    this.store.commit(() => {
      this.store.doc.slides = [instantiateLayout(blank)]
    }, 'slides')
  }

  /**
   * The audience TICKET for live broadcast — minted once per deck, reused for
   * every show, replaced only by "Issue new tickets". An audience member is a
   * collaborator whose `collab.key` is the SHOW key, not the room key: the
   * presenter double-encrypts while live and the relay never persists that
   * stream, so between shows the ticket decrypts nothing (docs/DECISIONS.md,
   * the broadcast entry). Owner-only: the invite is owner-signed.
   */
  private async audienceTicket(): Promise<AudienceTicket | null> {
    const c = this.store.doc.collab
    if (!(c?.room && c.key && c.v === 2 && c.ownerPriv)) return null
    if (c.audience) return c.audience
    const invite = await mintInvite(c.ownerPriv, 'audience')
    const ticket: AudienceTicket = { invite: { ...invite, role: 'audience' }, key: mintRoomKey() }
    this.store.commit(() => { this.store.doc.collab!.audience = ticket })
    return ticket
  }

  /**
   * The document as loose data (the AI/tooling round-trip). It leaves WITHOUT
   * the live session: this text is pasted into chats, tickets and scratch
   * files, and `collab` is a bearer capability — the room key decrypts every
   * frame and blob the relay holds, and the private halves grant writing and
   * member revocation on top. Nothing about the round-trip needs a room, and
   * openReplaceJson keeps THIS document's, so dropping the block costs nothing.
   */
  private async copyDocJson(compact = false) {
    const clone = JSON.parse(JSON.stringify(this.store.doc)) as import('../model').WizDeckDoc
    stripCollabSecrets(clone)
    try {
      await navigator.clipboard.writeText(compact ? compactJson(clone) : JSON.stringify(clone))
      this.toast(compact ? t('Compact JSON copied') : t('Document JSON copied'))
    } catch {
      this.toast(t('Couldn’t access the clipboard'))
    }
  }

  /** Paste-and-apply document JSON (the counterpart of Copy document JSON). */
  private openReplaceJson() {
    document.querySelector('.ed-about-overlay')?.remove()
    const overlay = div('ed-about-overlay')
    const box = div('ed-about')
    const h = document.createElement('div')
    h.className = 'ed-about-h'
    h.textContent = t('Replace from JSON')
    const ta = document.createElement('textarea')
    ta.className = 'ed-about-json'
    ta.rows = 8
    ta.placeholder = t('Paste document JSON here…')
    const row = div('ed-about-row')
    const applyB = document.createElement('button')
    applyB.className = 'ed-btn ed-btn-primary'
    applyB.textContent = t('Apply')
    applyB.addEventListener('click', () => {
      // The pasted text is foreign input, full or compact (src/compact.ts):
      // the gate rebuilds it (restoregate.ts sanitizeDoc), and with `live` the
      // identity and capability stay THIS document's — its docId (recovery
      // and versions are keyed by it, on a store other local files share),
      // its live session (the copy side sends no collab, so adopting the
      // pasted one would wipe the room or move the deck into someone else's)
      // and its file mode. Decided BEFORE the swap: replaceDoc's events reach
      // the sync session synchronously and it re-attaches to whatever
      // `collab` the new document holds. Content is imported; identity is not.
      const parsed = parseDocInputReport(ta.value, { live: this.store.doc })
      if (parsed) {
        this.store.replaceDoc(parsed.doc)
        // the load report, summarised; the whole thing goes to the console
        // where an agent driving the page (or a person) can read the paths
        const r = parsed.report
        const warnings = r.findings.counts.warning + r.findings.counts.error
        if (r.dropped.length || warnings) {
          console.info('[wizdeck] load report', r)
          this.toast(t('Loaded: {dropped} fields dropped, {warnings} warnings — see console', { dropped: String(r.dropped.length), warnings: String(warnings) }))
        } else this.toast(t('Document replaced — ⌘Z undoes'))
        overlay.remove()
      } else {
        ta.style.borderColor = '#C0392B'
        applyB.textContent = t('Invalid document JSON')
        setTimeout(() => { applyB.textContent = t('Apply') }, 1800)
      }
    })
    const cancelB = document.createElement('button')
    cancelB.className = 'ed-btn'
    cancelB.textContent = t('Cancel')
    cancelB.addEventListener('click', () => overlay.remove())
    row.append(applyB, cancelB)
    box.append(h, ta, row)
    overlay.appendChild(box)
    overlay.addEventListener('click', (ev) => { if (ev.target === overlay) overlay.remove() })
    document.body.appendChild(overlay)
    ta.focus()
  }

  /**
   * 生成结果落进编辑器：服务端 → 不可信闸门 → replaceDoc。
   *
   * 首屏与 ⋯ 对话框共用这一条，所以「生成完直接可编辑」只有一处实现。服务端
   * 返回的是 COMPACT 文档（layout + role，没有坐标），和「Replace from JSON…」
   * 走同一道闸门：展开版式、量文字高度、逐键重建模型。身份仍然属于当前文件
   * （docId / 协作会话 / 文件模式）—— 内容被导入，身份不被导入。
   */
  private applyGeneratedDeck(doc: unknown, meta: AiPanelApplyMeta): boolean {
    const parsed = parseDocInputReport(JSON.stringify(doc), { live: this.store.doc })
    if (!parsed) {
      this.toast(t('生成结果不是可用文档'))
      return false
    }
    /* 整稿成了：逐页预览铺上去的中间态到此为止（真正的可编辑文档要接管画布）。
       放在**解析成功之后**：解析失败时预览还得留着，好让 runBuild 把它撤掉，
       而不是把一堆中间态留在画布上。 */
    this.clearDesignPreview()
    const dropped = parsed.report.dropped.length
    /* validate()'s findings ride in the load report. A generated deck can
       overflow a layout frame by one line and look fine, so the count is said
       out loud here rather than left for the console. */
    const counts = parsed.report.findings.counts
    const notes = meta.warnings.length + dropped + counts.error + counts.warning
    if (notes) {
      console.info('[wizdeck] generated deck report', {
        fromModel: meta.warnings, dropped: parsed.report.dropped, findings: parsed.report.findings,
      })
    }
    this.store.replaceDoc(parsed.doc)
    /* 这份稿子在服务端已经有一份了：之后 ⌘S 与自动保存都对着它，而不是让人
       再下载一个文件。（setServerDeckId 同时记住 docId —— 文档换了身份，
       这份关联就自动失效，见 serverdoc.ts。） */
    setServerDeckId(meta.id, parsed.doc.docId)
    void rememberLastSession(this.store.doc)
    if (meta.native) {
      const kb = Math.max(1, Math.round(meta.native.bytes / 1024))
      /* 原生对象是**好消息**，要说出来：这一稿里的表格 / 图表在 PowerPoint 里
         是可编辑的真对象，不是图片。 */
      const native = meta.native.nativeObjects || []
      const kinds = native.reduce<Record<string, number>>((m, o) => {
        m[o.kind] = (m[o.kind] || 0) + 1
        return m
      }, {})
      const parts: string[] = []
      if (kinds.table) parts.push(t('{n} 个真表格', { n: String(kinds.table) }))
      if (kinds.chart) parts.push(t('{n} 个真图表', { n: String(kinds.chart) }))
      this.toast(t('原生 PPT 已生成（{size} KB）· {n} 页已渲染为可编辑稿', {
        size: String(kb),
        n: String(meta.slides),
      }) + (parts.length ? t(' · 含 {what}', { what: parts.join('、') }) : ''))
    } else {
      this.toast(notes
        ? t('Generated {n} slides · {m} layout notes — see console', { n: String(meta.slides), m: String(notes) })
        : t('Generated {n} slides — ⌘Z undoes', { n: String(meta.slides) }))
    }
    return true
  }

  /* ── 第 2 阶段 · 逐页实时预览 ────────────────────────────────────────
     模型画完一页 → 这一页当场铺到画布上；整稿跑完、编译回读成可编辑文档后，
     applyGeneratedDeck 把它们整体替换掉。 */

  /** 预览进行中：画布在换页，但这份稿子还不该被存（它是中间态）。 */
  private previewing = false
  private previewPages = new Map<number, { svg: string; title: string }>()
  private previewBackup: { slides: Slide[]; index: number } | null = null
  private previewTotal = 0
  /**
   * 已经铺好的预览页，按页号缓存。
   *
   * 为什么缓存：一页 SVG 有 300KB，每来一页就重建全部页面 = 每页都要重新解析
   * 几 MB 的标记（DOMParser + 清洗）。九页下来是几十次全量重画 —— 画面会卡。
   * 缓存住以后，只有**刚画完的那一页**会被换掉，其余的原地不动。
   */
  private previewSlides = new Map<number, { slide: Slide; real: boolean; svg: string }>()

  /**
   * 一页刚画完 —— 当场把它铺到画布上。
   *
   * 为什么是「整页一个 svg 元素」而不是拆成逐个可编辑对象：上游画出来的是
   * **一整页的 SVG**（版面、字体、配色都在里面）。要把它拆成可编辑对象，得逐页
   * 跑一遍上游编译再回读 —— 一页几十秒，9 页就是又一轮整稿的时间。SVG 本身
   * 就是这一页真实的版面：先原样铺上去让人看见，等整稿编译完再整体替换。
   *
   * 预览页**不进撤销栈、也不触发存盘**：它是一个中间态 —— 撤销一次应当撤销
   * 整份替换，而不是被一堆中间态塞满；存盘更不该把一堆预览页写进用户的文件。
   */
  previewDesignPage(index: number, svg: string, title: string, total: number) {
    if (!svg) return
    if (!this.previewBackup) {
      this.previewBackup = { slides: this.store.doc.slides, index: this.store.currentIndex }
      this.previewing = true
    }
    this.previewPages.set(index, { svg, title })
    this.previewTotal = Math.max(this.previewTotal, Math.max(total, index + 1))
    this.paintPreviewSlides(index)
  }

  /** 这一轮没成：把用户原来的稿子原样还回去。 */
  restoreDesignPreview() {
    const backup = this.previewBackup
    this.previewBackup = null
    this.previewPages.clear()
    this.previewSlides.clear()
    this.previewTotal = 0
    this.previewing = false
    if (!backup) return
    this.store.doc.slides = backup.slides
    this.store.goTo(backup.index)
    this.store.emit('slides')
    this.store.emit('doc')
  }

  /** 整稿成了：预览状态收工（画布交给真正的可编辑文档）。 */
  clearDesignPreview() {
    this.previewBackup = null
    this.previewPages.clear()
    this.previewSlides.clear()
    this.previewTotal = 0
    this.previewing = false
  }

  /**
   * 把预览页铺成页面列表。
   *
   * 还没画完的那一页留一个**占位**（而不是空页）：并发下页面是乱序完成的，
   * 没有占位的话用户会以为第 3 页就是第 1 页。
   */
  private paintPreviewSlides(focus: number) {
    const doc = this.store.doc
    const size = doc.size || { width: 1920, height: 1080 }
    const slides: Slide[] = []
    for (let i = 0; i < this.previewTotal; i++) {
      const p = this.previewPages.get(i)
      const cached = this.previewSlides.get(i)
      /* 只有两种情况要重建：这一页还没铺过（第一次），或者它**变了** ——
         从占位变成真的，或者这一页被重画过（模型重试后 SVG 不一样）。
         其余的原地留着 —— 不重新解析那几百 KB 的 SVG。 */
      if (!cached || (p && p.svg !== cached.svg)) {
        const slide = p ? previewPageSlide(p, i, size) : previewPlaceholderSlide(i, size)
        this.previewSlides.set(i, { slide, real: !!p, svg: p ? p.svg : '' })
        slides.push(slide)
        continue
      }
      slides.push(cached.slide)
    }
    doc.slides = slides
    this.store.goTo(Math.max(0, Math.min(focus, slides.length - 1)))
    this.store.emit('slides')
    this.store.emit('doc')
  }

  /** 首屏列表里打开一份服务端课件（内容仍是外来输入，走同一道闸门）。 */
  private async openServerDeck(id: string): Promise<boolean> {
    try {
      const r = await openServerDeck(id)
      const parsed = parseDocInputReport(JSON.stringify(r.doc), { live: this.store.doc })
      if (!parsed) {
        this.toast(t('这份课件打不开'))
        return false
      }
      this.store.replaceDoc(parsed.doc)
      setServerDeckId(r.deck.id, parsed.doc.docId)
      this.toast(t('已打开：{title}', { title: r.deck.title || '' }))
      return true
    } catch (e) {
      this.toast(t('打不开这份课件：{msg}', { msg: errMessage(e).slice(0, 120) }))
      return false
    }
  }

  /** 首屏的「继续上次的文稿」：恢复快照走同一道不可信闸门，身份仍是当前文档。 */
  private async continueLastSession(): Promise<boolean> {
    const snap = await lastSession()
    if (!snap) return false
    const parsed = parseDocInputReport(snap.json, { live: this.store.doc })
    if (!parsed) return false
    this.store.replaceDoc(parsed.doc)
    this.toast(t('Restored the deck from your last session — ⌘Z undoes'))
    return true
  }

  /** ⋯ → Model settings…：网页里改模型，不用重启服务。 */
  private async openAiSettings() {
    const saved = await openAiSettingsDialog()
    if (!saved) return
    if (saved.source === 'web') this.toast(t('模型配置已保存'))
    else this.toast(t('已清除网页模型配置'))
    void serverStatus(true)
  }

  /**
   * ⋯ → Generate presentation…：**回到左栏的「AI 创作」**。
   *
   * 以前这里是第二个生成入口（一个对话框）。现在只有一个：左栏那一片。
   * 两个入口意味着两套心智模型、两条各自的实现（首屏一份、对话框一份），
   * 以及一个必然对不上的问题 ——「我刚才在哪儿生成的」。所以 ⋯ 里的这一项
   * 不再开新东西，它只是把左栏切到 AI 创作那一边。
   */
  private async openGenerateDialog() {
    /* 左栏现在只有这一个面板，没有模式可切 —— 把左栏拉开，让「AI 创作」回到
       视线里就够了。（面板内部自己记着走到哪一步：材料 / 大纲 / 成稿。） */
    if (window.innerWidth <= 700) this.togglePanel('rail')
    else this.openPanel('rail')
    const status = await serverStatus()
    if (!status.ok) {
      this.toast(t('生成需要后端服务：在项目目录运行 npm start'))
      return
    }
    if (!status.canGenerate) {
      /* 没配模型时先把配置框打开：用户不该为了填一个 key 去翻环境变量。 */
      const saved = await openAiSettingsDialog()
      if (!saved) return
      const next = await serverStatus(true)
      if (!next.canGenerate) this.toast(next.reason || t('模型还没有配置好'))
    }
  }

  /**
   * 「我的课件」：服务端仓库里的那些稿子 + 上次那份没存完的稿子。
   *
   * 它以前住在首屏；首屏没有了，所以它搬进左栏底部 —— 一个随时能找到、
   * 又不占画布位置的入口。
   */
  private openDeckListDialog() {
    void openDeckList({
      size: () => this.store.doc.size,
      apply: (doc, meta) => this.applyGeneratedDeck(doc, meta),
      openDeck: (id) => this.openServerDeck(id),
      continueLast: () => this.continueLastSession(),
    })
  }

  /** Set or change the encryption password (double-entry dialog). */
  private async setFilePassword() {
    const pass = await this.promptPassword()
    if (pass === null) return
    setEncryptionPassword(pass)
    this.syncWindowTitle() // the deck title leaves the tab now, not at the next save
    // Purge any plaintext snapshots already written to IndexedDB before encryption
    // was enabled — otherwise up to MAX_VERSIONS version snapshots + a recovery copy
    // (full plaintext JSON, incl. collab keys) would linger ~30 days, defeating the
    // encryption the user just turned on.
    const docId = this.store.doc.docId
    await clearRecovery(docId)
    await clearVersions(docId)
    this.toast(t('Encrypted — remember this password; it cannot be recovered'))
    void this.save(true)
  }

  private promptPassword(): Promise<string | null> {
    return new Promise((resolve) => {
      const dlg = document.createElement('dialog')
      dlg.className = 'ed-dialog ed-pwdialog'
      dlg.innerHTML =
        `<h2>${t('Encrypt with password…').replace(/…$/, '')}</h2>` +
        `<p>${t('The password cannot be recovered — if it is lost, the file is lost.')}</p>` +
        `<label>${t('Password')}<input type="password" class="pw1" autocomplete="new-password"></label>` +
        `<label>${t('Confirm password')}<input type="password" class="pw2" autocomplete="new-password"></label>` +
        `<div class="ed-pwerr"></div>` +
        `<div class="ed-dialog-actions"><button class="cancel">${t('Cancel')}</button>` +
        `<button class="ok ed-primary">${t('Set password')}</button></div>`
      document.body.appendChild(dlg)
      const pw1 = dlg.querySelector<HTMLInputElement>('.pw1')!
      const pw2 = dlg.querySelector<HTMLInputElement>('.pw2')!
      const err = dlg.querySelector<HTMLElement>('.ed-pwerr')!
      const done = (v: string | null) => {
        dlg.close()
        dlg.remove()
        resolve(v)
      }
      dlg.querySelector('.cancel')!.addEventListener('click', () => done(null))
      dlg.querySelector('.ok')!.addEventListener('click', () => {
        if (!pw1.value) {
          err.textContent = t('Password')
          return
        }
        if (pw1.value !== pw2.value) {
          err.textContent = t('Passwords do not match')
          return
        }
        done(pw1.value)
      })
      dlg.addEventListener('cancel', () => done(null))
      dlg.showModal()
      pw1.focus()
    })
  }

  /* ── PowerPoint：后端的两条路线 ────────────────────────────────────────
     导入：.pptx → 文档模型（表格/图表/形状/文字都落成可编辑元素）
     导出：文档模型 → .pptx（真表格 / 真图表 / 真文本框）
     高保真：合同 SVG → ppt-master（原生公式 / custGeom），需要后端的 Python
     文件不经过浏览器内存，大课件不会把标签页撑爆。 */

  private async importPptxInApp() {
    const status = await serverStatus()
    if (!status.ok || !status.canImport) {
      this.toast(status.reason || t('PPTX 导入需要后端服务：在项目目录运行 npm start'))
      return
    }
    const file = await pickPptxFile()
    if (!file) return
    this.toast(t('Reading the PowerPoint file…'))
    try {
      const r = await importPptxFile(file)
      /* The imported document is FOREIGN input: it goes through the same
         untrusted-input gate as "Replace from JSON…", keeping THIS deck's
         identity (docId, live session, file mode) — see compactload.ts. */
      const parsed = parseDocInputReport(JSON.stringify(r.doc), { live: this.store.doc })
      if (!parsed) {
        this.toast(t('This PPTX could not be read as a deck'))
        return
      }
      this.store.replaceDoc(parsed.doc)
      /* 导入的是别人的稿子，不是这份服务端课件的更新：解除关联，⌘S 回到
         写文件，而不是把导入内容覆盖到原课件上。 */
      setServerDeckId('')
      const dropped = parsed.report.dropped.length
      this.toast(t('Imported {n} slides from PowerPoint{dropped}',
        { n: String(r.slides), dropped: dropped ? ` · ${dropped} fields dropped` : '' }))
    } catch (e) {
      console.error(e)
      this.toast(t('PPTX 导入失败：{msg}', { msg: errMessage(e).slice(0, 120) }))
    }
  }

  private async exportPptxInApp() {
    const status = await serverStatus()
    if (!status.ok || !status.canExport) {
      this.toast(status.reason || t('PPTX 导出需要后端服务：在项目目录运行 npm start'))
      return
    }
    /* 主线走 ppt-master：它出的 .pptx 里表格、图表、公式都是**原生对象**，
       编辑器里改过的东西也保得住。没有 Python 才回落零依赖写入器 ——
       那条路真表格真图表仍在，但公式会变成文字，提示里要说清。 */
    if (status.python) {
      await this.exportPptxHighFidelity()
      return
    }
    this.toast(t('Writing the PowerPoint file…'))
    try {
      const r = await exportPptxDoc(this.store.doc, this.store.doc.title || 'wizdeck')
      downloadBlob(r.blob, r.fileName)
      this.toast(t('PowerPoint file generated · {n} slides', { n: String(r.slides) }) +
        t('（服务端没有 Python 编译器，走的是零依赖写入：公式按文字导出）'))
    } catch (e) {
      console.error(e)
      this.toast(t('PPTX 导出失败：{msg}', { msg: errMessage(e).slice(0, 120) }))
    }
  }

  /**
   * 高保真那条路：模型 → 合同 SVG → ppt-master。
   *
   * 默认导出用零依赖写入器，不需要 Python；这一条把课件交给 ppt-master，换来
   * 原生公式与 custGeom 路径。后端的 Python 不在时它明说缺什么，而不是失败
   * 到一半。
   */
  private async exportPptxHighFidelity() {
    const status = await serverStatus()
    if (!status.ok) {
      this.toast(status.reason || t('PPTX 导出需要后端服务：在项目目录运行 npm start'))
      return
    }
    if (!status.python) {
      this.toast(t('高保真导出需要后端的 Python 编译器（装有 python-pptx 的解释器，WIZDECK_PYTHON）'))
      return
    }
    this.toast(t('Measuring the deck…'))
    try {
      const { slides, warnings } = await docToContractSvgs(this.store.doc, {
        onProgress: (i, n) => this.toast(t('Measuring the deck… {i} / {n}', { i: String(i), n: String(n) })),
      })
      if (!slides.length) {
        this.toast(t('PPTX 导出失败：没有可导出的页面'))
        return
      }
      this.toast(t('Writing the PowerPoint file…'))
      const r = await compileContractSvgs(
        slides.map((s) => ({ name: s.name, svg: s.svg })),
        this.store.doc.title || 'wizdeck',
        this.store.doc.size,
        warnings,
      )
      downloadBlob(r.blob, r.fileName)
      const lost = r.warnings.length
      this.toast(lost
        ? t('PowerPoint file generated · {n} slides · {m} notes', { n: String(r.slides), m: String(lost) })
        : t('PowerPoint file generated · {n} slides', { n: String(r.slides) }))
      if (lost) console.info('[wizdeck] high-fidelity export notes:', r.warnings)
    } catch (e) {
      console.error(e)
      this.toast(t('PPTX 导出失败：{msg}', { msg: errMessage(e).slice(0, 120) }))
    }
  }

  /** 导出单文件 .wizdeck.html：一个文件、双击可用、可离线、可当附件。 */
  private async exportSingleFile() {
    this.toast(t('正在打包单文件…'))
    try {
      const r = await exportHtmlDoc(this.store.doc, this.store.doc.title || 'wizdeck')
      downloadBlob(r.blob, r.fileName)
      this.toast(t('单文件已导出：{f}', { f: r.fileName }))
    } catch (e) {
      console.error(e)
      this.toast(t('单文件导出失败：{msg}', { msg: errMessage(e).slice(0, 120) }))
    }
  }

  private async saveAsNewDeck() {
    const clone = JSON.parse(JSON.stringify(this.store.doc)) as import('../model').WizDeckDoc
    clone.docId = newDocId()
    // A fresh deck gets fresh collaboration credentials — unless this build has
    // no relay, in which case there are none to mint and the clone keeps the
    // old block's absence (kernel/src/sync/online.ts mintCollab returns null).
    const creds = await mintCollab()
    if (creds) clone.collab = creds
    else delete clone.collab
    this.store.replaceDoc(clone)
    this.toast(t('This is now a new deck — save it under a new name'))
    void this.save(true)
  }

  /** Turn the live session on (idempotent). Sharing a copy calls this first, so
   *  "share" is one action for users — no separate start-a-session step. */
  private async goLive() {
    if (!this.session || offlineEnabled()) return
    // An audience copy holds the SHOW key, not the room key, and must never
    // mint or join a session of its own — its only path is the show (main.ts).
    if (this.store.doc.collab?.role === 'audience') return
    this.session.enableSharing()
    await startSharing(this.session, this.store)
  }

  /**
   * 文本 = 横向 / 竖向两个入口（与「形状」「媒体」同一个下拉样式）。
   * 竖排给的是**瘦高的默认框**：竖排文字按列往下走，给一个横排的宽扁框
   * 等于让它往左边长成一堆细列，第一眼就像坏了。
   */
  private textDropdown(): HTMLElement {
    const wrap = div('ed-dropdown')
    const trigger = btn(ICONS.text, t('Text'), () => wrap.classList.toggle('open'))
    const menu = div('ed-menu')
    const ink = () => readableInk(this.store.slide.background)
    const items: Array<{ label: string; tip: string; make: () => ReturnType<typeof defaultText> }> = [
      {
        label: '横向文本',
        tip: 'Add a text box — double-click it to edit; **bold**, *italic*, `code` and “- ” bullets format as you type',
        make: () => defaultText({ color: ink(), y: 120 + Math.random() * 200 }),
      },
      {
        label: '竖向文本',
        tip: 'Add a vertical text box — CJK stays upright, Latin rotates; exports as PowerPoint’s 竖排文本框',
        make: () => {
          const size = this.store.doc.size
          return defaultText({
            color: ink(),
            x: Math.max(40, size.width - size.width * 0.1 - 30),
            y: Math.round(size.height * 0.1),
            w: Math.round(size.width * 0.1),
            h: Math.round(size.height * 0.8),
            vertical: true,
          })
        },
      },
    ]
    for (const item of items) {
      const b = btn('', t(item.label), () => {
        wrap.classList.remove('open')
        this.canvas.insert(item.make(), true)
      }, t(item.tip))
      menu.appendChild(b)
    }
    wrap.append(trigger, menu)
    document.addEventListener('pointerdown', (ev) => {
      if (!wrap.contains(ev.target as Node)) wrap.classList.remove('open')
    }, { signal: this.buildScope.signal })
    return wrap
  }

  private shapeDropdown(): HTMLElement {
    const wrap = div('ed-dropdown')
    const trigger = btn(ICONS.shapes, t('Shape'), () => wrap.classList.toggle('open'))
    const menu = div('ed-menu')
    for (const item of SHAPE_MENU) {
      const b = btn(item.icon, t(item.label), () => {
        wrap.classList.remove('open')
        // line / curve / connector arm a draw tool — drag on the canvas to draw
        // (or click to drop a default); other shapes insert straight away.
        if (item.draw) { this.canvas.armDraw(item.draw); return }
        this.canvas.insert(defaultShape(item.kind, item.heads ? { heads: item.heads } : {}))
      }, t(item.tip))
      menu.appendChild(b)
    }
    wrap.append(trigger, menu)
    document.addEventListener('pointerdown', (ev) => {
      if (!wrap.contains(ev.target as Node)) wrap.classList.remove('open')
    }, { signal: this.buildScope.signal })
    return wrap
  }

  // --- sidebar -----------------------------------------------------------------

  private makeThumb(slide: import('../model').Slide, i: number, isState: boolean): HTMLElement {
    const item = div('ed-thumb')
    item.dataset.index = String(i)
    item.draggable = !isState
    const num = div('ed-thumb-num')
    if (isState) {
      const parentIdx = this.store.doc.slides.findIndex((s) => s.id === slide.stateOf)
      num.textContent = slide.name ?? `⤷ ${parentIdx + 1}`
      num.title = `Interactive state of slide ${parentIdx + 1} — reached via links while presenting`
    } else if (slide.hidden) {
      // The sidebar shows what the AUDIENCE would count. With the default
      // numbering a hidden slide has no number at all, so show the marker
      // alone; with office-suite numbering it keeps one, struck through — the
      // same affordance PowerPoint uses. Either way it must be obvious at a
      // glance, because a slide you forgot you hid is found mid-presentation.
      num.textContent = paginates(slide, this.store.doc) ? String(this.linearNumber(i)) : '—'
      num.title = t('Hidden — skipped while presenting and left out of PDF export')
    } else if (slide.unnumbered) {
      // In the walk but not counted: the audience's page field shows the
      // previous slide's number on it, so that is what the sidebar shows too,
      // dimmed, with the marker that says why it is not the next number.
      num.textContent = `${this.linearNumber(i)}·`
      num.classList.add('ed-num-unnumbered')
      num.title = t('Unnumbered — in the show, continues the previous page number')
    } else {
      num.textContent = String(this.linearNumber(i))
    }
    // thumb width tracks the (resizable) sidebar; states render smaller
    const base = Math.max(96, this.panelW.left - 52)
    const surface = renderThumbnail(slide, this.store.doc, isState ? Math.round(base * 0.84) : base)
    if (slide.comments?.some((c) => !c.resolved)) {
      const badge = div('ed-thumb-cmt')
      badge.title = `${slide.comments.filter((c) => !c.resolved).length} open comment(s)`
      item.appendChild(badge)
    }
    const tools = div('ed-thumb-tools')
    tools.append(
      btn(ICONS.copy, '', (ev) => { ev.stopPropagation(); this.duplicateSlide(i) }, t('Duplicate slide')),
      btn(ICONS.trash, '', (ev) => { ev.stopPropagation(); this.deleteSlides(this.thumbTargets(i)) }, t('Delete slide')),
    )
    item.append(num, surface, tools)
    item.addEventListener('click', (ev) => {
      // Shift = a range from the current slide; Cmd/Ctrl = toggle this one;
      // plain = this one alone (as always). The canvas stays on the current
      // slide for the modified clicks — it is the anchor, not a target.
      const mod = ev.metaKey || ev.ctrlKey
      if (ev.shiftKey && !isState) { this.setThumbSel(selRange(this.store.doc.slides, this.store.currentIndex, i)); return }
      if (mod && !isState) { this.setThumbSel(selToggle(this.store.doc.slides, this.thumbSel.length ? this.thumbSel : [this.store.currentIndex], i)); return }
      this.setThumbSel([])
      this.store.goTo(i)
      // On a phone the slide list is a drawer laid OVER the canvas, so picking
      // a slide left the answer hidden behind the question — you had to find
      // and press the ☰ toggle again to see the slide you just chose. On a wide
      // screen the list is a column beside the canvas and rightly stays put.
      if (this.panelsAreDrawers) this.closePanel('left')
    })
    if (!isState) this.wireThumbDrag(item, i)
    return item
  }

  /** 1-based position among non-state slides (what the audience counts). */
  private linearNumber(i: number): number {
    return this.store.doc.slides.slice(0, i + 1).filter((s) => paginates(s, this.store.doc)).length
  }

  private rebuildSidebar() {
    // States sit in doc order right after their parent and render nested —
    // smaller, indented, dimmed — so the structure reads at a glance.
    const scroll = this.thumbs.scrollTop
    this.thumbs.innerHTML = ''
    const slides = this.store.doc.slides
    slides.forEach((slide, i) => {
      // hover gap = insert here; never between a parent and its states
      if (!slide.stateOf) this.thumbs.appendChild(this.insertGap(i))
      const item = this.makeThumb(slide, i, !!slide.stateOf)
      if (slide.stateOf) item.classList.add('ed-thumb-state')
      if (slide.hidden) item.classList.add('ed-thumb-hidden')
      this.thumbs.appendChild(item)
    })
    this.thumbs.appendChild(this.insertGap(slides.length))
    const add = btn(ICONS.plus, t('New slide'), () => this.openLayoutPicker(add))
    add.classList.add('ed-add-slide')
    add.title = t('New slide from a layout')
    this.thumbs.appendChild(add)
    this.thumbs.scrollTop = scroll
    this.highlightSidebar()
  }

  // --- layouts ---------------------------------------------------------------

  /** Layout popover. Serves three flows: the New-slide button, the
   *  insert-gaps (both insert at a position), and Apply-to-current-slide. */
  private openLayoutPicker(
    anchor: HTMLElement,
    action: { kind: 'insert'; at: number } | { kind: 'apply' } = { kind: 'insert', at: this.store.currentIndex + 1 },
  ) {
    document.querySelector('.ed-layoutpick')?.remove()
    const pick = div('ed-layoutpick')
    const doc = this.store.doc
    if (action.kind === 'apply') {
      const t = div('ed-layoutpick-title')
      t.textContent = i18nT('Apply layout to this slide')
      pick.appendChild(t)
    }
    const sections: Array<[string, Slide[], boolean]> = [[t('Built-in'), builtinLayouts(doc.size), false]]
    if (doc.layouts?.length) sections.push([t('This document'), doc.layouts, true])
    for (const [label, layouts, custom] of sections) {
      const h = div('ed-layoutpick-h')
      h.textContent = label
      pick.appendChild(h)
      const grid = div('ed-layoutpick-grid')
      for (const ly of layouts) {
        const item = div('ed-layoutpick-item')
        item.appendChild(renderThumbnail(ly, doc, 104))
        const name = div('ed-layoutpick-name')
        name.textContent = ly.name ?? t('Untitled')
        item.appendChild(name)
        item.addEventListener('click', () => {
          pick.remove()
          if (action.kind === 'insert') this.insertSlideFromLayout(ly, action.at)
          else this.applyLayoutToCurrent(ly)
        })
        if (custom) {
          const del = document.createElement('button')
          del.className = 'ed-layoutpick-del'
          del.textContent = '✕'
          del.title = t('Delete this layout')
          del.addEventListener('click', (ev) => {
            ev.stopPropagation()
            this.store.commit(() => {
              doc.layouts = doc.layouts!.filter((l) => l.id !== ly.id)
              if (!doc.layouts.length) delete doc.layouts
            })
            pick.remove()
          })
          item.appendChild(del)
        }
        grid.appendChild(item)
      }
      pick.appendChild(grid)
    }
    // Open beside the anchor, clamped on-screen. The bottom-of-sidebar button
    // used to open the picker upward from itself, which pushed a picker with
    // a handful of custom layouts above the viewport (measured: top = -7px at
    // a 600px-tall window). The height is read after appending so the clamp
    // uses the real box; the stylesheet caps it to the viewport and scrolls.
    const r = anchor.getBoundingClientRect()
    pick.style.left = `${Math.max(8, Math.min(r.right + 10, window.innerWidth - 440))}px`
    document.body.appendChild(pick)
    pick.style.top = `${Math.max(8, Math.min(r.top - 40, window.innerHeight - pick.offsetHeight - 8))}px`
    const close = (ev: PointerEvent) => {
      if (!pick.contains(ev.target as Node)) {
        pick.remove()
        document.removeEventListener('pointerdown', close, true)
      }
    }
    setTimeout(() => document.addEventListener('pointerdown', close, true))
  }

  private insertSlideFromLayout(layout: Slide, at: number) {
    const slide = instantiateLayout(layout)
    this.store.commit(() => {
      this.store.doc.slides.splice(at, 0, slide)
    }, 'slides')
    this.store.goTo(at)
  }

  /** Re-arrange the current slide onto a layout: content matched by id, then
   *  by role; the layout brings frame + typography; extras are kept on top. */
  private applyLayoutToCurrent(layout: Slide) {
    const known = layoutElementIds(this.store.doc)
    this.store.commit(() => {
      const s = this.store.slide
      s.elements = applyLayout(s, layout, known)
      s.background = layout.background
    })
    this.store.select([])
  }

  /** Slim hover strip between thumbnails — click inserts a blank slide there. */
  private insertGap(at: number): HTMLElement {
    const gap = div('ed-insertgap')
    gap.title = t('Insert slide here')
    const plus = document.createElement('button')
    plus.className = 'ed-insertgap-btn'
    plus.textContent = '＋'
    plus.tabIndex = -1
    gap.appendChild(plus)
    gap.addEventListener('click', () => this.openLayoutPicker(gap, { kind: 'insert', at }))
    return gap
  }

  /** The multi-selection, normalised to parents; the sidebar repaints. */
  private setThumbSel(sel: number[]) {
    this.thumbSel = selParents(this.store.doc.slides, sel)
    this.highlightSidebar()
  }

  /** What a sidebar action acts on: the selection when the thumb is in it,
   *  else that thumb alone. */
  private thumbTargets(index: number): number[] {
    const inSel = this.thumbSel.includes(index)
    return inSel ? this.thumbSel : [index]
  }

  private wireThumbDrag(item: HTMLElement, index: number) {
    // Select on press, before the browser starts native dragging. Waiting for
    // click/dragstart leaves Moveable's previous canvas target live while the
    // pointer crosses the workspace. A modified press (Shift/Cmd/Ctrl) is a
    // selection gesture handled on click; a press on a thumb that is already
    // in the selection keeps the selection (so it can be dragged as a block).
    item.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0 || (ev.target instanceof Element && ev.target.closest('.ed-thumb-tools'))) return
      ev.stopPropagation() // keep the canvas Moveable gesture controller out
      if (ev.shiftKey || ev.metaKey || ev.ctrlKey) return
      if (!this.thumbSel.includes(index)) { this.setThumbSel([]); this.store.goTo(index) }
    })
    item.addEventListener('dragstart', (ev) => {
      // the payload is every parent index that moves — the selection when
      // this thumb is part of it, else this one; states follow their parent
      ev.dataTransfer!.setData('text/wizdeck-slide', JSON.stringify(this.thumbTargets(index)))
      ev.dataTransfer!.effectAllowed = 'move'
      item.classList.add('dragging')
    })
    item.addEventListener('dragend', () => item.classList.remove('dragging'))
    item.addEventListener('dragover', (ev) => {
      ev.preventDefault()
      item.classList.add('drop')
    })
    item.addEventListener('dragleave', () => item.classList.remove('drop'))
    item.addEventListener('drop', (ev) => {
      ev.preventDefault()
      item.classList.remove('drop')
      this.dropSlides(ev.dataTransfer!.getData('text/wizdeck-slide'), index)
    })
  }

  /** Move the dragged units (a JSON list of parent indices, or one index
   *  from an older payload) as a block to sit where `index` is; one commit. */
  private dropSlides(payload: string, index: number) {
    let from: number[]
    try { const v = JSON.parse(payload); from = Array.isArray(v) ? v.map(Number) : [Number(v)] } catch { from = [parseInt(payload)] }
    from = from.filter((n) => Number.isInteger(n) && n >= 0)
    if (!from.length) return
    const before = this.store.doc.slides
    const after = moveBlock(before, from, index)
    if (after === before) return
    const currentId = before[this.store.currentIndex]?.id
    const movedIds = expand(before, from).map((i) => before[i].id)
    this.store.commit(() => { this.store.doc.slides = after }, 'slides')
    // the selection follows the slides, by id; the canvas stays on its slide
    const at = after.findIndex((s) => s.id === currentId)
    if (at >= 0 && at !== this.store.currentIndex) this.store.goTo(at)
    this.setThumbSel(after.map((s, i) => (movedIds.includes(s.id) ? i : -1)).filter((i) => i >= 0))
  }

  private highlightSidebar() {
    let active: HTMLElement | undefined
    // the selection paints parents AND their states (they move together)
    const selected = new Set(expand(this.store.doc.slides, this.thumbSel))
    this.thumbs.querySelectorAll<HTMLElement>('.ed-thumb').forEach((n) => {
      const idx = Number(n.dataset.index)
      const isActive = idx === this.store.currentIndex
      n.classList.toggle('active', isActive)
      n.classList.toggle('selected', selected.has(idx))
      if (isActive) active = n
    })
    // Bring the current slide into view only when it CHANGED. This also runs
    // for a selection change and after a rebuild, with the current slide where
    // it was — and a click on a thumb clears the selection BEFORE it moves the
    // current slide, so revealing then scrolled the list to the slide being
    // LEFT (often off-screen), and the click landed with a different thumb
    // under the pointer. Keyboard and show navigation still reveal: they
    // change the current slide.
    if (active && this.store.currentIndex !== this.thumbRevealed) {
      active.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    if (active) this.thumbRevealed = this.store.currentIndex
  }

  private scheduleThumbs() {
    clearTimeout(this.thumbTimer)
    this.thumbTimer = window.setTimeout(() => {
      const thumbs = this.thumbs.querySelectorAll<HTMLElement>('.ed-thumb')
      if (thumbs.length !== this.store.doc.slides.length) return this.rebuildSidebar()
      const base = Math.max(96, this.panelW.left - 52)
      thumbs.forEach((item) => {
        const slide = this.store.doc.slides[Number(item.dataset.index)]
        if (!slide) return
        const w = slide.stateOf ? Math.round(base * 0.84) : base
        item.querySelector('.wizdeck-thumb-surface')?.replaceWith(renderThumbnail(slide, this.store.doc, w))
        // comment badge tracks doc-level changes too (comments emit 'doc')
        const open = slide.comments?.some((c) => !c.resolved)
        const badge = item.querySelector('.ed-thumb-cmt')
        if (open && !badge) {
          const b = div('ed-thumb-cmt')
          b.title = t('Open comment(s)')
          item.appendChild(b)
        } else if (!open && badge) {
          badge.remove()
        }
      })
    }, 150)
  }

  // --- slide ops ------------------------------------------------------------------

  /**
   * 隐藏 / 取消隐藏这一页。
   *
   * 为什么它现在住在缩略图的右键菜单里：以前这个动作在左栏「页面管理」的
   * 清单里 —— 那一栏连同整个 tab 已经删掉了。能力不能跟着界面一起消失，所以
   * 搬到缩略图的右键菜单：清单页本来就是「这一页要怎么处理」的地方。
   *
   * 藏起来的页不进放映、不进 PDF，但还在稿子里 —— 随时能取消隐藏。
   */
  private toggleSlideHidden(i: number) {
    const slide = this.store.doc.slides[i]
    if (!slide || slide.stateOf) return
    const wasHidden = !!slide.hidden
    this.store.commit(() => {
      if (wasHidden) delete slide.hidden
      else slide.hidden = true
    }, 'slides')
    this.toast(wasHidden
      ? t('这一页已取消隐藏')
      : t('这一页已隐藏：放映与 PDF 里不会出现'))
  }

  private duplicateSlide(i: number) {
    // Duplicated slides keep element ids → set transition to morph and you
    // get PowerPoint-Morph behaviour for free.
    const clone = JSON.parse(JSON.stringify(this.store.doc.slides[i]))
    clone.id = uid('slide')
    this.store.commit(() => {
      this.store.doc.slides.splice(i + 1, 0, clone)
    }, 'slides')
    this.store.goTo(i + 1)
  }

  /** Delete several units at once — the sidebar's multi-selection — with
   *  the same cascade and confirm as one slide (states go with parents,
   *  links into the doomed are cleared, a linear slide must survive). */
  private deleteSlides(indices: number[]) {
    if (indices.length === 1) return this.deleteSlide(indices[0])
    const plan = deletePlan(this.store.doc.slides, indices)
    if (!plan.survives) return this.toast(t('A deck needs at least one slide'))
    const n = selParents(this.store.doc.slides, indices).length
    const parts = [
      plan.states ? `${plan.states} interactive state${plan.states > 1 ? 's' : ''} will be deleted with them` : '',
      plan.links ? `${plan.links} element link${plan.links > 1 ? 's' : ''} will be cleared` : '',
    ].filter(Boolean).join('; ')
    if (!window.confirm(parts ? t('Delete {n} slides? {parts}.', { n: String(n), parts }) : t('Delete {n} slides?', { n: String(n) }))) return
    const doomed = plan.doomed
    this.store.commit(() => {
      this.store.doc.slides = this.store.doc.slides.filter((s) => !doomed.has(s.id))
      for (const s of this.store.doc.slides) for (const el of s.elements) if (el.link && doomed.has(el.link)) delete el.link
    }, 'slides')
    this.setThumbSel([])
  }

  private deleteSlide(i: number) {
    const target = this.store.doc.slides[i]
    if (!target) return
    // dependents: states of this slide, and element links pointing at it
    const states = this.store.doc.slides.filter((s) => s.stateOf === target.id)
    const doomedIds = new Set([target.id, ...states.map((s) => s.id)])
    // "A deck needs at least one slide" has to be checked against what will
    // SURVIVE, not against the current count: deleting a parent takes its
    // interactive states with it, so one slide + one state (length 2) sailed
    // past a `length <= 1` test and then deleted BOTH — leaving a deck with
    // zero slides and an editor with nothing to render (issue #30). States
    // don't count as survivors: they're unreachable except through a parent.
    const survivesLinear = this.store.doc.slides.some((s) => !s.stateOf && !doomedIds.has(s.id))
    if (!survivesLinear) return this.toast(t('A deck needs at least one slide'))
    let linkCount = 0
    for (const s of this.store.doc.slides) {
      if (doomedIds.has(s.id)) continue
      for (const el of s.elements) if (el.link && doomedIds.has(el.link)) linkCount++
    }
    if (states.length || linkCount) {
      const parts = [
        states.length ? `${states.length} interactive state${states.length > 1 ? 's' : ''} will be deleted with it` : '',
        linkCount ? `${linkCount} element link${linkCount > 1 ? 's' : ''} will be cleared` : '',
      ].filter(Boolean).join('; ')
      if (!window.confirm(t('Delete this slide? {parts}.', { parts }))) return
    }
    this.store.commit(() => {
      this.store.doc.slides = this.store.doc.slides.filter((s) => !doomedIds.has(s.id))
      for (const s of this.store.doc.slides) {
        for (const el of s.elements) {
          if (el.link && doomedIds.has(el.link)) delete el.link
        }
      }
    }, 'slides')
  }

  /**
   * Export the deck to PDF via the browser's print pipeline: every linear
   * slide becomes one exact 1600×900 page. Anything outside the linear flow
   * stays off the paper: a state is reachable only through interaction, and a
   * hidden slide is material the audience was not meant to be handed.
   */
  exportPdf() {
    this.canvas.commitTextEdit()
    document.getElementById('wizdeck-print')?.remove()
    const box = div('')
    box.id = 'wizdeck-print'
    // page geometry follows the deck's aspect (width normalised to 1600)
    const pageH = Math.round((1600 * this.store.doc.size.height) / this.store.doc.size.width)
    const pageCss = document.createElement('style')
    pageCss.textContent = `@page { size: 1600px ${pageH}px; margin: 0; } #wizdeck-print .bp-page { height: ${pageH}px; }`
    box.appendChild(pageCss)
    for (const slide of this.store.doc.slides) {
      if (!inLinearFlow(slide)) continue
      const page = div('bp-page')
      const surface = renderSlide(slide, this.store.doc, { svgAsImage: true, hidePlaceholders: true })
      // normalise to the print page size regardless of doc size
      const s = 1600 / this.store.doc.size.width
      surface.style.transformOrigin = '0 0'
      if (s !== 1) surface.style.transform = `scale(${s})`
      page.appendChild(surface)
      box.appendChild(page)
    }
    document.body.appendChild(box)
    const cleanup = () => {
      box.remove()
      window.removeEventListener('afterprint', cleanup)
    }
    window.addEventListener('afterprint', cleanup)
    // give the freshly-inserted images a beat to decode before printing
    setTimeout(() => window.print(), 250)
  }

  /** Slides as PNG/JPEG files (discussions #243, #261) — editor/exportimages.ts. */
  exportImages() {
    this.canvas.commitTextEdit()
    openExportImagesDialog(this.store.doc, this.store.slide, (m) => this.toast(m))
  }

  // --- insert image ------------------------------------------------------------------

  private pickImage() {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/*'
    input.addEventListener('change', () => {
      const file = input.files?.[0]
      if (!file) return
      void this.shrinkForInsert(file).then((r) => {
        const src = r.dataUrl
        const img = new Image()
        img.onload = () => {
          const { width: dw, height: dh } = this.store.doc.size
          const scale = Math.min((dw * 0.5) / img.width, (dh * 0.5) / img.height, 1)
          const w = Math.round(img.width * scale)
          const h = Math.round(img.height * scale)
          this.canvas.insert(defaultImage(src, { w, h, x: (dw - w) / 2, y: (dh - h) / 2 }))
        }
        img.src = src
      })
    })
    input.click()
  }

  /** Every image insert goes through here (shrink.ts): the picture is capped
   *  at 2560 px, photos re-encoded lossy, graphics kept lossless, the original
   *  kept when nothing is gained — and the author is told only when the saving
   *  is worth a line. `original` bypasses it (the panel's "original size"). */
  async shrinkForInsert(file: Blob, original = false): Promise<ShrinkResult> {
    if (original) {
      const dataUrl = await new Promise<string>((resolve) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.readAsDataURL(file) })
      return { dataUrl, width: 0, height: 0, before: file.size, after: file.size, kind: 'kept', reason: 'off' }
    }
    const r = await shrinkImageFile(file)
    const note = shrinkNote(r)
    if (note) this.toast(note.photo ? t('Photo stored at {px} px — {before} → {after}', note.vars) : t('Image stored at {px} px — {before} → {after}', note.vars))
    return r
  }

  // --- insert media (video / audio) --------------------------------------------------

  /** Media insert menu: a file (embeds) or a link (stays a URL — keeps the
   *  deck small; good for big clips that shouldn't ride inside the file). */
  private mediaDropdown(): HTMLElement {
    const wrap = div('ed-dropdown')
    const trigger = btn(ICONS.media, t('Media'), () => wrap.classList.toggle('open'),
      t('Add video or audio — from a file (embeds it) or a link (stays a URL)'))
    const menu = div('ed-menu')
    const item = (label: string, onClick: () => void) => {
      menu.appendChild(btn(ICONS.media, t(label), () => { wrap.classList.remove('open'); onClick() }))
    }
    item('Video or audio file…', () => this.pickMedia())
    item('Video from a link…', () => this.promptMediaUrl('video'))
    item('Audio from a link…', () => this.promptMediaUrl('audio'))
    wrap.append(trigger, menu)
    document.addEventListener('pointerdown', (ev) => {
      if (!wrap.contains(ev.target as Node)) wrap.classList.remove('open')
    }, { signal: this.buildScope.signal })
    return wrap
  }

  /** Insert a media element that REFERENCES a URL (not embedded). */
  private promptMediaUrl(kind: 'video' | 'audio') {
    // t(kind), not kind: 'video'/'audio' are model words here, and dropping
    // them raw into a translated sentence leaves one English noun in it.
    const url = window.prompt(t('Paste the {kind} URL — it stays a link, the file is not embedded:', { kind: t(kind) }))?.trim()
    if (!url) return
    this.insertMedia(kind, url)
  }

  private pickMedia() {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'video/*,audio/*'
    input.addEventListener('change', () => {
      const file = input.files?.[0]
      if (!file) return
      const kind: 'video' | 'audio' = file.type.startsWith('audio') ? 'audio' : 'video'
      if (file.size > MEDIA_EMBED_BUDGET) {
        const mb = Math.round(file.size / (1024 * 1024))
        const ok = confirm(t(
          'This {kind} is {mb} MB. Embedding keeps it inside the .wizdeck.html but makes the file large and slow to open and save.\n\nEmbed anyway? (Cancel, then paste a hosted URL in the panel to keep the deck small.)',
          { kind: t(kind), mb }, // localise the noun — see promptMediaUrl
        ))
        if (!ok) { this.insertMedia(kind, ''); return } // empty element → panel URL field
      }
      const reader = new FileReader()
      reader.onload = () => this.insertMedia(kind, String(reader.result))
      reader.readAsDataURL(file)
    })
    input.click()
  }

  /** Insert a media element, sizing video to its intrinsic aspect when known. */
  private insertMedia(kind: 'video' | 'audio', src: string) {
    const { width: dw, height: dh } = this.store.doc.size
    if (kind === 'audio' || !src) {
      const w = kind === 'audio' ? 460 : 560
      const h = kind === 'audio' ? 56 : 315
      this.canvas.insert(defaultMedia(kind, src, { w, h, x: (dw - w) / 2, y: (dh - h) / 2 }))
      return
    }
    const probe = document.createElement('video')
    const place = (w: number, h: number) =>
      this.canvas.insert(defaultMedia('video', src, { w: Math.round(w), h: Math.round(h), x: (dw - w) / 2, y: (dh - h) / 2 }))
    probe.preload = 'metadata'
    probe.onloadedmetadata = () => {
      const ar = probe.videoWidth && probe.videoHeight ? probe.videoWidth / probe.videoHeight : 16 / 9
      const w = Math.min(dw * 0.6, 640)
      place(w, w / ar)
    }
    probe.onerror = () => place(560, 315)
    probe.src = src
  }

  /** A themed table adapted to the current slide. Dark backgrounds need light
   *  body text and separators; the theme still owns the header treatment. */
  private newTable(): TableElement {
    const tbl = defaultTable({}, this.store.doc.theme)
    if (!isLightBg(this.store.slide.background)) {
      tbl.style.color = readableInk(this.store.slide.background)
      tbl.style.zebra = 'rgba(255,255,255,0.06)'
      tbl.style.borderColor = 'rgba(255,255,255,0.16)'
    }
    return tbl
  }

  // --- present & save ------------------------------------------------------------------

  /** Open the speaker view now (a launcher twin of the Slide-panel button) so it
   *  can be placed on a second screen before presenting — present mode adopts it. */
  openSpeakerView() {
    const w = openSpeakerWindow(
      speakerWindowTitle(this.store.doc.title),
      speakerIdleBody(this.store.doc.title, t('Notes, controls and slide thumbnails appear here when you start presenting. Drag this window to your second display.')),
    )
    if (!w) this.toast(t('Couldn’t open the speaker view — allow pop-ups for this site.'))
  }

  present(fromStart = false, fullscreen = true) {
    if (this.presenting) return
    // They've started a slideshow — retire the first-run nudge for good.
    lsSet('wizdeck-slideshow-started', '1')
    document.querySelector('.ed-hint-pulse')?.classList.remove('ed-hint-pulse')
    this.canvas.commitTextEdit()
    this.presenting = true
    startPresentation(this.store.doc, fromStart ? 0 : this.store.currentIndex, (last) => {
      this.presenting = false
      this.store.goTo(last)
      this.canvas.render()
    }, { fullscreen, broadcast: this.presenterBroadcast() })
  }

  /**
   * The show's broadcast surface, presenter side. The speaker view's Live
   * toggle calls start(): make sure we are sharing (a proven writer), mint or
   * reuse the audience ticket, and hand the session the show key plus the two
   * projection functions — projectOp for every op it streams from now on,
   * projectDoc for the audsnap it seals (and re-seals on checkpoint). The
   * session does the rest; the show only sends verbs. Absent when there is no
   * session at all (offline shell), so the toggle is inert rather than broken.
   */
  private presenterBroadcast(): import('../present').PresentBroadcast | undefined {
    const session = this.session
    if (!session) return undefined
    return {
      onShow: (fn) => session.onShow(fn),
      presenter: {
        start: async () => {
          await this.goLive()
          const ticket = await this.audienceTicket()
          if (!ticket) throw new Error('only the deck owner can broadcast')
          await session.startShow({
            showKey: ticket.key,
            projectOp,
            // the PROJECTED document only — the session builds a fresh
            // adopt-shaped state itself (a saved state's internals carry
            // deleted slides' notes and the whole text history)
            snapshot: () => ({ doc: projectDoc(this.store.doc, ticket).doc }),
          })
        },
        stop: () => session.endShow(),
        verbs: () => session.show,
      },
    }
  }

  // --- paste: external objects + cross-deck elements/slides ---------------------

  /** ⌘V after ⇧⌘X: move the ghosted elements to the pointer (or leave them
   *  where they are), onto the current slide — one undo step, ids kept. */
  private moveGhost() {
    const g = this.canvas.ghost!
    this.canvas.setGhost(null)
    const source = this.store.doc.slides.find((s) => s.id === g.slideId)
    const moving = source?.elements.filter((e) => g.ids.includes(e.id)) ?? [] // only what still exists
    if (!source || !moving.length) return
    const target = this.store.slide
    const at = this.canvas.pointerOnSlide()
    const dx = at ? at.x - Math.min(...moving.map((e) => e.x)) : 0
    const dy = at ? at.y - Math.min(...moving.map((e) => e.y)) : 0
    this.store.commit(() => {
      for (const el of moving) { el.x = Math.round(el.x + dx); el.y = Math.round(el.y + dy) }
      if (source === target) return
      source.elements = source.elements.filter((e) => !moving.includes(e))
      // slides share ids on purpose (morph); two on ONE slide would collide
      for (const el of moving) if (target.elements.some((e) => e.id === el.id)) el.id = uid(el.type[0])
      target.elements.push(...moving)
    })
    this.store.select(moving.map((e) => e.id))
  }

  private wirePaste() {
    // A dropped .wizdeck.html OPENS as a deck (and adopts a writable handle);
    // anything else falls through to the existing image/media drop behaviour.
    document.addEventListener('dragover', (ev: DragEvent) => {
      if ([...(ev.dataTransfer?.items ?? [])].some((i) => i.kind === 'file')) ev.preventDefault()
    })
    document.addEventListener('drop', (ev: DragEvent) => { void this.openDroppedDeck(ev) })

    document.addEventListener('paste', (ev: ClipboardEvent) => {
      if (this.presenting) return
      const a = document.activeElement as HTMLElement | null
      if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable)) return // text edit owns it
      if (this.canvas.ghost) { ev.preventDefault(); this.moveGhost(); return }
      const dt = ev.clipboardData
      if (!dt) return
      // 1) an image from the OS clipboard (screenshot, copied picture…)
      const imgItem = [...dt.items].find((it) => it.kind === 'file' && it.type.startsWith('image/'))
      if (imgItem) {
        const file = imgItem.getAsFile()
        if (file) { ev.preventDefault(); this.pasteImageFile(file); return }
      }
      if (this.pasteFromText(dt.getData('text/plain'))) ev.preventDefault()
    })
  }

  /**
   * Paste from a plain-text payload: WizDeck elements, WizDeck slides, or ordinary
   * text that becomes a text box. Returns whether anything was pasted.
   *
   * Split out of the paste EVENT so the context menu's Paste is the same code
   * rather than a second, drifting copy — the menu has to fetch the clipboard
   * itself (`readText`), because a click carries no clipboardData.
   */
  private pasteFromText(text: string): boolean {
    // 2) WizDeck elements / slides copied from this or another deck
    const clip = parseClip(text)
    if (clip?.kind === 'elements') {
      let added: SlideElement[] = []
      this.store.commit(() => { added = insertElements(clip, this.store.doc, this.store.slide) })
      this.store.select(added.map((e) => e.id))
      this.toast(added.length === 1 ? t('Pasted 1 item') : t('Pasted {n} items', { n: added.length }))
      return true
    }
    if (clip?.kind === 'slides') {
      const at = this.store.currentIndex + 1
      let made: Slide[] = []
      this.store.commit(() => { made = insertSlides(clip, this.store.doc, at) }, 'slides')
      this.rebuildSidebar()
      this.store.goTo(at)
      this.toast(made.length === 1 ? t('Pasted 1 slide') : t('Pasted {n} slides', { n: made.length }))
      return true
    }
    // 3) plain text → a text element; a ``` fenced block in it → a Code
    // element (with any text around it as text boxes above and below)
    if (text && text.trim()) {
      const { width } = this.store.doc.size
      const parts = splitFences(text.slice(0, 20000))
      if (parts.some((p) => p.kind === 'code')) {
        const src = defaultText({ html: '', color: readableInk(this.store.slide.background), x: Math.round(width / 2 - 400), y: 120, w: 800 })
        const made = fencedElements(src, parts, estimatedFrames(src, parts))
        this.store.commit(() => this.store.slide.elements.push(...made))
        this.store.select(made.map((e) => e.id))
        this.toast(made.length === 1 ? t('Pasted 1 item') : t('Pasted {n} items', { n: made.length }))
        return true
      }
      const esc = text.trim().slice(0, 4000).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')
      const el = defaultText({ html: esc, color: readableInk(this.store.slide.background), x: Math.round(width / 2 - 300), y: 260, w: 600 })
      this.store.commit(() => this.store.slide.elements.push(el))
      this.store.select([el.id])
      this.toast(t('Text pasted'))
      return true
    }
    return false
  }

  private pasteImageFile(file: File) {
    void this.shrinkForInsert(file).then((r) => {
      const src = r.dataUrl
      const place = (w: number, h: number) => {
        const { width, height } = this.store.doc.size
        const el = defaultImage(src, { x: Math.round((width - w) / 2), y: Math.round((height - h) / 2), w, h, fit: 'contain' })
        // via canvas.insert, so a pasted photo is interned into doc.assets on
        // the same path as every other embed — otherwise it stays inline and
        // live collab can never send it.
        this.canvas.insert(el)
        // the shrink toast, when there is one, already says a picture landed
        if (!shrinkNote(r)) this.toast(t('Image pasted'))
      }
      const img = new Image()
      img.onload = () => {
        let w = img.naturalWidth || 400, h = img.naturalHeight || 300
        const sc = Math.min(1, 640 / w, 480 / h); place(Math.round(w * sc), Math.round(h * sc))
      }
      img.onerror = () => place(400, 300)
      img.src = src
    })
  }

  // --- brand palette → referenced literals ---------------------------------

  private paletteSig = ''
  /**
   * Re-derive every colour that points at a palette slot, whenever the palette
   * moves. Same shape as the table→chart binding below: guarded by a signature
   * so it cannot loop, and DERIVE-NOT-COMMIT — the literals are a pure function
   * of `doc.theme`, so each collaborating replica computes the same values
   * without an operation crossing the wire.
   *
   * Runs across the whole document, not just the current slide: a palette edit
   * changes slide 40 as much as slide 1, and nothing else will visit it.
   */
  private syncThemeRefs() {
    const sig = paletteSignature(this.store.doc)
    if (sig === this.paletteSig) return
    this.paletteSig = sig
    if (resolveThemeRefs(this.store.doc)) {
      this.canvas.render()
      this.scheduleThumbs()
    }
  }

  /**
   * Re-inject custom font bundles when applicable.
   */
  private syncFonts() {
    injectFonts(this.store.doc)
  }

  // --- live table→chart binding -------------------------------------------------

  private tableSig = ''
  /** Re-derive any chart linked to a table on the current slide when that
   *  table's content changes. Guarded by a content signature so it can't loop,
   *  and skipped when nothing is linked. */
  private syncLinkedCharts() {
    const slide = this.store.slide
    const linked = slide.elements.filter((e): e is ChartElement => e.type === 'chart' && !!(e as ChartElement).source)
    if (!linked.length) { this.tableSig = ''; return }
    const tables = slide.elements.filter((e): e is TableElement => e.type === 'table')
    const sig = slide.id + '|' + tables.map((tb) => `${tb.id}:${tb.columns.length}:${JSON.stringify(tb.rows)}`).join('|')
    if (sig === this.tableSig) return
    this.tableSig = sig
    let changed = false
    for (const chart of linked) {
      const table = tables.find((tb) => tb.id === chart.source!.tableId)
      if (table && syncLinkedChart(chart, table)) changed = true
    }
    // the triggering table edit already dirtied the doc + drives collab/autosave;
    // each replica derives identically from the synced table, so just re-render.
    if (changed) this.canvas.render()
  }

  /** Re-route connectors (line and open-path shapes anchored to elements via
   *  from/to) when anything moves — on EVERY slide, not just the one on screen:
   *  a deck replaced by JSON, a remote op on another slide, or an undo can
   *  leave any slide's connectors stale, and the thumbnails, the show and print
   *  all read the model. Derived, not committed — every replica computes the
   *  same endpoints from the element boxes (mirrors syncLinkedCharts); see
   *  connectors.ts routeConnectors. Boot routes the whole deck once (main.ts). */
  private syncConnectors() {
    if (routeAllConnectors(this.store.doc)) this.canvas.render()
  }

  // --- auto-save + crash recovery -----------------------------------------------

  private autosaveTimer = 0
  private lastVersionAt = 0
  private lastBackupAt = 0
  /** Every write to the open file's handle — ⌘S, Save a copy, auto-save and
   *  Update this file — goes through this one queue (saving.ts). Lazy: the
   *  store arrives as a constructor parameter, after field initialisers run. */
  private saveQueueInst: SaveQueue<import('../model').WizDeckDoc> | null = null
  private get saveQueue(): SaveQueue<import('../model').WizDeckDoc> {
    return this.saveQueueInst ??= createSaveQueue(this.store)
  }

  private wireAutosave() {
    if (this.store.doc.readonly) return // player file — nothing to autosave
    void pruneOld()
    void this.checkRecovery()
    this.noticeIfCannotWriteInPlace()
    this.store.on('doc', () => this.scheduleAutosave())
    /* 服务端同步与崩溃恢复同一个触发点：有服务端身份的课件才真的发请求，
       没有身份时 scheduleServerSync 直接返回（见 serverdoc.ts）。 */
    this.store.on('doc', () => this.scheduleServerDocSync())
    onRecoveryOff((docId) => this.noticeRecoveryOff(docId))
  }

  /** Decks told, in this page, that their crash recovery is off — once each. */
  private recoveryOffSaid = new Set<string>()

  /**
   * A host with a per-document store (wizdeck/home) refused this deck's recovery
   * copy, so from now on there is NO crash backstop for it. Say so, once, where
   * the save status shows, and stop the unsaved dot's tooltip claiming the work
   * is "kept in this browser". Never for a sealed deck (a password, or the
   * identity seal): those are never snapshotted, so there was no backstop to lose.
   */
  private noticeRecoveryOff(docId: string) {
    if (docId !== this.store.doc.docId || isBodySealed() || this.recoveryOffSaid.has(docId)) return
    this.recoveryOffSaid.add(docId)
    this.lastBackupAt = 0
    this.dirtyDot.title = canWriteInPlace()
      ? t('Unsaved changes — ⌘S saves this file in place')
      : t('Unsaved changes — ⌘S downloads an updated copy (this browser can’t rewrite the file)')
    this.flashSaved(t('Crash recovery is off for this deck — it’s too large to keep a backup copy. Save often.'), 8000)
  }

  private scheduleAutosave() {
    if (this.store.doc.readonly) return
    /* 逐页预览是中间态：不能把它存进用户的文件（存盘的是最后那份可编辑稿）。 */
    if (this.previewing) return
    clearTimeout(this.autosaveTimer)
    this.autosaveTimer = window.setTimeout(() => { void this.runAutosave() }, 2500)
  }

  /**
   * 把编辑同步回服务端（有服务端身份时）。防抖 2 秒，与崩溃恢复同时发生。
   * 加密文稿不往服务端写明文 —— 那会把用户刚设的密码变成一层装饰。
   */
  private scheduleServerDocSync() {
    if (this.store.doc.readonly || isBodySealed()) return
    /* 同上：预览页不该被同步到服务端（服务端存的是最终那份稿子）。 */
    if (this.previewing) return
    scheduleServerSync(() => ({ doc: this.store.doc, title: this.store.doc.title || '' }))
  }

  private async runAutosave() {
    const doc = this.store.doc
    if (doc.readonly) return
    // Never write a sealed deck's plaintext to IndexedDB (sealed = a password
    // OR the identity seal); its file write-back below stays sealed via
    // serializeAuto.
    let snapshotted = false
    if (!isBodySealed()) {
      // only true if it REALLY stored — see putRecovery; no IndexedDB (Safari
      // private browsing, some file:// contexts) must not read as "backed up"
      snapshotted = await putRecovery(doc)
      if (Date.now() - this.lastVersionAt > 120_000) { this.lastVersionAt = Date.now(); await addVersion(doc) }
    }
    // Silent file write-back once we hold a writable handle (Chrome/Edge).
    // Through the save queue: it waits behind a ⌘S already writing, writes a
    // snapshot taken as it starts, and the dot goes out only if no edit landed
    // while the bytes were on their way — the old unconditional
    // setDirty(false) here marked such an edit saved, and it never reached disk.
    if (hasFileHandle()) {
      const out = await saveRevision(this.store, this.saveQueue,
        async (snapshot) => { await writeUpdatedFile(await serializeAuto(snapshot)); return 'saved' as const },
        () => this.session?.stampInto(this.store.doc))
      if (out.kind === 'discarded') return // another deck was opened meanwhile
      if (out.kind === 'written') {
        markFileSaved() // the packs went out with those bytes too
        // "Saved" only when the dot actually went out; an edit made during the
        // write stays dirty and its own 'doc' event has already re-armed us
        if (out.current) this.flashSaved()
        return
      }
      // failed: keep dirty; the IndexedDB snapshot is the backstop
    }
    // No handle (Safari/Firefox/iOS) or the write failed: the file on disk is
    // STALE and the deck stays dirty — saying "Saved" here would be a lie. But
    // the snapshot means the work is not lost, and that was previously
    // invisible: nothing was shown at all, so the only signal was an amber dot
    // that never cleared. Say what is actually true.
    //
    // Deliberately silent for an ENCRYPTED deck: those are never snapshotted to
    // IndexedDB (plaintext-to-disk), so on a browser that cannot write back
    // there is no backstop, and claiming one would be the worst kind of wrong.
    if (snapshotted) {
      this.lastBackupAt = Date.now()
      this.flashSaved(t('Backed up in this browser'))
      this.refreshDirtyHint()
    }
  }

  /** Keep the dirty dot's tooltip honest about the backstop — the file is still
   *  stale, but the work is recoverable, and the user should be able to find
   *  that out by hovering the thing that is worrying them. */
  private refreshDirtyHint() {
    if (canWriteInPlace() || !this.lastBackupAt) return
    const when = new Date(this.lastBackupAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    this.dirtyDot.title = t('Unsaved changes — kept in this browser at {when} and offered back if you reopen. ⌘S downloads an updated copy.', { when })
  }

  private async checkRecovery() {
    const doc = this.store.doc
    // A sealed document never offers or keeps an unsealed snapshot: anything
    // stored for this docId came from an earlier session that was not sealed,
    // so it is deleted (this docId only), never shown. Boot has already set the
    // seal (a password at the gate, the identity seal before the app ran).
    if (isBodySealed()) {
      await clearRecovery(doc.docId)
      await clearVersions(doc.docId)
      return
    }
    const snap = await getRecovery(doc.docId)
    if (!snap) return
    // A snapshot is foreign input (restoregate.ts): offered only if it is a
    // document after the untrusted gate, compared as it WOULD be restored
    const gated = gateRestored(snap.json, doc)
    if (!gated) return
    if (docContentKey(gated.doc) === docContentKey(doc)) return // the file already has these edits
    this.showRecoveryBanner(snap)
  }

  /**
   * Tab title = deck title, plus the FILE name once one is known.
   *
   * `openedFileName()` answers this from the handle, or from the URL when a
   * `.wizdeck.html` was opened directly — so it is right for a dropped file, a
   * saved file, and a double-clicked one alike, and null for the hosted demo.
   */
  private syncWindowTitle() {
    // Order matters. A handle is the truth. Failing that, a deck opened by drop
    // is named by the file it came from — the URL is stale the moment a drop
    // replaces the document, and would otherwise label this deck with the name
    // of the file still sitting in the address bar.
    const file = currentFileName() ?? this.openedAs ?? openedFileName()
    const named = file && fileBase(file) !== this.store.doc.title
    // Two segments, never three: a tab is narrow, and once a file name is
    // shown the app name is the least informative thing competing for it.
    // While the body is sealed the deck title stays out of the tab: browsers
    // keep tab titles in their history (wintitle.ts). The open speaker window
    // follows, so adding or removing a password retitles both at once.
    document.title = titleSealed()
      ? neutralWindowTitle(file ?? null)
      : named
        ? `${this.store.doc.title} — ${file}`
        : `${this.store.doc.title} — ${appConfig().appName}`
    const sw = speakerWindow()
    if (sw) sw.document.title = speakerWindowTitle(this.store.doc.title)
    if (!this.fileChip) return
    // out of the bar only until there IS a file; after that the chip keeps its
    // slot and goes quiet when it would repeat the title (styles.css, #546)
    this.fileChip.hidden = !file
    this.fileChip.classList.toggle('ed-filechip-quiet', !named)
    if (!file) return
    this.fileChip.textContent = fileBase(file)
    // Three states, because two would lie: with the API but no handle yet, ⌘S
    // asks first and only then owns a file.
    this.fileChip.title = !canWriteInPlace()
      ? t('⌘S saves a copy — this browser can’t rewrite the file in place')
      : hasFileHandle()
        ? t('⌘S rewrites this file in place')
        : t('⌘S asks where to save, then rewrites that file in place')
  }

  /**
   * Open a `.wizdeck.html` dropped onto the editor, adopting a WRITABLE handle
   * where the browser offers one.
   *
   * This is the only route to in-place saving for a deck that arrived from
   * disk. A file double-clicked in Finder opens on `file://` with no handle, so
   * every ⌘S re-runs the save picker and asks the user to navigate to the file
   * they already have open. `getAsFileSystemHandle()` returns a real handle for
   * a dropped file (Chromium only), so one permission prompt converts that deck
   * into one WizDeck can rewrite.
   *
   * Guards, in order: images and everything else keep their existing paste/drop
   * behaviour; an encrypted deck is refused rather than half-opened, because the
   * password gate lives in boot and there is nothing here to prompt with; and
   * unsaved work is confirmed before being replaced, since this is destructive
   * in a way dropping a picture is not.
   */
  private async openDroppedDeck(ev: DragEvent): Promise<boolean> {
    const item = [...(ev.dataTransfer?.items ?? [])].find((i) => i.kind === 'file')
    const named = ev.dataTransfer?.files?.[0]?.name ?? ''
    if (!item || !/\.wizdeck\.html$/i.test(named)) return false
    ev.preventDefault()

    if (this.store.dirty && !confirm(t('Open {name}? Unsaved changes in this deck will be lost.', { name: named }))) return true

    // The handle is the prize; a plain File still opens, just without write-back.
    //
    // ORDER MATTERS: requestPermission() needs a live user gesture, and the drop
    // is it. Reading the file first (600KB+ of text(), then DOMParser and
    // JSON.parse) spends the activation, so the request throws SecurityError and
    // the deck opens read-only — ⌘S then re-runs the save picker, which is the
    // whole thing this feature exists to avoid. So: handle, permission, THEN read.
    const anyItem = item as unknown as { getAsFileSystemHandle?: () => Promise<any> }
    let handle: any = null
    try { handle = await anyItem.getAsFileSystemHandle?.() } catch { /* not supported — read-only open */ }

    let writable = false
    if (handle?.requestPermission) {
      try { writable = await handle.requestPermission({ mode: 'readwrite' }) === 'granted' }
      catch { /* denied, or activation already spent — opens read-only */ }
    }

    const file: File | null = handle ? await handle.getFile() : (ev.dataTransfer?.files?.[0] ?? null)
    if (!file) return true

    const html = await file.text()
    const el = new DOMParser().parseFromString(html, 'text/html').querySelector('#wizdeck-doc')
    const block = el?.textContent?.trim() ?? ''
    // A pristine, never-saved shell ships an EMPTY block — the starter deck is
    // generated at runtime, not stored. That file is a perfectly good WizDeck
    // document; it just has nothing in it yet, so say that rather than call it
    // a foreign file.
    if (el && !block) { alert(t('{name} is an empty copy of WizDeck, not a saved deck. Open it on its own to start one.', { name: named })); return true }
    let parsed: unknown
    try { parsed = JSON.parse(block) } catch { alert(t('{name} isn’t a WizDeck document.', { name: named })); return true }
    if ((parsed as { format?: string })?.format === 'wizdeck/enc') {
      alert(t('{name} is password-protected. Open it directly to unlock it.', { name: named }))
      return true
    }
    const next = parseDoc(JSON.stringify(parsed))
    if (!next) { alert(t('{name} isn’t a WizDeck document.', { name: named })); return true }
    // a file is guarded by value only — its own identity, and no key dropped,
    // since it may come from a newer WizDeck (restoregate.ts guardOpenedDoc)
    const neutralised = guardOpenedDoc(next)
    if (neutralised.length) console.info('[wizdeck] opened file: neutralised', neutralised)

    if (writable) adoptFileHandle(handle)
    this.openedAs = named
    this.store.replaceDoc(next)
    this.canvas.render()
    this.syncWindowTitle()
    this.flashSaved(hasFileHandle() ? t('Opened {name}', { name: named }) : t('Opened {name} — ⌘S will save a copy', { name: named }))
    return true
  }

  private noticeIfCannotWriteInPlace() {
    if (canWriteInPlace()) return
    if (lsGet(SAVE_NOTICE_KEY) === 'seen') return
    const bar = div('ed-recover')
    const msg = document.createElement('span')
    msg.textContent = t('This browser can’t rewrite files in place. ⌘S will download an updated copy instead — your work is also kept in this browser and offered back if you reopen.')
    const ok = document.createElement('button')
    ok.className = 'ed-btn ed-btn-primary'
    ok.textContent = t('Got it')
    ok.addEventListener('click', () => { lsSet(SAVE_NOTICE_KEY, 'seen'); bar.remove() })
    bar.append(msg, ok)
    document.body.appendChild(bar)
  }

  private showRecoveryBanner(snap: Snapshot) {
    document.querySelector('.ed-recover')?.remove()
    const bar = div('ed-recover')
    const when = new Date(snap.at).toLocaleString([], { hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' })
    // The kernel's SIGNAL (recoveryLooksOlder): the snapshot is older than the
    // file now open. It only changes the words and the default — the snapshot is
    // still offered, and a false "older" (two devices' clocks) must never cost
    // work, so "Keep the file" dismisses without deleting it. When the signal is
    // false the banner is the plain one and claims nothing ("newer", "safe").
    const older = recoveryLooksOlder(snap, this.store.doc)
    const msg = document.createElement('span')
    msg.textContent = older
      ? t('This recovered copy looks older than the file you opened. Keep the file unless you know it’s newer.')
      : t('Unsaved changes from {when} were found.', { when })
    const restore = document.createElement('button')
    restore.className = older ? 'ed-btn' : 'ed-btn ed-btn-primary'
    restore.textContent = older ? t('Restore anyway') : t('Restore')
    restore.addEventListener('click', () => {
      // gated again against the document as it is NOW: the live session may
      // have been joined or rotated since the banner appeared, and the identity
      // re-attached must be the current one
      const gated = gateRestored(snap.json, this.store.doc)
      if (!gated) { bar.remove(); return }
      if (gated.dropped.length) console.info('[wizdeck] restore: dropped', gated.dropped)
      this.store.replaceDoc(gated.doc)
      this.canvas.render()
      bar.remove()
      this.toast(t('Restored your unsaved changes'))
    })
    if (older) {
      const keep = document.createElement('button')
      keep.className = 'ed-btn ed-btn-primary'
      keep.textContent = t('Keep the file')
      keep.addEventListener('click', () => bar.remove())
      bar.append(msg, keep, restore)
      document.body.appendChild(bar)
      keep.focus() // keeping the file is the default
      return
    }
    const dismiss = document.createElement('button')
    dismiss.className = 'ed-btn'
    dismiss.textContent = t('Discard')
    dismiss.addEventListener('click', () => { void clearRecovery(this.store.doc.docId); bar.remove() })
    bar.append(msg, restore, dismiss)
    document.body.appendChild(bar)
  }

  /** Browse and restore the locally-kept auto-save timeline for this deck. */
  private async openVersionHistory() {
    // a sealed document has no timeline here (checkRecovery deleted any)
    const versions = isBodySealed() ? [] : await listVersions(this.store.doc.docId)
    document.querySelector('.ed-about-overlay')?.remove()
    const overlay = div('ed-about-overlay')
    const box = div('ed-about ed-version-box')
    const h = document.createElement('h2')
    h.textContent = t('Version history')
    box.appendChild(h)
    if (!versions.length) {
      const empty = document.createElement('p')
      empty.className = 'ed-about-fine'
      empty.textContent = t('No saved versions yet — they accumulate as you edit and save.')
      box.appendChild(empty)
    } else {
      const list = div('ed-version-list')
      versions.forEach((v, i) => {
        const rowEl = document.createElement('button')
        rowEl.className = 'ed-version-row'
        const when = new Date(v.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        rowEl.innerHTML = `<span class="vh-when">${when}</span>` +
          `<span class="vh-tag">${i === 0 ? t('most recent') : ''}</span>` +
          `<span class="vh-do">${t('Restore')}</span>`
        rowEl.addEventListener('click', () => {
          try {
            const gated = gateRestored(v.json, this.store.doc) // foreign input, as above
            if (!gated) throw new Error('not a document')
            if (gated.dropped.length) console.info('[wizdeck] restore: dropped', gated.dropped)
            this.store.replaceDoc(gated.doc)
            this.canvas.render()
            overlay.remove()
            this.toast(t('Restored the version from {when} — ⌘Z undoes', { when }))
          } catch { this.toast(t('That version could not be read')) }
        })
        list.appendChild(rowEl)
      })
      box.appendChild(list)
    }
    const fine = div('ed-about-fine')
    fine.textContent = t('Versions are stored only in this browser, never in the file or online. Restoring is undoable.')
    box.appendChild(fine)
    overlay.appendChild(box)
    const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true) }
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') { ev.stopPropagation(); close() } }
    overlay.addEventListener('click', (ev) => { if (ev.target === overlay) close() })
    document.addEventListener('keydown', onKey, true)
    document.body.appendChild(overlay)
  }

  /** Shortcuts + tips overlay (press ? or the topbar help button). */
  private openHelp() {
    document.querySelector('.ed-about-overlay')?.remove()
    const overlay = div('ed-about-overlay')
    const box = div('ed-about ed-help-box')
    const head = div('ed-help-head')
    const h = document.createElement('h2')
    h.textContent = t('快捷键与提示')
    const closeB = document.createElement('button')
    closeB.className = 'ed-help-close'
    closeB.type = 'button'
    closeB.setAttribute('aria-label', t('关闭'))
    closeB.textContent = '✕'
    head.append(h, closeB)
    box.appendChild(head)
    closeB.addEventListener('click', () => { overlay.remove(); document.removeEventListener('keydown', onKey, true) })
    // Two explicit columns, placed by hand for balance + theme. The old split
    // (LEFT = everything general, RIGHT = pointer-editing only) left the right
    // column at 11 rows against 30 on the left — a whole half of the dialog
    // was dead space. Now: LEFT = 编辑 · 画布 · 提示 (authoring + canvas +
    // tips), RIGHT = 演示 · 直线与曲线 · 运动路径 (presenting + pointer
    // editing). 20 + 4 bullets against 21 rows — the columns end together.
    // (Auto column-count balanced poorly with these chunky, unsplittable sections.)
    const cols = div('ed-help-cols')
    box.appendChild(cols)
    const colL = div('ed-help-col')
    const colR = div('ed-help-col')
    cols.append(colL, colR)
    const mod = navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'
    const section = (col: HTMLElement, title: string, rows: Array<[string, string]>) => {
      const sec = div('ed-help-sec')
      const st = document.createElement('h3'); st.textContent = title; sec.appendChild(st)
      for (const [k, d] of rows) {
        const r = div('ed-help-row')
        r.innerHTML = `<kbd></kbd><span></span>`
        r.querySelector('kbd')!.textContent = k
        r.querySelector('span')!.textContent = d
        sec.appendChild(r)
      }
      col.appendChild(sec)
    }
    section(colL, t('Editing'), [
      [`${mod}S`, t('Save')],
      [`${mod}Z · ${mod}⇧Z`, t('Undo · redo')],
      [`${mod}C · ${mod}V`, t('Copy · paste — elements, or the whole slide when nothing is selected')],
      [`${mod}⇧X`, t('Ghost cut — the selection fades until you paste to move it; Esc cancels')],
      [`${mod}D`, t('Duplicate selection')],
      [`${mod}G · ${mod}⇧G`, t('Group · ungroup')],
      [`${mod}B · ${mod}I · ${mod}U`, t('Bold · italic · underline while editing text')],
      [t('Text ▸ Field'), t('Insert the page number, date, time, title or a document property; a date can pin its format — {{date:M/D/YY}}')],
      ['[ · ]', t('Collapse · expand the side panels')],
      ['?', t('This help')],
    ])
    section(colL, t('Canvas'), [
      [t('Space-drag'), t('Pan the canvas, including past the edges of the slide')],
      [t('Middle-drag'), t('Pan as well, if your mouse has a middle button')],
      [`${mod}-${t('scroll')}`, t('Zoom in and out')],
      [`${mod}+ · ${mod}− · ${mod}0`, t('Zoom in · out · fit the slide')],
      ['← · →', t('Walk the slides when nothing is selected; nudge the selection otherwise')],
      [`${mod}-${t('click')} · ⇧-${t('click')}`, t('Select several slides in the sidebar; drag any of them to move them all, Delete removes them')],
    ])
    section(colR, t('Lines & curves'), [
      [t('Shape ▾'), t('Draw a line, curved line or connector — then drag on the canvas')],
      [t('Drag a point'), t('Move an endpoint or anchor; drag the body to move the whole line')],
      [t('Click a point'), t('Reveal its bézier handles for a precise curve')],
      [`${t('Alt')}-${t('drag')}`, t('Break a smooth point into a sharp corner')],
      [t('Double-click'), t('Add a point on the line; double-click a point to remove it')],
    ])
    section(colR, t('Motion paths'), [
      [t('Presenting ▸ Loop'), t('Give an element a motion-path loop, then Edit path on canvas')],
      [t('Drag points'), t('Shape the trajectory — the first point is the element’s rest spot')],
      [t('Click a point'), t('Reveal bézier handles; Alt-drag one for a sharp corner')],
      [t('Double-click'), t('Add a point on the path; double-click a point to remove it')],
      [t('Scroll a point'), t('Set how fast the element moves through that point')],
    ])
    section(colR, t('Presenting'), [
      ['F5', t('Present')],
      ['F', t('Toggle fullscreen while presenting')],
      ['S', t('Speaker view — notes on a second screen if you have one')],
      ['L', t('Toggle laser pointer while presenting')],
      ['M', t('Reduce motion — pause animations (also honours your OS setting)')],
      ['B', t('Black screen — and back')],
      ['G', t('All slides in the speaker view — pick one to jump to')],
      ['← · →', t('Previous · next slide, or the next reveal step on a slide that has them')],
      [t('Right-click ▸ Reveal in order'), t('Hide the selected elements until → is pressed, one after another in reading order — numbered badges on the canvas show the order')],
      ['Esc', t('End the show')],
    ])
    const tips = div('ed-help-sec')
    const tt = document.createElement('h3'); tt.textContent = t('Good to know'); tips.appendChild(tt)
    const ul = document.createElement('ul'); ul.className = 'ed-help-tips'
    for (const tip of [
      t('Paste an image or text straight onto the canvas with ⌘V.'),
      t('Copy a slide (⌘C with nothing selected) and paste it into another WizDeck deck.'),
      t('Make a chart from a table and it stays linked — edit the table, the chart updates.'),
      t('Your work auto-saves; restore earlier versions from Save → Version history.'),
    ]) { const li = document.createElement('li'); li.textContent = tip; ul.appendChild(li) }
    tips.appendChild(ul); colL.appendChild(tips)
    const more = div('ed-help-more')
    // The full guide lives on the site — when this build HAS a site. Without
    // one the link is left out rather than pointing at a page that is not
    // ours (kernel/src/endpoints.ts).
    if (ENDPOINTS.siteBase) {
      const link = document.createElement('a')
      link.href = `${ENDPOINTS.siteBase}/help`
      link.target = '_blank'
      link.rel = 'noopener'
      link.textContent = t('Full guide at WizDeck help →')
      more.appendChild(link)
    }
    box.appendChild(more)
    overlay.appendChild(box)
    const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true) }
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') { ev.stopPropagation(); close() } }
    overlay.addEventListener('click', (ev) => { if (ev.target === overlay) close() })
    document.addEventListener('keydown', onKey, true)
    document.body.appendChild(overlay)
  }

  private savedTimer = 0
  private flashSaved(message = t('Saved'), holdMs = 1400) {
    const title = document.querySelector<HTMLElement>('.ed-topbar .ed-title')
    const bar = title?.parentElement
    if (!title || !bar) return
    let tag = bar.querySelector<HTMLElement>(':scope > .ed-autosaved')
    if (!tag) { tag = div('ed-autosaved'); bar.appendChild(tag) }
    tag.textContent = message
    // An overlay at the title's right end, never a slot in the bar: as a flex
    // item it shifted Undo/Redo on every auto-save and clicks landed on Redo
    // (#546). Offsets are in the bar's content coordinates, so it rides along
    // when a too-narrow bar is scrolled.
    tag.style.left = `${Math.max(title.offsetLeft, title.offsetLeft + title.offsetWidth - tag.offsetWidth - 6)}px`
    tag.style.top = `${title.offsetTop + (title.offsetHeight - tag.offsetHeight) / 2}px`
    void tag.offsetWidth // paint a frame at opacity 0 so the fade-in runs
    tag.classList.add('show')
    clearTimeout(this.savedTimer)
    this.savedTimer = window.setTimeout(() => tag!.classList.remove('show'), holdMs)
  }

  async save(forcePicker: boolean) {
    this.canvas.commitTextEdit()
    // Through the save queue (saving.ts): serialised with auto-save and
    // Update this file, written from a snapshot taken as the write starts, and
    // the dot goes out only if nothing changed while the bytes were on their
    // way. Shared decks stamp their CRDT state in the queue's prepare step, so
    // the saved copy can rejoin as a true fork later (offline edits merge both
    // ways) and a save queued behind another carries the state of its own start.
    const out = await saveRevision(this.store, this.saveQueue,
      (snapshot) => saveFile(snapshot, forcePicker),
      () => this.session?.stampInto(this.store.doc))
    if (out.kind === 'discarded' || out.kind === 'cancelled') return
    if (out.kind === 'failed') {
      console.error(out.error)
      this.toast(t('Save failed — see console'))
      return
    }
    const result = out.result
    // "Save a copy…" wrote ANOTHER file and leaves you editing this one (#705):
    // nothing about the open deck changes — not its title, file chip, ⌘S target
    // or sharing, and its unsaved dot stays (saving.ts). Saying "Saved" here, or
    // retitling to the copy, would claim the deck had become the copy.
    if ((result as string) === 'copied') {
      this.toast(t('Copy saved — you are still editing the original'))
      return
    }
    try {
      // the file name is knowable from here on — put it in the tab and the chip
      this.syncWindowTitle()
      // staged language packs are in the bytes now — stop calling them pending
      markFileSaved()
      // The save wrote everything there was, so a pending auto-save would only
      // write it again. Cancelled ONLY here, after a save that left nothing
      // unsaved: a cancelled or failed save returns above with the timer still
      // running (it is the edit's crash-recovery copy), and an edit made while
      // the bytes were on their way keeps the deck dirty and keeps its timer.
      if (!this.store.dirty) {
        clearTimeout(this.autosaveTimer)
        this.autosaveTimer = 0
      }
      this.toast(result === 'downloaded'
        ? t('This browser can’t rewrite files in place — a fresh copy went to Downloads')
        : t('Saved'))
      // The start screen's "continue where you left off" follows manual saves:
      // a saved deck is the one worth coming back to.
      void rememberLastSession(this.store.doc)
      // Saving is the opt-in: a named, saved deck is "live by default" from
      // now on (the recipient of a copy already joins on open). Connect this
      // session too so author and recipient meet without another click.
      if (sharingOn(this.store)) {
        this.session?.enableSharing()
        this.tryJoin()
      }
      // The recovery baseline, the version checkpoint and the web note run when
      // the page is idle, so the toast and the next paint are not held behind
      // two IndexedDB writes (a large deck stalled the compositor on Wayland).
      // The seal is asked when they run, not now: a deck sealed meanwhile
      // writes nothing.
      const doc = this.store.doc
      Editor.whenIdle(() => {
        // record a recovery baseline + a version checkpoint at each manual save
        if (!isBodySealed()) { void putRecovery(doc); void addVersion(doc); this.lastVersionAt = Date.now() }
        // A save from the WEB changes what this page is: the deck now lives in a
        // file, and this URL will hand out a fresh starter next time. Said here,
        // persistently, so the next visit is not a surprise — and deliberately
        // NOT as a block, because this tab keeps working and keeps writing.
        noteSavedFromWeb(currentFileName() ?? suggestedFileName(doc), {
          fsAccess: canWriteInPlace(), canWrite: hostCan('write'),
        })
      }, 200)
    } catch (err) {
      console.error(err)
      this.toast(t('Save failed — see console'))
    }
  }

  /** Run `task` when the page is idle, and at most `timeout` ms later. */
  private static whenIdle(task: () => void, timeout: number) {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => task(), { timeout })
    else setTimeout(task, 0)
  }

  // --- keyboard ------------------------------------------------------------------

  private wireKeyboard() {
    document.addEventListener('keydown', (ev) => {
      if (this.presenting) return
      const mod = ev.metaKey || ev.ctrlKey
      const inField =
        ev.target instanceof Element &&
        ev.target.closest('input, textarea, select, [contenteditable="true"]') != null

      if (mod && ev.key.toLowerCase() === 's') {
        ev.preventDefault()
        this.save(false)
        return
      }
      if (mod && (ev.key === '=' || ev.key === '+')) {
        ev.preventDefault()
        this.canvas.zoomIn()
        return
      }
      if (mod && ev.key === '-') {
        ev.preventDefault()
        this.canvas.zoomOut()
        return
      }
      if (mod && ev.key === '0') {
        ev.preventDefault()
        this.canvas.zoomReset()
        return
      }
      if (ev.key === 'F5') {
        ev.preventDefault()
        this.present(!ev.shiftKey)
        return
      }
      if (inField) return
      // Crop mode owns the keyboard: Enter/Esc are its (cropedit.ts), and a
      // Delete meant for the picture being cropped must not remove it.
      if (this.canvas.isCropEditing) return

      if (!mod && (ev.key === '?' || (ev.key === '/' && ev.shiftKey))) {
        ev.preventDefault()
        this.openHelp()
        return
      }
      if (!mod && ev.key.toLowerCase() === 'c') {
        ev.preventDefault()
        this.canvas.toggleCommentMode()
        return
      }
      if (mod && ev.key.toLowerCase() === 'g') {
        ev.preventDefault()
        const els = this.store.selectedElements
        if (ev.shiftKey) this.panel.ungroup(els)
        else this.panel.group(els)
        return
      }
      if (mod && ev.key.toLowerCase() === 'z') {
        ev.preventDefault()
        ev.shiftKey ? this.store.redo() : this.store.undo()
        return
      }
      if (mod && ev.key.toLowerCase() === 'y') {
        ev.preventDefault()
        this.store.redo()
        return
      }
      if (mod && ev.key.toLowerCase() === 'd') {
        ev.preventDefault()
        this.duplicateSelection()
        return
      }
      // Ghost Cut: the selection fades where it stands and ⌘V MOVES it (same
      // ids, one undo step); Esc cancels. Also copied, so pasting elsewhere
      // works as after ⌘C. Plain ⌘X is unchanged.
      if (mod && ev.shiftKey && ev.key.toLowerCase() === 'x') {
        ev.preventDefault()
        if (!this.store.selection.length || this.store.readOnly) return
        this.copySelection()
        const ids = [...this.store.selection]
        this.store.select([])
        this.canvas.setGhost({ slideId: this.store.slide.id, ids })
        return
      }
      if (mod && ev.key.toLowerCase() === 'c') {
        this.canvas.ghost = null // a fresh copy is what ⌘V should paste now
        // Copy to BOTH the in-app clipboard (fast, same session) and the system
        // clipboard as a WizDeck payload (works across decks/tabs). Elements when
        // any are selected; otherwise the current slide.
        if (this.store.selection.length) {
          void navigator.clipboard?.writeText?.(serializeElements(this.store.selectedElements, this.store.doc)).catch(() => {})
        } else {
          const slides = this.selectedSlides()
          void navigator.clipboard?.writeText?.(serializeSlides(slides, this.store.doc)).catch(() => {})
          if (slides.length > 1) {
            this.toast(t('Slides copied — ⌘V in any deck to paste them'))
          } else {
            this.toast(t('Slide copied — ⌘V in any deck to paste it'))
          }
        }
        return
      }
      // ⌘V is handled by the document 'paste' listener (wirePaste) so it can
      // also receive images and cross-deck payloads.
      if (ev.key === 'Delete' || ev.key === 'Backspace') {
        if (this.store.selection.length) {
          ev.preventDefault()
          this.deleteSelection()
        } else if (this.thumbSel.length > 1 && !inField) {
          // a sidebar multi-selection and nothing on the canvas: Delete means the slides
          ev.preventDefault()
          this.deleteSlides(this.thumbSel)
        }
        return
      }
      // nothing selected → arrows walk slides (Left/Up = prev, Right/Down = next);
      // when an element IS selected they nudge it (branch below). inField already
      // returned above, so this never fires mid text/cell edit.
      if (ev.key.startsWith('Arrow') && !this.store.selection.length && !this.canvas.isPathEditing) {
        ev.preventDefault()
        this.store.goToLinear(ev.key === 'ArrowLeft' || ev.key === 'ArrowUp' ? -1 : 1)
        return
      }
      if (ev.key.startsWith('Arrow') && this.store.selection.length) {
        ev.preventDefault()
        const step = ev.shiftKey ? 10 : 1
        const dx = ev.key === 'ArrowLeft' ? -step : ev.key === 'ArrowRight' ? step : 0
        const dy = ev.key === 'ArrowUp' ? -step : ev.key === 'ArrowDown' ? step : 0
        this.store.commit(() => {
          for (const el of this.store.selectedElements) {
            el.x += dx
            el.y += dy
          }
        })
        return
      }
      if (ev.key === '[') {
        this.togglePanel('left')
        return
      }
      if (ev.key === ']') {
        this.togglePanel('right')
        return
      }
      if (ev.key === 'Escape') {
        if (this.canvas.ghost) { this.canvas.setGhost(null); return }
        if (this.thumbSel.length) this.setThumbSel([])
        if (this.canvas.isDrawing) this.canvas.cancelDraw()
        else if (this.canvas.isPathEditing) this.canvas.stopPathEdit(true)
        else this.store.select([])
        return
      }
      if (ev.key === 'PageDown') {
        ev.preventDefault()
        this.store.goToLinear(1)
        return
      }
      if (ev.key === 'PageUp') {
        ev.preventDefault()
        this.store.goToLinear(-1)
      }
    })
  }

  private duplicateSelection() {
    const els = this.store.selectedElements
    if (!els.length) return
    const clones = els.map((el) => cloneElement(el))
    this.store.commit(() => this.store.slide.elements.push(...clones))
    this.store.select(clones.map((c) => c.id))
  }

  /** Remove the selected elements. Shared by ⌫ and the context menu. */
  private deleteSelection() {
    if (!this.store.selection.length) return
    const ids = new Set(this.store.selection)
    this.store.commit(() => {
      this.store.slide.elements = this.store.slide.elements.filter((e) => !ids.has(e.id))
    })
    this.store.select([])
  }

  /** Selected slides + parents in deck order. */
  private selectedSlides(): Slide[] {
    if (this.thumbSel.length) {
      // Ideally we use `expand` but paste is not `unit` aware at the moment.
      // Should really be done as a follow up.
      const indexes = selParents(this.store.doc.slides, this.thumbSel)
      const selected = []
      for (const i of indexes) {
        const slide = this.store.doc.slides[i]
        if (slide) {
          selected.push(slide)
        }
      }
      if (selected.length > 0) {
        return selected
      }
    }
    // Fallback to the slide that was selected.
    return [this.store.slide]
  }

  /** Put the selection (or, with nothing selected, the slides) on the system
   *  clipboard as a WizDeck payload. Shared by ⌘C and the context menu. */
  private copySelection() {
    const text = this.store.selection.length
      ? serializeElements(this.store.selectedElements, this.store.doc)
      : serializeSlides(this.selectedSlides(), this.store.doc)
    void navigator.clipboard?.writeText?.(text).catch(() => {})
  }

  // --- context menu -------------------------------------------------------

  /** The element id under a viewport point on the canvas, or null.
   *  Walks the stack rather than taking the topmost node, because once
   *  something is selected Moveable's control box covers it. */
  private elementIdAtPoint(x: number, y: number): string | null {
    for (const n of document.elementsFromPoint(x, y)) {
      const el = n.closest<HTMLElement>('.wizdeck-el')
      if (el?.dataset.elId && el.closest('.ed-stage-scale')) return el.dataset.elId
    }
    return null
  }

  private wireContextMenu() {
    // A right-click COMMITS a live text edit — the press blurs the caret —
    // and it does so BEFORE `contextmenu` is dispatched, so asking the canvas
    // then always hears "not editing". The press is the last honest moment.
    // Geometry, not DOM containment: Moveable's control box sits ON TOP of the
    // text being edited, so a press aimed squarely at the caret is delivered to
    // a resize handle and `node.contains(target)` answers false.
    let pressInsideEdit = false
    document.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 2) return
      const node = this.canvas.editingNode
      if (!node) { pressInsideEdit = false; return }
      const r = node.getBoundingClientRect()
      pressInsideEdit =
        ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom
    }, true)

    document.addEventListener('contextmenu', (ev) => {
      const target = ev.target as HTMLElement | null
      if (pressInsideEdit) return
      if (this.openContextMenuAt(target, ev.clientX, ev.clientY)) ev.preventDefault()
    })

    this.wireLongPress()
  }

  /**
   * Open the right menu for whatever is at (x, y), or return false to say "not
   * mine" — which is how the browser's own menu survives wherever it is the
   * better one: form fields, links, and text mid-edit, where the system
   * carries spelling, dictation, look-up and a real paste.
   *
   * Shared by the right-click and the long press, so the two can never drift.
   */
  private openContextMenuAt(target: HTMLElement | null, x: number, y: number): boolean {
    if (!target?.closest) return false
    if (target.closest('input, textarea, a, [contenteditable="true"]')) return false
    if (this.store.readOnly || this.presenting) return false

    const thumb = target.closest<HTMLElement>('.ed-thumbs .ed-thumb')
    if (thumb) {
      openCtxMenu(x, y, this.slideMenuItems(Number(thumb.dataset.index), thumb))
      return true
    }
    if (!target.closest('.ed-scroll')) return false // not the canvas — leave it alone
    const id = this.elementIdAtPoint(x, y)
    if (!id) {
      openCtxMenu(x, y, this.canvasMenuItems())
      return true
    }
    // Aiming outside the selection moves it there first — the rule every editor
    // follows, and the only way the menu's verbs can be honest about what they
    // will act on.
    if (!this.store.selection.includes(id)) this.store.select([id])
    openCtxMenu(x, y, this.elementMenuItems())
    return true
  }

  /**
   * Touch: a press held in place IS the right-click.
   *
   * It has to be recognised by hand. iOS fires no `contextmenu` event for an
   * ordinary element — a long press there raises the system callout, not a
   * menu — so without this the whole feature above is mouse-only, and a phone
   * keeps having no way to reach Duplicate, Delete, Group or the z-order.
   *
   * Cancelled by movement (that press was a drag or a pan) and by an early
   * lift (that was a tap). Both matter: this listener sits on the same surface
   * Moveable drags elements on, and stealing a drag would be worse than having
   * no menu at all.
   */
  private wireLongPress() {
    // TOUCH events, not pointer events. A pointer handler runs for a mouse too
    // and has to filter itself back out by pointerType; cancelling the touchend
    // then stops the browser SYNTHESIZING the tap that ends the press, instead
    // of racing it with a listener that swallows mouse events after the fact.
    // Same reasoning as the tap-to-edit recogniser in canvas.ts.
    let press: { x: number; y: number; target: HTMLElement; timer: number; opened: boolean } | null = null
    const cancel = () => {
      if (!press) return
      clearTimeout(press.timer)
      press = null
    }
    this.root.addEventListener('touchstart', (ev) => {
      cancel()
      // a second finger is a pinch or a two-finger pan, never a press
      if (ev.touches.length !== 1) return
      const t = ev.touches[0]
      const target = ev.target as HTMLElement | null
      if (!target) return
      const x = t.clientX
      const y = t.clientY
      const p: NonNullable<typeof press> = {
        x, y, target, opened: false,
        timer: window.setTimeout(() => {
          // The element under the finger can have changed while the finger was
          // down (a remote edit, a re-render), so the target is re-read here.
          const at = (document.elementFromPoint(x, y) as HTMLElement | null) ?? target
          p.opened = this.openContextMenuAt(at, x, y)
        }, LONG_PRESS_MS),
      }
      press = p
    }, true)
    this.root.addEventListener('touchmove', (ev) => {
      const t = ev.touches[0]
      if (press && t && Math.hypot(t.clientX - press.x, t.clientY - press.y) > LONG_PRESS_SLOP) cancel()
    }, true)
    // non-passive: this is the listener that has to be able to cancel
    this.root.addEventListener('touchend', (ev) => {
      const p = press
      cancel()
      // The lift would otherwise be replayed as a click ON the menu that just
      // appeared under the finger, and the row beneath it would fire itself.
      if (p?.opened && ev.cancelable) ev.preventDefault()
    }, { passive: false })
    this.root.addEventListener('touchcancel', cancel, true)
  }

  private elementMenuItems(): CtxItem[] {
    const els = this.store.selectedElements
    const one = els.length === 1 ? els[0] : null
    const openable = !!one && (one.type === 'text' || one.type === 'table')
    const grouped = els.some((e) => e.groupId)
    return [
      { label: t('Edit text'), disabled: !openable, run: () => one && this.canvas.editElement(one.id) },
      'sep',
      { label: t('Cut'), hint: '⌘X', run: () => { this.copySelection(); this.deleteSelection() } },
      { label: t('Copy'), hint: '⌘C', run: () => this.copySelection() },
      { label: t('Duplicate'), hint: '⌘D', run: () => this.duplicateSelection() },
      'sep',
      { label: t('Bring to front'), run: () => this.panel.reorder(els, 'front') },
      { label: t('Send to back'), run: () => this.panel.reorder(els, 'back') },
      'sep',
      grouped
        ? { label: t('Ungroup'), hint: '⇧⌘G', run: () => this.panel.ungroup(els) }
        : { label: t('Group'), hint: '⌘G', disabled: els.length < 2, run: () => this.panel.group(els) },
      'sep',
      // Reveal (fx.step) from the menu — the one place a user who has never
      // opened the Presenting section will find it. In order = reading order.
      { label: t('Reveal in order'), run: () => this.panel.revealInOrder(els) },
      { label: t('Reveal together'), run: () => this.panel.revealTogether(els) },
      { label: t('Remove reveal'), disabled: !els.some((e) => stepOf(e) > 0), run: () => this.panel.removeReveal(els) },
      'sep',
      { label: t('Delete'), hint: '⌫', danger: true, run: () => this.deleteSelection() },
    ]
  }

  /** The slide background: the verbs here act on the SLIDE, which is the thing
   *  that was actually right-clicked. */
  private canvasMenuItems(): CtxItem[] {
    const i = this.store.currentIndex
    return [
      { label: t('Paste'), hint: '⌘V', run: () => void this.pasteFromClipboard() },
      'sep',
      { label: t('Duplicate slide'), run: () => this.duplicateSlide(i) },
      { label: t('Delete slide'), danger: true, run: () => this.deleteSlide(i) },
    ]
  }

  private slideMenuItems(i: number, thumb: HTMLElement): CtxItem[] {
    const slide = this.store.doc.slides[i]
    const hidden = !!slide?.hidden
    const items: CtxItem[] = [
      { label: t('New slide'), run: () => this.openLayoutPicker(thumb, { kind: 'insert', at: i + 1 }) },
      { label: t('Duplicate slide'), run: () => this.duplicateSlide(i) },
    ]
    /* 「隐藏这一页」只对真正的页有意义：交互态页跟着母页走，藏它没有意义。 */
    if (slide && !slide.stateOf) {
      items.push('sep')
      items.push({
        label: hidden ? t('取消隐藏这一页') : t('隐藏这一页'),
        run: () => this.toggleSlideHidden(i),
      })
    }
    items.push('sep')
    items.push({ label: t('Delete slide'), danger: true, run: () => this.deleteSlide(i) })
    return items
  }

  /** Menu Paste. A click carries no clipboardData, so the text has to be
   *  fetched — and asking can be refused (Safari prompts, Firefox has no
   *  readText at all), which is a real answer and not an error to swallow. */
  private async pasteFromClipboard() {
    let text = ''
    try {
      text = (await navigator.clipboard?.readText?.()) ?? ''
    } catch {
      text = ''
    }
    if (!text || !this.pasteFromText(text)) this.toast(t('Nothing to paste — use ⌘V'))
  }


  toast(message: string) {
    document.querySelector('.ed-toast')?.remove()
    const t = div('ed-toast')
    t.textContent = message
    document.body.appendChild(t)
    setTimeout(() => t.classList.add('show'))
    setTimeout(() => {
      t.classList.remove('show')
      setTimeout(() => t.remove(), 300)
    }, 2200)
  }
}

function syncNoticeText(n: import('../sync/session').SyncNotice): string {
  switch (n.code) {
    case 'too-large':
      // A refused whole-deck SNAPSHOT is not a change and not an image: after
      // #509 the snapshot carries no inline pictures, so this means the deck's
      // own text/tables/small assets exceed the relay's frame ceiling. Say so —
      // "that change" would blame an edit that is fine. The count of pictures
      // still uploading is informational (the transient offload window), not
      // the cause.
      if (n.snapshot) return t('This deck is too large to share live in one piece. Your changes are saved in your copy, but a collaborator joining now may not receive the whole deck.')
      return n.media
        ? t('That image is too large to share live (about 1 MB max). It’s saved in your copy, but collaborators won’t see it.')
        : t('That change is too large to share live (about 1 MB max). It’s saved in your copy, but collaborators won’t see it.')
    case 'room-full':
      return t('This live session has run out of room. Your change is saved in your copy, but collaborators won’t see it.')
    case 'storage-failed':
      return t('The live session couldn’t store that change. It’s saved in your copy, but collaborators won’t see it.')
    case 'rate-limited':
      return t('Too many changes at once — live sync is catching up.')
  }
}


/**
 * Take the live session out of a copy that is about to leave this machine.
 * ONE list, in one place: every field under `collab` is a bearer capability,
 * so a hand-out that forgets one of them grants the recipient write access to
 * the room, the power to revoke its members, or the ability to decrypt every
 * frame and blob the relay has ever stored — and the file looks completely
 * ordinary afterwards. Divergent per-export copies of this list are how one
 * export path ends up leaking what the other three strip.
 *
 * The default is to drop the block outright (sealed packages, templates, the
 * JSON on the clipboard: none of them may join anything). `keepRoom` is for
 * the copies that are MEANT to follow the session — they keep the room, the
 * symmetric read key and the public keys, and lose only the private halves.
 */
function stripCollabSecrets(doc: import('../model').WizDeckDoc, opts: { keepRoom?: boolean } = {}) {
  // Embedded documents first, whether or not this copy keeps a session of
  // its own: an embed's `doc` is another deck's JSON and carries that deck's
  // envelope (collab + docId) if the file was authored with it in place. The
  // shape gate strips it on the way IN for pasted content; this strips it on
  // the way OUT for every copy — the same rule (envelope.ts).
  stripEmbeddedEnvelopes(doc)
  if (!doc.collab) return
  if (!opts.keepRoom) {
    delete doc.collab
    return
  }
  delete doc.collab.writerPriv // the muzzle — no write capability travels
  delete doc.collab.ownerPriv // v2: neither the owner key…
  delete doc.collab.invite //    …nor any invite (delegation) material
  // …nor the audience ticket store: presenter-only. It holds the show key
  // (worthless to a reader, who sees everything anyway) AND the audience
  // invite's private half, which would let a reader mint audience tickets the
  // presenter never issued. Stripped like the other private halves.
  delete doc.collab.audience
}

/** Deep-clone an element with a fresh id (same-slide duplicates must not share ids). */
function cloneElement(el: SlideElement): SlideElement {
  return { ...JSON.parse(JSON.stringify(el)), id: uid(el.type[0]), x: el.x + 24, y: el.y + 24 }
}

/**
 * 一页的实时预览：**整页一张 SVG**，铺满画布。
 *
 * 为什么是 SVG 而不是拆开的对象：上游画出来的是一整页的 SVG，拆成可编辑对象
 * 得逐页再跑一遍编译（几十秒一页）。预览要的是「立刻看见」，所以原样铺上去。
 */
function previewPageSlide(
  p: { svg: string; title: string },
  index: number,
  size: { width: number; height: number },
): Slide {
  return {
    id: uid('slide'),
    background: '#FFFFFF',
    transition: 'none',
    elements: [{
      id: uid('el'),
      type: 'svg',
      x: 0, y: 0, w: size.width, h: size.height,
      rotation: 0, opacity: 1,
      markup: p.svg,
    }],
    notes: '',
    name: p.title ? `${index + 1}. ${p.title}` : `第 ${index + 1} 页`,
  }
}

/**
 * 还没画完的那一页：占个位。
 *
 * 为什么占位而不是空页：并发下页面是**乱序**完成的（实测第 3 页常常先出来），
 * 没有占位的话用户会以为第 3 页就是第 1 页。
 */
function previewPlaceholderSlide(
  index: number,
  size: { width: number; height: number },
): Slide {
  const w = size.width
  const h = size.height
  const label = `第 ${index + 1} 页 · 正在画…`
  /* 字号是按**缩略图**定的：缩略图只有画布的 7%，字号给小了那儿根本看不清
     （实测 40px 在缩略图里只剩 3px，像一团噪点）。120px 在缩略图里约 9px，
     在画布上约 47px —— 两边都读得出。 */
  const markup =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<rect x="0" y="0" width="${w}" height="${h}" fill="#F1F5F9"/>` +
    `<text x="${w / 2}" y="${h / 2}" text-anchor="middle" dominant-baseline="middle" ` +
    `font-family="Microsoft YaHei, sans-serif" font-size="120" fill="#94A3B8">${label}</text>` +
    `</svg>`
  return {
    id: uid('slide'),
    background: '#F1F5F9',
    transition: 'none',
    elements: [{
      id: uid('el'),
      type: 'svg',
      x: 0, y: 0, w, h,
      rotation: 0, opacity: 1,
      markup,
    }],
    notes: '',
    name: `第 ${index + 1} 页`,
  }
}

// tiny DOM helpers
function div(cls: string): HTMLElement {
  const d = document.createElement('div')
  d.className = cls
  return d
}

function btn(
  icon: string,
  label: string,
  onClick: (ev: MouseEvent) => void,
  title?: string,
): HTMLElement {
  const b = document.createElement('button')
  b.className = 'ed-btn'
  b.innerHTML = label ? `${icon}<span>${label}</span>` : icon
  if (title) b.title = title
  b.addEventListener('click', onClick)
  return b
}
