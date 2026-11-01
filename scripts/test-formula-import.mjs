#!/usr/bin/env node
/* ============================================================================
   scripts/test-formula-import.mjs — 公式导入回归
   ----------------------------------------------------------------------------
   验证三件事，缺一不可：

     1. **公式没有变成图片。** PowerPoint 把方程存在 mc:AlternateContent 的
        Choice（Requires="a14"，可编辑的方程）里，Fallback 里是同一张方程的
        图片。一个按「永远取 Fallback」解析 mc 的转换器，会把方程悄悄变成
        图片。这份素材的 Fallback 里写着 "E2=mc2"——取错了，一测就知道。

     2. **公式成了 LaTeX，而且落在该在的位置。** 块级公式在自己的文本框里，
        行内公式夹在句子中间。断言的是具体的 LaTeX 字符串，不是「有公式」。

     3. **公式真的画出来了。** 把导入结果塞回外壳，在 headless Chrome 里看
        DOM：必须是 MathML（math / mi / mo 节点），不是一串 "$…$" 原文。
        前两条只证明文档里有对的东西，第三条证明引擎真的认它。

   用法：node scripts/test-formula-import.mjs
   ========================================================================== */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureBridge } from './lib/bridge.mjs';
import { buildFormulaDeck, EXPECTED } from './lib/fixture-pptx.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHELL = path.join(ROOT, 'slides', 'dist-single', 'WizDeck.wizdeck.html');
const CHROME = process.env.WD_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.WIZDECK_PORT || 4189);
/* Chrome 的 DevTools 端口与桥的端口分开：4190 在这台机器上被别的进程占着，
   占了不会报错，只会静悄悄地连不上。 */
const CDP_PORT = Number(process.env.WIZDECK_CDP_PORT || 4193);

let pass = 0;
const failures = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? '   ' + detail : '')); }
};

console.log('\n— 素材 —');
const deck = await buildFormulaDeck();
console.log(`  最小 pptx ${deck.length} B`);
check('素材是 zip', deck[0] === 0x50 && deck[1] === 0x4b);

const bridge = await ensureBridge({ port: PORT });
let doc = null;
let report = null;

try {
  console.log('\n— 导入 —');
  const res = await fetch(bridge.base + '/pptx-import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
    body: deck,
  });
  const data = await res.json();
  check('导入返回 ok', data && data.ok === true, JSON.stringify(data).slice(0, 300));
  doc = data && data.doc;
  report = data && data.report;

  const texts = (doc && doc.slides[0].elements || []).filter((e) => e.type === 'text');
  const htmls = texts.map((e) => e.html);
  console.log('  文本元素：' + JSON.stringify(htmls));

  const block = htmls.find((h) => h.includes('$$'));
  check('块级公式在文本里', !!block, htmls.join(' | '));
  check('块级 LaTeX 正确', !!block && block.includes(EXPECTED.block), block || '(没有)');

  const inline = htmls.find((h) => h.includes('$') && !h.includes('$$'));
  check('行内公式在文本里', !!inline, htmls.join(' | '));
  check('行内 LaTeX 正确', !!inline && inline.includes(EXPECTED.inline), inline || '(没有)');
  check('行内公式夹在句子里', !!inline && /当\s*\$/.test(inline) && /\$\s*时成立/.test(inline), inline || '(没有)');

  check('Fallback 的文字没有混进来', !htmls.some((h) => h.includes('E2=mc2')), htmls.join(' | '));

  /* The paragraph-level mc carrier: the Choice holds the equation, the
     Fallback holds the same equation as plain text. The Choice must win. */
  const blockCount = htmls.filter((h) => h.includes(EXPECTED.block)).length;
  check('两个块级公式都在（直接载体 + mc 包装）', blockCount === 2, `找到 ${blockCount} 个：${htmls.join(' | ')}`);

  const codes = ((report && report.entries) || []).map((e) => e.code);
  console.log('  报告：' + JSON.stringify((report && report.entries) || []));
  check('报告写了 formula-as-latex', codes.includes('formula-as-latex'), codes.join(', '));

  const mathText = texts.find((e) => e.html.includes('$$'));
  check('公式元素的字号有值', !!mathText && mathText.fontSize > 0, String(mathText && mathText.fontSize));
  check('公式元素的颜色有值', !!mathText && !!mathText.color, String(mathText && mathText.color));
} finally {
  await bridge.stop();
}

