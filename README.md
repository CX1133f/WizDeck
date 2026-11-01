# WizDeck

**输入材料，自动总结成稿；想改就改，导出是原生 PowerPoint。**

WizDeck 是一套前后端一体的演示引擎：

- **后端**（`server/`）持有模型密钥、把材料总结成大纲、把大纲写成课件、把课件
  导成**原生** `.pptx`。核心是框架无关的纯模块，可独立运行，也可挂进现有后端。
- **前端**（`slides/`）是编辑器 / 放映器 / 演讲者视图，编译成普通静态站点由后端
  托管。生成结果直接落进编辑器，表格页是真表格、图表页是真图表。
- **导出形态**仍是一个自包含的 `.wizdeck.html`：双击可用、断网可用、能当附件
  发出去。文件里是明文 JSON 文档，任何能读写文件的助手都能直接改它。

> 1.1 起**不再有「本地桥」**：原来的 `bridge/` 已并入 `server/`，前端与后端同源，
> 不再有端口探测、跨域与「桥没起」的提示。

---

## 版本

### V1.1.0

- **前后端架构**：新增 `server/`（零依赖 HTTP + 框架无关核心），移除 `bridge/`。
  前端改为后端托管的 SPA，同时保留 `.wizdeck.html` 单文件导出。
- **两阶段生成 + 原生回读**：材料 → **摘要 + 可编辑大纲** → **原生 `.pptx`** →
  可编辑稿。大纲是一份人能读、能改的东西，改一页标题比重新生成一份稿便宜得多；
  第 2 阶段先把内容写成真正的 PowerPoint，再读回编辑器，所以「屏幕上能改的」
  和「文件里有的」是同一组原生对象。
- **课件仓库**：生成的稿子落在服务端，首屏就是「我的课件」；⌘S 写回服务端，
  自动保存跟着编辑走。
- **模型可在网页里配置**：密钥只在保存时随同源 `PUT` 发给服务端，落在
  `data/ai-settings.json`，页面不写 localStorage；`GET /settings/ai` 只回
  `keySet`，永不回密钥。环境变量仍是部署方的默认值。
- **可嵌入**：`createApp()` 产出的就是一个 `(req, res)` 处理器，Express / Connect
  直接挂；只想用业务逻辑就连 HTTP 都不要，直接 `import server/core/*`。
- **回归 9 组**：新增「接口约定与边角」，其余 8 组全部改造成对真实后端执行。

### V1.0.0

- **首个正式版本**：新外壳（模型编辑器 / 放映器 / 演讲者视图）、PPTX 双向闭环与
  AI 生成工作台全部就位。
- **单文件交付**：构建产物是一个自包含的 `.wizdeck.html`。
- **真对象往返**：导入 `.pptx` 后表格 / 图表 / 公式落成可编辑元素，导出后仍是原生对象。
- **错误说人话**：上游额度用尽 / 密钥被拒 / 模型名不对 / 被限流，各给一句能照着做的话。
- **统一品牌**：蓝色 + 暖橙，SVG 标记单一事实源，About 与页脚版本号一致。

---

## 一、能力地图

| 你想要 | 走哪条路 | 需要什么 |
|---|---|---|
| 从材料/主题出稿 | `POST /api/v1/outlines` → `POST /api/v1/decks/native` | 一个模型（OpenAI 兼容）+ 转换器 |
| 打开 `.pptx` 继续改 | `POST /api/v1/imports/pptx` | 装好依赖（esbuild 随 vite 来） |
| 导出原生 `.pptx` | `POST /api/v1/exports/pptx` | 同上（真表格 / 真图表 / 真文本框） |
| 导出带**原生公式**的 `.pptx` | `POST /api/v1/exports/pptx-native` | Python + `python-pptx`（可选） |
| 导出单文件 `.wizdeck.html` | `POST /api/v1/exports/html` | 构建过单文件外壳 |
| 在我的系统里调这些能力 | `import server/core/*` | 什么都不用 |

两条 PPTX 导出路线**并存**，不是二选一：

- **零依赖路线**随时可用，产出真表格、真图表、真文本框，但公式落成文字（报告里
  会写 `formula-as-latex`，明说这件事）；
