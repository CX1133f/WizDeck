#!/usr/bin/env node
/* ============================================================================
   scripts/make-shell.mjs — 产出单文件外壳（改名 + 压缩），跨平台
   ----------------------------------------------------------------------------
   原上游的 npm script 用 `mv` / `rm -rf` / `touch`，那是 POSIX shell 的内置
   命令，Windows 的 cmd.exe 没有 —— 于是「构建单文件」这条最关键的命令在
   Windows 上根本跑不完（`mv: 不是内部或外部命令`）。这里把三步收进一个
   跨平台的 node 脚本：

       vite build --outDir dist-single   →  dist-single/index.html
       改名                              →  dist-single/WizDeck.wizdeck.html
       postbuild-compress.mjs            →  deflate 压缩后的同一个文件

   用法：
       node scripts/make-shell.mjs <outDir> [targetName]
       node scripts/make-shell.mjs --clean <outDir>     只清空输出目录
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
/* postbuild-compress 解析 @gfx/zopfli 时用的是 cwd 下的 package.json，
   所以子进程的 cwd 必须是 APP 目录（slides/），不是仓库根。 */
const APP_DIR = path.join(ROOT, 'slides');
const COMPRESS = path.join(HERE, 'postbuild-compress.mjs');

/* --clean <dir>：清空输出目录再退出（替代 POSIX 的 `rm -rf`）。
   只删 build 产物目录，不接受任意路径 —— 目标必须在仓库内。 */
if (process.argv[2] === '--clean') {
  const dir = path.resolve(process.argv[3] || path.join(APP_DIR, 'dist-sealtest'));
  if (!dir.startsWith(ROOT + path.sep)) {
    console.error('make-shell: --clean 只接受仓库内的目录');
    process.exit(2);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  console.log(`→ 已清空 ${path.relative(ROOT, dir)}`);
  process.exit(0);
}

const outDir = path.resolve(process.argv[2] || path.join(APP_DIR, 'dist-single'));
const targetName = process.argv[3] || 'WizDeck.wizdeck.html';
const target = path.join(outDir, targetName);
const built = path.join(outDir, 'index.html');

if (!fs.existsSync(built)) {
  console.error(`make-shell: 找不到 ${built} —— 先跑 vite build`);
  process.exit(2);
}

fs.renameSync(built, target);
console.log(`→ ${path.relative(ROOT, target)}`);

const r = spawnSync(process.execPath, [COMPRESS, target], {
  cwd: APP_DIR,
  stdio: 'inherit',
});
if (r.status !== 0) {
  console.error('make-shell: 压缩失败');
  process.exit(r.status ?? 1);
}
console.log(`✓ ${path.relative(ROOT, target)}  ${(fs.statSync(target).size / 1024).toFixed(1)} KB`);
