// SPDX-License-Identifier: MIT
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * 生成工作台首屏：每次启动都先见这一屏（主题 → 生成 → 进编辑器），
 * 本机有上一次的文稿时多一个「继续上次的文稿」。
 *
 * 为什么是覆盖层而不是另一条启动路径：启动闸门（加密文件、只读放映、
 * 宿主嵌入）已经决定了 bootWith 的形态，首屏只是在编辑器挂载完之后盖上去的
 * 一层 UI，闸门说不能编辑的文档（readonly / 放映副本）根本不会调用这里。
 *
 * 「上一次的文稿」存在内核的崩溃恢复库里（kernel/src/autosave.ts），用一个
 * 合成 docId 作键：那份代码已经处理了 IndexedDB 缺失、宿主拒收、30 天清理，
 * 而恢复横幅查的是当前文档自己的 docId，两边不会互相看见。
 */
import { t } from './i18n.ts'
import { getRecovery, putRecovery, type Snapshot } from './autosave.ts'
import {
  aiBlockHtml, fillAiBlock, fillAiDefault, readAiBlock, persistAiChoice,
  GEN_THEMES, GEN_THEME_LABEL, GEN_THEME_SWATCH, GEN_TONES, GEN_LANGS,
  type GenTheme,
} from './genform.ts'
import { probeBridge, type GenerateRequest } from './pptxbridge.ts'
import type { WizDeckDoc } from './model.ts'
import { brandMarkSvg } from './brand.ts'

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
  /** 生成并落进编辑器；失败调 onFail（成句中文）并返回 false */
  generate(req: GenerateRequest, onFail: (msg: string) => void): Promise<boolean>
  /** 把上一次的文稿落进编辑器；没有或不可用返回 false */
  continueLast(): Promise<boolean>
}

const SAMPLES = [
  'A product methodology for the AI era',
  'New-energy vehicles going overseas',
  '2026 technology trends',
]

