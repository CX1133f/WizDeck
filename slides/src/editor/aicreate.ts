// SPDX-License-Identifier: MIT
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * 左栏「AI 创作」面板：材料 → 大纲 → 成稿。
 *
 * 为什么它是一个**面板**而不是一个向导：
 *   向导意味着「走完 A 才能到 B」。用户生成完大纲后要能**就地**看到每一页、要能
 *   立刻改标题和要点、要能马上生成 PPT 并在中间画布上继续改 —— 中间任何一步
 *   跳走都是断路。所以这里没有「上一步 / 下一步」，只有两个动作（生成大纲、
 *   生成 PPT）和一个可随时回头改的大纲列表。
 *
 * 为什么它现在是**一段流程**（材料 / 大纲 / 成稿三态），而不是「AI 创作 /
 * 页面管理」两个 tab：
 *   那两个 tab 是同一件事的两半 ——「怎么做出这份稿子」和「这份稿子有哪些页」。
 *   拆成两个之后，页面的清单在两处各有一份（大纲里的页卡、页面管理里的清单），
 *   改一处不知道另一处；而且生成完还要跳一次 tab 才看得到结果 —— 工具停在
 *   上一步，人得自己再点一次才知道该干什么。现在合成一段：页面的结构就长在
 *   大纲那一段里（每一页一张卡），成稿的目录交给中间的缩略图列。
 *
 * 大纲段为什么做成**卡片分组**（摘要 / 关键结论 / 规划建议 / 页面结构）：
 *   这一段里混着四种性质完全不同的东西 —— 模型给的**结论**（摘要、关键结论）、
 *   模型给的**解释**（规划建议）、人要改的**结构**（页面卡片）、人要点的**动作**
 *   （底栏）。平铺成一列长文本时，人分不清哪块能改、哪块是模型说的；分成卡片
 *   之后，每张卡只回答一个问题，标题就是这个问题。
 *
 * 为什么材料要先「上传」再「总结」：
 *   长材料一步出大纲时，模型会把注意力浪费在排版上，材料后半段被吃掉，用户
 *   看不出它到底理解了什么。拆成「摘要 + 大纲」这两步，中间产物就摆在人眼前
 *   —— 真正的处理（自动冻结、编辑、重新生成）是一次改一处标题的成本。
 *
 * 这条链路的两条路线（scanDesign）：
 *   服务端有 Python 编译器（ppt-master）时走 **主线**：模型逐页写版面，引擎
 *   把数据页换成真表格 / 真图表，编译器产出原生 PowerPoint。没有编译器时走
 *   模板路线：确定性排版，但**没有**原生表格/图表，也用不了风格。
 *   两条路都不是「凑合」，但少的是不同的东西 —— 界面上要说清楚，不能让人以为
 *   拿到的是同一种东西。
 */
import { t } from '../i18n.ts'
import {
  GEN_THEMES, GEN_THEME_LABEL, GEN_THEME_SWATCH, GEN_TONES, GEN_LANGS,
  OUTLINE_KINDS, kindLabel, kindIcon, styleLabel, STYLE_MODE_LABEL, type GenTheme,
} from '../genform.ts'
import {
  generateOutlineStream, generateNativeDeck, designDeckStream, extractMaterial,
  type OutlinePage, type OutlineResult, type ServerStatus, type DesignEvent,
} from '../api.ts'
import type { DeckStats } from './deckstats.ts'

export interface AiPanelApplyMeta {
  /** 服务端落库的课件 id；没有 = 这是一份还没保存的草稿 */
  id?: string
  title: string
  slides: number
  warnings: string[]
  /** 这份稿子先写成原生 .pptx，再回读成可编辑文档。 */
  native?: {
    bytes: number
    editable: boolean
    /** 这一稿里真正变成原生对象的零件（表格 / 图表） */
    nativeObjects?: Array<{ kind: string; id: string }>
  }
}

export interface AiPanelApi {
  size(): { width: number; height: number }
  /** 把成稿落进编辑器；返回 false 表示这份文档不认 */
  apply(doc: unknown, meta: AiPanelApplyMeta): boolean
  /** 打开网页里的模型配置；保存后返回新的 /health 能力面 */
  configureAi?(): Promise<ServerStatus | null>
  /**
   * 当前这份稿子的概况（页 / 字 / 分钟）。
   *
   * 成稿简报要用的就是它 —— 数字得来自**画布上那份真的稿子**，而不是生成时
   * 的估算：生成之后用户可能又改了几页，字数早就不一样了。
   */
  deckStats?(): DeckStats
  /** 成稿已经落进画布 —— 宿主可以据此做些收尾（比如刷新缩略图） */
  onGenerated?(): void
}

export interface AiPanelHandle {
  el: HTMLElement
  destroy(): void
  focus(): void
  /** 回到「填材料」那一步（大纲已经生成时也回得去） */
  reset(): void
}

const SAMPLE = '例如：把这份教研记录整理成给家长看的 15 分钟说明会'

/** 一次上传的材料：文件本体 + 抽出来的文本 + 服务端给的提醒。 */
interface Material {
  filename: string
  size: number
  text: string
  warnings: string[]
}

