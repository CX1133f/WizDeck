// SPDX-License-Identifier: MIT
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * 首屏：生成工作台 + 我的课件。
 *
 * 这是「前后端架构」下第一屏的样子：
 *   · 左边是两阶段表单（材料 → 大纲 → 课件），产物直接落进编辑器；
 *   · 右边是服务端仓库里的课件列表（打开 / 删除），以及「继续上次」
 *     —— 后者读的是浏览器本地的崩溃恢复快照，和仓库不是一回事。
 *
 * 服务端连不上时**不假装能用**：表单上方一行说明，按钮禁用，并给出启动命令。
 * 这比一个点了没反应的按钮诚实。
 */
import { t } from './i18n.ts'
import { brandMarkSvg } from './brand.ts'
import { getRecovery, putRecovery, type Snapshot } from './autosave.ts'
import { listDecks, deleteDeck, serverStatus, type DeckSummary } from './api.ts'
import { openAiSettingsDialog } from './aisettings.ts'
import { createWizard, type WizardApplyMeta } from './genwizard.ts'
import type { WizDeckDoc } from './model.ts'

/** 合成 docId：只作「上一次文稿」的键，永远不是真文档的身份。 */
const LAST_DOCID = 'wizdeck:last-session'

export async function rememberLastSession(doc: WizDeckDoc): Promise<void> {
  await putRecovery({ ...doc, docId: LAST_DOCID })
}

export async function lastSession(): Promise<Snapshot | null> {
  return getRecovery(LAST_DOCID)
}

export interface StartScreenApi {
  /** 当前文稿的页面尺寸：数据页画框按它缩放 */
  size(): { width: number; height: number }
  /** 生成结果落进编辑器（调用方负责闸门与 replaceDoc） */
  apply(doc: unknown, meta: WizardApplyMeta): boolean
  /** 打开服务端的一份课件；失败返回 false */
  openDeck(id: string): Promise<boolean>
  /** 恢复上一次会话的文稿 */
  continueLast(): Promise<boolean>
}

export async function showStartScreen(api: StartScreenApi): Promise<void> {
  const status = await serverStatus()
  const snap = await lastSession()

  const el = document.createElement('div')
  el.className = 'wd-start'
  el.innerHTML =
    `<aside class="wd-start-form">` +
      `<div class="wd-start-brand">${brandMarkSvg(26, 'wd-start-mark')}<strong>WizDeck</strong><span>${t('生成工作台')}</span></div>` +
      `<div class="wd-gen-host"></div>` +
      `<div class="wd-start-foot">` +
        `<button type="button" class="wd-start-enter"></button>` +
        `<span class="wd-start-entermeta"></span>` +
        `<button type="button" class="wd-start-decks">${t('我的课件')}</button>` +
      `</div>` +
    `</aside>` +
    `<main class="wd-start-hero">` +
      `<div class="wd-start-hero-card">` +
        `<h1>${t('我的课件')}</h1>` +
        `<p class="wd-start-lede">${t('生成的稿子都存在服务端：打开、继续改、导出原生 PowerPoint。')}</p>` +
        `<div class="wd-decklist" hidden></div>` +
      `</div>` +
    `</main>`

  document.body.appendChild(el)

  const enter = el.querySelector<HTMLButtonElement>('.wd-start-enter')!
  const meta = el.querySelector<HTMLElement>('.wd-start-entermeta')!
  if (snap) {
    enter.textContent = t('继续上次的文稿')
    meta.textContent = `${snap.title || t('未命名')} · ${new Date(snap.at).toLocaleString()}`
  } else {
    enter.textContent = t('不生成，直接进编辑器')
  }
  enter.addEventListener('click', () => {
    void (async () => {
      if (!snap) {
        el.remove()
        return
      }
      enter.disabled = true
      const ok = await api.continueLast()
      if (ok) el.remove()
      else {
        enter.disabled = false
        meta.textContent = t('上一次的文稿打不开了，已为你保留当前文稿')
      }
    })()
  })

  /* 服务端不可达：把原因摆出来，别让人对着禁用按钮猜。 */
  if (!status.ok) {
    const host = el.querySelector<HTMLElement>('.wd-gen-host')!
    host.innerHTML =
      `<div class="wd-start-offline">` +
        `<b>${t('连不上服务端')}</b>` +
        `<p>${escapeHtml(status.reason || '')}</p>` +
        `<code>npm start</code>` +
        `<p class="wd-start-offlinenote">${t('这个页面必须由 WizDeck 服务托管才能生成与导出；单文件 .wizdeck.html 仍然可以离线编辑。')}</p>` +
      `</div>`
  } else {
    const wizard = createWizard(
      {
        size: () => api.size(),
        apply: (doc, m) => {
          const ok = api.apply(doc, m)
          if (ok) el.remove()
          return ok
        },
        configureAi: async () => {
          const saved = await openAiSettingsDialog()
          return saved ? serverStatus(true) : null
        },
      },
      status,
    )
    el.querySelector<HTMLElement>('.wd-gen-host')!.appendChild(wizard.el)
  }

  /* 我的课件：只在服务端可用且真的读得到时显示列表。 */
  const list = el.querySelector<HTMLElement>('.wd-decklist')!
  if (!status.ok) {
    list.innerHTML = `<div class="wd-decklist-empty">${t('服务端不可用，暂时看不到课件列表。')}</div>`
  } else {
    void renderDecks(list, api, el)
  }

  /* 「我的课件」是一个小按钮：首屏留给「开始生成」，点它才展开课件详情。
     列表在 hero 里默认是隐藏的（.wd-decklist 带 hidden），这里负责开合。 */
  const decksBtn = el.querySelector<HTMLButtonElement>('.wd-start-decks')!
  if (decksBtn) {
    decksBtn.addEventListener('click', () => {
      const open = list.hasAttribute('hidden')
      if (open) list.removeAttribute('hidden')
      else list.setAttribute('hidden', '')
      decksBtn.classList.toggle('is-on', open)
      if (open) list.scrollIntoView({ block: 'nearest' })
    })
  }
}

async function renderDecks(host: HTMLElement, api: StartScreenApi, screen: HTMLElement) {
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
        if (ok) screen.remove()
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
