#!/usr/bin/env node
/* ============================================================================
   scripts/test-assets.mjs — 品牌 / 图片 / 旁白三层的能力回归
   ----------------------------------------------------------------------------
   这一轮把上游 ppt-master 的三层里宿主缺的两层补上：

     · **brand（身份）** —— 21 家品牌工作区。颜色覆盖 style 的 fallback，
       身份规则（语气 / 图标家族 / 字体）进每一页的提示词。
     · **images（素材）** —— 规划器提议 → 上游脚本取图 → 图片池 → 逐页引用 →
       按上游的硬规则校验（项目内相对路径、显式宽高、清单内文件）。
     · **narration（旁白）** —— 备注 → TTS → 音频嵌进 .pptx。

   盯的是**契约**，不是画面：
     1. 品牌目录是上游那 21 家，色板优先级是 brand > style > 主题；
     2. §VIII 是上游的 12 列，锁里的 images 段是上游的写法；
     3. 图片引用按上游的口径拒（外链 / 绝对路径 / 不在清单里 / 缺宽高）；
     4. 旁白默认走免 key 的 edge，没有 key 的后端要说清楚缺什么。

   用法：node scripts/test-assets.mjs
   ========================================================================== */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ROOT } from './lib/server.mjs'
import { brandCatalog, getBrand, brandBrief, brandPalette } from '../server/core/brands.mjs'
import { buildContract } from '../server/core/theme.mjs'
import { THEMES } from '../server/core/build-deck.mjs'
import {
  buildImageManifest, imageRequestsFromPlan, imageRow, patchImageRows, patchImageSection, patchLockImages,
  renderLockImages, validateImageRefs, normalizeImageMode, placedRequests, IMAGE_ROW_COLUMNS,
} from '../server/core/images.mjs'
import { narrationCapability } from '../server/core/narration.mjs'
import { createImageSettings } from '../server/core/image-settings.mjs'
import { parsePlan, planAnchors, renderDesignSpec, renderSpecLock, buildArtifacts } from '../server/core/strategist.mjs'
import { createPipeline } from '../server/core/pipeline.mjs'

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `   ${detail}` : '')) }
}

const SIZE = { width: 1920, height: 1080 }

/* ── 品牌层 ──────────────────────────────────────────────────────────────── */
console.log('\n— 品牌工作区（上游 21 家）—')
const brands = brandCatalog(ROOT)
check('品牌目录读得到（上游 brands_index.json）', brands.length >= 20, `读到 ${brands.length} 家`)
check('目录里有 mckinsey', brands.some((b) => b.id === 'mckinsey'))
check('目录里有中文品牌（中国电建 / 中汽研）', brands.some((b) => b.id === '中国电建') && brands.some((b) => b.id === '中汽研'))

const mck = getBrand(ROOT, 'mckinsey')
check('mckinsey 的主色是 #051C2C', !!mck && mck.primaryColor === '#051C2C', mck && mck.primaryColor)
check('mckinsey 的强调色是 #2251FF', !!mck && !!mck.colors.accent && mck.colors.accent.hex === '#2251FF')
check('mckinsey 的字体被解析出来', !!mck && !!mck.typography.title)
const brief = brandBrief(mck)
check('品牌简报里有强调色要稀有的纪律', /稀有/.test(brief))
check('品牌简报里有图标家族', /图标/.test(brief))

const bp = brandPalette(mck)
check('品牌色板映射到契约角色', !!bp && bp.roles.accent === '#2251FF' && bp.roles.dominant === '#051C2C')

const withBrand = buildContract({
  theme: THEMES.brand,
  outline: [],
  height: 1080,
  brand: bp,
})
check('契约的色板来源记成 brand', withBrand.paletteSource === 'brand', withBrand.paletteSource)
check('品牌色覆盖了契约的强调色', withBrand.roles.accent === '#2251FF', withBrand.roles.accent)
const withoutBrand = buildContract({ theme: THEMES.brand, outline: [], height: 1080 })
check('不指定品牌时还是主题配色', withoutBrand.paletteSource === 'theme', withoutBrand.paletteSource)

const anchors = planAnchors({ theme: 'brand', brand: 'mckinsey', height: 1080, root: ROOT })
check('规划锚点带上了品牌简报', !!(anchors.brandBrief && anchors.brandBrief.length))
check('规划锚点的强调色来自品牌', anchors.colorRoles.accent === '#2251FF', anchors.colorRoles.accent)

