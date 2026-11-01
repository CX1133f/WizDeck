#!/usr/bin/env node
/* ============================================================================
   scripts/test-generate.mjs — 生成入口（桥侧代理 AI）
   ----------------------------------------------------------------------------
   自己造一个假的 OpenAI 兼容端点，不联网、不需要真密钥。验的是桥这一侧的
   合同，而不是模型的品味：

     1. /health 报出 generate 能力，且**密钥不在健康报告里**
     2. POST /generate → compact wizdeck/slides 文档：十种页型（cover/section/
        bullets/two-col/cards/stats/table/chart/quote/closing）各自落对了地方——
        文字页走 layout+role，数据页（stats/table/chart）走显式画框，出来的是**真
        TableElement / 真 ChartElement**，坐标按 doc.size 缩放且不越界
     3. 模型写歪的东西（编造的 kind、没标题、卡片不是三张、行与表头不等长、
        超字数）被丢掉或截断，并且**说出来**
     4. **撑不起的数据页降级成要点页**：2 列 1 行的表、2 个分类的图、1 个数字的
        数字页都不再出表格/图表，内容转成文字保留（不丢），并说出来
     5. 听众/语气/语言/主题风格真的进了提示词；主题预设落在 doc.theme 与每页
        background 上
     6. 旧契约（layout + role 直出）仍然接受
     7. 上游 4xx 的错误文本里，我们的密钥已被抹掉
     8. 没主题 → 400；桥没配 AI → 503 并说明缺哪一项

   用法：node scripts/test-generate.mjs
   只验桥这一侧。外壳里那条「菜单 → 生成 → 落地成可编辑课件」的链路走的是
   Replace from JSON 同一个闸门（compactload.ts），由浏览器实测验收。
   ========================================================================== */
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.WIZDECK_PORT || 4197);
const BARE_PORT = Number(process.env.WIZDECK_BARE_PORT || 4198);
const AI_PORT = Number(process.env.MOCK_AI_PORT || 4199);
const BASE = `http://127.0.0.1:${PORT}`;
const BARE = `http://127.0.0.1:${BARE_PORT}`;
const SECRET = 'sk-test-SECRET-do-not-echo-1234';

let pass = 0;
const failures = [];
/* 假上游记下的最后一次提示词：验表单里的听众/语气/语言真的进了上游请求。 */
let lastSystem = '';
let lastUser = '';
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? '   ' + detail : '')); }
};

/* ── 词表（与 slides/src/model.ts 的 builtinLayouts、bridge/lib/generate.mjs
      的 KINDS/THEMES 同步）───────────────────────────────────────────── */
const SLOTS = {
  'layout-title': ['title', 'subtitle'],
  'layout-section': ['kicker', 'title'],
  'layout-title-content': ['title', 'body'],
  'layout-two-col': ['title', 'left', 'right'],
  'layout-three-cards': ['title', 'card1', 'card2', 'card3'],
  'layout-quote': ['quote', 'attribution'],
};
const INK = { background: '#0A111E', color: '#F3F7FD', accent: '#5B8CFF' };

/* ── 假 AI 的第一份输出：旧契约（layout + role 直出），一个「不太听话但能用」
      的模型输出 ─────────────────────────────────────────────────────── */
const REPLY = JSON.stringify({
  deck: {
    title: '测试主题：季度回顾',
    slides: [
      { layout: 'layout-title', elements: [
        { type: 'text', role: 'title', md: '季度回顾' },
        { type: 'text', role: 'subtitle', md: '2026 年第三季度' }],
      notes: '开场三十秒说清楚这页要解决什么。' },
      // 编造的版式 —— 必须整页丢掉并说明
      { layout: 'layout-barchart', elements: [{ type: 'text', role: 'title', md: '不该存在' }] },
      { layout: 'layout-title-content', elements: [
        { type: 'text', role: 'title', md: '进展' },
        { type: 'text', role: 'body', md: '- 完成 A\n- 完成 B' },
        // 该版式没有 card1 槽位
        { type: 'text', role: 'card1', md: '放错槽位' },
        // 生成器只出文字
        { type: 'image', role: 'body', src: 'https://example.invalid/x.png' }] },
      { layout: 'layout-three-cards', elements: [
        { type: 'text', role: 'title', md: '三条主线' },
        { type: 'text', role: 'card1', md: '用户增长' },
        { type: 'text', role: 'card2', md: '留存改善' },
        { type: 'text', role: 'card3', md: '成本下降' }] },
      { layout: 'layout-quote', elements: [
        // 超过 quote 的 280 字上限 —— 截断并说明
        { type: 'text', role: 'quote', md: '金'.repeat(400) },
        { type: 'text', role: 'attribution', md: '某位同事' }] },
      { layout: 'layout-two-col', elements: [
        { type: 'text', role: 'title', md: '对照' },
        { type: 'text', role: 'left', md: '上半年' },
        { type: 'text', role: 'right', md: '下半年' }] },
    ],
  },
});

