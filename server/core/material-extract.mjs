/* ============================================================================
   server/core/material-extract.mjs — 上传的材料 → 一段纯文本
   ----------------------------------------------------------------------------
   前端左栏上传 Word / PDF / PPT / TXT，服务端把文件抽成**一段纯文本**，直接
   喂给 /outlines 的 material 字段（那边只认文本）。

   为什么抽在服务端而不是浏览器里：FileReader 只能读文本；二进制格式要抽字
   就得引 pdf.js / mammoth 之类的库 —— 而这个服务端的规矩是零依赖（server/
   只用 Node 标准库）。抽在服务端还有两个好处：① 抽出来的文本与 /outlines
   收到的是同一份，中间没有二次编码；②「这个文件太大 / 这不是真 PDF」这类
   判断只在一处做，不必在前后端各写一遍。

   每种格式的做法与**已知边界**都写在各自函数的头注释里。尤其是 PDF：我们只
   取文本算子里的字符串，**不做字形反查（ToUnicode CMap）**，所以用子集字体
   编码的中文 PDF 抽不出字。这种情况下宁可明说「没有文字层」，也不要给一段
   看着像样的乱码。

   错误一律抛 AppError：400 = 文件不行（类型不支持 / base64 坏了 / 文件是空
   的 / 不是合法的 zip 或 pdf），413 = 文件太大。调用方（路由层）不用再翻译。
   ========================================================================== */
import zlib from 'node:zlib'
import { AppError } from './errors.mjs'
import { DEFAULT_MATERIAL_CHARS } from './material.mjs'
import { readZipEntries } from './zip.mjs'

/**
 * 支持的扩展名 → kind。
 * 报错时给人看的顺序就是这个顺序（用户最常用的排前面）。
 * 注意：这里只认 OOXML（.docx / .pptx）；旧二进制 .doc / .ppt 不在支持范围内。
 */
const KINDS = [
  { ext: '.txt', kind: 'txt' },
  { ext: '.md', kind: 'md' },
  { ext: '.markdown', kind: 'md' },
  { ext: '.docx', kind: 'docx' },
  { ext: '.pptx', kind: 'pptx' },
  { ext: '.pdf', kind: 'pdf' },
]

export const SUPPORTED_EXTENSIONS = KINDS.map((k) => k.ext)

/** 材料路由的请求体地板：48 MB。base64 会把体积放大约 1/3，这个额度够一份大 PDF。 */
export const MATERIAL_BODY_MIN_BYTES = 48 * 1024 * 1024

/** 抽出来的文字少于这个数，就当这份 PDF 没有文字层（扫描件 / 图片版 PDF）。 */
const PDF_MIN_TEXT_CHARS = 20

/** 标题上限：与 normalizeMaterial 里的 120 一致。 */
const TITLE_MAX = 120

/**
 * 材料路由的请求体上限。
 * 地板 48 MB（即便部署方把通用 JSON 额度调小了，这条路仍然够用）；
 * jsonBytes 更大时按 jsonBytes 走（部署方放宽全局额度，材料也跟着放宽）。
 * 写成函数而不是常量：上限是**部署配置**，不是编译期常量。
 * @param {{jsonBytes?: number}} limits
 */
export function materialBodyLimit(limits) {
  const json = Number(limits && limits.jsonBytes) || 0
  return Math.max(json, MATERIAL_BODY_MIN_BYTES)
}

/** 从文件名里取扩展名（小写）与 kind；不支持返回 null。 */
export function kindOf(filename) {
  const name = baseName(filename)
  const dot = name.lastIndexOf('.')
  if (dot < 0) return null
  const ext = name.slice(dot).toLowerCase()
  const hit = KINDS.find((k) => k.ext === ext)
  return hit ? { ext: hit.ext, kind: hit.kind } : null
}

/** 文件名去掉路径（前端可能传完整路径）与扩展名。 */
function baseName(filename) {
  const raw = String(filename || '').trim()
  const parts = raw.split(/[\\/]/)
  return parts[parts.length - 1] || raw
}

