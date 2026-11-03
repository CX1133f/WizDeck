#!/usr/bin/env node
/* ============================================================================
   scripts/test-brand.mjs — WizDeck 的品牌回归
   ----------------------------------------------------------------------------
   品牌化最容易坏在「悄悄漂移」上：favicon 是一份手抄的副本、色板散落在
   十几个文件里、换完品牌色之后某个按钮的白字掉到 4.5:1 以下——都不会报错，
   只会在某天被发现。这个测试把三件事钉死：

     1. 单一事实源：slides/src/brand.ts 是标记与色板的唯一出处，
        index.html 的 favicon 必须与它逐字相同（它没法 import，只能抄一份）。
     2. 色板：chrome 的 token 必须是 TeacherWiz 那套（品牌蓝 #2F80ED、
        暖橙 #F2994A），旧的 Bento 品牌（琥珀 #f7a600 / 珊瑚 #FF9E8A）
        不得再出现在外壳代码里。
     3. 对比度：把 token 的实际取值拿出来算 WCAG 对比度 —— 品牌蓝实底上的
        白字、词标蓝字、纸面上的深蓝标签、夜里��浅蓝标签，逐条给数字。

   用法：node scripts/test-brand.mjs
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SLIDES = path.join(ROOT, 'slides');
const SRC = path.join(SLIDES, 'src');

let pass = 0;
const failures = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? '   ' + detail : '')); }
};

/* ── WCAG 对比度 ──────────────────────────────────────────────────────── */
const srgb = (c) => {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
};
const luminance = (hex) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return 0.2126 * srgb((n >> 16) & 255) + 0.7152 * srgb((n >> 8) & 255) + 0.0722 * srgb(n & 255);
};
const ratio = (a, b) => {
  const la = luminance(a), lb = luminance(b);
  if (la === null || lb === null) return null;
  const hi = Math.max(la, lb), lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
};

/* ── 1. 单一事实源 ────────────────────────────────────────────────────── */
console.log('\n— 单一事实源 —');
const brandSrc = fs.readFileSync(path.join(SRC, 'brand.ts'), 'utf8');
const stylesCss = fs.readFileSync(path.join(SRC, 'styles.css'), 'utf8');
const modelSrc = fs.readFileSync(path.join(SRC, 'model.ts'), 'utf8');
const brandModule = await import('file:///' + path.join(SRC, 'brand.ts').replace(/\\/g, '/'));

check('brand.ts 存在且导出标记', typeof brandModule.BRAND_MARK === 'string' && brandModule.BRAND_MARK.length > 100);
check('brand.ts 导出图标', typeof brandModule.BRAND_ICON === 'string' && brandModule.BRAND_ICON.length > 100);
check('brand.ts 导出 favicon URI', typeof brandModule.BRAND_ICON_URI === 'string' && brandModule.BRAND_ICON_URI.startsWith('data:image/svg+xml,'));
check('brand.ts 导出主标记（插画）URI', typeof brandModule.BRAND_LOGO_URI === 'string' && brandModule.BRAND_LOGO_URI.startsWith('data:image/webp;base64,'));

/* 简化小标是主标记的降级版本，16-32px 靠它。它必须和主标记同一套视觉语言：
   品牌蓝的窗口 + 白色卡片 + 暖橙的星芒与缎带。 */
check('简化小标用了品牌蓝', brandModule.BRAND_MARK.includes('#2F80ED'));
check('简化小标用了暖橙', brandModule.BRAND_MARK.includes('#F2994A'));
check('简化小标用了白色卡片', brandModule.BRAND_MARK.includes('#FFFFFF'));
check('简化小标没有旧的 coral', !/#ff9e8a/i.test(brandModule.BRAND_MARK));
check('favicon 用了品牌蓝', brandModule.BRAND_ICON.includes('#2F80ED'));
check('favicon 用了暖橙', brandModule.BRAND_ICON.includes('#F2994A'));
check('favicon 没有旧的 coral', !/#ff9e8a/i.test(brandModule.BRAND_ICON));

/* 资产本体在 brand/ —— 同步脚本从那里读，改 logo 的入口。 */
const BRAND_DIR = path.join(ROOT, 'brand');
for (const f of ['wizdeck-mark.svg', 'wizdeck-icon.svg', 'wizdeck-logo.webp', 'wizdeck-logo.png', 'wizdeck-mark.png']) {
  check('brand/' + f + ' 存在', fs.existsSync(path.join(BRAND_DIR, f)));
}

const indexHtml = fs.readFileSync(path.join(SLIDES, 'index.html'), 'utf8');
const faviconMatch = /<link rel="icon" href="([^"]+)"/.exec(indexHtml);
check('index.html 有 favicon', !!faviconMatch);
check(
  'favicon 与 brand.ts 逐字一致（防漂移）',
  !!faviconMatch && faviconMatch[1] === brandModule.BRAND_ICON_URI,
  faviconMatch ? ('长度 ' + faviconMatch[1].length + ' vs ' + brandModule.BRAND_ICON_URI.length) : 'no favicon',
);

