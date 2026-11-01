#!/usr/bin/env node
/* ============================================================================
   scripts/test-hifidelity-export.mjs — 高保真导出回归
   ----------------------------------------------------------------------------
   验证「双路并存」的第二条路真的通：

     1. **模型 → 合同 SVG。** 表格、图表、公式各自成一个带语义的组
        （data-pptx-replace-with + <metadata type="application/json">），
        普通形状和文字是平铺的根级图元 —— 这是 ppt-master 的合同。
     2. **合同 SVG → ppt-master → .pptx。** 桥的 Python 编译器吃下这些页面，
        产出的 .pptx 里必须有**原生**表格、原生图表、原生公式
        （m:oMath），而不是图片。

   素材是自己造的：一页，带一个标题、一个色块、一张真表格、一张真图表、
   一个块级公式。这样每一步都有确定的东西可以断言。

   用法：node scripts/test-hifidelity-export.mjs
   ========================================================================== */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureBridge } from './lib/bridge.mjs';
import { readZip } from '../kernel/src/convert/zip.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHELL = path.join(ROOT, 'slides', 'dist-single', 'WizDeck.wizdeck.html');
const CHROME = process.env.WD_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.WIZDECK_PORT || 4189);
const CDP_PORT = Number(process.env.WIZDECK_CDP_PORT || 4193);

let pass = 0;
const failures = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? '   ' + detail : '')); }
};

/* ── 素材：一页，带标题 / 色块 / 表格 / 图表 / 公式 ─────────────────────── */
const DECK = {
  format: 'wizdeck/slides',
  version: 1,
  docId: 'hifidelity-fixture',
  title: '高保真导出验收',
  size: { width: 1280, height: 720 },
  theme: {
    background: '#FFFFFF', color: '#1F2937', accent: '#3B6FD4',
    fontFamily: 'Microsoft YaHei, sans-serif',
  },
  assets: {},
  fonts: null,
  slides: [{
    id: 's1',
    name: '第一页',
    background: '#FFFFFF',
    transition: 'none',
    notes: '',
    elements: [
      {
        id: 'el-title', type: 'text', x: 60, y: 40, w: 900, h: 70, rotation: 0, opacity: 1,
        html: '高保真导出验收', fontSize: 40, fontFamily: 'Microsoft YaHei', fontWeight: 700,
        color: '#1F2937', align: 'left', valign: 'top', lineHeight: 1.2,
      },
      {
        id: 'el-box', type: 'shape', x: 60, y: 140, w: 320, h: 120, rotation: 0, opacity: 1,
        shape: 'rect', fill: '#DBE4F3', stroke: '#3B6FD4', strokeWidth: 2, radius: 12,
      },
      {
        id: 'el-table', type: 'table', x: 420, y: 140, w: 420, h: 160, rotation: 0, opacity: 1,
        columns: [{ w: 1 }, { w: 1 }],
        rows: [
          { cells: [{ html: '项目' }, { html: '数值' }] },
          { cells: [{ html: '收入' }, { html: '1200' }] },
          { cells: [{ html: '成本' }, { html: '800' }] },
        ],
        header: true,
        style: {
          headerBg: '#EEF2F7', headerColor: '#1F2937', borderColor: '#D7DEE8', borderWidth: 1,
          cellPadX: 8, cellPadY: 6, fontSize: 16, color: '#1F2937', radius: 0,
        },
      },
      {
        id: 'el-chart', type: 'chart', x: 60, y: 320, w: 420, h: 300, rotation: 0, opacity: 1,
        preset: 'bar',
        option: {
          xAxis: { data: ['一月', '二月', '三月'] },
          series: [{ name: '收入', data: [18, 34, 58] }],
        },
      },
      {
        id: 'el-formula', type: 'text', x: 540, y: 330, w: 420, h: 90, rotation: 0, opacity: 1,
        html: '$$E = mc^2$$', fontSize: 32, fontFamily: 'Cambria Math', fontWeight: 400,
        color: '#111C2B', align: 'left', valign: 'top', lineHeight: 1.2,
      },
    ],
  }],
};

const bridge = await ensureBridge({ port: PORT });
let pages = null;