/**
 * 清洗文本：统一换行、去掉零宽字符、行尾空白、连续空行压到最多两段。
 * 为什么「最多两段空行」：段落是结构信息（大纲要靠它分段），但连续十几个空行
 * 是噪声。与 core/material.mjs 的 normalizeMaterial 保持同一套规则 ——
 * 抽出来的文本会被它再归一一次，两边规则一致才不会互相打架。
 */
export function cleanText(raw) {
  return String(raw == null ? '' : raw)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim()
}

/* ── XML 实体 ─────────────────────────────────────────────────────────── */

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/** 解码 XML 实体：&amp; &lt; &gt; &quot; &apos; 以及 &#NN; / &#xNN;。 */
export function decodeXmlEntities(input) {
  return String(input == null ? '' : input).replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g,
    (whole, body) => {
      if (body[0] === '#') {
        const code = body[1] === 'x' || body[1] === 'X'
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10)
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole
        try { return String.fromCodePoint(code) } catch { return whole }
      }
      const key = body.toLowerCase()
      return Object.prototype.hasOwnProperty.call(XML_ENTITIES, key) ? XML_ENTITIES[key] : whole
    },
  )
}

/* ── 纯文本（.txt / .md）──────────────────────────────────────────────── */

/**
 * 按 UTF-8 读；读不出（字节不是合法 UTF-8）就用 latin1 兜底，而不是报错。
 * 为什么兜底而不是报错：GBK 的 .txt 在 UTF-8 下会变成一堆 �，但对「把材料
 * 交给模型」这件事来说，乱码也比一句「你的文件坏了」有用 —— 用户至少看得见
 * 大致形状，模型也能从上下文里猜出是什么材料。
 */
export function decodeTextBytes(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  const utf8 = buf.toString('utf8')
  if (!utf8.includes('\ufffd')) return utf8
  return buf.toString('latin1')
}

/* ── docx ─────────────────────────────────────────────────────────────── */

/**
 * word/document.xml → 纯文本。
 * 段落边界变成换行（<w:p> → \n），制表位变 <w:tab> → \t，换行 <w:br> → \n，
 * 表格单元之间用 <w:tc> → \t 分隔；其余标签直接去掉。
 *
 * 为什么要逐个记号处理（而不是「先替换标签、再删标签」）：Word 存出来的 XML
 * 通常是**带缩进换行**的。那些排版空白若原样留下，会在段落之间多出一堆空行，
 * 还会把同一句话里相邻的两个 run（「你好」拆成两个 <w:t>）劈成两行。所以：
 * 标签之间的纯空白文本节点丢掉，<w:t> 里面的空白保留（那可能是真的空格）。
 *
 * 顺序也很重要：实体在**最后**才解码 —— 反过来的话，文本里的 &lt; 会被当成
 * 标签吃掉。
 */
export function docxTextFromXml(xml) {
  const s = String(xml || '')
  let out = ''
  let inText = false
  const re = /<[^>]+>|[^<]+/g
  let m
  while ((m = re.exec(s)) !== null) {
    const token = m[0]
    if (token[0] === '<') {
      if (/^<w:p\b/.test(token)) out += '\n'
      else if (/^<w:tab\b/.test(token)) out += '\t'
      else if (/^<w:(?:br|cr)\b/.test(token)) out += '\n'
      else if (/^<w:tc\b/.test(token)) out += '\t'
      else if (/^<w:t\b/.test(token)) inText = true
      else if (/^<\/w:t>/.test(token)) inText = false
      continue
    }
    if (!inText && !token.trim()) continue   /* 标签之间的排版空白：丢掉 */
    out += token
  }
  return decodeXmlEntities(out)
}

