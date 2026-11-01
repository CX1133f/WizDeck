/* SVG 导入回归：ppt-master 稿 → 可编辑元素。
   断言结构、几何、类型；再真实点击一次证明「可选中」。
   用法：node tools/svg-import-test.mjs */
import fs from 'node:fs';
import path from 'node:path';
import { open, makeChecker, ROOT, sleep } from './lib/harness.mjs';

const FIX = path.join(ROOT, 'fixtures/svg');
const files = ['slide_02_pain_points.svg', 'slide_03_solution.svg', 'slide_05_roles.svg', 'contract_chart_table.svg'];
const items = files.map((f) => ({ name: f.replace(/\.svg$/, ''), svg: fs.readFileSync(path.join(FIX, f), 'utf8') }));

const c = makeChecker();
const b = await open();

const goto = async (i, wait = 800) => {
  await b.ev(`WD.app._internal.goSlide(${i}); 'ok'`);
  await sleep(wait);
};
const peek = (expr) => b.ev(`(() => { try { return ${expr}; } catch (e) { return { error: String((e && e.stack) || e) }; } })()`);

/* 1. 导入 */
const res = await b.ev(`(async () => {
  const r = WD.svgio.importSvgs(${JSON.stringify(items)}, { title: '导入回归' });
  WD.app.loadDeck(r.deck, '导入回归.svg');
  return { slides: r.deck.slides.length, warnings: r.warnings };
})()`);
c.check('导入页数正确', res.slides === items.length, '实际 ' + res.slides);
c.check('未解析图标有告警', res.warnings.some((w) => w.code === 'unresolved-icon'), JSON.stringify(res.warnings));

/* 2. 逐页结构 */
for (let i = 0; i < files.length; i++) {
  await goto(i);
  const info = await peek(`(() => {
    const doc = WD.app.E.stage.getDoc();
    const root = doc.querySelector('[data-wd-root]');
    if (!root) return { error: 'no-root', html: doc.body ? doc.body.innerHTML.slice(0, 120) : '' };
    const els = Array.from(root.children);
    const kinds = {};
    const bad = [];
    els.forEach(el => {
      const k = el.getAttribute('data-wd-added') || el.tagName.toLowerCase();
      kinds[k] = (kinds[k] || 0) + 1;
      const w = parseFloat(el.style.width), h = parseFloat(el.style.height);
      if (!(w > 0 && h > 0)) bad.push('zero-size:' + k);
      const l = parseFloat(el.style.left), t = parseFloat(el.style.top);
      if (l < -40 || t < -40 || l > 1960 || t > 1120) bad.push('out-of-canvas:' + k + '@' + l + ',' + t);
      if (el.hasAttribute('data-wd-points')) {
        const pts = JSON.parse(el.getAttribute('data-wd-points'));
        if (!Array.isArray(pts) || pts.length < 2) bad.push('bad-points:' + k);
      }
    });
    return { count: els.length, kinds, bad: bad.slice(0, 6), bg: root.style.background };
  })()`);
  if (info.error) { c.check(`第 ${i + 1} 页可查询`, false, info.error); continue; }
  c.check(`第 ${i + 1} 页有元素`, info.count > 4, JSON.stringify(info.kinds));
  c.check(`第 ${i + 1} 页无零尺寸/越界元素`, info.bad.length === 0, info.bad.join(', '));
  c.check(`第 ${i + 1} 页有背景色`, !!info.bg && info.bg !== 'rgba(0, 0, 0, 0)', info.bg);
}

/* 3. 原生对象：表格 / 图表 */
await goto(files.indexOf('contract_chart_table.svg'));
const native = await peek(`(() => {
  const doc = WD.app.E.stage.getDoc();
  const table = doc.querySelector('table[data-wd-added="table"]');
  const chart = doc.querySelector('img[data-wd-chart]');
  return {
    table: table ? {
      rows: table.rows.length,
      cols: table.rows[0] ? table.rows[0].cells.length : 0,
      h0: table.rows[0] ? table.rows[0].cells[0].textContent : '',
      b2: table.rows[3] ? table.rows[3].cells[1].textContent : '',
    } : null,
    chart: chart ? { kind: chart.getAttribute('data-wd-chart-kind'), data: JSON.parse(chart.getAttribute('data-wd-chart')) } : null,
  };
})()`);
c.check('表格还原为原生表格', !!native.table, JSON.stringify(native).slice(0, 200));
if (native.table) {
  c.check('表格行数 = 表头+4 行', native.table.rows === 5, '实际 ' + native.table.rows);
  c.check('表格列数 = 3', native.table.cols === 3, '实际 ' + native.table.cols);
  c.check('表格首格内容', native.table.h0 === '区域', native.table.h0);
  c.check('表格数据单元格', native.table.b2 === '286 万', native.table.b2);
}
c.check('图表还原为可改数据图表', !!native.chart && native.chart.data.labels.length === 3, JSON.stringify(native.chart && native.chart.data.labels));
if (native.chart) {
  c.check('图表分类正确', JSON.stringify(native.chart.data.labels) === JSON.stringify(['Q1', 'Q2', 'Q3']));
  c.check('图表两系列', native.chart.data.series.length === 2, '实际 ' + native.chart.data.series.length);
}

