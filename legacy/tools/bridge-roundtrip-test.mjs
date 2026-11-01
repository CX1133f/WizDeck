/* 往返验收：旧引擎的 deck → 合同 SVG → 本地桥编译成 PPTX → 桥反编译回 SVG → 浏览器导入成可编辑元素 */
import fs from 'node:fs';
import path from 'node:path';
import { open, ROOT, sleep } from './lib/harness.mjs';
import { ensureBridge, compileSvgs, decompilePptx } from '../../scripts/lib/bridge.mjs';

/* 这条测试以前依赖「上一次跑过什么」：反编译出来的 SVG 是遗留的构建产物，
   得先有人在 4177 上跑着桥、还得有人跑过一次 /decompile-pptx 把 SVG 落到
   tmp/out/decompiled。三个隐式前提，缺一个就是一句「找不到反编译 SVG」。
   现在它自己走完全程：自己起桥 → 旧引擎把 deck 导成合同 SVG → 编译成
   PPTX → 反编译回 SVG → 浏览器导入。中间产物落在 legacy/tmp/out/decompiled，
   肉眼还能对照。 */
const bridge = await ensureBridge({ port: 4177 });

const FIXTURES = [
  'slide_02_pain_points.svg',
  'slide_03_solution.svg',
  'slide_05_roles.svg',
  'contract_chart_table.svg',
];

const b = await open({ port: 9486 });

let items = [];
try {
  /* 1. 旧引擎的 deck → 合同 SVG（1920×1080，与 ppt-master 锁定的画布一致） */
  const svgs = await b.ev(`(async () => {
    const items = ${JSON.stringify(FIXTURES.map((f) => ({
      name: f.replace(/\.svg$/, ''),
      svg: fs.readFileSync(path.join(ROOT, 'fixtures/svg', f), 'utf8'),
    })))};
    const imp = WD.svgio.importSvgs(items, { title: 'roundtrip' });
    WD.app.loadDeck(imp.deck, 'roundtrip');
    await new Promise(r => setTimeout(r, 900));
    const out = await WD.svgexport.deckToSvgs(WD.store.model, {});
    return out.slides.map(s => ({ name: s.name, svg: s.svg }));
  })()`);
  console.log(`合同 SVG：${svgs.length} 页`);

  /* 2. 合同 SVG → PPTX（ppt-master） */
  const compiled = await compileSvgs(bridge.base, { title: 'roundtrip', svgs });
  console.log(`编译成 PPTX：${compiled.bytes.length} B / ${compiled.slides} 页 / ${compiled.ms} ms`);

  /* 3. PPTX → 每页一张自包含 SVG */
  const dec = await decompilePptx(bridge.base, compiled.bytes);
  const slides = dec.slides || [];
  console.log(`反编译回 SVG：${slides.length} 页 / ${dec.ms} ms`);

  const decDir = path.join(ROOT, 'tmp/out/decompiled');
  fs.mkdirSync(decDir, { recursive: true });
  for (const s of slides) {
    fs.writeFileSync(path.join(decDir, `${s.name}.svg`), s.svg, 'utf8');
  }
  items = slides.map((s) => ({ name: s.name, svg: s.svg }));
} catch (err) {
  console.error('往返素材准备失败：' + (err && err.message ? err.message : String(err)));
  b.close();
  await bridge.stop();
  process.exit(1);
}

const payload = JSON.stringify(items).replace(/</g, '\\u003c');

const health = await b.ev(`(async () => {
  const h = await WD.bridge.detect(true);
  return h ? { ok: h.ok, python: h.python && h.python.path, features: h.features } : null;
})()`);
console.log('bridge health from file://:', health);

const res = await b.ev(`(async () => {
  const items = ${payload};
  const imp = WD.svgio.importSvgs(items, { title: 'pptx-roundtrip' });
  WD.app.loadDeck(imp.deck, 'pptx-roundtrip');
  await new Promise(r => setTimeout(r, 900));
  const slides = [];
  WD.store.model.slides.forEach((s, i) => {
    const doc = new DOMParser().parseFromString(s.doc, 'text/html');
    const root = doc.querySelector('[data-wd-root]');
    const all = root ? root.querySelectorAll('[data-wd-added], [data-wd-box]') : [];
    const kinds = {};
    Array.prototype.forEach.call(all, (n) => {
      const k = n.getAttribute('data-wd-added') || n.getAttribute('data-wd-box') || 'node';
      kinds[k] = (kinds[k] || 0) + 1;
    });
    slides.push({ i: i + 1, name: s.name, notes: (s.notes || 0).length, nodes: root ? root.querySelectorAll('*').length : 0, kinds });
  });
  return { slides, warnings: imp.warnings, count: WD.store.count() };
})()`);
console.log('imported:', JSON.stringify(res, null, 2));

/* 截图前两页，肉眼对照 */
for (let i = 0; i < Math.min(2, res.count); i++) {
  await b.ev(`(async () => {
    WD.app._internal.goSlide(${i});
    await new Promise(r => setTimeout(r, 500));
    return WD.store.current;
  })()`);
  await sleep(500);
  await b.shot('tmp/roundtrip-p' + (i + 1) + '.png');
}

const ok = res.count === items.length && res.slides.every((s) => s.nodes > 10) && health && health.ok;
console.log(ok ? '✓ 往返验收通过' : '✗ 往返验收失败');
b.close();
await bridge.stop();
process.exit(ok ? 0 : 1);
