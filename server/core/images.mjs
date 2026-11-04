/* ============================================================================
   server/core/images.mjs — 图片资产：规划 → 取图 → 池子 → 提示词 → 校验
   ----------------------------------------------------------------------------
   上游把图片当成**规划期定下、执行期引用**的一件事，链条是：

     规划（Strategist）  →  §VIII Image Resource List（12 列表）+ spec_lock §images
     取图（Step 5）      →  image_gen.py（AI）/ image_search.py（网络）
     执行（Executor）    →  SVG 里写 `<image href="../images/x.png" …>`
     后处理（Step 7.2）  →  finalize_svg.py 把引用转成 data URI（预览）
     导出                →  svg_to_pptx.py 从 svg_output/ 直接取图嵌进 PPTX

   宿主原来整条链是空的：design_spec §VIII 永远是一张空表，SVG 里带图片会被
   宿主自己的校验器拒掉（只禁了 http 外链），于是稿子里一张图都没有 ——
   这是「用原 ppt-master 生成原生 PPT」最明显的观感缺口。

   这一层把上游的契约搬过来，但**不替上游做决定**：
     · 哪些页要图、图是 AI 还是网络来的 —— 规划器说了算（plan.pages[].images）；
     · 真的取图 —— 走上游自己的脚本（image_gen.py / image_search.py）；
     · 引用的合法性 —— 按上游的硬规则校验（项目内相对路径、显式宽高、唯一 href）。

   为什么引用写 `../images/x.png`：上游的路径基准是**SVG 文件自己的目录**
   （scripts/resource_paths.py:266），且解析后必须留在项目根内；SVG 在
   `<project>/svg_output/`、图在 `<project>/images/`，所以相对路径就是
   `../images/x.png`（上游 references/svg-image-embedding.md:47 也是这个写法）。
   ========================================================================== */
import fs from 'node:fs'
import path from 'node:path'

/** 上游 §VIII 的 12 列表头（design_spec_reference.md:151）。 */
export const IMAGE_ROW_COLUMNS = [
  'Filename', 'Dimensions', 'Ratio', 'Purpose', 'Type', 'Image pattern',
  'Crop Policy', 'Acquire Via', 'Status', 'Reference', 'text_policy', 'page_role',
]

/** 允许的 Acquire Via（上游 strategist-image.md:9）。 */
export const IMAGE_VIAS = ['ai', 'web', 'user', 'placeholder']
/** 允许的 Crop Policy。 */
export const IMAGE_CROPS = ['adaptive', 'no-crop']
/** 允许的 Status（上游 svg-image-embedding.md:19-30）。 */
export const IMAGE_STATUSES = [
  'Pending', 'Failed', 'Needs-Selection', 'Generated', 'Sourced',
  'Needs-Manual', 'Existing', 'Placeholder',
]

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|tiff?)$/i

const clean = (v) => String(v == null ? '' : v).trim()
const clip = (v, n) => clean(v).slice(0, n)

/* ── 规划 → 请求 ─────────────────────────────────────────────────────────── */

/**
 * 从计划里抽出图片请求。
 * 规划器给的每条：{filename, purpose, via, prompt|query, aspect_ratio, crop, pattern}
 * 宿主的语义校验在这里做（文件名要裸名、via 要在枚举里、AI 要有 prompt、
 * 网络图要有 query、每页最多一张、全稿最多 6 张）。
 *
 * @param {object} plan 规划产物
 * @returns {{requests: Array, errors: string[]}}
 */
