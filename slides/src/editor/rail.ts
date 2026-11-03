// SPDX-License-Identifier: MIT
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * 左栏：一根竖栏，一个面板。
 *
 * 为什么不再有「AI 创作 / 页面管理」两个模式：
 *   这两个模式是同一件事的两半 —— 「怎么做出这份稿子」和「这份稿子有哪些页」。
 *   拆成两个 tab 之后，页面的清单在两个地方各有一份（大纲里的页卡、页面管理里
 *   的清单），改一处不知道另一处；而且生成完还要跳一次 tab 才看得到结果 ——
 *   工具停在���一步，人得自己再点一次才知道该干什么。
 *
 *   现在合成**一段流程**：材料 → 大纲（可改）→ 生成 PPT。页面结构就长在大纲
 *   那一段里（每一页一张卡，能改标题、备注、内容、顺序），成稿的目录交给中间的
 *   缩略图列 —— 它本来就在那儿，而且是真正的画面。
 *
 * 栏底永远在场：「我的课件」，跨阶段的入口。
 */
export interface RailHandle {
  el: HTMLElement
}

export function createRail(opts: {
  /** 面板（AI 创作）。它自己管三段状态：材料 / 大纲 / 成稿。 */
  panel: HTMLElement
  /** 栏底（永远在场）：放「我的课件」这类跨阶段的入口 */
  footer?: HTMLElement
}): RailHandle {
  const el = document.createElement('div')
  el.className = 'ed-rail'

  const body = document.createElement('div')
  body.className = 'ed-rail-body'
  opts.panel.classList.add('ed-rail-panel', 'is-ai')
  body.appendChild(opts.panel)

  el.appendChild(body)
  if (opts.footer) {
    opts.footer.classList.add('ed-rail-foot')
    el.appendChild(opts.footer)
  }

  return { el }
}
