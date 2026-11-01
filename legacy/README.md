# legacy/ —— 退役的上一代引擎

这里是**上一代 WizDeck**：它在 sandboxed iframe 里直接操作 DOM，改完把 DOM
序列化回 HTML。

现在的主力是**模型编辑器**（JSON 模型 → 渲染），文档格式是 `wizdeck/slides`。

## 为什么并存过、为什么退役

两者的架构是**互斥**的：

| | 上一代（DOM 编辑器） | 现在（模型编辑器） |
|---|---|---|
| 真相在哪 | 帧文档里的 DOM | JSON 文档模型 |
| 一次编辑写在哪 | DOM | 模型 → 再渲染 |
| 文档格式 | HTML `<section class="slide">` | `wizdeck/slides`（明文 JSON 块） |
| 撤销栈记的是什么 | DOM 快照 | 模型快照 |
| PPTX 导出 | 自研 OOXML 写入器 | `convert/`（纯 TS） |

它们**不能共存于同一份文档格式**：一个文件的元素要么是 DOM 的一部分，要么是
模型里的一个字段，两套语义混在一起会让渲染、撤销、导出三件事各自漂移。

所以本轮合并以**模型编辑器为主**，上一代整体退役。

## 为什么没有删掉

因为它里面仍有**需要按需移植**的能力：

- 元素库（形状约束、线条、表格、公式、图表）
- 自由绘制 / 多边形（`build/js/08-draw.js`）
- 动画导出（"动画能被导出"的课件生成链路）
- 宿主嵌入协议（`build/js/09-host.js` 的 postMessage 协议，TeacherWiz 用它把
  引擎嵌进站点并驱动它）—— **这一条新架构目前还没有等价物**，
  TeacherWiz 的接入需要它。

移植完成、且新架构有等价物之后，这个目录才可以删。

## engine/ 的工作台已被取代（入口摘掉了）

`engine/`（自己起 4180，主题 → 大纲 → 排版 → PPTX）曾经是「AI 生成一份原生 PPTX」的
唯一入口。现在这件事在**主应用的第一屏**里做：外壳启动即是生成工作台，产物直接落在
模型编辑器里，表格/图表是 `wizdeck/slides` 的原生元素，导出走 `convert/` 或 ppt-master。

所以 4180 不再作为入口对外提供（根 README 也不再指路），文件留着是因为：

- 它的 9 版式词表是主应用生成词表的来源，两边对照着看才知道各自裁掉了什么；
- `engine/server.mjs` 借用根目录 `bridge/py/compile_svg.py`，删掉它前先确认没人再跑。

## 目录内容

```
build/        上一代的源（shell.html + styles.css + js/01..12）
build.mjs     上一代的构建脚本 → legacy/WizDeck-PPT.html
WizDeck-PPT.html  上一代的单文件产物
engine/       上一代的 AI 工作台服务（主题 → 大纲 → 排版 → PPTX）
tools/        上一代的 8 套回归（零依赖 CDP 驱动 headless Chrome）
fixtures/     上一代的测试素材
samples/      上一代的示例课件
```

## 还能跑吗

能，但**不再进主链**：仓库根的 `npm test` 只跑当前引擎的五套，这 8 套要手动跑：

```bash
cd legacy
node tools/smoke.mjs
node tools/engine-test.mjs
node tools/bridge-export-test.mjs
```

路径全部按脚本位置推导（不看 cwd），所以在仓库根执行 `node legacy/tools/smoke.mjs`
也一样成立。它们自己起服务、自己造素材，不依赖后台跑着任何东西。

## 已知的一处跨目录依赖

`legacy/engine/server.mjs` 借用仓库根的 `bridge/py/compile_svg.py` —— 桥是
共享的：它同时托管现在的产品、暴露 PPTX 端点、并调用 ppt-master 编译器。
