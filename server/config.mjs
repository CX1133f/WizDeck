/* ============================================================================
   server/config.mjs — 配置：环境变量进，一个冻结对象出
   ----------------------------------------------------------------------------
   为什么所有配置都走环境变量而不是配置文件：这个服务要嵌进 TeacherWiz 的部署
   体系。那边的配置方式是容器环境变量 / 密钥管理，不是仓库里的一个 YAML。
   环境变量也是唯一不需要「先读文档才知道格式」的配置面。

   命名沿用 WIZDECK_ 前缀（和桥时代一样），所以已有的部署脚本只用改启动命令。

     WIZDECK_HOST / WIZDECK_PORT          监听地址与端口（默认 127.0.0.1:4177）
     WIZDECK_DATA_DIR                     课件仓库目录（默认 <repo>/data）
     WIZDECK_STATIC_DIR                   SPA 产物目录（默认 <repo>/slides/dist-web）
     WIZDECK_SHELL                       单文件外壳路径（默认 dist-single/…）
     WIZDECK_AI_BASE_URL/_API_KEY/_MODEL  模型上游（OpenAI 兼容）的部署默认值
     WIZDECK_AI_TIMEOUT_MS                单次模型调用的超时
     WIZDECK_AI_WEB_CONFIG                0 = 关闭网页模型配置（默认开）
                                          网页保存的值在 dataDir/ai-settings.json
     WIZDECK_PYTHON                       高保真路线要用的解释器
     WIZDECK_DESIGN_CONCURRENCY           逐页设计的并发页数（默认 3，最大 8）
     WIZDECK_API_TOKEN                    设了它就要求 Bearer 令牌（API 网关/多租户）
     WIZDECK_CORS_ORIGINS                 逗号分隔的允许来源（默认同源，不开发 CORS）
     WIZDECK_MAX_JSON_MB / _PPTX_MB       请求体上限
     WIZDECK_MATERIAL_CHARS               一次能喂进去的材料字数上限

   一个刻意的默认：**只监听 127.0.0.1**。这个服务没有任何内建鉴权时，把它暴露
   到公网就是把「谁都能用你的模型额度」送出去。要对外，先设 token（或放在
   TeacherWiz 的网关后面），再改 host。
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export const REPO_ROOT = path.resolve(HERE, '..')

const num = (v, d) => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : d
}

/* 端口允许 0（交给系统分配，测试用）；其他值必须落在合法区间。 */
const port = (v) => {
  if (v === undefined || v === null || String(v).trim() === '') return 4177
  const n = Number(v)
  return Number.isInteger(n) && n >= 0 && n <= 65_535 ? n : 4177
}

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean)

/** 版本号的唯一来源：仓库根 package.json。读不到就给 '0.0.0-unknown'。 */
function readVersion(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    return String(pkg.version || '0.0.0-unknown')
  } catch {
    return '0.0.0-unknown'
  }
}

/**
 * @param {Record<string, string|undefined>} [env]
 * @param {{ root?: string, overrides?: object }} [opts]
 */
