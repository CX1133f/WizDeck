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

## 产品定义

**WizDeck 由两部分组成：**

- **以 ppt-master 为核心的 PPT 生成器** —— 材料进来，模型逐页写版面，引擎把数据页
  换成真表格 / 真图表，编译器产出**原生** `.pptx`。
- **以 bento 为核心的编辑器** —— 打开就是一块可以拖、可以改、可以放映的画布，
  导出的是原生 PowerPoint，不是截图。

**它不只是一个「集 AI 内容生成、幻灯片创作、在线编辑和演示导出于一体的统一工作台」。**
那句话描述的是**功能清单**；产品真正要回答的是**这两半怎么待在一起**。答案是：
**同一份文档、同一块画布、同一个工作台** —— 生成不是另一个页面里的另一件事，
生成出来的稿子直接躺在你正在编辑的那块画布上。

### 四个核心区域

| 区域 | 装什么 |
|---|---|
| **顶部导航栏** | 品牌 Logo、项目名称、撤销重做、编辑工具、自动保存、保存与帮助 |
| **左侧 AI 创作面板** | 一段流程：材料 → 大纲（可改）→ 成稿简报 |
| **中间编辑区域** | 页面缩略图、PPT 画布、页面切换、右下角的演示与缩放 |
| **右侧属性面板** | 页面属性、图层管理、主题配色、字体、背景与页面效果 |

### 关键交互

左栏是一根竖栏、一个面板，**没有模式切换** —— 它走的是一段流程：

- **材料** —— 上传材料（Word / PDF / PPT / TXT）或直接粘贴，给主题、受众、页数与
  风格，然后生成大纲。
- **大纲** —— 分成几张卡：**页面摘要**（可改，它会被用来写每一页）、**关键结论**、
  **AI 规划建议**（可折叠，徽标写明由哪个模型生成）；下面是**页面结构** —— 每一页
  一张卡（页型线稿、序号、标题、页型下拉、演讲备注、页面内容、一条「怎么写这一页」
  的小贴士），能加页、删页、上下移。底部常驻「重新生成大纲」与「确认大纲并生成 PPT」。
- **成稿** —— 生成完就地给出简报：页数、字数、预计讲述时长、用的哪个模型、有什么要
  留意的事。

**生成完不跳走**：成稿落在中间的画布上，左栏就地给出成稿简报，用户接着改页面。
页面的清单在中间的缩略图列里（右键可以隐藏某一页）。中间没有第二个页面，也没有
「保存后再打开」这一步。

### 创作流程

1. **新建项目** —— 输入主题、上传 Word / PDF / TXT / PPT 等材料，或直接粘贴文本。
2. **AI 分析与大纲生成** —— 智能提取材料内容，生成课程结构、章节标题和每页内容。
3. **大纲确认** —— 修改标题、编辑内容、增加页面、删除页面、调整顺序。
4. **PPT 生成与在线编辑** —— 根据大纲生成幻灯片，进入同一工作台的画布编辑模式。
5. **演示与导出** —— 全屏放映（按钮在画布右下角、缩放条旁边）、保存项目、从「保存」下拉菜单导出 PowerPoint、PDF、单文件网页与图片。

---

## 版本

### V1.2.1

- **整条链 1:1 还原上游**：不再「照着上游的格式再写一遍」，而是**直接跑上游那几条命令**
  （init → scaffold → validate → 逐页检查 → 拆讲稿 → finalize → 终检 → svg_to_pptx）；
  上游的角色文档原文（`executor-base` / `shared-standards` / `semantic-svg` / `modes` /
  `visual-styles`）进提示词，版式判断不再只靠压缩版硬边界。
- **工作台重排为四区**：顶栏 / 左栏（材料 → 大纲 → 成稿简报，**一段流程、没有模式切换**）/
  中间（缩略图 + 画布）/ 右栏（属性 · 图层 · 主题）。成稿直接落在正在编辑的那块画布上，
  不再跳页；生成完就地给出简报（页数、字数、预计讲述时长、用的哪个模型）。
- **第 2 阶段逐页并发**：每页一次模型调用（实测 100~300 秒）不再串行排队，默认 **3 页
  同时画**（`WIZDECK_DESIGN_CONCURRENCY`）—— 真模型实测 6 页 **2241 秒 → 1308 秒（1.71×）**，
  逐页耗时几乎不变（这个上游端点扛得住 3 路并发）。
