#!/usr/bin/env node
/* ============================================================================
   scripts/test-images.mjs — 图片链路的回归
   ----------------------------------------------------------------------------
   这一条链有五个断点，缺一个就「一张图都没有」，而且每一个都曾经真出过事：

     ① 规划器**提议**图      —— plan.pages[].images 的语义校验
     ② 取图清单              —— 上游 image_gen.py 的 manifest 形状
     ③ 取图之后**放置**的行   —— §VIII 表体与 spec_lock 的 images 段
     ④ 执行者**引用**        —— SVG 里 <image> 的硬规则
     ⑤ 配图**后端配置**      —— 后端 / 模型 / 地址填错时要在保存时就拦住

   最要命的是「教模型填的字段」与「输出结构骨架」不同步：正文教模型写
   pages[].images，骨架里却没有 images 键，模型照骨架输出 —— 整份计划零图片请求
   （实测过）。所以 ⑤ 里专门有一条断言盯着骨架。

   不联网、不烧额度：这一组全是纯函数与配置校验。
   真取图（要花钱、要外部服务）另有一档，见文件末尾的「可选：真取图」。

   用法：node scripts/test-images.mjs
   ========================================================================== */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  IMAGE_ROW_COLUMNS, imageRequestsFromPlan, buildImageManifest, buildImageQueries,
  renderImageSection, renderLockImages, buildImagePool, poolForPage, imageBrief,
  validateImageRefs, imagePlanningHint, acquireImages,
} from '../server/core/images.mjs'
import { strategistSystemPrompt } from '../server/core/strategist.mjs'
import { createImageSettings } from '../server/core/image-settings.mjs'

let pass = 0
const failures = []
const check = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log('  ✓ ' + name) }
  else { failures.push(name); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')) }
}

/* 一页一张图的最小请求。 */
const req = (over = {}) => ({
  page: 1,
  filename: 'cover.png',
  via: 'ai',
  prompt: '一只纸飞机掠过蓝色网格，扁平矢量风格',
  query: '',
  purpose: '封面主视觉',
  aspectRatio: '16:9',
  crop: 'adaptive',
  pattern: 'P1 单视觉',
  pageRole: 'local',
  textPolicy: 'none',
  reference: '',
  type: 'Illustration',
  ...over,
})

/* ─────────────────────────────────────────────────────────────────────────
   ① 规划器提议的图：语义校验
   ───────────────────────────────────────────────────────────────────────── */
console.log('\n[1] 规划 → 请求：语义校验')
{
  const ok = imageRequestsFromPlan({
    pages: [{ no: 1, images: [{ filename: 'cover.png', purpose: '封面主视觉', via: 'ai', prompt: '纸飞机', aspect_ratio: '16:9' }] }],
  })
  check('★ 合法的一条被收下', ok.requests.length === 1 && ok.errors.length === 0, JSON.stringify(ok.errors))
  check('★ 字段齐了（比例 / 裁剪 / 类型都有默认）',
    ok.requests[0] && ok.requests[0].aspectRatio === '16:9' && ok.requests[0].crop === 'adaptive' && ok.requests[0].type === 'Illustration',
    JSON.stringify(ok.requests[0] || {}))

  const one = (images, no = 1) => imageRequestsFromPlan({ pages: [{ no, images }] })
  check('✗ ai 没给 prompt → 报错', one([{ filename: 'a.png', via: 'ai' }]).errors.length === 1)
  check('✗ web 没给 query → 报错', one([{ filename: 'a.png', via: 'web' }]).errors.length === 1)
  check('✗ user 没给 reference → 报错', one([{ filename: 'a.png', via: 'user' }]).errors.length === 1)
  check('✗ via 不在枚举里 → 报错', one([{ filename: 'a.png', via: 'dalle', prompt: 'x' }]).errors.length === 1)
  check('✗ 文件名带路径 → 报错', one([{ filename: 'sub/a.png', via: 'ai', prompt: 'x' }]).errors.length === 1)
  check('✗ 扩展名不支持 → 报错', one([{ filename: 'a.psd', via: 'ai', prompt: 'x' }]).errors.length === 1)
  check('✗ 没有文件名 → 报错', one([{ via: 'ai', prompt: 'x' }]).errors.length === 1)
  check('✗ aspect_ratio 不是 W:H → 报错', one([{ filename: 'a.png', via: 'ai', prompt: 'x', aspect_ratio: '16x9' }]).errors.length === 1)
  check('✗ 一页两张 → 报错', one([{ filename: 'a.png', via: 'ai', prompt: 'x' }, { filename: 'b.png', via: 'ai', prompt: 'x' }]).errors.length === 1)
  check('✗ 文件名重复 → 报错',
    imageRequestsFromPlan({ pages: [{ no: 1, images: [{ filename: 'a.png', via: 'ai', prompt: 'x' }] }, { no: 2, images: [{ filename: 'a.png', via: 'ai', prompt: 'x' }] }] }).errors.length === 1)
  check('✗ 全稿超过 6 张 → 报错',
    imageRequestsFromPlan({ pages: Array.from({ length: 7 }, (_, i) => ({ no: i + 1, images: [{ filename: `a${i}.png`, via: 'ai', prompt: 'x' }] })) }).errors.length === 1)
  check('★ 比例写成 16:9 能过、写成 16x9 不能',
    one([{ filename: 'a.png', via: 'ai', prompt: 'x', aspect_ratio: '16:9' }]).errors.length === 0)
}