/** docProps/core.xml 里的 <dc:title>：空值与「默认标题」都不算数。 */
export function titleFromCoreXml(xml) {
  const s = String(xml || '')
  const m = /<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i.exec(s)
  if (!m) return ''
  const title = decodeXmlEntities(m[1].replace(/<[^>]+>/g, '')).trim()
  if (!title) return ''
  /* Office 生成的默认标题（"PowerPoint 演示文稿" 之类）不是用户写的标题，
     拿它当标题还不如用文件名。 */
  const lower = title.toLowerCase()
  const defaults = [
    'untitled', 'microsoft word 文档', 'microsoft word document',
    'powerpoint 演示文稿', 'powerpoint presentation', 'microsoft powerpoint 演示文稿',
  ]
  if (defaults.includes(lower)) return ''
  return title.slice(0, TITLE_MAX)
}

/* ── pptx ─────────────────────────────────────────────────────────────── */

/**
 * 一页幻灯片 → 纯文本。
 * <a:p> 是段落（段落之间换行），<a:t> 是文字（同一段里的多个 run 直接接上）。
 */
export function pptxSlideText(xml) {
  const s = String(xml || '')
  const lines = []
  const re = /<a:p\b[^>]*\/>|<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g
  let m
  while ((m = re.exec(s)) !== null) {
    const body = m[1] || ''
    let text = ''
    const tre = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g
    let t
    while ((t = tre.exec(body)) !== null) text += decodeXmlEntities(t[1])
    lines.push(text)
  }
  return lines.join('\n')
}

/* ── pdf ──────────────────────────────────────────────────────────────── */

/** PDF 头：%PDF-（允许前面有一点点杂质）。 */
function hasPdfHeader(buf) {
  const head = buf.subarray(0, 1024).toString('latin1')
  return head.includes('%PDF-')
}

/**
 * 找出 PDF 里的内容流并解开。
 * 做法：扫全文找 `stream` 关键字，看它前面那段的字典里有没有 /FlateDecode ——
 * 有就 inflate，没有就当作未压缩的内容流直接用。图片流（DCTDecode 等）跳过。
 * 不按 xref 走：xref 与对象流（ObjStm）那套要写的代码量很大，而这里要的只是
 * 「文本在哪儿」，扫描足够，也更抗损坏的文件。
 */
function pdfContentStreams(buf) {
  const raw = buf.toString('latin1')
  const out = []
  let idx = 0
  while ((idx = raw.indexOf('stream', idx)) !== -1) {
    const head = raw.slice(Math.max(0, idx - 600), idx)
    /* 只认「对象头 → 字典 → stream」这种形状：二进制数据里出现的 stream 字样
       不是流，跳过（否则会把整包扫描带偏）。 */
    if (!/\d+\s+\d+\s+obj/.test(head)) { idx += 6; continue }
    let start = idx + 6
    if (raw[start] === '\r') start++
    if (raw[start] === '\n') start++
    const endIdx = raw.indexOf('endstream', start)
    if (endIdx < 0) break
    let end = endIdx
    while (end > start && (raw[end - 1] === '\n' || raw[end - 1] === '\r')) end--
    const chunk = buf.subarray(start, end)

    if (head.includes('/FlateDecode')) {
      let inflated = null
      try { inflated = zlib.inflateSync(chunk) } catch { /* 试裸 deflate */ }
      if (!inflated) {
        try { inflated = zlib.inflateRawSync(chunk) } catch { inflated = null }
      }
      if (inflated) out.push(inflated)
      /* 解不开就跳过：可能是图片流，也可能是加密后的流。 */
    } else if (!/\/(?:DCTDecode|JPXDecode|CCITTFaxDecode|JBIG2Decode|RunLengthDecode|ASCII85Decode|ASCIIHexDecode|LZWDecode)\b/.test(head)) {
      out.push(chunk)   /* 未压缩的内容流 */
    }
    idx = endIdx + 9
  }
  return out
}

