#!/usr/bin/env node
/* ============================================================================
   scripts/test-bridge-pptx.mjs — 本地桥的 PPTX 往返
   ----------------------------------------------------------------------------
   验收「生成原生 PPT 直接在 WizDeck 里查看编辑」这条闭环的机器侧：

     1. 桥起来了，/health 报出 TS 转换器可用
     2. POST /pptx-import  一个 .pptx  → 拿到可编辑的文档 JSON
     3. POST /pptx-export  该文档 JSON → 拿到 .pptx 字节（zip 魔数正确）
     4. 再把导出的 .pptx 导回来 → 页数一致（往返不丢页）
     5. 文档里的元素类型被如实报告（表格/图表当前会出现在 dropped 里 ——
        这是导入侧待补的缺口，本测试把它显式记下来，而不是假装它不存在）

   用法：node scripts/test-bridge-pptx.mjs [样本.pptx]
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.WIZDECK_PORT || 4189);
const BASE = `http://127.0.0.1:${PORT}`;
const SAMPLE = process.argv[2] || path.join(ROOT, 'tmp', 'engine-test', 'engine-test.pptx');

let pass = 0;
const failures = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? '   ' + detail : '')); }
};

if (!fs.existsSync(SAMPLE)) {
  console.error(`找不到样本 ${SAMPLE} —— 先跑 tools/engine-test.mjs 生成一个`);
  process.exit(1);
}

/**
 * The names inside a zip, read from the CENTRAL DIRECTORY (not the local
 * headers): the central directory is the one that always lists every entry
 * with its true size. A local-header scan misses entries whose sizes are
 * deferred, which is exactly what a streaming producer writes.
 */
