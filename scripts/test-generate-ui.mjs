#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
/* ============================================================================
   scripts/test-generate-ui.mjs — 真点一次「生成演示文稿」
   ----------------------------------------------------------------------------
   桥那一层（scripts/test-generate.mjs）测的是接口：给什么、回什么。这一套
   测的是**人点下去的那一刻**——按钮按了之后有没有反应、反应出来的是不是
   人话、失败之后按钮还能不能再按。

   为什么要有这一套：「点了没反应」这句话，指的不是接口挂了，是界面没给出
   任何能照着做的东西。有一回上游回 403 + 一整段英文 JSON（额度用尽），界面
   把那段英文原样贴在 400px 宽的一行里，用户看到的是一堵墙 —— 接口是通的、
   按钮也是通的，但人看着像没反应。这一套把那条人眼路径钉住：
     · 上游正常 → 起始屏关掉、稿子真的进了编辑器
     · 上游额度用尽 → 界面给一句中文的「怎么办」，没有上游英文原文
     · 上游拒绝密钥 → 说的是密钥，不是额度
     · 失败之后按钮恢复可用（还能再按）
     · 控制台没有报错

   自足：自己起假上游、自己起桥（端口独占，不抢用户正在跑的那个）、
   自己开无头 Chrome、自己收摊。用法：node scripts/test-generate-ui.mjs
   ========================================================================== */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureBridge } from './lib/bridge.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHELL = path.join(ROOT, 'slides', 'dist-single', 'WizDeck.wizdeck.html');
const CHROME = process.env.WD_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const AI_PORT = Number(process.env.WIZDECK_UI_AI_PORT || 4220);
const BRIDGE_PORT = Number(process.env.WIZDECK_UI_PORT || 4221);
const CDP_PORT = Number(process.env.WIZDECK_UI_CDP_PORT || 4222);

let pass = 0;
const failures = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? '   ' + detail : '')); }
};

if (!fs.existsSync(SHELL)) {
  console.error('没有构建好的外壳：' + SHELL + '\n先跑 npm run build');
  process.exit(1);
}

/* ── 假上游 ──────────────────────────────────────────────────────────────── */
const DECK = {
  deck: {
    title: '点按钮的测试稿',
    slides: [
      { layout: 'layout-title', elements: [
        { type: 'text', role: 'title', md: '点按钮的测试稿' },
        { type: 'text', role: 'subtitle', md: '点一次「生成演示文稿」' }] },
      { layout: 'layout-title-content', elements: [
        { type: 'text', role: 'title', md: '进展' },
        { type: 'text', role: 'body', md: '- 完成 A\n- 完成 B' }] },
      // 新词表页型：两栏对照。落成 layout-two-col 的两栏（left / right）。
      { kind: 'two-col', title: '两条并行的线', left: '左栏的内容', right: '右栏的内容' },
    ],
  },
};
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (body.includes('TRIGGER_QUOTA')) {
      /* 百炼工作空间免费额度用尽时上游给的就是这么一整段英文 JSON */
      res.writeHead(403);
      res.end(JSON.stringify({
        error: {
          message: 'Free quota exhausted. To continue accessing the model on a paid basis, please add funds to your account or switch to a paid account.',
          request_id: 'ws-tesbzmbjjh1uvefj-cn-beijing-1-2',
        },
      }));
      return;
    }
    if (body.includes('TRIGGER_401')) {
      res.writeHead(401);
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
      return;
    }
    res.writeHead(200);
    res.end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '```json\n' + JSON.stringify(DECK) + '\n```' } }],
    }));
  });
});
await new Promise((resolve, reject) => {
  mock.once('error', (e) => reject(new Error(`假上游端口 ${AI_PORT} 被占用：${e.message}`)));
  mock.listen(AI_PORT, '127.0.0.1', resolve);
});

/* ── 自己的桥（端口独占：不抢用户正在跑的那个） ─────────────────────────── */
const bridge = await ensureBridge({ port: BRIDGE_PORT, root: ROOT });
console.log(`  假上游 :${AI_PORT} · 桥 :${BRIDGE_PORT}（pid ${bridge.health.pid}）`);

