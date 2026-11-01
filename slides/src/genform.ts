// SPDX-License-Identifier: MIT
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * 生成工作台的共用常量：主题预设、语气、语言。
 *
 * 模型配置现在由 `aisettings.ts` 的对话框写进服务端：密钥只在保存时随同源
 * PUT 发给后端，界面不把它写进 localStorage，重新打开时服务端只回 keySet。
 * 环境变量仍然可以作为部署默认值；后端没配模型时，`/api/v1/health` 会给出
 * 缺哪一项，首屏把那句话变成「配置模型」入口。
 *
 * 预设名与 server/core/build-deck.mjs 的 THEMES 同源（那边是唯一真相：颜色
 * 与落位都在服务端算）；这里的色板只用于芯片预览，不参与渲染。
 */
import { t } from './i18n.ts'

/* 三套预设 = TeacherWiz 的色板（真相在 server/core/build-deck.mjs 的 THEMES）：
   白底品牌蓝 / 极光浅蓝 / 深夜讲堂。芯片上只显示「底色 + 主色 + 暖色」三块，
   让人一眼看出这不是另一个产品。 */
export const GEN_THEMES = ['brand', 'aurora', 'night'] as const
export type GenTheme = (typeof GEN_THEMES)[number]

export const GEN_THEME_LABEL: Record<GenTheme, string> = {
  brand: '品牌蓝白',
  aurora: '极光浅蓝',
  night: '深夜讲堂',
}

/** 芯片上的三块色板（只看个大概，真相在服务端）。 */
export const GEN_THEME_SWATCH: Record<GenTheme, [string, string, string]> = {
  brand: ['#FFFFFF', '#2F80ED', '#F2994A'],
  aurora: ['#EAF2FD', '#1c5bab', '#F2994A'],
  night: ['#16273E', '#8AB4F0', '#F2994A'],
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