export function imageRequestsFromPlan(plan) {
  const errors = []
  const requests = []
  const seen = new Set()
  let total = 0
  for (const page of (plan && plan.pages) || []) {
    const list = Array.isArray(page.images) ? page.images : []
    if (list.length > 1) errors.push(`第 ${page.no} 页最多一张图（上游一张版式配一张图）`)
    for (const raw of list.slice(0, 1)) {
      total += 1
      const item = raw && typeof raw === 'object' ? raw : {}
      const filename = clean(item.filename)
      const via = clean(item.via).toLowerCase()
      if (!filename) { errors.push(`第 ${page.no} 页的图没有文件名`); continue }
      if (!IMAGE_EXT.test(filename)) { errors.push(`第 ${page.no} 页的图「${filename}」不是受支持的图片格式`); continue }
      if (/[\/\\:]/.test(filename) || filename === '.' || filename === '..') {
        errors.push(`第 ${page.no} 页的图「${filename}」必须是裸文件名（不能带路径）`)
        continue
      }
      const key = filename.toLowerCase()
      if (seen.has(key)) { errors.push(`图片文件名重复：${filename}`); continue }
      seen.add(key)
      if (!IMAGE_VIAS.includes(via)) {
        errors.push(`第 ${page.no} 页的图「${filename}」的获取方式必须是 ${IMAGE_VIAS.join(' / ')}`)
        continue
      }
      const prompt = clip(item.prompt, 600)
      const query = clip(item.query, 200)
      if (via === 'ai' && !prompt) { errors.push(`第 ${page.no} 页的图「${filename}」要走 AI 配图，必须给 prompt`); continue }
      if (via === 'web' && !query) { errors.push(`第 ${page.no} 页的图「${filename}」要走网络搜图，必须给 query`); continue }
      if (via === 'user' && !clean(item.reference)) {
        errors.push(`第 ${page.no} 页的图「${filename}」标注为用户自带，必须写 reference（文件在哪）`)
        continue
      }
      const ratio = clean(item.aspect_ratio) || '16:9'
      if (!/^\d+(\.\d+)?:\d+(\.\d+)?$/.test(ratio)) {
        errors.push(`第 ${page.no} 页的图「${filename}」的 aspect_ratio 必须是 W:H`)
        continue
      }
      requests.push({
        page: Number(page.no) || 0,
        filename,
        via,
        prompt,
        query,
        purpose: clip(item.purpose, 120) || `第 ${page.no} 页配图`,
        aspectRatio: ratio,
        crop: IMAGE_CROPS.includes(clean(item.crop)) ? clean(item.crop) : 'adaptive',
        pattern: clip(item.pattern, 60) || '自由构图（规划器未指定版式）',
        pageRole: clean(item.page_role) === 'hero_page' ? 'hero_page' : 'local',
        textPolicy: clean(item.text_policy) === 'embedded' ? 'embedded' : 'none',
        reference: clip(item.reference, 200),
        /* Type 列：放置的行不能写 Source（那是「只喂衍生物」的素材类型）。 */
        type: clip(item.type, 40) || TYPE_BY_VIA[via] || 'Image',
      })
    }
  }
  if (total > 6) errors.push('一份稿子最多 6 张图（上游的体量口径）')
  return { requests, errors }
}

/* ── 上游产物：manifest / §VIII / 锁 ─────────────────────────────────────── */

/**
 * 上游的 AI 配图清单（image_prompts.json）。
 * 必填四项：filename / prompt / aspect_ratio / status（image_gen.py:521）。
 * 上游还会校验裸文件名、扩展名、尺寸写不重复 —— 宿主在生成时就先过一遍，
 * 免得跑上游脚本时才发现。
 */
export function buildImageManifest(requests, ctx = {}) {
  const items = requests
    .filter((r) => r.via === 'ai')
    .map((r) => ({
      filename: r.filename,
      prompt: r.prompt,
      aspect_ratio: r.aspectRatio,
      status: 'Pending',
      page_role: r.pageRole,
      text_policy: r.textPolicy,
      purpose: r.purpose,
    }))
  return {
    project: ctx.project || '',
    generated_at: ctx.date || new Date().toISOString(),
    color_scheme: ctx.colorScheme || {},
    deck_rendering: ctx.deckRendering || '',
    items,
  }
}

/** 网络搜图的查询清单（image_queries.json：filename / query / status）。 */
export function buildImageQueries(requests) {
  return {
    queries: requests
      .filter((r) => r.via === 'web')
      .map((r) => ({
        filename: r.filename,
        query: r.query,
        status: 'Pending',
        slide: `P${String(r.page).padStart(2, '0')}`,
        purpose: r.purpose,
      })),
  }
}

/** Acquire Via → 默认的 Type（上游 §VIII 的 Type 列）。
 *  注意：上游的 `Source` 是「只喂衍生物、不放置、不上锁」的素材类型 ——
 *  放置到页面上的行**不能**写 Source（上游检查器会把那种行判成「没有已放置
 *  的资源行」，见 vendor scripts/svg_quality/checker.py:8734）。 */
const TYPE_BY_VIA = {
  ai: 'Illustration',
  web: 'Photograph',
  user: 'Image',
  placeholder: 'Placeholder',
}

