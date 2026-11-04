/**
 * 从**流式原文**里增量提取「已经写完的页」。
 *
 * 为什么要有它：第 1 阶段（规划）要等模型把**整份**计划写完才返回，用户要盯着
 * 一个不动的按钮等几分钟（实测 9 页 63~185 秒）。而模型写计划是**逐页**写下去的
 * —— 第 1 页写完的那一刻，第 1 页的内容就已经在原文里了。
 *
 * 所以这里做一件很朴素的事：**盯着流式原文往下扫，扫到一个写完的页对象就把它
 * 交出去**。不改上游的提示词，不改 JSON 的形状 —— 改提示词风险更高（模型对
 * 形状的服从度会掉），而读原文是零风险的。
 *
 * 两个关键设计：
 *
 *   ① **字符串感知**的扫描。JSON 里的 `}` 可能出现在字符串里（标题写着「收入}下降」
 *      这种），所以扫描必须知道自己在不在字符串里、转义有没有生效。天真的
 *      `text.indexOf('}')` 会在这种标题上截断，把一页读成半页。
 *
 *   ② **只在对象闭合时**才交出去。花括号配平的那一刻，这个页对象才是完整的 ——
 *      它内部的 `content` 数组、`table` 的行列都已经写完了。提前交出去的话，
 *      表格页会交出一张没有数据的表。
 *
 * 扫描是**增量**的：原文只会变长，所以扫过的位置不用回头重扫（每来一段就从头
 * 扫一遍的话，一份 60KB 的计划会被扫上千次）。
 *
 * @param {{onPage?: (raw: object, index: number) => void, onReset?: () => void}} hooks
 */
export function createPlanPageScanner(hooks = {}) {
  const onPage = typeof hooks.onPage === 'function' ? hooks.onPage : null
  const onReset = typeof hooks.onReset === 'function' ? hooks.onReset : null

  /* ── 状态 ──────────────────────────────────────────────────────────────
     phase: 'seek' 还没找到 pages 数组 | 'pages' 正在数组里切对象 | 'done' 收工
     位置相关的量都记在闭包里：原文只会变长，扫过的位置不用回头。 */
  let text = ''
  let phase = 'seek'
  let pos = 0
  /* seek 阶段：找根对象里的 "pages" 键 */
  let depth = 0
  let inStr = false
  let esc = false
  let strStart = -1
  let pendingKey = null
  let started = false
  /* pages 阶段：在数组里切出一个个对象 */
  let brace = 0
  let brack = 0
  let objStart = -1
  /* 已经交出去几页 */
  let index = 0

  function resetState() {
    text = ''
    phase = 'seek'
    pos = 0
    depth = 0
    inStr = false
    esc = false
    strStart = -1
    pendingKey = null
    started = false
    brace = 0
    brack = 0
    objStart = -1
    index = 0
  }

  const isSpace = (c) => c === ' ' || c === '\n' || c === '\r' || c === '\t'

  /**
   * 阶段一：找到根对象里 `pages` 键对应的那个数组。
   * 找到就把 phase 切到 'pages'，位置落在数组首元素之前。
   */
  function scanSeek() {
    while (pos < text.length) {
      const c = text[pos]
      if (inStr) {
        if (esc) { esc = false; pos += 1; continue }
        if (c === '\\') { esc = true; pos += 1; continue }
        if (c === '"') { inStr = false; pendingKey = text.slice(strStart, pos) }
        pos += 1
        continue
      }
      if (c === '"') { inStr = true; strStart = pos + 1; pos += 1; continue }
      if (c === '{' || c === '[') {
        if (!started) {
          /* 围栏（```json）之类的前缀先跳过，等真正的根对象。 */
          if (c !== '{') { pos += 1; continue }
          started = true
        }
        depth += 1
        pendingKey = null
        pos += 1
        continue
      }
      if (c === '}' || c === ']') {
        if (started) depth -= 1
        pendingKey = null
        pos += 1
        /* 根对象闭合了还没找到 pages —— 这份计划没有页数组，收工。 */
        if (started && depth <= 0) { phase = 'done'; return }
        continue
      }
      if (c === ':') {
        if (started && depth === 1 && pendingKey === 'pages') {
          let j = pos + 1
          while (j < text.length && isSpace(text[j])) j += 1
          if (j >= text.length) return              /* 还不知道后面是什么，等下一段 */
          if (text[j] === '[') { phase = 'pages'; pos = j + 1; return }
          phase = 'done'
          return
        }
        pendingKey = null
        pos += 1
        continue
      }
      /* 键与冒号之间只允许空白：出现别的字符就说明刚读到的那个字符串不是键。 */
      if (!isSpace(c)) pendingKey = null
      pos += 1
    }
  }

  /** 阶段二：在 pages 数组里扫出一个个闭合的对象。 */
  function scanPages() {
    while (pos < text.length) {
      const c = text[pos]
      if (inStr) {
        if (esc) { esc = false; pos += 1; continue }
        if (c === '\\') { esc = true; pos += 1; continue }
        if (c === '"') inStr = false
        pos += 1
        continue
      }
      if (c === '"') { inStr = true; strStart = pos + 1; pos += 1; continue }
      if (c === '{') {
        if (brace === 0 && brack === 0) objStart = pos
        brace += 1
        pos += 1
        continue
      }
      if (c === '}') {
        brace -= 1
        pos += 1
        if (brace === 0 && objStart >= 0) {
          const raw = text.slice(objStart, pos)
          objStart = -1
          emitPage(raw)
        }
        continue
      }
      if (c === '[') { brack += 1; pos += 1; continue }
      if (c === ']') {
        /* 数组自己闭合了（页对象内部的数组不会走到这里：它们的 brack > 0）。 */
        if (brack === 0) { phase = 'done'; pos += 1; return }
        brack -= 1
        pos += 1
        continue
      }
      pos += 1
    }
  }

  function emitPage(raw) {
    let obj = null
    try { obj = JSON.parse(raw) } catch { return }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return
    const n = index
    index += 1
    try { if (onPage) onPage(obj, n) } catch { /* 观察者不影响扫描 */ }
  }

  function hardReset() {
    resetState()
    try { if (onReset) onReset() } catch { /* 观察者不影响扫描 */ }
  }

  /**
   * 喂一段**累计原文**。
   *
   * 语义是「快照」而不是「增量」：传进来的必须是**到目前为止的全文**。这样
   * 上游重试（传输层重试、规划校验不过后的第二轮）只要把状态清掉重来就行，
   * 不用在调用方维护偏移量。
   *
   * @param {string} next 累计原文
   * @param {{reset?: boolean}} opts reset=true 表示这是新一轮尝试，之前作废
   */
  function push(next, opts = {}) {
    if (opts.reset) {
      hardReset()
      if (typeof next !== 'string' || !next) return
      text = next
    } else {
      if (typeof next !== 'string' || !next) return
      if (next.length < text.length || !next.startsWith(text)) {
        /* 不是延长 —— 当作新一轮（上游换了内容）。 */
        hardReset()
        text = next
      } else {
        text = next
      }
    }
    if (phase === 'seek') scanSeek()
    if (phase === 'pages') scanPages()
  }

  return {
    push,
    reset: hardReset,
    /** 已经交出去几页（给界面显示「第 N 页」用）。 */
    count: () => index,
  }
}