export function createAiPanel(api: AiPanelApi, initialStatus: ServerStatus): AiPanelHandle {
  const el = document.createElement('div')
  el.className = 'wd-gen'

  let step: 'input' | 'outline' | 'done' = 'input'
  /** 大纲被改过没有：改过之后「重新生成大纲」会丢东西，得先问一句 */
  let outlineDirty = false
  /** 粘贴进来的材料（与上传的材料并存：两种来源可以同时用） */
  let pasted = ''
  /** 上传的材料（最多一份：多份材料要先合成一份，那是一次总结的事） */
  let upload: Material | null = null
  let topic = ''
  let pages = 9
  let audience = ''
  let tone: string = GEN_TONES[0]
  let language: string = GEN_LANGS[0]
  let theme: GenTheme = 'brand'
  /** 风格 id（ppt-master 的 style 工作区）；空 = 不用风格，走品牌默认契约 */
  let style = ''
  /** 品牌 id（ppt-master 的 brand 工作区：身份层）；空 = 不用品牌身份 */
  let brand = ''
  /** 配图方式：off / ai / web / auto（取图要外部服务与时间，默认关） */
  let images = 'off'
  /** 旁白：把逐页备注读成语音并嵌进 .pptx */
  let narration = false
  let result: OutlineResult | null = null
  let busy = false
  let error = ''
  let status = initialStatus
  /** 上传进行中：这一段时间里「生成大纲」不该被点 */
  let uploading = false

  const canGenerate = () => status.canGenerate === true
  /* 第 2 阶段要真的写出 .pptx 再读回来：转换器不可用时前端不假装能生成。 */
  const canNative = () => canGenerate() && status.canExport !== false

  /** 材料 = 粘贴的 + 上传的，合成一段文本。 */
  function materialText(): string {
    const a = pasted.trim()
    const b = upload?.text.trim() || ''
    if (!a) return b
    if (!b) return a
    return `${a}\n\n${b}`
  }

  function materialTitle(): string {
    return upload?.filename || ''
  }

  function render() {
    if (step === 'input') {
      el.innerHTML = renderInput()
      wireInput()
    } else if (step === 'outline') {
      el.innerHTML = renderOutline()
      wireOutline()
    } else {
      el.innerHTML = renderDone()
      wireDone()
    }
  }

  /* ── 第 1 步：材料 / 主题 / 受众 / 页数 / 风格 ─────────────────────────── */

  function renderInput(): string {
    const sourceLabel = status.aiSource === 'web' ? t('网页配置')
      : status.aiSource === 'env' ? t('环境变量')
        : status.aiSource === 'host' ? t('宿主注入') : ''
    const configBtn = typeof api.configureAi === 'function'
      ? `<button type="button" class="wd-gen-config">${t(canGenerate() ? '配置' : '配置模型')}</button>`
      : ''
    const aiLine = canGenerate()
      ? `<div class="wd-gen-ai">${t('后端模型')}：<b>${escapeHtml(status.aiModel || '')}</b>` +
        `${status.aiHost ? ` · ${escapeHtml(status.aiHost)}` : ''}` +
        `${sourceLabel ? ` <span class="wd-gen-source">${escapeHtml(sourceLabel)}</span>` : ''}` +
        `${configBtn}</div>` +
        (canNative()
          ? ''
          : `<div class="wd-gen-ai is-warn">${t('服务端转换器不可用，暂时无法生成原生 PPT。先在 slides/ 执行 npm install 再重启。')}</div>`)
      : `<div class="wd-gen-ai is-warn">` +
          `<div>${t('后端还没有配置模型，生成不可用。')}</div>` +
          `<div class="wd-gen-aihint">${t('可以直接在网页里配置；部署方也可以设置服务端环境变量。')}</div>` +
          `${configBtn}</div>`
    const files = upload ? uploadChip(upload) : ''
    const warns = upload && upload.warnings.length
      ? `<div class="wd-gen-warn">${upload.warnings.map((w) => `<div>${escapeHtml(w)}</div>`).join('')}</div>`
      : ''
    return (
      `<div class="wd-gen-grid">` +
        `<section class="wd-gen-block">` +
          `<div class="wd-gen-blockhead"><b>${t('创作材料')}</b></div>` +
          `<div class="wd-gen-hint">${t('Word / PDF / PPT / TXT，或直接粘贴')}</div>` +
          `<div class="wd-gen-uploads">` +
            `<button type="button" class="wd-gen-upload">${t('＋ 上传文件')}</button>` +
            `<input type="file" class="wd-gen-fileinput" hidden accept=".docx,.pdf,.pptx,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.presentationml.presentation">` +
          `</div>` +
          files +
          warns +
          `<textarea class="gen-material" rows="5" placeholder="${escapeHtml(SAMPLE)}"></textarea>` +
          `<div class="wd-gen-filemeta">${materialMeta()}</div>` +
        `</section>` +
        `<section class="wd-gen-block">` +
          `<div class="wd-gen-blockhead"><b>${t('创作主题')}</b>` +
            `<span class="wd-gen-count" data-count="topic">${topic.length} / 100</span></div>` +
          `<input class="gen-topic" type="text" maxlength="100" placeholder="${escapeHtml(t('例如：两位数加法的教学课件'))}">` +
        `</section>` +
        `<section class="wd-gen-block">` +
          `<div class="wd-gen-blockhead"><b>${t('目标听众 · 页数 · 风格')}</b></div>` +
          `<div class="wd-gen-row">` +
            `<label>${t('目标听众')}<input class="gen-audience" type="text" placeholder="${escapeHtml(t('学生 / 家长 / 教研组'))}"></label>` +
            `<label>${t('页数')}<input class="gen-pages" type="number" min="3" max="30" value="${pages}"></label>` +
          `</div>` +
          `<div class="wd-gen-row">` +
            `<label>${t('语气')}<select class="gen-tone">${GEN_TONES.map((x) => `<option${x === tone ? ' selected' : ''}>${escapeHtml(t(x))}</option>`).join('')}</select></label>` +
            `<label>${t('语言')}<select class="gen-lang">${GEN_LANGS.map((x) => `<option${x === language ? ' selected' : ''}>${escapeHtml(x)}</option>`).join('')}</select></label>` +
          `</div>` +
          `<div class="wd-gen-label">${t('主题风格')}</div>` +
          `<div class="wd-start-themes">${GEN_THEMES.map((id) => themeChip(id, id === theme)).join('')}</div>` +
          `<label class="wd-gen-full">${t('叙事与视觉风格')}<select class="gen-style">${styleOptions()}</select></label>` +
          `<div class="wd-gen-styleinfo">${styleInfoHtml()}</div>` +
          `<label class="wd-gen-full">${t('品牌身份')}<select class="gen-brand">${brandOptions()}</select></label>` +
          `<div class="wd-gen-styleinfo wd-gen-brandinfo">${brandInfoHtml()}</div>` +
          `<div class="wd-gen-row">` +
            `<label>${t('配图')}<select class="gen-images">${imageOptions()}</select></label>` +
            `<label>${t('旁白')}<select class="gen-narration">${narrationOptions()}</select></label>` +
          `</div>` +
        `</section>` +
        aiLine +
        `<div class="ed-generr"></div>` +
        `<div class="wd-gen-actions">` +
          `<button type="button" class="wd-gen-go ed-primary"${canGenerate() && !uploading ? '' : ' disabled'}>${t('生成大纲')}</button>` +
        `</div>` +
        /* 先把预期说清楚：这一步要出一整份计划，推理模型还会先「想」一会儿，
           等好几分钟是正常的 —— 不说清楚，用户只会以为程序卡死了。 */
        `<p class="wd-gen-hint">${t('生成大纲可能要几分钟：规划要出一整份计划，推理模型会先想再写。')}</p>` +
      `</div>`
    )
  }

  /** 材料状态那一行：有多少字、来自哪里 —— 生成之前就说清楚。 */
  function materialMeta(): string {
    const n = materialText().length
    if (!n) return t('还没有材料：上传一份文件，或者直接粘贴文本。')
    const bits = [`${n} ${t('字')}`]
    if (upload) bits.push(upload.filename)
    if (pasted.trim() && upload) bits.push(t('含粘贴内容'))
    else if (pasted.trim()) bits.push(t('粘贴的材料'))
    return bits.join(' · ')
  }

  function uploadChip(m: Material): string {
    const kb = m.size >= 1024 * 1024
      ? `${(m.size / 1024 / 1024).toFixed(1)} MB`
      : `${Math.max(1, Math.round(m.size / 1024))} KB`
    return (
      `<div class="wd-gen-file">` +
        `<span class="wd-gen-fileicon">${ICONS_DOC}</span>` +
        `<span class="wd-gen-filename" title="${escapeAttr(m.filename)}">${escapeHtml(m.filename)}</span>` +
        `<span class="wd-gen-filesize">${escapeHtml(kb)}</span>` +
        `<span class="wd-gen-fileok">✓</span>` +
        `<button type="button" class="wd-gen-fileclear" title="${escapeAttr(t('移除这份材料'))}">×</button>` +
      `</div>`
    )
  }

  function wireInput() {
    const q = <T extends Element>(sel: string) => el.querySelector<T>(sel) as T
    const ta = q<HTMLTextAreaElement>('.gen-material')
    const tp = q<HTMLInputElement>('.gen-topic')
    const au = q<HTMLInputElement>('.gen-audience')
    const pg = q<HTMLInputElement>('.gen-pages')
    const tn = q<HTMLSelectElement>('.gen-tone')
    const lg = q<HTMLSelectElement>('.gen-lang')
    const st = q<HTMLSelectElement>('.gen-style')
    const err = q<HTMLElement>('.ed-generr')
    const go = q<HTMLButtonElement>('.wd-gen-go')
    const fileInput = q<HTMLInputElement>('.wd-gen-fileinput')
    ta.value = pasted
    tp.value = topic
    au.value = audience
    pg.value = String(pages)
    err.textContent = error

    /* 主题的字数实时跟着走：这一栏有上限，超了要当场看见。 */
    const count = el.querySelector<HTMLElement>('[data-count="topic"]')
    tp.addEventListener('input', () => {
      if (count) count.textContent = `${tp.value.length} / 100`
    })
    ta.addEventListener('input', () => {
      pasted = ta.value
      const meta = el.querySelector<HTMLElement>('.wd-gen-filemeta')
      if (meta) meta.textContent = materialMeta()
    })

    /* 上传：文件读成纯文本（服务端解 docx / pdf / pptx），再当材料用。 */
    q<HTMLButtonElement>('.wd-gen-upload')?.addEventListener('click', () => fileInput?.click())
    fileInput?.addEventListener('change', () => {
      const f = fileInput.files?.[0]
      fileInput.value = '' // 允许连续上传同一个文件
      if (f) void runUpload(f)
    })
    el.querySelector<HTMLButtonElement>('.wd-gen-fileclear')?.addEventListener('click', () => {
      upload = null
      render()
    })

    el.querySelectorAll<HTMLButtonElement>('.wd-start-themes button').forEach((chip) => {
      chip.addEventListener('click', () => {
        theme = chip.dataset.theme as GenTheme
        el.querySelectorAll('.wd-start-themes button').forEach((c) => c.classList.toggle('is-active', c === chip))
      })
    })
    st?.addEventListener('change', () => {
      style = st.value
      const info = el.querySelector<HTMLElement>('.wd-gen-styleinfo')
      if (info) info.innerHTML = styleInfoHtml()
    })
    const br = q<HTMLSelectElement>('.gen-brand')
    br?.addEventListener('change', () => {
      brand = br.value
      const info = el.querySelector<HTMLElement>('.wd-gen-brandinfo')
      if (info) info.innerHTML = brandInfoHtml()
    })
    const im = q<HTMLSelectElement>('.gen-images')
    im?.addEventListener('change', () => { images = im.value })
    const nr = q<HTMLSelectElement>('.gen-narration')
    nr?.addEventListener('change', () => { narration = nr.value === '1' })
    el.querySelectorAll<HTMLButtonElement>('.wd-gen-config').forEach((btn) => {
      btn.addEventListener('click', () => {
        void (async () => {
          if (!api.configureAi) return
          /* 配置框关掉后会 render()；先把用户已经打了一半的内容收回状态，
             否则填了材料再点「配置模型」会被清空。 */
          pasted = ta.value
          topic = tp.value.trim()
          audience = au.value.trim()
          pages = Math.max(3, Math.min(30, Number(pg.value) || 9))
          tone = tn.value
          language = lg.value
          btn.disabled = true
          const label = btn.textContent
          btn.textContent = t('打开配置…')
          try {
            const next = await api.configureAi()
            if (next) {
              status = next
              error = ''
              render()
            }
          } catch (e) {
            error = (e as Error).message
            err.textContent = error
          } finally {
            if (btn.isConnected) {
              btn.disabled = false
              btn.textContent = label
            }
          }
        })()
      })
    })
    go?.addEventListener('click', () => {
      pasted = ta.value
      topic = tp.value.trim()
      audience = au.value.trim()
      pages = Math.max(3, Math.min(30, Number(pg.value) || 9))
      tone = tn.value
      language = lg.value
      if (!materialText().trim() && !topic) {
        error = t('给一段材料，或者至少写一个主题')
        err.textContent = error
        tp.focus()
        return
      }
      void runOutline()
    })
    tp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') go?.click()
    })
  }

  /** 上传一份材料：文件 → 服务端抽文本 → 当材料用。 */
  async function runUpload(file: File) {
    if (uploading) return
    uploading = true
    error = ''
    const btn = el.querySelector<HTMLButtonElement>('.wd-gen-upload')
    if (btn) { btn.disabled = true; btn.textContent = t('正在读取…') }
    try {
      const out = await extractMaterial(file)
      upload = {
        filename: out.filename || file.name,
        size: file.size,
        text: out.text || '',
        warnings: out.warnings || [],
      }
      /* 抽不出文字（扫描件、空文件）不是「失败」：告诉用户为什么，并让他
         改用粘贴或换个文件 —— 而不是把材料当成空的继续跑。 */
      if (!upload.text.trim()) {
        error = t('这份文件里没有读到文字')
      }
    } catch (e) {
      error = (e as Error).message
    } finally {
      uploading = false
      render()
    }
  }

  async function runOutline() {
    if (busy) return
    busy = true
    error = ''
    const go = el.querySelector<HTMLButtonElement>('.wd-gen-go')
    const prog = el.querySelector<HTMLElement>('.wd-outline-progress')
    const regen = el.querySelector<HTMLButtonElement>('.wd-gen-back')
    const label = go ? go.textContent : ''
    /* 进度写在哪儿：第一步有「生成大纲」这个按钮可以当状态位；从大纲里点
       「重新生成大纲」时那个按钮不在场，就写到页面上方那行专用进度条里 ——
       两种入口都得让人看得见模型还在动。 */
    const setStatus = (text: string) => {
      if (go && go.isConnected) go.textContent = text
      if (prog && prog.isConnected) prog.textContent = text
    }
    if (go) {
      go.disabled = true
      go.textContent = t('正在总结材料…')
    }
    if (prog) {
      prog.hidden = false
      prog.textContent = t('正在总结材料…')
    }
    if (regen) regen.disabled = true
    /* 这一步可能要好几分钟：规划要出一整份计划，推理模型还得先「想」一会儿。
       界面上给一个秒数 + 「已收到多少字」—— 别让人对着一个不动的按钮猜它是不是死了。
       （服务端这一阶段的预算因此单独放宽到 10 分钟，见 config.ai.outlineTimeoutMs；
        走的是 SSE，所以请求不会在浏览器那侧被掐断，见 generateOutlineStream。） */
    const startedAt = Date.now()
    let lastChars = 0
    let lastThinking = 0
    const clock = (sec: number) => {
      if (!go && !prog) return
      const mm = String(Math.floor(sec / 60))
      const ss = String(sec % 60).padStart(2, '0')
      /* 说三种状态，别让用户对着一句话猜：模型在「想」（推理模型先想再写）、
         已经开始「写」正文、或者字节还没来（上游还在排队）。 */
      const got = lastChars > 0
        ? ` · ${t('已收到')} ${lastChars} ${t('字')}`
        : (lastThinking > 0 ? ` · ${t('模型在思考')}（${lastThinking} ${t('字')}）` : '')
      setStatus(`${t('正在总结材料…')} ${mm}:${ss}${got}`)
    }
    const tick = window.setInterval(() => {
      clock(Math.round((Date.now() - startedAt) / 1000))
    }, 1000)
    try {
      result = await generateOutlineStream({
        topic,
        material: materialText(),
        materialTitle: materialTitle(),
        pages, audience, tone, language,
        /* 风格要带进第 1 阶段：它决定的不是「怎么画」，还有「怎么讲」。 */
        style, size: api.size(),
        /* 品牌身份（颜色/字体/语气/图标）与素材选项（配图 / 旁白）。 */
        brand, images, narration: { enabled: narration },
      }, (ev) => {
        /* progress 事件带「已收到多少字」和「想了多少字」：规划是流式写出来的，
           字数在涨就说明模型还在干活，不是在那儿卡住。 */
        if (ev.type === 'progress') {
          const chars = Number(ev.chars) || 0
          const thinking = Number(ev.reasoningChars) || 0
          if (chars !== lastChars || thinking !== lastThinking) {
            lastChars = chars
            lastThinking = thinking
            clock(Math.round((Date.now() - startedAt) / 1000))
          }
        }
      })
      outlineDirty = false
      step = 'outline'
      render()
    } catch (e) {
      error = (e as Error).message
      if (go) {
        go.disabled = false
        go.textContent = label || t('生成大纲')
      }
      if (regen) regen.disabled = false
      /* 进度条留着失败原因，别把它抹掉 —— 用户得知道刚才发生了什么。 */
      if (prog && prog.isConnected) prog.textContent = error
      const err = el.querySelector<HTMLElement>('.ed-generr')
      if (err) err.textContent = error
    } finally {
      window.clearInterval(tick)
      busy = false
    }
  }

  /* ── 第 2 步：大纲（可改） ─────────────────────────────────────────── */

  /** 风格下拉：一套风格 = ppt-master 的 style 工作区（方法 + 视觉默认值）。 */
  function styleOptions(): string {
    const styles = status.styles || []
    const out = [
      `<option value=""${style ? '' : ' selected'}>${escapeHtml(t('默认（品牌配色，模型自由发挥）'))}</option>`,
    ]
    for (const s of styles) {
      out.push(`<option value="${escapeAttr(s.id)}"${s.id === style ? ' selected' : ''}>${escapeHtml(styleLabel(s.id))}</option>`)
    }
    return out.join('')
  }

  /** 品牌下拉：ppt-master 的 brand 工作区（身份：颜色/字体/Logo/语气/图标风格）。 */
  function brandOptions(): string {
    const brands = status.brands || []
    const out = [
      `<option value=""${brand ? '' : ' selected'}>${escapeHtml(t('不指定品牌（沿用所选风格与品牌配色）'))}</option>`,
    ]
    for (const b of brands) {
      out.push(`<option value="${escapeAttr(b.id)}"${b.id === brand ? ' selected' : ''}>${escapeHtml(b.name || b.id)}</option>`)
    }
    return out.join('')
  }

  /** 选中品牌的说明：它是什么身份、什么调性。 */
  function brandInfoHtml(): string {
    const b = (status.brands || []).find((x) => x.id === brand)
    if (!b) {
      return `<span class="wd-gen-hint">${escapeHtml(t('不指定品牌：颜色由风格与品牌配色决定。'))}</span>`
    }
    const dot = b.primaryColor ? `<i style="background:${escapeAttr(b.primaryColor)}"></i>` : ''
    return (
      `<div class="wd-gen-stylehead">${escapeHtml(b.name || b.id)}</div>` +
      (b.summary ? `<div class="wd-gen-hint">${escapeHtml(b.summary)}</div>` : '') +
      (dot ? `<div class="wd-gen-styleswatch">${dot}</div>` : '') +
      (b.hasLogo ? `<div class="wd-gen-hint">${escapeHtml(t('这套品牌自带 logo 资产。'))}</div>` : '')
    )
  }

  /** 配图方式：默认关（取图要外部服务、耗时，也会产生费用）。 */
  function imageOptions(): string {
    const backend = (status.assets && status.assets.imageBackend) || ''
    const ai = backend
      ? t('AI 配图（需配置图像服务 key）')
      : t('AI 配图（未配置图像服务 key，会自动跳过）')
    const opts: Array<[string, string]> = [
      ['off', t('不配图')],
      ['ai', ai],
      ['web', t('网络搜图（免费来源，需署名）')],
      ['auto', t('优先 AI，失败再搜图')],
    ]
    return opts.map(([v, label]) => `<option value="${v}"${v === images ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('')
  }

  /** 旁白：默认关。 */
  function narrationOptions(): string {
    const cap = status.assets && status.assets.narration
    const label = cap && cap.ok
      ? t('生成语音旁白（每页备注读成语音）')
      : t('生成语音旁白（未就绪）')
    return [
      `<option value=""${narration ? '' : ' selected'}>${escapeHtml(t('不生成旁白'))}</option>`,
      `<option value="1"${narration ? ' selected' : ''}>${escapeHtml(label)}</option>`,
    ].join('')
  }

  /** 选中风格的说明：它是什么方法、自带什么色板。 */
  function styleInfoHtml(): string {    const s = (status.styles || []).find((x) => x.id === style)
    if (!s) {
      return `<span class="wd-gen-hint">${escapeHtml(t('不指定风格：模型按品牌配色自由发挥。'))}</span>`
    }
    const swatches = (s.palette || []).slice(0, 6)
      .map((hex) => `<i style="background:${escapeAttr(hex)}"></i>`).join('')
    const mode = s.mode ? (STYLE_MODE_LABEL[s.mode] || s.mode) : ''
    return (
      `<div class="wd-gen-stylehead">${escapeHtml(styleLabel(s.id))}` +
      (mode ? ` · ${escapeHtml(mode)}` : '') +
      `</div>` +
      (s.summary ? `<div class="wd-gen-hint">${escapeHtml(s.summary)}</div>` : '') +
      (swatches ? `<div class="wd-gen-styleswatch">${swatches}</div>` : '') +
      (s.hasPalette ? '' : `<div class="wd-gen-hint">${escapeHtml(t('这套风格不带自有色板，沿用品牌配色。'))}</div>`)
    )
  }

  /** 主线是 ppt-master 逐页设计（需要服务端的 Python 编译器）；
      没有 Python 时走模板路线，并说清楚少的是什么。 */
  function canDesign(): boolean {
    return canGenerate() && status.python === true
  }

  function routeNoteHtml(): string {
    if (canDesign()) {
      return `<b>${escapeHtml(t('生成路线：ppt-master 逐页设计版面'))}</b>` +
        `<span class="wd-gen-hint">${escapeHtml(t('模型逐页写版面 → 引擎把数据页换成真表格 / 真图表 → 原生 PowerPoint → 读回编辑器可改。'))}</span>`
    }
    return `<b>${escapeHtml(t('生成路线：模板排版（兜底）'))}</b>` +
      `<span class="wd-gen-hint">${escapeHtml(t('服务端没有可用的 Python 编译器（ppt-master），暂时走确定性排版：没有原生表格 / 图表，也用不了风格。装上 python-pptx 后重启即自动改走主线。'))}</span>`
  }

  function renderOutline(): string {
    const r = result!
    const rows = r.outline.map((page, i) => outlineRow(page, i)).join('')
    const warns = [...r.warnings].filter(Boolean)
    return (
      `<div class="wd-outline">` +
        `<div class="wd-outline-head">` +
          `<div class="wd-outline-title">${escapeHtml(r.title || topic || t('PPT 大纲'))}</div>` +
          `<div class="wd-outline-headright">` +
            `<div class="wd-outline-meta">${r.outline.length} ${t('页')}${r.model ? ` · ${escapeHtml(r.model)}` : ''}</div>` +
            /* 回材料那一步的入口：底栏的两个动作都在大纲这一段里（「重新生成」
               与「生成 PPT」），没有第三个位置留给「改材料」—— 它得在这儿。 */
            `<button type="button" class="wd-gen-reedit">${t('改材料')}</button>` +
          `</div>` +
        `</div>` +
        `<p class="wd-gen-hint wd-outline-lede">${t('大纲可以继续修改，或完成生成 PPT，或确认后在右侧进入编辑器。')}</p>` +

        /* 页面摘要：模型对整份稿子的理解。这是**唯一一处**能整体改写的地方 ——
           改它等于给第 2 阶段换一副眼镜，页卡的标题与要点会跟着重写。 */
        `<section class="wd-card">` +
          `<div class="wd-card-head">` +
            `<span class="wd-card-icon">${ICON_CARD_NOTE}</span>` +
            `<b class="wd-card-title">${t('页面摘要')}</b>` +
            `<span class="wd-card-count" data-count="summary">${(r.summary || '').length} / ${SUMMARY_MAX}</span>` +
          `</div>` +
          `<textarea class="gen-summary" rows="3" maxlength="${SUMMARY_MAX}" placeholder="${escapeAttr(t('这份稿子要讲什么（一句话到一段话）'))}"></textarea>` +
        `</section>` +

        /* 关键结论：浅蓝底 —— 它是「这份稿子要让人记住什么」，跟下面的结构不是
           一回事，所以单独一张卡，不混在页面列表里。 */
        (r.keyPoints.length
          ? `<section class="wd-card wd-card-key wd-outline-key">` +
              `<div class="wd-card-head">` +
                `<span class="wd-card-icon">${ICON_CARD_CHECK}</span>` +
                `<b class="wd-card-title">${t('关键结论')}</b>` +
              `</div>` +
              `<ul class="wd-card-list">${r.keyPoints.map((k) => `<li>${escapeHtml(k)}</li>`).join('')}</ul>` +
            `</section>`
          : '') +

        planCardHtml(r) +
        (warns.length ? `<details class="wd-outline-warn"><summary>${t('{n} 条说明', { n: String(warns.length) })}</summary><ul>${warns.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul></details>` : '') +

        /* 页面结构：标题 + 页数 + 「＋ 添加页面」。页数跟着实际张数走 ——
           用户加了一页，pill 就得立刻变，不然它会骗人。 */
        `<div class="wd-outline-structhead">` +
          `<b class="wd-outline-structtitle">${t('页面结构')}</b>` +
          `<span class="wd-outline-pill">${r.outline.length} ${t('页')}</span>` +
          `<button type="button" class="wd-outline-add">${t('＋ 添加页面')}</button>` +
        `</div>` +
        `<div class="wd-outline-list">${rows}</div>` +

        `<div class="ed-generr"></div>` +
        `<div class="wd-outline-progress" hidden></div>` +
        `<div class="wd-gen-mode">${routeNoteHtml()}</div>` +
        `<div class="wd-gen-log" hidden></div>` +

        /* 底栏：一直贴在栏底。这一段只有一个动作要做（生成 PPT），另一个是
           回退（重新生成）。所以它们常驻 —— 用户不用往下翻去找按钮。 */
        `<div class="wd-outline-foot">` +
          `<button type="button" class="wd-gen-back">${t('重新生成大纲')}</button>` +
          `<button type="button" class="wd-gen-build ed-primary"${canNative() ? '' : ' disabled'}>${t('确认大纲并生成 PPT')}</button>` +
        `</div>` +
      `</div>`
    )
  }

  /**
   * AI 规划建议：上游的沟通契约与叙事模式 —— 让人知道这份稿子为什么这么排。
   *
   * 为什么做成可折叠的卡：它是**模型的解释**，不是要改的东西。默认展开（它
   * 值得看），但能折起来 —— 页面多的时候它会把页面结构挤到屏幕外面。
   */
  function planCardHtml(r: OutlineResult): string {
    const m = r.planMeta
    if (!m) return ''
    const bits: string[] = []
    if (m.mode) bits.push(`${t('叙事模式')}：${escapeHtml(STYLE_MODE_LABEL[m.mode] || m.mode)}`)
    if (m.readingMode) bits.push(`${t('阅读模式')}：${escapeHtml(m.readingMode)}`)
    if (m.style) bits.push(`${t('风格')}：${escapeHtml(styleLabel(m.style))}`)
    const comm = m.communication || {}
    /* 徽标写清楚是谁写的：这是模型的解释，不是用户自己的话。 */
    const badge = r.model ? `<span class="wd-card-badge">${escapeHtml(t('由 {model} 生成', { model: r.model }))}</span>` : ''
    return (
      `<details class="wd-card wd-card-plan wd-outline-plan" open>` +
        `<summary class="wd-card-head">` +
          `<span class="wd-card-icon">${ICON_CARD_PLAN}</span>` +
          `<b class="wd-card-title">${t('AI 规划建议')}</b>` +
          badge +
          `<span class="wd-card-toggle" aria-hidden="true">▾</span>` +
        `</summary>` +
        `<div class="wd-card-body">` +
          (bits.length ? `<div class="wd-card-line">${bits.join(' · ')}</div>` : '') +
          (comm.core_message ? `<div class="wd-card-line">${escapeHtml(t('核心信息'))}：${escapeHtml(comm.core_message)}</div>` : '') +
          (comm.audience ? `<div class="wd-card-line">${escapeHtml(t('受众'))}：${escapeHtml(comm.audience)}</div>` : '') +
          (!bits.length && !comm.core_message && !comm.audience
            ? `<div class="wd-card-line">${escapeHtml(t('这份稿子没有额外的规划说明。'))}</div>`
            : '') +
        `</div>` +
      `</details>`
    )
  }

  function outlineRow(page: OutlinePage, i: number): string {
    const kinds = OUTLINE_KINDS.map((k) => `<option value="${k}"${k === page.kind ? ' selected' : ''}>${escapeHtml(kindLabel(k))}</option>`).join('')
    /* 数据页给一行提示：数据在哪儿、生成时会变成什么。 */
    const dataHint = page.kind === 'table' && page.table
      ? `<div class="wd-outline-data">${escapeHtml(t('表格数据'))}：${page.table.columns.length} ${escapeHtml(t('列'))} × ${page.table.rows.length} ${escapeHtml(t('行'))} · ${escapeHtml(t('生成时换成真表格（可编辑、可改数）'))}</div>`
      : page.kind === 'chart' && page.chart
        ? `<div class="wd-outline-data">${escapeHtml(t('图表数据'))}：${page.chart.categories.length} ${escapeHtml(t('个分类'))} × ${page.chart.series.length} ${escapeHtml(t('个系列'))} · ${escapeHtml(t('生成时换成真图表（可编辑、可改数）'))}</div>`
        : ''
    /* 规划理由（只读）：这一页要让听众有什么变化、页内的语义关系、节奏标签。
       它们来自上游 design_spec §IX —— 人在这里看到的是「为什么排成这样」。 */
    const planHint = page.audience_move
      ? `<div class="wd-outline-planline">${escapeHtml(t('听众变化'))}：${escapeHtml(page.audience_move)}` +
        (page.rhythm ? ` · ${escapeHtml(t('节奏'))}：${escapeHtml(page.rhythm)}` : '') + `</div>`
      : ''
    const tip = KIND_TIP[page.kind] || t('这一页写清楚一件事就好。')
    return (
      `<div class="wd-outline-row" data-i="${i}">` +
        /* 页型线稿：这一步还没有页面（页面是第 2 阶段才画出来的），所以这里
           给的是这一页**打算长成什么样**的骨架，不假装有一张渲染图。 */
        `<div class="wd-outline-thumb" title="${escapeAttr(t('页面类型'))}">${kindIcon(page.kind)}</div>` +
        `<div class="wd-outline-main">` +
          `<div class="wd-outline-rowhead">` +
            `<span class="wd-outline-no">${i + 1}</span>` +
            `<input class="ol-title" type="text" value="${escapeAttr(page.title)}" placeholder="${escapeAttr(t('这一页的标题'))}">` +
          `</div>` +
          /* 页型与三个动作放同一行：标题那一行只留「序号 + 标题」，宽度全给
             标题 —— 挤在一起时标题只剩 100px 出头，中文标题根本看不全。
             这一行本来就有（页型下拉在那儿），把按钮挪过来不增加高度。 */
          `<div class="wd-outline-rowmeta">` +
            `<label class="ol-kindwrap" title="${escapeAttr(t('页面类型'))}">` +
              `<span class="ol-kindicon">${kindIcon(page.kind)}</span>` +
              `<select class="ol-kind">${kinds}</select>` +
            `</label>` +
            `<span class="wd-outline-rowbtns">` +
              `<button type="button" class="ol-up" title="${escapeAttr(t('上移'))}">${ICON_UP}</button>` +
              `<button type="button" class="ol-down" title="${escapeAttr(t('下移'))}">${ICON_DOWN}</button>` +
              `<button type="button" class="ol-del" title="${escapeAttr(t('删除这一页'))}">${ICON_TRASH}</button>` +
            `</span>` +
          `</div>` +
          `<textarea class="ol-note" rows="2" placeholder="${escapeAttr(t('演讲备注（可选）'))}"></textarea>` +
          `<textarea class="ol-points" rows="3" placeholder="${escapeAttr(t('页面内容：每行一条要点'))}"></textarea>` +
          `<div class="wd-outline-tip">${ICON_TIP}<span>${escapeHtml(tip)}</span></div>` +
          dataHint +
          planHint +
        `</div>` +
      `</div>`
    )
  }

  /**
   * 从 DOM 里读回这份大纲。
   *
   * 为什么**不**在这里丢掉标题为空的页：这张列表要和页卡一一对应 —— 「上移 /
   * 下移 / 删除」都拿着 DOM 序号去索引它。一旦中间有一页被跳过，后面每一页的
   * 序号都会错一格，移走的就成了别人。而「＋ 添加页面」加出来的页**本来**就是
   * 标题空的（用户还没填），跳过它几乎必然出错。
   *
   * 空标题页要不要进第 2 阶段，是**生成时**该管的事（见 runBuild），不是读取时。
   */
  function readOutlineFromDom(): OutlinePage[] {
    const out: OutlinePage[] = []
    el.querySelectorAll<HTMLElement>('.wd-outline-row').forEach((row) => {
      const kind = row.querySelector<HTMLSelectElement>('.ol-kind')!.value
      const title = row.querySelector<HTMLInputElement>('.ol-title')!.value.trim()
      const points = row.querySelector<HTMLTextAreaElement>('.ol-points')!.value
        .split('\n').map((s) => s.replace(/^\s*[-*•]\s*/, '').trim()).filter(Boolean)
      const note = row.querySelector<HTMLTextAreaElement>('.ol-note')!.value.trim()
      const page: OutlinePage = { kind, title, points }
      /* 数据页的**数据要原样带过去**：编辑器改的是标题与要点，表格的行列、
         图表的分类与系列不在输入框里 —— 但它们是第 2 阶段换成真表格 / 真图表
         的唯一依据，丢了这一页就退化成一张画出来的图。
         按 data-i 回查源页，而不是按 DOM 序号 —— 标题为空的页会被跳过，用序号
         会把后面每一页的表格数据都错位一格。 */
      const src = result && result.outline[Number(row.dataset.i)]
      if (src && src.table) page.table = src.table
      if (src && src.chart) page.chart = src.chart
      /* 规划字段也要带过去：服务端据此重渲染 design_spec（人改了标题与要点，
         但「这一页要让听众有什么变化」仍然是这一页的理由）。 */
      if (src) {
        if (src.audience_move) page.audience_move = src.audience_move
        if (src.relationships) page.relationships = src.relationships
        if (src.composition) page.composition = src.composition
        if (src.core_message) page.core_message = src.core_message
        if (src.rhythm) page.rhythm = src.rhythm
      }
      if (note) page.note = note
      out.push(page)
    })
    return out
  }

  function wireOutline() {
    const summary = el.querySelector<HTMLTextAreaElement>('.gen-summary')!
    summary.value = result!.summary
    const err = el.querySelector<HTMLElement>('.ed-generr')!
    err.textContent = error
    /* 摘要的字数实时跟着走：这一栏有上限，超了要当场看见。 */
    const counter = el.querySelector<HTMLElement>('[data-count="summary"]')
    const syncCounter = () => {
      if (counter) counter.textContent = `${summary.value.length} / ${SUMMARY_MAX}`
    }
    syncCounter()
    summary.addEventListener('input', () => { syncCounter(); outlineDirty = true })

    el.querySelectorAll<HTMLElement>('.wd-outline-row').forEach((row) => {
      const i = Number(row.dataset.i)
      const src = result!.outline[i]
      /* 回填：页卡的内容在 DOM 里，而不是模型给的那份 state 里 —— 用户的改动
         才是真值。 */
      const note = row.querySelector<HTMLTextAreaElement>('.ol-note')!
      note.value = src?.note || ''
      const points = row.querySelector<HTMLTextAreaElement>('.ol-points')!
      points.value = (src?.points || []).join('\n')
      /* 改过就算脏：「重新生成大纲」要丢东西，得先问一句。 */
      row.querySelectorAll('input, textarea, select').forEach((f) => {
        f.addEventListener('input', () => { outlineDirty = true })
        f.addEventListener('change', () => { outlineDirty = true })
      })
      row.querySelector<HTMLButtonElement>('.ol-up')?.addEventListener('click', () => move(i, -1))
      row.querySelector<HTMLButtonElement>('.ol-down')?.addEventListener('click', () => move(i, 1))
      row.querySelector<HTMLButtonElement>('.ol-del')?.addEventListener('click', () => removeAt(i))
    })

    el.querySelector<HTMLButtonElement>('.wd-outline-add')?.addEventListener('click', () => {
      result!.outline = readOutlineFromDom()
      result!.outline.push({ kind: 'bullets', title: '', points: [] })
      outlineDirty = true
      render()
    })
    /* 「改材料」：回到第一步改材料与主题，再重新生成。 */
    el.querySelector<HTMLButtonElement>('.wd-gen-reedit')?.addEventListener('click', () => {
      result!.outline = readOutlineFromDom()
      result!.summary = summary.value
      step = 'input'
      error = ''
      render()
    })
    /* 「重新生成大纲」：同一份材料再来一次。改过的话要先确认 —— 不问就丢掉
       用户刚敲的字，比慢半秒糟糕得多。 */
    el.querySelector<HTMLButtonElement>('.wd-gen-back')?.addEventListener('click', () => {
      if (outlineDirty && !window.confirm(t('重新生成大纲会丢掉你在这份大纲上的改动，继续？'))) return
      result!.outline = readOutlineFromDom()
      result!.summary = summary.value
      outlineDirty = false
      error = ''
      void runOutline()
    })
    el.querySelector<HTMLButtonElement>('.wd-gen-build')?.addEventListener('click', () => {
      void runBuild(summary.value)
    })
  }

  /* ── 第 3 步：成稿 ───────────────────────────────────────────────────── */

  /**
   * 成稿简报：这一份稿子现在是什么样。
   *
   * 为什么生成完不直接收手：生成只是**一半**，另一半是「我现在拿到了什么」——
   * 多少页、多少字、讲多久、用的哪个模型、有没有什么要留意的事。这些数字以前
   * 住在「页面管理」那一栏里，那一栏没了，数字得跟着稿子走到这里来。
   *
   * 数字来自画布上那份**真的稿子**（api.deckStats），不是生成时的估算：生成
   * 之后用户可能又改了几页，字数早就不一样了。
   */
  function renderDone(): string {
    const r = result!
    const stats: DeckStats = api.deckStats
      ? api.deckStats()
      : { slides: r.outline.length, chars: 0, minutes: 0 }
    const warns = [...r.warnings].filter(Boolean)
    const route = canDesign() ? t('原生 PPT（表格与图表可编辑）') : t('模板排版（无原生表格 / 图表）')
    return (
      `<div class="wd-done">` +
        `<div class="wd-done-head">` +
          `<span class="wd-done-badge">${ICON_DONE}</span>` +
          `<div class="wd-done-headtext">` +
            `<div class="wd-done-title">${t('已生成')}</div>` +
            `<div class="wd-done-sub">${escapeHtml(r.title || topic || t('PPT 大纲'))}</div>` +
          `</div>` +
        `</div>` +
        `<div class="wd-done-stats">` +
          `<div class="wd-done-stat"><b>${stats.slides}</b><span>${t('页')}</span></div>` +
          `<div class="wd-done-stat"><b>${stats.chars}</b><span>${t('字')}</span></div>` +
          `<div class="wd-done-stat"><b>${stats.minutes}</b><span>${t('分钟')}</span></div>` +
        `</div>` +
        `<div class="wd-done-meta">` +
          `${r.model ? `${escapeHtml(t('模型'))} ${escapeHtml(r.model)} · ` : ''}${escapeHtml(route)}` +
        `</div>` +
        (warns.length
          ? `<details class="wd-done-warn"><summary>${t('{n} 条说明', { n: String(warns.length) })}</summary><ul>${warns.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul></details>`
          : '') +
        `<p class="wd-gen-hint wd-done-lede">${t('稿子已经在中间的画布上，可以直接改。改完用顶栏的保存与导出。')}</p>` +
        `<div class="ed-generr"></div>` +
        `<div class="wd-outline-foot">` +
          `<button type="button" class="wd-done-outline">${t('回到大纲继续改')}</button>` +
          `<button type="button" class="wd-gen-back">${t('重新生成大纲')}</button>` +
        `</div>` +
      `</div>`
    )
  }

  function wireDone() {
    el.querySelector<HTMLElement>('.ed-generr')!.textContent = error
    /* 回到大纲：接着改标题、要点、备注，改完再生成一次。 */
    el.querySelector<HTMLButtonElement>('.wd-done-outline')?.addEventListener('click', () => {
      step = 'outline'
      error = ''
      render()
    })
    el.querySelector<HTMLButtonElement>('.wd-gen-back')?.addEventListener('click', () => {
      if (outlineDirty && !window.confirm(t('重新生成大纲会丢掉你在这份大纲上的改动，继续？'))) return
      outlineDirty = false
      error = ''
      void runOutline()
    })
  }

  function move(i: number, delta: number) {
    if (!result) return
    const list = readOutlineFromDom()
    const j = i + delta
    if (j < 0 || j >= list.length) return
    ;[list[i], list[j]] = [list[j], list[i]]
    result.outline = list
    render()
  }

  function removeAt(i: number) {
    if (!result) return
    const list = readOutlineFromDom()
    list.splice(i, 1)
    result.outline = list
    render()
  }

  async function runBuild(summaryText: string) {
    if (busy || !result) return
    if (!canNative()) {
      error = t('服务端转换器不可用，暂时无法生成原生 PPT')
      el.querySelector<HTMLElement>('.ed-generr')!.textContent = error
      return
    }
    /* 空标题的页（「＋ 添加页面」加出来、还没起名的那一张）不进第 2 阶段 ——
       但它在大纲里仍然占着位置，用户随时能补上标题。
       读出来的这一份**要写回 state**：用户可能从成稿状态点「回到大纲继续改」，
       那时页卡得显示他改过的内容，而不是模型最初给的那一份。 */
    const all = readOutlineFromDom()
    result!.outline = all
    result!.summary = summaryText
    const outline = all.filter((p) => p.title)
    if (!outline.length) {
      error = t('大纲里至少要有一页')
      el.querySelector<HTMLElement>('.ed-generr')!.textContent = error
      return
    }
    busy = true
    error = ''
    const btn = el.querySelector<HTMLButtonElement>('.wd-gen-build')!
    const back = el.querySelector<HTMLButtonElement>('.wd-gen-back')!
    const log = el.querySelector<HTMLElement>('.wd-gen-log')!
    /* 主线：ppt-master 逐页设计（流式，逐页的进度与校验原因推到面板里）。
       服务端没有 Python 编译器时自动走模板路线 —— 少的是原生表格/图表与风格，
       所以要把话说清楚，不能让人以为拿到的是同一种东西。 */
    const designMode = canDesign()
    if (log) {
      log.innerHTML = ''
      log.removeAttribute('hidden')
    }
    btn.disabled = true
    back.disabled = true
    btn.textContent = designMode ? t('正在逐页设计…') : t('正在生成 PPT…')
    try {
      const built = designMode
        ? await designDeckStream({
            outline,
            topic,
            title: result.title,
            summary: summaryText,
            keyPoints: result.keyPoints,
            theme,
            style,
            brand,
            images,
            narration: { enabled: narration },
            size: api.size(),
            language,
            /* 第 1 阶段的计划：服务端据此重渲染 design_spec / spec_lock，
               并给原生对象定 key。 */
            plan: result.plan,
          }, (ev) => appendDesignLog(log, ev))
        : await generateNativeDeck({
            outline,
            topic,
            title: result.title,
            summary: summaryText,
            keyPoints: result.keyPoints,
            theme,
            style,
            size: api.size(),
            language,
          })
      /* 服务端已经写完 .pptx 并读回来了；这一步是把它装进编辑器。 */
      btn.textContent = t('正在渲染可编辑稿…')
      await new Promise((resolve) => setTimeout(resolve, 0))
      const ok = api.apply(built.doc, {
        id: built.id,
        title: built.title,
        slides: built.slides,
        warnings: built.warnings,
        native: built.native
          ? {
              bytes: built.native.bytes,
              editable: built.native.editable,
              nativeObjects: built.native.nativeObjects || [],
            }
          : undefined,
      })
      if (!ok) throw new Error(t('生成结果不是可用文档'))
      /* 成稿已经在画布上了。左栏不再切到别的地方 —— 它就地进入「成稿」状态：
         给出这一份稿子的概况（页 / 字 / 分钟 / 模型 / 说明），接下来去中间的
         画布上改。左栏是这个面板，不是另一个模式。 */
      api.onGenerated?.()
      outlineDirty = false
      step = 'done'
      render()
    } catch (e) {
      error = (e as Error).message
      btn.disabled = false
      back.disabled = false
      btn.textContent = t('确认大纲并生成 PPT')
      el.querySelector<HTMLElement>('.ed-generr')!.textContent = error
    } finally {
      busy = false
    }
  }

  render()
  return {
    el,
    destroy: () => el.remove(),
    focus: () => el.querySelector<HTMLElement>('.gen-material, .gen-summary, .ol-title')?.focus(),
    reset: () => {
      step = 'input'
      result = null
      error = ''
      outlineDirty = false
      render()
    },
  }
}

/** 主题色板小卡：三块颜色 + 名字，说清这一套是什么配色。 */
function themeChip(id: GenTheme, active: boolean): string {
  const [bg, a1, a2] = GEN_THEME_SWATCH[id]
  return (
    `<button type="button" data-theme="${id}" class="${active ? 'is-active' : ''}" title="${escapeAttr(t(GEN_THEME_LABEL[id]))}">` +
    `<span class="wd-start-swatch"><i style="background:${bg}"></i><i style="background:${a1}"></i><i style="background:${a2}"></i></span>` +
    `<span class="wd-start-themename">${escapeHtml(t(GEN_THEME_LABEL[id]))}</span>` +
    `</button>`
  )
}

/** 一份材料的小图标：文件类型认得出，字母就够。 */
const ICONS_DOC = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>`

/* ——— 大纲段的图形零件 ——————————————————————————————————————————————
   卡片头的小图标、页卡的三个动作按钮、贴士的小灯泡。它们是这个面板里
   唯一需要「认得出」的地方，所以统一走 16×16 的线稿，跟页型图标同一套
   画法（见 genform.ts 的 KIND_ICON）。 */

const ICON_CARD_NOTE = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2.5h5.5L12.5 5.5V13a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5z"/><path d="M9.5 2.5V5.5h3M5.5 8.5h5M5.5 11h3"/></svg>`

const ICON_CARD_CHECK = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.4l3.2 3.2L13 4.9"/></svg>`

const ICON_CARD_PLAN = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2l1.55 3.6 3.9.32-2.95 2.45.88 3.75L8 10.38 4.62 12.32l.88-3.75L2.55 6.12l3.9-.32z"/></svg>`

const ICON_TIP = `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.9a4.2 4.2 0 0 0-2.4 7.55c.5.4.8 1 .8 1.6h3.2c0-.6.3-1.2.8-1.6A4.2 4.2 0 0 0 8 1.9z"/><path d="M6.6 12.9h2.8"/></svg>`

const ICON_DONE = `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.4l3.2 3.2L13 4.9"/></svg>`

const ICON_UP = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 12.6V3.6M4.4 7.2L8 3.6l3.6 3.6"/></svg>`

const ICON_DOWN = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3.4v9M4.4 8.8L8 12.4l3.6-3.6"/></svg>`

const ICON_TRASH = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.8 4.3h10.4M6.3 4.3V3a.7.7 0 0 1 .7-.7h2a.7.7 0 0 1 .7.7v1.3M4.2 4.3l.55 8.2a.8.8 0 0 0 .8.75h4.9a.8.8 0 0 0 .8-.75l.55-8.2"/></svg>`

/** 摘要的上限：卡片上那个「32 / 500」里的 500。 */
const SUMMARY_MAX = 500

/**
 * 每一页的小贴士：按页型给一句「这一页怎么写」。
 *
 * 为什么每页都要有：页型是结构，贴士是**写法** —— 「要点页每行一条」这种事，
 * 写在一个地方用户只会看一次，写在每一页旁边，他改那一页时正好看见。
 */
const KIND_TIP: Record<string, string> = {
  cover: '封面页：写一句最想让人记住的话，别塞要点。',
  section: '章节页：只留一个标题，让听众知道换段了。',
  bullets: '要点页：每行一条，超过 5 条就拆成两页。',
  'two-col': '两栏页：左右各讲一件事，别重复。',
  cards: '三卡页：三块各讲一个点，标题短一点。',
  stats: '数字页：只放 1~3 个关键数字，配一句解释。',
  table: '表格页：生成时换成真表格，可编辑、可改数。',
  chart: '图表页：生成时换成真图表，可编辑、可改数。',
  quote: '引用页：一句话加出处，别自己加解释。',
  closing: '结尾页：给一个动作，或一句收束。',
}

/** 把流式事件写成一行行人话，追加到生成日志里。 */
/* 上游那条路线的阶段名与原 ppt-master 的 Step 6/7 一一对应，界面上说人话。 */
const STAGE_LABEL: Record<string, string> = {
  start: '开始',
  design: '逐页设计版面',
  notes: '拆讲稿',
  finalize: 'SVG 后处理',
  'final-gate': '上游终检',
  export: '导出原生 PPT',
  compile: '宿主编译器出稿',
  readback: '读回可编辑文档',
}

function appendDesignLog(host: HTMLElement | null, ev: DesignEvent): void {
  if (!host) return
  const idx = Number(ev.index)
  const errs = Array.isArray(ev.errors) ? (ev.errors as string[]).join('；') : ''

  /* 进度**不追加行**，只更新同一页的那一行：它每 1.5 秒来一次，追加的话
     几分钟后日志就是几百行「正在写」，反而把别的信息淹了。 */
  if (ev.type === 'page-progress') {
    const chars = Number(ev.chars || 0)
    const sec = Math.round(Number(ev.ms || 0) / 1000)
    let row = host.querySelector<HTMLElement>(`.wd-gen-logrow[data-progress-page="${idx}"]`)
    if (!row) {
      row = document.createElement('div')
      row.className = 'wd-gen-logrow is-progress'
      row.dataset.progressPage = String(idx)
      host.appendChild(row)
    }
    row.textContent = `第 ${idx + 1} 页正在写 · 已收到 ${chars} 字 · ${sec} 秒`
    host.scrollTop = host.scrollHeight
    return
  }
  /* 这一页有终态了（成了 / 没过 / 被跳过 / 调不通）：把它的进度行收掉，
     不然它会一直停在「正在写」，看着像还没完。 */
  if (ev.type === 'page-ok' || ev.type === 'page-invalid' || ev.type === 'page-skipped' || ev.type === 'page-error') {
    host.querySelector(`.wd-gen-logrow[data-progress-page="${idx}"]`)?.remove()
  }

  let text = ''
  let kind = 'info'
  switch (ev.type) {
    case 'stage': {
      /* 阶段名给人看得懂的说法；上游那条路线的阶段与原 ppt-master 的 Step 7 对齐。 */
      const label = STAGE_LABEL[String(ev.stage)] || String(ev.stage)
      const route = ev.route ? ` · ${String(ev.route)}` : ''
      /* 并发档位要说出来：几页同时画，用户才知道「为什么这几页的进度是交错的」。 */
      const conc = Number(ev.concurrency || 0) > 1 ? ` · 并发 ${String(ev.concurrency)} 页` : ''
      text = `${label}${route}${conc}`
      break
    }
    case 'gate-repair':
      text = `上游终检登记了阶梯外反复出现的字号：${(ev.sizes as number[] || []).join(' / ')}px`
      kind = 'warn'
      break
    case 'roster-repair':
      text = `${String(ev.from)} 页里有页没通过，已按实际产物重排为 ${String(ev.to)} 页（保住上游导出路线）`
      kind = 'warn'
      break
    case 'page-retry':
      text = `第 ${idx + 1} 页网络抖动，${Math.round(Number(ev.waitMs || 0) / 1000)} 秒后第 ${String(ev.attempt)} 次重试：${String(ev.detail || '')}`
      kind = 'warn'
      break
    case 'page-start':
      text = `第 ${idx + 1} 页 · ${String(ev.title || '')} 开始设计`
      break
    case 'page-invalid':
      text = `第 ${idx + 1} 页校验未过：${errs}`
      kind = 'warn'
      break
    case 'page-ok':
      text = `第 ${idx + 1} 页完成 · ${String(ev.ms ?? '')}ms`
      kind = 'ok'
      break
    case 'page-skipped':
      text = `第 ${idx + 1} 页被跳过：${errs}`
      kind = 'bad'
      break
    case 'page-error':
      text = `第 ${idx + 1} 页模型调用失败：${String(ev.detail || '')}`
      kind = 'bad'
      break
    case 'done':
      text = `完成 · ${String(ev.slides ?? '')} 页`
      kind = 'ok'
      break
    case 'error':
      text = `失败：${String(ev.detail || '')}`
      kind = 'bad'
      break
    default:
      text = String(ev.type)
  }
  const row = document.createElement('div')
  row.className = `wd-gen-logrow is-${kind}`
  row.textContent = text
  host.appendChild(row)
  host.scrollTop = host.scrollHeight
}

function escapeHtml(s: string): string {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;')
}
