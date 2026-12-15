# server/ — WizDeck 后端

前后端一体的演示引擎的服务端：**输入材料 → 规划（ppt-master 的 Strategist）→
可编辑大纲 → 生成原生 `.pptx` → 回读成可编辑稿 → 再导出原生 PPTX**。前端在
`slides/`，编译成普通静态站点（`slides/dist-web`），由这台服务托管；不再有「本地桥」。

一句话的设计目标：**核心是纯模块，HTTP 只是薄薄一层**。所以它既能独立跑，
也能直接挂进 TeacherWiz 的现有后端，而不是在旁边再起一个孤岛。

---

## 1. 三种用法

### a. 独立运行（默认）

```bash
# 第一次（刚拿到代码时）
npm run install:app     # 装前端依赖（slides/）
npm run build           # 构建前端 + 单文件外壳
npm start               # → http://127.0.0.1:4177/
```

之后每次只改代码，就只要 `npm start`：

- `/` 前端（`slides/dist-web`；没有就退回单文件外壳 `slides/dist-single/…`）
- `/api/v1/*` 接口
- `/shell` 单文件外壳（可下载、可双击打开的 `.wizdeck.html`）

模型怎么配：网页里的「配置」按钮，或下面的环境变量（见 §4）。页面语言固定为简体中文。

#### 开发时：改完代码自动生效

```bash
npm run dev:server             # 盯着 server/ 与 convert/src/
```

它和 `node --watch` 的区别不是「有没有自动重载」，而是**重启时会不会掐断在途
请求**：规划这一步要跑好几分钟（第 2 阶段逐页写版面更久），硬杀进程会把浏览器
那头的流读到一半断掉 —— 界面上只剩一句 Chromium 的 `TypeError: network error`，
看不出发生了什么。

所以守护做两件事：

- **只盯源码目录**。运行期生成的东西（转换器打包产物、课件、上游工程目录）一概
  不看 —— 那些不该触发重启。
- **先排空再换进程**。服务收到重启请求后不再接新连接，把在途请求做完才退出，
  守护再起一个新的。

### b. 挂进现有的 Express / Connect 应用

`createApp()` 产出的 `handler(req, res)` 就是一个普通的 Node 请求处理器，
不需要任何适配器：

```js
import express from 'express'
import { createApp } from 'wizdeck/server/app.mjs'

const expressApp = express()
const wizdeck = await createApp({
  env: process.env,                       // 配置从这里读
  overrides: {
    dataDir: '/var/lib/wizdeck',          // 或被下面的 storeFactory 取代
    aiProvider: teacherwizModelGateway,   // 见 c：把自己家的模型网关塞进来
  },
  authorize: (req) => !!req.session?.user, // 用你们自己的登录态
})

expressApp.use('/wizdeck', wizdeck.handler)
```

几点约定：

- **前缀随意**。handler 只看 `req.url` 的路径部分，挂在 `/wizdeck` 下时前端要
  把 `VITE_WIZDECK_API=/wizdeck/api/v1` 一起构建（见 §5）。
- **鉴权交给你们**。`authorize(req)` 返回假就是 401；不传时用内置的
  `WIZDECK_API_TOKEN`（Bearer）。
- **静态资源可以不挂**。只想要 API 就只挂 `/api`：`expressApp.use('/api',
  stripPrefix('/wizdeck/api', wizdeck.handler))`，或者干脆用 §c 直接调方法。

### c. 只用纯模块（连 HTTP 都不要）

最省事的嵌入方式。所有业务都在 `server/core/`，不认识 HTTP、不认识框架：

```js
import { createPipeline } from 'wizdeck/server/core/pipeline.mjs'
import { FileDeckStore } from 'wizdeck/server/core/store.mjs'
import { loadConvert } from 'wizdeck/server/core/pptx.mjs'
import { renderNativeDeck } from 'wizdeck/server/core/native-deck.mjs'

const pipeline = createPipeline({
  ai: { provider: teacherwizModelGateway }, // { complete(messages, opts) }
})

/* 第 1 阶段：材料 → ppt-master 的规划产物 */
const planned = await pipeline.strategist({
  material, pages: 9, audience: '家长', style: 'mbb-consulting',
})
// planned.outline     可编辑的大纲（roster 的投影）
// planned.designSpec  上游语法的 design_spec.md
// planned.specLock    上游语法的 spec_lock.md
// planned.plan        机器可读的计划（原生对象的 key 在这里）

/* 第 2 阶段：compact 路线 */
const built = await pipeline.deck({ outline: planned.outline, size: { width: 1280, height: 720 } })

const convert = await loadConvert({ root: '/path/to/wizdeck', tmpDir: '/tmp/wizdeck' })
/* compact → 原生 .pptx → 可编辑完整文档 */
const { doc, bytes } = await renderNativeDeck(convert, built.doc)
```

`provider` 只需要一个方法：

```js
{
  model: 'teacherwiz-gpt',
  host: 'gw.internal',
  async complete(messages, { timeoutMs }) {
    // messages: [{ role: 'system'|'user', content }]
    // 返回 { text, model, host, truncated }
    return { text: await yourGateway.chat(messages), model: 'teacherwiz-gpt', host: 'gw.internal', truncated: false }
  }
}
```

`truncated` 请如实告诉它（模型被自己的长度上限截断时为 `true`）：这决定了用户
看到的是「模型返回的不是 JSON」还是「被长度上限截断，把页数调小」。

---

## 2. 分层

```
server/
  index.mjs            独立运行的入口（监听、日志、优雅退出）
  app.mjs              装配：配置 → 服务 → 路由 → handler
  config.mjs           环境变量 → 冻结的配置对象
  http/                路由、请求体、响应、静态托管（零依赖）
    router.mjs         method + 路径段匹配（:param）
    body.mjs           读体、限长、类型校验
    respond.mjs        唯一错误出口 + 字节/JSON 响应
    static.mjs         SPA 托管与单文件外壳
  api/                 HTTP 适配层（只做校验与响应形状）
    health.mjs         能力面（前端据此决定显示什么）
    generate.mjs       两阶段生成 + 课件 CRUD
    settings.mjs       网页模型配置（GET / PUT / DELETE / test）
    convert.mjs        导入导出（pptx / 高保真 / 单文件）
  core/                业务（框架无关，可被直接 import）
    pipeline.mjs       材料 → 规划 → 课件；provider 每次生成时重新解析
    strategist.mjs     ppt-master 的规划层：沟通契约 / 叙事模式 / roster，
                       渲染上游语法的 design_spec.md + spec_lock.md
    spec-schema.mjs    按**上游自己的 JSON schema** 校验那两份产物
    pm-project.mjs     上游**真项目**的整条命令链（init/scaffold/validate/page-context/
                       逐页与终检/拆讲稿/finalize/svg_to_pptx）
    executor-role.mjs  把上游 Executor 的角色文件原文装进系统提示词（按锁里的 mode /
                       visual_style 加载对应分册）
    styles.mjs         ppt-master 的 style 工作区目录（14 套，方法层）
    brands.mjs         ppt-master 的 brand 工作区目录（21 家，身份层；brand 覆盖 style）
    images.mjs         图片规划与取图：§VIII 清单 / 图片池 / SVG 引用硬规则
    image-settings.mjs 配图后端配置：落盘 → 注入进程环境 → 能力口径 → 免生成探针
    narration.mjs      旁白能力判定 + 上游 audio/manifest.json 读回
    summarize.mjs      材料归一 + 表格/图表数据解析器
    build-deck.mjs     大纲/模型输出 → compact 课件（版式、画框、降级）
    design.mjs         模型逐页写合同 SVG → 上游三条命令导出 → 原生对象注入 → 回读
    native-objects.mjs 槽位 → 真表格 / 真图表载荷（上游 JSON-first 契约）
    pptx-inspect.mjs   编译产物的原生对象核验（包里数到几个真表格 / 真图表）
    native-deck.mjs    compact → 展开 → 原生 .pptx → 回读成可编辑完整文档
    ai-settings.mjs    网页配置：运行时解析 + data/ai-settings.json（0600）
    ai.mjs             OpenAI 兼容客户端（唯一持有密钥的地方）
    ai-net.mjs         网络层：把 Node 的原始异常翻译成人话 + 读流式（SSE）响应
    material.mjs       输入材料归一
    pptx.mjs           零依赖 PPTX 读写（esbuild 打包 convert/src）
    native.mjs         高保真路线（ppt-master / Python，可选）
    python.mjs         解释器探测
    store.mjs          课件仓库接口 + 文件实现 + 内存实现
```

