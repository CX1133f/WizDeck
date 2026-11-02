// SPDX-License-Identifier: MIT
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * 生成工作台（两阶段 + 原生回读）：材料 → 摘要 + 大纲 → 原生 .pptx → 可编辑稿。
 *
 * 为什么是大纲而不是「一个主题直接出稿」：
 *   长材料一步出稿时，模型会把注意力花在排布上，材料后半段被丢掉，而用户
 *   看不到它到底理解了什么。把「理解」单独做成一步、结果摆出来让人改，才是
 *   「自动总结」真正的用处 —— 改一页的标题比重新生成一份稿便宜得多。
 *
 * 为什么第 2 阶段要过一遍 .pptx：
 *   服务端先写原生文件、再读回来；`apply()` 拿到的就是文件里的完整文档，
 *   而不是一套只活在浏览器里的临时 JSON。
 *
 * 走哪条路（`canDesign()`）：
 *   服务端有 Python 编译器（ppt-master）→ **主线**：模型逐页写版面，引擎把
 *   数据页换成真表格 / 真图表，编译器产出原生 PowerPoint。没有编译器 → 兜底
 *   的模板路线：确定性排版，快，但没有原生表格 / 图表，也用不了风格。
 *   两条路都不是「偷偷降级」：界面上写明当前走哪条、少了什么。
 *
 * 这个组件同时被首屏（startscreen.ts）和 ⋯ 菜单里的对话框（editor.ts）使用，
 * 所以「生成完直接可编辑」只有一份实现。它不碰文档模型：成稿交给调用方的
 * `apply()`，由调用方走不可信闸门（compactload.ts）再进 store。
 */
import { t } from './i18n.ts'
import {
  GEN_THEMES, GEN_THEME_LABEL, GEN_THEME_SWATCH, GEN_TONES, GEN_LANGS,
  OUTLINE_KINDS, kindLabel, styleLabel, STYLE_MODE_LABEL, type GenTheme,
} from './genform.ts'
import {
  generateOutline, generateNativeDeck, designDeckStream, pickTextFile,
  type OutlinePage, type OutlineResult, type ServerStatus, type DesignEvent,
} from './api.ts'

export interface WizardApplyMeta {
  /** 服务端落库的课件 id；没有就是一份还没保存的新稿 */
  id?: string
  title: string
  slides: number
  warnings: string[]
  /** 这份稿子先写成过原生 .pptx，再回读成可编辑文档 */
  native?: {
    bytes: number
    editable: boolean
    /** 这一稿里真正变成原生对象的那些（表格 / 图表） */
    nativeObjects?: Array<{ kind: string; id: string }>
  }
}

export interface WizardApi {
  size(): { width: number; height: number }
  /** 把成稿落进编辑器；返回 false 表示这份文档过不了闸门 */
  apply(doc: unknown, meta: WizardApplyMeta): boolean
  /** 打开网页里的模型配置；保存后返回新的 /health 能力面 */
  configureAi?(): Promise<ServerStatus | null>
}

export interface WizardHandle {
  el: HTMLElement
  destroy(): void
  focus(): void
}

const SAMPLE = '例如：把这份教研记录整理成给家长看的 15 分钟说明会'

/**
 * @param api 成稿的落地方式
 * @param status 服务端能力面（决定「生成」是否可用、模型是谁）
 */
