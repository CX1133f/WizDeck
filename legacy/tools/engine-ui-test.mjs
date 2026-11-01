/* 工作台 UI 实测：生成 → 选页 → 改字 → 换主题 → 导出下载 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, sleep } from './lib/harness.mjs';
import { startEngineServices } from './lib/services.mjs';

const KEY = 'sk-ui-test-do-not-echo-123456';
/* 下载目录按脚本位置推导（legacy/），不依赖 cwd。 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const downloadDir = path.resolve(path.join(HERE, '..', 'tmp', 'ui-downloads'));

/* 引擎服务与假 AI 自己起、自己收：以前这两个得人工先在后台跑着，测试
   只管连，失败时唯一的报错是「等待超时」。
   端口一律引用 services 里**实际**用的那个 —— 写死端口的话，端口被占时
   就会连到别人的服务上去，测试悄悄跑在旧代码上却一路绿灯。 */
const services = await startEngineServices();
const BASE = services.base + '/';

async function fail(msg) {
  console.error('FAIL:', msg);
  if (ui) console.error(ui.logs.join('\n'));
  if (ui) ui.close();
  await services.stop();
  process.exit(1);
}

let ui = await open({ port: 9472, width: 1600, height: 1000, url: BASE });
const { ev, shot, send } = ui;

async function until(expr, timeout = 20000, label = expr) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await ev(expr).catch(() => false)) return true;
    await sleep(150);
  }
  await fail(`等待超时：${label}`);
}

try {
  await until('document.querySelector("#engine-status")?.textContent.includes("原生导出就绪")', 20000, '健康检查');
  await shot('tmp/ui-01-empty.png');

  const status = await ev('document.querySelector("#engine-status").textContent.trim()');
  if (!status.includes('原生导出就绪')) await fail(`引擎状态异常：${status}`);

  /* 配置假 AI，填主题并生成 */
  await ev(`(() => {
    const ai = document.querySelector('#ai-settings');
    ai.open = true;
    const base = document.querySelector('#ai-base');
    const model = document.querySelector('#ai-model');
    const key = document.querySelector('#ai-key');
    base.value = ${JSON.stringify(services.mockBase + '/v1')};
    model.value = 'mock-model';
    key.value = ${JSON.stringify(KEY)};
    base.dispatchEvent(new Event('input', { bubbles: true }));
    model.dispatchEvent(new Event('input', { bubbles: true }));
    key.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#topic').value = '把 AI 接进真实工作流';
    document.querySelector('#audience').value = '公司管理层';
    document.querySelector('#gen-form').requestSubmit();
    return true;
  })()`);

  await until('document.querySelectorAll(".slide-card").length === 8', 30000, '生成 8 页');
  await until('document.querySelector("#busy").hidden === true', 15000, '生成结束');
  const deckTitle = await ev('document.querySelector("#deck-title").textContent');
  if (deckTitle !== '把 AI 接进真实工作流') await fail(`标题不对：${deckTitle}`);
  const exportDisabled = await ev('document.querySelector("#btn-export").disabled');
  if (exportDisabled) await fail('生成后导出按钮应可用');
  await sleep(200);
  await shot('tmp/ui-02-generated.png');

  /* 选中第 2 页（要点页），改标题 */
  await ev('document.querySelectorAll(".slide-card")[1].click()');
  await until('document.querySelector("#inspector").hidden === false', 5000, '检查器打开');
  const tag = await ev('document.querySelector("#inspector-tag").textContent');
  if (tag !== '要点') await fail(`检查器版式标签不对：${tag}`);
  await shot('tmp/ui-03-inspector.png');

  await ev(`(() => {
    const input = document.querySelector('#inspector-body input[data-field="title"]');
    input.value = '三个必须补上的断点';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await until(
    'document.querySelectorAll(".slide-card")[1].querySelector(".slide-info h3").textContent === "三个必须补上的断点"',
    5000,
    '卡片标题同步',
  );
  await until(
    'document.querySelectorAll(".slide-card")[1].querySelector(".slide-preview").innerHTML.includes("三个必须补上的断点")',
    10000,
    '预览重新渲染',
  );
  await shot('tmp/ui-04-edited.png');

  /* 换主题：paper */
  await ev('document.querySelector(\'.theme-chip[data-theme="paper"]\').click()');
  await until(
    'document.querySelector(".slide-card .slide-preview svg rect")?.getAttribute("fill") === "#F7F2E8"',
    10000,
    '主题切换',
  );
  await shot('tmp/ui-05-theme-paper.png');

  /* UI 导出 */
  fs.rmSync(downloadDir, { recursive: true, force: true });
  fs.mkdirSync(downloadDir, { recursive: true });
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir }).catch(() => {});
  await ev('document.querySelector("#btn-export").click()');
  await until('Array.from(document.querySelectorAll(".toast")).some(t => t.textContent.includes("已导出"))', 40000, '导出完成');
  await sleep(1200);

  const files = fs.readdirSync(downloadDir);
  const pptx = files.find((f) => /\.pptx$/i.test(f));
  if (!pptx) await fail(`下载目录没有 pptx：${files.join(', ') || '(空)'}`);
  const bytes = fs.statSync(path.join(downloadDir, pptx)).size;
  if (bytes < 10000) await fail(`下载的 pptx 太小：${bytes}`);
  await shot('tmp/ui-06-exported.png');

  const errors = ui.errors.filter((e) => !/favicon/i.test(e));
  if (errors.length) await fail(`页面控制台错误：${errors.join(' | ')}`);

  console.log('PASS');
  console.log(JSON.stringify({
    deckTitle,
    slides: 8,
    inspector: tag,
    editedTitle: '三个必须补上的断点',
    theme: 'paper',
    download: pptx,
    bytes,
    consoleErrors: errors.length,
    /* 端口写在这里：一眼能看出这次用的是「自己起的」服务，
       而不是碰巧在监听上的遗留进程。 */
    ports: { engine: services.enginePort, mock: services.mockPort },
  }, null, 2));
  ui.close();
  await services.stop();
} catch (err) {
  await fail(err && err.stack ? err.stack : err);
}
