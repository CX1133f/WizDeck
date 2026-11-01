#!/usr/bin/env node
/* ============================================================================
   scripts/build-all.mjs — 一次构建两样产物
   ----------------------------------------------------------------------------
       npm run build

     1. slides/dist-web/                  前端（后端托管，普通 SPA）
     2. slides/dist-single/WizDeck.wizdeck.html
                                          单文件外壳（导出形态，双击可用）

   两样都要：前者是部署形态，后者是文档形态。任何一步失败都不继续 —— 一个
   只构建了一半的产物比没有产物更难看懂。
   ========================================================================== */
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function run(script, args = []) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  if (r.status !== 0) {
    console.error(`\nbuild-all: ${script} 失败（退出码 ${r.status}）`)
    process.exit(r.status ?? 1)
  }
}

console.log('── 1/2 前端（后端托管）')
run('build-web.mjs')
console.log('\n── 2/2 单文件外壳（导出形态）')
run('build-shell.mjs')
console.log('\n✓ 两样产物都已就绪：slides/dist-web · slides/dist-single/WizDeck.wizdeck.html')
