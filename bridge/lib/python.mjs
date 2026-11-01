/* 共享的 Python 探测/启动工具：桥与生成引擎都用它，避免两处各猜一次解释器。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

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
  list.push(
    path.join(root, '.venv', 'Scripts', 'python.exe'),
    path.join(root, '.venv', 'bin', 'python'),
    path.join(os.homedir(), 'anaconda3', 'envs', 'pytorch', 'python.exe'),
    path.join(os.homedir(), 'anaconda3', 'python.exe'),
    'python',
    'python3',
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
