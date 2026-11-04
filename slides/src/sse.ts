/* ============================================================================
   slides/src/sse.ts — SSE 事件切分（两条流共用）
   ----------------------------------------------------------------------------
   事件是「data: {...}\n\n」这么切出来的，而**一条 done 事件里带着整份文档**
   （开了 AI 配图时，文档里有图的几 MB 字节）。

   切分有两个坑，都量过（scripts 里那条回归盯着它们）：

     ① 每次都从头扫缓冲区 —— 平方级。
     ② 就算只扫「新增的那一段」，只要**事件内容一直拼在同一个字符串里**，
        每次读块都要把这条越来越长的拼接串拉平（V8 的 rope），代价照样随
        块数 × 长度涨。实测同一条 3MB 事件，分 1KB 块到达时：
          从头扫 1757 ms ｜ 只扫新增 1467 ms ｜ 分段攒 1 ms。

   所以这里的做法是：
     · 事件内容用**数组分段**攒（每段都是平的，不触发反复拉平）；
     · 每个读块只搜**自己**（带 1 个字符的重叠，分隔符可能横跨两块）；
     · 事件结束才 join 一次。
   这样无论事件多大、块多小，总代价都是线性的。
   ========================================================================== */

export interface SseSplitter {
  /** 喂进来一段文本；切出的事件逐条交给 onEvent。 */
  push(text: string): void
  /** 一共扫过多少字符 —— 用来证明「不是平方级」。 */
  readonly scanned: number
  /** 单次搜索最多看过多少字符 —— 应当不超过「一个读块 + 2」。 */
  readonly maxWindow: number
}

export function createSseSplitter(onEvent: (raw: string) => void): SseSplitter {
  /* 当前事件的各段（还没遇到分隔符的部分）。 */
  let parts: string[] = []
  /* 事件的最后一个字符：它可能正好是分隔符的一半（\n | \n）。 */
  let carry = ''
  let scannedTotal = 0
  let maxWindow = 0

  const emit = (content: string) => {
    onEvent(content)
  }

  return {
    push(text: string): void {
      if (!text) return
      /* 搜索范围：上一块留下的那一个字符 + 这一块。 */
      const probe = carry + text
      scannedTotal += probe.length
      if (probe.length > maxWindow) maxWindow = probe.length

      let from = 0
      for (;;) {
        const cut = probe.indexOf('\n\n', from)
        if (cut < 0) break
        /* 这一条事件的内容 = 已攒的各段 + probe 里「上一个分隔符之后」到分隔符之前那截。
           ★ 必须从 from 开始切：probe 里可能**挤着好几条事件**（模型快的时候，
           一条 TCP 块里常常有 page-ok + done）。若从 0 开始切，第二条事件的内容
           会带上第一条事件的正文 —— 客户端按「第一行 data: 」取事件，于是永远
           只拿到第一条，**done 就被吞掉了**（界面停在「规划流没有给出结果」）。 */
        const head = probe.slice(from, cut)
        emit(parts.length ? parts.join('') + head : head)
        parts = []
        from = cut + 2
      }

      const rest = probe.slice(from)
      if (rest.length) {
        carry = rest.slice(-1)
        const body = rest.slice(0, -1)
        if (body) parts.push(body)
      }
    },
    get scanned(): number {
      return scannedTotal
    },
    get maxWindow(): number {
      return maxWindow
    },
  }
}
