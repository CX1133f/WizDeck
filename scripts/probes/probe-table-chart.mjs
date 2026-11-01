/* 探针：表格与图表导入的**内容**核对（不是只看有没有元素） */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConvert } from '../bridge/lib/convert.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = path.join(ROOT, 'tmp', 'bridge-probe');
fs.mkdirSync(tmpDir, { recursive: true });

const r = await loadConvert({ root: ROOT, tmpDir });
if (!r.ok) { console.error(r.error); process.exit(1); }

const file = process.argv[2];
const bytes = new Uint8Array(fs.readFileSync(file));
const { doc } = await r.mod.convertPptx(bytes);

for (const s of doc.slides || []) {
  for (const e of s.elements || []) {
    if (e.type === 'table') {
      console.log(`\n=== 表格 ${e.id} ===`);
      console.log(`  位置 ${e.x},${e.y} ${e.w}×${e.h}  header=${e.header}`);
      console.log(`  列宽权重: ${JSON.stringify(e.columns.map((c) => c.w))}`);
      console.log(`  样式: fontSize=${e.style.fontSize} headerBg=${e.style.headerBg} border=${e.style.borderColor} color=${e.style.color}`);
      console.log(`  行数 ${e.rows.length}`);
      e.rows.forEach((row, i) => {
        console.log(`   行${i}: ` + row.cells.map((c) => JSON.stringify(c.html)).join(' | ') +
          (row.cells[0] && row.cells[0].bold ? '  [粗体]' : '') +
          (row.cells[0] && row.cells[0].bg ? `  [底色${row.cells[0].bg}]` : ''));
      });
    }
    if (e.type === 'chart') {
      console.log(`\n=== 图表 ${e.id} ===`);
      console.log(`  preset=${e.preset}  位置 ${e.x},${e.y} ${e.w}×${e.h}`);
      const opt = e.option || {};
      console.log(`  xAxis.data: ${JSON.stringify((opt.xAxis || {}).data)}`);
      for (const s of (opt.series || [])) {
        console.log(`  series "${s.name}" type=${s.type}: ${JSON.stringify(s.data)}`);
      }
    }
  }
}
