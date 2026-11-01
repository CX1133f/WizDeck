# WizDeck

**一个文件，就是全部软件。**

WizDeck 是一套自包含的演示引擎：构建产物是**一个 HTML 文件**，打开即用——自带查看器、放映器和编辑器，不需要安装、不需要账号、不联网。文件里存的是明文 JSON 文档，所以任何能读写文件的助手（Claude Code、Cursor、Aider……）都能直接改你的课件。

它同时是一个**原生 PPTX 互操作层**：把 `.pptx` 读进来，表格和图表会变成**可编辑的元素**；再导出出去，PowerPoint 里仍然是**真表格、真图表、真文本框**，不是图片。

---

## 版本

### V1.0.0

- **首个正式版本**：新外壳（模型编辑器 / 放映器 / 演讲者视图）、本地桥、PPTX 双向闭环与 AI 生成工作台全部就位。
- **单文件交付**：构建产物是一个自包含的 `.wizdeck.html`，双击即用——不装环境、不登录、不联网。
- **真对象往返**：导入 `.pptx` 后表格 / 图表 / 公式落成可编辑元素，导出后仍是原生表格、原生图表、原生公式，不是图片。
- **生成工作台**：第一屏填表直接出稿；九种页型词表，模型写错版式会被裁掉并在报告里说明，不静默修。
- **错误说人话**：上游额度用尽 / 密钥被拒 / 模型名不对 / 被限流，各给一句能照着做的话；上游英文原文只进桥日志，不糊在界面上。
- **统一品牌**：蓝色 + 暖橙的视觉体系，SVG 标记单一事实源，About 与页脚版本号一致。
- **回归七套全绿**：外壳冒烟、品牌、PPTX 往返、公式导入、高保真导出、生成入口、真点一次「生成演示文稿」——每套自起服务、自造素材，不留隐式依赖。

---

## 一、两条能力线

| | 零依赖路线 | 高保真路线 |
|---|---|---|
| 入口 | `POST /pptx-import` · `POST /pptx-export` | `POST /compile-svg` · `POST /decompile-pptx` |
| 实现 | 内置 TypeScript 转换器 | vendored `ppt-master` 的 Python 编译器 |
| 需要 Python | **不需要** | 需要（装 `python-pptx`） |
| 能出 | 真表格 / 真图表 / 真文本框 | 上者 + **真公式（OMML）** + custGeom 路径 |
| 何时用 | 默认。日常够用 | 课件里有复杂公式或自由曲线时 |

两条线互不依赖：没有 Python，零依赖路线照常工作。

**外壳上的两条路**（⋯ 菜单）：

- **Export for PowerPoint…** —— 零依赖路线。模型直接写 `.pptx`，不联网、不需要 Python。
- **Export high-fidelity PowerPoint…** —— 高保真路线。模型先量成 **ppt-master 合同 SVG**
  （表格 / 图表 / 公式各自带语义标记与 JSON 载荷），再交给桥里的 Python 编译器。
  桥没跑或桥里没有 Python 编译器时，它会直接说明缺什么，而不是失败到一半。

两条路**并存**，不是二选一：前者的产物立刻可得，后者的产物里有原生公式。

---

## 二、快速开始

```bash
# 1. 装依赖（只装一次）
npm run install:app

# 2. 构建单文件外壳
npm run build
#   → slides/dist-single/WizDeck.wizdeck.html   （约 700 KB，自包含）

# 3. 起本地桥（要用 PPTX 导入/导出时才需要）
npm run bridge
#   → http://127.0.0.1:4177/
```

构建产物直接双击就能打开。想让外壳与桥同源（省掉跨域），用桥托管：

```
http://127.0.0.1:4177/        # 桥会托管刚构建好的外壳
```

---

## 三、PPTX 闭环怎么用

1. 起桥：`npm run bridge`
2. 在编辑器里 **⋯ → Import PowerPoint…**，选一个 `.pptx`
3. 表格、图表、形状、文字、**公式**全部落成**可编辑元素**（不是图片）
4. 改完之后 **⋯ → Export for PowerPoint…**，下载新的 `.pptx`
   （要原生公式就选 **Export high-fidelity PowerPoint…**）

转换报告（丢了什么、近似了什么）会随文档一起返回，在控制台可见。

### 公式是怎么过来的