依赖方向是单向的：`api → core`，`app → api/core`。`core` 里没有任何文件 import
`api/` 或 `http/`。

---

## 3. 接口

所有接口在 `/api/v1` 下，请求与响应都是 JSON（导出与导入是二进制）。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/health` | 能力面：模型、Python、转换器、仓库、**风格目录**、**品牌目录**、**素材能力（图片/旁白）**、上限；**不含密钥** |
| GET | `/settings/ai` | 当前模型配置；只回 `baseUrl/model/designModel/designBaseUrl/designKeySet/keySet/source`，**不回任何密钥** |
| PUT | `/settings/ai` | 保存网页模型配置（`apiKey` 留空 = 沿用旧密钥；`designModel` 留空 = 逐页用主模型；`designBaseUrl`/`designApiKey` 留空 = 逐页沿用主模型的地址与密钥 —— 三项齐填可让逐页换一个厂商） |
| DELETE | `/settings/ai` | 清除网页配置，回落到环境变量 / 未配置 |
| POST | `/settings/ai/test` | 用草稿值测试上游连通性 |
| GET | `/settings/image` | 配图后端与能力（`backend/label/ready/source/keySet/reason/backends[]`）；**不回密钥** |
| PUT | `/settings/image` | 保存配图配置，并**立刻注入进程环境**（`apiKey` 留空 = 沿用同一家旧密钥） |
| DELETE | `/settings/image` | 清除配图配置，环境变量原样还原 |
| POST | `/settings/image/test` | 免生成的鉴权探针：故意发空提示词，只换一句「这把 key 认不认」 |
| POST | `/outlines` | 材料/主题 → **ppt-master 的规划产物**：摘要 + 可编辑大纲 + `design_spec.md` / `spec_lock.md` + 机器可读 `plan` |
| POST | `/outlines/stream` | 同上，SSE 推「开始规划 / 已收到多少字 / 规划好了 / 出错了」——第 1 阶段要好几分钟，界面得看得见它在动 |
| POST | `/decks` | 大纲 → **compact** 课件并入库；或直接存一份 `doc`（不经模型） |
| POST | `/decks/design` | 大纲（+`plan`）→ 模型逐页写版面 → ppt-master 编译 → **完整可编辑文档**（主线；可带 `brand` / `images` / `narration`） |
| POST | `/decks/design/stream` | 同上，SSE 逐页推事件（进度 / 校验原因 / 跳过） |
| POST | `/decks/native` | 大纲 → 原生 `.pptx` → **完整可编辑文档**（无 Python 时的兜底） |
| GET | `/decks` | 课件列表（`limit` / `offset`，不含 doc） |
| GET | `/decks/:id` | 一份课件（含 doc） |
| GET | `/decks/:id/pptx` | 这份课件的原生 `.pptx`：没改过发原件，改过按当前内容重导（响应头 `X-WizDeck-Native`） |
| PUT | `/decks/:id` | 保存编辑（`doc` / `title`），版本号 +1 |
| DELETE | `/decks/:id` | 删除 |
| POST | `/imports/pptx` | `.pptx` → 可编辑文档（零依赖） |
| POST | `/exports/pptx` | 文档 → `.pptx`（真表格 / 真图表 / 真文本框） |
| POST | `/exports/pptx-native` | 合同 SVG → `.pptx`（原生公式，需 Python） |
| POST | `/exports/html` | 文档 → 单文件 `.wizdeck.html` |
| POST | `/imports/pptx-svg` | `.pptx` → 每页 SVG（反编译，需 Python） |

### 模型配置：`GET/PUT/DELETE /settings/ai`

```jsonc
// PUT 请求；apiKey 留空表示沿用已保存的密钥
{ "baseUrl": "https://api.deepseek.com/v1", "model": "deepseek-chat", "apiKey": "sk-…" }

// 响应（任何情况下都不含 apiKey）
{ "ok": true, "settings": {
  "configured": true, "source": "web", "baseUrl": "https://api.deepseek.com/v1",
  "model": "deepseek-chat", "keySet": true, "updatedAt": "…",
  "canConfigure": true, "lockedReason": "", "reason": ""
} }
```

`source` 是 `host | web | env | none`。`POST /settings/ai/test` 接收同样的字段，
用草稿值调一次上游；它也不回密钥。写操作要求同源（或 `WIZDECK_CORS_ORIGINS`
白名单），避免跨站页面改掉模型配置。

### 配图配置：`GET/PUT/DELETE /settings/image`

```jsonc
// PUT 请求；apiKey 留空 = 沿用**同一个后端**已保存的密钥（换一家就得重填）
{ "backend": "qwen", "apiKey": "sk-…", "baseUrl": "", "model": "" }

