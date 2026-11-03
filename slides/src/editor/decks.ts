// SPDX-License-Identifier: MIT
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * 「我的课件」：服务端仓库里的稿子 + 浏览器里上次没存完的那份。
 *
 * 它以前是首屏的一部分。首屏没了（打开就是工作台），所以它搬进左栏底部 ——
 * 一个不占画布位置、但随时能按到的入口。
 *
 * 两个列表不是一回事，必须分开摆：
 *   · 服务端仓库 = 存下来的、能被别人打开的稿子；
 *   · 「上次」= 浏览器本地的崩溃恢复快照，可能根本没存到服务端。
 * 合成一个列表会让人以为「上次」也安全地躺在服务器上 —— 它没有。
 */
import { t } from '../i18n.ts'
import { getRecovery, putRecovery, type Snapshot } from '../autosave.ts'
import { listDecks, deleteDeck, type DeckSummary } from '../api.ts'
import type { WizDeckDoc } from '../model.ts'
import type { AiPanelApplyMeta } from './aicreate.ts'

/** 合成 docId：只作「上一次文稿」的键，永远不是真文档的身份。 */
const LAST_DOCID = 'wizdeck:last-session'

export async function rememberLastSession(doc: WizDeckDoc): Promise<void> {
  await putRecovery({ ...doc, docId: LAST_DOCID })
}

export async function lastSession(): Promise<Snapshot | null> {
  return getRecovery(LAST_DOCID)
}

export interface DeckListApi {
  size(): { width: number; height: number }
  apply(doc: unknown, meta: AiPanelApplyMeta): boolean
  /** 打开服务端的一份课件；失败返回 false */
  openDeck(id: string): Promise<boolean>
  /** 恢复上一次会话的文稿 */
  continueLast(): Promise<boolean>
}

/** 打开「我的课件」对话框。 */
export async function openDeckList(api: DeckListApi): Promise<void> {
  document.querySelector('.ed-decks-dialog')?.remove()
  const dlg = document.createElement('dialog')
  dlg.className = 'ed-decks-dialog'

  const head = document.createElement('h2')
  head.textContent = t('我的课件')

  const body = document.createElement('div')
  body.className = 'ed-decks-body'

  const last = document.createElement('div')
  last.className = 'wd-decks-last'
  const snap = await lastSession().catch(() => null)
  if (snap) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'ed-btn ed-btn-primary'
    b.textContent = t('继续上次的文稿')
    const meta = document.createElement('span')
    meta.textContent = `${snap.title || t('未命名')} · ${new Date(snap.at).toLocaleString()}`
    b.addEventListener('click', () => {
      void (async () => {
        b.disabled = true
        const ok = await api.continueLast()
        if (ok) dlg.close()
        else {
          b.disabled = false
          meta.textContent = t('上一次的文稿打不开了，已为你保留当前文稿')
        }
      })()
    })
    last.append(b, meta)
  } else {
    last.innerHTML = `<span class="wd-decks-hint">${t('还没有本地的草稿。生成一份，或从服务端打开一份。')}</span>`
  }

  const list = document.createElement('div')
  list.className = 'wd-decklist'
  body.append(last, list)

  const actions = document.createElement('div')
  actions.className = 'ed-dialog-actions'
  const cancel = document.createElement('button')
  cancel.className = 'cancel'
  cancel.textContent = t('关闭')
  cancel.addEventListener('click', () => { dlg.close(); dlg.remove() })
  actions.appendChild(cancel)

  dlg.append(head, body, actions)
  document.body.appendChild(dlg)
  dlg.addEventListener('cancel', () => dlg.remove())
  dlg.showModal()

  await renderDecks(list, api, dlg)
}

async function renderDecks(host: HTMLElement, api: DeckListApi, dlg: HTMLDialogElement) {
  let decks: DeckSummary[] = []
  try {
    decks = await listDecks(30)
  } catch (e) {
    host.innerHTML = `<div class="wd-decklist-empty">${escapeHtml((e as Error).message)}</div>`
    return
  }
  if (!decks.length) {
    host.innerHTML = `<div class="wd-decklist-empty">${t('还没有课件。左边给一段材料，先生成一份大纲。')}</div>`
    return
  }
  host.innerHTML = decks
    .map(
      (d) =>
        `<div class="wd-deck" data-id="${escapeAttr(d.id)}">` +
          `<div class="wd-deck-main">` +
            `<div class="wd-deck-title">${escapeHtml(d.title || t('未命名演示'))}</div>` +
            `<div class="wd-deck-meta">${d.slides} ${t('页')} · ${escapeHtml(shortTime(d.updatedAt))}${d.source && d.source.topic ? ` · ${escapeHtml(d.source.topic)}` : ''}${d.model ? ` · ${escapeHtml(d.model)}` : ''}</div>` +
          `</div>` +
          `<div class="wd-deck-actions">` +
            `<button type="button" class="wd-deck-open ed-primary">${t('打开')}</button>` +
            `<button type="button" class="wd-deck-del" title="${escapeAttr(t('删除'))}">×</button>` +
          `</div>` +
        `</div>`,
    )
    .join('')

  host.querySelectorAll<HTMLElement>('.wd-deck').forEach((row) => {
    const id = row.dataset.id || ''
    row.querySelector<HTMLButtonElement>('.wd-deck-open')?.addEventListener('click', () => {
      void (async () => {
        const btn = row.querySelector<HTMLButtonElement>('.wd-deck-open')!
        btn.disabled = true
        btn.textContent = t('打开中…')
        const ok = await api.openDeck(id)
        if (ok) dlg.close()
        else {
          btn.disabled = false
          btn.textContent = t('打开')
        }
      })()
    })
    row.querySelector<HTMLButtonElement>('.wd-deck-del')?.addEventListener('click', () => {
      void (async () => {
        try {
          await deleteDeck(id)
          row.remove()
        } catch (e) {
          console.warn('[wizdeck] delete failed:', e)
        }
      })()
    })
  })
}

function shortTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const now = Date.now()
  const diff = now - d.getTime()
  if (diff < 60_000) return t('刚刚')
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} ${t('分钟前')}`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} ${t('小时前')}`
  return d.toLocaleDateString()
}

function escapeHtml(s: string): string {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;')
}