/** PDF 文本算子的最小扫描器。 */
function textFromContentStream(content) {
  const s = content.toString('latin1')
  const lines = []
  let line = ''
  const flush = () => {
    const t = line.trim()
    if (t) lines.push(t)
    line = ''
  }
  let operands = []
  let i = 0
  while (i < s.length) {
    const tok = nextToken(s, i)
    i = tok.next
    if (tok.kind === 'string') { operands.push({ t: 's', v: tok.value }); continue }
    if (tok.kind === 'number') { operands.push({ t: 'num', v: tok.value }); continue }
    if (tok.kind === 'name') { operands.push({ t: 'n' }); continue }
    if (tok.kind === 'array-open') {
      const arr = readArrayItems(s, i)
      operands.push({ t: 'a', v: arr.items })
      i = arr.next
      continue
    }
    if (tok.kind === 'operator') {
      const op = tok.value
      if (op === 'Tj') {
        const v = lastString(operands)
        if (v) line += v
      } else if (op === 'TJ') {
        const a = lastArray(operands)
        if (a) line += joinArray(a)
      } else if (op === "'" || op === '"') {
        flush()          /* 这两个算子自带换行：先断开上一行再写 */
        const v = lastString(operands)
        if (v) line += v
      } else if (op === 'Td' || op === 'TD' || op === 'Tm' || op === 'T*') {
        flush()          /* 挪了位置 → 另一行 */
      } else if (op === 'BT' || op === 'ET') {
        flush()
      }
      operands = []
      continue
    }
    if (tok.kind === 'array-close' || tok.kind === 'dict-open' || tok.kind === 'dict-close') operands = []
  }
  flush()
  return lines.join('\n')
}

function lastString(operands) {
  for (let i = operands.length - 1; i >= 0; i--) {
    if (operands[i].t === 's') return operands[i].v
  }
  return ''
}

function lastArray(operands) {
  for (let i = operands.length - 1; i >= 0; i--) {
    if (operands[i].t === 'a') return operands[i].v
  }
  return null
}

/** TJ 数组：字符串直接接上；数字是字距修正（千分之一字宽），差得多就补一个空格。 */
function joinArray(items) {
  let out = ''
  for (const item of items || []) {
    if (item.t === 's') out += item.v
    else if (item.t === 'num' && item.v <= -100) out += ' '
  }
  return out
}

