// SPDX-License-Identifier: MIT
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * WHICH DECK THIS IS, SERVER-SIDE.
 *
 * A deck opened from `/?deck=dk_…` (or created by the generator) has an
 * identity on the server. That identity is deliberately NOT part of the
 * document: it never travels inside a `.wizdeck.html` (a file can be copied,
 * mailed, opened in another deployment — the id would be a lie there), and it
 * is not `docId` either (which is the collaboration/recovery key and is minted
 * locally).
 *
 * Two behaviours hang off it:
 *
 *   · ⌘S saves to the server instead of downloading a file (save.ts wraps the
 *     kernel's saveFile). "Save a copy…" still picks a real file — that is what
 *     the item is for.
 *   · Edits sync back on a short debounce, so the deck list shows the current
 *     slide count and someone can reopen it from another machine.
 *
 * Everything here is best-effort and quiet: if the server goes away mid-edit
 * the deck is still in memory, still autosaved to IndexedDB by the kernel, and
 * ⌘S still falls back to writing a file.
 */
import { getDeck, saveDeck, type DeckSummary } from './api.ts'

let currentDeckId = ''
/** 绑定时那份文档的 docId。文档换了身份，这个关联就自己失效。 */
let boundDocId = ''

export function serverDeckId(): string {
  return currentDeckId
}

/**
 * 把当前文档绑到服务端的一份课件上。
 * 同时记下 docId：之后文档要是被换成别人的稿子（导入、恢复快照、新建），
 * docId 变了，`isServerBacked()` 立刻为假 —— 不必在每个替换文档的地方记得
 * 手动解绑，漏一个就会把内容写进错误的课件。
 */
export function setServerDeckId(id: string | null | undefined, docId?: string): void {
  currentDeckId = String(id || '')
  boundDocId = currentDeckId ? String(docId || '') : ''
}

/** 这份文档现在是不是和服务端的某份课件连着。 */
export function isServerBacked(doc?: unknown): boolean {
  if (!currentDeckId) return false
  if (!doc) return true
  const id = (doc as { docId?: string }).docId
  return !boundDocId || !id || id === boundDocId
}

/** Open a server deck: returns the document (still FOREIGN input — the caller
 *  must run it through parseDocInputReport) plus its summary. */
export async function openServerDeck(id: string): Promise<{ deck: DeckSummary; doc: unknown }> {
  const r = await getDeck(id)
  currentDeckId = r.deck.id
  return r
}

/** 立刻写一次服务端；失败返回 false（调用方决定说什么）。 */
export async function saveToServer(doc: unknown, title: string): Promise<boolean> {
  if (!isServerBacked(doc)) return false
  try {
    await saveDeck(currentDeckId, doc, title)
    return true
  } catch (e) {
    console.warn('[wizdeck] server save failed:', e)
    return false
  }
}

let timer = 0
let inflight: Promise<boolean> | null = null

/**
 * 短延迟同步：把「连续编辑」合成一次写。
 * read() 在真正发请求时才调用，拿到的是那一刻的文档（不是调度时的快照）。
 */
export function scheduleServerSync(
  read: () => { doc: unknown; title: string },
  onResult?: (ok: boolean) => void,
): void {
  if (!currentDeckId) return
  clearTimeout(timer)
  timer = window.setTimeout(() => {
    timer = 0
    const { doc, title } = read()
    inflight = saveToServer(doc, title)
    void inflight.then((ok) => onResult?.(ok))
  }, 2000)
}

/** 页面要走了：把还在队列里的那次同步立刻发出去（不等待）。 */
export function flushServerSync(read: () => { doc: unknown; title: string }): void {
  if (!currentDeckId || !timer) return
  clearTimeout(timer)
  timer = 0
  const { doc, title } = read()
  inflight = saveToServer(doc, title)
}

/** 上一次同步的结果（给「已保存」标记用）。 */
export function pendingServerSync(): Promise<boolean> | null {
  return inflight
}
