/* 导出器冒烟：4 页导入 → 逐页导出 SVG → 结构检查 + 落盘 */
import fs from 'node:fs';
import path from 'node:path';
import { open, ROOT, sleep } from './lib/harness.mjs';

const files = ['slide_02_pain_points.svg', 'slide_03_solution.svg', 'slide_05_roles.svg', 'contract_chart_table.svg'];
const items = files.map((f) => ({
  name: f.replace(/\.svg$/, ''),
  b64: fs.readFileSync(path.join(ROOT, 'fixtures/svg', f)).toString('base64')
}));
const payload = JSON.stringify(items.map((x) => ({ name: x.name, text: Buffer.from(x.b64, 'base64').toString('utf8'), svg: Buffer.from(x.b64, 'base64').toString('utf8') }))).replace(/</g, '\\u003c');

const b = await open({ port: 9485 });
const res = await b.ev(`(async () => {
  const items = ${payload};
  const imp = WD.svgio.importSvgs(items.map(x => ({ name: x.name, svg: x.svg })), { title: 'export-probe' });
  WD.app.loadDeck(imp.deck, 'probe');
  await new Promise(r => setTimeout(r, 600));
  const out = await WD.svgexport.deckToSvgs(imp.deck, {});
  return { slides: out.slides.map(s => ({ name: s.name, len: s.svg.length, head: s.svg.slice(0, 200) })), warnings: out.warnings };
})()`);
console.log('slides', res.slides.map((s) => s.name + ':' + s.len));
console.log('warnings', res.warnings);

const outDir = path.join(ROOT, 'tmp/export');
fs.mkdirSync(outDir, { recursive: true });
const saved = await b.ev(`(async () => {
  const items = ${payload};
  const imp = WD.svgio.importSvgs(items.map(x => ({ name: x.name, svg: x.svg })), { title: 'export-probe' });
  const out = await WD.svgexport.deckToSvgs(imp.deck, {});
  return out.slides.map(s => ({ name: s.name, svg: s.svg }));
})()`);
for (const s of saved) fs.writeFileSync(path.join(outDir, s.name + '.svg'), s.svg, 'utf8');

/* 结构检查：禁忌标签 / 每个 g 都有 bounds / 表格图表 metadata */
for (const s of saved) {
  const svg = s.svg;
  const bad = ['<style', 'class=', 'foreignObject', 'mask=', 'textPath', '<animate', '<script'];
  const hits = bad.filter((t) => svg.includes(t));
  console.log(s.name, 'bad:', hits.length ? hits.join(',') : 'none',
    'groups:', (svg.match(/<g /g) || []).length,
    'bounds:', (svg.match(/data-pptx-bounds=/g) || []).length,
    'replace:', (svg.match(/data-pptx-replace-with="([^"]+)"/g) || []).join(','));
}
/* 渲染导出的 SVG，截图对照 */
for (const [i, s] of saved.entries()) {
  const file = path.join(outDir, s.name + '.svg');
  const wrap = path.join(outDir, 'wrap-' + (i + 1) + '.html');
  fs.writeFileSync(wrap, '<!doctype html><html><body style="margin:0;background:#fff;overflow:hidden">' +
    '<img src="file:///' + file.split(path.sep).join('/') + '" style="display:block;width:100vw;height:auto"></body></html>', 'utf8');
  await b.send('Page.navigate', { url: 'file:///' + wrap.split(path.sep).join('/') });
  await sleep(500);
  await b.shot('tmp/export-render-p' + (i + 1) + '.png');
}
b.close();
process.exit(0);
