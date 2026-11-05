#!/usr/bin/env node
/* ============================================================================
   scripts/test-all.mjs — 跑全部验收
   ----------------------------------------------------------------------------
   前后端架构之后的验收链。每一组都**自己起服务、自己造素材**，不留「先在后
   台跑着点什么」的隐式依赖；跑完一组再跑下一组，任何一组失败都算失败，中间
   不退出（后面的组可能受同一个原因影响，全跑完才看得出是不是全局性问题）。

   顺序是有讲究的：
     · 「构建产物」第一：后面三组要打开 dist-web / dist-single，先造出来。
     · 「接口边角」第二：它最便宜，接口契约一坏，后面几组的失败信息会全是噪声。
     · 浏览器那几组放后面：慢，且失败时前面的结论已经能定位大半。

   高保真那组在没有 Python 的机器上会**跳过**（它自己打印原因并退 0）：那是一条
   可选能力，因为本机没装依赖而红的回归只会教人忽略红色。

   用法：node scripts/test-all.mjs
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const GROUPS = [
  { name: '构建产物（前端 + 单文件外壳）', cmd: ['scripts/build-all.mjs'] },
  { name: '接口约定与边角', cmd: ['scripts/test-server-api.mjs'] },
  { name: '退出时不掐断在途请求（长请求的安全网）', cmd: ['scripts/test-graceful-shutdown.mjs'] },
  { name: '流断了要给人话（不能透传 network error）', cmd: ['scripts/test-stream-broken-ui.mjs'] },
  { name: '品牌与色板', cmd: ['scripts/test-brand.mjs'] },
  { name: '素材三层（品牌 / 配图 / 旁白）与配图配置', cmd: ['scripts/test-assets.mjs'] },
  { name: '图片链路（规划提议 → 取图 → 放置 → 引用 → 后端配置）', cmd: ['scripts/test-images.mjs'] },
  { name: '前端与外壳冒烟', cmd: ['scripts/test-shell-boot.mjs'] },
  { name: 'PPTX 往返（原生表格/图表）', cmd: ['scripts/test-server-pptx.mjs'] },
  { name: '公式导入（OMML 没被降级成图片）', cmd: ['scripts/test-formula-import.mjs'] },
  { name: '高保真导出（可选：需要 Python）', cmd: ['scripts/test-hifidelity-export.mjs'] },
  { name: '生成入口（两阶段 + 原生回读 + 网页配置）', cmd: ['scripts/test-generate.mjs'] },
  { name: '实时渲染（两阶段都逐页推进：写完一页先显示）', cmd: ['scripts/test-live-render.mjs'] },
  { name: '生成按钮（真点一次）', cmd: ['scripts/test-generate-ui.mjs'] },
  { name: '设计契约（模型写 SVG → ppt-master 编译 → 回读）', cmd: ['scripts/test-design.mjs'] },
  { name: '设计契约的强制执行（越界回喂）', cmd: ['scripts/test-theme.mjs'] },
  { name: '文本盒宽（中西文混排不折行：压字回归）', cmd: ['scripts/test-text-overflow.mjs'] },
  { name: '逐页并发（提速的同时不能乱序、不能丢一致性）', cmd: ['scripts/test-design-concurrency.mjs'] },
  { name: '上游项目链（init→validate→检查→finalize→导出→回读）', cmd: ['scripts/test-pm-project.mjs'] },
  { name: '主线（ppt-master 生成原生 PPT + 风格 + 原生对象）', cmd: ['scripts/test-design-route.mjs'] },
  { name: '规划阶段（ppt-master 的 Strategist → design_spec / spec_lock）', cmd: ['scripts/test-strategist.mjs'] },
  { name: '「要不要先想」开关（发到上游 + 端点不认时摘字段重问 + JSON 写坏重试）', cmd: ['scripts/test-thinking.mjs'] },
  { name: '工作台布局（四区 + 左栏单面板 + 三个标签 + 顶栏）', cmd: ['scripts/test-workbench-layout.mjs'] },
  { name: '文本框编辑手势（卡片里的字双击就开 · 一个外框 · 双击不挪位）', cmd: ['scripts/test-slides-text-edit-gesture.mjs'] },
  { name: '材料抽取（Word / PDF / PPT / TXT → 纯文本）', cmd: ['scripts/test-material-extract.mjs'] },
  { name: '上游网络层（流式 + 错误翻译）', cmd: ['scripts/test-ai-transport.mjs'] },
  { name: '单页失败不拖垮整稿（抖动重试 + roster 与文件一起重排）', cmd: ['scripts/test-resilience.mjs'] },
  { name: '品牌 / 图片 / 旁白三层能力', cmd: ['scripts/test-assets.mjs'] },
]

const results = []
for (const g of GROUPS) {
  const script = path.join(ROOT, g.cmd[0])
  if (!fs.existsSync(script)) {
    results.push({ name: g.name, ok: false, note: '脚本不存在' })
    continue
  }
  process.stdout.write(`\n${'═'.repeat(64)}\n▶ ${g.name}\n${'═'.repeat(64)}\n`)
  const r = spawnSync(process.execPath, g.cmd, { cwd: ROOT, stdio: 'inherit' })
  results.push({ name: g.name, ok: r.status === 0, code: r.status })
}

console.log(`\n${'═'.repeat(64)}\n汇总\n${'═'.repeat(64)}`)
for (const r of results) {
  console.log(`  ${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `  (退出码 ${r.code ?? '?'})`}`)
}
const failed = results.filter((r) => !r.ok)
console.log(`\n${failed.length ? '✗' : '✓'} ${results.length - failed.length}/${results.length} 组通过`)
process.exit(failed.length === 0 ? 0 : 1)