/* ── 假 AI 的第二份输出：九种页型全跑一遍，外加五种歪法 ───────────────────
   主题里带 KINDS 就回这一份。歪法各自对应一条裁剪规则：
     · kind: 'timeline'        编造的页型 → 整页丢弃
     · bullets 没标题          → 整页丢弃
     · cards 只有两张          → 降级成要点页（三卡底板不会留一块空的）
     · stats 给五个数字        → 只留前四个
     · table 一行不等长 + 超长单元格 → 丢那行 + 截断那格
   chart 两种：柱状（两个系列）与饼图（一个系列）。
   另外四种「撑不起」的数据页（成分不足）也各来一页：
   · table 只有 2 列 2 行   → 降级成要点页（不是表格页）
   · chart 只有 2 个分类    → 降级成要点页（两个切片的饼图不是图表）
   · stats 只有 1 个数字    → 降级成要点页
   · two-col 只有一栏       → 降级成要点页（不留半页空白） */
const REPLY_KINDS = JSON.stringify({
  title: '十种页型全跑一遍',
  slides: [
    { kind: 'cover', title: '季度回顾', subtitle: '2026 年第三季度', notes: '开场说清楚这页解决什么。' },
    { kind: 'section', kicker: '第一部分', title: '业务进展' },
    { kind: 'bullets', title: '三件做完的事', bullets: ['**A** 上线', 'B 灰度到 20%', 'C 停了旧链路'] },
    { kind: 'two-col', title: '两条并行的线', left: '现状靠人工排期，交付靠加班。', right: '目标是把流程固化下来，让交付可预期。' },
    { kind: 'cards', title: '三条主线', cards: [
      { title: '增长', body: '新增用户 42 万' },
      { title: '留存', body: '次月留存 61%' },
      { title: '成本', body: '单位成本降 18%' }] },
    // 只有两张卡 → 降级为要点页
    { kind: 'cards', title: '两张卡的页', cards: [{ title: '甲', body: '第一件' }, { title: '乙', body: '第二件' }] },
    { kind: 'stats', title: '关键数字', stats: [
      { value: '128%', label: '目标完成率' }, { value: '42 万', label: '新增用户' }, { value: '-18%', label: '单位成本' }],
      insight: '三项都超过了季度目标。' },
    // 五个数字 → 只保留前四个
    { kind: 'stats', title: '超量数字', stats: [
      { value: '1', label: '一' }, { value: '2', label: '二' }, { value: '3', label: '三' },
      { value: '4', label: '四' }, { value: '5', label: '五' }] },
    { kind: 'table', title: '各区域对照', columns: ['区域', '营收', '同比'], rows: [
      ['华东', '1200', '+12%'], ['华北', '900', '+6%'], ['华南', '700', '-3%']] },
    // 一行不等长 + 一个超长单元格（只有 2 列 → 成分不足，降级成要点页）
    { kind: 'table', title: '脏表格', columns: ['项', '值'], rows: [
      ['甲', '乙'], ['丙'], ['丁', '长'.repeat(60)]], subtitle: '这一页会被修' },
    { kind: 'chart', title: '月度趋势', chartType: 'column',
      categories: ['1月', '2月', '3月', '4月'],
      series: [{ name: '营收', values: [10, 20, 30, 40] }, { name: '成本', values: [8, 12, 18, 22] }],
      insight: '二季度成本增速放缓。' },
    { kind: 'chart', title: '渠道占比', chartType: 'pie',
      categories: ['直销', '渠道', '线上'], series: [{ name: '营收', values: [50, 30, 20] }] },
    { kind: 'quote', text: '把每一页都当成唯一的一页来写。', attribution: '某位同事' },
    { kind: 'closing', title: '谢谢', subtitle: '提问时间' },
    // 编造的页型 —— 必须整页丢掉并说明
    { kind: 'timeline', title: '不该存在' },
    // 没有标题 —— 整页丢掉
    { kind: 'bullets', bullets: ['这条没有标题'] },
    // ── 撑不起的数据页：成分不够，不该出表格/图表/数字页 ──
    { kind: 'table', title: '两行的表', columns: ['方案', '代价'], rows: [['自建', '高'], ['外采', '中']] },
    { kind: 'chart', title: '两个分类的图', chartType: 'pie',
      categories: ['做', '不做'], series: [{ name: '人数', values: [3, 7] }] },
    { kind: 'stats', title: '一个数字的页', stats: [{ value: '42%', label: '转化率' }] },
    { kind: 'two-col', title: '少一栏', left: '只有左栏有内容。' },
  ],
});