/* ─────────────────────────────────────────────────────────────────────────
   ② 取图清单：上游 image_gen.py 的形状
   ───────────────────────────────────────────────────────────────────────── */
console.log('\n[2] 取图清单：manifest / queries')
{
  const requests = [
    req({ filename: 'cover.png', via: 'ai' }),
    req({ page: 2, filename: 'shot.png', via: 'web', query: '城市夜景', prompt: '' }),
  ]
  const man = buildImageManifest(requests, { project: '测试', colorScheme: { primary: '#123456' } })
  check('★ 清单里只有 AI 的那条（网络图走另一个脚本）', man.items.length === 1 && man.items[0].filename === 'cover.png')
  check('★ 必填四项齐全（filename/prompt/aspect_ratio/status）',
    man.items[0] && !!man.items[0].filename && !!man.items[0].prompt && !!man.items[0].aspect_ratio && man.items[0].status === 'Pending',
    JSON.stringify(man.items[0] || {}))
  check('★ 清单带着项目与色板（上游要用来配色）',
    man.project === '测试' && man.color_scheme && man.color_scheme.primary === '#123456')

  const q = buildImageQueries(requests)
  check('★ 网络图的查询清单只有 web 那一行', q.queries.length === 1 && q.queries[0].query === '城市夜景')
}

/* ─────────────────────────────────────────────────────────────────────────
   ③ 放置：§VIII 表体与锁
   ───────────────────────────────────────────────────────────────────────── */
console.log('\n[3] 取到之后：§VIII 表体与 spec_lock')
{
  const requests = [req({ filename: 'cover.png' }), req({ page: 2, filename: 'shot.png', via: 'web' })]
  const before = renderImageSection(requests, {})
  check('★ 还没取到图时表体是空的（只有表头）',
    before.split('\n').filter((l) => l.startsWith('|')).length === 2 && !before.includes('cover.png'),
    before)
  check('★ 整节都在（上游要求「整节一起出现或整节不出现」）', before.includes('## VIII. Image Resource List'))
  check('★ 表头是上游那 12 列', before.includes(`| ${IMAGE_ROW_COLUMNS.join(' | ')} |`))
  check('★ 还没取到图时锁里没有 images 段', renderLockImages(requests, {}).length === 0)

  const statuses = { 'cover.png': { status: 'Generated' }, 'shot.png': { status: 'Needs-Manual' } }
  const after = renderImageSection(requests, statuses)
  check('★ 取到的那行进了表体', after.includes('cover.png') && after.includes('Generated'))
  check('★ 没取到的那行不进表体（上游终检会判 non-terminal）', !after.includes('shot.png'), after)
  const lock = renderLockImages(requests, statuses)
  check('★ 锁里有已放置的图，路径是 images/<文件名>', lock.join('\n').includes('- p01: images/cover.png | source=ai | crop=adaptive'), lock.join('\n'))

  const pool = buildImagePool(requests, statuses)
  check('★ 池子里只有真的有文件的图', pool.length === 1 && pool[0].href === '../images/cover.png')
  check('★ 某一页的图能单独取出来', poolForPage(pool, 1).length === 1 && poolForPage(pool, 2).length === 0)

  const brief = imageBrief(pool)
  check('★ 给执行者的说明里带着引用写法与宽高要求',
    brief.includes('../images/cover.png') && brief.includes('width') && brief.includes('height'))
  check('★ 没有图时说明是空的', imageBrief([]) === '')
}