// 响应（任何情况下都不含密钥）
{ "ok": true, "settings": {
  "backend": "qwen", "label": "阿里 Qwen-Image（百炼 / DashScope）",
  "configured": true, "ready": true, "source": "web", "keySet": true,
  "baseUrl": "https://dashscope.aliyuncs.com/api/v1", "model": "qwen-image-2.0-pro",
  "reason": "AI 配图已就绪", "canConfigure": true,
  "backends": [ { "name": "qwen", "keyEnv": "QWEN_API_KEY", "probe": "dashscope" } ]
} }
```

为什么要这一层：AI 配图是上游 `image_gen.py` 干的，而它**只认环境变量**，
`core/images.mjs` 那道闸门读的也是进程环境 —— 以前必须「先 export 三行再起服务」，
重启即失效。保存成功后 `apply()` 把 `IMAGE_BACKEND` 与 `<前缀>_API_KEY / _BASE_URL /
_MODEL` 写进进程环境，上游脚本与宿主从此看见同一份事实。优先级与模型配置一致：
**网页 > 环境变量**；`DELETE` 只抹自己写进去的那几个键，部署方 export 的原样留着。

登记表里 `qwen` 的默认地址是**国内百炼**（`dashscope.aliyuncs.com/api/v1`）：上游
`backend_qwen.py` 的默认端点是国际站，大陆 key 打过去实测 401 —— 宿主把默认值换成
能用的那个，而不是让用户自己去查该填哪一行。

`POST /settings/image/test` 一次图都不生成：它发一个空提示词，让服务端在「鉴权之后、
生成之前」就报错。400/422 = key 可用；401/403 = 密钥被拒；404 = 地址对但没这条路径
（多半是账号没开通图像生成）。没有探针形状的后端（gemini / zhipu / volcengine）
如实回 501，不假装测过。

#### 上游怎么调（两件必须知道的事）

**一、默认走流式（SSE）。** Node 内置 `fetch`（undici）的 `headersTimeout` 与
`bodyTimeout` 默认都是 **300 秒**，而 `AbortSignal.timeout` **管不到它们** —— 它只管
「整个请求」，管不到「响应头什么时候到」「两帧之间隔多久」。所以一条「写一整页
SVG」的请求（实测要 900 秒）无论代码里写多少超时，都会在 300 秒处被 undici 自己
掐断，抛出一句没头没尾的 `fetch failed`。改走流式之后：响应头一到就 flush、正文
一帧一帧地来，「两帧之间隔多久」就不再超时。实测跨过 341 秒仍能拿到完整正文与
usage。

不认 `stream: true` 的兼容端点会自动退回非流式再问一次（退回时不再带
`stream_options`），不会因为上游少一个能力就让整稿出不来。

**二、网络错误要翻译，不要甩 `fetch failed`。** Node 的 `fetch` 抛的是
`TypeError: fetch failed`，真正的原因藏在 `cause` 里（`UND_ERR_BODY_TIMEOUT` /
`ECONNRESET` / `ENOTFOUND` / `CERT_HAS_EXPIRED` …）。`core/ai-net.mjs` 把它翻成
一句能照着做的话，并且**按原因决定要不要再来一次**：

| 原因 | 说给用户的话 | 再来一次吗 |
|---|---|---|
| `UND_ERR_HEADERS_TIMEOUT` / `UND_ERR_BODY_TIMEOUT` | 模型 N 秒没有开始应答 / 没有吐出新内容，这条连接被掐断了 | 是 |
| `ECONNRESET` / `UND_ERR_SOCKET` / `EPIPE` | 连接被上游断开了 | 是 |
| `ENOTFOUND` | 这个域名解析不出来 —— 检查地址有没有拼错，或本机 DNS 是否正常 | **否**（再试也一样） |
| `CERT_HAS_EXPIRED` / `ERR_TLS_CERT_ALTNAME_INVALID` | 证书过期 / 域名对不上 —— 这是对方该换证书的事 | **否** |
| `EAI_AGAIN` | 域名解析暂时失败（DNS 抖动） | 是 |

自己那道超时（`TimeoutError`）不算网络故障：那是模型真的慢，再来一次只是多等。

**三、整稿失败要说的是哪一件事。** 所有页都**没调到模型**（网络断了 / 上游挂了 /
额度没了）与所有页**版面不合规**（颜色越界、文字溢出）是两件事：前者要修连接或换
模型，后者要改提示词。前者报 `design-model-unreachable`（502），后者报
`design-all-failed`（422）；`warnings` 里也分开说。调不通时整稿会提前
收手 —— 继续跑只是让用户白等（并发下这个上限是「并发档位 + 1」页，见下面第 2 阶段）。

**四、两个阶段的预算是两笔账。** 第 1 阶段（规划）要出一整份计划（沟通契约 +
roster + 每页要点），比「一次普通调用」大得多；带 thinking 的推理模型光是「想」就
三四分钟。实测第 1 阶段 5 页要 127 秒、9 页超过 180 秒 —— 所以它有**独立的**预算
（`WIZDECK_AI_OUTLINE_TIMEOUT_MS`，默认 10 分钟），不要再压回 180 秒。
第 2 阶段是逐页写 SVG，每页 900 秒（`design.mjs` 的 `pageTimeoutMs`）。

前端那边也要跟着长：`slides/src/api.ts` 的 `TIMEOUT.outline` 必须**比服务端多等
一会儿**，这样超时是**服务端**说出来的（它讲得清是模型慢还是网络断），而不是浏览器
先掐掉、用户只看到一句「没有在预期时间内返回」。

**五、第 1 阶段也走流式。** 规划要好几分钟，界面上不能只剩一个不动的按钮，所以有
`POST /outlines/stream`（与 `/outlines` **共用同一段逻辑**，给出的规划完全一致）：
事件是 `stage`（开始规划）→ `progress`（`chars` 已收到多少字 / `reasoningChars`
想了多少字）→ `done` / `error`。`reasoningChars` 是给推理模型准备的：它们先「想」
一两分钟才吐正文，只报正文的话这段时间进度一直是 0，看着就像卡住了。

出错的形状很重要：错误是**流里的一条 `error` 事件**，不是一个裸的 HTTP 错误 ——
裸错误的话界面什么都显示不出来。

为什么流式值得多这一条路（实测过，别照抄旧结论）：**浏览器自己不会掐断**「服务端
一直不回字节」的请求 —— Chrome 对一个 330 秒零字节的响应等到 340 秒照样正常返回。
所以光放宽超时是够用的。留流式的理由是另外两个：① 中间的反向代理会掐（nginx 的
`proxy_read_timeout` 默认 60 秒），让连接一直有字节流动就不会被判死；② 用户在等的
时候得看得见它在干活。

### 第 1 阶段：`POST /outlines`

这一步走的是 **ppt-master 的 Strategist**：模型按上游的方法产出沟通契约、叙事模式、
阅读模式与页面 roster，宿主把它渲染成上游语法的两份 Markdown，再按**上游自己的
JSON schema** 判定（读上游的 schema 文件，不写镜像规则）。Python 在时额外跑一遍
上游的 `project_manager.py validate`（退出码 0）。

```jsonc
// 请求
{
  "material": { "text": "……讲稿/笔记/会议记录……", "title": "可选" },
  "topic": "可选：没有材料时的主题",
  "pages": 9,
  "audience": "家长", "tone": "formal", "language": "zh-Hans", "brief": "必须包含…",
  "theme": "brand|aurora|night|",
  "style": "mbb-consulting|",              // 可选：ppt-master 的 style 工作区（方法层）
  "brand": "gov-blue|",                   // 可选：ppt-master 的 brand 工作区（身份层）
  "images": "off|ai|web|auto",           // 可选：是否让规划器提图片要求（默认 off）
  "narration": { "enabled": false, "provider": "edge", "voice": "…" },
  "thinking": "on|off|auto",                  // 可选：要不要让模型先想（覆盖 WIZDECK_AI_THINKING_OUTLINE）
  "size": { "width": 1920, "height": 1080 }
}
// 响应
{
  "ok": true,
  "title": "整套标题",
  "summary": "3–5 句总结",
  "keyPoints": ["…"],
  "outline": [ { "kind": "cover", "title": "…", "points": [], "note": "可选",
                 "audience_move": "听众看前看后的变化",
                 "relationships": "页内语义关系",
                 "core_message": "这一页的核心信息",
                 "rhythm": "anchor|dense|breathing" } ],
  "pages": 9,
  "model": "qwen3-max",
  "warnings": ["大纲里有一页的页型「timeline」不在词表里，已按要点页处理"],
  "material": { "chars": 5321, "truncated": false },

  /* 上游语法的规划产物（两份 Markdown） */
  "spec": {
    "design": "<!-- ppt-master-schema: design-spec/v1 -->\n## I. …",
    "lock":  "<!-- ppt-master-schema: spec-lock/v1 -->\n## canvas …"
  },
  /* 机器可读的计划：第 2 阶段要拿它定原生对象的 key（Native-ready 映射） */
  "plan": {
    "project_name": "…",
    "mode": "pyramid|narrative|instructional|showcase|briefing",
    "reading_mode": "text|balanced|presentation",
    "communication": { "communication_intent": "…", "audience": "…", "audience_outcome": "…" },
    "pages": [ { "no": 1, "kind": "cover", "title": "…", "points": [],
                 "rhythm": "anchor|dense|breathing",
                 "nativeKey": "p02-table" } ]      // 仅数据页有；= §IX 的 Native-ready
  },
  "planMeta": { "mode": "…", "readingMode": "…", "style": "…", "brand": "…", "designStyle": "…", "communication": { … } }
}
```

`kind` 只有十种：`cover · section · bullets · two-col · cards · stats · table ·
chart · quote · closing`。不在词表里的会被改成 `bullets` 并记 warning；没标题的
页整页丢掉；缺封面/结尾由服务端补并说明。

**`spec` 就是上游那两份文件的内容**（不是宿主的仿写）：`design_spec.md` 的 §I–§X
与 `spec_lock.md` 的 9 个必填 section（canvas / communication / mode / visual_style /
colors / typography / icons / page_rhythm / forbidden）。要拿它们直接喂上游的
`project_manager.py` 或 `svg_quality_checker.py`，不用改写。

**颜色与字号由宿主分配。** `spec_lock` 里的 8 个语义色角色
（`background / secondary_background / primary / accent / secondary_accent /
body_text / secondary_text / divider`）与字号刻度，都来自宿主的主题契约 + 选中的
style，模型**不选 HEX、不选字号**；散文里的色彩倾向只进提示词。

**语言字段要 BCP-47。** 上游的 `primary_language` 只接受 BCP-47（`zh-Hans` 合法，
`zh` 不合法），所以界面上的语言名会先过一次映射再进 spec —— 界面显示「简体中文」，
产物里写的是 `zh-Hans`。

### 第 2 阶段（主线）：`POST /decks/design`

请求体与 compact 路线相同，多几个可选字段：

```jsonc
{ "outline": [...], "title": "…", "summary": "…", "topic": "…",
  "theme": "brand|aurora|night|",
  "style": "mbb-consulting|",            // 可选：ppt-master 的 style 工作区（方法层）
  "brand": "gov-blue|",                 // 可选：ppt-master 的 brand 工作区（身份层）
  "images": "off|ai|web|auto",          // 可选：取图方式（默认 off）
  "narration": { "enabled": false, "provider": "edge", "voice": "…" },
  "thinking": "on|off|auto",                  // 可选：要不要让模型先想（覆盖 WIZDECK_AI_THINKING_DESIGN；默认关，画不出来会自动升级成「想得深」）
  "size": { "width": 1920, "height": 1080 },
  "language": "zh-Hans",                 // 可选：进 spec 的 primary_language
  "plan": { … }                          // 可选：第 1 阶段拿到的 plan
}
```

**`plan` 送回来，人改过的大纲才算数。** 带了 `plan` 时，服务端用
`applyOutlineEdits(plan, outline)` **以人的版本为准**重渲染 `design_spec.md` /
`spec_lock.md`，再按上游 schema 复校一遍 —— 不过就返回 `422 spec-invalid` 并列出
具体原因，不硬上。这是上游那道「Gate 1 再确认」在宿主里的落点：spec 不会和人看到的
页对不上。`plan.pages[].nativeKey` 同时决定了原生对象的 key（标记组 id 与
metadata name）。

`style` 取 `GET /health` 里 `styles` 列出的 id（ppt-master 的 14 套 style 工作区）。
风格不是模板，是一套**沟通方法 + 视觉默认值**：方法层进规划提示词（论证怎么走、
页面角色、构图 / 密度 / 装饰 / 颜色分工），色板进 `spec_lock`（自带色板的用它自己的，
没有的沿用品牌配色）。**全篇一致**是硬要求。

`brand` 取 `GET /health` 里 `brands` 列出的 id（ppt-master 的 21 家 brand 工作区）。
它管的是**身份**（颜色 / 字体 / Logo / 语气 / 图标家族），方法仍由 `style` 负责 ——
这与上游 `templates/styles/README.md` 写的优先级一致：**身份值 brand 覆盖 style 的
fallback，方法与证据纪律归 style，style 永远不提供结构**。品牌色板直接进 `spec_lock`，
品牌语气与图标家族进规划提示词。

### 三块素材能力：品牌 / 图片 / 旁白

这三块都走**上游自己的命令与文件**，宿主只做编排与接线。

#### 品牌（`core/brands.mjs`）

上游的 brand 工作区形状与 style 一样（`templates/brands/<id>/templates/design_spec.md`），
但语义正交。宿主以 `brands_index.json` 为**唯一发现源**（上游的规矩：不扫目录），
解析它的 frontmatter 与 §I–§VI：§I 概览、§II 色板、§III 字体、§IV Logo、§V 语气、
§VI 图标风格（后三节是 `- Key: value` 列表，不是表格 —— 两种写法都要认）。

选中的品牌会做两件事：色板/字体进 `spec_lock` 的语义色角色，方法与语气进规划提示词。
`brand` 与 `style` 可以同时给，此时**品牌覆盖风格的色板**，方法仍来自风格。

#### 图片（`core/images.mjs`）

上游把配图当成**两件事**：规划期在 §VIII 写一张「素材清单」，导出期按清单把图**嵌进
`.pptx`**。宿主的接法：

1. `images: "ai" | "web" | "auto"` 打开后，规划器才会提图片要求（§VIII 的 12 列：
   `Filename / Dimensions / Ratio / Purpose / Type / Image pattern / Crop Policy /
   Acquire Via / Status / Reference / text_policy / page_role`）。
2. 建完上游项目后，宿主跑上游的 `image_gen.py`（AI 配图）或 `image_search.py`
   （网络搜图，免 key）去取图，产物落在项目的 `images/` 下。
3. **只把「已放置」的行写进 §VIII**（上游终检把没取到的行判成
   `planned_image_missing_lock`，闸门会直接关死）；取失败的记 `Needs-Manual` 而不是
   `Failed`（上游的终态口径是 ai→{Generated, Needs-Manual} / web→{Sourced,
   Needs-Manual} / user→{Existing, Needs-Manual}），并进 `warnings`。
4. 同时把每张图写进 `spec_lock` 的 `## images` 段（上游写法
   `- p04: images/a.png | source=ai | crop=adaptive`）—— **两处都要有**，这是上游检查器
   的硬要求（`svg_image_missing_spec` / `locked_image_missing_spec`）。