export async function showStartScreen(api: StartScreenApi): Promise<void> {
  const status = await probeBridge()
  const showAi = !status.aiDefault
  const snap = await lastSession()

  const el = document.createElement('div')
  el.className = 'wd-start'
  el.innerHTML =
    `<aside class="wd-start-form">` +
      `<div class="wd-start-brand">${brandMarkSvg(26, 'wd-start-mark')}<strong>WizDeck</strong><span>${t('Generation workbench')}</span></div>` +
      `<label>${t('Presentation topic')}<textarea class="gen-topic" rows="3" placeholder="${t('例如：6 以内的乘法口诀')}"></textarea></label>` +
      `<div class="wd-start-row">` +
        `<label>${t('Audience')}<input class="gen-audience" type="text" placeholder="${t('Students')}"></label>` +
        `<label>${t('Pages')}<input class="gen-pages" type="number" min="3" max="30" value="9"></label>` +
      `</div>` +
      `<div class="wd-start-row">` +
        `<label>${t('Tone')}<select class="gen-tone">${GEN_TONES.map((x) => `<option>${t(x)}</option>`).join('')}</select></label>` +
        `<label>${t('Language')}<select class="gen-lang">${GEN_LANGS.map((x) => `<option>${x}</option>`).join('')}</select></label>` +
      `</div>` +
      `<div class="wd-start-themelabel">${t('Theme style')}</div>` +
      `<div class="wd-start-themes">${GEN_THEMES.map((id, i) => themeChip(id, i === 0)).join('')}</div>` +
      `<div class="wd-start-ailabel">${t('Model settings')}<span class="wd-start-aistate"></span></div>` +
      aiBlockHtml(showAi) +
      `<div class="ed-generr"></div>` +
      `<button class="wd-start-go">${t('Generate presentation')}</button>` +
      `<button class="wd-start-enter"></button>` +
    `</aside>` +
    `<main class="wd-start-hero">` +
      `<div class="wd-start-hero-card">` +
        `<h1>${t('Start from a topic')}</h1>` +
        `<p>${t('The model writes the outline and the data pages; the engine lays them out as an editable deck — real tables, real charts, exported as native PowerPoint objects.')}</p>` +
        `<div class="wd-start-samples">${SAMPLES.map((s) => `<button type="button">${t(s)}</button>`).join('')}</div>` +
      `</div>` +
    `</main>`

  document.body.appendChild(el)
  fillAiDefault(el, status.aiModel || '')
  fillAiBlock(el)
  const state = el.querySelector<HTMLElement>('.wd-start-aistate')!
  state.textContent = showAi ? '' : `· ${t('使用桥的默认模型')}`

  const topic = el.querySelector<HTMLTextAreaElement>('.gen-topic')!
  const audience = el.querySelector<HTMLInputElement>('.gen-audience')!
  const pages = el.querySelector<HTMLInputElement>('.gen-pages')!
  const tone = el.querySelector<HTMLSelectElement>('.gen-tone')!
  const lang = el.querySelector<HTMLSelectElement>('.gen-lang')!
  const err = el.querySelector<HTMLElement>('.ed-generr')!
  const go = el.querySelector<HTMLButtonElement>('.wd-start-go')!
  const enter = el.querySelector<HTMLButtonElement>('.wd-start-enter')!

  let theme: GenTheme = 'ink'
  el.querySelectorAll<HTMLButtonElement>('.wd-start-themes button').forEach((chip) => {
    chip.addEventListener('click', () => {
      theme = chip.dataset.theme as GenTheme
      el.querySelectorAll('.wd-start-themes button').forEach((c) => c.classList.toggle('is-active', c === chip))
    })
  })
  el.querySelectorAll<HTMLButtonElement>('.wd-start-samples button').forEach((chip) => {
    chip.addEventListener('click', () => {
      topic.value = chip.textContent || ''
      topic.focus()
    })
  })

  const close = () => el.remove()

  if (snap) {
    enter.textContent = t('Continue where you left off')
    const meta = document.createElement('span')
    meta.className = 'wd-start-entermeta'
    meta.textContent = `${snap.title || t('Untitled')} · ${new Date(snap.at).toLocaleString()}`
    enter.appendChild(meta)
  } else {
    enter.textContent = t('Enter the editor without generating')
  }
  enter.addEventListener('click', () => {
    void (async () => {
      if (!snap) { close(); return }
      enter.disabled = true
      const ok = await api.continueLast()
      if (ok) close()
      else {
        enter.disabled = false
        err.textContent = t('上一次的文稿打不开了，已为你保留当前文稿')
      }
    })()
  })

  go.addEventListener('click', () => {
    const subject = topic.value.trim()
    if (!subject) {
      err.textContent = t('请先写一个主题')
      topic.focus()
      return
    }
    const ai = readAiBlock(el, showAi)
    if (ai.error) {
      err.textContent = ai.error
      return
    }
    if (ai.ai) persistAiChoice(el, ai.ai)
    err.textContent = ''
    /* No spinner: the button says what is happening and cannot be pressed twice. */
    go.disabled = true
    enter.disabled = true
    go.textContent = t('Generating…')
    void (async () => {
      const ok = await api.generate({
        topic: subject,
        pages: Number(pages.value) || 9,
        brief: '',
        audience: audience.value.trim(),
        tone: tone.value,
        language: lang.value,
        theme,
        size: api.size(),
        ai: ai.ai,
      }, (msg) => {
        go.disabled = false
        enter.disabled = false
        go.textContent = t('Generate presentation')
        err.textContent = msg
      })
      if (ok) close()
    })()
  })

  topic.focus()
}

function themeChip(id: GenTheme, active: boolean): string {
  const [bg, a1, a2] = GEN_THEME_SWATCH[id]
  return (
    `<button type="button" data-theme="${id}" class="${active ? 'is-active' : ''}" title="${t(GEN_THEME_LABEL[id])}">` +
    `<span class="wd-start-swatch"><i style="background:${bg}"></i><i style="background:${a1}"></i><i style="background:${a2}"></i></span>` +
    `<span class="wd-start-themename">${t(GEN_THEME_LABEL[id])}</span>` +
    `</button>`
  )
}