PowerPoint 把方程存在 `mc:AlternateContent` 里：**Choice** 分支放可编辑的方程（OMML 树），
**Fallback** 分支放同一张方程的图片。按「永远取 Fallback」解析 mc 的转换器，会把方程悄悄变成图片。

所以导入器只在这一件事上破例：Choice 里确实有方程时，**Choice 赢**（其它 AlternateContent 一律照旧走 Fallback）。
OMML 树被转成 LaTeX，落进文本框，由外壳自己的数学引擎排版 —— 于是方程在编辑器里是可编辑的，
而不是一张图片。转换报告里会记一条 `formula-as-latex`：写回 `.pptx` 时它变成文字，
要走**原生公式**请用高保真那条路。

命令行同样可用：

```bash
# .pptx → 可编辑课件（用本地外壳，不联网）
node convert/cli.mjs deck.pptx --shell slides/dist-single/WizDeck.wizdeck.html -o deck.wizdeck.html

# 课件 → .pptx
node convert/cli.mjs deck.wizdeck.html --to pptx -o deck.pptx
```

---

## 四、从一个主题开始（AI 生成）

打开外壳，**第一屏就是生成工作台**：左边一张表单（演示主题 / 目标听众 / 页数 / 语气 /
语言 / 主题风格 / 模型设置），右边是样例主题。填一个主题点「生成演示」，出来的稿子
**直接落在模型编辑器里**——不需要先导出一份文件再打开。

- 也可以点「继续上次」：上一次编辑（或生成）的那份稿子存在浏览器的恢复区里，一键接回去。
- 什么都不想生成，点「不生成，直接进编辑器」进空白稿。
- 编辑器里随时还能再开一次：**⋯ → Generate deck…**（同一套表单，生成结果是替换当前稿，
  ⌘Z 可以整份退回）。

生成出来的**表格页是真表格、图表页是真图表**（`TableElement` / `ChartElement`），
所以导出 `.pptx` 之后在 PowerPoint 里仍然是原生对象，不是图片。

### AI 调用只在桥里

浏览器只跟 `127.0.0.1` 上的桥说话，上游请求由桥代发。密钥因此有两条来路，**都不会写进课件文件**：

| 来路 | 怎么给 |
|---|---|
| 界面里填 | 表单底部的「模型设置」：接口地址 / 模型名 / 密钥。勾「记住」存浏览器本地 |
| 桥的环境变量 | `WIZDECK_AI_BASE_URL` · `WIZDECK_AI_API_KEY` · `WIZDECK_AI_MODEL`，起桥前导出 |

两边都没配时，`/health` 会说明缺哪一项，生成入口也会把这句话原样报出来。
上游地址**只认 https**，`http://` 仅放行本机（Ollama / LM Studio 这类本地端点）——
密钥改成从界面填之后，任何页面都能让本机桥去 fetch 一个地址，这条门是防内网探测的。
错误文本出门前一律把密钥抹掉。

### 生成词表

桥只认 10 种页型，模型写错版式或写错字段名，那一页会被丢掉并在加载报告里说明原因：

| 页型 | 落位方式 | 出来是什么 |
|---|---|---|
| `cover` · `section` · `bullets` · `two-col` · `cards` · `quote` · `closing` | 内置版式 + 槽位 role | 文字元素，坐标由版式给 |
| `stats` · `table` · `chart` | 显式画框（按课件尺寸缩放） | 数字组 / **真表格** / **真图表** |

带图片的版式不在词表里：生成器没有图可给，宁可不出这个选项。

**数据页要有成分，达不到就降级**：table 至少 3 列 3 行、chart 至少 3 个分类、
stats 至少 2 个数字。达不到的**不出表格/图表页**——降级成要点页，内容转成文字
一行一条保留下来（表里每一行都还在），加载报告会说明哪一页被降级了、为什么。
这条门槛是为了挡住「不需要表格也硬出一张表」：一张 2 列 1 行的表看着就是个表格
图标，内容却撑不起一张表。

提示词那一侧同时在约束模型：先规划每页讲什么再选页型、相邻两页不重样、
主题没有数据就不要硬造表格图表、没有依据的数字不要编。

---

## 五、目录结构

