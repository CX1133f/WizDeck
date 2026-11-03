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

/* ── 风格（ppt-master 的 style 工作区） ────────────────────────────────────
   风格不是模板，也不是品牌：它是一套**可复用的沟通方法 + 配套的视觉默认值**
   （论证怎么走、页面角色词汇、构图/密度/装饰/颜色分工/字体性格）。目录来自
   服务端 /health（那边与生成时用的是同一批），这里只给中文名与展示用的排版。

   id 一律用 ppt-master 的原名，不改写 —— 改了就没法与 vendor 的目录对上。 */
export const STYLE_LABEL: Record<string, string> = {
  'mbb-consulting': '咨询报告（MBB）',
  'consulting-decision': '决策建议书',
  'science-explainer': '科普讲解',
  'technical-deepdive': '技术深潜',
  'workshop-teaching': '工作坊教学',
  'academic-research': '学术汇报',
  'investor-pitch': '融资路演',
  'narrative-keynote': '叙事演讲',
  'creative-pitch': '创意提案',
  'product-launch': '产品发布',
  'solution-proposal': '方案建议',
  'operating-review': '经营复盘',
  'incident-postmortem': '故障复盘',
  'duty-manual': '岗位手册',
}

/** 风格的中文名（没登记的用 id 兜底）。 */
export function styleLabel(id: string): string {
  return STYLE_LABEL[id] ? t(STYLE_LABEL[id]) : id
}

/** 叙事模式的中文名（提示用，不是风格本身）。 */
export const STYLE_MODE_LABEL: Record<string, string> = {
  pyramid: '金字塔式（结论先行）',
  narrative: '叙事式',
  showcase: '展台式',
  briefing: '简报式',
  instructional: '讲解式',
  custom: '自定义',
}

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

/**
 * 页型图标：一页的「骨架」画成一个 16×16 的线稿。
 *
 * 为什么用线稿而不是真实页面的缩略图：大纲这一步**还没有页面** —— 页面是第 2
 * 阶段才写出来的（模型逐页画版面，再编译成原生 PPT）。所以这里画的是这一页
 * **打算长成什么样**的骨架：几根条、几个格子。它跟页型一一对应，看一眼就知道
 * 「这一页是张表」还是「这一页是三卡」，而不假装有一张还不存在的渲染图。
 */
const KIND_SVG = (body: string) =>
  `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`

export const KIND_ICON: Record<string, string> = {
  cover: KIND_SVG('<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M5 6.5h6M5 9h4"/>'),
  section: KIND_SVG('<path d="M3.5 4.5h9M3.5 8h9M3.5 11.5h5"/>'),
  bullets: KIND_SVG('<circle cx="3.5" cy="5" r="1"/><circle cx="3.5" cy="8" r="1"/><circle cx="3.5" cy="11" r="1"/><path d="M6.5 5h7M6.5 8h7M6.5 11h5"/>'),
  'two-col': KIND_SVG('<rect x="2" y="3" width="5" height="10" rx="1"/><rect x="9" y="3" width="5" height="10" rx="1"/>'),
  cards: KIND_SVG('<rect x="1.5" y="4" width="4" height="8" rx="1"/><rect x="6" y="4" width="4" height="8" rx="1"/><rect x="10.5" y="4" width="4" height="8" rx="1"/>'),
  stats: KIND_SVG('<path d="M3 12.5h10"/><path d="M4.5 10.5V7M8 10.5V3.5M11.5 10.5V8.5"/>'),
  table: KIND_SVG('<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M2 6.5h12M6 6.5V13M10 6.5V13"/>'),
  chart: KIND_SVG('<path d="M2.5 13.5h11"/><rect x="4" y="8" width="2.6" height="4"/><rect x="8" y="5" width="2.6" height="7"/><rect x="11.6" y="9.5" width="2" height="2.5"/>'),
  quote: KIND_SVG('<path d="M3 10.5c0-3 1.5-5 4-5.5M8 10.5c0-3 1.5-5 4-5.5"/><path d="M3 10.5h4M8 10.5h4"/>'),
  closing: KIND_SVG('<path d="M2.5 12.5V6c3 2 8 2 11 0v6.5"/><path d="M13.5 3v3"/>'),
}

/** 某个页型的图标；没登记的页型给一个中性的方块。 */
export function kindIcon(kind: string): string {
  return KIND_ICON[kind] || KIND_SVG('<rect x="2.5" y="3.5" width="11" height="9" rx="1.5"/>')
}