/** §VIII 的一行（12 列）。statuses: {filename: {status, reference}}。 */
export function imageRow(request, statuses = {}) {
  const st = statuses[request.filename] || {}
  const status = st.status || 'Pending'
  const cells = [
    request.filename,
    st.dimensions || '',
    request.aspectRatio,
    request.purpose,
    request.type || TYPE_BY_VIA[request.via] || 'Image',
    request.pattern,
    request.crop,
    request.via,
    status,
    st.reference || request.reference || '—',
    request.textPolicy,
    request.pageRole,
  ]
  return `| ${cells.map((c) => clean(c).replace(/\|/g, '\\|')).join(' | ')} |`
}

/** 已经真的放到页面上的那些请求（上游：只有它们算「placed」）。 */
export function placedRequests(requests, statuses = {}) {
  return (requests || []).filter((r) => {
    const st = statuses[r.filename] || {}
    return ['Generated', 'Sourced', 'Existing', 'Placeholder'].includes(st.status)
  })
}

/** §VIII 整节（上游要求「整节一起出现或整节不出现」）。
 *  表体只列**已放置**的行 —— 未放置的行进了这张表，上游终检会判
 *  「planned_image_missing_lock」/「non-terminal status」把闸门关死。 */
export function renderImageSection(requests, statuses = {}) {
  const rows = placedRequests(requests, statuses).map((r) => imageRow(r, statuses))
  return [
    '## VIII. Image Resource List',
    '',
    `| ${IMAGE_ROW_COLUMNS.join(' | ')} |`,
    `| ${IMAGE_ROW_COLUMNS.map(() => '---').join(' | ')} |`,
    ...rows,
    '',
  ].join('\n')
}

/**
 * spec_lock 的 images 段（spec_lock_reference.md:85）：
 *   - p04: images/a.png | source=ai | crop=adaptive
 * path 必须是规范的 images/；source / crop 与 §VIII 逐字一致。
 */
export function renderLockImages(requests, statuses = {}) {
  const placed = requests.filter((r) => {
    const st = statuses[r.filename] || {}
    return st.status === 'Generated' || st.status === 'Sourced' || st.status === 'Existing'
  })
  if (!placed.length) return []
  const lines = ['## images', '']
  for (const r of placed) {
    lines.push(`- p${String(r.page).padStart(2, '0')}: images/${r.filename} | source=${r.via} | crop=${r.crop}`)
  }
  lines.push('')
  return lines
}

/* ── 池子与提示词 ────────────────────────────────────────────────────────── */

/**
 * 取图之后得到的图片池。每一项就是执行者能用的那张图。
 * @param {Array} requests 规划期的请求
 * @param {Object<string,{status:string,reference?:string,attribution?:string}>} statuses
 */
export function buildImagePool(requests, statuses = {}) {
  const pool = []
  for (const r of requests) {
    const st = statuses[r.filename] || {}
    const status = st.status || 'Pending'
    if (!['Generated', 'Sourced', 'Existing'].includes(status)) continue
    pool.push({
      page: r.page,
      filename: r.filename,
      href: `../images/${r.filename}`,
      via: r.via,
      purpose: r.purpose,
      crop: r.crop,
      pageRole: r.pageRole,
      pattern: r.pattern,
      attribution: st.attribution || '',
      reference: st.reference || '',
    })
  }
  return pool
}

/** 某一页能用的图（没有就是空）。 */
export function poolForPage(pool, pageNo) {
  return (pool || []).filter((p) => p.page === pageNo)
}

/**
 * 给执行者的图片说明（进页面提示词）。
 * 写的是**能怎么用**：文件名、引用写法、宽高要求、裁剪策略、署名要求。
 */
export function imageBrief(pool) {
  if (!pool || !pool.length) return ''
  const lines = ['## 本页可用的图片（宿主已经取好，直接引用）']
  for (const img of pool) {
    lines.push(`- \`${img.href}\`（${img.purpose}；获取方式 ${img.via}；裁剪 ${img.crop}）`)
  }
  lines.push('')
  lines.push('引用写法（上游硬规则）：')
  lines.push('- `<image href="../images/<文件名>" x="…" y="…" width="…" height="…" preserveAspectRatio="xMidYMid slice"/>`')
  lines.push('- `width` / `height` **必须显式为正数**；`preserveAspectRatio` 用 `xMidYMid slice`（铺满裁切）或 `xMidYMid meet`（完整显示）。')
  lines.push('- 只能引用上面列出的文件；别的路径、绝对路径、外链一律不行（编译会拒）。')
  lines.push('- 图上不要压正文文字；需要压时先加一层半透明底。')
  if (pool.some((p) => p.attribution)) {
    lines.push('★ 下面这张图需要**可见署名**，在图旁边用小字写出来（原样照抄）：')
    for (const img of pool) {
      if (img.attribution) lines.push(`  ${img.filename} → ${img.attribution}`)
    }
  }
  return lines.join('\n')
}