export function loadConfig(env = process.env, opts = {}) {
  const root = path.resolve(opts.root || REPO_ROOT)
  const overrides = opts.overrides || {}

  const dataDir = path.resolve(overrides.dataDir || env.WIZDECK_DATA_DIR || path.join(root, 'data'))
  const tmpDir = path.join(dataDir, '.tmp')

  const config = {
    root,
    host: env.WIZDECK_HOST || '127.0.0.1',
    port: port(env.WIZDECK_PORT),
    dataDir,
    tmpDir,
    workDir: path.join(tmpDir, 'work'),
    decksDir: path.join(dataDir, 'decks'),
    staticDir: path.resolve(overrides.staticDir || env.WIZDECK_STATIC_DIR || path.join(root, 'slides', 'dist-web')),
    shellFile: path.resolve(overrides.shellFile || env.WIZDECK_SHELL || path.join(root, 'slides', 'dist-single', 'WizDeck.wizdeck.html')),
    /* 服务报出来的版本就是仓库 package.json 的那个数（/health 与发布脚本对得上）。
       读一次文件，失败就退回一个明确的占位值 —— 不编一个看着像真版本号的数字。 */
    version: overrides.version || readVersion(root),
    service: 'wizdeck-server',
    ai: {
      timeoutMs: num(env.WIZDECK_AI_TIMEOUT_MS, 300_000),
      /* 第 1 阶段（Strategist 规划）的**独立**预算。
         为什么不能沿用普通调用那份：这一步要出一整份计划 —— 沟通契约、叙事模式、
         页面 roster、每页的要点与关系 —— 比「一次普通调用」大得多。推理模型
         （带 thinking 的那类）光是「想」就要三四分钟，整步下来五六分钟很常见。
         之前这里被压到 180 秒，于是这一步变成掷硬币：有时成、有时失败，
         而失败时界面上只有一句「超时」，人完全不知道该等还是该换模型。 */
      outlineTimeoutMs: num(env.WIZDECK_AI_OUTLINE_TIMEOUT_MS, 600_000),
      /* 「要不要让模型先想」——两个阶段分开，因为取舍不一样（实测，真模型）：
           第 1 阶段（规划，决定讲什么）：思考开 107.9 秒 / 关 35.0 秒（3.1 倍），
             两版的页型、节奏、听众变化、页间关系一致 —— 值得关，**默认关**。
             （用户自己的 qwen3.8-27b 上是 147.5 秒 vs 37.5 秒，3.9 倍。）
           第 2 阶段（逐页画版面，照着合同执行）：**现在也默认关**。
             早先的结论是「别关」（实测 3 页里 2 页被打回跳过），但那是在**两个
             前提都不成立**的情况下测的：①上游的警告被宿主当成了错误（于是
             「段落被拆成并列 <text>」这种建议也变成一次整页重问）；②版面越界
             没有就地修（于是差一点的越界也变成一次整页重问）。
             这两处修好之后，在用户自己的 qwen3.8-27b 上实测（5 页 · 并发 3）：
               思考 auto（默认）：第 2 阶段 1609 秒，**3 页撞 900 秒超时被丢掉**
               思考 off：第 2 阶段 84.6 秒，**5 页全出**
             保险：关思考这一条走不通时，会自动升级成「想得深」再画一遍
             （见 design.mjs 的 thinkModes）—— 慢，但这一页不会丢。
         取值 on / off / auto：
           auto = 不带这个参数，让模型按它自己的默认来（端点不认也不会挂）；
           off = 明确关掉思考。
         ★ 端点不认这个参数时，ai.mjs 会自动摘掉它重问一次（退回该模型的默认）。 */
      thinkingOutline: String(env.WIZDECK_AI_THINKING_OUTLINE || 'off').toLowerCase(),
      thinkingDesign: String(env.WIZDECK_AI_THINKING_DESIGN || 'off').toLowerCase(),
      provider: overrides.aiProvider || null,
      /* 宿主注入的「逐页模型」：只有第 2 阶段（逐页画版面）用它，规划那一步仍是主模型。
         没注入时与从前完全一样（逐页模型退化成主模型）。 */
      designProvider: overrides.aiDesignProvider || null,
      /* 网页配置默认开启；部署方可以用 WIZDECK_AI_WEB_CONFIG=0 关掉，只留环境变量。 */
      webConfig: String(env.WIZDECK_AI_WEB_CONFIG || '') !== '0',
      settingsFile: path.join(dataDir, 'ai-settings.json'),
    },
    limits: {
      jsonBytes: Math.floor(num(env.WIZDECK_MAX_JSON_MB, 96) * 1024 * 1024),
      pptxBytes: Math.floor(num(env.WIZDECK_MAX_PPTX_MB, 256) * 1024 * 1024),
      materialChars: num(env.WIZDECK_MATERIAL_CHARS, 40_000),
      deckPages: 30,
      deckBytes: Math.floor(num(env.WIZDECK_MAX_DECK_MB, 64) * 1024 * 1024),
    },
    auth: {
      token: String(env.WIZDECK_API_TOKEN || '').trim(),
    },
    cors: {
      origins: list(env.WIZDECK_CORS_ORIGINS),
    },
    native: {
      python: String(env.WIZDECK_PYTHON || '').trim(),
      timeoutMs: num(env.WIZDECK_PY_TIMEOUT_MS, 240_000),
    },
    /* 逐页设计的并发档位（第 2 阶段：模型逐页写合同 SVG）。
       这一阶段是整条链最慢的地方 —— 每页一次模型调用，实测 94~230 秒；
       各页之间没有依赖，所以并发是最直接的提速手段。
       默认 9：实测同一个端点上并发 1/3/6/9 都能扛住（见 design.mjs 的实测表），
       并发 9 时 9 页一趟跑完，墙钟从「三趟」降到「一趟」。
       ★ 实际并发还会被页数夹住（design.mjs 里 min(档位, 页数)），
         所以 3 页的稿子只会同时跑 3 页，不会白白发 9 个请求。
       上限 12：再高对同一个 MaaS 端点没有意义（排队与限流反而更慢）。 */
    design: {
      concurrency: Math.min(12, Math.max(1, num(env.WIZDECK_DESIGN_CONCURRENCY, 9))),
    },
    /* 测试与宿主可以换掉仓库实现；默认按 dataDir 落文件。 */
    storeFactory: overrides.storeFactory || null,
    log: overrides.log || ((line) => console.log(line)),
    now: overrides.now || (() => Date.now()),
  }

  return Object.freeze({ ...config, limits: Object.freeze(config.limits), ai: Object.freeze(config.ai) })
}
