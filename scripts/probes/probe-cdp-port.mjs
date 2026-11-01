// 探针：headless Chrome 的 DevTools 端口到底起不起来（哪个端口能用）
import { spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const CHROME = process.env.WD_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ports = process.argv.slice(2).map(Number);
if (!ports.length) ports.push(4190, 9583, 4193);

for (const port of ports) {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-probe-'));
  const log = [];
  const child = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=' + port, '--user-data-dir=' + userDir,
    '--window-size=1600,950', '--allow-file-access-from-files', 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => log.push(String(d)));
  child.stderr.on('data', (d) => log.push(String(d)));

  const deadline = Date.now() + 15000;
  let ok = false;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) { ok = true; break; }
      last = 'HTTP ' + res.status;
    } catch (e) { last = e.message || String(e); }
    await new Promise((r) => setTimeout(r, 250));
  }
  console.log(`port ${port}: ${ok ? 'OK' : 'FAIL (' + last + ')'}`);
  if (!ok) console.log('  log: ' + log.join('').slice(-300).replace(/\n/g, ' | '));
  try { child.kill(); } catch { /* ignore */ }
  try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 400));
}
