/* ============================================================================
   server/core/spec-schema.mjs — 按 **上游自己的 JSON schema** 校验规划产物
   ----------------------------------------------------------------------------
   上游 ppt-master 把规划产物的语法写成了机器可读的两份 schema：

     vendor/ppt-master-main/skills/ppt-master/templates/schemas/design_spec.schema.json
     vendor/ppt-master-main/skills/ppt-master/templates/schemas/spec_lock.schema.json

   它们的 `x-markdown` 段描述了解析器要做什么：
     · design_spec → `heading-sections-v1`：章节正则、必填、顺序、最小正文长度、
       未填占位符（`[fill …]`）、每页必填字段（Audience move / Relationships）；
     · spec_lock  → `heading-data-lines-v1`：章节 + `- key: value` 行、必填字段、
       字段枚举、正则、条目键格式，以及若干条件（custom 模式要有 behavior 等）。

   这里**不手写一份镜像规则**：判定完全由上游 schema 文件驱动 —— 上游改了
   schema，我们跟着变。读不到 schema 就直接报错（fail-closed），绝不"看着像就行"。

   上游另有一个权威校验入口 `project_manager.py validate <project>`（走 Python，
   还要整个项目目录结构）。本模块是无依赖的**前置**校验；Python 在时，
   strategist.mjs 会再跑一次上游 CLI 作为权威复核。
   ========================================================================== */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 上游 schema 的相对位置（相对 skill 根）。 */
const SCHEMA_FILES = {
  design: 'templates/schemas/design_spec.schema.json',
  lock: 'templates/schemas/spec_lock.schema.json',
}

/** 找 vendor 里 ppt-master 的根目录（skills 的上一级）。 */
export function skillRoot(root) {
  return join(root, 'vendor', 'ppt-master-main', 'skills', 'ppt-master')
}

/**
 * 读上游的两份 schema。读不到就抛 —— 静默降级会让"校验通过"变成一句空话。
 * @param {string} root 仓库根
 */
export function loadSpecSchemas(root) {
  const base = skillRoot(root)
  const read = (rel) => JSON.parse(readFileSync(join(base, rel), 'utf8'))
  return {
    design: read(SCHEMA_FILES.design),
    lock: read(SCHEMA_FILES.lock),
  }
}

/* ── 通用小工具 ─────────────────────────────────────────────────────────── */

const lines = (text) => String(text || '').split(/\r?\n/)

/** 第一处非空行是不是带 schema marker。 */
function hasMarker(text, marker) {
  for (const l of lines(text)) {
    const t = l.trim()
    if (!t) continue
    return t.includes(`ppt-master-schema: ${marker}`)
  }
  return false
}

/**
 * 把 Python 风格的内联标志 (?im) 翻成 JS 的 flags。
 * 上游的 schema 里正则是 Python 写的（`(?im)^\\|...`），JS 直接 new RegExp 会报错。
 */
function pyRegex(pattern, extraFlags = '') {
  let src = String(pattern || '')
  let flags = extraFlags
  const inline = /^\(\?([imsux]+)\)/.exec(src)
  if (inline) {
    src = src.slice(inline[0].length)
    for (const f of inline[1]) {
      if (f === 'i' || f === 'm' || f === 's') flags += f
      /* x / u 在这里没有对应语义，忽略 */
    }
  }
  try {
    return new RegExp(src, flags)
  } catch {
    return null
  }
}

/** 收集未填的占位符（上游用 unresolved_patterns 表达）。 */
function unresolved(text, patterns) {
  const out = []
  for (const p of patterns || []) {
    let re
    try { re = pyRegex(p, 'g') } catch { continue }
    const hits = String(text || '').match(re)
    if (hits && hits.length) out.push({ pattern: p, count: hits.length })
  }
  return out
}

/**
 * 按 `^## 标题` 切章节。
 * @returns {{heading:string, body:string, start:number}[]}
 */
function splitSections(text) {
  const src = lines(text)
  const out = []
  let cur = null
  src.forEach((line, i) => {
    const m = /^##[ \t]+(.+?)[ \t]*$/.exec(line)
    if (m) {
      if (cur) { cur.end = i; out.push(cur) }
      cur = { heading: m[1], body: '', start: i + 1, end: src.length }
      return
    }
    if (cur) cur.body += (cur.body ? '\n' : '') + line
  })
  if (cur) out.push(cur)
  return out
}