/* 4. 可编辑性：真实点击选中文本框 */
await goto(0);
const target = await peek(`(() => {
  const doc = WD.app.E.stage.getDoc();
  const frame = document.getElementById('stage-frame');
  const fr = frame.getBoundingClientRect();
  const scale = fr.width / (frame.clientWidth || 1920);
  const texts = Array.from(doc.querySelectorAll('[data-wd-root] > [data-wd-added="svg-text"]'));
  const el = texts.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return {
    x: Math.round(fr.left + (r.left + r.width / 2) * scale),
    y: Math.round(fr.top + (r.top + r.height / 2) * scale),
    text: (el.textContent || '').slice(0, 20),
    fullText: el.textContent || '',
    isText: WD.app._internal.isInlineTextTag(el, el.ownerDocument.defaultView),
  };
})()`);
if (!target || target.error) c.check('找到可点击文本框', false, target && target.error);
else {
  c.check('文本框可定位', target.x > 0 && target.y > 0, JSON.stringify(target).slice(0, 160));
  await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y, button: 'none' });
  await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1, buttons: 1 });
  await sleep(30);
  await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(250);
  const sel = await peek(`(() => ({ n: WD.app.E.selection.length, tag: WD.app.E.selection[0] ? (WD.app.E.selection[0].getAttribute('data-wd-added') || WD.app.E.selection[0].tagName) : '' }))()`);
  c.check('单点后选中 1 个元素', sel.n === 1, JSON.stringify(sel));
  c.check('选中的是文本框', sel.tag === 'svg-text', sel.tag);

  /* 双击 → 进入原地文字编辑（真正的「可编辑」证明）。
     上一步已经点过一次；clickCount=2 的按下会让浏览器补发 dblclick。
     短文本行的第二下会落在父页手柄上，引擎把「双击手柄」等价成双击元素。 */
  await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 2, buttons: 1 });
  await sleep(30);
  await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', buttons: 0, clickCount: 2 });
  await sleep(350);
  const edit = await peek(`(() => {
    const ed = WD.app.E.editing;
    return { editing: !!ed, node: ed ? (ed.getAttribute('data-wd-added') || ed.tagName) : '',
      contentEditable: !!(ed && ed.isContentEditable), text: ed ? (ed.textContent || '') : '' };
  })()`);
  c.check('双击进入文字编辑', !!edit.editing, JSON.stringify(edit));
  c.check('编辑节点可输入', edit.contentEditable === true, JSON.stringify(edit));

  /* 真的敲字：往编辑节点里插入文本，DOM 内容必须跟着变 */
  await b.send('Input.insertText', { text: '（可编辑）' });
  await sleep(120);
  const typed = await peek(`(() => {
    const ed = WD.app.E.editing;
    return { text: ed ? (ed.textContent || '') : '' };
  })()`);
  c.check('键入后文本变化', typed.text.includes('（可编辑）'), typed.text.slice(0, 40));

  /* 收尾：Esc 结束编辑，把内容还原成原文，别弄脏后续截图 */
  await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(200);
  const restored = await peek(`(() => {
    const doc = WD.app.E.stage.getDoc();
    const el = Array.from(doc.querySelectorAll('[data-wd-added="svg-text"]'))
      .find(n => (n.textContent || '').includes('（可编辑）'));
    if (el) el.textContent = ${JSON.stringify(target.fullText)};
    return { editing: !!WD.app.E.editing, found: !!el };
  })()`);
  c.check('Esc 结束编辑并还原文本', !restored.editing && restored.found, JSON.stringify(restored));
  await goto(0, 300);
}

/* 5. 截图（引擎内） */
await goto(0, 500);
await b.shot('tmp/import-p1.png');
await goto(3, 500);
await b.shot('tmp/import-p4.png');

c.check('无控制台错误', b.errors.length === 0, b.errors.slice(0, 3).join(' | '));
b.close();

/* 6. 源稿对照截图 */
{
  const b2 = await open({ port: 9471 });
  for (const [i, f] of files.entries()) {
    const wrap = path.join(ROOT, 'tmp', 'src-' + (i + 1) + '.html');
    fs.mkdirSync(path.dirname(wrap), { recursive: true });
    const abs = path.join(FIX, f).replace(/\\/g, '/');
    fs.writeFileSync(wrap, `<!doctype html><html><body style="margin:0;background:#fff"><img src="file:///${abs}" style="display:block;width:1920px;height:1080px"></body></html>`, 'utf8');
    await b2.send('Page.navigate', { url: 'file:///' + wrap.replace(/\\/g, '/') });
    await sleep(400);
    await b2.shot('tmp/source-p' + (i + 1) + '.png');
  }
  b2.close();
}

process.exit(c.report() ? 0 : 1);
