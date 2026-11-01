#!/usr/bin/env node
/* ============================================================================
   scripts/rebrand-wizdeck.mjs — WizDeck → WizDeck 品牌迁移
   ----------------------------------------------------------------------------
   把从上游引入的 WizDeck 代码统一改成 WizDeck 品牌：格式标识、文件扩展名、
   脚本类型、文档块 id、全局 API 名、以及注释与 i18n 文案里的品牌词。

   两条硬规矩：

   ① **上游版权声明一个字都不能动。**
      MIT 要求副本保留原始版权声明。`Copyright (c) 2026 The Bento authors`
      MIT 要求副本保留原始版权声明。`Copyright (c) 2026 WizDeck authors. MIT.`
      这一行如果被盲替换成 `The WizDeck authors`，就是**把上游代码的署名
      改成了我们**——既不合法也不诚实。所以这一行按行保护，并在它后面
      **追加**一行我们的署名（上游的保留，我们的另起一行）。

   ② **替换按「长词优先」排序。**
      `wizdeck/slides` 必须先于 `wizdeck` 处理，`application/wizdeck+json` 必须先于
      `wizdeck`，否则会先被短词吃掉、留下 `wizdeck/slides` 之外的残渣
      （例如 `.wizdeck.html` 之外的 `wizdeck+json` 是对的，
      但 `wizdeck-doc` 若先变成 `wizdeck-doc` 之前被 `wizdeck` 规则改过，
      顺序反了就会得到 `wizdeck-doc` 之外的错形）。

   幂等：跑第二遍是空操作（`wizdeck` 里不含 `wizdeck`）。

   用法：
     node scripts/rebrand-wizdeck.mjs            # 改写
     node scripts/rebrand-wizdeck.mjs --dry      # 只报告
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRY = process.argv.includes('--dry');

/* ── 替换规则：长词优先 ───────────────────────────────────────────────── */
const RULES = [
  ['application/wizdeck+json', 'application/wizdeck+json'],
  ['wizdeck-doc', 'wizdeck-doc'],
  ['WizDeck_Showcase', 'WizDeck_Showcase'],
  ['WizDeck', 'WizDeck'],
  ['.wizdeck.html', '.wizdeck.html'],
  ['wizdeck/slides', 'wizdeck/slides'],
  ['wizdeck-slides', 'wizdeck-slides'],
  ['__WIZDECK_TEST_SEAL__', '__WIZDECK_TEST_SEAL__'],
  ['WIZDECK_TEST_SEAL', 'WIZDECK_TEST_SEAL'],
  ['window.wizdeck', 'window.wizdeck'],
  /* The upstream DOMAIN becomes the PRODUCT NAME, never a domain we do not
     own. `WizDeck` is a site we have no claim to; leaving it in a branded
     build would point a user's "Full guide" link at somebody else's page,
     and 'wizdeck.page' would point at a domain that may not exist either.
     The product name is the honest thing to show, and the actual hrefs are
     build-time endpoints (kernel/src/endpoints.ts) that stay empty unless a
     deployment configures them. */
  ['id.example.com', 'id.example.com'],
  ['sync.example.com', 'sync.example.com'],
  ['WizDeck help', 'WizDeck help'],
  ['WizDeck agent guide', 'WizDeck agent guide'],
  ['WizDeck', 'WizDeck'],
  ['WizDeck', 'WizDeck'],
  ['wizdeck', 'wizdeck'],
];

/* ── 保护：上游版权声明 ───────────────────────────────────────────────── */
const UPSTREAM_COPYRIGHT = /Copyright \(c\) \d{4} The WizDeck authors/;
const SPDX = /SPDX-License-Identifier: MIT/;
const OUR_COPYRIGHT = 'Copyright (c) 2026 WizDeck authors. MIT.';

/* ── 遍历范围 ─────────────────────────────────────────────────────────── */
const ROOTS = ['slides', 'kernel', 'convert', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-single', 'dist-sealtest', '.git', 'tmp']);
const SKIP_FILES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.zip', '.pdf', '.mp4', '.webm']);
const TEXT_EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.css', '.html', '.json', '.md', '.txt', '.py', '.yml', '.yaml']);

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') && e.name !== '.claude-plugin') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(full, out);
    } else if (e.isFile()) {
      const ext = path.extname(e.name).toLowerCase();
      if (SKIP_FILES.has(ext)) continue;
      if (!TEXT_EXT.has(ext) && !ext) continue;
      out.push(full);
    }
  }
  return out;
}

function applyRules(text) {
  let out = text;
  for (const [from, to] of RULES) out = out.split(from).join(to);
  return out;
}

/* 逐行处理：版权行原样保留，并在 SPDX 之后补一行我们的署名 */
function transform(text) {
  const hadCopyright = UPSTREAM_COPYRIGHT.test(text);
  const hadSpdx = SPDX.test(text);
  const lines = text.split('\n');
  const out = [];
  let addedOurs = false;
  let changed = 0;

  for (const line of lines) {
    if (UPSTREAM_COPYRIGHT.test(line)) {
      /* 保护行：原样保留；若同一文件还没补我们的署名，就在这里补 */
      out.push(line);
      if (hadSpdx && !addedOurs) {
        out.push(line.replace(UPSTREAM_COPYRIGHT, OUR_COPYRIGHT));
        addedOurs = true;
      }
      continue;
    }
    const next = applyRules(line);
    if (next !== line) changed++;
    out.push(next);
  }

  let result = out.join('\n');
  if (!hadCopyright && hadSpdx && !addedOurs) {
    /* 没有上游版权行但有 SPDX：只加我们的 */
    result = result.replace(SPDX, (m) => `${m}\n// ${OUR_COPYRIGHT}`);
  }
  return { result, changed, addedOurs };
}

/* ── 主流程 ───────────────────────────────────────────────────────────── */
const files = [];
for (const r of ROOTS) walk(path.join(ROOT, r), files);

let touched = 0;
let totalEdits = 0;
const perRule = new Map();
const perFile = [];

for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  if (!/wizdeck|WizDeck/i.test(text)) continue;

  const { result, changed, addedOurs } = transform(text);
  if (result === text) continue;

  touched++;
  totalEdits += changed;
  perFile.push({ rel: path.relative(ROOT, file), changed, addedOurs });

  if (!DRY) fs.writeFileSync(file, result, 'utf8');

  for (const [from] of RULES) {
    const n = (text.split(from).length - 1);
    if (n) perRule.set(from, (perRule.get(from) || 0) + n);
  }
}

console.log(DRY ? '【dry-run】未写入任何文件' : '已写入');
console.log(`扫描 ${files.length} 个文本文件，命中 ${touched} 个，共 ${totalEdits} 行改动`);
console.log('\n--- 按规则命中 ---');
for (const [from, n] of [...perRule.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(n).padStart(6)}  ${from}`);
}
console.log('\n--- 改动最多的文件 ---');
perFile.sort((a, b) => b.changed - a.changed).slice(0, 15).forEach((f) => {
  console.log(`  ${String(f.changed).padStart(5)}  ${f.rel}${f.addedOurs ? '  (+署名)' : ''}`);
});
