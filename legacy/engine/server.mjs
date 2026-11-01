#!/usr/bin/env node
/* ============================================================================
   WizDeck Engine · 主题 → AI 大纲 → 版式 SVG → 原生可编辑 PPTX
   ----------------------------------------------------------------------------
   前后端分离里的「后端」：浏览器只管输入和预览，AI 调用、排版、编译都在这里。

     GET  /                  生成工作台（engine/public）
     GET  /api/health        服务 / Python / 主题 / 版式清单
     POST /api/generate      主题 + AI 配置 → { deck, slides[] }
     POST /api/render        deck → 版式 SVG（前端就地改字时用）
     POST /api/export        deck → 原生 .pptx（真文本 / 真表格 / 真图表 / 备注）

   安全边界：
     · 只监听 127.0.0.1；
     · API Key 只用于本次上游请求，不落盘、不回显、不写日志；
     · 只允许 http(s) 的上游地址；请求体上限 2 MB；
     · 输出文件名净化，临时目录自建，不接受任意路径。

   用法：
     node engine/server.mjs                       # http://127.0.0.1:4180/
     WIZDECK_ENGINE_PORT=5000 node engine/server.mjs
     OPENAI_API_KEY=sk-... node engine/server.mjs # 也可在页面里填，存在本机浏览器
   ========================================================================== */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { normalizeDeck, buildMessages, parseModelJson, THEME_NAMES, LAYOUTS } from './deck.mjs';
import { renderDeck, THEMES } from './render.mjs';
import { pythonCandidates, probePython, runProcess, lastJsonLine } from '../../bridge/lib/python.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PUBLIC = path.join(HERE, 'public');
/* The compiler lives in the BRIDGE at the repository root, not under legacy/ —
   the bridge is shared: it serves the current product and is also where the
   ppt-master compiler is wired up. */
const COMPILE_PY = path.join(ROOT, '..', 'bridge', 'py', 'compile_svg.py');
const TMP_ROOT = path.join(ROOT, 'tmp', 'engine');

const HOST = process.env.WIZDECK_ENGINE_HOST || '127.0.0.1';
const PORT = Number(process.env.WIZDECK_ENGINE_PORT || 4180);
const PYTHON_ENV = process.env.WIZDECK_PYTHON || process.env.WIZDECK_PY || '';
const MAX_JSON_BODY = 2 * 1024 * 1024;
const MAX_UPSTREAM_BYTES = 4 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 120_000;
const COMPILE_TIMEOUT_MS = 240_000;
const VERSION = '0.1.0';
const START_AT = new Date().toISOString();

/* ── 小工具 ───────────────────────────────────────────────────────────── */

class HttpError extends Error {
  constructor(status, code, detail) {
    super(detail || code);
    this.status = status;
    this.code = code;
    this.detail = detail || '';
  }
}

function log(...args) {
  console.log('[engine]', ...args);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, 'body-too-large', `请求体超过 ${Math.round(limit / 1048576)} MB`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, MAX_JSON_BODY);
  if (!buf.length) throw new HttpError(400, 'empty-body', '请求体为空');
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad-json', '请求体不是合法 JSON');
  }
}

function safeBase(name, fallback = 'deck') {
  const base = String(name || '')
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return base || fallback;
}

/* 上游报错可能带 Key、或带整段 HTML；统一截断并抹掉 sk-xxx */
function scrub(text, apiKey) {
  let s = String(text == null ? '' : text);
  if (apiKey) s = s.split(apiKey).join('sk-***');
  s = s.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***');
  return s.replace(/\s+/g, ' ').trim().slice(0, 600);
}

/* ── Python（编译必需） ───────────────────────────────────────────────── */

let pythonCache = { at: 0, value: null, tried: [] };