/** 章节标题 → schema 里的 section id（用上游给的 pattern 匹配）。 */
function matchSection(sectionDefs, heading) {
  for (const def of sectionDefs) {
    let re
    try { re = pyRegex(def.pattern, 'i') } catch { continue }
    if (re.test(heading.trim())) return def
  }
  return null
}

/* ── design_spec.md ─────────────────────────────────────────────────────── */

/**
 * 校验 design_spec.md（`heading-sections-v1`）。
 * @param {string} text
 * @param {object} schema 上游 design_spec.schema.json
 * @returns {{ok:boolean, errors:string[], warnings:string[]}}
 */
export function validateDesignSpec(text, schema) {
  const errors = []
  const warnings = []
  const x = (schema && schema['x-markdown']) || {}
  const str = String(text || '')

  if (!hasMarker(str, x.marker || 'design-spec/v1')) {
    errors.push(`缺少 schema 标记（第一行应为 <!-- ppt-master-schema: ${x.marker} -->`)
  }

  for (const u of unresolved(str, x.unresolved_patterns)) {
    errors.push(`有 ${u.count} 处未填的占位符（${u.pattern}）`)
  }

  const defs = x.sections || []
  const found = splitSections(str)
  const byId = new Map()
  for (const sec of found) {
    const def = matchSection(defs, sec.heading)
    if (!def) {
      warnings.push(`章节「${sec.heading}」不在上游词表里`)
      continue
    }
    if (byId.has(def.id)) {
      errors.push(`章节 ${def.id} 出现了两次`)
      continue
    }
    byId.set(def.id, { def, sec })
  }

  for (const def of defs) {
    const hit = byId.get(def.id)
    if (!hit) {
      /* 必填章节缺了才报错；可选章节缺了不算事，但**存在时照样要校验**。 */
      if (def.required) errors.push(`缺少章节 ${def.id}（${def.pattern}）`)
      continue
    }
    const body = hit.sec.body.trim()
    if (def.min_body_chars && body.length < def.min_body_chars) {
      errors.push(`章节 ${def.id} 是空的`)
    }
  }

  /* 章节顺序：上游要求 I–X 按序出现。 */
  const order = x.section_order || []
  let last = -1
  for (const sec of found) {
    const def = matchSection(defs, sec.heading)
    if (!def) continue
    const idx = order.indexOf(def.id)
    if (idx < 0) continue
    if (idx < last) errors.push(`章节 ${def.id} 的顺序不对`)
    last = Math.max(last, idx)
  }

  /* 每页必填字段。 */
  const slides = x.slides
  if (slides) {
    const outline = byId.get(slides.section)
    if (!outline) {
      errors.push(`缺少章节 ${slides.section}（内容大纲）`)
    } else {
      const blocks = splitSlideBlocks(outline.sec.body, slides.heading_pattern)
      if (!blocks.length) {
        errors.push('内容大纲里没有任何 Slide 块')
      }
      for (const b of blocks) {
        for (const field of slides.required_fields || []) {
          /* 上游这里是**区分大小写**的（project_specs.py 只加 MULTILINE），
             所以这里也不能加 i —— 否则我们比上游松。 */
          const re = pyRegex(`^[ \\t]*-[ \\t]+(?:\\*\\*)?${escapeRe(field)}(?:\\*\\*)?[ \\t]*:`, 'm')
          if (!re || !re.test(b.body)) {
            errors.push(`Slide ${b.name} 缺少 ${field} 行`)
          }
        }
      }
      /* §I 声明的页数必须与 §IX 的 Slide 块数一致（上游同款规则）。 */
      const declared = declaredPageCount(byId.get('project_information'))
      if (declared !== null && declared !== blocks.length) {
        errors.push(`§I 写的是 ${declared} 页，但 §IX 里有 ${blocks.length} 个 Slide 块`)
      }
    }
  }

  /* 条件：例如 §VIII 选了 ai，就要在 §III 有 AI Image Strategy。 */
  for (const cond of x.conditions || []) {
    if (!cond.when || !cond.then) continue
    const sec = byId.get(cond.when.section)
    if (!sec) continue
    const bodyRe = pyRegex(cond.when.body_regex, 'im')
    if (!bodyRe || !bodyRe.test(sec.sec.body)) continue
    for (const sub of cond.then.required_subheadings || []) {
      const target = byId.get(sub.section)
      if (!target) continue
      const headRe = pyRegex(`^#{3,6}[ \\t]+${escapeRe(sub.heading)}[ \\t]*$`, 'im')
      if (!headRe || !headRe.test(target.sec.body)) {
        errors.push(`章节 ${sub.section} 缺少子标题「${sub.heading}」`)
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings }
}

/** §I 的 Page Count 声明（上游要求它与 §IX 的 Slide 块数一致）。 */
function declaredPageCount(section) {
  if (!section) return null
  const m = /^\|\s*Page Count\s*\|\s*(\d+)\s*\|/im.exec(section.sec.body)
  return m ? Number(m[1]) : null
}

/** 把 §IX 正文按 Slide 标题切成块。heading_pattern 匹配的是**标题文字**（去掉 # 前缀）。 */
function splitSlideBlocks(body, headingPattern) {
  const src = lines(body)
  let re
  try { re = pyRegex(headingPattern, 'im') } catch { return [] }
  const heads = []
  src.forEach((line, i) => {
    const hm = /^#{3,6}[ \t]+(.*)$/.exec(line)
    if (!hm) return
    const m = re.exec(hm[1])
    if (m) heads.push({ i, name: (m[1] || '').trim() })
  })
  return heads.map((h, idx) => ({
    name: h.name,
    body: src.slice(h.i + 1, idx + 1 < heads.length ? heads[idx + 1].i : src.length).join('\n'),
  }))
}

/* ── spec_lock.md ───────────────────────────────────────────────────────── */

/**
 * 校验 spec_lock.md（`heading-data-lines-v1`）。
 * @param {string} text
 * @param {object} schema 上游 spec_lock.schema.json
 */
export function validateSpecLock(text, schema) {
  const errors = []
  const warnings = []
  const x = (schema && schema['x-markdown']) || {}
  const str = String(text || '')

  if (!hasMarker(str, x.marker || 'spec-lock/v1')) {
    errors.push(`缺少 schema 标记（第一行应为 <!-- ppt-master-schema: ${x.marker} -->`)
  }
  for (const u of unresolved(str, x.unresolved_patterns)) {
    errors.push(`有 ${u.count} 处未填的占位符（${u.pattern}）`)
  }

  const defs = x.sections || []
  const found = splitSections(str)
  const byId = new Map()
  for (const sec of found) {
    const def = matchSection(defs, sec.heading)
    if (!def) {
      errors.push(`章节「${sec.heading}」不在上游词表里`)
      continue
    }
    if (byId.has(def.id)) {
      errors.push(`章节 ${def.id} 出现了两次`)
      continue
    }
    byId.set(def.id, { def, sec })
  }

  for (const def of defs) {
    const hit = byId.get(def.id)
    if (!hit) {
      if (def.required) errors.push(`缺少章节 ${def.id}`)
      continue
    }
    const entries = parseLockEntries(hit.sec.body, def.id === 'forbidden')
    if (def.min_entries && entries.length < def.min_entries) {
      errors.push(`章节 ${def.id} 至少要有 ${def.min_entries} 行`)
    }
    if (def.min_body_chars && hit.sec.body.trim().length < def.min_body_chars) {
      errors.push(`章节 ${def.id} 是空的`)
    }
    /* strict_lines：除 forbidden 外，正文只允许 `- key: value` 行。 */
    if (x.strict_lines && def.id !== 'forbidden') {
      for (const l of lines(hit.sec.body)) {
        const t = l.trim()
        if (!t) continue
        if (!/^-\s+[^:]+:\s*.*$/.test(t)) {
          errors.push(`章节 ${def.id} 里有不合法的行：${t.slice(0, 40)}`)
        }
      }
    }
    const keys = entries.map((e) => e.key)
    for (const f of def.required_fields || []) {
      if (!keys.includes(f)) errors.push(`章节 ${def.id} 缺少 ${f}`)
    }
    if (def.allowed_fields) {
      for (const k of keys) {
        if (!def.allowed_fields.includes(k)) {
          errors.push(`章节 ${def.id} 有上游没有的字段 ${k}`)
        }
      }
    }
    if (def.entry_key_pattern) {
      const re = pyRegex(def.entry_key_pattern)
      for (const e of entries) if (re && !re.test(e.key)) errors.push(`章节 ${def.id} 的键 ${e.key} 不合法`)
    }
    if (def.value_enum) {
      for (const e of entries) {
        if (!def.value_enum.includes(e.value)) errors.push(`章节 ${def.id} 的 ${e.key} 取值不合法：${e.value}`)
      }
    }
    for (const [key, allowed] of Object.entries(def.field_enums || {})) {
      for (const e of entries) {
        if (e.key === key && !allowed.includes(e.value)) {
          errors.push(`章节 ${def.id} 的 ${key} 取值不合法：${e.value}`)
        }
      }
    }
    if (def.value_pattern) {
      const re = pyRegex(def.value_pattern)
      for (const e of entries) if (re && !re.test(e.value)) errors.push(`章节 ${def.id} 的 ${e.key} 取值不合法：${e.value}`)
    }
    for (const [key, pattern] of Object.entries(def.field_patterns || {})) {
      const re = pyRegex(pattern)
      for (const e of entries) {
        if (e.key === key && re && !re.test(e.value)) errors.push(`章节 ${def.id} 的 ${key} 取值不合法：${e.value}`)
      }
    }
    /* typography：字体族是栈、其余是像素数。 */
    for (const rule of def.field_value_rules || []) {
      const keyRe = pyRegex(rule.key_pattern)
      const valueRe = pyRegex(rule.value_pattern)
      if (!keyRe || !valueRe) continue
      for (const e of entries) {
        if (!keyRe.test(e.key)) continue
        if (!valueRe.test(e.value)) {
          errors.push(`章节 ${def.id} 的 ${e.key} ${rule.requirement}`)
        }
      }
    }
  }

  /* 条件：custom 模式要有 behavior 之类。 */
  for (const cond of x.conditions || []) {
    if (!cond.when || !cond.then) continue
    const hit = byId.get(cond.when.section)
    if (!hit) continue
    const entries = parseLockEntries(hit.sec.body, false)
    const values = Object.fromEntries(entries.map((e) => [e.key, e.value]))
    if (cond.when.field && cond.when.equals !== undefined && values[cond.when.field] !== cond.when.equals) continue
    for (const need of cond.then.required_fields || []) {
      /* ★ `fields` 在上游 schema 里是**数组**（`["mode_behavior"]`），不是空格分隔的
         字符串。这里原来按字符串 split —— 于是只要锁里命中了任何一个条件
         （mode: custom / visual_style: custom / icons.library: tabler-outline …），
         校验就抛一句 `split is not a function`，整条规划以 500 崩掉，而不是给出一句
         「这份锁不合规」。数组与字符串两种形状都收下。 */
      const list = Array.isArray(need.fields)
        ? need.fields
        : String(need.fields || '').split(/\s+/).filter(Boolean)
      for (const f of list) {
        if (f && !(f in values)) errors.push(`章节 ${need.section} 在此条件下缺少 ${f}`)
      }
    }
  }

  /* forbidden：非基线行必须以 (user) 收尾（上游项目级规则）。 */
  const forb = byId.get('forbidden')
  if (forb) {
    const rows = lines(forb.sec.body).map((l) => l.trim()).filter((l) => l.startsWith('- '))
    for (const row of rows) {
      if (row.endsWith('(user)')) continue
      if (isBaselineForbidden(row)) continue
      errors.push(`forbidden 里有未标注来源的规则：${row.slice(0, 60)}`)
    }
  }

  return { ok: errors.length === 0, errors, warnings }
}

/** 上游的技术基线行（这些不需要 (user) 标注）。 */
export function isBaselineForbidden(row) {
  const r = row.replace(/^-\s*/, '')
  if (/`mask`|<style>|`class`|foreignObject|textPath|@font-face|<animate|<set>|<script>|<iframe>/i.test(r)) return true
  if (/HTML named entities/i.test(r)) return true
  return false
}

/** 把章节正文解析成 `- key: value` 条目。forbidden 是字面清单，没有 key。 */
function parseLockEntries(body, isLiteral) {
  const out = []
  for (const l of lines(body)) {
    const t = l.trim()
    if (!t.startsWith('- ')) continue
    if (isLiteral) { out.push({ key: t.slice(2), value: '' }); continue }
    const m = /^-\s+([^:]+):\s*(.*)$/.exec(t)
    if (!m) continue
    out.push({ key: m[1].trim(), value: m[2].trim() })
  }
  return out
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
