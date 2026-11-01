/* 渲染器冒烟：九种版式 → SVG 目录 + contract 检查（供本地验证用） */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeDeck } from '../engine/deck.mjs';
import { renderDeck } from '../engine/render.mjs';

const deck = normalizeDeck({
  title: 'AI 时代的产品方法论',
  subtitle: '从工具到工作流',
  slides: [
    {
      layout: 'cover',
      eyebrow: 'PRODUCT STRATEGY 2026',
      title: '把 AI 变成团队的第二双手',
      subtitle: '一套可落地的人机协作工作流，而不是又一个聊天框。',
      notes: '开场先问听众：过去半年，AI 真正改变了你们哪一步工作？',
    },
    { layout: 'section', index: '01', title: '现状：工具很多，闭环很少', subtitle: '我们采访了 42 个团队，得到的答案高度一致。' },
    { layout: 'section', index: '02', title: '方法：把断点接起来', subtitle: '三步，把零散的动作连成一条完整链路。' },
    {
      layout: 'bullets',
      title: '三个被反复提到的断点',
      subtitle: '问题不在模型能力，而在工作流的接缝处。',
      bullets: [
        '资料散落在网盘、群聊和会议纪要里，模型拿不到完整上下文。',
        '生成结果停在对话框里，回到正式文档还要人工搬运一遍。',
        '没人对产出负责，错了就重来，成本被埋在时间里。',
        '权限边界模糊，敏感信息不敢交给任何在线工具。',
      ],
    },
    {
      layout: 'bullets',
      title: '先改三件事',
      subtitle: '不换工具、不加人，本周就能动手。',
      bullets: [
        '把项目资料收敛到一个可检索的位置，让模型拿到完整上下文。',
        '生成结果直接进正式文档，跳过复制粘贴这一段。',
        '每类产出写清验收标准：谁检查、检查什么、什么算通过。',
      ],
    },
    {
      layout: 'cards',
      title: '四个可以立刻改的动作',
      subtitle: '不需要换工具，先改协作方式。',
      cards: [
        { title: '统一上下文', body: '把项目资料收敛到一个可检索的位置，模型才能持续理解业务。' },
        { title: '结果直接落到成品', body: '让生成物进入真实文档，而不是停留在聊天记录。' },
        { title: '设定验收标准', body: '每类产出都写清楚谁检查、检查什么、什么算通过。' },
        { title: '本地优先', body: '敏感数据在本地处理，只有脱敏后的内容才进入云端模型。' },
      ],
    },
    {
      layout: 'table',
      title: '三种协作模式的对比',
      subtitle: '同样的模型，不同的组织方式，结果相差数倍。',
      columns: ['模式', '人工环节', '平均周期', '返工率'],
      rows: [
        ['聊天框模式', '复制粘贴、手工排版', '3.5 天', '46%'],
        ['工具链模式', '脚本拼接、人工校验', '1.8 天', '22%'],
        ['闭环模式', '只做审核与决策', '0.7 天', '8%'],
        ['行业基准', '——', '2.6 天', '31%'],
      ],
    },
    {
      layout: 'stats',
      title: '闭环团队的数据表现',
      subtitle: '来自 2026 年 9 月的抽样调研（n=42）。',
      stats: [
        { value: '38%', label: '重复性工作时间下降' },
        { value: '2.4×', label: '方案初稿产出速度' },
        { value: '¥120 万', label: '中型团队年化节省' },
      ],
      insight: '真正拉开差距的不是模型参数，而是「生成 → 审核 → 落地」这条链路是否顺畅。',
    },
    {
      layout: 'chart',
      chartType: 'column',
      title: '闭环程度与交付效率',
      subtitle: '闭环越完整，单位人天的有效产出越高。',
      categories: ['聊天框', '单点工具', '工具链', '闭环流程', '自动化闭环'],
      series: [
        { name: '有效产出指数', values: [18, 34, 58, 82, 96] },
        { name: '返工率（反向）', values: [12, 26, 48, 74, 91] },
      ],
      insight: '当流程实现自动化闭环后，效率提升开始呈现复利效应。',
    },
    {
      layout: 'chart',
      chartType: 'pie',
      title: '时间都花在了哪里',
      subtitle: '一个 8 人内容团队的一周工时分布。',
      categories: ['重复排版', '资料查找', '沟通对齐', '审核修改', '真正创作'],
      series: [{ name: '工时占比', values: [26, 22, 18, 16, 18] }],
      insight: '超过一半的工时消耗在可以被结构化的环节上。',
    },
    {
      layout: 'quote',
      text: '我们不是在用 AI 替代人，而是在把人的时间从搬运里赎回来。',
      attribution: '某消费品牌内容负责人',
      notes: '引用后停两秒，让这句话落地。',
    },
    {
      layout: 'quote',
      text: '真正的效率不是做得更快，而是少做一次返工。',
      attribution: '一位做了六年内容的主编',
    },
    { layout: 'closing', title: '从下一个项目开始', subtitle: '选一条链路，做出第一个完整闭环。' },
  ],
}, { topic: 'AI 时代的产品方法论', theme: 'ink' });

/* 输出目录按脚本位置推导（legacy/），不依赖 cwd。 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.env.WD_OUT || path.join(HERE, '..', 'tmp', 'engine-samples'));
const theme = process.env.WD_THEME || 'ink';
await fs.rm(out, { recursive: true, force: true });
await fs.mkdir(out, { recursive: true });
const rendered = renderDeck(deck, { theme });
for (const s of rendered.slides) {
  await fs.writeFile(path.join(out, `${String(s.index).padStart(2, '0')}_${s.name}.svg`), s.svg, 'utf8');
}
await fs.writeFile(path.join(out, 'deck.json'), JSON.stringify(deck, null, 2), 'utf8');
console.log(JSON.stringify({ ok: true, slides: rendered.slides.length, theme: rendered.theme, out }, null, 2));