/* ── 无头 Chrome ────────────────────────────────────────────────────────── */
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wizdeck-genui-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=' + CDP_PORT, '--user-data-dir=' + userDir,
  '--window-size=1600,950', 'about:blank',
], { stdio: 'ignore' });

const cleanup = () => {
  try { chrome.kill(); } catch { /* ignore */ }
  try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { if (mock.closeAllConnections) mock.closeAllConnections(); mock.close(); } catch { /* ignore */ }
  void bridge.stop();
};
process.on('exit', cleanup);

const wsUrl = await (async () => {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Chrome 没有起来（CDP 端口 ' + CDP_PORT + '）');
})();
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', () => rej(new Error('CDP 连不上')), { once: true });
});
let msgId = 0;
const pending = new Map();
const consoleErrors = [];
ws.addEventListener('message', (ev) => {
  let m; try { m = JSON.parse(ev.data); } catch { return; }
  if (m.id !== undefined) {
    const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
    m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
    return;
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    consoleErrors.push((m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
  }
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails || {};
    consoleErrors.push((d.exception && d.exception.description) || d.text || 'unknown');
  }
});
const send = (method, params = {}) => {
  const id = ++msgId;
  return new Promise((res, rej) => {
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('CDP 超时：' + method)); } }, 90000);
  });
};
const evaluate = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('页面异常：' + JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result.value;
};

await send('Runtime.enable');
await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 950, deviceScaleFactor: 1, mobile: false });

/* 起始屏在应用初始化之前就要知道桥在哪：桥地址存在 localStorage 里
   （'wizdeck-bridge-url'），所以先开一次这个源、写下地址、再重载。 */
async function openStartScreen() {
  await send('Page.navigate', { url: `http://127.0.0.1:${BRIDGE_PORT}/` });
  await evaluate(`(() => { try { localStorage.setItem('wizdeck-bridge-url', ${JSON.stringify('http://127.0.0.1:' + BRIDGE_PORT)}); } catch (e) {} return true; })()`);
  await send('Page.navigate', { url: `http://127.0.0.1:${BRIDGE_PORT}/` });
  const ready = await evaluate(`(async () => {
    const end = Date.now() + 25000;
    while (Date.now() < end) {
      if (document.querySelector('.wd-start-go')) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  })()`);
  if (!ready) throw new Error('起始屏没出来');
}

async function clickGenerate(topic) {
  await openStartScreen();
  const filled = await evaluate(`(() => {
    const set = (sel, v) => { const el = document.querySelector(sel); if (!el) return false; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); return true; };
    return {
      topic: set('.gen-topic', ${JSON.stringify(topic)}),
      base: set('.ai-base', 'http://127.0.0.1:${AI_PORT}'),
      model: set('.ai-model', 'mock-model'),
      key: set('.ai-key', 'sk-ui-fixture-9876543210'),
    };
  })()`);
  if (!filled.topic || !filled.base || !filled.model || !filled.key) {
    throw new Error('起始屏的表单没找全：' + JSON.stringify(filled));
  }
  await evaluate(`(() => { document.querySelector('.wd-start-go').click(); return true; })()`);
  const outcome = await evaluate(`(async () => {
    const end = Date.now() + 60000;
    while (Date.now() < end) {
      const err = document.querySelector('.ed-generr');
      const txt = err ? (err.textContent || '').trim() : '';
      if (txt) return { kind: 'error', text: txt };
      if (!document.querySelector('.wd-start')) return { kind: 'loaded', text: '' };
      await new Promise((r) => setTimeout(r, 120));
    }
    return { kind: 'timeout', text: (document.querySelector('.ed-generr') || {}).textContent || '' };
  })()`);
  const ui = await evaluate(`(() => ({
    title: document.title,
    slides: document.querySelectorAll('.wizdeck-slide').length,
    startOpen: !!document.querySelector('.wd-start'),
    btn: (() => { const b = document.querySelector('.wd-start-go'); return b ? { text: (b.textContent || '').trim(), disabled: b.disabled } : null; })(),
  }))()`);
  return { outcome, ui };
}