5. SVG 里用**上游写法**引用：`../images/x.png`（基准是 SVG 自身目录，必须留在项目根内）。
   宿主把这条做成硬校验：禁 `http(s):`、禁 `file://`、禁绝对路径、禁不在清单里的文件、
   禁缺宽高、禁同时写 `href` 与 `xlink:href`。
6. 产物只**就地改写**（改 §VIII 表体、§I 的闸门行、§III 的 AI Image Strategy、锁的
   images 段），不整篇重渲染 —— 用户审过的稿子不该被悄悄换掉。

两个上游的硬约束也要照做：§VIII 出现 `ai` 行时 §III 必须有 `### AI Image Strategy`
（`design_spec.schema.json` 的条件规则），以及 §VIII 的 `Type` 列**不能写 `Source`**
（上游语义里 `Source` = 只喂衍生物、不放置、不上锁）；放置的行按 `Acquire Via` 取默认
类型（ai→Illustration / web→Photograph / user→Image / placeholder→Placeholder）。

**降级**：没配 `IMAGE_BACKEND`（AI 配图要各厂商的 key）时宿主先自己判一次，直接跳过
取图并记 warning，不会跑一遍再失败。这一份配置现在**可以在网页里改**（见上面
「配图配置」一节，保存即注入进程环境），不必再靠启动 shell 的 export。网络搜图免
key，但走的是 openverse / wikimedia 两个公共源 —— 部署到访问不到它们的环境里时，
`images: "web"` 会一张张失败并记进 warnings（那种环境下用 `ai`）。

