#!/usr/bin/env node
/* ============================================================================
   scripts/sync-brand-assets.mjs — 把 brand/ 里的资产注入到外壳代码
   ----------------------------------------------------------------------------
   为什么要有这个脚本。品牌资产有两份消费者，而它们不能互相 import：

     · slides/src/brand.ts —— 编辑器、启动屏、About 面板运行时读的实源。
     · slides/index.html  —— 静态页。闪屏必须在外壳包解析之前就画出来，
       所以它不能 import 任何模块；favicon 同理，只能手抄一份。

   以前这两份靠人肉抄，抄错了只有肉眼能发现。现在改成：brand/ 是唯一的
   源资产，脚本把生成好的片段写进两个文件；scripts/test-brand.mjs 再逐字
   断言两份一致 —— 抄错就跑测试跑红。

   改 logo 的流程：
     1. 替换 brand/ 里的资产（wizdeck-mark.svg / wizdeck-icon.svg /
        wizdeck-logo.webp）；
     2. node scripts/sync-brand-assets.mjs；
     3. node scripts/test-brand.mjs。

   用法：node scripts/sync-brand-assets.mjs [--check]
     --check  只比对，不写文件（CI 用；不一致就退出码 1）
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRAND_DIR = path.join(ROOT, 'brand');
const SRC = path.join(ROOT, 'slides', 'src');
const SLIDES = path.join(ROOT, 'slides');
const CHECK_ONLY = process.argv.includes('--check');

/* ── 资产 ───────────────────────────────────────────────────────────────── */

/** 取 SVG 文件里 <svg> 与 </svg> 之间的内容，压成一行（外层 <svg> 由代码补）。 */
function innerSvg(file) {
  const raw = fs.readFileSync(path.join(BRAND_DIR, file), 'utf8');
  const body = raw.replace(/<!--[\s\S]*?-->/g, '').replace(/<\?xml[\s\S]*?\?>/g, '');
  const start = body.indexOf('>', body.indexOf('<svg'));
  const end = body.lastIndexOf('</svg>');
  if (start < 0 || end < 0) throw new Error(`${file}: 不是一个 SVG 文件`);
  return body.slice(start + 1, end).replace(/\s+/g, ' ').trim();
}

/** 与 slides/src/brand.ts 的 svgDataUri() 逐字一致 —— 两边算出的 URI 必须相同。 */
function svgDataUri(svg) {
  return (
    'data:image/svg+xml,' +
    svg
      .replace(/\s+/g, ' ')
      .replace(/"/g, "'")
      .replace(/</g, '%3C')
      .replace(/>/g, '%3E')
      .replace(/#/g, '%23')
      .replace(/&/g, '%26')
  );
}

const MARK = innerSvg('wizdeck-mark.svg');
const ICON = innerSvg('wizdeck-icon.svg');
const LOGO_URI =
  'data:image/webp;base64,' +
  fs.readFileSync(path.join(BRAND_DIR, 'wizdeck-logo.webp')).toString('base64');

/* 这两串会被塞进 TS 的单引号字符串里，里面不能有单引号。 */
for (const [name, s] of [['BRAND_MARK', MARK], ['BRAND_ICON', ICON]]) {
  if (s.includes("'")) throw new Error(`${name} 里出现了单引号，无法安全注入单引号字符串`);
}
const FAVICON_URI = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${ICON}</svg>`,
);

/* ── 片段替换 ───────────────────────────────────────────────────────────── */

/** 把 start/end 标记之间的内容整段换掉；标记必须存在且唯一。 */
function replaceBlock(text, startMark, endMark, next, where) {
  const s = text.indexOf(startMark);
  const e = text.indexOf(endMark);
  if (s < 0 || e < 0) throw new Error(`${where}: 找不到标记 ${startMark} / ${endMark}`);
  if (text.indexOf(startMark, s + 1) >= 0) throw new Error(`${where}: 标记 ${startMark} 不唯一`);
  if (e < s) throw new Error(`${where}: 标记顺序反了`);
  return text.slice(0, s + startMark.length) + '\n' + next + '\n' + text.slice(e);
}

const BRAND_TS_BLOCK = [
  'export const BRAND_MARK = ' + JSON.stringify(MARK) + ';',
  'export const BRAND_ICON = ' + JSON.stringify(ICON) + ';',
  'export const BRAND_LOGO_URI = ' + JSON.stringify(LOGO_URI) + ';',
].join('\n');

const FAVICON_BLOCK = `    <link rel="icon" href="${FAVICON_URI}" />`;

const SPLASH_BLOCK = [
  '      <div class="bs-mark">',
  `        <img src="${LOGO_URI}" width="320" height="225" alt="" aria-hidden="true" />`,
  '      </div>',
].join('\n');

const JOBS = [
  {
    file: path.join(SRC, 'brand.ts'),
    start: '/* @brand:assets */',
    end: '/* /@brand:assets */',
    block: BRAND_TS_BLOCK,
  },
  {
    file: path.join(SLIDES, 'index.html'),
    start: '<!-- @brand:favicon -->',
    end: '<!-- /@brand:favicon -->',
    block: FAVICON_BLOCK,
  },
  {
    file: path.join(SLIDES, 'index.html'),
    start: '<!-- @brand:splash -->',
    end: '<!-- /@brand:splash -->',
    block: SPLASH_BLOCK,
  },
];

/* ── 执行 ───────────────────────────────────────────────────────────────── */

let changed = 0;
for (const job of JOBS) {
  const before = fs.readFileSync(job.file, 'utf8');
  const after = replaceBlock(before, job.start, job.end, job.block, path.relative(ROOT, job.file));
  if (after === before) continue;
  changed++;
  if (CHECK_ONLY) {
    console.log(`✗ ${path.relative(ROOT, job.file)} 与 brand/ 不同步（跑 node scripts/sync-brand-assets.mjs）`);
    continue;
  }
  fs.writeFileSync(job.file, after, 'utf8');
  console.log(`✓ ${path.relative(ROOT, job.file)} 已同步`);
}

console.log(
  CHECK_ONLY
    ? (changed ? '\n品牌资产不同步。' : '\n品牌资产已同步 ✓')
    : `\n完成：${changed} 个文件更新。mark ${MARK.length} 字符 · icon ${ICON.length} 字符 · logo ${LOGO_URI.length} 字符`,
);
if (CHECK_ONLY && changed) process.exit(1);