/* ── 2. 色板 ─────────────────────────────────────────────────────────── */
console.log('\n— TeacherWiz 色板 —');
const BRAND = brandModule.BRAND;
check('品牌主色 = TeacherWiz 品牌蓝 #2F80ED', BRAND.accent === '#2F80ED', BRAND.accent);
check('暖色 = TeacherWiz 暖橙 #F2994A', BRAND.warm === '#F2994A', BRAND.warm);
check('页面底色 = TeacherWiz bg-page #F1F5FB', BRAND.chrome === '#F1F5FB', BRAND.chrome);

const css = fs.readFileSync(path.join(SRC, 'styles.css'), 'utf8');
const lightBlock = /:root,\s*:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/.exec(css);
check('styles.css 有浅色主题 token 块', !!lightBlock);
if (lightBlock) {
  const b = lightBlock[1];
  check('chrome token = #F1F5FB', b.includes('--chrome: #F1F5FB;'));
  check('accent token = #2F80ED', b.includes('--accent: #2F80ED;'));
  check('accent 实底 token = #2470cf', b.includes('--accent-solid: #2470cf;'));
  check('warm token = #F2994A', b.includes('--warm: #F2994A;'));
  check('深色主题有独立的 accent-ink', /:root\[data-theme="dark"\][\s\S]*?--accent-ink:\s*#8AB4F0;/.test(css));
  check('深色主题有独立的 accent-solid', /:root\[data-theme="dark"\][\s\S]*?--accent-solid:\s*#2470cf;/.test(css));
}

/* 旧品牌字面量不得再出现在外壳代码里（示例稿在 scripts/fixtures，不在扫描范围内）。 */
console.log('\n— 旧品牌残留 —');
/* 整个旧 coral 色族都要盯着：换色时只改了 #FF9E8A 一个，#C25A43（深珊瑚）
   和 #FFBCA8 / #ED8266 / #FFB29B 都漏在别处过 —— 尤其是一个写死在 CSS 里的
   「去更新」链接色。 */
const DEAD = ['#f7a600', '#F7A600', '#FF9E8A', '#ff9e8a', '#5b8def', '#5B8DEF',
  '#c25a43', '#C25A43', '#ffbca8', '#FFBCA8', '#ed8266', '#ED8266', '#ffb29b', '#FFB29B'];
const scanFiles = [];
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(ts|css|html)$/.test(e.name)) scanFiles.push(p);
  }
};
walk(SRC);
scanFiles.push(path.join(SLIDES, 'index.html'));
const hits = [];
for (const f of scanFiles) {
  const t = fs.readFileSync(f, 'utf8');
  for (const d of DEAD) {
    if (t.includes(d)) hits.push(path.relative(ROOT, f) + ' → ' + d);
  }
}
check('外壳代码里没有旧的 Bento 品牌色', hits.length === 0, hits.slice(0, 6).join(' | '));

const starter = fs.readFileSync(path.join(ROOT, 'scripts/fixtures/showcase-deck.ts'), 'utf8');
check('showcase deck 用品牌蓝做标签', starter.includes('BLUE_SOFT') && starter.includes('BLUE_DEEP'));
check('showcase deck 用暖橙做高亮', starter.includes("const WARM = '#F2994A'"));
check('showcase deck 没有旧 coral 命名', !/\bPEACH\b/.test(starter));

check('默认主题 accent = 品牌蓝', /accent:\s*BRAND\.accent,/.test(modelSrc));