- **并发之后一致性不靠串行**：改用**全篇锚点**（每页拿到同一份配色分工与字号阶梯），
  不再传「上一页用了什么」—— 那条链在并发下不存在，而且会把漂移一路传下去。
  产物顺序仍按大纲，跑偏的页会被查出来并写进 warnings。
- **第 1 阶段默认不让模型先想**：规划这一步三分之二的时间花在「想」上。真模型实测 9 页
  大纲 **147.5 秒 → 37.5 秒（3.9×）**，页型、节奏、听众变化、页间关系逐项一致。
  「要不要先想」是可按配置或**按请求**指定的旋钮，端点不认这个参数就自动摘掉字段重问；
  第一轮没过校验会自动升级成「想得深」再问一次。**第 2 阶段别关** —— 实测关掉后版面
  几何大面积越界，页会被跳过。
- **越界不再白烧一遍**：提示词里的字号不再让模型自算（去掉「1.8~2.6 倍」这条越界规则，
  改成逐档写明用途）；数据区占位框的颜色取自契约色板。少一整轮重做，一次 ≈300 秒。
- **图标 / 配图 / 旁白接回上游**：图标用上游那几套风格库里的**真实文件名**；配图是规划期
  定 §VIII、执行期引用；旁白走独立 stage（`notes` → mp3 + srt → 注入 PPTX 的时长与自动
  翻页）。三样以前都被压掉了 —— 页面只剩文字与方块。
- **材料抽取与品牌预设**：Word / PDF / PPT / TXT 上传后由服务端抽成纯文本（零依赖）；
  品牌库补上三层分工里最上面那层 —— brand（身份：颜色 / 字体 / Logo / 语气 / 图标家族）、
  style（方法）、deck（这一稿）。
- **掉了一页不会拖垮整稿，报错也分级说人话**：roster 重排时**产物文件一起重新编号**
  （只改 §IX 的话，上游终检判「no SVG for Slide 02」，导出闸门关死，整稿掉回宿主编译器、
  还原度全丢）；上游 schema 的条件字段形状不再让整条规划 500；界面上的 `network error`
  换成「连接断了 / 服务没起来 / 服务还开着旧版本」三句人话。**回归 23 组**。

### V1.2.0

- **整条链交给 ppt-master**：第 1 阶段换成上游的 **Strategist**（沟通契约六问 + 阅读
  模式 + 五种叙事模式 + 页面 roster + 每页节奏），产出上游语法的 `design_spec.md` 与
  `spec_lock.md`；第 2 阶段用上游的 `page-context` 切页 brief、用**项目模式**跑上游
  检查器。分工仍是「模型写版面、引擎保原生性」。
- **规划产物可被上游校验**：产物按上游自己的 JSON schema 判定（读它的 schema 文件，
  不写镜像规则），并额外跑上游的 `project_manager.py validate`（退出码 0）——
  沟通追溯、章节顺序、锁与 spec 的一致性都在上游那把尺子下。
- **每页都有理由**：每页带 `Audience move`（听众看前看后的变化）、`Relationships`
  （页内语义关系）与节奏标签（anchor / dense / breathing）——「为什么排成这样」看得见。
- **人改完大纲，spec 不会过期**：第 2 阶段以人改过的版本为准重渲染两份 spec 并复校，
  模型的页提示同时带着上游 brief 与宿主的权威内容（页序 / 标题 / 要点）。
- **原生对象对齐上游契约**：key 在规划期就定好（`Native-ready` 映射），数值列右对齐，
  表头底色与字色写进载荷；数据撑不起的页降级成要点页并说明，内容一行不丢。
- **一条主线**：生成走 ppt-master（模型逐页写版面 → 引擎注入原生对象 → 编译器出
  原生 PPT → 回读进 Bento 编辑器）；模板路线降级为「服务端没有 Python 编译器」时的兜底。
- **风格目录**：接上 ppt-master 的全套 **14 套 style 工作区**（论证方法 + 视觉默认值），
  生成前可挑，**并且风格从大纲阶段就参与**（它决定的不只是「怎么画」，还有「怎么讲」）；
  自带色板的风格用它自己的色板，没有的沿用品牌配色。
- **原件与导出**：生成时那份 ppt-master 编译出来的 `.pptx` 原样存下来，没改过就原样
  发出（响应头标明 `ppt-master`）；编辑器里「导出为 PowerPoint」也优先走 ppt-master
  （原生公式），没有 Python 才回落零依赖写入器。