const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const auth = req.headers.authorization || '';
    res.setHeader('Content-Type', 'application/json');
    if (body.includes('TRIGGER_401')) {
      // 故意把请求头回显进错误体：桥必须出门前把密钥抹掉
      res.writeHead(401);
      res.end(JSON.stringify({ error: { message: `bad key: ${auth}` } }));
      return;
    }
    if (body.includes('TRIGGER_QUOTA')) {
      // 百炼工作空间的免费额度用尽（用户实际遇到的那条）：上游给的是一整段
      // 英文 JSON。桥必须把它换成一句中文，并且**不把原文送进界面**。
      res.writeHead(403);
      res.end(JSON.stringify({
        error: {
          message: 'Free quota exhausted. To continue accessing the model on a paid basis, please add funds to your account or switch to a paid account.',
          request_id: 'ws-tesbzmbjjh1uvefj-cn-beijing-1-2',
        },
      }));
      return;
    }
    if (body.includes('TRIGGER_TRUNC')) {
      // 模型被自己的长度上限截断：finish_reason=length + 半截 JSON。
      // 桥必须点破是「截断」，而不是笼统的「JSON 解析不了」。
      res.writeHead(200);
      res.end(JSON.stringify({
        choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '{"format":"wizdeck/slides","slides":[{"layout":"cover"' } }],
      }));
      return;
    }
    // 记下这次收到的提示词：验「听众/语气/语言有没有真的进上游请求」
    try {
      const msgs = JSON.parse(body).messages || [];
      lastSystem = String((msgs.find((m) => m.role === 'system') || {}).content || '');
      lastUser = String((msgs.find((m) => m.role === 'user') || {}).content || '');
    } catch { lastSystem = ''; lastUser = ''; }
    res.writeHead(200);
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: '```json\n' + (body.includes('KINDS') ? REPLY_KINDS : REPLY) + '\n```',
        },
      }],
    }));
  });
});
/* listen 的失败是以 'error' 事件出来的，不会 reject 那个 promise；不接住它就
   是一坨裸栈，看不出是端口被谁占了。 */
await new Promise((resolve, reject) => {
  mock.once('error', reject);
  mock.listen(AI_PORT, '127.0.0.1', () => {
    mock.removeListener('error', reject);
    resolve();
  });
}).catch((e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`假 AI 端口 ${AI_PORT} 被占用（上一个夹具或 tmp/mock-ai.mjs 还开着？）——换一个：\n` +
      `  MOCK_AI_PORT=4209 WIZDECK_PORT=4212 WIZDECK_BARE_PORT=4213 node scripts/test-generate.mjs`);
    process.exit(1);
  }
  throw e;
});

/* ── 两个桥：配好 AI 的，和什么都没配的 ───────────────────────────────── */
const bridges = [];
/* Node's fetch keeps its sockets alive; closing the mock under a live
   keep-alive connection trips a libuv assertion on Windows at exit. So drop
   the connections first, and make this idempotent — the 'exit' handler and
   the happy path both call it. */
let stopped = false;
const stopAll = () => {
  if (stopped) return;
  stopped = true;
  for (const b of bridges) { try { b.proc.kill(); } catch { /* ignore */ } }
  try {
    if (mock.closeAllConnections) mock.closeAllConnections();
    mock.close();
  } catch { /* ignore */ }
};
process.on('exit', stopAll);