export function createWizard(api: WizardApi, initialStatus: ServerStatus): WizardHandle {
  const el = document.createElement('div')
  el.className = 'wd-gen'

  let step: 'input' | 'outline' = 'input'
  let material = ''
  let materialTitle = ''
  let topic = ''
  let pages = 9
  let audience = ''
  let tone: string = GEN_TONES[0]
  let language: string = GEN_LANGS[0]
  let theme: GenTheme = 'brand'
  /** 风格 id（ppt-master style 工作区）；空 = 不用风格，走默认契约 */
  let style = ''
  let result: OutlineResult | null = null
  let busy = false
  let error = ''
  let status = initialStatus

  const canGenerate = () => status.canGenerate === true
  /* 第 2 阶段要真的写出 .pptx 再读回来；转换器不可用时前端不假装能生成。 */
  const canNative = () => canGenerate() && status.canExport !== false

  function render() {
    if (step === 'input') {
      el.innerHTML = renderInput()
      wireInput()
    } else {
      el.innerHTML = renderOutline()
      wireOutline()
    }
  }

  /* ── 第 1 步：材料 ─────────────────────────────────────────────────── */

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
    return (
      `<div class="wd-gen-grid">` +
        `<label class="wd-gen-span">${t('材料')}` +
          `<span class="wd-gen-hint">${t('粘贴讲稿、笔记、会议记录、文章；也可以留空，只写一个主题')}</span>` +
          `<textarea class="gen-material" rows="7" placeholder="${escapeHtml(SAMPLE)}"></textarea>` +
          `<span class="wd-gen-file"><button type="button" class="gen-pick">${t('读一个文本文件…')}</button>` +
          `<span class="wd-gen-filemeta">${material ? escapeHtml(`${t('已读')} · ${materialTitle || t('粘贴的材料')} · ${material.length} ${t('字')}`) : ''}</span></span>` +
        `</label>` +
        `<label class="wd-gen-span">${t('主题（可空）')}` +
          `<input class="gen-topic" type="text" placeholder="${escapeHtml(t('例如：6 以内的乘法口诀'))}">` +
        `</label>` +
        `<div class="wd-gen-row">` +
          `<label>${t('目标听众')}<input class="gen-audience" type="text" placeholder="${escapeHtml(t('家长 / 学生 / 教研组'))}"></label>` +
          `<label>${t('页数')}<input class="gen-pages" type="number" min="3" max="30" value="${pages}"></label>` +
        `</div>` +
        `<div class="wd-gen-row">` +
          `<label>${t('语气')}<select class="gen-tone">${GEN_TONES.map((x) => `<option${x === tone ? ' selected' : ''}>${t(x)}</option>`).join('')}</select></label>` +
          `<label>${t('语言')}<select class="gen-lang">${GEN_LANGS.map((x) => `<option${x === language ? ' selected' : ''}>${x}</option>`).join('')}</select></label>` +
        `</div>` +
        `<div class="wd-gen-span">` +
          `<div class="wd-gen-label">${t('主题风格')}</div>` +
          `<div class="wd-start-themes">${GEN_THEMES.map((id) => themeChip(id, id === theme)).join('')}</div>` +
        `</div>` +
        `<div class="wd-gen-span">` +
          `<div class="wd-gen-label">${t('叙事与视觉风格')}</div>` +
          `<select class="gen-style">${styleOptions()}</select>` +
          `<div class="wd-gen-styleinfo">${styleInfoHtml()}</div>` +
        `</div>` +
        aiLine +
        `<div class="ed-generr"></div>` +
        `<div class="wd-gen-actions">` +
          `<button type="button" class="wd-gen-go ed-primary"${canGenerate() ? '' : ' disabled'}>${t('生成大纲')}</button>` +
        `</div>` +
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
    const pick = q<HTMLButtonElement>('.gen-pick')
    ta.value = material
    tp.value = topic
    au.value = audience
    pg.value = String(pages)
    err.textContent = error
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
    pick?.addEventListener('click', () => {
      void (async () => {
        const file = await pickTextFile()
        if (!file) return
        const text = await file.text()
        material = text
        materialTitle = file.name
        render()
      })()
    })
    el.querySelectorAll<HTMLButtonElement>('.wd-gen-config').forEach((btn) => {
      btn.addEventListener('click', () => {
        void (async () => {
          if (!api.configureAi) return
          /* 配置框关掉后会 render()；先把用户已经打了一半的内容收回状态，
             否则填了材料再点「配置模型」会被清空。 */
          material = ta.value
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
      material = ta.value
      topic = tp.value.trim()
      audience = au.value.trim()
      pages = Math.max(3, Math.min(30, Number(pg.value) || 9))
      tone = tn.value
      language = lg.value
      if (!material.trim() && !topic) {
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

  async function runOutline() {
    if (busy) return
    busy = true
    error = ''
    const go = el.querySelector<HTMLButtonElement>('.wd-gen-go')
    const label = go ? go.textContent : ''
    if (go) {
      go.disabled = true
      go.textContent = t('正在总结材料…')
    }
    try {
      result = await generateOutline({
        topic, material, materialTitle, pages, audience, tone, language,
        /* 风格要带进第 1 阶段：它决定的不是「怎么画」，还有「怎么讲」。 */
        style, size: api.size(),
      })
      step = 'outline'
      render()
    } catch (e) {
      error = (e as Error).message
      if (go) {
        go.disabled = false
        go.textContent = label || t('生成大纲')
      }
      const err = el.querySelector<HTMLElement>('.ed-generr')
      if (err) err.textContent = error
    } finally {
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

  /** 选中风格的说明：它是什么方法、自带什么色板。 */
  function styleInfoHtml(): string {
    const s = (status.styles || []).find((x) => x.id === style)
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
          `<div class="wd-outline-meta">${r.pages} ${t('页')}${r.model ? ` · ${escapeHtml(r.model)}` : ''}</div>` +
        `</div>` +
        `<div class="wd-gen-hint">${t('大纲可以直接改。生成时先写成原生 PowerPoint，再以可编辑元素打开。')}</div>` +
        `<label class="wd-outline-summary">${t('摘要（可以改，它会被用来写每一页的内容）')}` +
          `<textarea class="gen-summary" rows="4"></textarea>` +
        `</label>` +
        (r.keyPoints.length
          ? `<div class="wd-outline-key"><b>${t('关键结论')}</b><ul>${r.keyPoints.map((k) => `<li>${escapeHtml(k)}</li>`).join('')}</ul></div>`
          : '') +
        planNoteHtml(r) +
        (warns.length ? `<details class="wd-outline-warn"><summary>${t('{n} 条说明', { n: String(warns.length) })}</summary><ul>${warns.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul></details>` : '') +
        `<div class="wd-outline-list">${rows}</div>` +
        `<div class="wd-outline-tools">` +
          `<button type="button" class="wd-outline-add">${t('+ 加一页')}</button>` +
          `<button type="button" class="wd-gen-back">${t('改材料，重新总结')}</button>` +
        `</div>` +
        `<div class="ed-generr"></div>` +
        `<div class="wd-gen-mode">${routeNoteHtml()}</div>` +
        `<div class="wd-gen-log" hidden></div>` +
        `<div class="wd-gen-actions">` +
          `<button type="button" class="wd-gen-build ed-primary"${canNative() ? '' : ' disabled'}>${t('生成原生 PPT')}</button>` +
        `</div>` +
      `</div>`
    )
  }

  /** 规划摘要：上游的沟通契约与叙事模式 —— 让人知道这份稿子为什么这么排。 */
  function planNoteHtml(r: OutlineResult): string {
    const m = r.planMeta
    if (!m) return ''
    const bits: string[] = []
    if (m.mode) bits.push(`${t('叙事模式')}：${escapeHtml(STYLE_MODE_LABEL[m.mode] || m.mode)}`)
    if (m.readingMode) bits.push(`${t('阅读模式')}：${escapeHtml(m.readingMode)}`)
    if (m.style) bits.push(`${t('风格')}：${escapeHtml(styleLabel(m.style))}`)
    const comm = m.communication || {}
    return (
      `<div class="wd-outline-plan">` +
        `<b>${t('规划（来自 ppt-master 的 Strategist）')}</b>` +
        (bits.length ? `<span class="wd-gen-hint">${bits.join(' · ')}</span>` : '') +
        (comm.core_message ? `<div class="wd-gen-hint">${t('核心信息')}：${escapeHtml(comm.core_message)}</div>` : '') +
        (comm.audience ? `<div class="wd-gen-hint">${t('受众')}：${escapeHtml(comm.audience)}</div>` : '') +
      `</div>`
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
    return (
      `<div class="wd-outline-row" data-i="${i}">` +
        `<div class="wd-outline-rowhead">` +
          `<span class="wd-outline-no">${i + 1}</span>` +
          `<select class="ol-kind">${kinds}</select>` +
          `<input class="ol-title" type="text" value="${escapeAttr(page.title)}" placeholder="${escapeAttr(t('这一页的标题'))}">` +
          `<span class="wd-outline-rowbtns">` +
            `<button type="button" class="ol-up" title="${escapeAttr(t('上移'))}">↑</button>` +
            `<button type="button" class="ol-down" title="${escapeAttr(t('下移'))}">↓</button>` +
            `<button type="button" class="ol-del" title="${escapeAttr(t('删除这一页'))}">×</button>` +
          `</span>` +
        `</div>` +
        `<textarea class="ol-points" rows="2" placeholder="${escapeAttr(t('每行一条要点'))}">${escapeHtml(page.points.join('\n'))}</textarea>` +
        dataHint +
        planHint +
        `<input class="ol-note" type="text" value="${escapeAttr(page.note || '')}" placeholder="${escapeAttr(t('演讲备注（可选）'))}">` +
      `</div>`
    )
  }

  function readOutlineFromDom(): OutlinePage[] {
    const out: OutlinePage[] = []
    el.querySelectorAll<HTMLElement>('.wd-outline-row').forEach((row, i) => {
      const kind = row.querySelector<HTMLSelectElement>('.ol-kind')!.value
      const title = row.querySelector<HTMLInputElement>('.ol-title')!.value.trim()
      const points = row.querySelector<HTMLTextAreaElement>('.ol-points')!.value
        .split('\n').map((s) => s.replace(/^\s*[-*•]\s*/, '').trim()).filter(Boolean)
      const note = row.querySelector<HTMLInputElement>('.ol-note')!.value.trim()
      if (!title) return
      const page: OutlinePage = { kind, title, points }
      /* 数据页的**数据要原样带过去**：编辑器改的是标题与要点，表格的行列、
         图表的分类与系列不在输入框里 —— 但它们是第 2 阶段换成真表格 / 真图表
         的唯一依据，丢了这一页就退化成一张画出来的图。 */
      const src = result && result.outline[i]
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

    el.querySelectorAll<HTMLButtonElement>('.wd-outline-row').forEach((row) => {
      const i = Number(row.dataset.i)
      row.querySelector<HTMLButtonElement>('.ol-up')?.addEventListener('click', () => move(i, -1))
      row.querySelector<HTMLButtonElement>('.ol-down')?.addEventListener('click', () => move(i, 1))
      row.querySelector<HTMLButtonElement>('.ol-del')?.addEventListener('click', () => removeAt(i))
    })
    el.querySelector<HTMLButtonElement>('.wd-outline-add')?.addEventListener('click', () => {
      result!.outline = readOutlineFromDom()
      result!.outline.push({ kind: 'bullets', title: '', points: [] })
      render()
    })
    el.querySelector<HTMLButtonElement>('.wd-gen-back')?.addEventListener('click', () => {
      result!.outline = readOutlineFromDom()
      result!.summary = summary.value
      step = 'input'
      error = ''
      render()
    })
    el.querySelector<HTMLButtonElement>('.wd-gen-build')?.addEventListener('click', () => {
      void runBuild(summary.value)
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
    const outline = readOutlineFromDom()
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
    /* 主线：ppt-master 逐页设计（流式，逐页的进度与校验原因推到右栏）。
       服务端没有 Python 编译器时自动走模板路线 —— 少的是原生表格/图表与风格，
       所以要把话说清楚，不能让人以为拿到的是同一种东西。 */
    const designMode = canDesign()
    if (log) {
      log.innerHTML = ''
      log.removeAttribute('hidden')
    }
    btn.disabled = true
    back.disabled = true
    btn.textContent = designMode ? t('正在逐页设计…') : t('正在生成原生 PPT…')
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
    } catch (e) {
      error = (e as Error).message
      btn.disabled = false
      back.disabled = false
      btn.textContent = t('生成原生 PPT')
      el.querySelector<HTMLElement>('.ed-generr')!.textContent = error
    } finally {
      busy = false
    }
  }

  render()
  return {
    el,
    destroy: () => el.remove(),
    focus: () => el.querySelector<HTMLElement>('.gen-material, .gen-summary')?.focus(),
  }
}

/** 把流式事件写成一行行人话，追加到右边的生成日志里。 */
function appendDesignLog(host: HTMLElement | null, ev: DesignEvent): void {
  if (!host) return
  const idx = Number(ev.index)
  const errs = Array.isArray(ev.errors) ? (ev.errors as string[]).join('；') : ''
  let text = ''
  let kind = 'info'
  switch (ev.type) {
    case 'stage':
      text = `阶段 · ${String(ev.stage)}`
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

function themeChip(id: GenTheme, active: boolean): string {
  const [bg, a1, a2] = GEN_THEME_SWATCH[id]
  return (
    `<button type="button" data-theme="${id}" class="${active ? 'is-active' : ''}" title="${escapeAttr(t(GEN_THEME_LABEL[id]))}">` +
    `<span class="wd-start-swatch"><i style="background:${bg}"></i><i style="background:${a1}"></i><i style="background:${a2}"></i></span>` +
    `<span class="wd-start-themename">${escapeHtml(t(GEN_THEME_LABEL[id]))}</span>` +
    `</button>`
  )
}

function escapeHtml(s: string): string {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;')
}
