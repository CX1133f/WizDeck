/* 假 OpenAI 兼容服务：给端到端测试用（不联网、不需要 Key） */
import http from 'node:http';

const PORT = Number(process.env.MOCK_OPENAI_PORT || 4191);

const deck = {
  title: '把 AI 接进真实工作流',
  subtitle: '一份来自一线团队的实践清单',
  slides: [
    {
      layout: 'cover',
      eyebrow: 'PRACTICE NOTES 2026',
      title: '把 AI 接进真实工作流',
      subtitle: '不是多一个聊天框，而是少一道人工搬运。',
      notes: '开场先让听众回忆最近一次把 AI 结果搬回文档的经历。',
    },
    {
      layout: 'bullets',
      title: '三个最常见的断点',
      subtitle: '模型不缺能力，缺的是上下文和落点。',
      bullets: [
        '资料散落在网盘与群聊里，模型拿不到完整背景。',
        '结果停在对话框，回到正式文档还要人工重排。',
        '没有验收标准，错了只能整段重来。',
      ],
      notes: '逐条展开，每条举一个团队的真实例子。',
    },
    {
      layout: 'cards',
      title: '四个可以本周就改的动作',
      subtitle: '先改流程，再谈工具。',
      cards: [
        { title: '统一上下文', body: '把项目资料收敛到可检索的位置。' },
        { title: '结果直达成品', body: '让生成物直接进入正式文档。' },
        { title: '写清验收标准', body: '每类产出明确谁检查、查什么。' },
      ],
      notes: '强调这些动作不需要采购新工具。',
    },
    {
      layout: 'stats',
      title: '闭环之后的变化',
      subtitle: '来自 42 个团队的抽样。',
      stats: [
        { value: '38%', label: '重复性工作时间下降' },
        { value: '2.4×', label: '初稿产出速度' },
        { value: '8%', label: '返工率' },
      ],
      insight: '差距不在模型参数，而在链路是否顺畅。',
      notes: '这三个数字背后是同一件事：减少搬运。',
    },
    {
      layout: 'table',
      title: '三种协作模式',
      subtitle: '同样的模型，不同的组织方式。',
      columns: ['模式', '人工环节', '周期', '返工率'],
      rows: [
        ['聊天框模式', '复制粘贴', '3.5 天', '46%'],
        ['工具链模式', '脚本拼接', '1.8 天', '22%'],
        ['闭环模式', '只做审核', '0.7 天', '8%'],
      ],
      notes: '带听众逐列对比，重点看返工率。',
    },
    {
      layout: 'chart',
      chartType: 'column',
      title: '闭环程度与有效产出',
      subtitle: '闭环越完整，单位人天产出越高。',
      categories: ['聊天框', '单点工具', '工具链', '闭环流程'],
      series: [
        { name: '有效产出指数', values: [18, 34, 58, 82] },
        { name: '返工率（反向）', values: [12, 26, 48, 74] },
      ],
      insight: '自动化闭环之后，效率提升开始复利。',
      notes: '先读趋势，再给结论。',
    },
    {
      layout: 'quote',
      text: '我们不是用 AI 替代人，而是把人的时间从搬运里赎回来。',
      attribution: '某内容团队负责人',
      notes: '读完停两秒。',
    },
    {
      layout: 'closing',
      title: '从下一个项目开始',
      subtitle: '选一条链路，做出第一个完整闭环。',
      notes: '收束全篇并邀请提问。',
    },
  ],
};

const content = '```json\n' + JSON.stringify(deck, null, 2) + '\n```';

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    /* pid 是给测试核对归属用的：应答的必须是自己启动的那个进程。 */
    res.end(JSON.stringify({ ok: true, pid: process.pid }));
    return;
  }
  if (req.method === 'POST' && /\/chat\/completions\/?$/.test(req.url || '')) {
    let body = '';
    for await (const chunk of req) body += chunk;
    let parsed = {};
    try { parsed = JSON.parse(body); } catch { /* ignore */ }
    const hasAuth = /^Bearer .+/.test(req.headers.authorization || '');
    if (!hasAuth) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'missing api key' } }));
      return;
    }
    if (parsed.model === 'fail-model') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'upstream exploded' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'mock-1',
      object: 'chat.completion',
      model: parsed.model || 'mock-model',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 300, completion_tokens: 800, total_tokens: 1100 },
    }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end('{"ok":false}');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock-openai → http://127.0.0.1:${PORT}/v1`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
