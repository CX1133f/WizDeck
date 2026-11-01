/* ============================================================================
   server/core/material.mjs — 输入材料的归一
   ----------------------------------------------------------------------------
   用户丢进来的可能是：一段粘来的讲稿、一份笔记、一个 .md 文件的内容、或者
   只有一句主题。这里只做三件事：去掉不可见垃圾、按上限截断、量出「够不够
   总结」。

   为什么要截断而不是拒绝：一份 200 页的 PDF 转出来的文本很容易超过上下文。
   拒绝会让用户不知所措，截断会把「后半段没被用上」这件事说出来（warning
   随响应回去），这比静默丢掉诚实。
   ========================================================================== */

/** 默认上限：约 4 万字符，够一份 5000 字讲稿 + 结构标记，也远小于常见上下文。 */
export const DEFAULT_MATERIAL_CHARS = 40_000

/** 材料短于这个数就只是「一个主题」，不值得单独跑一轮总结。 */
export const THIN_MATERIAL_CHARS = 400

/**
 * @param {unknown} raw 用户给的材料对象或字符串
 * @param {{maxChars?: number}} [opts]
 * @returns {{text: string, chars: number, truncated: boolean, thin: boolean, title: string, source: string}}
 */
export function normalizeMaterial(raw, opts = {}) {
  const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : DEFAULT_MATERIAL_CHARS
  const obj = raw && typeof raw === 'object' ? raw : { text: raw }
  let text = String((obj && (obj.text ?? obj.content ?? obj.body)) || '')
  // 统一换行、去掉零宽字符与行尾空白；保留空行（段落是结构信息）
  text = text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim()
  const chars = text.length
  const truncated = chars > maxChars
  if (truncated) text = text.slice(0, maxChars)
  const title = String((obj && obj.title) || '').trim().slice(0, 120)
  const source = String((obj && obj.source) || '').trim().slice(0, 200)
  return { text, chars, truncated, thin: chars < THIN_MATERIAL_CHARS, title, source }
}

/** 材料里的大致信息量，给提示词做参考（不是精确统计）。 */
export function materialShape(text) {
  const s = String(text || '')
  const lines = s ? s.split('\n').filter((l) => l.trim()).length : 0
  const numbers = (s.match(/\d+(?:\.\d+)?%?/g) || []).length
  return { lines, numbers, chars: s.length }
}