try {
  console.log('\n— 合同 SVG（浏览器里量出来的页面）—');
  if (!fs.existsSync(SHELL)) {
    check('外壳存在', false, SHELL);
  } else if (!fs.existsSync(CHROME)) {
    check('Chrome 可用', false, CHROME);
  } else {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wizdeck-hifi-'));
    const child = spawn(CHROME, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--remote-debugging-port=' + CDP_PORT, '--user-data-dir=' + userDir,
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
            const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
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
      ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.id !== undefined) {
          const p = pending.get(msg.id);
          if (!p) return;
          pending.delete(msg.id);
          msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result);
        }
      });
      const send = (method, params = {}) => {
        const mid = ++id;
        return new Promise((res, rej) => {
          pending.set(mid, { res, rej });
          ws.send(JSON.stringify({ id: mid, method, params }));
          setTimeout(() => {
            if (pending.has(mid)) { pending.delete(mid); rej(new Error('CDP 超时: ' + method)); }
          }, 120000);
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

      const out = await ev(`(async () => {
        window.wizdeck.loadDoc(${JSON.stringify(JSON.stringify(DECK))});
        await new Promise(r => setTimeout(r, 800));
        const r = await window.wizdeck.exportSvgs();
        return { slides: r.slides, warnings: r.warnings };
      })()`);
      pages = out.slides;
      const svg = pages && pages[0] ? pages[0].svg : '';
      console.log('  页面数 ' + (pages ? pages.length : 0) + '，SVG ' + svg.length + ' 字符');
      console.log('  警告：' + JSON.stringify(out.warnings));

      check('产出了一页', pages && pages.length === 1, String(pages && pages.length));
      check('根 svg 的 viewBox 是画布', /viewBox="0 0 1280 720"/.test(svg), svg.slice(0, 200));
      check('标题成了平铺的 <text>', /<text[^>]*>高保真导出验收<\/text>/.test(svg));
      check('色块成了平铺的 <rect>', /<rect[^>]*fill="#DBE4F3"/.test(svg));
      check('表格是语义组', /data-pptx-replace-with="table"/.test(svg));
      check('表格带了 JSON 元数据', /<metadata type="application\/json">/.test(svg));
      check('图表是语义组', /data-pptx-replace-with="chart"/.test(svg));
      check('公式是语义组', /data-pptx-replace-with="formula"/.test(svg));
      check('公式的 LaTeX 在元数据里', /E = mc\^2/.test(svg), svg.slice(0, 300));
      check('语义组都带 data-pptx-bounds', (svg.match(/data-pptx-bounds="/g) || []).length >= 3);
      ws.close();
    } catch (e) {
      check('合同 SVG 检查完成', false, e && e.message);
    }
  }

  /* ── 编译：合同 SVG → ppt-master → .pptx ─────────────────────────────── */
  console.log('\n— ppt-master 编译 —');
  if (!pages || !pages.length) {
    check('有页面可编译', false, '没有页面');
  } else {
    const res = await fetch(bridge.base + '/compile-svg', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'hifidelity',
        svgs: pages.map((p) => ({ name: p.name, svg: p.svg })),
        width: 1280,
        height: 720,
        base64: true,
        nativeObjects: true,
      }),
    });
    const payload = await res.json().catch(() => ({}));
    check('编译返回 ok', res.ok && payload.ok === true, JSON.stringify(payload).slice(0, 400));
    if (payload.pptxBase64) {
      const bin = Buffer.from(payload.pptxBase64, 'base64');
      console.log('  产物 ' + bin.length + ' B / ' + (payload.slides || '?') + ' 页 / ' + (payload.ms || '?') + ' ms');
      check('产物是 zip', bin[0] === 0x50 && bin[1] === 0x4b);
      /* The package's XML is DEFLATED, so the strings have to be looked for in
         the unpacked entries — searching the raw bytes would find nothing and
         prove nothing. */
      const parts = await readZip(new Uint8Array(bin));
      const names = [...parts.keys()];
      const slidesXml = names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
      const charts = names.filter((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n));
      const body = slidesXml
        .map((n) => Buffer.from(parts.get(n)).toString('utf8'))
        .join('\n');
      console.log('  包内：' + slidesXml.length + ' 页，' + charts.length + ' 个图表部件');
      check('产物里有原生表格（a:tbl）', body.includes('<a:tbl>'));
      check('产物里有原生公式（m:oMath）', /<m:oMath[ >]/.test(body), body.slice(0, 200));
      check('产物里有图表部件', charts.length > 0, names.filter((n) => n.includes('chart')).join(', '));
      check('产物里有真文本框（a:t）', body.includes('<a:t>'));
      fs.writeFileSync(path.join(ROOT, 'tmp', 'hifidelity.pptx'), bin);
      console.log('  已保存 tmp/hifidelity.pptx');
    }
  }
} finally {
  await bridge.stop();
}

console.log(`\n${failures.length ? '✗' : '✓'} ${pass} 通过, ${failures.length} 失败`);
failures.forEach((f) => console.log('   - ' + f));
process.exit(failures.length === 0 ? 0 : 1);
