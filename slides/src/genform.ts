// SPDX-License-Identifier: MIT
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * 生成工作台的共用常量：主题预设、语气、语言。
 *
 * 为什么这里不再有「模型设置」：改造前密钥是从界面填、随请求发给本机桥的。
 * 现在前端与后端分开部署，密钥属于**服务端**（环境变量或宿主注入的 provider），
 * 页面从头到尾没见过它 —— 也就没有可以在 localStorage 里泄漏的副本。
 * 后端没配模型时，`/api/v1/health` 会说缺哪一项，界面把那句话原样显示。
 *
 * 预设名与 server/core/build-deck.mjs 的 THEMES 同源（那边是唯一真相：颜色
 * 与落位都在服务端算）；这里的色板只用于芯片预览，不参与渲染。
 */
import { t } from './i18n.ts'

export const GEN_THEMES = ['ink', 'dusk', 'paper'] as const
export type GenTheme = (typeof GEN_THEMES)[number]

export const GEN_THEME_LABEL: Record<GenTheme, string> = {
  ink: 'Ink blue',
  dusk: 'Dusk violet',
  paper: 'Paper ink',
}

/** 芯片上的三块色板（只看个大概，真相在服务端）。 */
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

/** 页型的中文名：大纲编辑器里的下拉框用（值与服务端词表一一对应）。 */
export const KIND_LABEL: Record<string, string> = {
  cover: '封面',
  section: '章节',
  bullets: '要点',
  'two-col': '两栏',
  cards: '三卡',
  stats: '数字',
  table: '表格',
  chart: '图表',
  quote: '引用',
  closing: '结尾',
}

export const OUTLINE_KINDS = Object.keys(KIND_LABEL)

export function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ? t(KIND_LABEL[kind]) : kind
}