function startBridge(port, env) {
  const log = [];
  const proc = spawn(process.execPath, [path.join(ROOT, 'bridge', 'serve.mjs')], {
    cwd: ROOT,
    env: { ...process.env, WIZDECK_PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => log.push(d.toString()));
  proc.stderr.on('data', (d) => log.push('[err] ' + d.toString()));
  return { proc, log };
}

async function waitUp(base, log) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return await r.json();
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('桥未启动:\n' + log.join(''));
}

console.log('\n— 启动 —');
const armed = startBridge(PORT, {
  WIZDECK_AI_BASE_URL: `http://127.0.0.1:${AI_PORT}`,
  WIZDECK_AI_API_KEY: SECRET,
  WIZDECK_AI_MODEL: 'mock-model',
});
bridges.push(armed);
const bare = startBridge(BARE_PORT, {
  WIZDECK_AI_BASE_URL: '', WIZDECK_AI_API_KEY: '', WIZDECK_AI_MODEL: '',
});
bridges.push(bare);

let health;
let bareHealth;
try {
  health = await waitUp(BASE, armed.log);
  bareHealth = await waitUp(BARE, bare.log);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
console.log(`  两个桥已就绪 pid=${health.pid}/${bareHealth.pid}`);

/* ── 1. 能力报告 ───────────────────────────────────────────────────────── */
console.log('\n— /health —');
/* 桥活着就能生成：密钥可以是环境变量那份，也可以是界面里随请求带来的那份。
   所以 generate 恒真，`ai.ok` 只说明有没有默认值。 */
check('已配置时 generate 能力为真', health.features && health.features.generate === true);
check('报出模型名', health.ai && health.ai.model === 'mock-model', health.ai && health.ai.model);
check('报出上游 host', health.ai && health.ai.host === `127.0.0.1:${AI_PORT}`, health.ai && health.ai.host);
check('健康报告里不含密钥', !JSON.stringify(health).includes(SECRET));
check('未配置时 generate 依然可用（密钥可由界面提供）', bareHealth.features && bareHealth.features.generate === true);
check('未配置时 ai.ok 为假', bareHealth.ai && bareHealth.ai.ok === false);
check('未配置时说清了缺什么', /WIZDECK_AI_/.test((bareHealth.ai && bareHealth.ai.reason) || ''),
  bareHealth.ai && bareHealth.ai.reason);

/* ── 1b. 界面带来的密钥 ─────────────────────────────────────────────────
   没配任何环境变量的那个桥，靠请求里带的 ai 三项也应该能生成。 */
console.log('\n— 请求自带的模型设置 —');
const viaUi = await (await fetch(`${BARE}/generate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    topic: '靠界面密钥生成',
    pages: 4,
    ai: { baseUrl: `http://127.0.0.1:${AI_PORT}`, apiKey: 'sk-from-the-dialog-9876543210', model: 'dialog-model' },
  }),
})).json();
check('没配 env 也能用界面密钥生成', viaUi.ok === true, viaUi.detail || viaUi.error);
check('用的是请求里那个模型名', viaUi.model === 'dialog-model', viaUi.model);
check('响应里不回显请求带来的密钥', !JSON.stringify(viaUi).includes('sk-from-the-dialog-9876543210'));

const badScheme = await fetch(`${BARE}/generate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    topic: '试着让桥去达内网',
    ai: { baseUrl: 'http://192.168.1.9:8080', apiKey: 'sk-x', model: 'm' },
  }),
});
const badSchemeBody = await badScheme.json();
check('非本机的 http:// 地址被拒', badScheme.status === 503, String(badScheme.status));
check('拒绝时说明了原因', /https/.test(badSchemeBody.detail || ''), badSchemeBody.detail);

const partial = await fetch(`${BARE}/generate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ topic: '只填了地址', ai: { baseUrl: `http://127.0.0.1:${AI_PORT}`, apiKey: '', model: '' } }),
});
const partialBody = await partial.json();
check('三项不全时不猜，直接说缺什么', partial.status === 503 && /模型名|密钥/.test(partialBody.detail || ''), partialBody.detail);

const badUi = await fetch(`${BARE}/generate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    topic: 'TRIGGER_401 上游拒绝',
    ai: { baseUrl: `http://127.0.0.1:${AI_PORT}`, apiKey: 'sk-from-the-dialog-9876543210', model: 'dialog-model' },
  }),
});
const badUiBody = await badUi.json();
check('上游报错时，界面带来的密钥也被抹掉',
  badUi.status === 502 && !JSON.stringify(badUiBody).includes('sk-from-the-dialog-9876543210'), badUiBody.detail);