/** 内容流里的下一个记号。 */
function nextToken(s, i) {
  const c = s[i]
  if (c === '(') { const r = readLiteralString(s, i); return { kind: 'string', value: r.value, next: r.next } }
  if (c === '<' && s[i + 1] === '<') return { kind: 'dict-open', next: i + 2 }
  if (c === '>' && s[i + 1] === '>') return { kind: 'dict-close', next: i + 2 }
  if (c === '<') { const r = readHexString(s, i); return { kind: 'string', value: r.value, next: r.next } }
  if (c === '[') return { kind: 'array-open', next: i + 1 }
  if (c === ']') return { kind: 'array-close', next: i + 1 }
  if (c === '/') { const r = readName(s, i); return { kind: 'name', value: r.value, next: r.next } }
  if (c === '%') { const nl = s.indexOf('\n', i); return { kind: 'other', next: nl < 0 ? s.length : nl + 1 } }
  if (/[0-9+\-.]/.test(c)) { const r = readNumber(s, i); return { kind: 'number', value: r.value, next: r.next } }
  if (/[A-Za-z*'"]/.test(c)) { const r = readOperator(s, i); return { kind: 'operator', value: r.value, next: r.next } }
  return { kind: 'other', next: i + 1 }
}

/** TJ 数组里的元素（字符串与数字）。 */
function readArrayItems(s, i) {
  const items = []
  let j = i
  while (j < s.length) {
    const tok = nextToken(s, j)
    j = tok.next
    if (tok.kind === 'array-close') break
    if (tok.kind === 'string') items.push({ t: 's', v: tok.value })
    else if (tok.kind === 'number') items.push({ t: 'num', v: tok.value })
    else if (tok.kind === 'array-open') {
      const inner = readArrayItems(s, j)
      items.push({ t: 'a', v: inner.items })
      j = inner.next
    }
  }
  return { items, next: j }
}

/** 字符串字面量 ( … )：处理 \n \r \t \b \f \( \) \\ \ddd 与续行。 */
function readLiteralString(s, i) {
  const bytes = []
  let depth = 1
  let j = i + 1
  while (j < s.length && depth > 0) {
    const ch = s[j]
    if (ch === '\\') {
      const e = s[j + 1]
      if (e === 'n') { bytes.push(10); j += 2 }
      else if (e === 'r') { bytes.push(13); j += 2 }
      else if (e === 't') { bytes.push(9); j += 2 }
      else if (e === 'b') { bytes.push(8); j += 2 }
      else if (e === 'f') { bytes.push(12); j += 2 }
      else if (e === '(') { bytes.push(40); j += 2 }
      else if (e === ')') { bytes.push(41); j += 2 }
      else if (e === '\\') { bytes.push(92); j += 2 }
      else if (e === '\r' || e === '\n') { j += 2; if (e === '\r' && s[j] === '\n') j++ }
      else if (e >= '0' && e <= '7') {
        const m = /^[0-7]{1,3}/.exec(s.slice(j + 1, j + 4))
        bytes.push(parseInt(m[0], 8) & 0xff)
        j += 1 + m[0].length
      } else { bytes.push(e.charCodeAt(0) & 0xff); j += 2 }
      continue
    }
    if (ch === '(') { depth++; bytes.push(40); j++; continue }
    if (ch === ')') {
      depth--
      if (depth === 0) { j++; break }
      bytes.push(41); j++
      continue
    }
    bytes.push(ch.charCodeAt(0) & 0xff)
    j++
  }
  return { value: decodePdfBytes(Buffer.from(bytes)), next: j }
}

/** 十六进制字符串 < … >：位数不够补 0。 */
function readHexString(s, i) {
  let j = i + 1
  let hex = ''
  while (j < s.length && s[j] !== '>') {
    if (/[0-9a-fA-F]/.test(s[j])) hex += s[j]
    j++
  }
  if (s[j] === '>') j++
  if (hex.length % 2) hex += '0'
  const bytes = Buffer.from(hex, 'hex')
  return { value: decodePdfBytes(bytes), next: j }
}

/** 名字 /Name。 */
function readName(s, i) {
  let j = i + 1
  while (j < s.length && /[^\s()<>\[\]{}/%]/.test(s[j])) j++
  return { value: s.slice(i + 1, j), next: j }
}

/** 数字。 */
function readNumber(s, i) {
  let j = i
  while (j < s.length && /[0-9+\-.]/.test(s[j])) j++
  const value = parseFloat(s.slice(i, j))
  return { value: Number.isFinite(value) ? value : 0, next: j }
}

/** 算子（Tj / TJ / Td / …）。 */
function readOperator(s, i) {
  let j = i
  while (j < s.length && /[A-Za-z0-9*'"]/.test(s[j])) j++
  return { value: s.slice(i, j), next: j }
}

/**
 * PDF 里的字节 → 字符串。
 * 有 BOM 就是 UTF-16（FEFF = BE，FFFE = LE），否则按 PDFDocEncoding 近似成
 * latin1 —— 中文 PDF 绝大多数走的是字形编码（Identity-H），那一路要靠
 * ToUnicode CMap 反查才能还原，这里不做（见文件头注释里的边界说明）。
 */
function decodePdfBytes(buf) {
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2))
    if (body.length % 2) body = Buffer.concat([body, Buffer.from([0])])
    return body.swap16().toString('utf16le')
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le')
  }
  return buf.toString('latin1')
}

/* ── 对外：抽材料 ─────────────────────────────────────────────────────── */

/**
 * 抽一份材料。
 * @param {{filename?: string, dataBase64?: string, text?: string}} input
 * @param {{maxChars?: number, maxBytes?: number}} [opts]
 * @returns {{ok: true, filename: string, kind: string, chars: number,
 *            truncated: boolean, title: string, text: string, warnings: string[]}}
 */
export function extractMaterial(input = {}, opts = {}) {
  const filename = String(input.filename || '').trim()
  const rawText = typeof input.text === 'string' ? input.text : ''
  const b64 = typeof input.dataBase64 === 'string' ? input.dataBase64 : ''

  let kind = 'txt'
  if (filename) {
    const hit = kindOf(filename)
    if (!hit) {
      const dot = baseName(filename).lastIndexOf('.')
      const ext = dot >= 0 ? baseName(filename).slice(dot) : ''
      throw new AppError(400, 'unsupported-material',
        `不支持这个文件类型${ext ? `（${ext}）` : ''}。支持：${SUPPORTED_EXTENSIONS.join(' / ')}`)
    }
    kind = hit.kind
  }
  /* 什么都没有 = 没有材料。返回一份空文本看着像「成功」，其实等于什么都没抽到，
     会让人以为这份文件里本来就没内容 —— 不如直接说清缺什么。 */
  if (!b64.trim() && !rawText.trim()) {
    throw new AppError(400, 'no-material', '没有材料：给 dataBase64（文件内容）或 text（纯文本）')
  }

  const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : DEFAULT_MATERIAL_CHARS
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : materialBodyLimit({}) / 1.4

  const warnings = []
  let text = ''
  let title = defaultTitle(filename)

  if (b64.trim()) {
    const bytes = decodeBase64(b64, maxBytes)
    const out = extractByKind(kind, bytes)
    text = out.text
    if (out.title) title = out.title
    warnings.push(...(out.warnings || []))
  } else {
    text = rawText
    if (kind !== 'txt' && kind !== 'md') {
      warnings.push('只收到了纯文本（没有文件内容），已按纯文本处理')
    }
  }

  const cleaned = cleanText(text)
  const chars = cleaned.length
  const truncated = chars > maxChars
  if (truncated) {
    warnings.push(`材料太长，只用了前 ${maxChars} 字`)
  }

  return {
    ok: true,
    filename: filename || defaultTitle(kind),
    kind,
    chars,
    truncated,
    title: String(title || '').slice(0, TITLE_MAX),
    text: truncated ? cleaned.slice(0, maxChars) : cleaned,
    warnings,
  }
}

/** 按 kind 分派到各格式的抽取器。 */
function extractByKind(kind, bytes) {
  if (kind === 'txt' || kind === 'md') {
    return { text: decodeTextBytes(bytes), warnings: [] }
  }
  if (kind === 'docx') return extractDocx(bytes)
  if (kind === 'pptx') return extractPptx(bytes)
  if (kind === 'pdf') return extractPdf(bytes)
  return { text: '', warnings: [] }
}

/** .docx → 纯文本。 */
export function extractDocx(bytes) {
  const entries = readZipEntries(bytes)
  const doc = entries.get('word/document.xml')
  if (!doc) {
    throw new AppError(400, 'bad-docx', '这个 .docx 里没有找到正文（word/document.xml），文件可能损坏了')
  }
  const core = entries.get('docProps/core.xml')
  return {
    text: docxTextFromXml(doc.toString('utf8')),
    title: core ? titleFromCoreXml(core.toString('utf8')) : '',
    warnings: [],
  }
}

/** .pptx → 纯文本（每页前面加一行「第 N 页」）。 */
export function extractPptx(bytes) {
  const entries = readZipEntries(bytes)
  const slides = [...entries.keys()]
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => slideNumber(a) - slideNumber(b))
  if (!slides.length) {
    throw new AppError(400, 'bad-pptx', '这个 .pptx 里没有找到幻灯片（ppt/slides/slideN.xml），文件可能损坏了')
  }
  const pages = slides.map((name, i) => {
    const body = pptxSlideText(entries.get(name).toString('utf8'))
    return `## 第 ${i + 1} 页\n${body}`
  })
  const core = entries.get('docProps/core.xml')
  return {
    text: pages.join('\n\n'),
    title: core ? titleFromCoreXml(core.toString('utf8')) : '',
    warnings: [],
  }
}

