/* 探针：桥接转换器打包 → 加载 → 读一个 pptx */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { loadConvert } from '../bridge/lib/convert.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = path.join(ROOT, 'tmp', 'bridge-probe');
fs.mkdirSync(tmpDir, { recursive: true });

const r = await loadConvert({ root: ROOT, tmpDir });
console.log('loadConvert ok =', r.ok, r.error || '');
if (!r.ok) process.exit(1);
console.log('exports =', Object.keys(r.mod).join(','));

const file = process.argv[2];
if (file) {
  const bytes = new Uint8Array(fs.readFileSync(file));
  const { doc, report } = await r.mod.convertPptx(bytes);
  console.log('slides =', (doc.slides || []).length, ' format =', doc.format);
  const kinds = {};
  for (const s of doc.slides || []) for (const e of s.elements || []) kinds[e.type] = (kinds[e.type] || 0) + 1;
  console.log('kinds =', JSON.stringify(kinds));
  const agg = {};
  for (const e of (report.entries || [])) { const k = e.code + ' [' + e.verdict + ']'; agg[k] = (agg[k] || 0) + 1; }
  console.log('report =', JSON.stringify(agg, null, 1));
}