```
slides/        主应用（编辑器 / 放映器 / 演讲者视图 / morph 动画）
  src/         约 60 个模块
  dist-single/ 构建产物
kernel/        跨应用共享运行时（保存 / autosave / CRDT 协同 / 动画 / 图表 / 净化器 / ZIP）
convert/       PPTX 转换器（读 + 写），零依赖 TypeScript
bridge/        本地桥：HTTP 服务，把浏览器与 Python 编译器接起来
  py/          compile_svg.py · decompile_pptx.py
vendor/        vendored ppt-master（Python 编译器，MIT）
scripts/       构建脚本 + 测试 rig
docs/          本项目文档；upstream-bento/ 与 upstream-wizdeck/ 是上游原始文档
legacy/        退役的旧 DOM 编辑器（见下）
```

### 旧 DOM 编辑器去哪了

`legacy/` 里是**上一代引擎**：它在 sandboxed iframe 里直接操作 DOM 再序列化回 HTML，和现在的「模型编辑器」（JSON 模型 → 渲染）是**互斥的两套架构**，不能共存于同一份文档格式。

它那套「主题 → 原生 PPTX」的工作台（`legacy/engine`，自己起 4180）**已经被新引擎的第一屏取代**：
生成表单现在是外壳的首屏，产物直接落在模型编辑器里，不再经过独立服务和 HTML 序列化。
入口摘掉了，文件还留着——`legacy/WizDeck-PPT.html` 与 `legacy/build` 仍是宿主（师小智）
那套 postMessage 协议的实现，另有若干能力（元素库、动画）等着**按需移植**。移植完成后再删除。

它自己的 8 套回归（`legacy/tools/`）**不再进 `npm test`**：那套引擎已退役，跑它只会让主链
变慢。要跑就手动 `node legacy/tools/<name>.mjs`（每套自己起服务、自己造素材，不留后台依赖）。

---

## 六、品牌与格式标识

| | 值 |
|---|---|
| 文档格式 | `wizdeck/slides` |
| 文件扩展名 | `.wizdeck.html` |
| 文档块 | `<script type="application/wizdeck+json" id="wizdeck-doc">` |
| 全局 API | `window.wizdeck`（`window.bento` 保留为**同一对象**的别名，老的 agent 脚本不用改） |

外壳 API 里与本轮相关的一个新口：`exportSvgs()` —— 把课件量成 ppt-master 合同 SVG 的页面数组
（`{index, name, svg}` + `warnings`）。它既给高保真导出用，也给助手用：
一个助手可以直接读一页 SVG 来知道这份课件长什么样，而不用猜模型。

旧标识 `bento/slides` **不再被写出**；但作为**内嵌文档**被识别时会照常处理（旧文件嵌进新课件时，协作信息该剥的还是剥）。

### 品牌资产

`brand/` 是品牌资产的**唯一源**：

| 资产 | 用途 |
|---|---|
| `wizdeck-logo.png` 1160×815 | 母版，透明底（无边框、无白底板） |
| `wizdeck-logo.webp` 320×225 | 应用内嵌：About 面板 64px、启动闪屏 104px |
| `wizdeck-mark.svg` / `wizdeck-icon.svg` | 扁平简化小标：顶栏 24px、启动屏 26px、favicon 32px |
| `wizdeck-mark.png` / `app-icon.png` / `topbar-mark.png` / `embed-favicon.png` / `wizdeck-logo-{320,240,160}.png` | 规范尺寸备件，给对外场景用 |

两个消费者互相不能 import：运行时读 `slides/src/brand.ts`，而静态页的 favicon 与闪屏住在
`slides/index.html`（外壳包解析前就得画出来）。所以由**脚本搬运、由测试逐字断言**：

```bash
node scripts/sync-brand-assets.mjs          # 把 brand/ 注入 brand.ts + index.html
node scripts/sync-brand-assets.mjs --check  # 只校验不写（CI 用）
node scripts/test-brand.mjs                 # 53 条：单一事实源 / 色板 / 对比度 / 旧色零残留
```

改 logo 的流程：换 `brand/` 的资产 → `sync-brand-assets.mjs` → `test-brand.mjs` → `build-shell.mjs`。

母版是从**原图重建**的（去掉白底与外框，色彩收敛到 TeacherWiz 的品牌蓝 #2F80ED + 暖橙 #F2994A），
构建器与像素核验器随仓：

```bash
python scripts/build-brand-logo.py --src <原图>   # 重建 brand/ 里的全部位图资产
python scripts/verify-brand-logo.py               # 逐像素核验
```

核验器量的是**像素**而不是脚本的自述：四角 alpha 必须为 0、可见边缘不得残留白地、
离色像素占比 ≤ 0.05% 且饱和度都 < 0.5、蓝色均色相落在 H214 ±3、暖色落在 H28 ±3、蓝色明度跨度 ≥ 0.25（渐变没被压平）。

