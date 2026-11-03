#!/usr/bin/env node
/* ============================================================================
   scripts/test-material-extract.mjs — 上传材料 → 抽取纯文本
   ----------------------------------------------------------------------------
   验的是**新接口的合同**（前端已经按这个契约写了）：
   POST /api/v1/materials/extract
     请求 { filename, dataBase64 }（可选 text）
     响应 { ok, filename, kind, chars, truncated, title, text, warnings }

   自己造 fixture（不下载、不依赖外部文件），自己起一台真的后端：
     1. .txt  → 文本原样取出，kind/title 正确
     2. .docx → 段落变换行、制表位、XML 实体被解码、标签被去掉、标题取自 core.xml
     3. .pptx → 多页按页号拼，每页前面有「第 N 页」标记（页号按数字排，不是字典序）
     4. .pdf  → 有文字层的 PDF 抽得到字（转义、十六进制、TJ 字距都算）
     5. .pdf  → 没有文字层的 PDF：ok:true、text 为空、warnings 说清原因
     6. 不支持的扩展名 → 400，且错误里列出了支持哪些类型
     7. 非法 base64 / 空文件 → 400
     8. Content-Type 不是 JSON → 415
     9. 抽出来的文本能直接当 /outlines 的 material 用（同一套清洗规则）

   用法：node scripts/test-material-extract.mjs
   ========================================================================== */
import zlib from 'node:zlib'
import { startServer, api } from './lib/server.mjs'
import { cleanText, extractMaterial } from '../server/core/material-extract.mjs'

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ PASS  ' + name) }
  else {
    failures.push(name + (detail ? ` — ${detail}` : ''))
    console.log('  ✗ FAIL  ' + name + (detail ? `   ${detail}` : ''))
  }
}

/* ── 造 zip（stored / deflate 两种都手写出来）────────────────────────── */

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/**
 * 造一个最小 zip。
 * @param {Record<string, string|Buffer>} entries 文件名 → 内容
 * @param {{deflate?: boolean}} [opts] deflate=true 时用 deflate 压缩（方法 8）
 */