/* ── 图片层 ──────────────────────────────────────────────────────────────── */
console.log('\n— 图片：规划 → 清单 → 校验 —')
const plan = {
  pages: [
    { no: 1, images: [{ filename: 'cover_bg.png', purpose: '封面主视觉', via: 'ai', prompt: '一张极简的封面插画', aspect_ratio: '16:9', crop: 'adaptive', pattern: 'P1 单视觉' }] },
    { no: 2, images: [{ filename: 'chart_note.jpg', purpose: '数据说明配图', via: 'web', query: '数据可视化', aspect_ratio: '4:3' }] },
  ],
}
const req = imageRequestsFromPlan(plan)
check('合法的图片请求被收下', req.errors.length === 0 && req.requests.length === 2, req.errors.join('；'))
check('请求带着页号', req.requests[0] && req.requests[0].page === 1)
check('引用路径是上游写法 ../images/x.png', (buildImageManifest(req.requests, {}), req.requests[0] && `../images/${req.requests[0].filename}`) === '../images/cover_bg.png')

const bad = imageRequestsFromPlan({
  pages: [
    { no: 1, images: [{ filename: 'a/b.png', via: 'ai', prompt: 'x' }] },
    { no: 2, images: [{ filename: 'c.png', via: 'ai' }] },
    { no: 3, images: [{ filename: 'd.png', via: 'magic' }] },
  ],
})
check('文件名带路径被拒', bad.errors.some((e) => /裸文件名/.test(e)))
check('AI 配图缺 prompt 被拒', bad.errors.some((e) => /prompt/.test(e)))
check('非法的获取方式被拒', bad.errors.some((e) => /获取方式/.test(e)))

const manifest = buildImageManifest(req.requests, { project: 'x', colorScheme: { primary: '#000000' } })
check('AI 清单只含 AI 那张', manifest.items.length === 1 && manifest.items[0].filename === 'cover_bg.png')
check('清单四项必填齐全', manifest.items[0].filename && manifest.items[0].prompt && manifest.items[0].aspect_ratio && manifest.items[0].status)

const row = imageRow(req.requests[0], { 'cover_bg.png': { status: 'Generated' } })
check('§VIII 是上游的 12 列', row.split('|').length - 2 === IMAGE_ROW_COLUMNS.length, `列数 ${row.split('|').length - 2}`)
check('状态取到了真实值', /\| Generated \|/.test(row))
check('Type 不是 Source（那是「只喂衍生物」的素材类型）', /\| Illustration \|/.test(row) && !/\| Source \|/.test(row))

const statuses = {
  'cover_bg.png': { status: 'Generated' },
  'chart_note.jpg': { status: 'Sourced', attribution: '© 某人 / Wikimedia / CC BY-SA 4.0' },
}
const lockLines = renderLockImages(req.requests, statuses)
const lockEntries = lockLines.filter((l) => /^- p\d+/.test(l))
check('锁里只放真的取到的图', lockLines[0] === '## images' && lockEntries.length === 2, `条目 ${lockEntries.length}`)
check('锁里的图路径是 images/x.png', lockLines.some((l) => l.includes('images/cover_bg.png | source=ai | crop=adaptive')))