/* ─────────────────────────────────────────────────────────────────────────
   ④ 执行者引用：SVG 里 <image> 的硬规则
   ───────────────────────────────────────────────────────────────────────── */
console.log('\n[4] 引用：SVG 里 <image> 的硬规则')
{
  const pool = [{ page: 1, filename: 'cover.png', href: '../images/cover.png', via: 'ai', purpose: '封面', crop: 'adaptive', pageRole: 'local', pattern: 'P1', attribution: '', reference: '' }]
  const img = (attrs) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080"><image ${attrs}/></svg>`
  check('★ 合法的引用没有错', validateImageRefs(img('href="../images/cover.png" x="0" y="0" width="1920" height="1080"'), pool).length === 0)
  check('✗ 外链被拒', validateImageRefs(img('href="https://example.com/a.png" width="10" height="10"'), pool).length === 1)
  check('✗ 绝对路径被拒', validateImageRefs(img('href="C:/tmp/a.png" width="10" height="10"'), pool).length === 1)
  check('✗ 带查询参数被拒', validateImageRefs(img('href="../images/cover.png?v=1" width="10" height="10"'), pool).length === 1)
  check('✗ 带片段被拒', validateImageRefs(img('href="../images/cover.png#x" width="10" height="10"'), pool).length === 1)
  check('✗ 缺 width 被拒', validateImageRefs(img('href="../images/cover.png" height="10"'), pool).length === 1)
  check('✗ 宽高不是正数被拒', validateImageRefs(img('href="../images/cover.png" width="0" height="10"'), pool).length === 1)
  check('✗ 两个 href 被拒',
    validateImageRefs(img('href="../images/cover.png" xlink:href="../images/cover.png" width="10" height="10"'), pool).length === 1)
  check('✗ 不在清单里的图被拒', validateImageRefs(img('href="../images/other.png" width="10" height="10"'), pool).length === 1)
  check('★ data URI 放行（上游检查器自己验字节）',
    validateImageRefs(img('href="data:image/png;base64,iVBORw0KGgo=" width="10" height="10"'), pool).length === 0)
  const four = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080">`
    + Array.from({ length: 4 }, () => '<image href="../images/cover.png" width="10" height="10"/>').join('')
    + '</svg>'
  check('✗ 一页超过 3 张被拒', validateImageRefs(four, pool).length === 1, JSON.stringify(validateImageRefs(four, pool)))
}

/* ─────────────────────────────────────────────────────────────────────────
   ⑤ 提示词与骨架必须自洽（本轮修的根因）
   ───────────────────────────────────────────────────────────────────────── */