/* ── 1. 上游正常 ─────────────────────────────────────────────────────────── */
console.log('\n— 上游正常：点一下，稿子要进编辑器 —');
const ok = await clickGenerate('点按钮的测试');
check('起始屏关掉了（不是还杵在原地）', ok.outcome.kind === 'loaded' && !ok.ui.startOpen, ok.outcome.kind);
check('编辑器里确实有那几页', ok.ui.slides > 0 && ok.ui.title.includes('点按钮的测试稿'), ok.ui.title + ' / ' + ok.ui.slides + ' 页');

/* ── 1b. 两栏页在编辑器里是真的并排 ─────────────────────────────────────── */
console.log('\n— two-col 落进编辑器：两栏并排，不是一栏文字 —');
const twoCol = await evaluate(`(() => {
  const doc = window.wizdeck && window.wizdeck.doc;
  if (!doc) return null;
  const s = (doc.slides || []).find((sl) => (sl.elements || []).some((e) => String(e.html || '').includes('左栏的内容')));
  if (!s) return { found: false };
  const els = (s.elements || [])
    .filter((e) => e.type === 'text' && (String(e.html || '').includes('左栏的内容') || String(e.html || '').includes('右栏的内容')))
    .map((e) => ({ text: String(e.html || '').replace(/<[^>]*>/g, '').trim(), x: e.x, y: e.y, w: e.w }));
  return { found: true, els };
})()`);
check('两栏页进了编辑器', !!(twoCol && twoCol.found), JSON.stringify(twoCol));
check('两栏都填上了内容', !!(twoCol && twoCol.els && twoCol.els.length === 2),
  twoCol && JSON.stringify(twoCol.els));
check('两栏是并排的（x 不同、y 相同）',
  !!(twoCol && twoCol.els && twoCol.els.length === 2
    && twoCol.els[0].x !== twoCol.els[1].x && twoCol.els[0].y === twoCol.els[1].y),
  twoCol && JSON.stringify(twoCol.els));

/* ── 2. 上游额度用尽 ─────────────────────────────────────────────────────── */
console.log('\n— 上游额度用尽（403 + 一整段英文 JSON）：要说人话 —');
const quota = await clickGenerate('TRIGGER_QUOTA 额度用尽');
check('这次确实失败了（没有假装成功）', quota.outcome.kind === 'error', quota.outcome.kind);
check('界面那句话说的是额度', /额度/.test(quota.outcome.text), quota.outcome.text);
check('没有被误诊成「密钥被拒」', !/密钥/.test(quota.outcome.text), quota.outcome.text);
check('界面里没有上游的英文原文', !/Free quota exhausted/i.test(quota.outcome.text), quota.outcome.text);
check('界面里没有那段 JSON', !/request_id|\{"error"/.test(quota.outcome.text), quota.outcome.text);
check('失败之后按钮又能按了', quota.ui.btn && quota.ui.btn.disabled === false, JSON.stringify(quota.ui.btn));

/* ── 3. 上游拒绝密钥 ─────────────────────────────────────────────────────── */
console.log('\n— 上游拒绝密钥（401）：说的是密钥 —');
const auth = await clickGenerate('TRIGGER_401 密钥被拒');
check('界面那句话说的是密钥', /密钥/.test(auth.outcome.text), auth.outcome.text);
check('没有把上游原文漏出来', !/invalid api key/i.test(auth.outcome.text), auth.outcome.text);

console.log('\n  控制台错误：' + consoleErrors.length + (consoleErrors.length ? '\n    ' + consoleErrors.join('\n    ') : ''));
check('控制台没有报错', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

console.log('');
if (failures.length) {
  console.log(`${pass}/${pass + failures.length} 通过，失败：`);
  for (const f of failures) console.log('  - ' + f);
} else {
  console.log(`全部 ${pass} 项通过`);
}
ws.close();
cleanup();
process.exit(failures.length ? 1 : 0);