/* ── 外壳里真的画出来了吗 ─────────────────────────────────────────────── */
console.log('\n— 外壳渲染 —');
if (!fs.existsSync(SHELL)) {
  check('外壳存在', false, SHELL);
} else if (!fs.existsSync(CHROME)) {
  check('Chrome 可用', false, CHROME);
} else {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wizdeck-formula-'));
  const chromeLog = [];
  const child = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=' + (CDP_PORT), '--user-data-dir=' + userDir,
    '--window-size=1600,950', '--allow-file-access-from-files', 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => chromeLog.push(String(d)));
  child.stderr.on('data', (d) => chromeLog.push(String(d)));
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
          const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
          const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (page) return page.webSocketDebuggerUrl;
        } catch (e) { last = e; }
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error('无法连接 Chromium: ' + (last && last.message) + '\nchrome: ' + chromeLog.join('').slice(-500));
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
    check('外壳挂载完成', ready === true);
    if (ready && doc) {
      await ev(`(async () => {
        /* loadDoc takes a JSON STRING, not an object — pass the document
           serialized TWICE: once into the expression, once as the argument. */
        window.wizdeck.loadDoc(${JSON.stringify(JSON.stringify(doc))});
        await new Promise(r => setTimeout(r, 1500));
        return true;
      })()`);

      const dom = await ev(`(() => {
        /* 只看公式自己：整页扫 "$$" 会扫到别处（文档块、别的页的残留），
           那是误报，不是公式没渲染。 */
        const maths = Array.from(document.querySelectorAll('math'));
        const SUM = '\\u2211';      /* ∑ */
        const ALPHA = '\\u03b1';    /* α */
        const BETA = '\\u03b2';     /* β */
        const sumMaths = maths.filter((m) => (m.textContent || '').includes(SUM));
        const inlMaths = maths.filter((m) => (m.textContent || '').includes(ALPHA));
        /* 公式所在的容器里如果还有 "$"，说明有一半没渲染 */
        const holders = maths
          .map((m) => m.closest('div,section,p') || m.parentElement)
          .filter(Boolean);
        const rawHolders = holders.filter((n) => (n.textContent || '').includes('$'));
        return {
          mathCount: maths.length,
          slideCount: (window.wizdeck && window.wizdeck.doc ? window.wizdeck.doc.slides.length : 0),
          sumMaths: sumMaths.length,
          sumHtml: sumMaths[0] ? sumMaths[0].outerHTML.slice(0, 300) : '',
          inlineAlpha: inlMaths.length,
          inlineBeta: inlMaths.filter((m) => (m.textContent || '').includes(BETA)).length,
          rawHolders: rawHolders.length,
          rawSnippet: rawHolders[0] ? (rawHolders[0].textContent || '').slice(0, 120) : '',
        };
      })()`);
      console.log('  DOM：' + JSON.stringify(dom));
      check('画出了 MathML 节点', dom.mathCount > 0, JSON.stringify(dom));
      check('文档确实被换成了导入的那份', dom.slideCount === 1, String(dom.slideCount));
      check('块级公式渲染成了求和号', dom.sumMaths > 0, dom.sumHtml);
      check('行内公式渲染出了 α 与 β', dom.inlineAlpha > 0 && dom.inlineBeta > 0, JSON.stringify(dom));
      check('公式容器里没有残留的 $ 记号', dom.rawHolders === 0, dom.rawSnippet);
    }
    ws.close();
  } catch (e) {
    check('外壳渲染检查完成', false, e && e.message);
  }
}

console.log(`\n${failures.length ? '✗' : '✓'} ${pass} 通过, ${failures.length} 失败`);
failures.forEach((f) => console.log('   - ' + f));
process.exit(failures.length === 0 ? 0 : 1);
