/* ============================================================================
   bridge/lib/convert.mjs — 桥接 TS 转换器（Node 侧，零外部服务）
   ----------------------------------------------------------------------------
   浏览器只能拿到单文件外壳，PPTX 的读写必须在 Node 侧做。转换器是 TypeScript，
   它的导入图用了**省略扩展名的相对导入**（'./model'、'./untrusted'）—— 打包器
   能解析，Node 的 ESM 加载器不能（它要求写全扩展名）。

   所以这里不改动那份导入图（改它是一次大范围 diff，而且上游的测试都按无扩展名
   写的），而是用 esbuild 把入口打成一个 ESM 文件再 import —— 与上游
   convert/cli.mjs 同一手法。

   esbuild 从 slides/node_modules 解析（vite 带来的依赖）。装不上时，
   loadConvert() 返回 ok:false，桥照常提供 ppt-master 那条高保真链路，
   而不是整个起不来。
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const CONVERT_ENTRY = 'convert/src/entry-bridge.ts';

let cached = null;

/** Locate esbuild: it arrives with vite, so it lives in the app's node_modules. */
function resolveEsbuild(root) {
  const candidates = [
    path.join(root, 'slides', 'node_modules', 'esbuild'),
    path.join(root, 'node_modules', 'esbuild'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'package.json'))) return c;
  }
  return null;
}

/**
 * Bundle and load the converter. Returns { ok, mod, error }.
 * Bundled output goes to a temp file OUTSIDE the repo tree (os.tmpdir), so a
 * failed build leaves nothing behind in the workspace.
 */
export async function loadConvert({ root, tmpDir }) {
  if (cached) return cached;

  const esbuildDir = resolveEsbuild(root);
  if (!esbuildDir) {
    cached = {
      ok: false,
      error: '找不到 esbuild（请先在 slides/ 执行 npm install）—— PPTX 导入/导出不可用',
      mod: null,
    };
    return cached;
  }

  const entry = path.join(root, CONVERT_ENTRY);
  if (!fs.existsSync(entry)) {
    cached = { ok: false, error: `找不到转换器入口 ${CONVERT_ENTRY}`, mod: null };
    return cached;
  }

  const outfile = path.join(
    tmpDir,
    `convert-bundle-${crypto.randomBytes(6).toString('hex')}.mjs`,
  );

  try {
    const esbuild = require(esbuildDir);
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
         would disappear from the bundle with no error at all. The warning is
         the only signal, so it must be visible. */
      logLevel: 'warning',
      absWorkingDir: root,
    });
    const mod = await import(pathToFileURL(outfile).href);
    cached = { ok: true, mod, error: '', outfile };
    return cached;
  } catch (err) {
    cached = {
      ok: false,
      error: `转换器打包失败：${err && err.message ? err.message : String(err)}`,
      mod: null,
    };
    return cached;
  }
}

/** The bundled file is disposable; it is rebuilt per process start. */
export function cleanupConvertBundle() {
  if (cached && cached.outfile) {
    try { fs.rmSync(cached.outfile, { force: true }); } catch { /* ignore */ }
  }
  cached = null;
}