- **高保真路线**要服务端的 Python 编译器，多买到**原生公式**与 custGeom 路径。

---

## 二、快速开始

```bash
# 1. 装依赖（只装一次）
npm run install:app

# 2. 构建前端 + 单文件外壳
npm run build
#   → slides/dist-web/                 前端（后端托管）
#   → slides/dist-single/…wizdeck.html 单文件外壳（导出形态）

# 3. 起服务
npm start
#   → http://127.0.0.1:4177/
```

打开页面后点「配置模型」，填服务地址、模型名和 API Key 即可；密钥保存在服务端
`data/ai-settings.json`，页面不会留副本。也可以跳过网页配置，改用部署环境变量
（见 [server/README.md](server/README.md#4-配置)）：

```bash
export WIZDECK_AI_BASE_URL=https://api.openai.com/v1
export WIZDECK_AI_API_KEY=sk-...
export WIZDECK_AI_MODEL=gpt-4o-mini
```

工作台：左边填材料、点「生成大纲」、改一改、点「生成原生 PPT」；服务端会先写出
`.pptx`，再把同一份内容读回编辑器。右边的「我的课件」是服务端仓库里已有的稿子。

开发前端时另开一个终端 `npm run dev`（vite 把 `/api` 代理到后端，所以页面里
的代码在开发和线上完全一样）。

---

## 三、生成是怎么走的（两阶段 + 原生回读）

```
材料 / 主题 ─▶ ① 总结 + 大纲 ─▶（人改大纲）─▶ ② 写成每页内容 ─▶ 原生 .pptx ─▶ 回读
               摘要/关键结论/页型/要点          十种页型的字段与上限        真表格/真图表      可编辑稿
```

**为什么要分两步。** 长材料一步出稿时，模型会把注意力花在排版上，材料后半段被
丢掉，而用户看不到它到底理解了什么。把「理解」单独做成一步、结果摆出来让人改，
才是「自动总结」真正的用处。

**为什么中间要过一遍原生 PPT。** 用户最终要拿走的是一份 PowerPoint，而不是一段
只存在于浏览器里的 JSON。第 2 阶段把内容排好版、写成真正的 `.pptx`，再用同一个
转换器读回来；编辑器打开的就是文件里的东西，表格是 `TableElement`、图表是
`ChartElement`，导出时不会另长出一套版式。

- 第 1 阶段的产物是人能读的：整套标题、3–5 句摘要、关键结论、页级大纲。
- 第 2 阶段只负责「把已定稿的大纲写满」——页数、页型、每页要点都已确定，输出更稳。
- `POST /decks/native` 是首屏默认路线；`POST /decks` 仍保留 compact 输出，给想自己
  接渲染器的宿主用。
- 页型只有十种：`cover · section · bullets · two-col · cards · stats · table ·
  chart · quote · closing`。写错的会被裁掉并**在响应里说明**，不静默修。
- **数据页要有成分**：table 至少 3 列 3 行、chart 至少 3 个分类、stats 至少 2 个
  数字。达不到的不出表格/图表页——**降级成要点页，内容一行不丢**，并说明原因。
- 提示词同时约束模型：先规划再选页型、相邻两页不重样、材料里没有的数据不要硬造、
  没有依据的数字不要编。

表格页与图表页穿过这条链之后仍然是 `TableElement` / `ChartElement`：在浏览器里
可改，在 `.pptx` 里也是原生对象，不是图片。生成响应里的 `native` 会报出文件大小、
页数与转换报告；`GET /api/v1/decks/:id/pptx` 可以取回同一份稿子的原生文件。

---

## 四、PPTX 闭环

1. `.pptx` → `POST /api/v1/imports/pptx` → 可编辑文档
2. 在编辑器里改（表格、图表、形状、文字、**公式**都是可编辑元素）
3. 文档 → `POST /api/v1/exports/pptx` → 新的 `.pptx`
   （要原生公式就 `POST /api/v1/exports/pptx-native`）

转换报告（丢了什么、近似了什么）随响应返回，控制台可见。

### 公式是怎么过来的

PowerPoint 把方程存在 `mc:AlternateContent` 里：**Choice** 分支放可编辑的方程
（OMML 树），**Fallback** 分支放同一张方程的图片。按「永远取 Fallback」解析 mc
的转换器，会把方程悄悄变成图片。

所以导入器只在这一件事上破例：Choice 里确实有方程时，**Choice 赢**。OMML 被转成
LaTeX 落进文本框，由外壳自己的数学引擎排版——方程在编辑器里是可编辑的，而不是
一张图片。报告里会记一条 `formula-as-latex`：写回 `.pptx` 时它变成文字，要走
**原生公式**请用高保真那条路。

命令行同样可用：

```bash
node convert/cli.mjs deck.pptx --shell slides/dist-single/WizDeck.wizdeck.html -o deck.wizdeck.html
node convert/cli.mjs deck.wizdeck.html --to pptx -o deck.pptx
```

---

## 五、目录结构

```
server/        后端：零依赖 HTTP + 框架无关核心（见 server/README.md）
  core/        生成、总结、PPTX 读写、高保真编译、仓库（纯模块）
  api/         HTTP 适配层：只做校验与响应形状
  http/        路由、请求体、响应、静态托管
  py/          ppt-master 的两个 Python 入口
slides/        前端（编辑器 / 放映器 / 演讲者视图 / morph 动画）
  src/         约 60 个模块
  dist-web/    SPA 产物（后端托管）
  dist-single/ 单文件外壳（导出形态）
kernel/        跨应用共享运行时（保存 / autosave / CRDT 协同 / 动画 / 图表 / 净化器 / ZIP）
convert/       PPTX 转换器（读 + 写），零依赖 TypeScript，前后端与 CLI 共用
vendor/        vendored ppt-master（Python 编译器，MIT）
scripts/       构建脚本 + 9 组验收
docs/          本项目文档；upstream-bento/ 与 upstream-wizdeck/ 是上游原始文档
legacy/        退役的旧 DOM 编辑器（见下）
```

### 旧 DOM 编辑器去哪了

`legacy/` 里是**上一代引擎**：它在 sandboxed iframe 里直接操作 DOM 再序列化回
HTML，和现在的「模型编辑器」（JSON 模型 → 渲染）是**互斥的两套架构**，不能共存
于同一份文档格式。

它那套「主题 → 原生 PPTX」的工作台已经被新引擎的第一屏取代。入口摘掉了，文件
还留着——`legacy/WizDeck-PPT.html` 与 `legacy/build` 仍是宿主（师小智）那套
postMessage 协议的实现，另有若干能力（元素库、动画）等着**按需移植**。

它自己的 8 套回归（`legacy/tools/`）**不再进 `npm test`**：那套引擎已退役，跑它
只会让主链变慢。要跑就手动 `node legacy/tools/<name>.mjs`。

---

## 六、品牌与格式标识

| | 值 |
|---|---|
| 文档格式 | `wizdeck/slides` |
| 文件扩展名 | `.wizdeck.html` |
| 文档块 | `<script type="application/wizdeck+json" id="wizdeck-doc">` |
| 全局 API | `window.wizdeck`（`window.bento` 保留为**同一对象**的别名） |

外壳 API 里与本轮相关的一个口：`exportSvgs()` —— 把课件量成 ppt-master 合同 SVG
的页面数组（`{index, name, svg}` + `warnings`）。它既给高保真导出用，也给助手用。

旧标识 `bento/slides` **不再被写出**；但作为**内嵌文档**被识别时会照常处理。

### 调色板：与 TeacherWiz 的设计令牌逐值一致

WizDeck 的界面色**不是自己的一套**，而是 `TeacherWiz/frontend/src/styles/tokens.css`
里的同一批值。理由是产品形态：课件在这里生成、挂回宿主里给学生看，两个蓝差一个
色阶，同屏就露馅。`scripts/test-brand.mjs` 把那批令牌抄成期望值逐条断言（116 条），
改任何一边没跟另一边就红。

| 角色 | WizDeck token | TeacherWiz token | 值 |
|---|---|---|---|
| 主蓝 | `--accent` | `--brand-500` | `#2F80ED` |
| 实底蓝（白字 AA） | `--accent-solid` | `--brand-600` | `#2470cf` |
| 深蓝文字 | `--accent-ink` | `--brand-700` | `#1c5bab` |
| 亮蓝/引导线 | `--blue` | `--brand-400` | `#4C8FF0` |
| 浅蓝底 | `--accent-050` | `--brand-050` | `#EAF2FD` |
| 暖橙 | `--warm` | `--warm-500` | `#F2994A` |
| 页面底 | `--chrome` | `--bg-page` | `#F1F5FB` |
| 正文 | `--ink` | `--text-1` | `#1E293B` |
| 次级 | `--ink-2` | `--text-2` | `#5A6B82` |

界面语言也跟着宿主走：起始屏是**极光底 + 玻璃面板**（`--aurora` / `--glass`），
字体栈是宿主那条中文族在前的 `--font-sans`，表格表头是宿主的「浅蓝底 + 深蓝字」
（`--brand-050` / `--brand-700`），不再是深墨底白字。

生成课件用的三套主题也取自同一批颜色：

| 预设 | 底色 | 主色 | 文字 | 用在哪 |
|---|---|---|---|---|
| `brand` 品牌蓝白 | `#FFFFFF` | `#2F80ED` | `#1E293B` | 默认，白底蓝饰，投影最稳 |
| `aurora` 极光浅蓝 | `#EAF2FD` | `#1c5bab` | `#1E293B` | 页数多、想要一点底色时 |
| `night` 深夜讲堂 | `#16273E` | `#8AB4F0` | `#EAF2FD` | 阶梯教室/暗环境 |

每套的正文、次级、主色在各自底上的对比度都在品牌测试里算过（全部 ≥ 4.5:1；
浅蓝底那次把次要从 `#5A6B82` 压到 `#55657C`，因为原值只有 4.4:1）。

### 品牌资产

`brand/` 是品牌资产的**唯一源**：

| 资产 | 用途 |
|---|---|
| `wizdeck-logo.png` 1160×815 | 母版，透明底（无边框、无白底板） |
| `wizdeck-logo.webp` 320×225 | 应用内嵌：About 面板 64px、启动闪屏 104px |
| `wizdeck-mark.svg` / `wizdeck-icon.svg` | 扁平简化小标：顶栏 24px、启动屏 26px、favicon 32px |

两个消费者互相不能 import：运行时读 `slides/src/brand.ts`，而静态页的 favicon 与
闪屏住在 `slides/index.html`（外壳包解析前就得画出来）。所以由**脚本搬运、由测试
逐字断言**：

```bash
node scripts/sync-brand-assets.mjs          # 把 brand/ 注入 brand.ts + index.html
node scripts/sync-brand-assets.mjs --check  # 只校验不写（CI 用）
node scripts/test-brand.mjs                 # 53 条：单一事实源 / 色板 / 对比度 / 旧色零残留
```

改 logo 的流程：换 `brand/` 的资产 → `sync-brand-assets.mjs` → `test-brand.mjs` → `npm run build`。

母版是从**原图重建**的（去掉白底与外框，色彩收敛到品牌蓝 #2F80ED + 暖橙 #F2994A），
构建器与像素核验器随仓：

```bash
python scripts/build-brand-logo.py --src <原图>   # 重建 brand/ 里的全部位图资产
python scripts/verify-brand-logo.py               # 逐像素核验
```

---

## 七、配置与外部端点

**服务端默认不联系任何外部服务，除非你配了模型。** 更新通道、语言包通道、协同
中继、站点地址全是**构建期配置**，默认全关：

```bash
WIZDECK_MANIFEST_URL=https://updates.example.com/wizdeck/manifest.json \
WIZDECK_SYNC_HOST=wss://sync.example.com \
npm run build
```

| 变量 | 作用 | 不设置时 |
|---|---|---|
| `WIZDECK_AI_BASE_URL` / `_API_KEY` / `_MODEL` | 模型上游（OpenAI 兼容） | 生成入口说明缺哪一项 |
| `WIZDECK_PYTHON` | 高保真导出用的解释器 | 少「原生公式」这一条，其余照常 |
| `WIZDECK_API_TOKEN` | 要求 Bearer 令牌 | 不鉴权（只监听本机） |
| `WIZDECK_DATA_DIR` | 课件仓库 | `<repo>/data` |
| `WIZDECK_MANIFEST_URL` | 签名发布清单（自更新） | 不检查更新 |
| `WIZDECK_PACK_CHANNEL` | 语言包通道 | 只用内置的 9 种语言 |
| `WIZDECK_SYNC_HOST` | 协同中继 | 实时协作不可用（会明确提示） |
| `WIZDECK_SCHEMA_URL` | 文档 schema 地址 | 用 URN 标识 |
| `WIZDECK_SITE_BASE` | 站点根地址 | 不显示帮助/站点链接 |

服务端的完整配置表在 **[server/README.md](server/README.md)**。

为什么端点必须可配：上游把发布清单写死在 `bento.page`。只做品牌替换的话，WizDeck
会去**别人的域名**要一份**签名的发布清单**——唯一挡住它的只有签名密钥。这种事
该配置，不该假设。

---

## 八、测试

```bash
npm test                   # 全部 9 组
npm run test:server        # 接口约定与边角（404/405/413/415、令牌、CORS、分页）
npm run test:shell         # 前端与外壳冒烟（SPA 托管 / ?deck= / file:// 双击）
npm run test:brand         # 品牌（单一事实源 / 色板 / 对比度 / 旧色残留）
npm run test:pptx          # PPTX 往返（原生表格 / 图表 / 文本框）
npm run test:formula       # 公式导入（OMML 没被降级成图片）
npm run test:hifidelity    # 高保真导出（合同 SVG → 原生公式；没有 Python 时跳过）
npm run test:generate      # 两阶段生成（假上游 + 词表裁剪 + 降级 + CRUD）
npm run test:generate-ui   # 真点一次「材料 → 大纲 → 课件」（无头 Chrome）
```

| | 验什么 |
|---|---|
| `scripts/test-server-api.mjs` | 接口形状与边角：状态码、错误体、令牌、CORS、静态回退、仓库分页 |
| `scripts/test-shell-boot.mjs` | 单文件自包含 + SPA 由后端托管 + `?deck=` 打开 + `file://` 双击 |
| `scripts/test-brand.mjs` | 标记单一事实源、品牌色板、WCAG 对比度、旧品牌色零残留 |
| `scripts/test-server-pptx.mjs` | 导出物里逐项核对原生表格 / 图表 / 文本框；再导入回来页数一致 |
| `scripts/test-formula-import.mjs` | 方程没被降级成图片、LaTeX 落对了位置、外壳里真的画出了 MathML |
| `scripts/test-hifidelity-export.mjs` | 合同 SVG 的语义标记齐不齐，编译出的 `.pptx` 里有没有原生表格 / 公式 / 图表 |
| `scripts/test-generate.mjs` | 两阶段接口：摘要、大纲裁剪、真表格/真图表、降级、CRUD、错误分类 |
| `scripts/test-generate-ui.mjs` | 真点一次：输入材料 → 改大纲 → 成稿进编辑器 → 服务端真有这份课件 |

每套都**自己起服务、自己造素材**（后端、假上游、PPTX 素材都由测试拉起来），
不留「要先在后台跑着点什么」的隐式依赖。

---

## 九、上游与许可证

本项目由三部分组成：

- **Bento**（MIT，© 2026 The Bento authors）—— `slides/` `kernel/` `convert/` `scripts/` 的基础。
  MIT 要求副本保留原始版权声明，所以**每个源文件里都保留着上游的署名**。
- **ppt-master**（MIT，© 2025-2026 Hugo He）—— `vendor/` 里的 Python 编译器。
- **WizDeck**（MIT）—— 本项目自己的改动：品牌化、端点配置、PPTX 导入侧的表格/图表、
  Windows 构建修复、**前后端架构与两阶段生成**。

完整许可证见 `LICENSE`，第三方声明见 `THIRD_PARTY_NOTICES.md`，逐项改动见
`NOTICE-WIZDECK.md`。