---

## 七、外部端点

本项目默认**不联系任何外部服务**。更新通道、语言包通道、协同中继、站点地址全是**构建期配置**，默认全关：

```bash
WIZDECK_MANIFEST_URL=https://updates.example.com/wizdeck/manifest.json \
WIZDECK_SYNC_HOST=wss://sync.example.com \
npm run build
```

| 变量 | 作用 | 不设置时 |
|---|---|---|
| `WIZDECK_MANIFEST_URL` | 签名发布清单（自更新） | 不检查更新 |
| `WIZDECK_PACK_CHANNEL` | 语言包通道 | 只用内置的 8 种语言 |
| `WIZDECK_SYNC_HOST` | 协同中继 | 实时协作不可用（会明确提示） |
| `WIZDECK_SCHEMA_URL` | 文档 schema 地址 | 用 URN 标识 |
| `WIZDECK_SITE_BASE` | 站点根地址 | 不显示帮助/站点链接 |

**为什么必须可配**：上游把发布清单写死在 `bento.page`。只做品牌替换的话，WizDeck 会去**别人的域名**要一份**签名的发布清单**——唯一挡住它的只有签名密钥。这种事该配置，不该假设。

---

## 八、测试

```bash
npm test                 # 全部七套
npm run test:shell       # 外壳冒烟（自包含 / 文档块 / 挂载 / 无控制台错误）
npm run test:brand       # 品牌（单一事实源 / 色板 / 对比度 / 旧色残留）
npm run test:bridge      # 桥的 PPTX 往返 + 原生对象核对
npm run test:formula     # 公式导入（OMML 没被降级成图片）
npm run test:hifidelity  # 高保真导出（合同 SVG → 原生公式/表格/图表）
npm run test:generate    # AI 生成入口（假上游 + 词表裁剪 + 落位）
npm run test:generate-ui # 真点一次「生成演示文稿」（无头 Chrome 走界面路径）
```

本项目自己的七套：

| | 验什么 |
|---|---|
| `scripts/test-shell-boot.mjs` | 构建产物自包含、外壳在 headless Chrome 里真的挂载、别名同一引用 |
| `scripts/test-brand.mjs` | 标记单一事实源、TeacherWiz 色板、WCAG 对比度、旧品牌色零残留 |
| `scripts/test-bridge-pptx.mjs` | 桥的 PPTX 往返，导出物里逐项核对原生表格 / 图表 / 文本框 |
| `scripts/test-formula-import.mjs` | 方程没被降级成图片、LaTeX 落对了位置、外壳里真的画出了 MathML |
| `scripts/test-hifidelity-export.mjs` | 合同 SVG 的语义标记齐不齐，ppt-master 编译出的 .pptx 里有没有**原生**表格 / 公式 / 图表 |
| `scripts/test-generate.mjs` | 桥的 `/generate`：假上游喂各种脏输出，核对裁剪、落位、真表格/真图表、密钥不外泄 |
| `scripts/test-generate-ui.mjs` | 真点一次按钮：上游正常要出稿、额度用尽要说人话、失败后按钮还能再按 |

每套都**自己起服务、自己造素材**（桥、假上游、反编译出来的 SVG 都由测试拉起来），
不留「要先在后台跑着点什么」的隐式依赖。上一代引擎那 8 套已移出主链，见「旧 DOM 编辑器去哪了」。

---

## 九、上游与许可证

本项目由三部分组成：

- **Bento**（MIT，© 2026 The Bento authors）—— `slides/` `kernel/` `convert/` `scripts/` 的基础。
  MIT 要求副本保留原始版权声明，所以**每个源文件里都保留着上游的署名**，我们自己的署名另起一行。
- **ppt-master**（MIT，© 2025-2026 Hugo He）—— `vendor/` 里的 Python 编译器。
- **WizDeck**（MIT）—— 本项目自己的改动：品牌化、端点配置、PPTX 导入侧的表格/图表、Windows 构建修复、本地桥的 PPTX 端点。

完整许可证见 `LICENSE`，第三方声明见 `THIRD_PARTY_NOTICES.md`。

上游的原始文档保留在 `docs/upstream-bento/` 与 `docs/upstream-wizdeck/`，**没有改写**——那是「为什么这么做」的答案来源。
