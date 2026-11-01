/* ============================================================================
   server/core/python.mjs — Python 解释器的探测与启动（高保真导出这条线的唯一入口）
   ----------------------------------------------------------------------------
   高保真导出（原生公式 / custGeom 路径）需要 vendored ppt-master 的 Python
   编译器。它是**可选能力**：找不到解释器时服务照常运行，只在这条路线被调用时
   报 503 并说清缺什么。

   候选顺序（改过一版）：
     1. WIZDECK_PYTHON 明确指定的那个 —— 部署方的意志优先，不再猜；
     2. 仓库自己的 .venv（Windows 与 POSIX 两种目录布局）；
     3. 当前激活的虚拟环境（VIRTUAL_ENV / CONDA_PREFIX）；
     4. PATH 上的 python3 / python。
   以前的候选表里写死了某个开发机的 anaconda 环境路径：那让本机能跑、别人的机器
   静默挂在一条毫无解释的分支上。开发机的便利不应该编进产品代码。
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const PROBE_CODE = `
import json, sys, importlib
mods = {}
for name in ("pptx", "lxml", "PIL", "yaml", "skia_pathops", "uharfbuzz"):
    try:
        importlib.import_module(name)
        mods[name] = True
    except Exception:
        mods[name] = False
print(json.dumps({"version": sys.version.split()[0], "executable": sys.executable, "modules": mods}))
`;

export function pythonCandidates({ root, envValue = '' } = {}) {
  const list = [];
  if (envValue) list.push(envValue);
  const venvRoots = [String(process.env.VIRTUAL_ENV || ''), String(process.env.CONDA_PREFIX || '')].filter(Boolean);
  for (const v of venvRoots) {
    list.push(path.join(v, 'Scripts', 'python.exe'), path.join(v, 'bin', 'python'));
  }
  list.push(
    path.join(root, '.venv', 'Scripts', 'python.exe'),
    path.join(root, '.venv', 'bin', 'python'),
    path.join(root, 'vendor', 'ppt-master-main', '.venv', 'bin', 'python'),
    'python3',
    'python',
  );
  const seen = new Set();
  return list.filter((cand) => {
    const key = cand.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    if (path.isAbsolute(cand) && !fs.existsSync(cand)) return false;
    return true;
  });
}

/** 仓库根目录：从本文件往上两级（server/core → 仓库根）。 */
export const REPO_ROOT = path.resolve(HERE, '..', '..');

export function runProcess(cmd, args, { timeoutMs = 240_000, cwd, maxStdout = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(cmd, args, { cwd, windowsHide: true });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      resolve({ code: -1, stdout, stderr: stderr + '\n[python] 子进程超时' });
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
      if (stdout.length > maxStdout) stdout = stdout.slice(-maxStdout / 4);
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
      if (stderr.length > 1024 * 1024) stderr = stderr.slice(-256 * 1024);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + '\n' + err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code == null ? -1 : code, stdout, stderr });
    });
  });
}

export function lastJsonLine(text) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try { return JSON.parse(line); } catch { /* keep looking */ }
  }
  return null;
}

export async function probePython(cmd, { timeoutMs = 20_000 } = {}) {
  const r = await runProcess(cmd, ['-c', PROBE_CODE], { timeoutMs });
  if (r.code !== 0) {
    return { ok: false, error: (r.stderr || '').trim().split(/\r?\n/).pop() || 'exited' };
  }
  const info = lastJsonLine(r.stdout);
  if (!info || !info.modules) return { ok: false, error: 'probe output unreadable' };
  return { ok: true, info };
}