check('密钥被拒仍然说「密钥」（分类没被额度那条抢走）', /密钥/.test(badUiBody.detail || ''), badUiBody.detail);

/* 上游额度用尽（403 + 一整段英文 JSON）：这是用户实际遇到的那条。
   界面那行只有 400px 宽，给它几百字英文等于什么都没说——所以桥必须把
   上游原文挡在界面之外，换成一句能照着做的话。 */
const quota = await fetch(`${BARE}/generate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    topic: 'TRIGGER_QUOTA 额度用尽',
    ai: { baseUrl: `http://127.0.0.1:${AI_PORT}`, apiKey: 'sk-quota-9876543210', model: 'qwen3-max' },
  }),
});
const quotaBody = await quota.json();
check('额度用尽有自己的码（不是笼统的 502）', quota.status === 402 && quotaBody.error === 'ai-quota',
  quota.status + ' / ' + quotaBody.error);
check('额度用尽说清了怎么办', /额度/.test(quotaBody.detail || ''), quotaBody.detail);
check('额度用尽没有被误诊成「密钥被拒绝」', !/密钥/.test(quotaBody.detail || ''), quotaBody.detail);
check('界面里不出现上游的英文原文', !/Free quota exhausted/.test(JSON.stringify(quotaBody)), quotaBody.detail);
check('额度这条也不含密钥', !JSON.stringify(quotaBody).includes('sk-quota-9876543210'), quotaBody.detail);

/* finish_reason=length：模型被自己的长度上限截断，JSON 必然残缺。桥要点破是
   「截断」并给出可行动的话（减页数 / 换长输出模型），而不是笼统的解析失败。 */
const trunc = await fetch(`${BARE}/generate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    topic: 'TRIGGER_TRUNC 被截断',
    ai: { baseUrl: `http://127.0.0.1:${AI_PORT}`, apiKey: 'sk-trunc', model: 'qwen3-max' },
  }),
});
const truncBody = await trunc.json();
check('被长度上限截断时点破原因并给出解法',
  trunc.ok !== true && /截断|finish_reason=length/.test(truncBody.detail || '') && /页数|模型/.test(truncBody.detail || ''),
  truncBody.detail);

