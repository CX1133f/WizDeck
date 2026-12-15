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
 * 配图（AI 生图）住在同一个框里，因为它的失败原因和模型一模一样：地址、密钥、
 * 模型名。区别只在上半段保存的是**文本模型**，下半段保存的是**图像后端**，
 * 由服务端注入进程环境后交给上游的 image_gen.py。
 *
 * 首屏的警告、编辑器 ⋯ 菜单、生成对话框都用这一个实现。
 */
import {
  clearAiSettings, getAiSettings, saveAiSettings, testAiConnection,
  clearImageSettings, getImageSettings, probeImageSettings, saveImageSettings,
  type AiSettingsState, type ImageSettingsInput, type ImageSettingsState,
} from './api.ts'
import { t } from './i18n.ts'

export interface AiSettingsOptions {
  /** 保存或清除成功后调用；调用方据此刷新 /health 与表单 */
  onSaved?: (state: AiSettingsState) => void | Promise<void>
  /** 配图配置被保存或清除后调用（模型配置没动，但能力面变了） */
  onImages?: (state: ImageSettingsState) => void | Promise<void>
}

const EMPTY: AiSettingsState = {
  configured: false,
  source: 'none',
  baseUrl: '',
  model: '',
  keySet: false,
  canConfigure: true,
}

const EMPTY_IMAGES: ImageSettingsState = {
  backend: '',
  label: '',
  configured: false,
  ready: false,
  source: 'none',
  keySet: false,
  reason: '',
  canConfigure: true,
  backends: [],
  savedBackend: '',
  savedBaseUrl: '',
  savedModel: '',
}

/**
 * 打开对话框。保存/清除后返回新的配置；取消返回 null。
 * 调用方仍然要 `serverStatus(true)` 才能拿到刷新后的 canGenerate。
 */