async function resolvePython(force = false) {
  if (!force && pythonCache.value && Date.now() - pythonCache.at < 30_000) return pythonCache.value;
  const tried = [];
  for (const cand of pythonCandidates({ root: ROOT, envValue: PYTHON_ENV })) {
    const probe = await probePython(cand);
    if (!probe.ok) {
      tried.push({ python: cand, ok: false, reason: probe.error });
      continue;
    }
    const info = probe.info;
    const usable = !!info.modules.pptx;
    tried.push({ python: cand, ok: usable, reason: usable ? '' : '缺少 python-pptx' });
    if (usable) {
      const value = {
        ok: true,
        path: cand,
        version: info.version,
        modules: info.modules,
        features: { nativeObjects: true, notes: true },
      };
      pythonCache = { at: Date.now(), value, tried };
      return value;
    }
  }
  const value = { ok: false, path: '', version: '', modules: {}, features: {}, tried };
  pythonCache = { at: Date.now(), value, tried };
  return value;
}

/* ── AI 上游（OpenAI 兼容 chat/completions） ──────────────────────────── */

function resolveAiConfig(body) {
  const ai = (body && body.ai) || {};
  const baseUrlRaw = ai.baseUrl || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
  const apiKey = ai.apiKey || process.env.OPENAI_API_KEY || '';
  const model = ai.model || process.env.OPENAI_MODEL || 'gpt-4o-mini';
  let url;
  try {
    url = new URL(String(baseUrlRaw));
  } catch {
    throw new HttpError(400, 'bad-base-url', 'AI 接口地址不是合法 URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, 'bad-base-url', 'AI 接口地址只支持 http / https');
  }
  if (!apiKey) {
    throw new HttpError(400, 'no-api-key', '还没有配置 API Key：在页面「AI 设置」里填写，或启动时设置 OPENAI_API_KEY');
  }
  const endpoint = /\/chat\/completions\/?$/i.test(url.pathname)
    ? url.toString()
    : `${url.toString().replace(/\/+$/, '')}/chat/completions`;
  return { endpoint, apiKey, model };
}

async function callChatCompletion(ai, messages, temperature) {
  let res;
  try {
    res = await fetch(ai.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ai.apiKey}`,
      },
      body: JSON.stringify({
        model: ai.model,
        messages,
        temperature,
        stream: false,
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (err) {
    const reason = err && err.name === 'TimeoutError' ? `上游 ${UPSTREAM_TIMEOUT_MS / 1000}s 未响应`
      : (err && err.message) || '网络错误';
    throw new HttpError(502, 'upstream-unreachable', scrub(reason, ai.apiKey));
  }

  const raw = await res.text();
  if (raw.length > MAX_UPSTREAM_BYTES) {
    throw new HttpError(502, 'upstream-too-large', '上游返回内容过大');
  }
  if (!res.ok) {
    throw new HttpError(502, 'upstream-error', `AI 接口返回 ${res.status}：${scrub(raw, ai.apiKey)}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new HttpError(502, 'upstream-bad-json', `AI 接口返回的不是 JSON：${scrub(raw, ai.apiKey)}`);
  }
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
  const message = choice && choice.message;
  let content = message && message.content;
  if (Array.isArray(content)) {
    content = content.map((part) => (typeof part === 'string' ? part : part && part.text) || '').join('');
  }
  if (typeof content !== 'string' || !content.trim()) {
    throw new HttpError(502, 'empty-completion', 'AI 没有返回可用内容');
  }
  return { content, usage: data.usage || null };
}

/* ── 接口：生成 ───────────────────────────────────────────────────────── */

async function handleGenerate(req, res) {
  const body = await readJson(req);
  const topic = String(body.topic || '').trim();
  if (!topic) throw new HttpError(400, 'no-topic', '请先填写演示主题');
  if (topic.length > 400) throw new HttpError(400, 'topic-too-long', '主题过长（最多 400 字）');
  const theme = THEME_NAMES.includes(body.theme) ? body.theme : 'ink';
  const temperature = Math.min(1.2, Math.max(0, Number(body.temperature) || 0.7));

  const ai = resolveAiConfig(body);
  const messages = buildMessages({ ...body, topic });
  const t0 = Date.now();
  const { content, usage } = await callChatCompletion(ai, messages, temperature);
  let raw;
  try {
    raw = parseModelJson(content);
  } catch (err) {
    throw new HttpError(422, 'model-json', `${err.message}。模型原文片段：${scrub(content, ai.apiKey)}`);
  }
  let deck;
  try {
    deck = normalizeDeck(raw, { topic, theme, audience: body.audience });
  } catch (err) {
    throw new HttpError(422, 'model-deck', `大纲结构不可用：${err.message}`);
  }
  const rendered = renderDeck(deck, { theme });
  log(`generate "${topic.slice(0, 24)}" → ${rendered.slides.length} 页 / ${Date.now() - t0} ms`);
  sendJson(res, 200, {
    ok: true,
    deck,
    theme: rendered.theme,
    model: ai.model,
    ms: Date.now() - t0,
    usage,
    slides: rendered.slides,
  });
}

/* ── 接口：重新排版 ───────────────────────────────────────────────────── */

function deckFromBody(body, fallbackTheme) {
  if (!body || !body.deck || typeof body.deck !== 'object') {
    throw new HttpError(400, 'no-deck', '缺少 deck');
  }
  const deck = body.deck;
  const theme = THEME_NAMES.includes(body.theme) ? body.theme
    : THEME_NAMES.includes(deck.theme) ? deck.theme : fallbackTheme;
  return normalizeDeck(deck, { topic: deck.title, theme });
}

async function handleRender(req, res) {
  const body = await readJson(req);
  const deck = deckFromBody(body, 'ink');
  const rendered = renderDeck(deck, { theme: themeOf(deck, body) });
  sendJson(res, 200, { ok: true, deck, theme: rendered.theme, slides: rendered.slides });
}

function themeOf(deck, body) {
  if (THEME_NAMES.includes(body.theme)) return body.theme;
  if (THEME_NAMES.includes(deck.theme)) return deck.theme;
  return 'ink';
}

/* ── 接口：原生导出 ───────────────────────────────────────────────────── */

function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

async function handleExport(req, res) {
  const body = await readJson(req);
  const deck = deckFromBody(body, 'ink');
  const theme = themeOf(deck, body);
  const rendered = renderDeck(deck, { theme });

  const python = await resolvePython();
  if (!python.ok) {
    throw new HttpError(503, 'python-missing',
      '未找到装有 python-pptx 的 Python。请设置 WIZDECK_PYTHON 指向解释器后重启引擎。');
  }

  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(TMP_ROOT, id);
  const svgDir = path.join(dir, 'svgs');
  await fsp.mkdir(svgDir, { recursive: true });

  const notes = {};
  for (const slide of rendered.slides) {
    const stem = `${String(slide.index).padStart(2, '0')}_${slide.name}`;
    await fsp.writeFile(path.join(svgDir, `${stem}.svg`), slide.svg, 'utf8');
    if (slide.notes) notes[stem] = slide.notes;
  }
  const notesFile = path.join(dir, 'notes.json');
  await fsp.writeFile(notesFile, JSON.stringify(notes), 'utf8');

  const title = safeBase(body.title || deck.title, 'wizdeck-deck');
  const outFile = path.join(dir, `${title}.pptx`);
  const args = [
    COMPILE_PY,
    '--input', svgDir,
    '--output', outFile,
    '--width', '1920',
    '--height', '1080',
    '--transition', String(body.transition || 'none'),
    '--notes-file', notesFile,
  ];
  if (body.nativeObjects !== false) args.push('--native-objects');

  const t0 = Date.now();
  const r = await runProcess(python.path, args, { cwd: ROOT, timeoutMs: COMPILE_TIMEOUT_MS });
  const status = lastJsonLine(r.stdout);
  if (r.code !== 0 || !status || !status.ok || !fs.existsSync(outFile)) {
    const detail = (status && status.error)
      || (r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(-6).join('\n')
      || '编译器没有返回结果';
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new HttpError(422, 'export-failed', detail);
  }

  const stat = fs.statSync(outFile);
  const fileName = `${title}.pptx`;
  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'Content-Length': stat.size,
    'Content-Disposition': contentDisposition(fileName),
    'X-WizDeck-Slides': String(rendered.slides.length),
    'X-WizDeck-Ms': String(Date.now() - t0),
    'Cache-Control': 'no-store',
  });
  const stream = fs.createReadStream(outFile);
  stream.on('close', () => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}));
  stream.on('error', () => {
    try { res.end(); } catch { /* ignore */ }
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  stream.pipe(res);
  log(`export "${fileName}" ${rendered.slides.length} 页 / ${stat.size} B / ${Date.now() - t0} ms`);
}

/* ── 接口：健康检查 ───────────────────────────────────────────────────── */

async function handleHealth(req, res, url) {
  const python = await resolvePython(url.searchParams.get('refresh') === '1');
  sendJson(res, 200, {
    ok: true,
    service: 'wizdeck-engine',
    version: VERSION,
    pid: process.pid,
    startedAt: START_AT,
    python,
    features: {
      generate: true,
      render: true,
      nativeExport: python.ok,
      nativeObjects: python.ok,
      notes: python.ok,
    },
    ai: {
      envConfigured: !!process.env.OPENAI_API_KEY,
      defaultBaseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      defaultModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    },
    themes: THEME_NAMES.map((name) => ({
      name,
      label: THEMES[name].label,
      colors: {
        bg: THEMES[name].bg,
        surface: THEMES[name].surface,
        ink: THEMES[name].ink,
        muted: THEMES[name].muted,
        accent: THEMES[name].accent,
        accent2: THEMES[name].accent2,
      },
    })),
    layouts: LAYOUTS,
  });
}

/* ── 静态资源 ─────────────────────────────────────────────────────────── */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep) && file !== path.join(PUBLIC, 'index.html')) {
    throw new HttpError(404, 'not-found', 'not found');
  }
  let data;
  try {
    data = await fsp.readFile(file);
  } catch {
    throw new HttpError(404, 'not-found', pathname);
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': 'no-cache',
  });
  res.end(data);
}