console.log('\n[5] 提示词与输出骨架自洽')
{
  const hint = imagePlanningHint()
  check('★ 提示词说的是「这一档已经打开了配图开关」', hint.includes('已经打开了配图开关'), hint.slice(0, 80))
  check('★ 不再是「可选，默认不要」那套口径', !hint.includes('默认不要') && !hint.includes('没有把握就不配'))
  check('★ 给了选择标准（哪些页值得一张图）', hint.includes('封面') && hint.includes('数据页'))

  const withImages = strategistSystemPrompt({ images: 'ai', style: '', anchors: {} })
  check('★ 打开了配图时提示词里带图片段', withImages.includes('## 图片'))
  check('★ ★ 骨架里真的有 images 键（没有它模型照骨架输出 → 零图片请求）',
    /"images"\s*:\s*\[\s*\{/.test(withImages), '骨架里找不到 "images": [{…}]')
  const withoutImages = strategistSystemPrompt({ style: '', anchors: {} })
  check('★ 没打开配图时提示词里没有图片段', !withoutImages.includes('## 图片（'))
}

/* ─────────────────────────────────────────────────────────────────────────
   ⑥ 配图后端配置：填错了要在**保存时**拦住
   ───────────────────────────────────────────────────────────────────────── */
console.log('\n[6] 配图配置：填错了当场拦住，并说清怎么改')
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-imgset-'))
  /* 环境对象自己拿一份：apply() 注入的是**它给的那份 env**，断言要看这份。 */
  const mk = async () => {
    const env = { ...process.env }
    const s = await createImageSettings({ dataDir: dir, env })
    return { s, env }
  }
  const WS = 'https://ws-tesbzmbjjh1uvefj.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'

  /* 上游 backend_qwen.py 只认 qwen-image-2.0-pro。 */
  {
    const { s } = await mk()
    let err = null
    try { await s.save({ backend: 'qwen', apiKey: 'sk-test', model: 'wan3.0-video', baseUrl: 'https://dashscope.aliyuncs.com/api/v1' }) }
    catch (e) { err = e }
    check('✗ 视频模型被拒', !!err && /视频模型/.test(String(err.detail || err.message)), String(err && (err.detail || err.message)))
    check('★ 错误里说了下一步（换个图片模型）', !!err && /qwen-image/.test(String(err.detail || err.message)))
  }
  {
    const { s } = await mk()
    let err = null
    try { await s.save({ backend: 'qwen', apiKey: 'sk-test', model: 'qwen-image-2.1-pro', baseUrl: 'https://dashscope.aliyuncs.com/api/v1' }) }
    catch (e) { err = e }
    check('✗ qwen 档填了白名单外的模型被拒', !!err && /qwen-image-2\.0-pro/.test(String(err.detail || err.message)), String(err && (err.detail || err.message)))
    check('★ 错误里指了路（换 OpenAI 兼容后端）', !!err && /OpenAI/.test(String(err.detail || err.message)))
  }
  {
    const { s } = await mk()
    let err = null
    try { await s.save({ backend: 'qwen', apiKey: 'sk-test', model: 'qwen-image-2.0-pro', baseUrl: WS }) }
    catch (e) { err = e }
    check('✗ qwen 档配了兼容模式地址被拒（上游会拼出不存在的路径）', !!err && /api\/v1/.test(String(err.detail || err.message)), String(err && (err.detail || err.message)))
  }
  {
    /* 工作空间网关（OpenAI 兼容）+ 它的图像模型：这一档应当放行。 */
    const { s, env } = await mk()
    const st = await s.save({ backend: 'openai', apiKey: 'sk-test', model: 'qwen-image-2.1-pro', baseUrl: WS })
    check('★ OpenAI 兼容后端 + 工作空间地址 + 图像模型 → 放行', st && st.backend === 'openai' && st.model === 'qwen-image-2.1-pro', JSON.stringify(st))
    check('★ 存下来的配置立刻注入了进程环境', env.OPENAI_MODEL === 'qwen-image-2.1-pro' && env.IMAGE_BACKEND === 'openai',
      `${env.IMAGE_BACKEND} / ${env.OPENAI_MODEL}`)
    const cap = s.capability()
    check('★ 能力判定：就绪', cap.ready === true, JSON.stringify(cap))
    check('★ 能力里带着生效的地址与模型（前端要显示）', cap.baseUrl === WS && cap.model === 'qwen-image-2.1-pro')
    /* 配错时不能还报「就绪」—— 前端会据此显示 AI 配图可用。 */
    env.OPENAI_MODEL = 'wan3.0-video'
    const bad = s.capability()
    check('✗ 配错的能力判定：不就绪，且说清怎么改', bad.ready === false && /视频模型/.test(String(bad.reason)), JSON.stringify(bad))
    env.OPENAI_MODEL = 'qwen-image-2.1-pro'
  }
  {
    /* 没有配置时要说清「为什么没有图」，而不是静默跳过。 */
    const s = await createImageSettings({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wd-imgset2-')), env: { ...process.env, IMAGE_BACKEND: '', OPENAI_MODEL: '', OPENAI_BASE_URL: '' } })
    const r = await acquireImages({ project: { imagesDir: '' }, requests: [req()], mode: 'ai', env: { IMAGE_BACKEND: '' } })
    check('★ 没配后端时给出可执行的提示', r.warnings.some((w) => /IMAGE_BACKEND/.test(w)), JSON.stringify(r.warnings))
    check('★ 那张图记成 Needs-Manual（终态，不留 Pending）', r.statuses['cover.png'] && r.statuses['cover.png'].status === 'Needs-Manual')
    check('★ 没取到图就不进池子', r.pool.length === 0)
  }
  {
    /* ★ **模型名不存在**时，「测试连接」要当场说清，并列出这个端点可用的图像模型。
       （实测踩到：工作空间端点里填了 `qwen-mt-image-2.0` —— 端点的 /models 里
        根本没有这个模型（qwen-mt-* 都是文本模型），取图直接 404，
        而上游的报错只有一句没有信息量的英文。） */
    const fakeFetch = async (url) => {
      if (String(url).endsWith('/models')) {
        return {
          ok: true, status: 200,
          async json() { return { data: [{ id: 'qwen-image-2.1-pro' }, { id: 'wan2.7-image' }, { id: 'qwen-mt-plus' }] } },
          async text() { return '' },
        }
      }
      return { ok: true, status: 400, async text() { return 'prompt is required' } }
    }
    const env = {
      ...process.env, IMAGE_BACKEND: 'openai', OPENAI_API_KEY: 'sk-test',
      OPENAI_BASE_URL: 'https://example.test/compatible-mode/v1', OPENAI_MODEL: 'qwen-mt-image-2.0',
    }
    const s = await createImageSettings({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wd-imgmodel-')), env, fetchImpl: fakeFetch })
    const draft = { backend: 'openai', baseUrl: 'https://example.test/compatible-mode/v1', model: 'qwen-mt-image-2.0' }
    let err = null
    try { await s.test(draft) } catch (e) { err = e }
    const msg = String((err && (err.detail || err.message)) || '')
    check('★ 模型名不存在时当场拦下（不再等到取图才 404）', !!err && /没有模型/.test(msg), msg)
    check('★ 报错里列出这个端点可用的图像模型', /qwen-image-2\.1-pro/.test(msg), msg)
    /* 模型名在列表里 → 放行（别把好配置也拦了）。 */
    let err2 = null
    try { await s.test({ ...draft, model: 'qwen-image-2.1-pro' }) } catch (e) { err2 = e }
    check('★ 模型名在端点列表里时照常放行', !err2 || !/没有模型/.test(String(err2.detail || err2.message || '')), String(err2 && (err2.detail || err2.message)))
  }
  {
    /* ★★ 同样的校验要发生在**保存**时，不只是「测试连接」时。
       实测踩到：用户在网页里把配图模型改成 `qwen-mt-image-2.0`（端点上根本没
       这个模型 —— qwen-mt-* 全是文本模型），保存成功，然后跑完整稿才发现
       一张图都没有。生成一稿要 2~3 分钟，白等。

       保存是用户的主动动作，当场拦下最省事。 */
    const fakeFetch = async (url) => {
      if (String(url).endsWith('/models')) {
        return {
          ok: true, status: 200,
          async json() { return { data: [{ id: 'qwen-image-2.1-pro' }, { id: 'wan2.7-image' }, { id: 'qwen-mt-plus' }] } },
          async text() { return '' },
        }
      }
      return { ok: true, status: 400, async text() { return 'prompt is required' } }
    }
    const env = { ...process.env }
    const s = await createImageSettings({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wd-imgsave-')), env, fetchImpl: fakeFetch })
    let err = null
    try {
      await s.save({ backend: 'openai', apiKey: 'sk-test', baseUrl: 'https://example.test/compatible-mode/v1', model: 'qwen-mt-image-2.0' })
    } catch (e) { err = e }
    const msg = String((err && (err.detail || err.message)) || '')
    check('★★ 保存时就拦下端点上不存在的模型名', !!err && /没有模型/.test(msg), msg)
    check('★★ 保存时的报错列出可用的图像模型', /qwen-image-2\.1-pro/.test(msg), msg)
    check('★★ 保存时的报错指了路（换一个再试）', /换/.test(msg), msg)
    /* 模型名在列表里 → 照常存（别把好配置也拦了）。 */
    const s2 = await createImageSettings({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wd-imgsave2-')), env: { ...process.env }, fetchImpl: fakeFetch })
    const st = await s2.save({ backend: 'openai', apiKey: 'sk-test', baseUrl: 'https://example.test/compatible-mode/v1', model: 'qwen-image-2.1-pro' })
    check('★★ 模型名在端点列表里时照常保存', !!st && st.model === 'qwen-image-2.1-pro', JSON.stringify(st))
    /* 端点不提供 /models 时不能因此拦人 —— 查不到 ≠ 不存在。 */
    const noModelsFetch = async (url) => {
      if (String(url).endsWith('/models')) return { ok: false, status: 404, async text() { return 'nope' } }
      return { ok: true, status: 400, async text() { return 'prompt is required' } }
    }
    const s3 = await createImageSettings({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wd-imgsave3-')), env: { ...process.env }, fetchImpl: noModelsFetch })
    let err3 = null
    try {
      await s3.save({ backend: 'openai', apiKey: 'sk-test', baseUrl: 'https://example.test/compatible-mode/v1', model: 'some-model' })
    } catch (e) { err3 = e }
    check('★★ 端点没有 /models 时不拦人（查不到 ≠ 不存在）', !err3, String(err3 && (err3.detail || err3.message)))
  }
  {
    /* ★★★ 「一张图都没成」必须说出来。
       上游对**永久错误**是逐行处理的 —— 那一行变 Needs-Manual，脚本本身照样
       退出 0（image_gen.py:908「Permanent model or request errors fail only
       their own row」）。所以宿主拿到的 ok=true，**一行警告都不会产生**：
       用户选着「AI 配图」、等了两三分钟，稿子里一张图都没有，界面上只字未提。

       这条断言盯的就是那个「只字未提」。 */
    const env = {
      IMAGE_BACKEND: 'openai', OPENAI_API_KEY: 'sk-test',
      OPENAI_BASE_URL: 'https://example.test/compatible-mode/v1', OPENAI_MODEL: 'qwen-mt-image-2.0',
    }
    const project = {
      imagesDir: '',
      /* 模拟上游：脚本退出 0，但每一行都 Needs-Manual（404）。 */
      async generateImages(manifest) {
        return {
          ok: true,
          items: manifest.items.map((it) => ({ filename: it.filename, status: 'Needs-Manual', last_error: 'Permanent backend error: OpenAI image generation failed (404): ' })),
          output: '',
        }
      },
    }
    const r = await acquireImages({ project, requests: [req()], mode: 'ai', env })
    check('★★★ 一张图都没成时必须报警（以前一声不吭）',
      r.warnings.some((w) => /一张都没成/.test(w)), JSON.stringify(r.warnings))
    check('★★★ 报警里说了要了几张', r.warnings.some((w) => /1 张/.test(w)), JSON.stringify(r.warnings))
    check('★★★ 报警里点了模型名（404 最常见的原因是模型名不存在）',
      r.warnings.some((w) => /qwen-mt-image-2\.0/.test(w)), JSON.stringify(r.warnings))
    check('★★★ 报警里指了路（去哪儿改）',
      r.warnings.some((w) => /测试连接/.test(w)), JSON.stringify(r.warnings))
    check('★★★ 那张图记成 Needs-Manual（终态）', r.statuses['cover.png'] && r.statuses['cover.png'].status === 'Needs-Manual')
    check('★★★ 没取到图就不进池子', r.pool.length === 0)
  }
  {
    /* 成了一部分也要说 —— 用户要知道有几页没图。 */
    const env = { IMAGE_BACKEND: 'openai', OPENAI_API_KEY: 'sk-test', OPENAI_BASE_URL: 'https://example.test/v1', OPENAI_MODEL: 'qwen-image-2.1-pro' }
    const project = {
      imagesDir: '',
      async generateImages(manifest) {
        return {
          ok: true,
          items: manifest.items.map((it, i) => (i === 0
            ? { filename: it.filename, status: 'Generated' }
            : { filename: it.filename, status: 'Needs-Manual', last_error: 'boom' })),
          output: '',
        }
      },
    }
    const r = await acquireImages({ project, requests: [req(), req({ filename: 'p2.png' })], mode: 'ai', env })
    check('★★★ 只成了一部分时也要说出来', r.warnings.some((w) => /只成了 1\/2/.test(w)), JSON.stringify(r.warnings))
  }
  fs.rmSync(dir, { recursive: true, force: true })
}

/* ─────────────────────────────────────────────────────────────────────────
   可选：真取图（要外部服务 + 要花钱，默认不做）
   -------------------------------------------------------------------------
   用法：WIZDECK_IMAGES_LIVE=1 node scripts/test-images.mjs
   需要 data/image-settings.json 里有一个**能用的**配图后端。
   ───────────────────────────────────────────────────────────────────────── */
if (process.env.WIZDECK_IMAGES_LIVE === '1') {
  console.log('\n[7] 可选：真取图（联网 + 花钱）')
  const { startServer, tempDir } = await import('./lib/server.mjs')
  /* 把仓库里的配图配置复制到这台测试服务器的数据目录里 —— 它只认自己的 dataDir。 */
  const dataDir = tempDir('wizdeck-images-live-')
  const src = path.resolve('data', 'image-settings.json')
  if (!fs.existsSync(src)) {
    console.log('  · 没有 data/image-settings.json —— 跳过（先在网页里配好配图后端）')
  } else {
    fs.copyFileSync(src, path.join(dataDir, 'image-settings.json'))
    const srv = await startServer({ dataDir })
    try {
      const health = await (await fetch(`${srv.url}/api/v1/health`)).json()
      const cap = (health.assets || {}).images || {}
      check('★ 配图后端已就绪', cap.ready === true, JSON.stringify(cap))
      if (cap.ready) {
        const { createPmProject } = await import('../server/core/pm-project.mjs')
        const { pythonCandidates, probePython } = await import('../server/core/python.mjs')
        /* 找得到能用的 Python 才做真取图 —— 上游脚本是 Python 写的。 */
        let py = ''
        for (const cand of pythonCandidates({ root: process.cwd(), envValue: process.env.WIZDECK_PYTHON || '' })) {
          const p = await probePython(cand)
          if (p.ok) { py = cand; break }
        }
        if (!py) {
          console.log('  · 这台机器上没有能用的 Python —— 跳过真取图')
        } else {
          /* 取图脚本只认环境变量 —— 这里把配置注入到**本进程**（宿主里是
             服务进程注入的，机制一样：createImageSettings.apply()）。 */
          const { createImageSettings } = await import('../server/core/image-settings.mjs')
          const settings = await createImageSettings({ dataDir, env: process.env })
          settings.apply()
          const project = await createPmProject({ root: process.cwd(), pythonPath: py, baseDir: path.join(dataDir, 'pm'), name: 'image-live' })
          if (!project || project.ok === false) {
            check('✗ 上游项目起不来', false, String(project && project.reason))
          } else {
            const r = await acquireImages({
              project,
              requests: [req({ filename: 'live_cover.png' })],
              mode: 'ai',
              plan: { project_name: '图片链路回归', colors: { primary: '#2F80ED' }, design_style: 'soft-rounded' },
            })
            check('★ 真取到一张图', r.pool.length === 1, JSON.stringify(r.statuses) + ' ' + JSON.stringify(r.warnings))
            check('★ 状态是终态 Generated', r.statuses['live_cover.png'] && r.statuses['live_cover.png'].status === 'Generated', JSON.stringify(r.statuses))
            check('★ 文件真的落盘了',
              !!project.imagesDir && fs.existsSync(path.join(project.imagesDir, 'live_cover.png')))
          }
        }
      }
    } finally {
      await srv.stop()
    }
  }
}

console.log(`\n${failures.length ? '✗' : '✓'} ${pass} 条通过${failures.length ? ` · ${failures.length} 条失败：${failures.join('、')}` : ''}`)
process.exit(failures.length === 0 ? 0 : 1)