#### 旁白（`core/narration.mjs`）

上游的旁白是一条独立 stage：`notes/*.md` → `notes_to_audio.py` → `audio/<stem>.mp3`
+ `.srt` + `audio/manifest.json`，导出时用 `svg_to_pptx.py --recorded-narration` 把音频
塞进 `ppt/media/narration<N>.mp3` 并按音频时长写 `p:timing` 的自动翻页。

宿主在拆完讲稿（`total_md_split`）之后跑这条，**失败只记 warning，不阻断出稿**。
上游有三个硬约束，宿主都照做：① 每页都要有音频（缺页上游直接报错）；② 拒绝 on-click
动效 —— 所以导出带旁白时固定 `--animation-trigger after-previous`；③ 音频只接受
mp3 / wav / m4a。

后端五个：`edge`（默认，**免 key**，但解释器里要装 `edge-tts`）/ `elevenlabs` /
`minimax` / `qwen` / `cosyvoice`（后四个各要自己的 key）。`GET /health` 的
`assets.narration` 会说清当前缺什么。

**默认全关**：图片与旁白都是「按需开启」，取图要外部服务、要花钱、要时间，没明确要求
就不做。

**第 2 阶段就是上游那条链。** 宿主不再自己复述上游的规矩，而是**跑上游的命令、读上游
的文件**（`server/core/pm-project.mjs` + `server/core/executor-role.mjs`）：

1. `project_manager.py init <name> --format ppt169` 建**上游真项目**，
   `scaffold-spec` / `scaffold-lock` 发**版本化骨架**，宿主把骨架填实后写回同名文件，
   再跑 `project_manager.py validate`。上游的硬要求在这里第一次生效：§IX 每页必须有
   `Audience move` 与 `Relationships`，且 §IX 的 Slide 编号 = `svg_output/` 的 `NN_`
   序号 = 锁里的 `Pxx`（丢过页必须整体重排页号，否则终检判空洞）。
2. 系统提示词 = **上游角色文件原文**：`executor-base.md` + `shared-standards-core.md`
   + `semantic-svg.md` + `modes/<mode>.md` + `visual-styles/<id>.md`（按锁里的取值加载），
   有表格 / 图表页再叠 `executor-table.md` / `executor-chart.md`。宿主自己的补充只写
   这条链特有的几件事（一次出一页、只输出 SVG、数据槽位协议）。
   ★ 因此 `spec_lock.md` 的 `visual_style` **只能取上游目录里的 id**（`swiss-minimal`
   / `dark-tech` / …）—— 写自然语言等于没有风格，那个文件根本不会被读到。
3. 逐页调 `project_manager.py page-context <dir> P07` 切结构化页 brief；**每页生成前
   重读 `spec_lock.md`**（上游 §2.1），锁的全文附在用户提示里，颜色 / 字体 / 字号
   角色锚点都从它取。
4. 模型写出的合同 SVG 落进 `svg_output/`，用项目模式跑逐页检查器
   （`--stage page --page NN.svg`）；不过就把上游原话回喂重试一次，仍不过剔除该页。
   锁里要**声明字号阶梯的每一档**：上游终检按「未声明字号第 3 次出现即违规」执行，
   只声明 body/title 两档会把展示级全数打回。
5. 原生对象按规划期的 key 注入（`data-pptx-replace-with` + JSON-first 契约：
   `data-pptx-native-authority="json"`、`ppt-master.semantic-table.v2`）。引擎自画的
   轴标签 / 单元格字号也对齐阶梯 —— 算出个 84px 会被终检当成「反复出现的未声明字号」
   把整份稿子的导出关死。
6. 后处理与导出走上游 Step 7 的三条命令，一条不改：`total_md_split.py` →
   `finalize_svg.py` → `svg_quality_checker.py --canonical-authoring --stage final`
   （报告必须落在默认路径 `validation/svg_quality_report.json`，**导出器只认这个文件**）
   → `svg_to_pptx.py --pptx-structure flat --native-charts-and-tables -t fade -a mixed`。
   导出闸门没过（或没有 Python）才退回宿主的 `native.compile`，并在 `warnings` 里说明
   这一份没有经过上游闸门。

数据页的处理是这条路的关键：**模型只决定版面，引擎保证原生性**。模型在版面上留出
一个约定 id 的数据区（`wizdeck-native-slot`），引擎拿大纲里的数据（第 1 阶段就带
出来了）把它换成 PowerPoint 的**真表格 / 真图表**（`data-pptx-replace-with` +
JSON 载荷），编译后包里真的有 `<a:tbl>` 与图表部件（含可编辑的内嵌工作簿）。

响应：

```jsonc
{
  "ok": true, "id": "dk_…", "doc": { "format": "wizdeck/slides", "slides": [...] },
  "slides": 9, "warnings": ["原生对象：1 个真表格、1 个真图表（在 PowerPoint 里可编辑、可改数）"],
  "designed": {
    "style": "mbb-consulting",
    "nativeObjects": [{ "kind": "table", "id": "p02-table", "box": { … } }],
    "inspected": { "slides": 9, "tables": 1, "charts": 1, "formulas": 0, "textBoxes": 26 },
    "route": { "mode": "ppt-master", "roleFiles": ["executor-base.md", "shared-standards-core.md", "semantic-svg.md"],
               "validateErrors": [], "gateErrors": [], "declaredSizes": [] },
    "download": "/api/v1/decks/dk_…/pptx"
  }
}
```

`route.mode` 说明这一稿是谁导出的：`ppt-master` = 上游项目 + 上游三条命令；`host` =
没有 Python / 没有规划产物 / 上游终检没过时的兜底。`validateErrors` 与 `gateErrors`
非空时界面会说清楚，不会假装还原成功。

`inspected` 是**产物核验**：包里的原生对象自己数一遍（编译过了不等于原生对象落下
来了）。单页校验不过就把原因回喂重试一次，仍不过就剔除该页并写进 `warnings`，
不让整批失败。`POST /decks/design/stream` 是同一条链的 SSE 版本，事件有
`stage / gate-repair / page-start / page-invalid / page-native / page-ok / page-skipped /
page-error / done / error`；`stage` 的取值与上游步骤对齐：`design / notes / finalize /
final-gate / export / readback`。

**第 2 阶段是并发画的。** 每页一次模型调用（开思考时实测 600~900 秒，关思考后 15~50 秒），
各页之间没有依赖，所以默认 3 页同时画（`WIZDECK_DESIGN_CONCURRENCY`）。三件事因此与串行版不同：

- **产顺序仍按大纲**。并发下完成顺序不等于页序，合并时按页号来。
- **跨页一致性靠全篇锚点**，不靠「上一页用了什么」——那条链在并发下不存在了。
  每页拿到**同一份**语义角色分工与字号阶梯；少数页跑偏会被查出来写进 `warnings`。
- **熔断只能拦住还没派发的页**。模型调不通时（在途的那几页跑完才算完），派发上限是
  「并发档位 + 1」页；墙钟并不比串行版更久 —— 那几页是同时跑的。

**丢页时 roster 与产物文件要一起重排。** 上游的终检要求 §IX 的 Slide 编号与
`svg_output/` 的 `NN_` 序号一一对应。检查器是**先写文件再验**的，所以每页的文件名用的
是它在**大纲里的原页号**；某页被跳过时那个文件被删了，剩下那些却还带着原编号
（01、03、04…）。只把 §IX 重排成 01…N 是不够的 —— 上游会判
「no SVG for Slide 02 / no §IX block for page 05」，导出闸门关死，**整稿掉回宿主编译器**
（还原度全丢，一页失败拖垮整稿）。所以 `pm-project.mjs` 的 `renumberPages()` 会把落盘的
SVG 一起重新编号（两步改名，避免撞名）。