/* ── 路由 ─────────────────────────────────────────────────────────────── */

async function handle(req, res) {
  const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);
  const route = url.pathname;

  if (req.method === 'GET' && route === '/api/health') return handleHealth(req, res, url);
  if (req.method === 'POST' && route === '/api/generate') return handleGenerate(req, res);
  if (req.method === 'POST' && route === '/api/render') return handleRender(req, res);
  if (req.method === 'POST' && route === '/api/export') return handleExport(req, res);
  if (req.method === 'GET' && route === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === 'GET') return serveStatic(res, route);

  throw new HttpError(405, 'method-not-allowed', `${req.method} ${route}`);
}

const server = http.createServer((req, res) => {
  const t0 = Date.now();
  handle(req, res)
    .catch((err) => {
      const status = err instanceof HttpError ? err.status : 500;
      const code = err instanceof HttpError ? err.code : 'internal-error';
      const detail = err instanceof HttpError ? err.detail : (err && err.stack ? err.stack : String(err));
      if (status >= 500) log('error:', code, detail.split(/\r?\n/)[0]);
      if (!res.headersSent) {
        sendJson(res, status, { ok: false, error: code, detail });
      } else {
        try { res.end(); } catch { /* ignore */ }
      }
    })
    .finally(() => {
      log(`${req.method} ${req.url} ${res.statusCode || '-'} ${Date.now() - t0}ms`);
    });
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`[engine] 端口 ${PORT} 已被占用。换一个：WIZDECK_ENGINE_PORT=5000 node engine/server.mjs`);
  } else {
    console.error('[engine] 服务启动失败：', err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, async () => {
  await fsp.mkdir(TMP_ROOT, { recursive: true }).catch(() => {});
  const py = await resolvePython();
  console.log(`WizDeck Engine → http://${HOST}:${PORT}/`);
  console.log(`  前端     : ${PUBLIC}`);
  if (py.ok) console.log(`  Python   : ${py.path} (${py.version}) · 原生导出可用`);
  else {
    console.log('  Python   : 未找到可用解释器（生成/预览仍可用，导出不可用）');
    for (const t of py.tried) console.log(`             - ${t.python}: ${t.reason}`);
  }
  console.log(`  AI 配置  : ${process.env.OPENAI_API_KEY ? '环境变量已设置' : '未设置（可在页面里填）'}`);
  console.log('  Ctrl+C 退出');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log('shutting down');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