/* ── 校验 ────────────────────────────────────────────────────────────────── */

/**
 * SVG 里的 `<image>` 合法性（对齐上游的硬规则）。
 * 上游 scripts/resource_paths.py:255-270 与 drawingml/elements.py:362-414：
 *   · href 不能带 scheme / netloc / query / fragment（http、file: 全禁）
 *   · 不能是绝对路径
 *   · 解析后必须留在项目根内（即 ../images/… 这类相对路径）
 *   · href 与 xlink:href 恰好一个
 *   · width / height 必须为正
 *   · 引用的文件必须真的在图片池里
 *
 * @param {string} svg
 * @param {Array} pool 已取到的图片池
 * @returns {string[]} 错误清单
 */
export function validateImageRefs(svg, pool = []) {
  const errors = []
  const text = String(svg || '')
  const names = new Set((pool || []).map((p) => p.filename))
  const re = /<image\b([^>]*)>/gi
  let m
  let count = 0
  while ((m = re.exec(text))) {
    count += 1
    const attrs = m[1] || ''
    const hrefs = [...attrs.matchAll(/(?:^|\s)(?:xlink:)?href\s*=\s*"([^"]*)"/g)].map((x) => x[1])
    if (hrefs.length !== 1) {
      errors.push(`<image> 必须恰好一个 href（现在 ${hrefs.length} 个）`)
      continue
    }
    const href = hrefs[0]
    if (/^\s*data:/i.test(href)) continue /* data URI：上游检查器自己验字节 */
    /* 盘符路径先判（它长得像 scheme，但说的是「绝对路径」这件事） */
    if (/^[a-z]:/i.test(href) || path.isAbsolute(href)) {
      errors.push(`<image href="${href}"> 不能是绝对路径`)
      continue
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) {
      errors.push(`<image href="${href}"> 是外链 —— 只能用项目内的相对路径或 data URI`)
      continue
    }
    if (href.includes('?') || href.includes('#')) {
      errors.push(`<image href="${href}"> 不能带查询参数或片段`)
      continue
    }
    const file = href.split('/').pop()
    if (names.size && !names.has(file)) {
      errors.push(`<image href="${href}"> 不在本次的图片清单里（可用：${[...names].join('、') || '无'}）`)
    }
    const w = /\bwidth\s*=\s*"([^"]*)"/.exec(attrs)
    const h = /\bheight\s*=\s*"([^"]*)"/.exec(attrs)
    for (const [name, v] of [['width', w], ['height', h]]) {
      if (!v || !v[1]) { errors.push(`<image> 必须显式写 ${name}`); continue }
      const num = Number.parseFloat(v[1])
      if (!Number.isFinite(num) || num <= 0) errors.push(`<image> 的 ${name} 必须是正数（现在 ${v[1]}）`)
    }
  }
  if (count > 3) errors.push(`一页最多 3 张图（现在 ${count} 张）`)
  return errors
}

/** 规划器的图片提示片段（进 strategist 的系统提示词）。 */
export function imagePlanningHint() {
  return [
    '## 图片（这一档已经打开了配图开关）',
    '在**真正需要一张图**的页的 pages[].images 里给一条；不需要图的页就写 `[]`。',
    '  { "filename": "cover_bg.png", "purpose": "封面主视觉", "via": "ai",',
    '    "prompt": "给图像模型的一句话描述", "aspect_ratio": "16:9", "crop": "adaptive", "pattern": "P1 单视觉" }',
    '· 封面页、章节页，以及要讲一个具体场景 / 物件 / 人物的页，通常值得一张图；',
    '  纯文字页、数据页、目录页不需要图 —— 硬凑的图比没有图更差。',
    '· filename 必须是裸文件名（带扩展名），全稿不重名。',
    '· via 只能取 ai（AI 配图，给 prompt）/ web（网络搜图，给 query）/ user（用户自带，给 reference）。',
    '· 一页最多一张图，全稿不超过 6 张。',
    '· 不要把正文、数据、项目符号烘进图里 —— 图是画面，不是文字容器。',
    '',
  ].join('\n')
}