function makeZip(entries, opts = {}) {
  const useDeflate = opts.deflate !== false
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8')
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
    const data = useDeflate ? zlib.deflateRawSync(raw) : raw
    const method = useDeflate ? 8 : 0
    const crc = crc32(raw)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)      /* 文件名按 UTF-8 */
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    locals.push(local, nameBuf, data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)
    offset += local.length + nameBuf.length + data.length
  }
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(entries).length, 8)
  eocd.writeUInt16LE(Object.keys(entries).length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

/* ── 造 fixture ──────────────────────────────────────────────────────── */

const DOCX_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>第一章 教学目标</w:t></w:r></w:p>
<w:p><w:r><w:t>理解 &amp; 掌握<w:tab/>要点 A &lt;B&gt; &quot;引号&quot; &#65;</w:t></w:r></w:p>
<w:p><w:r><w:t>换行</w:t></w:r><w:r><w:br/><w:t>之后</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>表格单元</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>`

const DOCX_CORE = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="x" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>教学设计稿</dc:title></cp:coreProperties>`

const docxBytes = makeZip({
  '[Content_Types].xml': '<Types/>',
  'word/document.xml': DOCX_XML,
  'docProps/core.xml': DOCX_CORE,
}, { deflate: false })   /* stored：另一条解压路径也要被走到 */

const slide = (...paragraphs) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="x"><p:cSld><p:spTree><p:sp><p:txBody>${paragraphs
  .map((t) => `<a:p><a:r><a:t>${t}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`

const pptxBytes = makeZip({
  'ppt/slides/slide1.xml': slide('封面标题', '副标题 &amp; 说明'),
  'ppt/slides/slide2.xml': slide('第二页要点'),
  'ppt/slides/slide10.xml': slide('第十页要点'),
  'docProps/core.xml': '<cp:coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>季度讲稿</dc:title></cp:coreProperties>',
})

/** 造一个最小 PDF（带 xref，文字流走 FlateDecode）。 */
function makePdf(contentText, { compress = true } = {}) {
  const raw = Buffer.from(contentText, 'latin1')
  const data = compress ? zlib.deflateSync(raw) : raw
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${data.length}${compress ? ' /Filter /FlateDecode' : ''} >>\nstream\n${data.toString('latin1')}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  const chunks = []
  const offsets = []
  let pos = 0
  const push = (s) => {
    const b = Buffer.isBuffer(s) ? s : Buffer.from(String(s), 'latin1')
    chunks.push(b)
    pos += b.length
  }
  push('%PDF-1.4\n')
  objs.forEach((body, i) => {
    offsets.push(pos)
    push(`${i + 1} 0 obj\n${body}\nendobj\n`)
  })
  const xrefPos = pos
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) xref += `${String(off).padStart(10, '0')} 00000 n \n`
  xref += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  push(xref)
  return Buffer.concat(chunks)
}

const PDF_TEXT = [
  'BT /F1 24 Tf 72 700 Td (Hello PDF) Tj ET',
  'BT /F1 18 Tf 72 660 Td (Escaped \\(paren\\) text) Tj ET',
  'BT /F1 18 Tf 72 620 Td <48657854657874> Tj ET',
  'BT /F1 18 Tf 72 580 Td [(Kerned) -300 (Words)] TJ ET',
].join('\n')

const pdfBytes = makePdf(PDF_TEXT)
const pdfNoTextBytes = makePdf('0 0 1 rg\n100 100 200 200 re\nf\n')

const b64 = (buf) => Buffer.from(buf).toString('base64')

/* ── 开跑 ────────────────────────────────────────────────────────────── */

const cleanups = []
try {
  const srv = await startServer()
  cleanups.push(() => srv.stop())
  console.log(`  后端 ${srv.url}`)

  /* ── 1. .txt ─────────────────────────────────────────────────────── */
  console.log('\n— .txt —')
  const txt = await api(srv.url, '/materials/extract', {
    method: 'POST',
    body: { filename: '讲义.txt', dataBase64: b64(Buffer.from('第一行讲稿\n第二行讲稿\n', 'utf8')) },
  })
  check('返回 200', txt.status === 200, `${txt.status} ${txt.text.slice(0, 160)}`)
  check('ok 为 true', txt.json && txt.json.ok === true)
  check('kind 是 txt', txt.json.kind === 'txt', txt.json.kind)
  check('文件名原样回传', txt.json.filename === '讲义.txt', txt.json.filename)
  check('标题取自文件名（去掉扩展名）', txt.json.title === '讲义', txt.json.title)
  check('文本抽出来了', txt.json.text === '第一行讲稿\n第二行讲稿', JSON.stringify(txt.json.text))
  check('字数与文本一致', txt.json.chars === txt.json.text.length, `${txt.json.chars} / ${txt.json.text.length}`)
  check('没被截断', txt.json.truncated === false)
  check('warnings 是数组', Array.isArray(txt.json.warnings) && txt.json.warnings.length === 0)

  /* ── 2. .docx ───────────────────────────────────────────────────── */
  console.log('\n— .docx —')
  const docx = await api(srv.url, '/materials/extract', {
    method: 'POST',
    body: { filename: '教学设计.docx', dataBase64: b64(docxBytes) },
  })
  check('返回 200', docx.status === 200, `${docx.status} ${docx.text.slice(0, 160)}`)
  check('kind 是 docx', docx.json.kind === 'docx', docx.json.kind)
  const dtext = docx.json.text || ''
  check('段落变成换行', dtext.includes('第一章 教学目标\n理解'), JSON.stringify(dtext.slice(0, 80)))
  check('标签被去掉了', !/<w:/.test(dtext) && !/<\/?[a-z]+:/.test(dtext), dtext.slice(0, 120))
  check('&amp; 被解码', dtext.includes('理解 & 掌握'), JSON.stringify(dtext.slice(0, 80)))
  check('&lt; &gt; &quot; 被解码', dtext.includes('A <B> "引号"'), JSON.stringify(dtext.slice(0, 120)))
  check('数字实体被解码', dtext.includes('"引号" A'), JSON.stringify(dtext.slice(0, 120)))
  check('<w:tab> 变成制表符', dtext.includes('掌握\t要点'), JSON.stringify(dtext.slice(0, 80)))
  check('<w:br> 变成换行', dtext.includes('换行\n之后'), JSON.stringify(dtext.slice(0, 120)))
  check('表格单元还在', dtext.includes('表格单元'))
  check('标题取自 docProps/core.xml', docx.json.title === '教学设计稿', docx.json.title)

  /* ── 3. .pptx ───────────────────────────────────────────────────── */
  console.log('\n— .pptx —')
  const pptx = await api(srv.url, '/materials/extract', {
    method: 'POST',
    body: { filename: '季度汇报.pptx', dataBase64: b64(pptxBytes) },
  })
  check('返回 200', pptx.status === 200, `${pptx.status} ${pptx.text.slice(0, 160)}`)
  check('kind 是 pptx', pptx.json.kind === 'pptx', pptx.json.kind)
  const ptext = pptx.json.text || ''
  check('每页前面有「第 N 页」标记', /## 第 1 页\n/.test(ptext) && /## 第 2 页\n/.test(ptext) && /## 第 3 页\n/.test(ptext),
    JSON.stringify(ptext.slice(0, 120)))
  check('页与页之间用空行分隔', ptext.includes('\n\n'), JSON.stringify(ptext.slice(0, 160)))
  check('页按数字排序（slide10 排在最后，不按字典序）',
    ptext.indexOf('第二页要点') < ptext.indexOf('第十页要点') && ptext.indexOf('第十页要点') > ptext.indexOf('## 第 3 页'),
    JSON.stringify(ptext))
  check('实体被解码', ptext.includes('副标题 & 说明'), JSON.stringify(ptext.slice(0, 120)))
  check('标题取自 core.xml', pptx.json.title === '季度讲稿', pptx.json.title)

  /* ── 4. .pdf（有文字层）──────────────────────────────────────────── */
  console.log('\n— .pdf（有文字层）—')
  const pdf = await api(srv.url, '/materials/extract', {
    method: 'POST',
    body: { filename: '教学资料.pdf', dataBase64: b64(pdfBytes) },
  })
  check('返回 200', pdf.status === 200, `${pdf.status} ${pdf.text.slice(0, 160)}`)
  check('kind 是 pdf', pdf.json.kind === 'pdf', pdf.json.kind)
  const pdtxt = pdf.json.text || ''
  check('抽到了文字', pdtxt.includes('Hello PDF'), JSON.stringify(pdtxt.slice(0, 120)))
  check('转义括号被还原', pdtxt.includes('Escaped (paren) text'), JSON.stringify(pdtxt.slice(0, 160)))
  check('十六进制字符串被还原', pdtxt.includes('HexText'), JSON.stringify(pdtxt.slice(0, 160)))
  check('TJ 数组的字距被补成空格', pdtxt.includes('Kerned Words'), JSON.stringify(pdtxt.slice(0, 160)))
  check('没被截断', pdf.json.truncated === false)
  check('warnings 为空', (pdf.json.warnings || []).length === 0, JSON.stringify(pdf.json.warnings))

  /* ── 5. .pdf（没有文字层）────────────────────────────────────────── */
  console.log('\n— .pdf（没有文字层）—')
  const pdfEmpty = await api(srv.url, '/materials/extract', {
    method: 'POST',
    body: { filename: '扫描件.pdf', dataBase64: b64(pdfNoTextBytes) },
  })
  check('仍然返回 200（不假装失败）', pdfEmpty.status === 200, `${pdfEmpty.status} ${pdfEmpty.text.slice(0, 160)}`)
  check('ok 为 true', pdfEmpty.json.ok === true)
  check('text 是空串', pdfEmpty.json.text === '', JSON.stringify(pdfEmpty.json.text))
  check('chars 是 0', pdfEmpty.json.chars === 0, String(pdfEmpty.json.chars))
  check('warnings 说清是没有文字层',
    (pdfEmpty.json.warnings || []).some((w) => /没有可提取的文字层/.test(w) && /扫描件/.test(w)),
    JSON.stringify(pdfEmpty.json.warnings))

  /* ── 6. 不支持的扩展名 ───────────────────────────────────────────── */
  console.log('\n— 不支持的类型与坏文件 —')
  const badExt = await api(srv.url, '/materials/extract', {
    method: 'POST',
    body: { filename: '讲义.exe', dataBase64: b64(Buffer.from('MZ')) },
  })
  check('不支持的扩展名 → 400', badExt.status === 400, `${badExt.status} ${badExt.text.slice(0, 160)}`)
  check('错误码是 unsupported-material', badExt.json.error === 'unsupported-material', badExt.json.error)
  check('错误里列出了支持的类型',
    ['.txt', '.md', '.docx', '.pptx', '.pdf'].every((ext) => (badExt.json.detail || '').includes(ext)),
    badExt.json.detail)
  check('错误是同一种 JSON 形状', badExt.json.ok === false && typeof badExt.json.detail === 'string')

  /* ── 7. 非法 base64 / 空文件 / 坏文件 ────────────────────────────── */
  const badB64 = await api(srv.url, '/materials/extract', {
    method: 'POST',
    body: { filename: '讲义.txt', dataBase64: '这不是 base64!!!' },
  })
  check('非法 base64 → 400', badB64.status === 400 && badB64.json.error === 'bad-base64',
    `${badB64.status} ${badB64.json.error}`)

  const emptyB64 = await api(srv.url, '/materials/extract', {
    method: 'POST',
    body: { filename: '讲义.txt', dataBase64: '=' },
  })
  check('空文件 → 400', emptyB64.status === 400 && emptyB64.json.error === 'empty-file',
    `${emptyB64.status} ${emptyB64.json.error}`)

  const nothing = await api(srv.url, '/materials/extract', {
    method: 'POST',
    body: { filename: '讲义.txt' },
  })
  check('既没有文件也没有文本 → 400', nothing.status === 400, `${nothing.status} ${nothing.text.slice(0, 120)}`)

  const notZip = await api(srv.url, '/materials/extract', {
    method: 'POST',
    body: { filename: '假的.docx', dataBase64: b64(Buffer.from('这不是 zip')) },
  })
  check('不是合法 zip → 400', notZip.status === 400 && notZip.json.error === 'bad-zip',
    `${notZip.status} ${notZip.json.error}`)

  const notPdf = await api(srv.url, '/materials/extract', {
    method: 'POST',
    body: { filename: '假的.pdf', dataBase64: b64(Buffer.from('这不是 PDF')) },
  })
  check('不是合法 pdf → 400', notPdf.status === 400 && notPdf.json.error === 'bad-pdf',
    `${notPdf.status} ${notPdf.json.error}`)

  /* ── 8. Content-Type 不是 JSON ───────────────────────────────────── */
  console.log('\n— 请求形状 —')
  const wrongType = await fetch(`${srv.url}/api/v1/materials/extract`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: 'filename=讲义.txt',
  })
  const wrongTypeBody = await wrongType.json().catch(() => ({}))
  check('Content-Type 不是 JSON → 415', wrongType.status === 415 && wrongTypeBody.error === 'unsupported-media-type',
    `${wrongType.status} ${wrongTypeBody.error}`)

  const textDirect = await api(srv.url, '/materials/extract', {
    method: 'POST',
    body: { filename: '直接粘的.md', text: '一段直接粘过来的文字\n\n\n\n第二段' },
  })
  check('只给 text 也能用', textDirect.status === 200 && textDirect.json.text.includes('一段直接粘过来的文字'),
    `${textDirect.status} ${textDirect.text.slice(0, 160)}`)
  check('连续空行被压到最多两段（与 core/material.mjs 同一套规则）',
    !/\n{4,}/.test(textDirect.json.text || '') && (textDirect.json.text || '').includes('\n\n'),
    JSON.stringify(textDirect.json.text))

  /* ── 9. 清洗规则与 /outlines 一致 ───────────────────────────────── */
  console.log('\n— 清洗规则 —')
  const cleaned = cleanText('第一行  \r\n第二行\u200b\n\n\n\n\n第三行')
  check('行尾空白与零宽字符被去掉', cleaned === '第一行\n第二行\n\n\n第三行', JSON.stringify(cleaned))
  check('换行统一成 \\n', !cleaned.includes('\r'))

  const direct = extractMaterial({ filename: 'x.txt', text: 'abc' })
  check('core 函数与接口给的是同一套结果',
    direct.ok === true && direct.kind === 'txt' && direct.text === 'abc' && direct.chars === 3,
    JSON.stringify(direct))

  const long = extractMaterial({ filename: 'x.txt', text: 'x'.repeat(50000) })
  check('超长材料被截断并说明', long.truncated === true && long.text.length === 40000
    && (long.warnings || []).some((w) => /太长/.test(w)),
    `${long.text.length} / ${JSON.stringify(long.warnings)}`)

  /* ── 10. 文件太大 → 413（不必真传几十 MB，core 层直接验）─────────── */
  console.log('\n— 体积上限 —')
  let tooBig = null
  try {
    extractMaterial({ filename: '大文件.pdf', dataBase64: b64(Buffer.alloc(4000)) }, { maxBytes: 16 })
  } catch (e) { tooBig = e }
  check('文件太大 → 413', tooBig && tooBig.status === 413 && tooBig.code === 'material-too-large',
    tooBig ? `${tooBig.status} ${tooBig.code}` : '没有抛错')
  check('413 说清上限是多少', tooBig && /上限/.test(tooBig.detail || ''), tooBig && tooBig.detail)
} catch (e) {
  failures.push(`脚本异常：${e && e.message ? e.message : e}`)
  console.log('  ✗ FAIL  脚本异常 — ' + (e && e.stack ? e.stack : e))
} finally {
  for (const c of cleanups) { try { await c() } catch { /* ignore */ } }
}

console.log(`\n结果：${pass} 条通过，${failures.length} 条失败`)
if (failures.length) {
  for (const f of failures) console.log('  - ' + f)
  process.exitCode = 1
}