**提示词里不许出现「越界的数字」。** 宿主自己写进提示词的示例值，模型会照抄 —— 原先那条
「标题取正文的 1.8~2.6 倍」就是这种：正文 20px 时它推出来的是 36~52px，而字号阶梯是
20/30/46/80/220，一个都对不上。模型照这条规则做，写出的中间值必然越界，于是每一页都被
打回重做一次（一次真实调用 ≈300 秒）。现在只给「哪一档干什么」，模型照抄即可。

### 两个阶段要不要让模型先想

`thinking` 有三个取值：`on` / `off` / `auto`（`auto` = 不带这个字段，让端点按自己的
默认来）。两个阶段各有一个旋钮 —— 配置上是 `WIZDECK_AI_THINKING_OUTLINE` /
`WIZDECK_AI_THINKING_DESIGN`，请求体里也可以用 `thinking` 单独指定（请求级覆盖配置，
非法取值回落到配置）。

**现在两个阶段都默认关**，而且都有「保险」：快路径画不出来时自动升级成「想得深」再问一次。

- **第 1 阶段（规划）默认关。** 实测 9 页大纲思考开 107.9 秒、思考关 35.0 秒（3.1 倍）；
  在用户自己那个模型（qwen3.8-27b）上是 147.5 秒 vs 37.5 秒（**3.9 倍**）。两版的页型
  种类、每页节奏、听众变化、页间关系完全一样，输出 token 从 6939 降到 1955。
  **保险**：快路径先走，**第一轮没过校验就自动升级成「想得深」再问一次** ——
  难搞的材料不会因为默认关思考而变成死路。显式要 `auto` / `on` 的，两轮都不改。
- **第 2 阶段（逐页画版面）现在也默认关**（**这一条是 2026-11-03 改的**）。早先的结论
  是「别关」（实测 3 页里 2 页被打回跳过），但那是在**两个前提都不成立**的情况下测的：
  ①**上游的警告被宿主当成了错误** —— 于是「同一段被拆成并列 `<text>`」这种建议也变成
  一次整页重问；②**版面越界没有就地修** —— 于是差一点的越界也变成一次整页重问。
  这两处修好之后，在用户自己的 qwen3.8-27b 上实测（5 页 · 并发 3 · 真模型）：

  | 第 2 阶段 | 墙钟 | 产出 | 打回 |
  |---|---|---|---|
  | 思考 auto（原来） | **1609 秒** | **2/5 页**（3 页撞 900 秒超时被丢掉） | 1 |
  | 思考 off（现在） | **59 秒** | **5/5 页** | 2 |

  开着思考时模型一画就是 600~900 秒，而逐页预算是 900 秒 —— 慢的页直接撞超时被丢掉。
  「快」不只是快，是**能出得来**。
  **保险**：关思考这条路走不通时（这一页画不合格），会**自动升级成「想得深」再画一遍**
  （`design.mjs` 的 `thinkModes`）—— 慢，但这一页不会丢。

端点不认 `enable_thinking` 时（报 400/422），`ai.mjs` 会**自动摘掉这个字段重问一次**，
模型就按它自己的默认来（该思考的照思考）。只退一次，不会变成无休止的重试。

### 打回之前先就地修（省掉整页重问）

第 2 阶段每一页都要调一次模型，**一次打回就是一次整页重问**（几百秒）。所以在把
「重问」当成唯一解法之前先问一句：**这个错能不能本地修掉？** 现在有三处（改动都会写进
这一页的 warnings，不静默）：

- **颜色与字号越界**（`theme.mjs` 的 `repairSvg`）：差一点的越界（颜色距离 ≤26、字号
  相对差 ≤16%）换成**最近的合法值**；上游没登记的 `font-*` / `text-*` 属性直接删掉
  （上游自己说那些「导出时会忽略」—— 留着只会让整页被打回）。差得远的仍然回喂给模型
  自己改（换色会改掉版面意思）。
- **版面越界**（`svg-bounds.mjs`）：根模块声明的 `data-pptx-bounds` 装不下它自己画的字，
  就把边界扩到刚好装下 —— 那是**纯元数据改动**（画面一个像素不动），而「重排文字」要
  模型再写一遍整页。上游给的修法就是这个（"expand the root module bounds into available
  non-overlapping space"）。扩过去会压到旁边的根模块、或者内容已经越过画布时不修
  （那是真排错了，交给模型）。
- **上游的「建议」不该变成「错误」**：上游报告分三类 —— `blocking`（错误）、
  `introduced`（**警告**）、`inherited`（继承来的），它自己的 CLI 写着「Warnings are
  advisory … only errors make the command exit with status 1」。早先宿主把 `introduced`
  也当错误，于是**每一条上游警告都变成一次整页重问**（实测 5 页里 4 次打回有 3 次是
  这类警告）。现在只有 `blocking` 拦页面。同理，上游给「结构性根组」
  （`data-pptx-role` ∈ background / decoration / …）开了**重叠豁免** —— 整幅底色本来就
  压着内容，宿主的提前检查要用同一份名单，否则模型照提示词画了整幅底色就被白打回。

### 第 2 阶段（兜底）：`POST /decks/native`

**只在服务端没有 Python 编译器时走这条**（界面会说明当前走的是哪条、少了什么）。
请求体与 compact 路线相同：

```jsonc
{ "outline": [...], "title": "…", "summary": "…", "topic": "…",
  "theme": "brand|aurora|night|", "size": { "width": 1280, "height": 720 } }
```

服务端用 `expandDoc` 把 compact 稿件展开、`exportPptx` 写成原生 `.pptx`、再用
`importPptx` 读回来。返回的 `doc` 是**完整文档**（带坐标、完整元素字段），表格与
图表仍是 `TableElement` / `ChartElement`：

```jsonc
{
  "ok": true, "id": "dk_…", "deck": { "slides": 9 },
  "doc": { "format": "wizdeck/slides", "slides": [ /* … */ ] },
  "slides": 9, "title": "…", "model": "…",
  "warnings": [],
  "native": {
    "generated": true, "editable": true, "slides": 9, "bytes": 32003,
    "width": 1280, "height": 720,
    "download": "/api/v1/decks/dk_…/pptx",
    "export": { "carried": 0, "approximated": 0, "dropped": 2 },
    "import": { "carried": 0, "approximated": 0, "dropped": 0 }
  }
}
```

`export` / `import` 是转换报告的计数；`table-radius-dropped` 这类纯外观项不会进入
用户可见的 `warnings`。转换器不可用时返回 `503 converter-missing`，不会退回
「假装生成成功」。

### 下载原件：`GET /decks/:id/pptx`

生成时那份原生 `.pptx` 会**原样存下来**（与 JSON 并排放在数据目录里）。下载时：

- 文档**没改过**（版本号与生成时一致）→ 直接发那份原件，字节级相同，
  响应头 `X-WizDeck-Native: ppt-master`；
- **改过了** → 原件过期，按当前内容重新导出（零依赖写入器），
  响应头 `X-WizDeck-Native: zero-dependency`。

改过的稿子要高保真，走编辑器里的「导出为 PowerPoint」：那边在浏览器里量过版面，
再交给 ppt-master 编译（真公式走那条）。换存储实现时若不实现 `putNative` /
`getNative`，下载直接退回按当前文档导出，功能不受影响。

### compact 路线：`POST /decks`