export async function openAiSettingsDialog(opts: AiSettingsOptions = {}): Promise<AiSettingsState | null> {
  let state = EMPTY
  let images = EMPTY_IMAGES
  let loadError = ''
  try {
    /* 配图读不到不该挡住模型配置这个框：那是一段独立的能力，失败就按未配置画。 */
    const [ai, img] = await Promise.all([getAiSettings(), getImageSettings().catch(() => EMPTY_IMAGES)])
    state = ai
    images = img
  } catch (e) {
    loadError = (e as Error).message || String(e)
  }

  const dlg = document.createElement('dialog')
  dlg.className = 'ed-aisettings'
  dlg.innerHTML =
    `<form class="ed-aisettings-form" autocomplete="off">` +
      /* 标题行右侧的 ✕：与「快捷键与提示」同一套（Esc / 点遮罩本来就能关，
         但鼠标用户找的是这个角标）。 */
      `<div class="ed-aisettings-head">` +
        `<h2>${escapeHtml(t('模型配置'))}</h2>` +
        `<button type="button" class="ed-aisettings-close" aria-label="${escapeHtml(t('关闭'))}">✕</button>` +
      `</div>` +
      `<p class="ed-aisettings-lede">${escapeHtml(t('配置一个 OpenAI 兼容的模型服务。密钥只发送给这台服务端，保存后不会再显示。'))}</p>` +
      /* 模型与配图各自成卡：按钮跟在**自己那件事**的末尾，不是悬在两段的中间。
         两张卡住在 .ed-aisettings-body 里 —— 标题固定、内容区细滚动条，
         与「快捷键与提示」面板同一套（scripts 的截图回归认这个形状）。 */
      `<div class="ed-aisettings-body">` +
      `<section class="ed-aicfg">` +
      `<div class="ed-aisettings-state"></div>` +
      /* 两组「模型名 / 服务地址 / API Key」各自成套：主模型一组，逐页一组。
         逐页三项都留空 = 整步沿用主模型；换厂商就三项一起填。 */
      `<div class="ed-aisub">` +
        `<b class="ed-aisub-h">${escapeHtml(t('主模型'))}</b>` +
        `<label>${escapeHtml(t('模型名'))}` +
          `<input class="ai-model" type="text" spellcheck="false" placeholder="gpt-4o-mini">` +
        `</label>` +
        `<label>${escapeHtml(t('服务地址'))}` +
          `<input class="ai-base" type="text" inputmode="url" spellcheck="false" placeholder="https://api.openai.com/v1">` +
          `<span class="ed-aisettings-hint">${escapeHtml(t('填到 /v1 为止；本机 Ollama / LM Studio 可用 http://127.0.0.1:…'))}</span>` +
        `</label>` +
        `<label>API Key` +
          `<input class="ai-key" type="password" autocomplete="new-password" spellcheck="false">` +
          `<span class="ed-aisettings-hint ai-keyhint"></span>` +
        `</label>` +
      `</div>` +
      `<div class="ed-aisub">` +
        `<b class="ed-aisub-h">${escapeHtml(t('逐页模型（可留空）'))}</b>` +
        `<span class="ed-aisub-note">${escapeHtml(t('只有「逐页画版面」这一步用它；留空就用主模型。画版面是整条链最慢的一段，换个解码更快的模型能快好几倍；来自另一家厂商时，下面三项一起填。'))}</span>` +
        `<label>${escapeHtml(t('模型名'))}` +
          `<input class="ai-design-model" type="text" spellcheck="false">` +
        `</label>` +
        `<label>${escapeHtml(t('服务地址'))}` +
          `<input class="ai-design-base" type="text" inputmode="url" spellcheck="false" placeholder="${escapeHtml(t('留空沿用主模型地址'))}">` +
          `<span class="ed-aisettings-hint">${escapeHtml(t('与主模型同厂商就留空；换厂商填它的 /v1 地址。'))}</span>` +
        `</label>` +
        `<label>API Key` +
          `<input class="ai-design-key" type="password" autocomplete="new-password" spellcheck="false">` +
          `<span class="ed-aisettings-hint ai-design-keyhint"></span>` +
        `</label>` +
      `</div>` +
      `<div class="ed-aisettings-msg" role="status" aria-live="polite"></div>` +
      `<div class="ed-aisettings-actions">` +
        `<button type="button" class="ai-clear">${escapeHtml(t('清除网页配置'))}</button>` +
        `<span class="spacer"></span>` +
        `<button type="button" class="ai-cancel">${escapeHtml(t('取消'))}</button>` +
        `<button type="button" class="ai-test">${escapeHtml(t('测试连接'))}</button>` +
        `<button type="submit" class="ai-save ed-primary">${escapeHtml(t('保存'))}</button>` +
      `</div>` +
      `</section>` +
      `<fieldset class="ed-imgcfg">` +
        `<legend>${escapeHtml(t('配图（AI 生图）'))}</legend>` +
        `<div class="ed-aisettings-state img-state"></div>` +
        `<label>${escapeHtml(t('图像后端'))}` +
          `<select class="img-backend"></select>` +
        `</label>` +
        `<label>${escapeHtml(t('图像服务地址'))}` +
          `<input class="img-base" type="text" inputmode="url" spellcheck="false">` +
          `<span class="ed-aisettings-hint">${escapeHtml(t('留空用这个后端的默认地址。'))}</span>` +
        `</label>` +
        `<label>${escapeHtml(t('图像模型'))}` +
          `<input class="img-model" type="text" spellcheck="false">` +
          `<span class="ed-aisettings-hint img-modelhint">${escapeHtml(t('留空用后端默认模型。'))}</span>` +
        `</label>` +
        `<label>${escapeHtml(t('图像服务密钥'))}` +
          `<input class="img-key" type="password" autocomplete="new-password" spellcheck="false">` +
          `<span class="ed-aisettings-hint img-keyhint"></span>` +
        `</label>` +
        `<div class="ed-aisettings-msg img-msg" role="status" aria-live="polite"></div>` +
        `<div class="ed-aisettings-actions">` +
          `<button type="button" class="img-clear">${escapeHtml(t('清除配图配置'))}</button>` +
          `<span class="spacer"></span>` +
          `<button type="button" class="img-probe">${escapeHtml(t('只测密钥（不生成图）'))}</button>` +
          `<button type="button" class="img-save">${escapeHtml(t('保存配图'))}</button>` +
        `</div>` +
      `</fieldset>` +
      `</div>` +
    `</form>`
  document.body.appendChild(dlg)

  const form = dlg.querySelector<HTMLFormElement>('.ed-aisettings-form')!
  const base = dlg.querySelector<HTMLInputElement>('.ai-base')!
  const model = dlg.querySelector<HTMLInputElement>('.ai-model')!
  const designModel = dlg.querySelector<HTMLInputElement>('.ai-design-model')!
  const designBase = dlg.querySelector<HTMLInputElement>('.ai-design-base')!
  const designKey = dlg.querySelector<HTMLInputElement>('.ai-design-key')!
  const designKeyHint = dlg.querySelector<HTMLElement>('.ai-design-keyhint')!
  const key = dlg.querySelector<HTMLInputElement>('.ai-key')!
  const keyHint = dlg.querySelector<HTMLElement>('.ai-keyhint')!
  const status = dlg.querySelector<HTMLElement>('.ed-aisettings-state')!
  const msg = dlg.querySelector<HTMLElement>('.ed-aisettings-msg')!
  const clearBtn = dlg.querySelector<HTMLButtonElement>('.ai-clear')!
  const cancel = dlg.querySelector<HTMLButtonElement>('.ai-cancel')!
  const testBtn = dlg.querySelector<HTMLButtonElement>('.ai-test')!
  const saveBtn = dlg.querySelector<HTMLButtonElement>('.ai-save')!
  const imgState = dlg.querySelector<HTMLElement>('.img-state')!
  const imgBackend = dlg.querySelector<HTMLSelectElement>('.img-backend')!
  const imgBase = dlg.querySelector<HTMLInputElement>('.img-base')!
  const imgModel = dlg.querySelector<HTMLInputElement>('.img-model')!
  const imgModelHint = dlg.querySelector<HTMLElement>('.img-modelhint')!
  const imgKey = dlg.querySelector<HTMLInputElement>('.img-key')!
  const imgKeyHint = dlg.querySelector<HTMLElement>('.img-keyhint')!
  const imgMsg = dlg.querySelector<HTMLElement>('.img-msg')!
  const imgClearBtn = dlg.querySelector<HTMLButtonElement>('.img-clear')!
  const imgProbeBtn = dlg.querySelector<HTMLButtonElement>('.img-probe')!
  const imgSaveBtn = dlg.querySelector<HTMLButtonElement>('.img-save')!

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

  const setBusy = (on: boolean, label = '', which: 'ai' | 'img' = 'ai') => {
    busy = on
    /* 模型与配图共用一把锁：一边正在写时另一边也按下去，免得两个 PUT 抢同一份
       进程环境。 */
    for (const el of [saveBtn, testBtn, cancel, clearBtn, imgSaveBtn, imgProbeBtn, imgClearBtn]) {
      el.disabled = on
    }
    saveBtn.textContent = on && which === 'ai' ? (label || t('处理中…')) : t('保存')
    imgSaveBtn.textContent = on && which === 'img' ? (label || t('处理中…')) : t('保存配图')
  }

  const setImgMsg = (text: string, kind: '' | 'ok' | 'err' = '') => {
    imgMsg.textContent = text
    imgMsg.className = `ed-aisettings-msg img-msg${kind ? ` is-${kind}` : ''}`
  }

  const sourceText = (s: AiSettingsState): string => {
    const design = s.designModel ? ` · ${t('逐页用')} ${s.designModel}` : ''
    if (s.source === 'host') return t('当前：宿主注入的模型（网页不可改）')
    if (s.source === 'web') {
      const when = s.updatedAt ? ` · ${new Date(s.updatedAt).toLocaleString()}` : ''
      return `${t('当前：网页保存的配置')}${s.model ? ` · ${s.model}` : ''}${design}${when}`
    }
    if (s.source === 'env') return `${t('当前：服务端环境变量')}${s.model ? ` · ${s.model}` : ''}${design}`
    return t('当前：未配置模型')
  }

  const paint = () => {
    status.textContent = sourceText(state)
    status.classList.toggle('is-warn', !state.configured)
    base.value = state.baseUrl || ''
    model.value = state.model || ''
    designModel.value = state.designModel || ''
    designBase.value = state.designBaseUrl || ''
    designKey.value = ''
    designKey.placeholder = state.designKeySet ? t('已保存，留空则不修改') : t('留空复用主模型密钥')
    designKeyHint.textContent = state.designKeySet
      ? t('服务端已保存逐页密钥；只有要换掉它时才需要填写。')
      : t('留空 = 沿用主模型的密钥；换了厂商就要填它自己的密钥。')
    key.value = ''
    key.placeholder = state.keySet ? t('已保存，留空则不修改') : t('sk-…')
    keyHint.textContent = state.keySet
      ? t('服务端已保存一把密钥；只有要换掉它时才需要填写。')
      : t('密钥不会写进浏览器存储；保存后只保留在服务端。')
    clearBtn.style.display = state.source === 'web' ? '' : 'none'
    const locked = !state.canConfigure
    for (const el of [base, model, designModel, designBase, designKey, key, saveBtn, testBtn, clearBtn]) {
      ;(el as HTMLInputElement | HTMLButtonElement).disabled = locked || busy
    }
    if (locked) {
      setMsg(state.lockedReason || t('网页不能修改模型配置'), 'err')
    }
  }

  const read = () => ({
    baseUrl: base.value.trim(),
    model: model.value.trim(),
    /* 逐页模型：空串就是「用主模型」（服务端据此清掉已保存的那一份）。
       逐页地址与密钥：空串 = 沿用主模型的对应值。 */
    designModel: designModel.value.trim(),
    designBaseUrl: designBase.value.trim(),
    designApiKey: designKey.value.trim(),
    apiKey: key.value.trim(),
  })

  /* ── 配图那一半 ───────────────────────────────────────────────────────── */
  const backendSpec = (name: string) => images.backends.find((b) => b.name === name) || null

  /** 服务端「现在生效的那一份」有没有 key —— 换了后端就得重填，别替用户猜。 */
  const keyKnownFor = (name: string) => images.keySet && images.backend === name

  const paintImages = () => {
    imgState.textContent = images.source === 'web'
      ? `${t('当前：网页保存的配图配置')}${images.label ? ` · ${images.label}` : ''}`
      : images.source === 'env'
        ? `${t('当前：服务端环境变量')}${images.label ? ` · ${images.label}` : ''}`
        : t('当前：未配置配图（生成时会自动跳过 AI 配图）')
    imgState.classList.toggle('is-warn', !images.ready)
    const chosen = imgBackend.value || images.backend
    imgBackend.innerHTML = ['', ...images.backends.map((b) => b.name)]
      .map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name === '' ? t('（不设置）') : (backendSpec(name)?.label || name))}</option>`)
      .join('')
    imgBackend.value = chosen
    const spec = backendSpec(imgBackend.value)
    /* 已保存的地址与模型只属于**保存时那一家**：切到另一家就得留空，让它去用
       自己的默认值 —— 把 DashScope 的地址带给智谱只会换来一句看不懂的报错。 */
    const sameBackend = imgBackend.value === images.savedBackend
    imgBase.value = sameBackend ? (images.savedBaseUrl || '') : ''
    imgBase.placeholder = spec?.defaultBaseUrl || t('https://…')
    imgModel.value = sameBackend ? (images.savedModel || '') : ''
    imgModel.placeholder = spec?.defaultModel || t('后端默认模型')
    /* 这一档只认哪些模型 —— 白名单来自上游（服务端给的），前端不写死。
       写错了在这里就能看见，不必等保存后才被上游当场拒。 */
    const allowed = spec?.supportedModels || []
    imgModelHint.textContent = allowed.length
      ? t('这一档只支持：{models}（其它模型上游会拒）', { models: allowed.join(' / ') })
      : t('留空用后端默认模型。')
    imgKey.value = ''
    imgKey.placeholder = keyKnownFor(imgBackend.value) ? t('已保存，留空则不修改') : t('sk-…')
    imgKeyHint.textContent = keyKnownFor(imgBackend.value)
      ? t('服务端已为这一家存好密钥；只有要换掉它时才需要填写。')
      : t('密钥只发给这台服务端，保存后不再显示。')
    imgClearBtn.style.display = images.source === 'web' ? '' : 'none'
    const locked = !images.canConfigure
    for (const el of [imgBackend, imgBase, imgModel, imgKey, imgSaveBtn, imgProbeBtn, imgClearBtn]) {
      (el as HTMLInputElement | HTMLButtonElement | HTMLSelectElement).disabled = locked || busy
    }
    /* 没有免生成探针的后端，就别给一个点了只会报错的按钮。 */
    if (!(spec && spec.probe)) imgProbeBtn.disabled = true
    if (locked) setImgMsg(images.lockedReason || t('网页不能修改配图配置'), 'err')
  }

  const readImages = (): ImageSettingsInput => ({
    backend: imgBackend.value,
    baseUrl: imgBase.value.trim(),
    model: imgModel.value.trim(),
    apiKey: imgKey.value.trim(),
  })

  const validateImages = (): string => {
    if (!imgBackend.value) return t('请选择一个配图后端')
    if (!imgKey.value.trim() && !keyKnownFor(imgBackend.value)) {
      const envName = backendSpec(imgBackend.value)?.keyEnv || ''
      return envName ? t('请填写图像服务密钥（{env}）', { env: envName }) : t('请填写图像服务密钥')
    }
    /* 模型名先在这里过一遍：视频模型生成不出静态图，白名单外的模型上游会当场拒。
       在保存前拦一次，比画完整稿才发现省事得多。 */
    const modelName = imgModel.value.trim()
    if (modelName && /(^|[-_.])video([-_.]|$)/i.test(modelName)) {
      return t('「{model}」是视频模型，生成不出静态图，请换一个图片模型。', { model: modelName })
    }
    const allowed = backendSpec(imgBackend.value)?.supportedModels || []
    if (modelName && allowed.length && !allowed.includes(modelName)) {
      return t('这一档只支持：{models}', { models: allowed.join(' / ') })
    }
    return ''
  }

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
        const designNote = r.design ? ` · ${t('逐页模型')} ${r.design.model} ${r.design.ms} ms` : ''
        setMsg(t('连接成功：{model} · {ms} ms', { model: r.model || input.model, ms: String(r.ms) }) + designNote, 'ok')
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

  /* 后端一换，占位符与「密钥已保存」这句话都要跟着换 —— 换家就得重填。 */
  imgBackend.addEventListener('change', () => { setImgMsg(''); paintImages() })

  imgSaveBtn.addEventListener('click', () => {
    if (busy || !images.canConfigure) return
    const bad = validateImages()
    if (bad) { setImgMsg(bad, 'err'); return }
    setImgMsg('')
    setBusy(true, t('保存中…'), 'img')
    void (async () => {
      try {
        images = await saveImageSettings(readImages())
        setImgMsg(t('配图配置已保存：{label}', { label: images.label || images.backend }), 'ok')
        try { await opts.onImages?.(images) } catch { /* 回调失败不挡保存 */ }
      } catch (err) {
        setImgMsg((err as Error).message || String(err), 'err')
      } finally {
        setBusy(false, '', 'img')
        paintImages()
      }
    })()
  })

  /* 探针不发提示词，只问一句「这把 key 认不认」—— 一次图都不生成。 */
  imgProbeBtn.addEventListener('click', () => {
    if (busy || !images.canConfigure) return
    const bad = validateImages()
    if (bad) { setImgMsg(bad, 'err'); return }
    setImgMsg('')
    setBusy(true, t('测试中…'), 'img')
    void (async () => {
      try {
        const r = await probeImageSettings(readImages())
        setImgMsg(t('密钥可用：{ms} ms（这一次没有生成图）', { ms: String(r.ms) }), 'ok')
      } catch (err) {
        setImgMsg((err as Error).message || String(err), 'err')
      } finally {
        setBusy(false, '', 'img')
        paintImages()
      }
    })()
  })

  imgClearBtn.addEventListener('click', () => {
    if (busy || !images.canConfigure) return
    if (!window.confirm(t('清除网页保存的配图配置？之后会回到服务端环境变量（如果设置了）。'))) return
    setImgMsg('')
    setBusy(true, t('清除中…'), 'img')
    void (async () => {
      try {
        images = await clearImageSettings()
        try { await opts.onImages?.(images) } catch { /* 回调失败不挡清除 */ }
      } catch (err) {
        setImgMsg((err as Error).message || String(err), 'err')
      } finally {
        setBusy(false, '', 'img')
        paintImages()
      }
    })()
  })

  cancel.addEventListener('click', () => finish(null))
  dlg.querySelector<HTMLButtonElement>('.ed-aisettings-close')!.addEventListener('click', () => finish(null))
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(null) })
  dlg.addEventListener('click', (e) => { if (e.target === dlg) finish(null) })

  for (const el of [base, model, designModel, designBase, designKey, key]) {
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        saveBtn.click()
      }
    })
  }

  /* 配图那三个框里按回车存的是**配图**，不是上半段的模型配置。 */
  for (const el of [imgBase, imgModel, imgKey]) {
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        imgSaveBtn.click()
      }
    })
  }

  paint()
  paintImages()
  if (loadError) setMsg(t('读取当前配置失败：{msg}', { msg: loadError }), 'err')
  dlg.showModal()
  model.focus()
  return donePromise
}

function escapeHtml(s: string): string {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
