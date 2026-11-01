/* ============================================================================
   WizDeck-PPT 测试底座
   —— 启动 headless Chrome，用原生 CDP 驱动单文件引擎，零第三方依赖。
   与原 WizDeck/tools 里的探针不同，这里只保留一份 CDP 客户端。
   ========================================================================== */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const CHROME = process.env.WD_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
export const HTML = path.join(ROOT, 'WizDeck-PPT.html');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id !== undefined) {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
      } else if (m.method) {
        (this.handlers.get(m.method) || []).forEach((fn) => fn(m.params));
      }
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); rej(new Error('CDP 超时: ' + method)); }
      }, 60000);
    });
  }
}

async function resolvePageWs(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch (e) { lastErr = e; }
    await sleep(200);
  }
  throw new Error('无法连接 Chromium: ' + (lastErr && lastErr.message));
}

/**
 * 启动浏览器并打开构建产物。
 * @returns {{send:Function, ev:Function, evAsync:Function, shot:Function, logs:string[], errors:string[], close:Function}}
 */
export async function open({ port = 9470, width = 1600, height = 950, file = HTML, url = '' } = {}) {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdppt-'));
  const child = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=' + port, '--user-data-dir=' + userDir,
    `--window-size=${width},${height}`, '--allow-file-access-from-files', 'about:blank',
  ], { stdio: 'ignore' });
  const close = () => {
    try { child.kill(); } catch { /* ignore */ }
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  process.on('exit', close);

  const ws = new WebSocket(await resolvePageWs(port));
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('WebSocket 连接失败')), { once: true });
  });
  const cdp = new CDP(ws);
  const logs = [];
  const errors = [];
  cdp.on('Runtime.consoleAPICalled', (p) => {
    const line = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
    logs.push(line);
    if (p.type === 'error') errors.push(line);
  });
  cdp.on('Runtime.exceptionThrown', (p) => {
    const d = p.params || p;
    errors.push((d.exception && d.exception.description) || d.text || 'unknown exception');
  });

  const send = (m, p = {}) => cdp.send(m, p);
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error('页面异常: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
    }
    return r.result.value;
  };
  const shot = async (outRel) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    const out = path.join(ROOT, outRel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(r.data, 'base64'));
    return out;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: url || pathToFileURL(file).href });

  if (url) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const ready = await ev('document.readyState === "complete"').catch(() => false);
      if (ready) break;
      await sleep(120);
    }
    return { send, ev, shot, logs, errors, close, cdp };
  }

  /* 等引擎注册完 */
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await ev('!!(window.WD && WD.app && WD.store)').catch(() => false)) break;
    await sleep(120);
  }
  await ev('!!(window.WD && WD.app && WD.store)').catch(() => false);

  return { send, ev, shot, logs, errors, close, cdp };
}

/* 引擎进入「舞台就绪且已有页」的状态 */
export async function waitReady(ev, timeoutMs = 20000) {
  return ev(`(async () => {
    const end = Date.now() + ${timeoutMs};
    while (Date.now() < end) {
      if (WD.store.count() > 0 && WD.app.E.stage.ready) return true;
      await new Promise(r => setTimeout(r, 120));
    }
    return false;
  })()`);
}

/* 直接载入一份 deck 模型（绕过文件对话框），并等舞台就绪 */
export async function loadDeck(ev, deck) {
  const ok = await ev(`(async () => {
    WD.app.loadDeck(${JSON.stringify(deck)});
    return true;
  })()`);
  if (!ok) throw new Error('loadDeck 失败');
  if (!(await waitReady(ev))) throw new Error('舞台未就绪');
  return true;
}

/* 断言小工具 */
export function makeChecker() {
  let pass = 0;
  const failures = [];
  const check = (name, cond, detail) => {
    if (cond) { pass++; console.log('  ✓ ' + name); }
    else { failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? '   ' + detail : '')); }
  };
  const report = () => {
    console.log(`\n${failures.length ? '✗' : '✓'} ${pass} 通过, ${failures.length} 失败`);
    failures.forEach((f) => console.log('   - ' + f));
    return failures.length === 0;
  };
  return { check, report, failures };
}