function slideNumber(name) {
  const m = /slide(\d+)\.xml$/.exec(name)
  return m ? Number(m[1]) : 0
}

/**
 * .pdf → 纯文本。
 * 抽出来几乎没有字（少于 20 个非空白字符）就**不假装成功**：返回空文本 +
 * 一句说明（多半是扫描件）。宁可告诉用户「这份没有文字层」，也不要给一段
 * 乱码让模型去猜。
 */
export function extractPdf(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  if (!hasPdfHeader(buf)) {
    throw new AppError(400, 'bad-pdf', '这个文件不是有效的 PDF（开头没有 %PDF-）')
  }
  const raw = buf.toString('latin1')
  const encrypted = /\/Encrypt\b/.test(raw)
  const chunks = []
  for (const stream of pdfContentStreams(buf)) {
    const t = textFromContentStream(stream)
    if (t) chunks.push(t)
  }
  const text = chunks.join('\n')
  const letters = text.replace(/\s+/g, '').length
  if (letters < PDF_MIN_TEXT_CHARS) {
    return {
      text: '',
      warnings: [encrypted
        ? '这份 PDF 似乎是加密的，解不开内容：请上传 Word/TXT 或直接粘贴文本'
        : '这份 PDF 没有可提取的文字层（可能是扫描件），请上传 Word/TXT 或直接粘贴文本'],
    }
  }
  return { text, warnings: [] }
}