function zipEntryNames(buf) {
  const dir = zipCentral(buf);
  if (!dir) return [];
  const names = [];
  let off = dir.offset;
  for (let i = 0; i < dir.count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    names.push(buf.toString('utf8', off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

/** The central directory: { count, offset } or null. */
function zipCentral(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 65558; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  return { count: buf.readUInt16LE(eocd + 10), offset: buf.readUInt32LE(eocd + 16) };
}

/**
 * One zip entry's bytes, by name. The central directory carries the local
 * header's OFFSET; the local header carries the name and extra lengths, which
 * may differ from the central copy's (Zip64) — so both are read.
 */
function zipRead(buf, name) {
  const dir = zipCentral(buf);
  if (!dir) return null;
  let off = dir.offset;
  for (let i = 0; i < dir.count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const entryName = buf.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;
    if (entryName !== name) continue;
    if (buf.readUInt32LE(localOff) !== 0x04034b50) return null;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const method = buf.readUInt16LE(localOff + 8);
    const compSize = buf.readUInt32LE(off - (46 + nameLen + extraLen + commentLen) + 20);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    if (method === 0) return raw;
    if (method === 8) {
      /* raw deflate — inflate with the platform's own */
      try { return require('node:zlib').inflateRawSync(raw); } catch { return null; }
    }
    return null;
  }
  return null;
}

/* ── 起桥 ───────────────────────────────────────────────────────────── */
console.log('\n— 启动本地桥 —');const bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'serve.mjs')], {
  cwd: ROOT,
  env: { ...process.env, WIZDECK_PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const bridgeLog = [];
bridge.stdout.on('data', (d) => bridgeLog.push(d.toString()));
bridge.stderr.on('data', (d) => bridgeLog.push('[err] ' + d.toString()));
const stop = () => { try { bridge.kill(); } catch { /* ignore */ } };
process.on('exit', stop);

async function waitUp() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return await r.json();
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('桥未启动:\n' + bridgeLog.join(''));
}

let health;
try {
  health = await waitUp();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
console.log(`  桥已就绪 pid=${health.pid}`);
check('/health 可用', health.ok === true);
check('TS 转换器可用', health.convert && health.convert.ok === true,
  health.convert ? health.convert.error : 'no convert field');
check('PPTX 导入能力已报告', health.features && health.features.pptxImport === true);
check('PPTX 导出能力已报告', health.features && health.features.pptxExport === true);
console.log(`  Python 编译器：${health.python && health.python.ok ? '可用' : '不可用（不影响零依赖路线）'}`);

/* ── 导入 ───────────────────────────────────────────────────────────── */
console.log('\n— PPTX 导入 —');
const bytes = fs.readFileSync(SAMPLE);
let imported;
try {
  const r = await fetch(`${BASE}/pptx-import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes,
  });
  imported = await r.json();
  check('导入返回 ok', imported.ok === true, imported.error || imported.detail || '');
} catch (e) {
  check('导入请求成功', false, e.message);
}
if (imported && imported.ok) {
  check('拿到文档', !!imported.doc && imported.doc.format === 'wizdeck/slides',
    imported.doc ? `format=${imported.doc.format}` : 'no doc');
  check('页数 > 0', imported.slides > 0, `${imported.slides} 页`);
  const kinds = {};
  for (const s of imported.doc.slides || []) {
    for (const e of s.elements || []) kinds[e.type] = (kinds[e.type] || 0) + 1;
  }
  console.log('  元素类型:', JSON.stringify(kinds));
  const agg = {};
  for (const e of ((imported.report && imported.report.entries) || [])) {
    const k = `${e.code} [${e.verdict}]`;
    agg[k] = (agg[k] || 0) + 1;
  }
  console.log('  转换报告:', JSON.stringify(agg));
  check('形状与文字已转成元素', (kinds.shape || 0) + (kinds.text || 0) > 0);
  check('转换报告已随文档返回', !!imported.report);
}

/* ── 导出 ───────────────────────────────────────────────────────────── */
console.log('\n— PPTX 导出 —');
if (imported && imported.ok) {
  const r = await fetch(`${BASE}/pptx-export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ doc: imported.doc, title: imported.doc.title || 'roundtrip' }),
  });
  check('导出返回 200', r.ok, `status ${r.status}`);
  const out = Buffer.from(await r.arrayBuffer());
  check('产物是 zip（pptx）', out.length > 4 && out[0] === 0x50 && out[1] === 0x4b,
    `magic=${out.slice(0, 2).toString('hex')} size=${out.length}`);
  console.log(`  体积 ${(out.length / 1024).toFixed(1)} KB`);

  /* The point of the export is that the deck's structures come out as
     NATIVE PowerPoint objects, not pictures of them. A TABLE is inline in the
     slide XML (a:tbl inside a p:graphicFrame — a separate ppt/tables/*.xml
     part only exists for a table with an embedded workbook); a CHART is a
     separate part (ppt/charts/chartN.xml) referenced by r:id. So look for
     each where OOXML actually puts it. */
  const names = zipEntryNames(out);
  const chartParts = names.filter((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n));
  const slideParts = names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
  let inlineTables = 0;
  let chartRefs = 0;
  for (const sp of slideParts) {
    const xml = zipRead(out, sp);
    if (!xml) continue;
    const s = xml.toString('utf8');
    inlineTables += (s.match(/<a:tbl>/g) || []).length;
    chartRefs += (s.match(/<c:chart /g) || []).length;
  }
  console.log(`  包内：表格部件 ${names.filter((n) => /^ppt\/tables\/table\d+\.xml$/.test(n)).length} 个，图表部件 ${chartParts.length} 个，slide 内联表格 ${inlineTables} 个，图表引用 ${chartRefs} 处`);
  if (imported.doc) {
    const wantTable = imported.doc.slides.some((s) => (s.elements || []).some((e) => e.type === 'table'));
    const wantChart = imported.doc.slides.some((s) => (s.elements || []).some((e) => e.type === 'chart'));
    if (wantTable) check('导出的 pptx 含原生表格（slide 内 a:tbl）', inlineTables > 0,
      `文档里有表格，但 slide XML 里没有 <a:tbl>`);
    if (wantChart) {
      check('导出的 pptx 含原生图表部件', chartParts.length > 0,
        `文档里有图表，但包里没有 ppt/charts/*.xml`);
      check('slide 引用了图表部件', chartRefs > 0, 'slide XML 里没有 <c:chart r:id>');
    }
  }

  /* ── 往返：把导出的再导回来 ─────────────────────────────────────── */
  console.log('\n— 往返（导出 → 再导入）—');
  const r2 = await fetch(`${BASE}/pptx-import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: out,
  });
  const back = await r2.json();
  check('再导入成功', back.ok === true, back.error || back.detail || '');
  if (back.ok) {
    check('往返页数一致', back.slides === imported.slides,
      `导出 ${imported.slides} 页 → 导回 ${back.slides} 页`);
    console.log(`  ${imported.slides} 页 → 导出 → ${back.slides} 页`);
  }
}

console.log(`\n${failures.length ? '✗' : '✓'} ${pass} 通过, ${failures.length} 失败`);
failures.forEach((f) => console.log('   - ' + f));
stop();
process.exit(failures.length === 0 ? 0 : 1);
