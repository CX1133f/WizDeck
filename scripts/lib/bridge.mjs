// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * 本地桥的生命周期管理 —— 测试与工具共用。
 *
 * 桥是 127.0.0.1 上的一个单例服务，但「它已经在跑」是隐式依赖：换个终端、
 * 换个 CI 环境、上一次跑挂了没收拾干净，整条链路就会莫名其妙地断，而报错
 * 长是「连接不上本地桥」，真正的错因（端口被占 / 桥没起 / 素材没生成）
 * 被藏起来了。
 *
 * 这里把它变成显式的三步：先探、探不到就自己起、结束时候自己收。
 *
 * 端口默认 4177：旧 DOM 编辑器的客户端（legacy/build/js/12-bridge.js）在
 * file:// 页面上把桥地址固定成这个端口；新外壳走自己的 bridgeUrl 配置，
 * 默认同样是 4177。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** 仓库根目录（本文件在 scripts/lib/ 下）。 */
export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..',
);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 探一次 /health；不可达或非 JSON 一律当「没有」。 */
export async function probeHealth(base, timeoutMs = 2500) {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => { if (ctl) ctl.abort(); }, timeoutMs);
  try {
    const res = await fetch(base + '/health', {
      cache: 'no-store',
      signal: ctl ? ctl.signal : undefined,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 子进程安静地收掉：先 SIGTERM，等它真的没了再放弃。 */
async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill(); } catch { /* ignore */ }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await sleep(80);
  }
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
}

/**
 * 保证桥在跑。
 *
 * 已经有人在跑就直接用（不抢别人的进程）；否则自己起一个，退出时收掉。
 * 返回值：
 *   { base, port, started, health, stop() }
 */
export async function ensureBridge({
  port = 4177,
  root = REPO_ROOT,
  timeoutMs = 30000,
} = {}) {
  const base = `http://127.0.0.1:${port}`;
  const existing = await probeHealth(base);
  if (existing && existing.ok) {
    return {
      base,
      port,
      started: false,
      health: existing,
      async stop() { /* 别人的进程，不动 */ },
    };
  }

  const entry = path.join(root, 'bridge', 'serve.mjs');
  if (!fs.existsSync(entry)) {
    throw new Error(`找不到桥的入口：${entry}`);
  }

  const child = spawn(process.execPath, [entry], {
    cwd: root,
    env: { ...process.env, WIZDECK_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let log = '';
  const collect = (d) => { log += d.toString(); };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  let exited = false;
  child.on('exit', () => { exited = true; });

  const tail = (n) => log.trim().split(/\r?\n/).slice(-n).join('\n');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(`桥启动即退出（退出码 ${child.exitCode}）：\n${tail(8)}`);
    }
    const h = await probeHealth(base);
    if (h && h.ok) {
      return {
        base,
        port,
        started: true,
        health: h,
        log: () => log,
        async stop() { await stopChild(child); },
      };
    }
    await sleep(200);
  }

  await stopChild(child);
  throw new Error(`桥在 ${timeoutMs} ms 内没有就绪：\n${tail(8)}`);
}

/**
 * 把一页（或几页）SVG 编译成 .pptx 字节 —— 高保真路线的第一步。
 * 走 ppt-master 的 Python 编译器，桥里没有 python-pptx 时抛错。
 */
export async function compileSvgs(base, { title = 'wizdeck', svgs, width = 1920, height = 1080 }) {
  const res = await fetch(base + '/compile-svg', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, svgs, width, height, base64: true, nativeObjects: true }),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON */ }
  if (!res.ok) {
    const detail = (data && (data.detail || data.error)) || text.slice(0, 400) || ('HTTP ' + res.status);
    throw new Error('编译失败：' + detail);
  }
  const b64 = data.pptxBase64;
  if (!b64) throw new Error('编译结果里没有 pptxBase64');
  return { bytes: Buffer.from(b64, 'base64'), slides: data.slides, ms: data.ms };
}

/** .pptx 字节 → 每页一张自包含 SVG（高保真路线的第二步）。 */
export async function decompilePptx(base, bytes) {
  const res = await fetch(base + '/decompile-pptx', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    },
    body: bytes,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON */ }
  if (!res.ok) {
    const detail = (data && (data.detail || data.error)) || text.slice(0, 400) || ('HTTP ' + res.status);
    throw new Error('反编译失败：' + detail);
  }
  return data;
}
