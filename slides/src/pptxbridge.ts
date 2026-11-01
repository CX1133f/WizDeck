// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
//
// THE LOCAL BRIDGE, FROM THE SHELL'S SIDE — PPTX in and out, without a website.
//
// WHY A LOCAL SERVICE AND NOT A BUTTON. Upstream keeps the PowerPoint writer
// out of every shell on purpose (convert/src/export.ts): the writer is a
// library, the public page hosts it, and a deck that is opened from a file://
// URL cannot reach bento.page without an internet connection. A self-hosted
// WizDeck has the same constraint with more force — it has no public site at
// all.
//
// So the two actions run against the LOCAL bridge instead: the same machine,
// the same service that already serves the engine and calls the ppt-master
// compiler. Nothing leaves the computer, no account is involved, and the
// bridge's TS converter needs no Python.
//
// WHEN THE BRIDGE IS NOT RUNNING, both actions say exactly that and name the
// command to start it. They do not fall back to a website.
//
// GENERATION rides the same road: the shell asks the bridge for a deck
// (`POST /generate`) and the bridge is the one that talks to the model
// provider, holding the key in ITS environment. That is deliberate — this
// project's rule is that a built shell contacts no external service
// (kernel/src/net.ts is the only file allowed to fetch, and a build-time rig
// enforces it), and a key typed into a self-contained HTML file would live in
// localStorage. The generated document is foreign input, so it lands through
// the same untrusted gate as "Replace from JSON…" (compactload.ts).
//
// The bridge URL is overridable (localStorage 'wizdeck-bridge-url') so a
// deployment can point it elsewhere; the default is the bridge's own port.

const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:4177'
const URL_KEY = 'wizdeck-bridge-url'
const TIMEOUT_MS = 120_000
/** A model writes a whole deck in one go; give it more room than a file read.
    Must outlive the bridge's own upstream timeout (bridge/lib/generate.mjs
    DEFAULT_TIMEOUT_MS = 300s) or the shell aborts a generation that would have
    succeeded, with a bare "aborted" instead of the bridge's sentence. */
const GENERATE_TIMEOUT_MS = 330_000

export interface BridgeStatus {
  ok: boolean
  baseUrl: string
  /** why it is not usable — already a sentence for the user */
  reason?: string
  /** the bridge can read .pptx */
  canImport?: boolean
  /** the bridge can write .pptx */
  canExport?: boolean
  /** the Python compiler (ppt-master) is available — the high-fidelity path */
  python?: boolean
  /** the bridge has an AI upstream configured — the generation path */
  canGenerate?: boolean
  /** the bridge already has a default model from its environment (no UI key needed) */
  aiDefault?: boolean
  /** which model that upstream would use, for the dialog to name it */
  aiModel?: string
}

export function bridgeUrl(): string {
  try {
    const v = localStorage.getItem(URL_KEY)
    if (v && /^https?:\/\//i.test(v)) return v.replace(/\/+$/, '')
  } catch { /* storage unavailable */ }
  return DEFAULT_BRIDGE_URL
}

export function setBridgeUrl(url: string): void {
  try { localStorage.setItem(URL_KEY, url.replace(/\/+$/, '')) } catch { /* ignore */ }
}

async function request(pathname: string, init: RequestInit, timeoutMs = TIMEOUT_MS): Promise<Response> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    return await fetch(`${bridgeUrl()}${pathname}`, { ...init, signal: ctl.signal })
  } finally {
    clearTimeout(timer)
  }
}

/** Is the bridge up, and what can it do? Never throws. */
export async function probeBridge(): Promise<BridgeStatus> {
  const baseUrl = bridgeUrl()
  try {
    const res = await request('/health', { method: 'GET' }, 5000)
    if (!res.ok) {
      return { ok: false, baseUrl, reason: `本地桥返回 ${res.status}` }
    }
    const h = await res.json()
    const conv = h.convert || {}
    const features = h.features || {}
    const ai = h.ai || {}
    return {
      ok: true,
      baseUrl,
      canImport: features.pptxImport === true,
      canExport: features.pptxExport === true,
      python: !!(h.python && h.python.ok),
      canGenerate: features.generate === true,
      aiDefault: ai.ok === true,
      aiModel: typeof ai.model === 'string' && ai.model ? ai.model : undefined,
      reason: conv.ok === false ? conv.error : undefined,
    }
  } catch (e) {
    return {
      ok: false,
      baseUrl,
      reason: '本地桥没有响应',
    }
  }
}

export interface GenerateRequest {
  topic: string
  pages?: number
  brief?: string
  /** 目标听众 / 语气 / 语言：进用户提示词，不影响词表 */
  audience?: string
  tone?: string
  language?: string
  /** 主题预设名（ink / dusk / paper）；空串用编辑器默认主题 */
  theme?: string
  /** 当前文稿的页面尺寸：数据页画框按它缩放 */
  size?: { width: number; height: number }
  /** explicit settings for THIS call; defaults to what the browser remembers */
  ai?: AiSettings | null
}

export interface AiSettings {
  baseUrl: string
  apiKey: string
  model: string
}

const AI_KEY = 'wizdeck-ai-settings'

/**
 * The model settings typed into the Generate dialog.
 *
 * They live in THIS browser, and only when the person ticks "remember" —
 * otherwise the dialog keeps them for the page. The page never calls the
 * provider: it posts these three fields to the loopback bridge, which is the
 * one that carries them upstream. That keeps the project's rule intact (a
 * built shell contacts no external service; the bridge is the only door), and
 * it means a deployment can still pre-seed the same three values through the
 * bridge's environment instead — in which case this stays empty.
 */
