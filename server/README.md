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
npm start                      # → http://127.0.0.1:4177/
```

- `/` 前端（`slides/dist-web`；没有就退回单文件外壳 `slides/dist-single/…`）
- `/api/v1/*` 接口
- `/shell` 单文件外壳（可下载、可双击打开的 `.wizdeck.html`）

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
    pptmaster.mjs      上游项目目录（落 spec + svg_output/）与上游 CLI 调用
    styles.mjs         ppt-master 的 style 工作区目录（14 套）
    summarize.mjs      材料归一 → 摘要 + 页级大纲（含词表裁剪）
    build-deck.mjs     大纲/模型输出 → compact 课件（版式、画框、降级）
    design.mjs         模型逐页写合同 SVG → ppt-master 编译 → 原生对象注入
    native-objects.mjs 槽位 → 真表格 / 真图表载荷（上游 JSON-first 契约）
    pptx-inspect.mjs   编译产物的原生对象核验（包里数到几个真表格 / 真图表）
    native-deck.mjs    compact → 展开 → 原生 .pptx → 回读成可编辑完整文档
    ai-settings.mjs    网页配置：运行时解析 + data/ai-settings.json（0600）
    ai.mjs             OpenAI 兼容客户端（唯一持有密钥的地方）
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
| GET | `/health` | 能力面：模型、Python、转换器、仓库、**风格目录**、上限；**不含密钥** |
| GET | `/settings/ai` | 当前模型配置；只回 `baseUrl/model/keySet/source`，**不回密钥** |
| PUT | `/settings/ai` | 保存网页模型配置（`apiKey` 留空 = 沿用旧密钥） |
| DELETE | `/settings/ai` | 清除网页配置，回落到环境变量 / 未配置 |
| POST | `/settings/ai/test` | 用草稿值测试上游连通性 |
| POST | `/outlines` | 材料/主题 → **ppt-master 的规划产物**：摘要 + 可编辑大纲 + `design_spec.md` / `spec_lock.md` + 机器可读 `plan` |
| POST | `/decks` | 大纲 → **compact** 课件并入库；或直接存一份 `doc`（不经模型） |
| POST | `/decks/design` | 大纲（+`plan`）→ 模型逐页写版面 → ppt-master 编译 → **完整可编辑文档**（主线） |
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
  "style": "mbb-consulting|",              // 可选：ppt-master 的 style 工作区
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
  "planMeta": { "mode": "…", "readingMode": "…", "style": "…", "designStyle": "…", "communication": { … } }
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
  "style": "mbb-consulting|",            // 可选：ppt-master 的 style 工作区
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

**第 2 阶段怎么用上游。** 宿主先把 `design_spec.md` + `spec_lock.md` 落进一个**上游
项目目录**（同目录再有 `svg_output/`），然后逐页：

1. 调上游 `project_manager.py page-context <dir> P07 --pretty` 切出**结构化页 brief**
   （`global` = 沟通契约 / 色板 / 字体 / 画布 / 节奏，`page_context.brief_markdown`
   = 这一页要写什么）。模型写版面前的提示词 = **上游 brief** + **跨页锚点** +
   **宿主落地要求**（页型 / 数据槽位协议 / `data-pptx-page-role`）三段。
2. 模型写出合同 SVG，落到项目的 `svg_output/`。
3. 用**项目模式**跑上游检查器：`svg_quality_checker.py <dir> --stage page --page NN.svg`
   —— 只有项目模式才会找到同目录的 `spec_lock.md`，**色板 / 字体 / 字号与锁对齐这一整层
   检查才真正跑起来**（单文件模式跑不到）。没落 spec 时才退回旧的单文件检查。
4. 原生对象按规划期定好的 key 注入（`data-pptx-replace-with` + 上游 JSON-first 契约：
   `data-pptx-native-authority="json"` + 坐标齐全的 `<metadata type="application/json">`，
   表用 `ppt-master.semantic-table.v2`）。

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
    "download": "/api/v1/decks/dk_…/pptx"
  }
}
```

`inspected` 是**产物核验**：包里的原生对象自己数一遍（编译过了不等于原生对象落下
来了）。单页校验不过就把原因回喂重试一次，仍不过就剔除该页并写进 `warnings`，
不让整批失败。`POST /decks/design/stream` 是同一条链的 SSE 版本，事件有
`stage / page-start / page-invalid / page-native / page-ok / page-skipped /
page-error / done / error`。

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
| `WIZDECK_AI_TIMEOUT_MS` | `300000` | 单次模型调用超时 |
| `WIZDECK_AI_WEB_CONFIG` | 开 | 设 `0` 关闭网页配置，只认环境变量 |
| `WIZDECK_PYTHON` | — | 高保真路线用的解释器（要有 `python-pptx`） |
| `WIZDECK_API_TOKEN` | 空 | 设了就要求 `Authorization: Bearer …`（或 `X-WizDeck-Token`、cookie `wizdeck_token`） |
| `WIZDECK_CORS_ORIGINS` | 空 | 逗号分隔的白名单；空 = 不发 CORS（同源部署） |
| `WIZDECK_MAX_JSON_MB` | `96` | JSON 请求体上限 |
| `WIZDECK_MAX_PPTX_MB` | `256` | `.pptx` 上传上限 |
| `WIZDECK_MATERIAL_CHARS` | `40000` | 一次能喂进去的材料字数（超了截断并说明） |
| `WIZDECK_QUIET` | 空 | `1` = 不打每请求一行日志（错误日志仍然打） |

模型配置的优先级：

```
宿主注入的 provider  >  网页保存的配置  >  环境变量
```

网页配置写在 `WIZDECK_DATA_DIR/ai-settings.json`，按 `0600` 创建（Windows 上尽力
而为）。`GET /settings/ai` 只回 `baseUrl/model/keySet/source`，**永远不会回
apiKey**；页面也不把密钥写进 localStorage。把 `data/` 当成机密目录：不要提交、
不要随课件一起分享。部署在公网时请同时设置 `WIZDECK_API_TOKEN`，否则任何能访问
这个端口的人都能改模型配置。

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

**没有必须一起搬走的东西**：`core/` 不知道 Express、不知道前端、不知道你们
的数据库。