同一条生成链，但不写 `.pptx`；返回的 `doc` 是 **compact 文档**（`"compact": true`，
只有 `layout` + `role`，没有坐标）。给想自己接渲染器 / 自己写文件的宿主用。前端
默认不走这条。

直接存一份现成文档（不经模型）：

```jsonc
{ "doc": { "format": "wizdeck/slides", "slides": [...] }, "title": "可选" }
```

### 错误形状

```json
{ "ok": false, "error": "ai-quota", "detail": "模型服务的额度用尽了 —— …" }
```

`error` 稳定可分支，`detail` 是给人看的一句话。状态码是有意义的：
`400` 输入不合规 · `401` 需要令牌 · `402` 额度用尽 · `404` 没有这个资源 ·
`413` 体太大 · `415` 类型不对 · `422` 转换失败 / 规划产物没过校验（`spec-invalid`）·
`429` 上游限流 · `503` 能力缺失（没配模型 / 没装 Python / 转换器没打出来）。

上游报文的原文**只进服务端日志**：界面那行只有几百像素宽，给它一整段英文 JSON
等于什么都没说。

---

## 4. 配置

**模型**可以在网页里配置，也可以用部署环境变量；其余服务参数走环境变量
（容器/K8s 友好）：

| 变量 | 默认 | 作用 |
|---|---|---|
| `WIZDECK_HOST` / `WIZDECK_PORT` | `127.0.0.1` / `4177` | 监听地址；`0` 表示由系统分配 |
| `WIZDECK_DATA_DIR` | `<repo>/data` | 课件仓库、网页模型配置与临时目录的根 |
| `WIZDECK_STATIC_DIR` | `<repo>/slides/dist-web` | 前端产物 |
| `WIZDECK_SHELL` | `…/dist-single/WizDeck.wizdeck.html` | 单文件外壳（`/shell` 与 `/exports/html`） |
| `WIZDECK_AI_BASE_URL` | — | OpenAI 兼容地址（例：`https://api.openai.com/v1`） |
| `WIZDECK_AI_API_KEY` | — | 密钥；网页配置保存后也会写到 `data/ai-settings.json` |
| `WIZDECK_AI_MODEL` | — | 模型名 |
| `WIZDECK_AI_DESIGN_MODEL` | — | 「逐页画版面」那一步用的模型名；留空 = 用主模型。画版面是整条链最慢的一段（每页一次模型调用，实测 71~407 秒），同一个端点上换个解码更快的模型能快好几倍（实测 18~36 秒）。网页配置里对应「逐页模型」那个字段 |
| `WIZDECK_AI_DESIGN_BASE_URL` | — | 逐页模型的独立服务地址（填到 /v1 为止）；留空 = 沿用 `WIZDECK_AI_BASE_URL`。与 `WIZDECK_AI_DESIGN_MODEL` 搭配，可让逐页那一步走**另一家厂商** |
| `WIZDECK_AI_DESIGN_API_KEY` | — | 逐页独立地址的密钥；留空 = 沿用 `WIZDECK_AI_API_KEY`（换厂商时通常要填，DashScope 的 key 打别家只会换来一句 401） |
| `WIZDECK_AI_TIMEOUT_MS` | `300000` | 单次模型调用超时 |
| `WIZDECK_AI_OUTLINE_TIMEOUT_MS` | `600000` | 第 1 阶段（规划）的预算 —— 它要出一整份计划，推理模型还得先「想」一会儿，比普通调用大得多 |
| `WIZDECK_AI_THINKING_OUTLINE` | `off` | 第 1 阶段要不要让模型先想：`on` / `off` / `auto`。`off` 是默认（实测快 2.4~3.9 倍，产出结构一致；**第一轮没过校验会自动升级成「想得深」再问一次**）。`auto` 不带这个字段 |
| `WIZDECK_AI_THINKING_DESIGN` | `off` | 第 2 阶段（逐页写版面）要不要让模型先想：`on` / `off` / `auto`。`off` 是默认（实测 5 页 1609 秒 → 59 秒，而且从「丢 3 页」变成「一页不少」；**快路径画不合格会自动升级成「想得深」再画一遍**，慢但那一页还在）。`auto` 不带这个字段 |
| `WIZDECK_AI_WEB_CONFIG` | 开 | 设 `0` 关闭网页配置，只认环境变量 |
| `WIZDECK_DESIGN_CONCURRENCY` | `9` | 第 2 阶段（逐页写版面）同时画几页；上限 12。实测同一个端点上并发 1/3/6/9 都扛得住（无 429/5xx），并发 9 时 9 页一趟跑完，墙钟从「三趟」降到「一趟」。实际并发还被页数夹住（3 页的稿子只跑 3 路） |
| `WIZDECK_PYTHON` | — | 高保真路线用的解释器（要有 `python-pptx`） |
| `WIZDECK_API_TOKEN` | 空 | 设了就要求 `Authorization: Bearer …`（或 `X-WizDeck-Token`、cookie `wizdeck_token`） |
| `WIZDECK_CORS_ORIGINS` | 空 | 逗号分隔的白名单；空 = 不发 CORS（同源部署） |
| `WIZDECK_MAX_JSON_MB` | `96` | JSON 请求体上限 |
| `WIZDECK_MAX_PPTX_MB` | `256` | `.pptx` 上传上限 |
| `WIZDECK_MATERIAL_CHARS` | `40000` | 一次能喂进去的材料字数（超了截断并说明） |
| `IMAGE_BACKEND` | 空 | AI 配图用的图像服务后端（上游的 15 个后端各要自己的 key，宿主认识 `qwen / openai / gemini / zhipu / volcengine`）；空 = 跳过 AI 配图并降级为无图，**不报错**。网页里的配图配置会覆盖它（`PUT /settings/image`） |
| `ELEVENLABS_API_KEY` / `MINIMAX_API_KEY` / `QWEN_API_KEY` / `DASHSCOPE_API_KEY` / `COSYVOICE_API_KEY` | 空 | 旁白后端的凭据；默认的 `edge` **免 key**（但解释器里要装 `edge-tts`） |
| `WIZDECK_QUIET` | 空 | `1` = 不打每请求一行日志（错误日志仍然打） |

模型配置的优先级：

```
宿主注入的 provider  >  网页保存的配置  >  环境变量
```

网页配置写在 `WIZDECK_DATA_DIR/ai-settings.json`，按 `0600` 创建（Windows 上尽力
而为）。`GET /settings/ai` 只回 `baseUrl/model/designModel/keySet/source`，**永远不会回
apiKey**；页面也不把密钥写进 localStorage。把 `data/` 当成机密目录：不要提交、
不要随课件一起分享。部署在公网时请同时设置 `WIZDECK_API_TOKEN`，否则任何能访问
这个端口的人都能改模型配置。

**「逐页模型」**（`designModel` / `WIZDECK_AI_DESIGN_MODEL`）是可选的第二个模型名：
只有第 2 阶段「逐页画版面」用它，规划那一步照旧用主模型。留空 = 用主模型（行为与
从前完全一样）。再配 `designBaseUrl` / `designApiKey`（或同名环境变量）可以把逐页
那一步**换到另一家厂商**：三个字段各自留空都回落到主模型的对应值，所以「同厂商换
快模型」只填模型名，「换厂商」才需要地址与密钥一起填。为什么值得给这个口子 —— 画版面是整条链最慢的一段（每页一次模型
调用，实测 71~407 秒），而同一个端点上换个解码更快的模型能快好几倍（实测 18~36
秒）；规划要的是「想得周全」，画版面是「照着合同执行」，两者对模型的要求本来就不
一样。「测试连接」会连它一起测，模型名写错当场就能看见。