const specText = [
  '<!-- ppt-master-schema: design-spec/v1 -->',
  '# X - Design Spec',
  '',
  '## I. Project Information',
  '',
  '| Item | Value |',
  '| --- | --- |',
  '| AI Image Acquisition Path | not applicable |',
  '',
  '## VIII. Image Resource List',
  '',
  `| ${IMAGE_ROW_COLUMNS.join(' | ')} |`,
  `| ${IMAGE_ROW_COLUMNS.map(() => '---').join(' | ')} |`,
  '| old.png | | | | Source | | adaptive | ai | Pending | — | none | local |',
  '',
  '## IX. Content Outline',
].join('\n')
const patched = patchImageRows(specText, req.requests, statuses)
check('§VIII 的表体被换成真实状态', /\| Generated \|/.test(patched) && !/old\.png/.test(patched))
check('§VIII 之后的章节没被动', /## IX\. Content Outline/.test(patched))

/* 取图之后：三处要一起对齐（§VIII 表体 / §I 闸门行 / §III 的 AI Image Strategy）。 */
const patchedAll = patchImageSection(specText, req.requests, statuses)
check('§I 的 AI Image Acquisition Path 被写成 api', /\|\s*AI Image Acquisition Path\s*\|\s*api\s*\|/.test(patchedAll))
check('§III 补上了 AI Image Strategy', /### AI Image Strategy/.test(patchedAll))
check('没取到的图不进 §VIII', !/chart_note\.jpg/.test(patchImageSection(specText, req.requests, { 'cover_bg.png': { status: 'Generated' } })))

const patchedLock = patchLockImages('## colors\n\n- primary: #000000\n', req.requests, statuses)
check('锁里多出 images 段', /## images/.test(patchedLock) && /images\/cover_bg\.png/.test(patchedLock))
check('锁里原有内容还在', /- primary: #000000/.test(patchedLock))

console.log('\n— 图片引用的硬规则（上游口径）—')
const okSvg = '<svg xmlns="http://www.w3.org/2000/svg"><image href="../images/cover_bg.png" x="0" y="0" width="1920" height="1080" preserveAspectRatio="xMidYMid slice"/></svg>'
check('合规的引用不被挑', validateImageRefs(okSvg, [{ filename: 'cover_bg.png' }]).length === 0, validateImageRefs(okSvg, [{ filename: 'cover_bg.png' }]).join('；'))
check('外链 http 被拒', validateImageRefs('<image href="http://x/a.png" width="10" height="10"/>', []).some((e) => /外链/.test(e)))
check('file:// 被拒', validateImageRefs('<image href="file:///C:/a.png" width="10" height="10"/>', []).some((e) => /外链/.test(e)))
check('绝对路径被拒', validateImageRefs('<image href="C:/a.png" width="10" height="10"/>', []).some((e) => /绝对路径/.test(e)))
check('不在清单里的文件被拒', validateImageRefs('<image href="../images/other.png" width="10" height="10"/>', [{ filename: 'cover_bg.png' }]).some((e) => /不在本次的图片清单/.test(e)))
check('缺 width/height 被拒', validateImageRefs('<image href="../images/cover_bg.png"/>', [{ filename: 'cover_bg.png' }]).length >= 2)
check('两个 href 被拒', validateImageRefs('<image href="../images/a.png" xlink:href="../images/a.png" width="10" height="10"/>', []).some((e) => /恰好一个 href/.test(e)))

check('取图方式默认是关', normalizeImageMode(undefined) === 'off')
check('取图方式认得 ai/web/auto', normalizeImageMode('ai') === 'ai' && normalizeImageMode('web') === 'web' && normalizeImageMode({ enabled: true }) === 'auto')

/* ── 旁白层 ──────────────────────────────────────────────────────────────── */
console.log('\n— 旁白 —')
const cap = narrationCapability({ env: {} })
check('默认后端是 edge（免 key）', cap.provider === 'edge' && cap.ok)
check('edge 有默认音色', cap.voice === 'zh-CN-XiaoxiaoNeural', cap.voice)
const cap2 = narrationCapability({ provider: 'elevenlabs', env: {} })
check('云端后端缺 key 时说清楚缺什么', !cap2.ok && cap2.missing.includes('ELEVENLABS_API_KEY'), cap2.reason)
const cap3 = narrationCapability({ provider: 'minimax', env: { MINIMAX_API_KEY: 'x' } })
check('配了 key 就绪', cap3.ok)

/* ── 规划层接线 ──────────────────────────────────────────────────────────── */
console.log('\n— 规划层接线 —')
const raw = {
  project_name: '带图与品牌的稿子',
  communication: {
    audience: '学生', communication_intent: '讲清楚', audience_outcome: '会算',
    core_message: '一句话', delivery_context: '课堂', artifact_afterlife: '讲义',
  },
  reading_mode: 'balanced', mode: 'instructional', content_strategy: '紧贴原文',
  design_style: '清晰', icon_library: '', theme_name: '默认', tone: '克制',
  layout: { hierarchy_direction: '自上而下', composition_tendency: '一个重心', cross_page_continuity: '标题位置一致', spacing_posture: '随节奏', spacing_anchors: ['96px'] },
  pages: [
    { no: 1, kind: 'cover', title: '封面', rhythm: 'anchor', audience_move: 'a→b', relationships: 'none', core_message: 'm', content: ['x'],
      images: [{ filename: 'cover_bg.png', purpose: '封面主视觉', via: 'ai', prompt: '极简封面插画', aspect_ratio: '16:9' }] },
    { no: 2, kind: 'bullets', title: '要点', rhythm: 'dense', audience_move: 'a→b', relationships: 'none', core_message: 'm', content: ['y'] },
  ],
}
const parsed = parsePlan(raw, { anchors, catalog: { chart: new Set(), table: new Set() }, pages: 2, root: ROOT })
check('规划里有图片请求', parsed.ok && parsed.plan.images.length === 1, parsed.errors.join('；'))
const spec = renderDesignSpec(parsed.plan, { size: SIZE, format: 'ppt169', root: ROOT, language: 'zh-Hans' })
check('§I 的 AI Image Acquisition Path 写成 api（上游 image_gen.py 的闸门）', /\|\s*AI Image Acquisition Path\s*\|\s*api\s*\|/.test(spec))
const lock = renderSpecLock(parsed.plan, { size: SIZE, format: 'ppt169', root: ROOT, language: 'zh-Hans', imageStatuses: { 'cover_bg.png': { status: 'Generated' } } })
check('锁里有 images 段（上游写法）', /## images/.test(lock) && /images\/cover_bg\.png \| source=ai \| crop=adaptive/.test(lock))

/* 带 AI 配图的两份产物要过**上游自己的 schema**：
   §VIII 出现 ai 行时，§III 必须有「### AI Image Strategy」子标题
   （vendor templates/schemas/design_spec.schema.json:72-85）。 */
const art = buildArtifacts(parsed.plan, { size: SIZE, format: 'ppt169', root: ROOT, language: 'zh-Hans', narration: true })
check('带图的两份产物过上游 schema', art.ok, art.errors.slice(0, 4).join('；'))
check('§III 有 AI Image Strategy（上游的条件规则）', /### AI Image Strategy/.test(art.designSpec))
check('§I 的 Narration Audio 跟着开关走', /Narration Audio \| enabled/.test(art.designSpec))

/* ── 配图配置层（网页保存 → 注入进程环境 → 上游脚本与 images.mjs 同时看见）──
   探针全部走桩：这一节一次真请求都不该发出去，更不该生成任何图。 */
console.log('\n— 配图配置：网页 > 环境变量 —')
const imgDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wizdeck-image-'))
let probe = { status: 400, body: '{"code":"InvalidParameter","message":"Field text cannot be an empty string"}' }
let lastCall = { url: '', body: '' }
const fetchImpl = async (url, init) => {
  lastCall = { url, body: String(init.body || '') }
  return { status: probe.status, text: async () => probe.body }
}
const imgEnv = { IMAGE_BACKEND: 'gemini', GEMINI_API_KEY: 'env-key' }
const imgSettings = await createImageSettings({ dataDir: imgDataDir, env: imgEnv, fetchImpl, log: () => {} })

const capEnv = imgSettings.capability()
check('只有环境变量时也报事实（选了 gemini 且有 key）', capEnv.backend === 'gemini' && capEnv.ready && capEnv.source === 'env', capEnv.reason)
check('能力里不含密钥', !JSON.stringify(imgSettings.public()).includes('env-key'))

const savedImg = await imgSettings.save({ backend: 'qwen', apiKey: 'sk-saved-123456' })
check('保存后 IMAGE_BACKEND 换成网页那一份', imgEnv.IMAGE_BACKEND === 'qwen', imgEnv.IMAGE_BACKEND)
check('密钥写进上游第一个读的变量', imgEnv.QWEN_API_KEY === 'sk-saved-123456')
check('qwen 的地址默认打大陆（上游默认国际站，大陆 key 必 401）', imgEnv.QWEN_BASE_URL === 'https://dashscope.aliyuncs.com/api/v1', imgEnv.QWEN_BASE_URL)
check('保存后能力口径跟着变', savedImg.backend === 'qwen' && savedImg.ready && savedImg.source === 'web', savedImg.reason)
check('public 只说 keySet，不回密钥', savedImg.keySet === true && !JSON.stringify(savedImg).includes('sk-saved'))

const reuse = await imgSettings.save({ backend: 'qwen', apiKey: '' })
check('留空密钥沿用已保存的那把', reuse.keySet && imgEnv.QWEN_API_KEY === 'sk-saved-123456')

const probed = await imgSettings.test({ backend: 'qwen', apiKey: '' })
check('探针打的是上游那条 multimodal 路径', /services\/aigc\/multimodal-generation\/generation$/.test(lastCall.url), lastCall.url)
check('探针发的是空提示词（一次都不生成）', /"text":""/.test(lastCall.body), lastCall.body)
check('400 参数被拒 = 鉴权通过', probed.ok === true && probed.backend === 'qwen')
probe = { status: 401, body: 'InvalidApiKey' }
const rejected = await imgSettings.test({ backend: 'qwen', apiKey: '' }).catch((e) => e)
check('401 要说清是密钥被拒', rejected.code === 'image-key-rejected', rejected.code)
probe = { status: 404, body: 'no route' }
const missing = await imgSettings.test({ backend: 'qwen', apiKey: '' }).catch((e) => e)
check('404 要说清多半是没开通图像生成', missing.code === 'image-path-missing', missing.code)
const noProbe = await imgSettings.test({ backend: 'gemini', apiKey: 'g-key' }).catch((e) => e)
check('没有免生成探针的后端如实拒绝', noProbe.code === 'image-probe-unsupported' && noProbe.status === 501, noProbe.code)

const badBackend = await imgSettings.save({ backend: 'midjourney', apiKey: 'x' }).catch((e) => e)
check('不认识的后端被拒并给出可选清单', badBackend.code === 'bad-image-backend', badBackend.code)
const noKey = await imgSettings.save({ backend: 'zhipu', apiKey: '' }).catch((e) => e)
check('没有密钥时说要填哪一个', noKey.code === 'missing-image-api-key' && /ZHIPU_API_KEY/.test(noKey.detail || ''), noKey.code)

const clearedImg = await imgSettings.clear()
check('清除后部署方 export 的环境变量原样还在', imgEnv.IMAGE_BACKEND === 'gemini' && imgEnv.GEMINI_API_KEY === 'env-key', JSON.stringify(imgEnv))
check('清除后网页写进去的那几个键被抹掉', !imgEnv.QWEN_API_KEY && !imgEnv.QWEN_BASE_URL)
check('清除后落盘文件也没了', !(await fs.readFile(path.join(imgDataDir, 'image-settings.json'), 'utf8').catch(() => '')))
check('清除后能力回到环境变量', clearedImg.backend === 'gemini' && clearedImg.source === 'env', clearedImg.reason)

/* 上游也认别名（qwen 读 QWEN_API_KEY 或 DASHSCOPE_API_KEY）。 */
const aliasSettings = await createImageSettings({ dataDir: imgDataDir, env: { IMAGE_BACKEND: 'qwen', DASHSCOPE_API_KEY: 'alias-key' }, fetchImpl, log: () => {} })
check('别名密钥也算就绪（DASHSCOPE_API_KEY）', aliasSettings.capability().ready && aliasSettings.capability().keyEnv === 'DASHSCOPE_API_KEY')
const unknown = await createImageSettings({ dataDir: imgDataDir, env: { IMAGE_BACKEND: 'midjourney' }, fetchImpl, log: () => {} })
check('不认得的后端要说清可用的是哪些', !unknown.capability().ready && /可用/.test(unknown.capability().reason), unknown.capability().reason)
const blankSettings = await createImageSettings({ dataDir: path.join(imgDataDir, 'nothing'), env: {}, fetchImpl, log: () => {} })
check('什么都没配时说清会自动跳过 AI 配图', !blankSettings.capability().ready && /跳过/.test(blankSettings.capability().reason), blankSettings.capability().reason)
const disabled = await createImageSettings({ dataDir: imgDataDir, env: {}, enabled: false, fetchImpl, log: () => {} })
check('服务端关掉网页配置时配图也一并关掉', (await disabled.save({ backend: 'qwen', apiKey: 'k' }).catch((e) => e)).code === 'ai-config-disabled')
await fs.rm(imgDataDir, { recursive: true, force: true })

/* ── 死路径清掉 ──────────────────────────────────────────────────────────── */
console.log('\n— 死路径 —')
const pipe = createPipeline({})
check('pipeline.outline 已移除', typeof pipe.outline === 'undefined')

console.log(`\n${failures.length ? '✗' : '✓'} ${pass} 项通过${failures.length ? `，${failures.length} 项失败` : ''}`)
if (failures.length) {
  for (const f of failures) console.log('  - ' + f)
  process.exit(1)
}
