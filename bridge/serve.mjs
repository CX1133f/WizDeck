#!/usr/bin/env node
/* ============================================================================
   WizDeck-PPT · 本地桥（零依赖）
   ----------------------------------------------------------------------------
   浏览器不能直接调用 ppt-master 的 Python 编译器，所以由这个小服务把两件事
   串起来：
     POST /compile-svg      页面 SVG 数组 → 原生可编辑 .pptx（真文本/真形状/
                            真表格/真图表/真公式）
     POST /decompile-pptx   .pptx 字节 → 每页一张自包含 SVG（交回浏览器导入）
     POST /pptx-import      .pptx 字节 → 可编辑的文档 JSON（零依赖 TS 读取器）
     POST /pptx-export      文档 JSON → .pptx 字节（零依赖 TS 写入器）
     POST /generate         主题 → compact 文档 JSON（代理 AI，密钥只在这里）
     GET  /health           探测 Python 解释器、TS 转换器与依赖，供前端决定
                            入口是否可用
     GET  /download/<token> 一次性取回刚编译好的 pptx
     GET  /                 直接托管单文件引擎，前后端同源

   两条 PPTX 路线互不依赖：
     · **零依赖路线**（/pptx-import、/pptx-export）走 TypeScript 转换器，
       不需要 Python，也不需要网络；
     · **高保真路线**（/compile-svg、/decompile-pptx）走 vendored ppt-master
       的 Python 编译器，能出真公式与 custGeom 路径。

   安全边界：
     · 只监听 127.0.0.1；
     · 拒绝非本机 Origin（file:// 的 "null" 放行，方便直接双击 HTML 后连桥）；
     · 文件名一律净化，临时目录自建；不接受任意输出路径；
     · 子进程用参数数组启动，不经过 shell；
     · AI 上游地址只来自环境变量，密钥不回显，上游报错先抹掉密钥再出门。

   用法：
     node bridge/serve.mjs                 # http://127.0.0.1:4177/
     WIZDECK_PORT=5000 node bridge/serve.mjs
     WIZDECK_PYTHON=/path/to/python node bridge/serve.mjs

   生成入口（可选，三项一起配）：
     WIZDECK_AI_BASE_URL=https://api.openai.com/v1
     WIZDECK_AI_API_KEY=sk-...
     WIZDECK_AI_MODEL=gpt-4o-mini
   不配也能跑：/health 里 generate=false，外壳的「Generate presentation…」
   会直接说明缺哪一项。AI 请求只由桥发出，构建出的单文件不带任何外部端点。
   ========================================================================== */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pythonCandidates, runProcess, lastJsonLine, probePython } from './lib/python.mjs';
import { loadConvert, cleanupConvertBundle } from './lib/convert.mjs';
import { aiConfig, generateDeck, GenerateError } from './lib/generate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
/* The bridge serves the CURRENT product: the single-file shell built from
   slides/. The retired DOM editor's shell is still reachable at /legacy.html —
   it is what the legacy regression rigs open. */
const HTML_FILE = path.join(ROOT, 'slides', 'dist-single', 'WizDeck.wizdeck.html');
const LEGACY_HTML_FILE = path.join(ROOT, 'legacy', 'WizDeck-PPT.html');
const TMP_ROOT = path.join(ROOT, 'tmp', 'bridge');
const COMPILE_PY = path.join(HERE, 'py', 'compile_svg.py');
const DECOMPILE_PY = path.join(HERE, 'py', 'decompile_pptx.py');

const HOST = process.env.WIZDECK_HOST || '127.0.0.1';
const PORT = Number(process.env.WIZDECK_PORT || process.env.PORT || 4177);
const PYTHON_ENV = process.env.WIZDECK_PYTHON || process.env.WIZDECK_PY || '';
const MAX_JSON_BODY = 96 * 1024 * 1024;
const MAX_PPTX_BODY = 256 * 1024 * 1024;
/* 生成请求只带一段主题和补充要求，几十 KB 已经是上限。 */
const MAX_GENERATE_BODY = 64 * 1024;
const DOWNLOAD_TTL_MS = 10 * 60 * 1000;
const VERSION = 1;

