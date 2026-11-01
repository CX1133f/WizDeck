#!/usr/bin/env node
/* ============================================================================
   scripts/test-shell-boot.mjs — 单文件外壳冒烟
   ----------------------------------------------------------------------------
   验证「构建产物」这件事本身，而不是某个功能：

     1. 产物存在，且外壳自包含（没有外部 script/style/font 引用）
     2. 文档块在文件里，id 与 MIME 正确，JSON 可解析，format 是新标识
     3. 外壳在 headless Chrome 里真的挂载起来：window.wizdeck 存在、
        有可用的 starter deck、页面无控制台错误
     4. 旧的 window.bento 别名仍然在（agent 脚本的兼容桥）

   用法：node scripts/test-shell-boot.mjs [外壳路径]
   ========================================================================== */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHELL = process.argv[2] || path.join(ROOT, 'slides', 'dist-single', 'WizDeck.wizdeck.html');
const CHROME = process.env.WD_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.WD_SHELL_PORT || 9583);

/* 版本号的唯一来源。构建期 vite 把它烘进 __APP_VERSION__，About 面板、页脚、
   更新检查读的都是那一个值；package-lock 里必须跟它一致，免得出现
   「徽章是新版、页脚还是旧版」。 */
const APP_VERSION = (() => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'slides', 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'slides', 'package-lock.json'), 'utf8'));
  if (lock.version !== pkg.version || (lock.packages && lock.packages[''] && lock.packages[''].version !== pkg.version)) {
    console.error(`  版本号不一致：package ${pkg.version} / lock ${lock.version} / lock.packages ${lock.packages && lock.packages[''] ? lock.packages[''].version : '?'}`);
    process.exit(1);
  }
  return pkg.version;
})();

let pass = 0;
const failures = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? '   ' + detail : '')); }
};

/* ── 1. 文件与自包含 ─────────────────────────────────────────────────── */
console.log('\n— 文件与自包含 —');
check('外壳存在', fs.existsSync(SHELL), SHELL);
if (!fs.existsSync(SHELL)) {
  console.log(`\n✗ ${pass} 通过, ${failures.length} 失败`);
  process.exit(1);
}
const html = fs.readFileSync(SHELL, 'utf8');
console.log(`  体积 ${(Buffer.byteLength(html) / 1024).toFixed(1)} KB`);