/* ── 3. 对比度（用 token 的实际取值算） ───────────────────────────────── */
console.log('\n— 对比度（WCAG 2.1） —');
const T = {
  accent: '#2F80ED',
  accentInk: '#1c5bab',
  accentOn: '#FFFFFF',
  accentSolid: '#2470cf',
  warm: '#F2994A',
  warmDeep: '#D97E30',
  warmOn: '#1E293B',
  chrome: '#F1F5FB',
  surface: '#FFFFFF',
  ink: '#0D1B2E',
  paper: '#F2F0EA',
  blueSoft: '#8AB4F0',
  blueDeep: '#1c5bab',
};
const pairs = [
  ['主按钮白字 / 品牌蓝实底', T.accentOn, T.accentSolid, 4.5],
  ['词标蓝字 / 页面底色', T.accentInk, T.chrome, 4.5],
  ['暖橙上的深墨字', T.warmOn, T.warm, 4.5],
  ['夜ground上的浅蓝标签', T.blueSoft, T.ink, 4.5],
  ['纸面底上的深蓝标签', T.blueDeep, T.paper, 4.5],
  ['深蓝实底白字（hover）', T.accentOn, '#1c5bab', 4.5],
];
for (const [name, fg, bg, min] of pairs) {
  const r = ratio(fg, bg);
  check(name + ' ≥ ' + min + ':1', r !== null && r >= min, r === null ? 'bad colour' : r.toFixed(2) + ':1');
}
/* 亮品牌蓝压白字只有 3.87:1 —— 所以实底用的是深一档的蓝。这条把「为什么有
   两个蓝」写成断言：哪天有人把实底改成 #2F80ED，这里立刻红。 */
const brightWhite = ratio('#FFFFFF', '#2F80ED');
console.log(`  （品牌蓝 #2F80ED 压白字只有 ${brightWhite.toFixed(2)}:1，所以实底用 #2470cf）`);
const solidWhite = ratio('#FFFFFF', '#2470cf');
check('实底蓝压白字 ≥ 4.5:1（比亮品牌蓝更达标）', solidWhite >= 4.5, solidWhite.toFixed(2) + ':1');

/* ── 4. 浅底上的暖橙文字（换色时踩过的坑） ───────────────────────────── */
console.log('\n— 浅底文字的暖橙 —');
/* WARM (#F2994A) 与 WARM_DEEP (#D97E30) 是暗底上的填充与强调色；作为浅底
   上的文字它们只有 1.95:1 / 2.64:1，远低于 13px 粗体要的 4.5:1。所以浅底
   文字另有一档压深的暖橙 WARM_INK。 */
const warmInk = /const WARM_INK = '(#[0-9A-Fa-f]{6})'/.exec(starter);
check('showcase deck 有 WARM_INK（浅底文字专用的压深暖橙）', !!warmInk);
if (warmInk) {
  const onPaper = ratio(warmInk[1], T.paper);
  const onWhite = ratio(warmInk[1], T.surface);
  check('WARM_INK / 纸面底 ≥ 4.5:1', onPaper >= 4.5, onPaper.toFixed(2) + ':1');
  check('WARM_INK / 白卡片 ≥ 4.5:1', onWhite >= 4.5, onWhite.toFixed(2) + ':1');
  check('SHIPPED 标签用 WARM_INK（不是 WARM_DEEP）', /html: 'SHIPPED'[\s\S]{0,240}color: WARM_INK/.test(starter));
  check('YOU TYPE 标签用 WARM_INK（不是 WARM_DEEP）', /html: 'YOU TYPE'[\s\S]{0,240}color: WARM_INK/.test(starter));
}
check('WARM_DEEP 在纸底只有 2.64:1，不能当浅底文字色', ratio(T.warmDeep, T.paper) < 4.5, ratio(T.warmDeep, T.paper).toFixed(2) + ':1');

/* 暗底上的次要文字（键帽标签、说明文案）也要看得清：它们的 alpha 决定
   对比度，别被调回 0.55/0.6 —— 那是 3.4~4.5:1 的线以下。 */
const secondary = [...starter.matchAll(/color: 'rgba\(182,193,210,([0-9.]+)\)'/g)].map((m) => parseFloat(m[1]));
check('暗底次要文字的 alpha ≥ 0.72（≥4.8:1）', secondary.length > 0 && secondary.every((a) => a >= 0.72), secondary.join(', '));

