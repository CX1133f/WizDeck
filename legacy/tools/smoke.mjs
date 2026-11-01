/* 基线冒烟：构建产物能开机、能载入样例、无控制台异常。
   用法：node tools/smoke.mjs */
import { open, makeChecker } from './lib/harness.mjs';

const c = makeChecker();
const b = await open();

const boot = await b.ev(`(() => ({
  hasWD: !!(window.WD && WD.app && WD.store),
  slides: WD.store.count(),
  canvas: [WD.util.CANVAS_W, WD.util.CANVAS_H],
  cssVar: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
}))()`);
c.check('引擎完成注册', boot.hasWD);
c.check('画布为 1920×1080', boot.canvas[0] === 1920 && boot.canvas[1] === 1080, JSON.stringify(boot.canvas));
c.check('样式已注入', !!boot.cssVar, boot.cssVar);

const sample = await b.ev(`(async () => {
  WD.app.loadSample();
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (WD.store.count() > 0) return WD.store.count();
    await new Promise(r => setTimeout(r, 150));
  }
  return 0;
})()`);
c.check('内置样例可载入', sample > 0, '页数 ' + sample);

const view = await b.ev(`(() => {
  const doc = WD.app.E.stage.getDoc();
  const root = WD.render.findRoot(doc);
  return { root: !!root, box: root ? [Math.round(root.getBoundingClientRect().width), Math.round(root.getBoundingClientRect().height)] : null };
})()`);
c.check('舞台渲染出画布根节点', view.root, JSON.stringify(view.box));

const png = await b.shot('tmp/smoke.png');
c.check('可截图', png.endsWith('smoke.png'));

c.check('无控制台错误', b.errors.length === 0, b.errors.slice(0, 3).join(' | '));

b.close();
process.exit(c.report() ? 0 : 1);
