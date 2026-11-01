#!/usr/bin/env node
/* ============================================================================
   scripts/build-web.mjs — 构建前端（后端托管的那一份）
   ----------------------------------------------------------------------------
   与 build-shell.mjs 的区别只在一步：**不**设 SINGLEFILE。产物是普通的前端
   工程 —— index.html + 带哈希的 assets/ —— 由后端静态托管。

   为什么两种产物都要：
     · 这一份是「前后端架构」下的正常形态：资源可以长缓存，升级只换哈希文件名；
     · 单文件那份是**文档**：一个 .wizdeck.html 双击可用、能当附件发出去、
       归档二十年以后还能打开。它不是部署形态，是导出形态。

   用法：node scripts/build-web.mjs [--out dist-web]
   ========================================================================== */
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const APP_DIR = path.join(ROOT, 'slides')

const argv = process.argv.slice(2)
const outName = argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : 'dist-web'

function run(cmd, args, env = {}) {
  const r = spawnSync(cmd, args, {
    cwd: APP_DIR,
    stdio: 'inherit',
    env: { ...process.env, ...env },
    shell: process.platform === 'win32',
  })
  if (r.status !== 0) {
    console.error(`\nbuild-web: ${cmd} ${args.join(' ')} 失败（退出码 ${r.status}）`)
    process.exit(r.status ?? 1)
  }
}

const bin = (name) => path.join(APP_DIR, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name)

console.log('· 类型检查')
run(bin('tsc'), ['-b', '--force'])

console.log('· 构建前端（SPA）')
/* SINGLEFILE 必须显式清空：如果调用方的环境里留着它，产物会变成单文件，
   后端就托管不到 assets/ 了。 */
run(bin('vite'), ['build', '--outDir', outName], { SINGLEFILE: '' })
console.log(`→ ${path.relative(ROOT, path.join(APP_DIR, outName, 'index.html'))}`)