/* ── 日志 ─────────────────────────────────────────────────────────────── */
function log(...args) {
  console.log('[bridge]', ...args);
}

function nowIso() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

/* ── HTTP 小工具 ──────────────────────────────────────────────────────── */

class HttpError extends Error {
  constructor(status, code, detail) {
    super(detail || code);
    this.status = status;
    this.code = code;
    this.detail = detail || '';
  }
}

function corsHeaders(origin) {
  /* 只允许本机页面与 file://（Chrome 对本地文件发 Origin: file:// 或 null）。
     这两种不透明源用 * 回应；本服务不携带任何凭证。 */
  const opaque = !origin || origin === 'null' || origin === 'file://';
  const allow = opaque ? '*' : origin;
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin',
  };
}

function isAllowedOrigin(origin) {
  if (!origin || origin === 'null' || origin === 'file://') return true;
  try {
    const u = new URL(origin);
    const h = u.hostname.replace(/^\[|\]$/g, '');
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch {
    return false;
  }
}

function sendJson(res, status, payload, origin) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...corsHeaders(origin),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text, type, origin, extra) {
  res.writeHead(status, {
    ...corsHeaders(origin),
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    ...(extra || {}),
  });
  res.end(text);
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

async function readJson(req, limit) {
  const buf = await readBody(req, limit);
  if (!buf.length) throw new HttpError(400, 'empty-body', '请求体为空');
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad-json', '请求体不是合法 JSON');
  }
}

/* ── Python 探测 ──────────────────────────────────────────────────────── */

let pythonCache = { at: 0, value: null, tried: [] };

async function resolvePython(force = false) {
  if (!force && pythonCache.value && Date.now() - pythonCache.at < 20_000) return pythonCache.value;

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
        executable: info.executable,
        modules: info.modules,
        features: {
          compileSvg: true,
          nativeObjects: true,
          decompilePptx: true,
          mergeShapes: !!(info.modules.skia_pathops && info.modules.uharfbuzz),
        },
      };
      pythonCache = { at: Date.now(), value, tried };
      return value;
    }
  }
  const value = { ok: false, path: '', version: '', modules: {}, features: {}, tried };
  pythonCache = { at: Date.now(), value, tried };
  return value;
}

/* ── 临时目录 / 下载令牌 ─────────────────────────────────────────────── */

const downloads = new Map();

function safeBase(name, fallback) {
  const base = String(name || '')
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return base || fallback;
}

async function freshWorkDir() {
  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(TMP_ROOT, id);
  await fsp.mkdir(dir, { recursive: true });
  return { id, dir };
}

function registerDownload(filePath, name) {
  const token = crypto.randomBytes(16).toString('hex');
  downloads.set(token, { filePath, name, expires: Date.now() + DOWNLOAD_TTL_MS });
  return { token, url: `/download/${token}`, expiresAt: Date.now() + DOWNLOAD_TTL_MS };
}