/**
 * base64 → Buffer。
 * 严格一点：Node 的 Buffer.from(x, 'base64') 对坏数据是**静默丢弃**的，
 * 所以这里先用正则筛字符，再把解码结果重新编码一遍比对 —— 对不上就是坏了。
 */
function decodeBase64(raw, maxBytes) {
  let s = String(raw || '').trim()
  const dataUrl = /^data:[^;,]*;base64,/i.exec(s)
  if (dataUrl) s = s.slice(dataUrl[0].length)
  s = s.replace(/\s+/g, '')
  if (!s) throw new AppError(400, 'empty-file', '这个文件是空的')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) {
    throw new AppError(400, 'bad-base64', '文件内容不是合法的 base64（前端应传 base64 字符串，不带 data: 前缀）')
  }
  /* 先按长度估一下：base64 每 4 个字符是 3 个字节，膨胀约 1/3。太大就别解码了。 */
  const estimate = Math.floor((s.length * 3) / 4)
  if (estimate > maxBytes) {
    throw new AppError(413, 'material-too-large',
      `文件约 ${Math.round(estimate / 1024 / 1024)} MB，超过上限 ${Math.round(maxBytes / 1024 / 1024)} MB`)
  }
  const bytes = Buffer.from(s, 'base64')
  if (!bytes.length) throw new AppError(400, 'empty-file', '这个文件是空的')
  const strip = (x) => x.replace(/=+$/, '')
  if (strip(bytes.toString('base64')) !== strip(s)) {
    throw new AppError(400, 'bad-base64', '文件内容不是合法的 base64（内容被截断了？）')
  }
  if (bytes.length > maxBytes) {
    throw new AppError(413, 'material-too-large',
      `文件 ${Math.round(bytes.length / 1024 / 1024)} MB，超过上限 ${Math.round(maxBytes / 1024 / 1024)} MB`)
  }
  return bytes
}

/** 默认标题：文件名去掉扩展名。 */
function defaultTitle(filename) {
  const name = baseName(filename)
  const dot = name.lastIndexOf('.')
  const title = dot > 0 ? name.slice(0, dot) : name
  return title.trim().slice(0, TITLE_MAX)
}
