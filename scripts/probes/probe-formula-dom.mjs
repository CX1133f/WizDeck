// 探针：把导入的文档塞进外壳后，DOM 里到底有什么
import { spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureBridge } from '../lib/bridge.mjs';
import { buildFormulaDeck } from '../lib/fixture-pptx.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHELL = path.join(ROOT, 'slides', 'dist-single', 'WizDeck.wizdeck.html');
const CHROME = process.env.WD_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.WIZDECK_PORT || 4189);
const CDP_PORT = Number(process.env.WIZDECK_CDP_PORT || 4193);

const bridge = await ensureBridge({ port: PORT });
const deck = await buildFormulaDeck();
const res = await fetch(bridge.base + '/pptx-import', {
  method: 'POST',
  headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
  body: deck,
});
const data = await res.json();
await bridge.stop();
console.log('导入页数：', data.doc.slides.length, '元素：', JSON.stringify(data.doc.slides[0].elements.map((e) => e.type)));

const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wizdeck-dbg-'));
const child = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=' + CDP_PORT, '--user-data-dir=' + userDir,
  '--window-size=1600,950', '--allow-file-access-from-files', 'about:blank',
], { stdio: 'ignore' });
process.on('exit', () => { try { child.kill(); } catch {} });

const wsUrl = await (async () => {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('no chrome');
})();
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', () => rej(new Error('ws')), { once: true });
});
let id = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  let m; try { m = JSON.parse(ev.data); } catch { return; }
  if (m.id !== undefined) { const p = pending.get(m.id); if (!p) return; pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
});
const send = (method, params = {}) => { const mid = ++id; return new Promise((res, rej) => { pending.set(mid, { res, rej }); ws.send(JSON.stringify({ id: mid, method, params })); setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); rej(new Error('timeout ' + method)); } }, 30000); }); };
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400)); return r.result.value; };

await send('Runtime.enable');
await send('Page.enable');
await send('Page.navigate', { url: pathToFileURL(SHELL).href });
await ev(`(async()=>{const e=Date.now()+20000;while(Date.now()<e){if(window.wizdeck&&window.wizdeck.doc)return true;await new Promise(r=>setTimeout(r,150));}return false;})()`);

console.log('载入前：', JSON.stringify(await ev(`({slides: window.wizdeck.doc.slides.length, maths: document.querySelectorAll('math').length, canvases: document.querySelectorAll('canvas').length})`)));

const loadResult = await ev(`(() => { try { return window.wizdeck.loadDoc(${JSON.stringify(JSON.stringify(data.doc))}); } catch (e) { return { error: String(e && e.message || e) }; } })()`);
console.log('loadDoc 返回：', JSON.stringify(loadResult).slice(0, 800));

await new Promise((r) => setTimeout(r, 1500));
console.log('载入后：', JSON.stringify(await ev(`({
  slides: window.wizdeck.doc.slides.length,
  elements: (window.wizdeck.doc.slides[0].elements||[]).map(e=>e.type),
  htmls: (window.wizdeck.doc.slides[0].elements||[]).filter(e=>e.type==='text').map(e=>e.html),
  maths: document.querySelectorAll('math').length,
  bodyHasSum: document.body.innerHTML.includes('\\u2211'),
  bodyHasFrac: document.body.innerHTML.includes('frac'),
  canvases: document.querySelectorAll('canvas').length,
  stage: !!document.querySelector('#stage'),
})`)));
console.log('页面里所有 math 节点：', JSON.stringify(await ev(`Array.from(document.querySelectorAll('math')).map(m=>m.textContent)`)));
ws.close();
process.exit(0);