/* ── 5. 启动闪屏 ─────────────────────────────────────────────────────── */
console.log('\n— 启动闪屏 —');
const splashMatch = /<div class="bs-mark">([\s\S]*?)<\/div>/.exec(indexHtml);
check('闪屏有标记', !!splashMatch);
if (splashMatch) {
  /* 闪屏画的是主标记（那幅插画），不是简化小标。它是位图，所以这里不比
     图元个数，而是比那张图的 data URI 与事实源逐字相同 —— 闪屏不能 import
     brand.ts（那时模块还没跑），所以它内联了一份，抄错了就会闪出旧图。 */
  const img = /<img[^>]+src="([^"]+)"/.exec(splashMatch[1]);
  check('闪屏用内联图片画主标记', !!img);
  if (img) {
    check(
      '闪屏的主标记与 brand.ts 逐字一致（防漂移）',
      img[1] === brandModule.BRAND_LOGO_URI,
      img[1] ? ('长度 ' + img[1].length + ' vs ' + brandModule.BRAND_LOGO_URI.length) : 'no img',
    );
    check('闪屏主标记是透明底的 WebP（无边框、无白底板）', img[1].startsWith('data:image/webp;base64,'));
    /* 尺寸写死：闪屏画之前不能没有固有尺寸，否则会先塌成 0 再撑开。 */
    check('闪屏主标记写死了宽高', /<img[^>]+width="\d+"[^>]+height="\d+"/.test(splashMatch[1]));
  }
}
check('闪屏文字是品牌蓝 + 暖橙', /\.bs-word b\{color:#F2994A/.test(indexHtml));




/* ── 7. 与 TeacherWiz 的设计令牌逐值一致 ────────────────────────────────
   一套产品两种蓝是最容易发生、也最难自查的漂移：课件里的蓝和宿主的蓝差一个
   色阶，同屏就看得出来。这里把宿主的 tokens.css 抄成期望值钉住 —— 改任何一边
   而另一边没跟，这一节就红。

   期望值来自 TeacherWiz/frontend/src/styles/tokens.css（那份文件是宿主的唯一
   事实源，不随本项目改动）。 */
console.log('\n— 与 TeacherWiz 设计令牌一致 —');
const TOKENS = {
  '--ink': '#1E293B',
  '--ink-2': '#5A6B82',
  '--ink-3': '#93A2B6',
  '--muted': '#64748B',
  '--chrome': '#F1F5FB',
  '--line': '#E2E9F1',
  '--accent': '#2F80ED',
  '--accent-ink': '#1c5bab',
  '--accent-solid': '#2470cf',
  '--accent-solid-hover': '#1c5bab',
  '--accent-050': '#EAF2FD',
  '--accent-100': '#DCEAFB',
  '--accent-300': '#8AB4F0',
  '--blue': '#4C8FF0',
  '--warm': '#F2994A',
  '--warm-deep': '#d97e30',
  '--warm-050': '#FDF1E6',
  '--success': '#27AE60',
  '--danger': '#E05A64',
};
const tokenBlock = /:root, :root\[data-theme="light"\] \{([\s\S]*?)\n\}/.exec(stylesCss);
check('styles.css 有亮色令牌块', !!tokenBlock);
if (tokenBlock) {
  const body = tokenBlock[1];
  const valueOf = (token) => {
    const at = body.indexOf(`${token}:`);
    if (at < 0) return '(缺)';
    return (body.slice(at + token.length + 1).split(';')[0] || '').trim();
  };
  for (const [token, want] of Object.entries(TOKENS)) {
    const got = valueOf(token);
    check(`${token} = ${want}`, got.toLowerCase() === want.toLowerCase(), got);
  }
}
/* 暗色块不能漏掉新增的角色：漏一个，深色模式下那块就是透明的或继承错的。 */
const darkBlock = /:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/.exec(stylesCss);
check('styles.css 有暗色令牌块', !!darkBlock);
if (darkBlock) {
  for (const token of ['--ink-3', '--accent-050', '--accent-100', '--accent-300', '--warm-deep', '--warm-050', '--success', '--danger', '--aurora', '--glass']) {
    check(`暗色块也定义了 ${token}`, darkBlock[1].includes(`${token}:`));
  }
}
check('页面底色 = 宿主 --bg-page', /--chrome:\s*#F1F5FB/i.test(stylesCss));
/* 极光底与玻璃底跟着「开始做一份新稿子」这件事走了：独立的首屏没有了，
   那个位置现在是左栏的「AI 创作」格。所以品牌检查跟到这里 —— 断言的还是
   同一件事（品牌蓝 + 暖橙的极光、玻璃卡片），只是换了它们现在所在的地方。 */
check('AI 创作面板用品牌极光底（品牌蓝 + 暖橙）',
  /\.ed-rail-panel-host\.is-ai \{[^}]*rgb\(47 128 237/.test(stylesCss) &&
  /\.ed-rail-panel-host\.is-ai \{[^}]*rgb\(242 153 74/.test(stylesCss));
check('AI 创作面板用玻璃底（var(--glass)）',
  /\.ed-rail-panel-host\.is-ai \.wd-gen-block \{[^}]*background: var\(--glass\)/.test(stylesCss));
check('旧深色工作室色已清零', !/#0B1220|#101A2C|#8CA0BD|#AEBDD2/i.test(stylesCss.replace(/\/\*[\s\S]*?\*\//g, '')));

/* 字体：宿主 --font-sans 是中文族在前 */
check('chrome 字体栈与宿主一致',
  /font-family: 'Microsoft YaHei', 'PingFang SC', -apple-system/.test(stylesCss));
check('文档默认字体栈与宿主一致', /export const FONT_STACK =\s*\n?\s*"'Microsoft YaHei', 'PingFang SC'/.test(modelSrc));

/* 生成用的三套主题必须是宿主色板，而不是另起一套 */
const THEME_EXPECT = {
  brand: { background: '#FFFFFF', color: '#1E293B', accent: '#2F80ED', muted: '#5A6B82' },
  aurora: { background: '#EAF2FD', color: '#1E293B', accent: '#1c5bab', muted: '#55657C' },
  night: { background: '#16273E', color: '#EAF2FD', accent: '#8AB4F0', muted: '#A9BBD1' },
};
const themesSrc = fs.readFileSync(path.join(ROOT, 'server', 'core', 'build-deck.mjs'), 'utf8');
const themeBlock = /export const THEMES = \{([\s\S]*?)\n\};/.exec(themesSrc);
check('server 有三套主题预设', !!themeBlock);
if (themeBlock) {
  for (const [id, want] of Object.entries(THEME_EXPECT)) {
    for (const [k, v] of Object.entries(want)) {
      check(`主题 ${id}.${k} = ${v}`, new RegExp(`${id}: \{[^}]*${k}: '${v}'`).test(themeBlock[1]), themeBlock[1].slice(0, 200));
    }
  }
  /* 三套里出现的颜色只能是品牌家族（蓝/橙/中性），出现紫色或米色就说明混进了旧预设 */
  const hexes = [...themeBlock[1].matchAll(/'#([0-9A-Fa-f]{6})'/g)].map((m) => '#' + m[1].toUpperCase());
  const allowed = new Set(['#FFFFFF', '#1E293B', '#2F80ED', '#5A6B82', '#EAF2FD', '#1C5BAB', '#55657C', '#16273E', '#8AB4F0', '#A9BBD1']);
  check('主题里没有品牌之外的色相', hexes.every((h) => allowed.has(h)), hexes.filter((h) => !allowed.has(h)).join(', '));
}

/* 前端芯片的三块色板必须和 server 的预设同源，否则界面预览和落地结果对不上 */
const genformSrc = fs.readFileSync(path.join(SRC, 'genform.ts'), 'utf8');
check('前端三套主题 id 与 server 一致', /GEN_THEMES = \['brand', 'aurora', 'night'\]/.test(genformSrc));
check('前端芯片第一块 = 主题底色', /brand: \['#FFFFFF', '#2F80ED', '#F2994A'\]/.test(genformSrc));
check('前端芯片第二块 = 主题主色', /aurora: \['#EAF2FD', '#1c5bab', '#F2994A'\]/.test(genformSrc));
check('前端芯片第三块 = 主题暖色', /night: \['#16273E', '#8AB4F0', '#F2994A'\]/.test(genformSrc));

/* 新配对的对比度（宿主色板在课件底上的真实读数） */
console.log('\n— 新配对的对比度 —');
const tokenPairs = [
  ['正文 #1E293B / 白底', '#1E293B', '#FFFFFF', 4.5],
  ['正文 #1E293B / 极光浅蓝', '#1E293B', '#EAF2FD', 4.5],
  ['次级 #5A6B82 / 白底', '#5A6B82', '#FFFFFF', 4.5],
  ['次级 #55657C / 极光浅蓝', '#55657C', '#EAF2FD', 4.5],
  ['浅底深蓝 #1c5bab / 极光浅蓝', '#1c5bab', '#EAF2FD', 4.5],
  ['深底正文 #EAF2FD / 深夜底', '#EAF2FD', '#16273E', 4.5],
  ['深底次级 #A9BBD1 / 深夜底', '#A9BBD1', '#16273E', 4.5],
  ['深底亮蓝 #8AB4F0 / 深夜底', '#8AB4F0', '#16273E', 4.5],
];
for (const [name, fg, bg, min] of tokenPairs) {
  const r = ratio(fg, bg);
  check(`${name} ≥ ${min}:1`, r !== null && r >= min, r ? r.toFixed(2) + ':1' : 'n/a');
}

/* ── 汇总 ────────────────────────────────────────────────────────────── */
console.log('\n' + '─'.repeat(60));
if (failures.length) {
  console.log(`✗ ${pass} 通过, ${failures.length} 失败`);
  for (const f of failures) console.log('  · ' + f);
  process.exit(1);
}
console.log(`✓ ${pass} 通过, 0 失败`);
