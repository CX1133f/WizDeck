#!/usr/bin/env node
/* ============================================================================
   scripts/build-shell.mjs — 构建单文件外壳（全流程，跨平台）
   ----------------------------------------------------------------------------
   上游的 npm script 是这样写的：

       tsc -b && SINGLEFILE=1 vite build --outDir dist-single \
         && mv dist-single/index.html dist-single/Bento_Slides.bento.html \
         && node ../scripts/postbuild-compress.mjs …

   其中 `SINGLEFILE=1 vite` 是 POSIX 的「前置环境变量」语法，`mv` 是 shell 内建
   命令 —— Windows 的 cmd.exe 两者都不认，于是「构建产品」这条最关键的命令在
   Windows 上会直接失败（实测：`'SINGLEFILE' is not recognized as an internal
   or external command`）。

   这里把整条链收进一个 node 脚本：环境变量用子进程的 env 传，文件改名与
   目录清理用 fs，所有步骤跨平台。

   用法：
       node scripts/build-shell.mjs                     # → slides/dist-single/WizDeck.wizdeck.html
       node scripts/build-shell.mjs --out dist-sealtest --seal
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const APP_DIR = path.join(ROOT, 'slides');
const COMPRESS = path.join(HERE, 'postbuild-compress.mjs');

const argv = process.argv.slice(2);
const outName = argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : 'dist-single';
const seal = argv.includes('--seal');
const targetName = argv.includes('--name') ? argv[argv.indexOf('--name') + 1] : 'WizDeck.wizdeck.html';

const outDir = path.join(APP_DIR, outName);

/** Run a command in the app dir; inherit stdio; fail loudly. */
function run(cmd, args, env = {}) {
  const r = spawnSync(cmd, args, {
    cwd: APP_DIR,
    stdio: 'inherit',
    env: { ...process.env, ...env },
    shell: process.platform === 'win32',
  });
  if (r.status !== 0) {
    console.error(`\nbuild-shell: ${cmd} ${args.join(' ')} 失败（退出码 ${r.status}）`);
    process.exit(r.status ?? 1);
  }
}

const tsc = path.join(APP_DIR, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
const vite = path.join(APP_DIR, 'node_modules', '.bin', process.platform === 'win32' ? 'vite.cmd' : 'vite');

console.log('· 类型检查');
run(tsc, ['-b', '--force']);

if (seal) console.log('· 构建密封测试外壳');
else console.log('· 构建单文件外壳');

// vite reads SINGLEFILE at config time; the env goes through the child env.
run(vite, ['build', '--outDir', outName], {
  SINGLEFILE: '1',
  ...(seal ? { WIZDECK_TEST_SEAL: '1' } : {}),
});

const built = path.join(outDir, 'index.html');
const target = path.join(outDir, targetName);
if (!fs.existsSync(built)) {
  console.error(`build-shell: 找不到 ${built}`);
  process.exit(2);
}
fs.renameSync(built, target);
console.log(`→ ${path.relative(ROOT, target)}`);

console.log('· 压缩外壳');
const c = spawnSync(process.execPath, [COMPRESS, target], { cwd: APP_DIR, stdio: 'inherit' });
if (c.status !== 0) {
  console.error('build-shell: 压缩失败');
  process.exit(c.status ?? 1);
}

if (seal) {
  fs.writeFileSync(path.join(outDir, '.complete'), '');
  console.log('· 密封测试外壳已标记完成');
}
console.log(`✓ ${path.relative(ROOT, target)}  ${(fs.statSync(target).size / 1024).toFixed(1)} KB`);
