#!/usr/bin/env node
/* ============================================================================
   scripts/test-all.mjs — 跑全部验收
   ----------------------------------------------------------------------------
   只跑当前引擎的七组（新外壳 + 本地桥的 PPTX 闭环 + 生成入口 + 真点一次
   「生成演示文稿」）。legacy/ 下那套上一代 DOM 编辑器已经退役：文件留着
   （WizDeck-PPT.html 和 legacy/build 仍是宿主 postMessage 协议的实现），但它
   自己的 8 套回归不再进这条链——要跑得手动 node legacy/tools/*.mjs。

   全部跑完再汇总：任何一组失败都算失败，中途不退出——后面的组可能同样
   受同一个原因影响，全跑完才能看出是不是全局性问题。

   用法：node scripts/test-all.mjs
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const GROUPS = [
  { name: '外壳冒烟', cmd: ['scripts/test-shell-boot.mjs'] },
  { name: '品牌', cmd: ['scripts/test-brand.mjs'] },
  { name: '桥的 PPTX 往返', cmd: ['scripts/test-bridge-pptx.mjs'] },
  { name: '公式导入', cmd: ['scripts/test-formula-import.mjs'] },
  { name: '高保真导出', cmd: ['scripts/test-hifidelity-export.mjs'] },
  { name: '生成入口', cmd: ['scripts/test-generate.mjs'] },
  { name: '生成按钮（真点一次）', cmd: ['scripts/test-generate-ui.mjs'] },
];

const results = [];
for (const g of GROUPS) {
  const script = path.join(ROOT, g.cmd[0]);
  if (!fs.existsSync(script)) {
    results.push({ name: g.name, ok: false, note: '脚本不存在' });
    continue;
  }
  process.stdout.write(`\n${'═'.repeat(64)}\n▶ ${g.name}\n${'═'.repeat(64)}\n`);
  const r = spawnSync(process.execPath, g.cmd, { cwd: ROOT, stdio: 'inherit' });
  results.push({ name: g.name, ok: r.status === 0, code: r.status });
}

console.log(`\n${'═'.repeat(64)}\n汇总\n${'═'.repeat(64)}`);
for (const r of results) {
  console.log(`  ${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `  (退出码 ${r.code ?? '?'})`}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length ? '✗' : '✓'} ${results.length - failed.length}/${results.length} 组通过`);
process.exit(failed.length === 0 ? 0 : 1);
