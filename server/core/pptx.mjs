/* ============================================================================
   server/core/pptx.mjs — 零依赖 PPTX 读写（把 TypeScript 转换器接到 Node）
   ----------------------------------------------------------------------------
   转换器本体在 convert/src，是 TypeScript；它的导入图用了**省略扩展名的相对
   导入**（'./model'、'./untrusted'）—— 打包器能解析，Node 的 ESM 加载器不能
   （它要求写全扩展名）。所以这里不改那份导入图（上游的测试都按无扩展名写的），
   而是用 esbuild 把入口打成一个 ESM 文件再 import，与 convert/cli.mjs 同一手法。

   为什么不在前端做：浏览器只有一份外壳，PPTX 的读写（zip、XML、媒体）是几百 KB
   的 Node 侧代码；放在后端还有一个好处 —— 导出的字节不必经过页面内存，大课件
   不会把标签页撑爆。

   esbuild 从 slides/node_modules 解析（vite 带来的依赖）。装不上时 loadConvert()
   返回 ok:false：导入导出报 503 并说清缺什么，而服务本身照常起来 —— 生成、
   编辑、看课件都不需要它。
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

export const CONVERT_ENTRY = 'convert/src/entry-bridge.ts'

/** 进程级缓存：一次进程只打一次包。 */
const cache = new Map()

function resolveEsbuild(root) {
  const candidates = [
    path.join(root, 'slides', 'node_modules', 'esbuild'),
    path.join(root, 'node_modules', 'esbuild'),
  ]
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'package.json'))) return c
  }
  return null
}

/**
 * 打包并加载转换器。返回 { ok, mod, error }。
 * 产物写到临时目录（不落在仓库里），进程退出时清掉。
 */
export async function loadConvert({ root, tmpDir }) {
  const key = path.resolve(root)
  if (cache.has(key)) return cache.get(key)

  const esbuildDir = resolveEsbuild(root)
  if (!esbuildDir) {
    const miss = {
      ok: false,
      error: '找不到 esbuild（请先在 slides/ 执行 npm install）—— PPTX 导入/导出不可用',
      mod: null,
    }
    cache.set(key, miss)
    return miss
  }

  const entry = path.join(root, CONVERT_ENTRY)
  if (!fs.existsSync(entry)) {
    const miss = { ok: false, error: `找不到转换器入口 ${CONVERT_ENTRY}`, mod: null }
    cache.set(key, miss)
    return miss
  }

  try {
    await fs.promises.mkdir(tmpDir, { recursive: true })
  } catch { /* 目录已存在 */ }
  const outfile = path.join(tmpDir, `convert-bundle-${crypto.randomBytes(6).toString('hex')}.mjs`)

  try {
    const esbuild = require(esbuildDir)
    await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node20',
      outfile,
      external: ['node:*'],
      /* 'warning', NOT 'silent': esbuild reports a re-export that matches no
         export as a WARNING and then silently omits it — a renamed export
         would disappear from the bundle with no error at all. */
      logLevel: 'warning',
      absWorkingDir: root,
    })
    const mod = await import(pathToFileURL(outfile).href)
    const ok = { ok: true, mod, error: '', outfile }
    cache.set(key, ok)
    return ok
  } catch (err) {
    const failed = {
      ok: false,
      error: `转换器打包失败：${err && err.message ? err.message : String(err)}`,
      mod: null,
    }
    cache.set(key, failed)
    return failed
  }
}

/** 打包产物可丢弃；进程退出时调用。 */
export function cleanupConvertBundle() {
  for (const entry of cache.values()) {
    if (entry && entry.outfile) {
      try { fs.rmSync(entry.outfile, { force: true }) } catch { /* ignore */ }
    }
  }
  cache.clear()
}

/** .pptx 字节 → 文档模型 + 保真报告。 */
export async function importPptx(convert, bytes) {
  if (!convert.ok) {
    const err = new Error(convert.error)
    err.code = 'converter-missing'
    err.status = 503
    throw err
  }
  return convert.mod.convertPptx(bytes)
}

/** 文档 JSON → .pptx 字节 + 统计。 */
export async function exportPptx(convert, json, opts = {}) {
  if (!convert.ok) {
    const err = new Error(convert.error)
    err.code = 'converter-missing'
    err.status = 503
    throw err
  }
  return convert.mod.wizdeckToPptx(json, { includeStates: opts.includeStates !== false })
}