**默认只监听 127.0.0.1**。没有任何内建鉴权时把它暴露到公网，等于把「谁都能用你的
模型额度」送出去。

---

## 5. 部署

### 与前端分开部署

前端是普通静态站点：

```bash
npm run build:web        # → slides/dist-web
# 上传到任意静态托管；构建时指定 API 地址：
VITE_WIZDECK_API=https://api.example.com/api/v1 npm run build:web
```

跨域时在服务端配白名单：

```bash
WIZDECK_CORS_ORIGINS=https://deck.example.com npm start
```

### 同源反向代理（推荐）

```nginx
location /wizdeck/ {
  proxy_pass http://127.0.0.1:4177/;
  proxy_set_header Host $host;
  client_max_body_size 128m;   # 大课件导入
  proxy_read_timeout 360s;     # 一次生成可能几分钟
}
```

挂在子路径下时前端用默认的 `VITE_WIZDECK_API=/api/v1` 会打到站点根，所以要么
用子域，要么构建时写全路径 `VITE_WIZDECK_API=/wizdeck/api/v1`。

### 健康检查

```
GET /api/v1/health
```

配了 `WIZDECK_API_TOKEN` 时它也要令牌；容器探针记得带上。

---

## 6. 换掉存储（接 TeacherWiz 的数据库）

`core/store.mjs` 定义了一个五方法的接口：

```js
list({ limit, offset })  → { items, total }   // 不含 doc
get(id)                  → Deck | null
create(fields)           → Deck
update(id, patch)        → Deck | null
remove(id)               → boolean
```

默认实现 `FileDeckStore` 一课件一文件、原子写（临时文件 + rename），不需要数据库。

换成你们的库时，只实现这五个方法，然后：

```js
createApp({ overrides: { storeFactory: (config) => new SqlDeckStore(pool) } })
```

`Deck` 的字段：`{ id, title, slides, theme, model, warnings, source, doc, createdAt,
updatedAt, version }`。`id` 必须是 `dk_` + 12 位小写字母数字（`DECK_ID_PATTERN`），
接口层靠它做校验；`doc` 是 `wizdeck/slides` 文档对象。

一个 SQL 骨架（**示意，不是实现**）：

```js
class SqlDeckStore {
  kind = 'sql'
  async list({ limit, offset }) {
    const rows = await pool.query(
      'select id,title,slides,theme,model,created_at,updated_at from decks order by updated_at desc limit $1 offset $2', [limit, offset])
    const total = (await pool.query('select count(*)::int as n from decks')).rows[0].n
    return { items: rows.rows.map(toSummary), total }
  }
  async get(id) { /* select * … */ }
  async create(f) { /* insert … returning * */ }
  async update(id, patch) { /* update … version = version + 1 */ }
  async remove(id) { /* delete … */ }
}
```

---

## 7. 迁移到 TeacherWiz 的清单

1. 把 `server/core/` 作为库引入（或整目录拷进你们的 `packages/`）。
2. 注入你们自己的 `ai.provider`（不必配 `WIZDECK_AI_*`），或沿用环境变量。
3. 实现你们的 `DeckStore`（§6），或先直接用文件存储。
4. 把 `handler` 挂到网关的某个前缀下，或用 `authorize()` 接你们的会话。
5. 前端：`VITE_WIZDECK_API=<前缀>/api/v1` 构建一次；`slides/dist-web` 丢给 CDN。
6. 可选：高保真导出需要 Python + `vendor/ppt-master-main/requirements.txt`；
   不装就只是少了「原生公式」，其余照常。
7. 可选：AI 配图要配 `IMAGE_BACKEND`（各厂商 key），网络搜图免 key；旁白默认的
   `edge` 也要在解释器里装 `edge-tts`。这两块**不配也能出稿**（自动降级为无图 / 无旁白）。

**没有必须一起搬走的东西**：`core/` 不知道 Express、不知道前端、不知道你们
的数据库。

---

## 8. 测试

```bash
npm test        # 全部 28 组验收
```

每组都**自己起服务、自己造素材**（后端、假上游、PPTX 素材都由测试拉起来），不留
「要先在后台跑着点什么」的隐式依赖；跑完一组再跑下一组，任何一组失败都算失败。

| 脚本 | 验什么 |
|---|---|
| `scripts/test-server-api.mjs` | 接口形状与边角：状态码、错误体、令牌、CORS、静态回退、仓库分页 |
| `scripts/test-shell-boot.mjs` | 单文件自包含 + SPA 由后端托管 + `?deck=` 打开 + `file://` 双击 |
| `scripts/test-brand.mjs` | 标记单一事实源、品牌色板、WCAG 对比度、旧品牌色零残留 |
| `scripts/test-server-pptx.mjs` | 导出物里逐项核对原生表格 / 图表 / 文本框；再导入回来页数一致 |
| `scripts/test-formula-import.mjs` | 方程没被降级成图片、LaTeX 落对了位置、外壳里真的画出了 MathML |
| `scripts/test-hifidelity-export.mjs` | 合同 SVG 的语义标记齐不齐，编译出的 `.pptx` 里有没有原生表格 / 公式 / 图表 |
| `scripts/test-generate.mjs` | 两阶段接口：摘要、大纲裁剪、真表格/真图表、降级、CRUD、错误分类 |
| `scripts/test-generate-ui.mjs` | 真点一次：输入材料 → 改大纲 → 成稿进编辑器 → 服务端真有这份课件 |
| `scripts/test-design-route.mjs` | 主线：14 套风格进提示词、数据页出**真表格真图表**、原件下载、改过后的降级 |
| `scripts/test-strategist.mjs` | 规划阶段：沟通契约 / 叙事模式 / roster、两份 spec 是上游语法、**过上游 `project_manager.py validate`** |
| `scripts/test-live-render.mjs` | 实时渲染：两个阶段都逐页推进（写完一页先显示） |
| `scripts/test-design-concurrency.mjs` | 逐页并发：并发真发生（同时在飞 > 1）、**产物顺序仍按大纲**、每页拿到同一份全篇锚点、模型调不通时提前收手 |
| `scripts/test-thinking.mjs` | 「要不要先想」：off/on 真的发到上游、auto 不带这个字段、**端点不认就自动摘字段重问**、模型写坏一份 JSON 时再问一次就成 |
| `scripts/test-workbench-layout.mjs` | 工作台：四区的顺序与宽度、左栏两个模式、右栏三个标签、顶栏控件顺序、窄窗口不塌 |
| `scripts/test-material-extract.mjs` | 材料抽取：docx / pptx / pdf / txt 的纯文本、坏文件与体积上限的诚实报错 |
| `scripts/test-ai-transport.mjs` | 上游网络层：请求确实走流式（绕开 Node 内置 fetch 的 300 秒上限）、不认 stream 会退回非流式、网络错误翻成人话 |
| `scripts/test-resilience.mjs` | 单页失败不拖垮整稿：上游抖一次 503 照样出稿；**一页画坏时 roster 与产物文件一起重排** |

单独跑某一组：

```bash
npm run test:server        # 接口约定与边角
npm run test:pptx          # PPTX 往返（原生表格 / 图表 / 文本框）
npm run test:generate      # 两阶段生成
npm run test:generate-ui   # 真点一次「材料 → 大纲 → 课件」（无头 Chrome）
npm run test:design-route  # 主线：风格 + 原生对象 + ppt-master 编译 + 原件下载
npm run test:strategist    # 规划阶段：Strategist → design_spec / spec_lock
```
