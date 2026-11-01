// SPDX-License-Identifier: MIT
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * 模型配置对话框。
 *
 * 为什么现在又有「网页配置」：环境变量适合部署，不适合一个刚 clone 下来的人。
 * 但这个框不是把密钥交给页面保存：密钥只在「保存」这一下随同源 PUT 发给服务
 * 端，之后由服务端的 ai-settings.json 持有；GET 只回 keySet，重新打开对话框时
 * 密码框永远是空的。页面没有 localStorage 副本，XSS 也偷不走一把长期密钥。
 *
 * 首屏的警告、编辑器 ⋯ 菜单、生成对话框都用这一个实现。
 */
import {
  clearAiSettings, getAiSettings, saveAiSettings, testAiConnection,
  type AiSettingsState,
} from './api.ts'
import { t } from './i18n.ts'

export interface AiSettingsOptions {
  /** 保存或清除成功后调用；调用方据此刷新 /health 与表单 */
  onSaved?: (state: AiSettingsState) => void | Promise<void>
}

const EMPTY: AiSettingsState = {
  configured: false,
  source: 'none',
  baseUrl: '',
  model: '',
  keySet: false,
  canConfigure: true,
}

/**
 * 打开对话框。保存/清除后返回新的配置；取消返回 null。
 * 调用方仍然要 `serverStatus(true)` 才能拿到刷新后的 canGenerate。
 */