- **回归 13 组**：新增「主线（ppt-master 生成原生 PPT + 风格 + 原生对象）」与
  「规划阶段（Strategist → design_spec / spec_lock）」。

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
| 从材料/主题出稿 | `POST /api/v1/outlines` → `POST /api/v1/decks/design` | 一个模型（OpenAI 兼容）+ Python 编译器 + 转换器 |
| 把上传的文件读成材料 | `POST /api/v1/materials/extract` | 什么都不用（Word / PDF / PPT / TXT 的纯文本抽取） |
| 同上但要流式看进度 | `POST /api/v1/decks/design/stream` | 同上（SSE 逐页推事件） |
| 规划要几分钟，想看着它动 | `POST /api/v1/outlines/stream` | 同上（SSE 推「已收到多少字 / 模型在思考」） |
| 没有 Python 时的兜底 | `POST /api/v1/decks/native` | 一个模型 + 转换器 |
| 挑一套 ppt-master 风格 | 请求里带 `style: "mbb-consulting"` | 同上；`GET /api/v1/health` 列出全部 14 套 |
| 拿到规划产物本身 | `POST /api/v1/outlines` 的 `spec` / `plan` | 同上；`spec` 是上游语法的 `design_spec.md` + `spec_lock.md` |
| 打开 `.pptx` 继续改 | `POST /api/v1/imports/pptx` | 装好依赖（esbuild 随 vite 来） |
| 导出原生 `.pptx` | `POST /api/v1/exports/pptx` | 同上（真表格 / 真图表 / 真文本框） |
| 导出带**原生公式**的 `.pptx` | `POST /api/v1/exports/pptx-native` | Python + `python-pptx`（可选） |
| 导出单文件 `.wizdeck.html` | `POST /api/v1/exports/html` | 构建过单文件外壳 |
| 在我的系统里调这些能力 | `import server/core/*` | 什么都不用 |

**两条 PPTX 导出路线并存**，不是二选一：

- **零依赖路线**随时可用，产出真表格、真图表、真文本框，但公式落成文字（报告里
  会写 `formula-as-latex`，明说这件事）；
- **高保真路线**要服务端的 Python 编译器，多买到**原生公式**与 custGeom 路径。

**生成也分两条**，但优先级是明确的：主线是 ppt-master（模型写版面 + 引擎保证
原生性），模板路线（`/decks/native`）只在服务端**没有 Python 编译器**时兜底 ——
界面会直接说明当前走的是哪条、少了什么。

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

开发时改服务端代码用守护模式，它会先让在途请求做完再换新进程（规划这类长请求
要跑好几分钟，重启不能把它掐断）：

```bash
npm run dev:server
```