export function getAiSettings(): AiSettings | null {
  try {
    const raw = localStorage.getItem(AI_KEY)
    if (!raw) return null
    const o = JSON.parse(raw) as Partial<AiSettings>
    if (!o || typeof o !== 'object') return null
    return { baseUrl: String(o.baseUrl || ''), apiKey: String(o.apiKey || ''), model: String(o.model || '') }
  } catch { return null }
}

export function setAiSettings(s: AiSettings): void {
  try { localStorage.setItem(AI_KEY, JSON.stringify(s)) } catch { /* storage unavailable */ }
}

export function clearAiSettings(): void {
  try { localStorage.removeItem(AI_KEY) } catch { /* ignore */ }
}

export interface GenerateResult {
  /** a COMPACT wizdeck/slides document — not store-ready until it is gated */
  doc: unknown
  slides: number
  title: string
  model: string
  /** what the model wrote outside the vocabulary, and the bridge dropped */
  warnings: string[]
}

/**
 * Topic → a compact document, through the bridge.
 *
 * The bridge holds the provider call and the key; this only asks. What comes
 * back is COMPACT (layout + role, no coordinates) and deliberately NOT run
 * through the model here: the caller feeds it to parseDocInputReport, so the
 * untrusted gate, the layout instantiation and the fit-to-text measuring all
 * happen exactly as they do for "Replace from JSON…". One intake path for
 * every foreign document, whatever wrote it.
 */
export async function generateDeck(req: GenerateRequest): Promise<GenerateResult> {
  const res = await request('/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      topic: req.topic,
      pages: req.pages || 8,
      brief: req.brief || '',
      audience: req.audience || '',
      tone: req.tone || '',
      language: req.language || '',
      theme: req.theme || '',
      size: req.size || null,
      ai: req.ai ?? getAiSettings(),
    }),
  }, GENERATE_TIMEOUT_MS)
  const payload = await res.json().catch(() => ({}))
  if (!res.ok || !payload.ok) {
    throw new Error(payload.detail || payload.error || `本地桥返回 ${res.status}`)
  }
  return {
    doc: payload.doc,
    slides: payload.slides || 0,
    title: payload.title || '',
    model: payload.model || '',
    warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
  }
}

export interface PptxImportResult {
  doc: unknown
  report: unknown
  slides: number
  title: string
}

/** A .pptx file → the document model. */
export async function importPptxFile(file: File): Promise<PptxImportResult> {
  const res = await request('/pptx-import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  })
  const payload = await res.json().catch(() => ({}))
  if (!res.ok || !payload.ok) {
    throw new Error(payload.detail || payload.error || `本地桥返回 ${res.status}`)
  }
  return {
    doc: payload.doc,
    report: payload.report,
    slides: payload.slides || 0,
    title: payload.title || '',
  }
}

export interface PptxExportResult {
  blob: Blob
  fileName: string
  slides: number
}

/** The document model → a .pptx. */
export async function exportPptxDoc(doc: unknown, title: string): Promise<PptxExportResult> {
  const res = await request('/pptx-export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ doc, title }),
  })
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}))
    throw new Error(payload.detail || payload.error || `本地桥返回 ${res.status}`)
  }
  const slides = Number(res.headers.get('X-WizDeck-Slides') || '0')
  const name = `${title.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'wizdeck'}.pptx`
  return { blob: await res.blob(), fileName: name, slides }
}

export interface PptxCompileResult {
  blob: Blob
  fileName: string
  slides: number
  /** what the contract could not carry — said, not hidden */
  warnings: string[]
}

/**
 * Contract SVG → a .pptx through ppt-master — the HIGH-FIDELITY way out.
 *
 * The zero-dependency writer above is the default: it needs no Python and no
 * network. This one needs the bridge's Python compiler, and buys native
 * equations, custGeom paths and fully editable tables. It is the second
 * road, not the only one: when the compiler is missing, the bridge says so
 * and the caller keeps the first road.
 */
export async function compileContractSvgs(
  svgs: Array<{ name: string; svg: string }>,
  title: string,
  size: { width: number; height: number },
  warnings: string[] = [],
): Promise<PptxCompileResult> {
  const res = await request('/compile-svg', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      svgs,
      width: size.width,
      height: size.height,
      base64: true,
      nativeObjects: true,
    }),
  }, 240_000)
  const payload = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(payload.detail || payload.error || `本地桥返回 ${res.status}`)
  }
  const b64 = payload.pptxBase64
  if (!b64) throw new Error('本地桥没有返回编译结果')
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  const name = `${title.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'wizdeck'}.pptx`
  return {
    blob: new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }),
    fileName: name,
    slides: Number(payload.slides || svgs.length),
    warnings,
  }
}

/** Ask for a .pptx and hand it to the browser as a download. */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
  /* The object URL is revoked on the next tick: revoking it synchronously can
     cancel the download in some browsers before it starts. */
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}

/** A hidden file picker; returns the chosen .pptx (or null if cancelled). */
export function pickPptxFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.pptx'
    input.style.display = 'none'
    let settled = false
    const done = (file: File | null) => {
      if (settled) return
      settled = true
      input.remove()
      resolve(file)
    }
    input.addEventListener('change', () => done(input.files && input.files[0] ? input.files[0] : null))
    /* 'cancel' is not universally supported; the focus fallback covers it. */
    input.addEventListener('cancel', () => done(null))
    window.addEventListener('focus', () => setTimeout(() => done(input.files && input.files[0] ? input.files[0] : null), 400), { once: true })
    document.body.appendChild(input)
    input.click()
  })
}