export async function openAiSettingsDialog(opts: AiSettingsOptions = {}): Promise<AiSettingsState | null> {
  let state = EMPTY
  let loadError = ''
  try {
    state = await getAiSettings()
  } catch (e) {
    loadError = (e as Error).message || String(e)
  }

  const dlg = document.createElement('dialog')
  dlg.className = 'ed-aisettings'
  dlg.innerHTML =
    `<form class="ed-aisettings-form" autocomplete="off">` +
      `<h2>${escapeHtml(t('模型配置'))}</h2>` +
      `<p class="ed-aisettings-lede">${escapeHtml(t('配置一个 OpenAI 兼容的模型服务。密钥只发送给这台服务端，保存后不会再显示。'))}</p>` +
      `<div class="ed-aisettings-state"></div>` +
      `<label>${escapeHtml(t('服务地址'))}` +
        `<input class="ai-base" type="text" inputmode="url" spellcheck="false" placeholder="https://api.openai.com/v1">` +
        `<span class="ed-aisettings-hint">${escapeHtml(t('填到 /v1 为止；本机 Ollama / LM Studio 可用 http://127.0.0.1:…'))}</span>` +
      `</label>` +
      `<label>${escapeHtml(t('模型名'))}` +
        `<input class="ai-model" type="text" spellcheck="false" placeholder="gpt-4o-mini">` +
      `</label>` +
      `<label>${escapeHtml(t('API Key'))}` +
        `<input class="ai-key" type="password" autocomplete="new-password" spellcheck="false">` +
        `<span class="ed-aisettings-hint ai-keyhint"></span>` +
      `</label>` +
      `<div class="ed-aisettings-msg" role="status" aria-live="polite"></div>` +
      `<div class="ed-aisettings-actions">` +
        `<button type="button" class="ai-clear">${escapeHtml(t('清除网页配置'))}</button>` +
        `<span class="spacer"></span>` +
        `<button type="button" class="ai-cancel">${escapeHtml(t('取消'))}</button>` +
        `<button type="button" class="ai-test">${escapeHtml(t('测试连接'))}</button>` +
        `<button type="submit" class="ai-save ed-primary">${escapeHtml(t('保存'))}</button>` +
      `</div>` +
    `</form>`
  document.body.appendChild(dlg)

  const form = dlg.querySelector<HTMLFormElement>('.ed-aisettings-form')!
  const base = dlg.querySelector<HTMLInputElement>('.ai-base')!
  const model = dlg.querySelector<HTMLInputElement>('.ai-model')!
  const key = dlg.querySelector<HTMLInputElement>('.ai-key')!
  const keyHint = dlg.querySelector<HTMLElement>('.ai-keyhint')!
  const status = dlg.querySelector<HTMLElement>('.ed-aisettings-state')!
  const msg = dlg.querySelector<HTMLElement>('.ed-aisettings-msg')!
  const clearBtn = dlg.querySelector<HTMLButtonElement>('.ai-clear')!
  const cancel = dlg.querySelector<HTMLButtonElement>('.ai-cancel')!
  const testBtn = dlg.querySelector<HTMLButtonElement>('.ai-test')!
  const saveBtn = dlg.querySelector<HTMLButtonElement>('.ai-save')!

  let done = false
  let result: AiSettingsState | null = null
  let busy = false
  let settle: ((value: AiSettingsState | null) => void) | null = null
  const donePromise = new Promise<AiSettingsState | null>((resolve) => { settle = resolve })

  const finish = (next: AiSettingsState | null) => {
    if (done) return
    done = true
    result = next
    dlg.close()
    dlg.remove()
    settle?.(result)
    settle = null
  }

  const setMsg = (text: string, kind: '' | 'ok' | 'err' = '') => {
    msg.textContent = text
    msg.className = `ed-aisettings-msg${kind ? ` is-${kind}` : ''}`
  }

  const setBusy = (on: boolean, label = '') => {
    busy = on
    saveBtn.disabled = on
    testBtn.disabled = on
    cancel.disabled = on
    clearBtn.disabled = on
    if (on) {
      saveBtn.textContent = label || t('处理中…')
    } else {
      saveBtn.textContent = t('保存')
    }
  }

  const sourceText = (s: AiSettingsState): string => {
    if (s.source === 'host') return t('当前：宿主注入的模型（网页不可改）')
    if (s.source === 'web') {
      const when = s.updatedAt ? ` · ${new Date(s.updatedAt).toLocaleString()}` : ''
      return `${t('当前：网页保存的配置')}${s.model ? ` · ${s.model}` : ''}${when}`
    }
    if (s.source === 'env') return `${t('当前：服务端环境变量')}${s.model ? ` · ${s.model}` : ''}`
    return t('当前：未配置模型')
  }

  const paint = () => {
    status.textContent = sourceText(state)
    status.classList.toggle('is-warn', !state.configured)
    base.value = state.baseUrl || ''
    model.value = state.model || ''
    key.value = ''
    key.placeholder = state.keySet ? t('已保存，留空则不修改') : t('sk-…')
    keyHint.textContent = state.keySet
      ? t('服务端已保存一把密钥；只有要换掉它时才需要填写。')
      : t('密钥不会写进浏览器存储；保存后只保留在服务端。')
    clearBtn.style.display = state.source === 'web' ? '' : 'none'
    const locked = !state.canConfigure
    for (const el of [base, model, key, saveBtn, testBtn, clearBtn]) {
      ;(el as HTMLInputElement | HTMLButtonElement).disabled = locked || busy
    }
    if (locked) {
      setMsg(state.lockedReason || t('网页不能修改模型配置'), 'err')
    }
  }

  const read = () => ({
    baseUrl: base.value.trim(),
    model: model.value.trim(),
    apiKey: key.value.trim(),
  })

  const validate = (input: ReturnType<typeof read>): string => {
    if (!input.baseUrl) return t('请填写服务地址')
    if (!input.model) return t('请填写模型名')
    if (!input.apiKey && !state.keySet) return t('请填写 API Key')
    return ''
  }

  const closeWith = async (next: AiSettingsState) => {
    state = next
    try { await opts.onSaved?.(next) } catch { /* 回调失败不挡关闭 */ }
    finish(next)
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault()
    if (busy || !state.canConfigure) return
    const input = read()
    const bad = validate(input)
    if (bad) { setMsg(bad, 'err'); return }
    setMsg('')
    setBusy(true, t('保存中…'))
    void (async () => {
      try {
        const next = await saveAiSettings(input)
        await closeWith(next)
      } catch (err) {
        setMsg((err as Error).message || String(err), 'err')
        setBusy(false)
        paint()
      }
    })()
  })

  testBtn.addEventListener('click', () => {
    if (busy || !state.canConfigure) return
    const input = read()
    const bad = validate(input)
    if (bad) { setMsg(bad, 'err'); return }
    setMsg('')
    setBusy(true, t('测试中…'))
    void (async () => {
      try {
        const r = await testAiConnection(input)
        setMsg(t('连接成功：{model} · {ms} ms', { model: r.model || input.model, ms: String(r.ms) }), 'ok')
      } catch (err) {
        setMsg((err as Error).message || String(err), 'err')
      } finally {
        setBusy(false)
      }
    })()
  })

  clearBtn.addEventListener('click', () => {
    if (busy || !state.canConfigure) return
    if (!window.confirm(t('清除网页保存的模型配置？之后会回到服务端环境变量（如果设置了）。'))) return
    setMsg('')
    setBusy(true, t('清除中…'))
    void (async () => {
      try {
        const next = await clearAiSettings()
        await closeWith(next)
      } catch (err) {
        setMsg((err as Error).message || String(err), 'err')
        setBusy(false)
        paint()
      }
    })()
  })

  cancel.addEventListener('click', () => finish(null))
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(null) })
  dlg.addEventListener('click', (e) => { if (e.target === dlg) finish(null) })

  for (const el of [base, model, key]) {
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        saveBtn.click()
      }
    })
  }

  paint()
  if (loadError) setMsg(t('读取当前配置失败：{msg}', { msg: loadError }), 'err')
  dlg.showModal()
  base.focus()
  return donePromise
}

function escapeHtml(s: string): string {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