async function cleanupTmp() {
  const cutoff = Date.now() - 30 * 60 * 1000;
  let entries = [];
  try {
    entries = await fsp.readdir(TMP_ROOT, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(TMP_ROOT, entry.name);
    try {
      const stat = await fsp.stat(dir);
      if (stat.mtimeMs < cutoff) await fsp.rm(dir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

/* ── 接口：健康检查 ─────────────────────────────────────────────────── */

async function handleHealth(req, res, url, origin) {
  const python = await resolvePython(url.searchParams.get('refresh') === '1');
  const engineExists = fs.existsSync(HTML_FILE);
  /* The TypeScript converter is what serves PPTX import/export. It is a
     separate capability from the Python one: the converter needs no Python
     at all, and the Python compiler (ppt-master) is what the HIGH-FIDELITY
     path uses. Either can be missing without taking the other down. */
  const convert = await loadConvert({ root: ROOT, tmpDir: TMP_ROOT });
  /* 生成能力的公开面。aiConfig() 只回 host / model / reason，密钥不在其中，
     所以这里可以整对象序列化出去。 */
  const ai = aiConfig();
  sendJson(res, 200, {
    ok: true,
    service: 'wizdeck-ppt-bridge',
    version: VERSION,
    pid: process.pid,
    startedAt: START_AT,
    engine: {
      file: path.basename(HTML_FILE),
      exists: engineExists,
      bytes: engineExists ? fs.statSync(HTML_FILE).size : 0,
      legacy: {
        file: path.basename(LEGACY_HTML_FILE),
        exists: fs.existsSync(LEGACY_HTML_FILE),
      },
    },
    python,
    ai: {
      ok: ai.ok,
      host: ai.host,
      model: ai.model,
      reason: ai.ok ? '' : ai.reason,
    },
    convert: {
      ok: convert.ok,
      error: convert.error || '',
      features: {
        pptxImport: convert.ok,
        pptxExport: convert.ok,
      },
    },
    features: {
      compileSvg: python.ok,
      nativeObjects: python.ok,
      decompilePptx: python.ok,
      enginePage: engineExists,
      pptxImport: convert.ok,
      pptxExport: convert.ok,
      /* 桥活着就能生成：密钥可以是环境变量那份，也可以是界面里随请求带来
         的那份。`ai.ok` 只说明前者配了没有，决定弹窗要不要显示设置区。 */
      generate: true,
    },
  }, origin);
}

/* ── 接口：SVG → PPTX ───────────────────────────────────────────────── */

function normalizeSvgItems(body) {
  const raw = body && body.svgs;
  if (!Array.isArray(raw) || !raw.length) {
    throw new HttpError(400, 'no-svgs', 'svgs 必须是非空数组');
  }
  if (raw.length > 300) {
    throw new HttpError(400, 'too-many-slides', '一次最多编译 300 页');
  }
  const items = raw.map((item, i) => {
    const svg = typeof item === 'string' ? item : (item && item.svg);
    if (typeof svg !== 'string' || svg.indexOf('<svg') < 0) {
      throw new HttpError(400, 'bad-svg', `第 ${i + 1} 页不是合法 SVG 文本`);
    }
    const name = safeBase(item && item.name, `slide-${i + 1}`);
    return { name, svg };
  });
  return items;
}

async function handleCompile(req, res, origin) {
  const body = await readJson(req, MAX_JSON_BODY);
  const items = normalizeSvgItems(body);
  const python = await resolvePython();
  if (!python.ok) {
    throw new HttpError(503, 'python-missing',
      '未找到装有 python-pptx 的 Python。请设置 WIZDECK_PYTHON 指向解释器后重启桥。');
  }

  const { id, dir } = await freshWorkDir();
  const svgDir = path.join(dir, 'svgs');
  await fsp.mkdir(svgDir, { recursive: true });
  for (let i = 0; i < items.length; i++) {
    const fileName = `${String(i + 1).padStart(2, '0')}_${items[i].name}.svg`;
    await fsp.writeFile(path.join(svgDir, fileName), items[i].svg, 'utf8');
  }

  const title = safeBase(body.title, 'wizdeck-native');
  const outFile = path.join(dir, `${title}.pptx`);
  const args = [
    COMPILE_PY,
    '--input', svgDir,
    '--output', outFile,
    '--width', String(Number(body.width) || 1920),
    '--height', String(Number(body.height) || 1080),
    '--transition', String(body.transition || 'none'),
  ];
  if (body.nativeObjects !== false) args.push('--native-objects');

  const notesMap = {};
  if (Array.isArray(body && body.notes)) {
    items.forEach((item, i) => {
      const text = body.notes[i];
      if (typeof text === 'string' && text.trim()) notesMap[`${String(i + 1).padStart(2, '0')}_${item.name}`] = text;
    });
  } else if (body && body.notes && typeof body.notes === 'object') {
    for (const [stem, text] of Object.entries(body.notes)) {
      if (!/^[\w.-]+$/.test(stem) || typeof text !== 'string' || !text.trim()) continue;
      notesMap[stem] = text;
    }
  }
  if (Object.keys(notesMap).length) {
    const notesFile = path.join(dir, 'notes.json');
    await fsp.writeFile(notesFile, JSON.stringify(notesMap), 'utf8');
    args.push('--notes-file', notesFile);
  }

  const t0 = Date.now();
  const r = await runProcess(python.path, args, { cwd: ROOT });
  const status = lastJsonLine(r.stdout);
  if (r.code !== 0 || !status || !status.ok || !fs.existsSync(outFile)) {
    const detail = (status && status.error) || (r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(-6).join('\n') || '编译器未返回结果';
    await fsp.rm(svgDir, { recursive: true, force: true }).catch(() => {});
    throw new HttpError(422, 'compile-failed', detail);
  }

  const bytes = fs.statSync(outFile).size;
  const download = registerDownload(outFile, `${title}.pptx`);
  const payload = {
    ok: true,
    id,
    slides: status.slides || items.length,
    bytes,
    ms: Date.now() - t0,
    fileName: `${title}.pptx`,
    downloadUrl: download.url,
    expiresAt: download.expiresAt,
  };
  if (body.base64 === true) {
    payload.pptxBase64 = fs.readFileSync(outFile).toString('base64');
  }
  log(`compile-svg ${items.length} 页 → ${bytes} B / ${payload.ms} ms`);
  sendJson(res, 200, payload, origin);
}

/* ── 接口：PPTX → SVG（导入编辑） ───────────────────────────────────── */

function looksLikeZip(buf) {
  return buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

async function bodyToPptx(req, contentType) {
  if (/application\/json/i.test(contentType || '')) {
    const body = await readJson(req, Math.floor(MAX_PPTX_BODY * 1.4));
    const b64 = body && (body.pptxBase64 || body.base64);
    if (typeof b64 !== 'string' || !b64.trim()) {
      throw new HttpError(400, 'no-pptx', 'JSON 请求需要 pptxBase64 字段');
    }
    const buf = Buffer.from(b64, 'base64');
    if (!looksLikeZip(buf)) throw new HttpError(400, 'bad-pptx', '内容不是 .pptx（zip）文件');
    return buf;
  }
  const buf = await readBody(req, MAX_PPTX_BODY);
  if (!buf.length) throw new HttpError(400, 'empty-body', '请求体为空');
  if (!looksLikeZip(buf)) throw new HttpError(400, 'bad-pptx', '内容不是 .pptx（zip）文件');
  return buf;
}

async function handleDecompile(req, res, origin) {
  const python = await resolvePython();
  if (!python.ok) {
    throw new HttpError(503, 'python-missing',
      '未找到装有 python-pptx 的 Python。请设置 WIZDECK_PYTHON 指向解释器后重启桥。');
  }
  const bytes = await bodyToPptx(req, req.headers['content-type']);
  const { id, dir } = await freshWorkDir();
  const srcFile = path.join(dir, 'source.pptx');
  await fsp.writeFile(srcFile, bytes);

  const t0 = Date.now();
  const r = await runProcess(python.path, [
    DECOMPILE_PY,
    '--input', srcFile,
    '--output', path.join(dir, 'out'),
  ], { cwd: ROOT });
  const status = lastJsonLine(r.stdout);
  if (r.code !== 0 || !status || !status.ok) {
    const detail = (status && (status.error || status.trace)) || (r.stderr || '').trim().split(/\r?\n/).slice(-8).join('\n') || '转换器未返回结果';
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new HttpError(422, 'decompile-failed', detail);
  }

  const outRoot = path.resolve(status.output || path.join(dir, 'out'));
  const manifestPath = path.join(outRoot, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  const slides = [];
  for (const item of manifest.slides || []) {
    const rel = String(item.file || '');
    const filePath = path.resolve(outRoot, rel);
    if (!filePath.startsWith(outRoot + path.sep)) continue;
    slides.push({
      index: item.index,
      name: safeBase(item.name, `slide-${item.index}`),
      svg: await fsp.readFile(filePath, 'utf8'),
    });
  }
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});

  log(`decompile-pptx ${slides.length} 页 / ${Date.now() - t0} ms`);
  sendJson(res, 200, {
    ok: true,
    slides,
    notes: manifest.notes || [],
    warnings: manifest.warnings || [],
    canvas: manifest.canvas || null,
    ms: Date.now() - t0,
  }, origin);
}

/* ── 接口：PPTX 导入（.pptx → 可编辑文档） ──────────────────────────────
   走 TypeScript 转换器：不需要 Python，不需要网络，PPT 里的表格/图表/
   形状/文字都落成可编辑的元素。返回的是文档 JSON —— 外壳把它交给自己的
   loadDoc（带不可信输入闸门），而不是直接塞进页面。 */

async function handlePptxImport(req, res, origin) {
  const convert = await loadConvert({ root: ROOT, tmpDir: TMP_ROOT });
  if (!convert.ok) throw new HttpError(503, 'converter-missing', convert.error);
  const bytes = await bodyToPptx(req, req.headers['content-type']);
  const t0 = Date.now();
  let doc, report;
  try {
    ({ doc, report } = await convert.mod.convertPptx(bytes));
  } catch (err) {
    throw new HttpError(422, 'pptx-parse-failed',
      (err && err.message ? err.message : String(err)).slice(0, 400));
  }
  const slides = (doc && doc.slides) || [];
  log(`pptx-import ${slides.length} 页 / ${Date.now() - t0} ms`);
  sendJson(res, 200, {
    ok: true,
    doc,
    report,
    slides: slides.length,
    title: (doc && doc.title) || '',
    ms: Date.now() - t0,
  }, origin);
}

/* ── 接口：PPTX 导出（文档 → .pptx） ───────────────────────────────────
   与上面成对：文档 JSON 进，.pptx 字节出。零依赖的 TypeScript 写入器，
   产出真表格 / 真图表 / 真文本框。 */

async function handlePptxExport(req, res, origin) {
  const convert = await loadConvert({ root: ROOT, tmpDir: TMP_ROOT });
  if (!convert.ok) throw new HttpError(503, 'converter-missing', convert.error);
  const body = await readJson(req, MAX_JSON_BODY);
  const json = typeof body.doc === 'string' ? body.doc
    : (body.doc && typeof body.doc === 'object' ? JSON.stringify(body.doc) : '');
  if (!json) throw new HttpError(400, 'no-doc', '缺少 doc（文档 JSON）');

  const t0 = Date.now();
  let result;
  try {
    result = await convert.mod.wizdeckToPptx(json, { includeStates: body.includeStates !== false });
  } catch (err) {
    throw new HttpError(422, 'pptx-export-failed',
      (err && err.message ? err.message : String(err)).slice(0, 400));
  }
  const fileName = `${safeBase(body.title || result.title, 'wizdeck')}.pptx`;
  const bytes = Buffer.from(result.bytes);
  const ascii = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  res.writeHead(200, {
    ...corsHeaders(origin),
    'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'Content-Length': bytes.length,
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    'Cache-Control': 'no-store',
    'X-WizDeck-Slides': String(result.stats && result.stats.slides ? result.stats.slides : 0),
    'X-WizDeck-Ms': String(Date.now() - t0),
  });
  res.end(bytes);
  log(`pptx-export ${(bytes.length / 1024).toFixed(1)} KB / ${Date.now() - t0} ms`);
}

/* ── 接口：生成课件（代理 AI） ─────────────────────────────────────────
   主题 → compact 文档 JSON。这条接口不碰文档格式的落地：外壳拿到 doc 后交给
   自己的 untrusted 闸门（compactload.ts），和 Replace from JSON 同一条路。
   桥负责的两件事是：持有密钥调上游，以及把模型乱输出裁剪进版式词表。 */

const GENERATE_STATUS = {
  'no-topic': 400,
  'ai-missing': 503,
  /* 额度用尽是「要付钱」，不是「上游坏了」：给它自己的码，界面可以据此
     说人话（充值 / 换模型），而不是笼统的 502。 */
  'ai-quota': 402,
};

async function handleGenerate(req, res, origin) {
  const body = await readJson(req, MAX_GENERATE_BODY);
  const t0 = Date.now();
  let out;
  try {
    out = await generateDeck({
      topic: typeof body.topic === 'string' ? body.topic : '',
      pages: body.pages,
      brief: typeof body.brief === 'string' ? body.brief : '',
      audience: typeof body.audience === 'string' ? body.audience : '',
      tone: typeof body.tone === 'string' ? body.tone : '',
      language: typeof body.language === 'string' ? body.language : '',
      theme: typeof body.theme === 'string' ? body.theme : '',
      /* 当前文稿的页面尺寸：数据页的画框按它缩放（设计网格 1600×900） */
      size: body.size && typeof body.size === 'object' ? body.size : null,
      /* 界面里填的那份设置。密钥随请求进、随响应出（响应里没有它），
         桥不落盘；没带就用环境变量那份。 */
      ai: body.ai && typeof body.ai === 'object' ? body.ai : null,
    });
  } catch (err) {
    if (err instanceof GenerateError) {
      /* 上游原话只进日志：界面那行只有 400px 宽，给它几百字 JSON 等于
         没给。要排查时看这里（已抹掉密钥）。 */
      if (err.raw) log(`generate 上游原话：${err.raw}`);
      throw new HttpError(GENERATE_STATUS[err.code] || 502, err.code, err.detail);
    }
    throw err;
  }
  log(`generate ${out.slides} 页 / ${Date.now() - t0} ms`);
  sendJson(res, 200, {
    ok: true,
    doc: out.doc,
    slides: out.slides,
    title: out.doc.title,
    model: out.model,
    /* 模型写歪了什么（编造的版式、超字数、少页）——说清楚，不静默修 */
    warnings: out.warnings,
    ms: Date.now() - t0,
  }, origin);
}

/* ── 接口：下载 ──────────────────────────────────────────────────────── */

async function handleDownload(req, res, token, origin) {
  const entry = downloads.get(token);
  if (!entry || entry.expires < Date.now()) {
    downloads.delete(token);
    throw new HttpError(404, 'download-expired', '下载链接已失效，请重新编译');
  }
  let stat;
  try { stat = await fsp.stat(entry.filePath); } catch { throw new HttpError(404, 'download-missing', '输出文件已被清理'); }
  res.writeHead(200, {
    ...corsHeaders(origin),
    'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${encodeURIComponent(entry.name)}"; filename*=UTF-8''${encodeURIComponent(entry.name)}`,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(entry.filePath).pipe(res);
}

/* ── 路由 ────────────────────────────────────────────────────────────── */

const START_AT = nowIso();

async function handle(req, res) {
  const origin = req.headers.origin || '';
  if (!isAllowedOrigin(origin)) {
    sendJson(res, 403, {
      ok: false,
      error: 'forbidden-origin',
      detail: `只接受本机页面请求，收到 Origin: ${origin}`,
    }, '');
    return;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(origin));
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);
  const route = url.pathname;

  if (req.method === 'GET' && (route === '/' || route === '/index.html' || route === '/WizDeck.wizdeck.html')) {
    if (!fs.existsSync(HTML_FILE)) {
      sendText(res, 404, '还没有构建外壳，请先运行 npm run build', 'text/plain; charset=utf-8', origin);
      return;
    }
    sendText(res, 200, await fsp.readFile(HTML_FILE, 'utf8'), 'text/html; charset=utf-8', origin);
    return;
  }

  /* The retired DOM editor's shell, for the legacy regression rigs. */
  if (req.method === 'GET' && route === '/legacy.html') {
    if (!fs.existsSync(LEGACY_HTML_FILE)) {
      sendText(res, 404, 'legacy 外壳不存在', 'text/plain; charset=utf-8', origin);
      return;
    }
    sendText(res, 200, await fsp.readFile(LEGACY_HTML_FILE, 'utf8'), 'text/html; charset=utf-8', origin);
    return;
  }

  if (req.method === 'GET' && route === '/health') {
    await handleHealth(req, res, url, origin);
    return;
  }

  if (req.method === 'POST' && route === '/compile-svg') {
    await handleCompile(req, res, origin);
    return;
  }

  if (req.method === 'POST' && route === '/decompile-pptx') {
    await handleDecompile(req, res, origin);
    return;
  }

  if (req.method === 'POST' && route === '/pptx-import') {
    await handlePptxImport(req, res, origin);
    return;
  }

  if (req.method === 'POST' && route === '/pptx-export') {
    await handlePptxExport(req, res, origin);
    return;
  }

  if (req.method === 'POST' && route === '/generate') {
    await handleGenerate(req, res, origin);
    return;
  }

  if (req.method === 'GET' && route.startsWith('/download/')) {
    await handleDownload(req, res, route.slice('/download/'.length), origin);
    return;
  }

  if (route === '/favicon.ico') {
    res.writeHead(204, corsHeaders(origin));
    res.end();
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not-found', detail: route }, origin);
}

const server = http.createServer((req, res) => {
  const t0 = Date.now();
  handle(req, res)
    .catch((err) => {
      const status = err instanceof HttpError ? err.status : 500;
      const code = err instanceof HttpError ? err.code : 'internal-error';
      const detail = err instanceof HttpError ? err.detail : (err && err.stack ? err.stack : String(err));
      if (status >= 500) log('error:', err);
      if (!res.headersSent) {
        sendJson(res, status, { ok: false, error: code, detail }, req.headers.origin || '');
      } else {
        try { res.end(); } catch { /* ignore */ }
      }
    })
    .finally(() => {
      const tag = `${req.method} ${req.url} ${res.statusCode || '-'} ${Date.now() - t0}ms`;
      log(tag);
    });
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`[bridge] 端口 ${PORT} 已被占用。换一个：WIZDECK_PORT=5000 node bridge/serve.mjs`);
  } else {
    console.error('[bridge] 服务启动失败：', err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, async () => {
  await cleanupTmp();
  setInterval(cleanupTmp, 10 * 60 * 1000).unref();
  const py = await resolvePython();
  console.log(`WizDeck-PPT bridge → http://${HOST}:${PORT}/`);
  console.log(`  引擎页面 : ${fs.existsSync(HTML_FILE) ? HTML_FILE : '（尚未构建，先运行 npm run build）'}`);
  if (fs.existsSync(LEGACY_HTML_FILE)) console.log(`  旧外壳   : ${LEGACY_HTML_FILE}  →  http://${HOST}:${PORT}/legacy.html`);
  if (py.ok) {
    console.log(`  Python   : ${py.path} (${py.version})`);
    console.log(`  原生对象 : 表格/图表/公式 ${py.features.nativeObjects ? '可用' : '不可用'}` +
      ` · 合并形状 ${py.features.mergeShapes ? '可用' : '不可用（缺 skia-pathops / uharfbuzz，本工具链不需要）'}`);
  } else {
    console.log('  Python   : 未找到可用解释器（设置 WIZDECK_PYTHON 后重启）');
    for (const t of py.tried) console.log(`             - ${t.python}: ${t.reason}`);
  }
  const ai = aiConfig();
  console.log(`  生成入口 : ${ai.ok ? `可用 · ${ai.model} @ ${ai.host}` : `未配置（${ai.reason}）`}`);
  console.log('  Ctrl+C 退出');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log('shutting down');
    cleanupConvertBundle();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
