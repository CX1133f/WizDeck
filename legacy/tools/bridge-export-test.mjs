/* 浏览器侧全链路：当前 deck → 合同 SVG → 本地桥 → PPTX 字节 → 再导入 */
import fs from 'node:fs';
import path from 'node:path';
import { open, ROOT, sleep } from './lib/harness.mjs';
import { ensureBridge } from '../../scripts/lib/bridge.mjs';

/* 桥自己起、自己收：以前这条测试假定「已经有人在 4177 上跑着桥」，换个
   环境就断，而且断的时候只会说「连接不上本地桥」。 */
const bridge = await ensureBridge({ port: 4177 });

const files = ['slide_02_pain_points.svg', 'slide_03_solution.svg', 'slide_05_roles.svg', 'contract_chart_table.svg'];
const items = files.map((f) => ({
  name: f.replace(/\.svg$/, ''),
  svg: fs.readFileSync(path.join(ROOT, 'fixtures/svg', f), 'utf8'),
}));
const payload = JSON.stringify(items).replace(/</g, '\\u003c');

const b = await open({ port: 9487 });

const health = await b.ev(`(async () => {
  const h = await WD.bridge.detect(true);
  return h ? h.features : null;
})()`);
console.log('bridge:', health);

await b.ev(`(async () => {
  const imp = WD.svgio.importSvgs(${payload}, { title: 'bridge-export' });
  WD.app.loadDeck(imp.deck, 'probe');
  await new Promise(r => setTimeout(r, 800));
  return WD.store.count();
})()`);

const res = await b.ev(`(async () => {
  window.__dl = null;
  const orig = WD.util.downloadBytes;
  WD.util.downloadBytes = function (bytes, name, mime) {
    window.__dl = { bytes: bytes, len: bytes.length, name: name, mime: mime, magic: String.fromCharCode(bytes[0], bytes[1]) };
  };
  try {
    const r = await WD.bridge.exportPptx({ nativeObjects: true });
    return {
      ok: true,
      result: { slides: r.slides, bytes: r.bytes, ms: r.ms, fileName: r.fileName },
      dl: { len: window.__dl && window.__dl.len, name: window.__dl && window.__dl.name, magic: window.__dl && window.__dl.magic },
    };
  } catch (e) {
    return { ok: false, code: e.code, message: e.message };
  } finally {
    WD.util.downloadBytes = orig;
  }
})()`);
console.log('export:', JSON.stringify(res));

let reimport = null;
if (res.ok && res.dl && res.dl.magic === 'PK') {
  reimport = await b.ev(`(async () => {
    const f = new File([window.__dl.bytes], 'roundtrip.pptx',
      { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
    try {
      const r = await WD.bridge.importPptx(f);
      await new Promise(r => setTimeout(r, 700));
      return { ok: true, slides: r.slides, count: WD.store.count(), names: WD.store.model.slides.map(s => s.name) };
    } catch (e) {
      return { ok: false, code: e.code, message: e.message };
    }
  })()`);
  console.log('reimport:', JSON.stringify(reimport));
  await b.shot('tmp/bridge-reimport.png');
}

console.log('toasts:', await b.ev(`Array.from(document.querySelectorAll('#toasts .toast')).map(n => n.textContent).join(' | ')`));

b.close();
await bridge.stop();
const pass = res.ok && res.dl && res.dl.magic === 'PK' && reimport && reimport.ok && reimport.count === items.length;
console.log(pass ? '✓ 浏览器侧全链路通过' : '✗ 浏览器侧全链路失败');
process.exit(pass ? 0 : 1);