/* ── 2. 生成 ───────────────────────────────────────────────────────────── */
console.log('\n— POST /generate（旧契约：layout + role 直出）—');
const g = await (await fetch(`${BASE}/generate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ topic: '2026 年第三季度业务回顾，面向管理层', pages: 5 }),
})).json();
check('返回 ok', g.ok === true, g.detail || g.error);
const doc = g.doc || {};
check('是 compact 的 wizdeck/slides', doc.format === 'wizdeck/slides' && doc.version === 1 && doc.compact === true);
check('剥掉了模型多包的一层 deck 壳', Array.isArray(doc.slides) && doc.slides.length > 0);
const slides = doc.slides || [];
check('编造的版式让页数少了一页', slides.length === 5, `实际 ${slides.length}`);
check('每页版式都在词表里', slides.every((s) => !!SLOTS[s.layout]), slides.map((s) => s.layout).join(','));
check('每个 role 都是该版式的槽位', slides.every((s) => s.elements.every((e) => SLOTS[s.layout].includes(e.role))),
  JSON.stringify(slides.map((s) => [s.layout, s.elements.map((e) => e.role)])));
check('元素只有文字，且带 md 正文', slides.every((s) => s.elements.every((e) => e.type === 'text' && typeof e.md === 'string' && e.md)));
check('没有任何坐标泄漏进来', !JSON.stringify(doc).match(/"x"|"y"|"w"|"h"|"fontSize"/));
check('超字数的金句被截断', slides.some((s) => s.layout === 'layout-quote'
  && s.elements.some((e) => e.role === 'quote' && e.md.length <= 280)));
check('演讲备注保留了', slides.some((s) => typeof s.notes === 'string' && s.notes));

console.log('\n— 丢弃要说出来，不能静默修 —');
const w = (g.warnings || []).join('\n');
check('说了编造的版式', /layout-barchart/.test(w), w);
check('说了没有的槽位', /card1/.test(w), w);
check('说了不支持的元素类型', /image/.test(w), w);
check('说了截断', /截断/.test(w), w);

/* ── 2b. 十种页型：文字页走版式，数据页走画框 ─────────────────────────── */
console.log('\n— 十种页型（含真表格 / 真图表）—');
const SIZE = { width: 1280, height: 720 };
const post = (body) => fetch(`${BASE}/generate`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}).then((r) => r.json());

const k = await post({
  topic: 'KINDS 十种页型全跑一遍', pages: 18,
  audience: '管理层', tone: 'formal', language: 'zh-Hans', theme: 'ink', size: SIZE,
});
check('返回 ok', k.ok === true, k.detail || k.error);
const kdoc = k.doc || {};
const kslides = kdoc.slides || [];
check('留下 18 页（编造的 timeline 与没标题的 bullets 各丢一页）', kslides.length === 18, `实际 ${kslides.length}`);

const layoutSlides = kslides.filter((s) => s.layout);
const dataSlides = kslides.filter((s) => !s.layout);
check('十三页文字走内置版式', layoutSlides.length === 13, `实际 ${layoutSlides.length}`);
check('五页数据走显式画框（stats×2 / table×1 / chart×2）', dataSlides.length === 5, `实际 ${dataSlides.length}`);
check('数据页占比不超过三分之一（不是每页都塞表格图表）',
  dataSlides.length / kslides.length <= 1 / 3,
  `${dataSlides.length}/${kslides.length} = ${(dataSlides.length / kslides.length * 100).toFixed(1)}%`);
check('文字页的版式都在词表里', layoutSlides.every((s) => !!SLOTS[s.layout]), layoutSlides.map((s) => s.layout).join(','));
/* 版式的每个槽位都会实例化，缺一个就会漏出「Click to add subtitle」这类占位
   文案——所以角色集合必须与版式槽位集合**完全相等**。 */
check('文字页每个槽位都填了（占位文案不会漏出来）', layoutSlides.every((s) => s.elements.map((e) => e.role).sort().join(',')
  === [...SLOTS[s.layout]].sort().join(',')),
JSON.stringify(layoutSlides.map((s) => [s.layout, s.elements.map((e) => e.role)])));
check('文字页不带坐标与字号', layoutSlides.every((s) => s.elements.every((e) => e.x === undefined && e.fontSize === undefined)));

const frames = dataSlides.flatMap((s) => s.elements);
check('数据页每个元素都有数字画框', frames.every((e) => ['x', 'y', 'w', 'h'].every((p) => Number.isFinite(e[p]))));
check('画框全在画布内', frames.every((e) => e.x >= 0 && e.y >= 0 && e.x + e.w <= SIZE.width && e.y + e.h <= SIZE.height),
  JSON.stringify(frames.map((e) => [e.x, e.y, e.w, e.h])));

const tbl = (kslides.flatMap((s) => s.elements).find((e) => e.type === 'table')) || null;
check('表格是真 TableElement（header + columns + rows[].cells[].html）',
  !!tbl && tbl.header === true && Array.isArray(tbl.columns) && Array.isArray(tbl.rows)
  && tbl.rows.every((r) => Array.isArray(r.cells) && r.cells.every((c) => typeof c.html === 'string' && c.html)));
check('表格每行单元格数与列数一致', !!tbl && tbl.rows.every((r) => r.cells.length === tbl.columns.length),
  tbl && JSON.stringify([tbl.columns.length, tbl.rows.map((r) => r.cells.length)]));
check('表格画框按 1280×720 缩放（96/160/1088/496）',
  !!tbl && tbl.x === 96 && tbl.y === 160 && tbl.w === 1088 && tbl.h === 496,
  tbl && JSON.stringify([tbl.x, tbl.y, tbl.w, tbl.h]));

const charts = kslides.flatMap((s) => s.elements).filter((e) => e.type === 'chart');
const bar = charts.find((c) => c.preset === 'bar');
const pie = charts.find((c) => c.preset === 'pie');
check('两个图表页各出一个真 ChartElement', charts.length === 2, `实际 ${charts.length}`);
check('柱状图 preset=bar，option 是 category 轴 + 两个系列',
  !!bar && bar.option.xAxis.type === 'category' && bar.option.series.length === 2
  && bar.option.series.every((se) => se.type === 'bar'));
check('柱状图每个系列的数值与分类等长',
  !!bar && bar.option.series.every((se) => se.data.length === bar.option.xAxis.data.length
    && se.data.every(Number.isFinite)));
check('饼图 preset=pie，数据是 name/value 对',
  !!pie && pie.option.series[0].type === 'pie' && pie.option.series[0].data.length === 3
  && pie.option.series[0].data.every((d) => typeof d.name === 'string' && Number.isFinite(d.value)));

const statsTexts = kslides.flatMap((s) => s.elements)
  .filter((e) => e.type === 'text' && e.color === INK.accent && e.fontSize >= 40);
check('数字页的大数字用强调色、字号跟着缩放（64 → 51）',
  statsTexts.length === 7 && statsTexts.every((e) => e.fontSize === 51), `实际 ${statsTexts.length} 个`);

/* ── 撑不起的数据页：一个都不该再出表格/图表/数字页 ────────────────────── */
console.log('\n— 撑不起的数据页被降级了（不是「表格图标」）—');
const allTables = kslides.flatMap((s) => s.elements).filter((e) => e.type === 'table');
check('没有 2 列的小表（表至少 3 列 3 行）',
  allTables.every((t) => t.columns.length >= 3 && t.rows.length >= 4),
  JSON.stringify(allTables.map((t) => [t.columns.length, t.rows.length])));
const allCharts = kslides.flatMap((s) => s.elements).filter((e) => e.type === 'chart');
const chartCats = (c) => (c.option && c.option.xAxis ? c.option.xAxis.data : (c.option.series[0] || {}).data || []).length;
check('没有 2 个分类的小图（图至少 3 个分类）', allCharts.every((c) => chartCats(c) >= 3),
  JSON.stringify(allCharts.map(chartCats)));
const statsPages = dataSlides.filter((s) => !s.elements.some((e) => e.type === 'chart' || e.type === 'table'));
check('数字页至少两个大数字（一个数字不单独占一页）',
  statsPages.every((s) => s.elements.filter((e) => e.type === 'text' && e.fontSize >= 40).length >= 2),
  JSON.stringify(statsPages.map((s) => s.elements.filter((e) => e.type === 'text' && e.fontSize >= 40).length)));

const twoCol = kslides.filter((s) => s.layout === 'layout-two-col');
check('two-col 落成两栏版式（left / right 各一栏）',
  twoCol.length === 1 && twoCol[0].elements.map((e) => e.role).sort().join(',') === 'left,right,title',
  JSON.stringify(twoCol.map((s) => s.elements.map((e) => e.role))));

const bodies = layoutSlides.map((s) => (s.elements.find((e) => e.role === 'body') || {}).md || '').join('\n');
check('降级成要点页的内容没丢（表/图的每一行都还在）',
  /自建/.test(bodies) && /外采/.test(bodies) && /甲/.test(bodies) && /做/.test(bodies) && /42%/.test(bodies),
  bodies.replace(/\n/g, ' | ').slice(0, 220));

check('主题预设落在 doc.theme',
  kdoc.theme && kdoc.theme.background === INK.background && kdoc.theme.color === INK.color && kdoc.theme.accent === INK.accent,
  JSON.stringify(kdoc.theme));
check('每页都盖了主题背景', kslides.every((s) => s.background === INK.background));
check('演讲备注保留了', kslides.some((s) => typeof s.notes === 'string' && s.notes));

console.log('\n— 表单里的四项真的进了上游请求 —');
check('系统提示词写明了十种页型', /十种页面/.test(lastSystem) && /two-col/.test(lastSystem) && /chart/.test(lastSystem));
check('提示词要求页型多变（相邻两页不重样）', /相邻两页不要是同一种页型/.test(lastSystem));
check('提示词要求数据页克制（没有数据不要硬造表格图表）',
  /没有数据就不要硬造/.test(lastSystem) && /会被降级成要点页/.test(lastSystem));
check('提示词不许编数字', /没有依据的数字不要编/.test(lastSystem));
check('目标听众进了提示词', /目标听众：管理层/.test(lastUser), lastUser);
check('语气进了提示词', /语气：formal/.test(lastUser), lastUser);
check('语言进了提示词', /语言：zh-Hans/.test(lastUser), lastUser);
check('提示词里没有密钥', !lastSystem.includes(SECRET) && !lastUser.includes(SECRET));

console.log('\n— 十种页型的丢弃也要说出来 —');
const kw = (k.warnings || []).join('\n');
check('说了编造的页型', /timeline/.test(kw), kw);
check('说了没标题的页被丢', /没有标题/.test(kw), kw);
check('说了两张卡降级成要点页', /降级/.test(kw), kw);
check('说了数字超量只留前四个', /只保留前 4/.test(kw), kw);
check('说了行与表头不等长', /不等长/.test(kw), kw);
check('说了超长单元格被截断', /截断/.test(kw), kw);
check('说了撑不起的数据页被降级', /撑不起/.test(kw), kw);
check('说了少一栏的两栏页被降级', /只有 左栏/.test(kw), kw);

console.log('\n— 画框跟着课件尺寸走 —');
const big = await post({ topic: 'KINDS 大画布', pages: 13, theme: 'ink', size: { width: 1600, height: 900 } });
const bigTbl = ((big.doc || {}).slides || []).flatMap((s) => s.elements).find((e) => e.type === 'table');
check('1600×900 的画布上表格是 120/200/1360/620',
  !!bigTbl && bigTbl.x === 120 && bigTbl.y === 200 && bigTbl.w === 1360 && bigTbl.h === 620,
  bigTbl && JSON.stringify([bigTbl.x, bigTbl.y, bigTbl.w, bigTbl.h]));
const nosize = await post({ topic: 'KINDS 不带尺寸', pages: 13 });
const nosizeFrames = ((nosize.doc || {}).slides || []).filter((s) => !s.layout).flatMap((s) => s.elements);
/* 请求没带 size 时按 newDoc() 的 1280×720 落框：外壳拿到的稿子尺寸就是它，
   画框超出画布的话第一屏就能看见文字被切掉。 */
check('没带尺寸时按 1280×720 落框，且不越界',
  nosizeFrames.length > 0 && nosizeFrames.every((e) => e.x >= 0 && e.y >= 0 && e.x + e.w <= 1280 && e.y + e.h <= 720),
  JSON.stringify(nosizeFrames.map((e) => [e.x, e.y, e.w, e.h])));

/* ── 3. 错误面 ─────────────────────────────────────────────────────────── */
console.log('\n— 错误面 —');
const noTopic = await fetch(`${BASE}/generate`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic: '' }),
});
check('没主题 → 400', noTopic.status === 400);
check('没主题的错误码是 no-topic', (await noTopic.json()).error === 'no-topic');

const bad = await fetch(`${BASE}/generate`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic: 'TRIGGER_401 上游拒绝' }),
});
const badBody = await bad.json();
check('上游 401 → 502', bad.status === 502, String(bad.status));
check('错误里说明了上游', /127\.0\.0\.1/.test(badBody.detail || ''), badBody.detail);
check('上游错误里不含密钥', !JSON.stringify(badBody).includes(SECRET), badBody.detail);

const bareGen = await fetch(`${BARE}/generate`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic: '随便什么' }),
});
const bareGenBody = await bareGen.json();
check('没配 AI → 503', bareGen.status === 503, String(bareGen.status));
check('503 说清了缺哪一项', /WIZDECK_AI_BASE_URL/.test(bareGenBody.detail || ''), bareGenBody.detail);

const cors = await fetch(`${BASE}/generate`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'file://' }, body: JSON.stringify({ topic: '' }),
});
check('file:// 页面照样能调（Origin 放行）', cors.headers.get('access-control-allow-origin') === '*');

console.log('');
/* 收尾：等子进程真的退出，再 process.exit。在 Windows 上杀掉仍持有 stdio
   管道的子进程后立刻退出，会间歇性撞上 libuv 的句柄断言（打印全绿、退出码
   却是崩溃码）——那会让这个夹具在 CI 里看起来像产品坏了。 */
const finish = (code) => {
  let pending = bridges.length
  const bail = setTimeout(() => process.exit(code), 3000)
  const tick = () => { if (--pending <= 0) { clearTimeout(bail); process.exit(code) } }
  for (const b of bridges) b.proc.once('exit', tick)
  stopAll()
}
if (failures.length) {
  console.log(`${pass}/${pass + failures.length} 通过，失败：`);
  for (const f of failures) console.log('  - ' + f);
  finish(1);
} else {
  console.log(`全部 ${pass} 项通过`);
  finish(0);
}