const externalRefs = html.match(/(?:src|href)\s*=\s*["'](?:https?:)?\/\/[^"']+/gi) || [];
check('无外部脚本/样式引用', externalRefs.length === 0, externalRefs.slice(0, 3).join(' | '));
check('无外部样式表链接', !/<link[^>]+rel=["']stylesheet["']/i.test(html));

/* ── 2. 文档块 ───────────────────────────────────────────────────────── */
console.log('\n— 文档块 —');
const blockRe = /<script type="application\/wizdeck\+json" id="wizdeck-doc">([\s\S]*?)<\/script>/;
const m = blockRe.exec(html);
check('文档块存在且 MIME/id 正确', !!m);
if (m) {
  const raw = m[1].trim();
  /* An EMPTY block is the fresh-shell state, not a defect: the shell boots the
     starter deck and writes the document into the block on the first save
     (docs/upstream-bento/architecture.md §1). A non-empty block must parse. */
  if (raw === '') {
    check('文档块为空（新壳，运行时载入 starter deck）', true);
    console.log('  （空文档块：运行时由 starter deck 填充）');
  } else {
    let doc = null;
    try { doc = JSON.parse(raw); } catch (e) { /* reported below */ }
    check('文档块 JSON 可解析', !!doc, doc ? '' : 'parse failed');
    if (doc) {
      check('format = wizdeck/slides', doc.format === 'wizdeck/slides', String(doc.format));
      check('有 slides 数组', Array.isArray(doc.slides) && doc.slides.length > 0,
        Array.isArray(doc.slides) ? `${doc.slides.length} 页` : 'no slides');
    }
  }
  check('文档块内无字面量 </script>', !m[1].includes('</script'));
}

/* ── 3. 运行时 ───────────────────────────────────────────────────────── */
console.log('\n— 运行时（headless Chrome）—');
if (!fs.existsSync(CHROME)) {
  check('Chrome 可用', false, CHROME);
} else {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wizdeck-shell-'));
  const child = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=' + PORT, '--user-data-dir=' + userDir,
    '--window-size=1600,950', '--allow-file-access-from-files', 'about:blank',
  ], { stdio: 'ignore' });

  const cleanup = () => {
    try { child.kill(); } catch { /* ignore */ }
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  process.on('exit', cleanup);

  try {
    const wsUrl = await (async () => {
      const deadline = Date.now() + 30000;
      let last;
      while (Date.now() < deadline) {
        try {
          const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
          const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (page) return page.webSocketDebuggerUrl;
        } catch (e) { last = e; }
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error('无法连接 Chromium: ' + (last && last.message));
    })();

    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error('WebSocket 连接失败')), { once: true });
    });

    let id = 0;
    const pending = new Map();
    const consoleErrors = [];
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id !== undefined) {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        consoleErrors.push((msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails || {};
        consoleErrors.push((d.exception && d.exception.description) || d.text || 'unknown');
      }
    });
    const send = (method, params = {}) => {
      const mid = ++id;
      return new Promise((res, rej) => {
        pending.set(mid, { res, rej });
        ws.send(JSON.stringify({ id: mid, method, params }));
        setTimeout(() => {
          if (pending.has(mid)) { pending.delete(mid); rej(new Error('CDP 超时: ' + method)); }
        }, 60000);
      });
    };
    const ev = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error('页面异常: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
      }
      return r.result.value;
    };

    await send('Runtime.enable');
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 950, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: pathToFileURL(SHELL).href });

    const ready = await ev(`(async () => {
      const end = Date.now() + 25000;
      while (Date.now() < end) {
        if (window.wizdeck && window.wizdeck.doc) return true;
        await new Promise(r => setTimeout(r, 150));
      }
      return false;
    })()`);
    check('外壳挂载完成（window.wizdeck.doc）', ready === true);

    if (ready) {
      const info = await ev(`(() => {
        const w = window.wizdeck;
        return {
          format: w.format,
          slides: (w.doc && w.doc.slides || []).length,
          hasAlias: !!window.bento,
          aliasSame: window.bento === w,
          hasSerialize: typeof w.serialize === 'function',
          hasLoadDoc: typeof w.loadDoc === 'function',
          hasMeasure: typeof w.measure === 'function',
          title: document.title,
          version: (w.updates && w.updates.version) || '',
        };
      })()`);
      check('window.wizdeck.format 正确', info.format === 'wizdeck/slides', String(info.format));
      check('starter deck 有页面', info.slides > 0, `${info.slides} 页`);
      check('window.bento 兼容别名存在', info.hasAlias === true);
      check('别名与主对象同一引用', info.aliasSame === true);
      check('serialize() 可用', info.hasSerialize === true);
      check('loadDoc() 可用', info.hasLoadDoc === true);
      check('measure() 可用', info.hasMeasure === true);
      /* 版本号只有一个来源：slides/package.json。构建期把它烘进 __APP_VERSION__，
         About 面板、页脚、更新检查全读那一个值。这里把它跟运行时实际值对齐，
         免得出现「徽章是新版、页脚还是旧版」。 */
      check('运行时版本号 = slides/package.json', info.version === APP_VERSION, `运行时 ${info.version} / package ${APP_VERSION}`);
      console.log(`  标题: ${info.title}`);
    }

    await new Promise((r) => setTimeout(r, 800));
    check('无控制台错误', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));
    ws.close();
  } catch (e) {
    check('运行时检查完成', false, e && e.message);
  }
}

console.log(`\n${failures.length ? '✗' : '✓'} ${pass} 通过, ${failures.length} 失败`);
failures.forEach((f) => console.log('   - ' + f));
process.exit(failures.length === 0 ? 0 : 1);