打开页面后点「配置模型」，填服务地址、模型名和 API Key 即可；密钥保存在服务端
`data/ai-settings.json`，页面不会留副本。也可以跳过网页配置，改用部署环境变量
（见 [server/README.md](server/README.md#4-配置)）：

```bash
export WIZDECK_AI_BASE_URL=https://api.openai.com/v1
export WIZDECK_AI_API_KEY=sk-...
export WIZDECK_AI_MODEL=gpt-4o-mini
```

工作台：左栏填材料、点「生成大纲」、改一改、点「生成 PPT」；服务端会先写出
`.pptx`，再把同一份内容读回编辑器。左栏底部的「我的课件」是服务端仓库里已有的稿子。

开发前端时另开一个终端 `npm run dev`（vite 把 `/api` 代理到后端，所以页面里
的代码在开发和线上完全一样）。

---

## 三、生成是怎么走的（整条链交给 ppt-master）

```
材料 / 主题 ─▶ ① 规划（ppt-master 的 Strategist）─▶（人改大纲）─▶ ② 模型逐页写版面 ─▶ 原生 .pptx ─▶ 回读
                沟通契约 / 叙事模式 / 阅读模式            合同 SVG + 数据页槽位        真表格/真图表      可编辑稿
                + design_spec.md / spec_lock.md
                + 页面 roster：页型 / 要点 / 数据 / 节奏 / 每页的理由
```

**整条链都在 ppt-master 的方法里。** 第 1 阶段不再用宿主自己那套「摘要 + 十页型
大纲」提示词：模型按上游 Strategist 的方法产出**沟通契约**（这份稿子要达成什么、
给谁看、希望听众看完发生什么变化）、**叙事模式**（`pyramid` / `narrative` /
`instructional` / `showcase` / `briefing`）、**阅读模式**、以及**页面 roster**
（每页的页型、要点、数据、节奏标签，和「听众看前看后的变化」）。宿主把这份计划
渲染成上游语法的两份 Markdown —— `design_spec.md` 与 `spec_lock.md` —— 再**按上游
自己的 JSON schema 判定**（读它的 schema 文件，不写镜像规则）；Python 在时额外跑
一遍上游的 `project_manager.py validate`（退出码 0）。交给人的那份可编辑大纲，是
§IX roster 的机器可读投影。

**为什么要分两步。** 长材料一步出稿时，模型会把注意力花在排版上，材料后半段被
丢掉，而用户看不到它到底理解了什么。把「理解」单独做成一步、结果摆出来让人改，
才是「自动总结」真正的用处。

**第 1 阶段可能要走好几分钟，所以它也有流式。** 带 thinking 的推理模型光是「想」就三四分钟
（开着 thinking 时实测 5 页 127 秒、9 页超过 180 秒；默认关掉思考后是 30~40 秒），
这一步因此有**独立的预算**
（`WIZDECK_AI_OUTLINE_TIMEOUT_MS`，默认 10 分钟），不跟普通调用挤在一起。界面上不能
只剩一个不动的按钮，所以 `POST /api/v1/outlines/stream` 会边规划边推进度：已收到多少
字、模型想了多少字 —— 看得见它在动，才知道它是卡住了还是在干活。

**「要不要先想」是一个旋钮，两个阶段方向相反。** 带 thinking 的推理模型，规划这一步
三分之二的时间花在「想」上：实测 9 页大纲**思考开 107.9 秒、思考关 35.0 秒（3.1 倍）**；
在用户自己那个模型上更明显（**147.5 秒 → 37.5 秒，3.9 倍**）。两版的页型种类、每页
节奏、听众变化、页间关系完全一样，输出 token 从 6939 降到 1955。所以第 1 阶段
**默认关思考**。

第 2 阶段（逐页画版面）正好相反：那是照着合同执行，关掉思考后模型的自检变弱，
版面几何大量越界 —— 实测 3 页里 2 页被打回跳过，整稿编译失败。**那一段默认别关。**

保险：第 1 阶段**快路径先走**，第一轮没过校验就**自动升级成「想得深」再问一次**，
难搞的材料不会因为默认关思考而变成死路。显式要 `auto` / `on` 的，两轮都不改。
两个旋钮既能按配置（`WIZDECK_AI_THINKING_OUTLINE` / `WIZDECK_AI_THINKING_DESIGN`）
设，也能**按请求**用 `thinking` 单独指定（不用改配置、不用重启服务）。
端点不认这个参数时会自动摘掉字段重问 —— 它是**优化**，不是要求：最坏情况只是慢。

**人改完大纲，spec 不会过期。** 第 2 阶段把 `plan` 与（人改过的）`outline` 一起
送回来，服务端**以人的版本为准**重渲染 `design_spec.md` / `spec_lock.md` 并复校
（不过就报 422，不硬上）—— 上游那道「Gate 1 再确认」在宿主里落成了代码，spec 不
会和人看到的页对不上。

**每页的提示词是三段。** ① **上游的页 brief**（`page-context` 从 §IX 与锁里切出来
的：这页要讲什么、听众要有什么变化、本页节奏）；② **宿主的权威内容**（页序 / 页标题
/ 核心信息 / 要点，以人改过的大纲为准 —— 上游 brief 是投影，人改的那份才是准的；没有
Python 拿不到 brief 时，它更是模型唯一拿得到的内容）；③ **宿主的落地要求**（页型 /
数据槽位协议 / `data-pptx-page-role`）。上游管「这页讲什么」，宿主管「这页怎么落地」。

**第 2 阶段是逐页并发画的。** 这一步每页一次模型调用，实测 100~300 秒；串行画 9 页
就是二十几分钟。各页之间其实**没有依赖**（各自读同一份执行锁、各自写自己的文件、各自
跑自己的逐页检查），所以默认 **3 页同时画**（`WIZDECK_DESIGN_CONCURRENCY`）：墙钟按
轮数下降。

实测（同一模型、同一主题、同样 6 页、真模型跑完整条链）：**串行 2241 秒 → 并发 3 页
1308 秒，1.71 倍，省 41.6% 的墙钟**。两次都是 6 页全出、上游终检 0 错误。并发的
代价是**没有**：逐页耗时几乎不变（第 1 页串行 379 秒 / 并发 366 秒，第 2 页 275 / 278），
说明这个上游端点扛得住 3 路并发。剩下的差距不在并发档位，而在**单页的抖动** ——
并发那次有一页花了 1294 秒，它一个人就把整稿的墙钟拉住了（理论上限 2217÷3 ≈ 739 秒）。

并发之后跨页一致性**不再靠串行**：原来是把「上一页实际用了哪些颜色字号」告诉下一
页，那条链在并发下不存在了（第 N 页可能在第 N-1 页画完之前就动笔）。现在每一页拿到
**同一份全篇锚点** —— 契约里的语义角色分工与字号阶梯。这比链式更稳：链式会把第一页
的漂移一路传下去，锚点是每页各自对齐同一份真值，漂移没有传播路径。少数页跑偏会被
查出来并写进 warnings，不会默默放过去。产物顺序仍按大纲（并发下完成顺序 ≠ 页序）。

**提示词里不许出现「越界的数字」。** 宿主自己写进提示词的示例值，模型会照抄 —— 原先那条
「标题取正文的 1.8~2.6 倍」就是这种：正文 20px 时它推出来的是 36~52px，而字号阶梯是
20/30/46/80/220，一个都对不上。模型照这条规则做，写出的中间值必然越界，于是那一页被
打回重做一次（一次真实调用 ≈300 秒）。现在只给「哪一档干什么」，模型照抄即可。

**为什么第 2 阶段也交给 ppt-master。** 用户最终要拿走的是一份 PowerPoint，而不是一段
只存在于浏览器里的 JSON。第 2 阶段让模型逐页写**合同 SVG**（绝对坐标、可编辑的
文字与形状），再由 ppt-master 的编译器产出真正的 `.pptx`，最后用同一个转换器
读回来：编辑器打开的就是文件里的东西，表格是 `TableElement`、图表是
`ChartElement`，导出时不会另长出一套版式。

**分工：模型决定版面，引擎保证原生性。** 模型只画版面（数据区放哪、多大、周围配
什么文字）；数据在第 1 阶段就随大纲一起给出，引擎据此把数据区换成 **PowerPoint 的
真表格 / 真图表**（`data-pptx-replace-with` + JSON 载荷），编译后包里真的有
`<a:tbl>` 与图表部件（含可编辑的内嵌工作簿）。模型不写 JSON 载荷 —— 载荷缺字段
会被编译器直接拒，那不是它该操心的。**颜色与字号由宿主分配**：模型不选 HEX、不选
字号，它只给内容、叙事与版面措辞。

**风格。** 生成前可以挑一套 ppt-master 的 **style 工作区**（14 套）：它不是模板，
而是一套**沟通方法 + 视觉默认值**（论证怎么走、页面角色词汇、构图 / 密度 / 装饰 /
颜色分工 / 字体性格）。风格**从第 1 阶段就参与** —— 它决定的不只是「怎么画」，还有
「怎么讲」；方法层进规划提示词，色板进 `spec_lock`（自带色板的用它自己的，
没有的沿用品牌配色）。**全篇一致**是硬要求 —— 之前没有这一层，每页各自发挥，
观感就随机。

- 页型只有十种：`cover · section · bullets · two-col · cards · stats · table ·
  chart · quote · closing`。写错的会被裁掉并**在响应里说明**，不静默修。
  （上游另有一套页面角色词表 `cover|toc|section|content|ending`，由宿主的页型映射
  过去，写在每页 SVG 根节点的 `data-pptx-page-role` 上。）
- **数据页要有成分**：table 至少 3 列 3 行、chart 至少 3 个分类、stats 至少 2 个
  数字。达不到的不出表格/图表页——**降级成要点页，内容一行不丢**，并说明原因。
- 提示词同时约束模型：先规划再选页型、相邻两页不重样、材料里没有的数据不要硬造、
  没有依据的数字不要编。

生成响应里的 `designed` 会报出**产物核验**：包里数到几个真表格、几个真图表、
几个真公式；`nativeObjects` 列出这一稿里真正变成原生对象的那些。`GET /api/v1/decks/:id/pptx`
取回这份稿子的原生文件。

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
  core/        生成、总结、规划（Strategist）、PPTX 读写、高保真编译、仓库（纯模块）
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
scripts/       构建脚本 + 19 组验收
docs/          上游原始文档（upstream-bento/ 与 upstream-wizdeck/）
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

界面语言也跟着宿主走：左栏的「AI 创作」是**极光底 + 玻璃面板**（`--aurora` / `--glass`），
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
| `WIZDECK_AI_OUTLINE_TIMEOUT_MS` | 第 1 阶段（规划）的预算 | 10 分钟；带 thinking 的推理模型光「想」就三四分钟，压到三分钟会让「生成大纲」变成掷硬币 |
| `WIZDECK_DESIGN_CONCURRENCY` | 第 2 阶段（逐页写版面）同时画几页 | 3；再高会让同一个上游端点排队甚至限流（限流会触发重试，反而更慢） |
| `WIZDECK_AI_THINKING_OUTLINE` | 第 1 阶段（规划）要不要让模型先想：`on` / `off` / `auto` | `off`（实测快 2.4~3.9 倍，产出结构一致；第一轮没过校验会自动升级成「想得深」再问一次）。每个请求也可以用 `thinking` 单独覆盖 |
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
npm test                   # 全部 23 组
npm run test:server        # 接口约定与边角（404/405/413/415、令牌、CORS、分页）
npm run test:shell         # 前端与外壳冒烟（SPA 托管 / ?deck= / file:// 双击）
npm run test:brand         # 品牌（单一事实源 / 色板 / 对比度 / 旧色残留）
npm run test:pptx          # PPTX 往返（原生表格 / 图表 / 文本框）
npm run test:formula       # 公式导入（OMML 没被降级成图片）
npm run test:hifidelity    # 高保真导出（合同 SVG → 原生公式；没有 Python 时跳过）
npm run test:generate      # 两阶段生成（假上游 + 词表裁剪 + 降级 + CRUD）
npm run test:generate-ui   # 真点一次「材料 → 大纲 → 课件」（无头 Chrome）
npm run test:design-route  # 主线：风格 + 原生对象 + ppt-master 编译 + 原件下载
npm run test:strategist    # 规划阶段：Strategist → design_spec / spec_lock（过上游校验）
node scripts/test-workbench-layout.mjs   # 工作台布局（四区 / 两个模式 / 三个标签 / 顶栏顺序）
node scripts/test-material-extract.mjs   # 材料抽取（Word / PDF / PPT / TXT → 纯文本）
node scripts/test-ai-transport.mjs        # 上游网络层（流式绕开 300 秒上限 + 网络错误说人话）
node scripts/test-design-concurrency.mjs  # 逐页并发（并发真发生 + 产物不乱序 + 跨页锚点 + 熔断）
node scripts/test-thinking.mjs           # 「要不要先想」：开关真的发到上游 / 端点不认就摘字段重问 / JSON 写坏重试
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
| `scripts/test-design-route.mjs` | 主线：14 套风格进提示词、数据页出**真表格真图表**、原件下载、改过后的降级 |
| `scripts/test-strategist.mjs` | 规划阶段：沟通契约 / 叙事模式 / roster、两份 spec 是上游语法、**过上游 `project_manager.py validate`**、页 brief 来自上游 `page-context` |
| `scripts/test-workbench-layout.mjs` | 工作台：四区的顺序与宽度、左栏两个模式、右栏三个标签、顶栏控件顺序、窄窗口不塌、手机档 ⋯ 菜单里的二级下拉不叠字 |
| `scripts/test-material-extract.mjs` | 材料抽取：docx / pptx / pdf / txt 的纯文本、坏文件与体积上限的诚实报错 |
| `scripts/test-ai-transport.mjs` | 上游网络层：请求确实走流式（绕开 Node 内置 fetch 的 300 秒上限）、不认 stream 会退回非流式、网络错误翻成人话、整稿死在「没调到模型」上时说的是这一件事 |
| `scripts/test-design-concurrency.mjs` | 逐页并发：并发真发生（同时在飞 > 1）、**产物顺序仍按大纲**、每页拿到同一份全篇锚点、模型调不通时提前收手、并发档位调回 1 时行为不变 |
| `scripts/test-thinking.mjs` | 「要不要先想」：off/on 真的把 `enable_thinking` 发到上游、auto 不带这个字段、**端点不认就自动摘字段重问**（不因此整稿失败）、模型写坏一份 JSON 时再问一次就成、被长度截断的不重试、快路径失败时升级成「想得深」 |
| `scripts/test-resilience.mjs` | 单页失败不拖垮整稿：上游抖一次 503 照样出稿；**一页画坏时 roster 与产物文件一起重排**（只重排 §IX 会让上游终检判空洞，整稿掉回宿主编译器） |
| `scripts/test-assets.mjs` | 品牌 / 图片 / 旁白三层能力：开关是否真的跟到 spec 与执行层，产物里有没有对应的原生对象 |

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
