/* 遗留引擎的两个后台服务 —— 测试自己起、自己收。
 *
 * engine-ui-test 需要两个后端：
 *   · 引擎服务（legacy/engine/server.mjs，默认 4180）
 *   · 假 OpenAI（legacy/tools/mock-openai.mjs，默认 4191）
 * 以前这两个都得人工先起，测试自己只管连 —— 于是「连接超时」成了唯一的
 * 报错，真正的错因（端口被占 / 服务没起 / 起崩了）全被吞掉。
 *
 * 还有一个更隐蔽的坑：**端口被占时，等就绪等到的可能是「别人」**。
 * 引擎在 EADDRINUSE 时会 process.exit(1)，可 waitFor 只看「这个地址有人
 * 应答吗」—— 于是那个应答的是上一轮遗留的旧进程，测试自己起的那个死得
 * 悄无声息，整轮测试跑在了旧代码上，却一路绿灯。
 *
 * 所以这里做两件事：
 *   ① 启动前先探端口，占用就换一个空闲端口（而不是硬撞）。
 *   ② 启动后核对应答者的 pid 必须是自己起的那个 —— 不是就直接报错。
 */
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** legacy/ 目录（tools/lib 的上两级）。 */
export const LEGACY_ROOT = path.resolve(HERE, '..', '..');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 端口是否空闲。
 * 连得上 = 有人占着（哪怕不是本项目的进程）；连不上 = 空闲。
 */
export function portIsFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    let settled = false;
    const done = (free) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(free);
    };
    sock.setTimeout(900);
    sock.once('connect', () => done(false));
    sock.once('timeout', () => done(true));
    sock.once('error', () => done(true));
  });
}

/** 从 preferred 起找一个空闲端口（最多往后找 40 个）。 */
export async function pickFreePort(preferred, attempts = 40) {
  for (let i = 0; i < attempts; i++) {
    const p = Number(preferred) + i;
    if (await portIsFree(p)) return p;
  }
  throw new Error(`从 ${preferred} 起往后找 ${attempts} 个端口都没空闲的`);
}

async function waitFor(url, timeout = 30000, child = null) {
  const end = Date.now() + timeout;
  let lastErr = '';
  while (Date.now() < end) {
    /* 进程自己退了就没必要再等 —— 端口被占这种错误就是这么表现的。 */
    if (child && child.exitCode !== null) {
      throw new Error(`服务进程已退出（退出码 ${child.exitCode}），等待 ${url} 无意义`);
    }
    try {
      const res = await fetch(url);
      if (res.ok) return true;
      lastErr = `HTTP ${res.status}`;
    } catch (e) {
      lastErr = (e && e.message) || String(e);
    }
    await sleep(150);
  }
  throw new Error(`等待超时：${url}（${lastErr}）`);
}

function start(script, args, env, logs) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: LEGACY_ROOT,
    env: { ...process.env, ...env },
    windowsHide: true,
  });
  const tag = path.basename(script);
  child.stdout.on('data', (d) => logs.push(`[${tag}] ${d}`));
  child.stderr.on('data', (d) => logs.push(`[${tag}!] ${d}`));
  return child;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  try { child.kill(); } catch { /* ignore */ }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return;
    await sleep(80);
  }
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
}

/**
 * 起引擎服务 + 假 AI，等两个都就绪。
 *
 * 返回 { base, mockBase, enginePort, mockPort, logs, stop() }。
 * base / mockBase 是**实际**用的地址，测试一律引用它们，别再写死端口。
 */
export async function startEngineServices({
  enginePort = 4180,
  mockPort = 4191,
  engineEnv = {},
  mockEnv = {},
  timeout = 30000,
} = {}) {
  const logs = [];

  /* ① 先挑空闲端口：端口被占就往后挪，绝不撞上去。 */
  const realEnginePort = await pickFreePort(enginePort);
  const realMockPort = await pickFreePort(mockPort);
  if (realEnginePort !== enginePort || realMockPort !== mockPort) {
    logs.push(`[ports] ${enginePort}→${realEnginePort}, ${mockPort}→${realMockPort}（原端口被占）`);
  }

  const mock = start(
    path.join(LEGACY_ROOT, 'tools', 'mock-openai.mjs'), [],
    { MOCK_OPENAI_PORT: String(realMockPort), ...mockEnv }, logs,
  );
  const engine = start(
    path.join(LEGACY_ROOT, 'engine', 'server.mjs'), [],
    { WIZDECK_ENGINE_PORT: String(realEnginePort), ...engineEnv }, logs,
  );

  try {
    await waitFor(`http://127.0.0.1:${realMockPort}/health`, timeout, mock);
    await waitFor(`http://127.0.0.1:${realEnginePort}/api/health`, timeout, engine);

    /* ② 核对归属：应答的必须是自己起的那个进程。 */
    const mockHealth = await (await fetch(`http://127.0.0.1:${realMockPort}/health`)).json();
    if (mockHealth.pid !== mock.pid) {
      throw new Error(
        `假 AI 的应答者不是本次启动的进程（期望 pid ${mock.pid}，实际 ${mockHealth.pid}）`,
      );
    }
    const engineHealth = await (await fetch(`http://127.0.0.1:${realEnginePort}/api/health`)).json();
    if (engineHealth.pid !== engine.pid) {
      throw new Error(
        `引擎的应答者不是本次启动的进程（期望 pid ${engine.pid}，实际 ${engineHealth.pid}）`,
      );
    }
    logs.push(`[ports] 引擎 pid=${engine.pid} :${realEnginePort}，假 AI pid=${mock.pid} :${realMockPort}`);
  } catch (err) {
    await stopChild(engine);
    await stopChild(mock);
    throw new Error(`${err && err.message ? err.message : err}\n--- 服务日志 ---\n${logs.join('')}`);
  }

  return {
    base: `http://127.0.0.1:${realEnginePort}`,
    mockBase: `http://127.0.0.1:${realMockPort}`,
    enginePort: realEnginePort,
    mockPort: realMockPort,
    logs,
    async stop() {
      await stopChild(engine);
      await stopChild(mock);
    },
  };
}
