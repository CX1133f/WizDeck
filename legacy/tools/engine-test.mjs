/* 端到端：假 AI → 生成 → 渲染 → 原生导出 → python-pptx 验收 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { startEngineServices } from './lib/services.mjs';

/* ROOT 按脚本位置推导，不看 cwd：归档到 legacy/ 后仍然成立。 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'sk-test-key-do-not-echo-123456';
const PYTHON = process.env.WIZDECK_PYTHON || 'C:/Users/ChenXu/anaconda3/envs/pytorch/python.exe';

/* 引擎与假 AI 自己起、自己收。端口一律引用 services 里**实际**用的那个：
   写死端口的话，端口被占时会连到别人的服务上去，测试悄悄跑在旧代码上
   却一路绿灯（引擎在 EADDRINUSE 时是直接退出的，等就绪等到的却是遗留进程）。 */
const services = await startEngineServices({
  enginePort: 4181,
  engineEnv: { OPENAI_API_KEY: '', OPENAI_BASE_URL: '', OPENAI_MODEL: '' },
});
const BASE = services.base;
const MOCK_BASE = services.mockBase;
const logs = services.logs;

async function post(route, body, headers = {}) {
  const res = await fetch(BASE + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* binary or html */ }
  return { res, text, json };
}

let failed = false;
try {
  /* 1. 静态页与健康检查 */
  const home = await fetch(`${BASE}/`);
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.match(html, /WizDeck Studio/);
  assert.match(html, /app\.js/);
  const css = await fetch(`${BASE}/styles.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);

  const health = await (await fetch(`${BASE}/api/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.features.nativeExport, true, '需要 python-pptx 环境');
  assert.equal(health.themes.length, 3);
  assert.deepEqual(health.layouts.length, 9);

  /* 2. 未配置 Key 的错误必须可读 */
  const noKey = await post('/api/generate', { topic: '测试主题', ai: { baseUrl: `${MOCK_BASE}/v1`, apiKey: '' } });
  assert.equal(noKey.res.status, 400);
  assert.equal(noKey.json.error, 'no-api-key');

  /* 3. 正常生成（走假上游，回复带 markdown 围栏） */
  const gen = await post('/api/generate', {
    topic: '把 AI 接进真实工作流',
    audience: '公司管理层',
    slides: 8,
    tone: '专业、克制、有说服力',
    language: '简体中文',
    theme: 'ink',
    ai: { baseUrl: `${MOCK_BASE}/v1`, model: 'mock-model', apiKey: KEY },
  });
  assert.equal(gen.res.status, 200, gen.text.slice(0, 500));
  assert.equal(gen.json.ok, true);
  assert.equal(gen.json.deck.slides.length, 8);
  assert.equal(gen.json.slides.length, 8);
  assert.equal(gen.json.theme, 'ink');
  assert.equal(gen.json.model, 'mock-model');
  assert.ok(!gen.text.includes(KEY), '响应里不能出现 API Key');
  for (const slide of gen.json.slides) {
    assert.match(slide.svg, /<svg[^>]+viewBox="0 0 1920 1080"/);
    assert.ok(slide.notes.length > 0, '每页都要有备注');
  }
  assert.ok(gen.json.slides.some((s) => s.layout === 'table'));
  assert.ok(gen.json.slides.some((s) => s.layout === 'chart'));

  /* 4. 上游错误详情要脱敏 */
  const upstream = await post('/api/generate', {
    topic: '触发上游错误',
    ai: { baseUrl: `${MOCK_BASE}/v1`, model: 'fail-model', apiKey: KEY },
  });
  assert.equal(upstream.res.status, 502);
  assert.match(upstream.json.detail, /upstream exploded/);
  assert.ok(!upstream.text.includes(KEY));

  /* 5. 就地编辑 → 重新渲染 */
  const deck = gen.json.deck;
  deck.slides[0].title = '改过标题的封面';
  deck.slides[0].subtitle = '这一页来自前端编辑';
  const rendered = await post('/api/render', { deck, theme: 'paper' });
  assert.equal(rendered.res.status, 200, rendered.text.slice(0, 400));
  assert.equal(rendered.json.theme, 'paper');
  assert.equal(rendered.json.slides.length, 8);
  assert.match(rendered.json.slides[0].svg, /改过标题的封面/);
  assert.match(rendered.json.slides[0].svg, /#F7F2E8/i);

  /* 6. 原生导出 */
  const exported = await fetch(`${BASE}/api/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deck, theme: 'paper', title: '引擎测试', nativeObjects: true }),
  });
  if (exported.status !== 200) {
    throw new Error(`导出失败：${exported.status} ${await exported.text()}`);
  }
  const buf = Buffer.from(await exported.arrayBuffer());
  assert.ok(buf.length > 10000, `pptx 太小：${buf.length}`);
  assert.equal(buf[0], 0x50);
  assert.equal(buf[1], 0x4b);
  assert.equal(exported.headers.get('x-wizdeck-slides'), '8');
  const outDir = path.join(ROOT, 'tmp', 'engine-test');
  await fs.mkdir(outDir, { recursive: true });
  const outFile = path.join(outDir, 'engine-test.pptx');
  await fs.writeFile(outFile, buf);

  /* 7. python-pptx 验收：原生表格、原生图表、真文本、备注 */
  const code = [
    'import json, sys',
    'from pptx import Presentation',
    'p = Presentation(sys.argv[1])',
    "out = {'slides': len(p.slides), 'tables': 0, 'charts': 0, 'notes': 0, 'textShapes': 0, 'titles': []}",
    'for s in p.slides:',
    '    texts = []',
    '    for sh in s.shapes:',
    "        if sh.has_table: out['tables'] += 1",
    "        if sh.has_chart: out['charts'] += 1",
    "        if sh.has_text_frame and sh.text_frame.text.strip():",
    "            out['textShapes'] += 1",
    '            texts.append(sh.text_frame.text)',
    "    if s.has_notes_slide and s.notes_slide.notes_text_frame.text.strip(): out['notes'] += 1",
    "    out['titles'].append(texts[0] if texts else '')",
    'print(json.dumps(out, ensure_ascii=True))',
  ].join('\n');
  const py = spawnSync(PYTHON, ['-c', code, outFile], { encoding: 'utf8' });
  assert.equal(py.status, 0, py.stderr || py.stdout);
  const info = JSON.parse(py.stdout.trim().split(/\r?\n/).pop());
  assert.equal(info.slides, 8);
  assert.ok(info.tables >= 1, '缺少原生表格');
  assert.ok(info.charts >= 1, '缺少原生图表');
  assert.ok(info.textShapes >= 20, `原生文本过少：${info.textShapes}`);
  assert.equal(info.notes, 8, '每页都应带备注');

  console.log('\nPASS');
  console.log(JSON.stringify({
    slides: info.slides,
    tables: info.tables,
    charts: info.charts,
    textShapes: info.textShapes,
    notes: info.notes,
    pptxBytes: buf.length,
    pptx: outFile,
    /* 端口写在这里：一眼能看出这次用的是「自己起的」服务。 */
    ports: { engine: services.enginePort, mock: services.mockPort },
  }, null, 2));
} catch (err) {
  failed = true;
  console.error('\nFAIL:', err && err.stack ? err.stack : err);
  console.error('\n--- service logs ---');
  console.error(logs.join(''));
} finally {
  await services.stop();
  if (failed) process.exitCode = 1;
}
