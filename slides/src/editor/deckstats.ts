// SPDX-License-Identifier: MIT
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * 一份稿子的概况：多少页、多少字、讲多久。
 *
 * 为什么它单独成文件：这三个数字以前住在「页面管理」那一栏里，而那一栏已经
 * 没有了（左栏改成一段流程：材料 → 大纲 → 成稿）。数字本身没消失 —— 它们是
 * 「这份稿子讲了什么」的答案，只是换了个落点：生成完之后，跟着成稿的简报一起
 * 给出来。所以计算留在一个地方，落点可以变。
 *
 * 为什么只数文字元素：图表里的数字是**数据**，不是话。把它们算进字数，这
 * 份稿子就会显得比实际啰嗦。
 */
import { paginates, type Slide, type TextElement, type WizDeckDoc } from '../model.ts'

export interface DeckStats {
  /** 观众会数到的页数：状态页与隐藏页不算 */
  slides: number
  /** 全稿文字的字数（不含空白） */
  chars: number
  /** 预计讲述时长（分钟） */
  minutes: number
}

/** 富文本 → 纯文本：只为了读，不为了写。 */
export function plainText(html: string): string {
  return String(html)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6])>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 全稿的字数：只数文字元素（图表里的数字是数据，不是话）。 */
export function deckChars(doc: { slides: Slide[] }): number {
  let n = 0
  for (const slide of doc.slides) {
    for (const el of slide.elements) {
      if (el.type !== 'text') continue
      n += plainText((el as TextElement).html || '').replace(/\s/g, '').length
    }
  }
  return n
}

/**
 * 预计讲述时长。
 *
 * 中文讲稿按每分钟 240 字算 —— 这是中文母语者做汇报的常见语速（英文讲稿的
 * 常用基准是 130 词/分钟，按同样口播速度折算过来大致也是这个数）。它只是
 * 一个粗略的量，好让人知道「这一份是大讲还是小讲」，所以宁可标「约」。
 */
export function speakMinutes(chars: number): number {
  return Math.max(1, Math.round(chars / 240))
}

/** 一份稿子的三个数字。 */
export function deckStats(doc: WizDeckDoc): DeckStats {
  const slides = doc.slides.filter((s) => paginates(s, doc)).length
  const chars = deckChars(doc)
  return { slides, chars, minutes: speakMinutes(chars) }
}
