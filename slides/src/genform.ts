// SPDX-License-Identifier: MIT
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * 生成工作台的共用表单件：首屏（startscreen.ts）与 ⋯ 菜单里的对话框
 * （editor.ts openGenerateDialog）用同一份 AI 设置块与同一套主题预设，
 * 避免两处各写一遍后漂移。
 *
 * 密钥纪律和对话框时代一样：保存过的值用 `.value` 赋值进输入框，绝不拼进
 * innerHTML；「记住」只写 localStorage（pptxbridge.ts），永不进课件文件。
 */
import { t } from './i18n.ts'
import {
  clearAiSettings, getAiSettings, setAiSettings,
  type AiSettings,
} from './pptxbridge.ts'

/** 与桥侧 bridge/lib/generate.mjs THEMES 同名的三套预设。 */
export const GEN_THEMES = ['ink', 'dusk', 'paper'] as const
export type GenTheme = (typeof GEN_THEMES)[number]
export const GEN_THEME_LABEL: Record<GenTheme, string> = {
  ink: 'Ink blue',
  dusk: 'Dusk violet',
  paper: 'Paper ink',
}
/** 芯片上的三块色板，与桥侧预设的颜色一致（只作预览，不作真相）。 */
export const GEN_THEME_SWATCH: Record<GenTheme, [string, string, string]> = {
  ink: ['#0A111E', '#5B8CFF', '#6FE3C1'],
  dusk: ['#150F24', '#F0A35E', '#C0A8FF'],
  paper: ['#F7F2E8', '#C4472F', '#1F6F63'],
}

export const GEN_TONES = [
  'Professional, restrained, persuasive',
  'Conversational and light',
  'Rigorous and academic',
  'Uplifting and rallying',
] as const

export const GEN_LANGS = ['简体中文', '繁體中文', 'English', '日本語'] as const

/** AI 设置块的标记。showAi 为假时只有一行「使用桥的默认模型」。 */
export function aiBlockHtml(showAi: boolean): string {
  if (!showAi) {
    return `<div class="ed-genai-ok">${t('使用桥的默认模型')}: <b></b></div>`
  }
  return (
    `<div class="ed-genai">` +
    `<div class="ed-genai-h">${t('桥没有默认模型：填这三项，密钥只随本次请求发给本机桥')}</div>` +
    `<input class="ai-base" type="text" spellcheck="false" placeholder="${t('接口地址，例如 https://api.openai.com/v1')}">` +
    `<input class="ai-model" type="text" spellcheck="false" placeholder="${t('模型名，例如 gpt-4o-mini')}">` +
    `<input class="ai-key" type="password" autocomplete="new-password" placeholder="${t('API 密钥')}">` +
    `<label class="ed-genremember"><input type="checkbox" class="ai-remember"><span>${t('记住（存在这台浏览器里，不写进课件文件）')}</span></label>` +
    `</div>`
  )
}

/** 保存过的设置填进输入框（赋值，不插值）。返回是否填了。 */
export function fillAiBlock(root: ParentNode): boolean {
  const saved = getAiSettings()
  const base = root.querySelector<HTMLInputElement>('.ai-base')
  if (!saved || !base) return false
  base.value = saved.baseUrl
  const model = root.querySelector<HTMLInputElement>('.ai-model')
  const key = root.querySelector<HTMLInputElement>('.ai-key')
  const remember = root.querySelector<HTMLInputElement>('.ai-remember')
  if (model) model.value = saved.model
  if (key) key.value = saved.apiKey
  if (remember) remember.checked = true
  return true
}

/** 把桥的默认模型名写进那行只读说明（textContent，不插值）。 */
export function fillAiDefault(root: ParentNode, aiModel: string) {
  const b = root.querySelector<HTMLElement>('.ed-genai-ok b')
  if (b) b.textContent = aiModel || '?'
}

/**
 * 读 AI 设置块。showAi 为假时返回 ai: null（桥用自己的环境变量）。
 * 三项不全返回 error（成句中文，直接给用户看）。
 */
export function readAiBlock(root: ParentNode, showAi: boolean): { ai: AiSettings | null; error: string } {
  if (!showAi) return { ai: null, error: '' }
  const base = root.querySelector<HTMLInputElement>('.ai-base')
  const model = root.querySelector<HTMLInputElement>('.ai-model')
  const key = root.querySelector<HTMLInputElement>('.ai-key')
  const ai: AiSettings = {
    baseUrl: (base?.value || '').trim(),
    model: (model?.value || '').trim(),
    apiKey: (key?.value || '').trim(),
  }
  if (!ai.baseUrl || !ai.model || !ai.apiKey) {
    return { ai: null, error: t('接口地址、模型名和密钥三项都得填（或给桥配好环境变量后重启）') }
  }
  return { ai, error: '' }
}

/** 「记住」勾选框的落盘/清除。只在三项齐全时调用。 */
export function persistAiChoice(root: ParentNode, ai: AiSettings) {
  const remember = root.querySelector<HTMLInputElement>('.ai-remember')
  if (remember?.checked) setAiSettings(ai)
  else clearAiSettings()
}