/* ── 取图（走上游的脚本） ────────────────────────────────────────────────── */

/**
 * 取图方式：'off' | 'ai' | 'web' | 'auto'。
 * 接受字符串或对象 {mode, enabled}；认不出来的按 off（不取图）——
 * 取图要外部服务、要花钱、要时间，**没明确要求就不做**。
 */
export function normalizeImageMode(input) {
  const raw = typeof input === 'string' ? input : (input && typeof input === 'object' ? (input.mode || '') : '')
  const mode = clean(raw).toLowerCase()
  if (mode === 'ai' || mode === 'web' || mode === 'auto') return mode
  if (input && typeof input === 'object' && input.enabled === true) return 'auto'
  return 'off'
}

const tail = (s, n = 160) => {
  const t = String(s || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ')
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/**
 * 取图：AI 配图走上游 image_gen.py，网络图走上游 image_search.py。
 * 宿主自己**不生成图片** —— 它只把规划器的请求翻译成上游的两种调用，
 * 再把上游写回的清单读成「这一稿有哪些图可用」。
 *
 * @param {{project: object, requests: Array, mode?: string, plan?: object, env?: object}} opts
 *   project —— pm-project 句柄（提供 generateImages / searchImage / imagesDir）
 *   mode    —— 'off' | 'ai' | 'web' | 'auto'
 * @returns {{statuses: Object, pool: Array, warnings: string[]}}
 */
export async function acquireImages({ project, requests, mode = 'auto', plan = {}, env = process.env }) {
  const statuses = {}
  const warnings = []
  const list = requests || []
  if (!project || !list.length || mode === 'off') return { statuses, pool: [], warnings }

  const ai = list.filter((r) => r.via === 'ai')
  const web = list.filter((r) => r.via === 'web')

  if (ai.length && (mode === 'ai' || mode === 'auto')) {
    /* 上游的 15 个后端全要各家的 key；没有 IMAGE_BACKEND 时上游会直接退出，
       所以宿主先自己判一次 —— 缺能力就说清楚，而不是跑一遍再失败。 */
    if (!clean(env.IMAGE_BACKEND)) {
      warnings.push('没有配置 IMAGE_BACKEND（AI 配图需要图像服务的 key），这一稿的 AI 配图已跳过')
      for (const r of ai) statuses[r.filename] = { status: 'Needs-Manual' }
    } else {
      const manifest = buildImageManifest(ai, {
        project: plan.project_name || '',
        colorScheme: plan.colors || {},
        deckRendering: plan.design_style || '',
      })
      const res = await project.generateImages(manifest)
      for (const item of res.items || []) {
        /* 上游的终态口径：ai 的终态只有 generated / needs-manual
           （checker.py:8622）。失败一律记 Needs-Manual，不记 Failed ——
           Failed 是「还没做完」，Needs-Manual 才是「这一稿就这么定了」。 */
        const status = item.status === 'Generated' ? 'Generated' : 'Needs-Manual'
        let reference = item.last_error ? String(item.last_error).slice(0, 120) : ''
        /* ★ 上游的报错对用户没用（「OpenAI image generation failed (404): 」什么也没说）。
           404 最常见的原因是**模型名不存在**（实测：端点的 /models 里没有它）——
           这里把「去哪儿改」一并说清楚，别让人只看到一句英文。 */
        if (reference && /\b404\b/.test(reference)) {
          const model = clean(env.OPENAI_MODEL || env.QWEN_MODEL || env.GEMINI_MODEL || env.ZHIPU_MODEL || env.LAS_MODEL)
          reference += model
            ? `（配图模型「${model}」在这个端点上可能不存在 —— 在网页配置里点「测试连接」，会列出这个端点可用的图像模型）`
            : '（在网页配置里点「测试连接」，会检查这个端点到底能不能出图）'
        }
        statuses[item.filename] = { status, reference }
      }
      for (const r of ai) if (!statuses[r.filename]) statuses[r.filename] = { status: 'Needs-Manual' }
      if (!res.ok) warnings.push(`上游 image_gen.py 没有跑成功：${tail(res.output)}`)
      /* ★★ 关键：上游对**永久错误**是逐行处理的 —— 那一行变 Needs-Manual，
         脚本本身照样退出 0（image_gen.py:908「Permanent model or request errors
         fail only their own row」）。所以 res.ok 为真，**一行警告都不会产生**：
         用户选着「AI 配图」、等了两三分钟，稿子里一张图都没有，界面上只字未提。

         这里自己数一遍：一行都没成时，必须说清楚「要了几张、成了几张」，
         并把最常见的原因（模型名不在端点上）连同「去哪儿改」一并给出。 */
      const generated = ai.filter((r) => statuses[r.filename] && statuses[r.filename].status === 'Generated').length
      if (ai.length && generated === 0) {
        const firstErr = ai.map((r) => (statuses[r.filename] || {}).reference || '').find(Boolean)
        const model = clean(env.OPENAI_MODEL || env.QWEN_MODEL || env.GEMINI_MODEL || env.ZHIPU_MODEL || env.LAS_MODEL)
        const why = /\b404\b/.test(firstErr)
          ? `配图模型「${model || '（未配置）'}」在这个端点上不存在（取图接口回 404）—— 在网页配置里点「测试连接」，会列出这个端点可用的图像模型，换一个再生成`
          : `上游没能出图${firstErr ? `：${firstErr}` : ''} —— 在网页配置里点「测试连接」可以先验一下这个端点到底能不能出图`
        warnings.push(`这一稿要了 ${ai.length} 张 AI 配图，一张都没成（${why}）`)
      } else if (generated < ai.length) {
        warnings.push(`AI 配图只成了 ${generated}/${ai.length} 张，其余的页没有图`)
      }
    }
  }

  if (web.length && (mode === 'web' || mode === 'auto')) {
    for (const r of web) {
      const res = await project.searchImage({
        query: r.query,
        filename: r.filename,
        slide: `P${String(r.page).padStart(2, '0')}`,
        purpose: r.purpose,
      })
      const item = res.item || null
      statuses[r.filename] = {
        status: res.ok ? 'Sourced' : 'Needs-Manual',
        attribution: item && item.attribution_text ? String(item.attribution_text) : '',
        reference: item && item.source_page_url ? String(item.source_page_url) : '',
        dimensions: item && item.width && item.height ? `${item.width}x${item.height}` : '',
      }
      if (!res.ok) warnings.push(`网络图「${r.filename}」没取到：${tail(res.output)}`)
    }
  }

  /* 用户自带的图：文件真的在 images/ 里才算数。 */
  for (const r of list) {
    if (r.via !== 'user' || statuses[r.filename]) continue
    const exists = project.imagesDir && fileExists(project.imagesDir, r.filename)
    statuses[r.filename] = exists
      ? { status: 'Existing', reference: r.reference }
      : { status: 'Needs-Manual' }
    if (!exists) warnings.push(`用户自带的图「${r.filename}」不在项目的 images/ 目录里，已跳过`)
  }
  for (const r of list) {
    if (r.via === 'placeholder' && !statuses[r.filename]) statuses[r.filename] = { status: 'Placeholder' }
  }

  /* 池子里只放**真的有文件**的图（否则执行者引用了会编译失败）。 */
  const pool = buildImagePool(list, statuses).filter((img) => {
    if (!project.imagesDir) return true
    if (fileExists(project.imagesDir, img.filename)) return true
    warnings.push(`图「${img.filename}」在 images/ 里找不到，已从可用清单里去掉`)
    return false
  })

  return { statuses, pool, warnings }
}

/** 文件在不在（项目的 images/ 目录里）。 */
function fileExists(dir, name) {
  try {
    return fs.existsSync(path.join(dir, name))
  } catch {
    return true
  }
}

/** 把池子里的图收成 [{filename, path}]（给宿主的兜底编译器用）。 */
export function collectImageFiles(project, pool) {
  const out = []
  for (const img of pool || []) {
    if (!project || !project.imagesDir) continue
    const file = path.join(project.imagesDir, img.filename)
    if (fs.existsSync(file)) out.push({ filename: img.filename, path: file })
  }
  return out
}

/* ── 就地改写已渲染的两份产物 ───────────────────────────────────────────────
   取图发生在第 2 阶段（要在上游项目目录里跑脚本），而 design_spec.md 与
   spec_lock.md 是第 1 阶段渲染好、用户已经看过的。所以这里**只改图片那几行**，
   不整篇重渲染 —— 免得用户审过的稿子被悄悄换掉。 */

/**
 * 把 §VIII 的表体换成带真实状态的那几行（表头与整节结构不动）。
 * @param {string} text 已渲染的 design_spec.md
 */
export function patchImageRows(text, requests, statuses = {}) {
  const src = String(text || '')
  if (!requests || !requests.length) return src
  const lines = src.split(/\r?\n/)
  const head = lines.findIndex((l) => /^##\s*VIII\.\s*Image Resource List/.test(l))
  if (head < 0) return src
  /* 表头行 + 分隔行 */
  let cursor = head + 1
  while (cursor < lines.length && lines[cursor].trim() === '') cursor += 1
  if (cursor >= lines.length) return src
  const headerRow = cursor
  cursor += 1
  if (cursor < lines.length && /^\|\s*---/.test(lines[cursor].trim())) cursor += 1
  /* 跳过旧表体 */
  while (cursor < lines.length && lines[cursor].trim().startsWith('|')) cursor += 1
  const rows = placedRequests(requests, statuses).map((r) => imageRow(r, statuses))
  lines.splice(headerRow + 2, cursor - (headerRow + 2), ...rows)
  return lines.join('\n')
}

/**
 * 取图之后把**三处**一起对齐（上游的规则是联动的）：
 *   · §VIII 的表体 —— 只列已放置的行；
 *   · §I 的「AI Image Acquisition Path」—— 有 AI 配图时必须是 api
 *     （上游 image_gen.py 的闸门）；
 *   · §III 的「### AI Image Strategy」—— §VIII 里出现 ai 行时必须存在
 *     （上游 schema 的条件规则，design_spec.schema.json:72-85）。
 */
export function patchImageSection(text, requests, statuses = {}) {
  let out = patchImageRows(text, requests, statuses)
  const placed = placedRequests(requests, statuses)
  const hasAiRow = placed.some((r) => r.via === 'ai')
  if (hasAiRow && !/###\s*AI Image Strategy/.test(out)) {
    const block = [
      '### AI Image Strategy',
      '',
      '- **Acquisition path**: api —— 提示词来自规划期，由上游 image_gen.py 生成',
      `- **Image count**: ${placed.filter((r) => r.via === 'ai').length} 张`,
      '- **Prompt discipline**: 画面里不烘正文、数据、项目符号与长引文 —— 文字由页面自己画',
      '- **Style anchor**: 图片与全篇同一套色板、构图习惯与视觉重心，不做另一套语言',
      '- **Crop policy**: 铺满裁切用 xMidYMid slice；完整显示用 xMidYMid meet；不改原图比例',
      '',
    ].join('\n')
    /* 插在 §III 末尾（§IV 之前）—— 上游的子标题就住在 §III 里。 */
    const idx = out.search(/\n##\s+IV\./)
    out = idx < 0 ? `${out.replace(/\s*$/, '')}\n\n${block}` : `${out.slice(0, idx)}\n${block}${out.slice(idx)}`
  }
  if (hasAiRow) {
    out = out.replace(/(\|\s*AI Image Acquisition Path\s*\|\s*)[^|]*(\|)/, '$1api$2')
  }
  return out
}

/**
 * 把 spec_lock.md 的 images 段写成「已取到的那些图」。
 * @param {string} text 已渲染的 spec_lock.md
 */
export function patchLockImages(text, requests, statuses = {}) {
  const src = String(text || '')
  const section = renderLockImages(requests, statuses)
  if (!section.length) {
    /* 一张都没取到：把可能存在的旧段删掉（上游：未放置的不进锁）。 */
    return src.replace(/\n## images\n[\s\S]*?(?=\n## |\s*$)/, '\n')
  }
  if (/^## images$/m.test(src)) {
    return src.replace(/## images\n[\s\S]*?(?=\n## |\s*$)/, `${section.join('\n')}\n`)
  }
  /* 插在最后一个 ## 段之前（锁的段之间没有顺序要求，但放在 icons 之后最贴近上游）。 */
  const idx = src.lastIndexOf('\n## ')
  if (idx < 0) return `${src.replace(/\s*$/, '')}\n\n${section.join('\n')}`
  const head = src.slice(0, idx)
  const tail = src.slice(idx + 1)
  return `${head}\n${section.join('\n')}\n${tail}`
}
