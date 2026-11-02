/* ============================================================================
   server/core/store.mjs — 课件仓库（接口 + 两个实现）
   ----------------------------------------------------------------------------
   为什么先定接口再写实现：这个服务最终要嵌进 TeacherWiz。那里的存储是它自己
   的数据库，不是我们这里的目录。所以「怎么存」必须是一个可以换掉的东西：

     DeckStore（接口）
       list({limit, offset}) → { items: DeckSummary[], total }
       get(id)               → Deck | null
       create(fields)        → Deck
       update(id, patch)     → Deck | null
       remove(id)            → boolean
       putNative(id, bytes)  → void      （可选）存生成时那份原生 .pptx
       getNative(id)         → Buffer    （可选）取回它

   默认实现 FileDeckStore：一个课件一个 JSON 文件，原子写（临时文件 + rename），
   不需要数据库、不需要外部服务，clone 下来就能跑。并发上限就是单进程，
   对「一个人用、或一个学校部署」的场景足够，也不会在迁移时留下一堆没用的表。

   TeacherWiz 侧要换存储时，实现这五个方法即可 —— 其余代码一行都不用改。
   （原生 .pptx 那两个方法是可选的：换存储时没实现，下载就退回按当前文档导出。）
   ========================================================================== */
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

export const DECK_ID_PATTERN = /^dk_[a-z0-9]{12}$/

export function newDeckId() {
  return `dk_${crypto.randomBytes(6).toString('hex')}`
}

/** 只把列表页需要的东西拿出来（doc 可能很大，不参与列表）。 */
export function summarizeDeck(deck) {
  return {
    id: deck.id,
    title: deck.title || '未命名演示',
    slides: Number(deck.slides) || 0,
    theme: deck.theme || '',
    createdAt: deck.createdAt,
    updatedAt: deck.updatedAt,
    model: deck.model || '',
    source: deck.source
      ? { topic: deck.source.topic || '', summary: (deck.source.summary || '').slice(0, 200) }
      : null,
  }
}

/** 校验一份要落库的记录；不合法直接抛，让 API 层回 400。 */
export function assertDeck(deck) {
  if (!deck || typeof deck !== 'object') throw new Error('deck 必须是对象')
  if (!deck.id || !DECK_ID_PATTERN.test(deck.id)) throw new Error(`非法 id：${deck.id}`)
  if (!deck.doc || typeof deck.doc !== 'object') throw new Error('deck.doc 必须是对象')
  if (!Array.isArray(deck.doc.slides)) throw new Error('deck.doc.slides 必须是数组')
  return deck
}

/** 按 id 分文件、原子写的仓库。 */
export class FileDeckStore {
  constructor({ dir }) {
    this.dir = dir
    this.kind = 'file'
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true })
    return this
  }

  path(id) {
    return path.join(this.dir, `${id}.json`)
  }

  /** 原生 .pptx 与 JSON 并排放：<id>.pptx。 */
  nativePath(id) {
    return path.join(this.dir, `${id}.pptx`)
  }

  async get(id) {
    if (!DECK_ID_PATTERN.test(String(id || ''))) return null
    try {
      const raw = await fs.readFile(this.path(id), 'utf8')
      return JSON.parse(raw)
    } catch (e) {
      if (e && e.code === 'ENOENT') return null
      throw e
    }
  }

  /** 存生成时那份原生 .pptx（字节原样保存）。 */
  async putNative(id, bytes) {
    if (!DECK_ID_PATTERN.test(String(id || ''))) return false
    const file = this.nativePath(id)
    const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`
    await fs.mkdir(this.dir, { recursive: true })
    await fs.writeFile(tmp, Buffer.from(bytes))
    await fs.rename(tmp, file)
    return true
  }

  /** 取回它；没有就 null。 */
  async getNative(id) {
    if (!DECK_ID_PATTERN.test(String(id || ''))) return null
    try {
      return await fs.readFile(this.nativePath(id))
    } catch (e) {
      if (e && e.code === 'ENOENT') return null
      throw e
    }
  }

  async _write(deck) {
    assertDeck(deck)
    const file = this.path(deck.id)
    const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`
    await fs.mkdir(this.dir, { recursive: true })
    await fs.writeFile(tmp, JSON.stringify(deck), 'utf8')
    await fs.rename(tmp, file)
    return deck
  }

  async create(fields) {
    const now = new Date().toISOString()
    const deck = {
      id: fields.id || newDeckId(),
      title: String(fields.title || '未命名演示').slice(0, 200),
      slides: Number(fields.slides) || (fields.doc && fields.doc.slides ? fields.doc.slides.length : 0),
      theme: fields.theme || '',
      model: fields.model || '',
      warnings: Array.isArray(fields.warnings) ? fields.warnings : [],
      source: fields.source || null,
      doc: fields.doc,
      createdAt: now,
      updatedAt: now,
      version: 1,
      /* 生成时那份原生 .pptx 对应的版本号。文档一改（version 变 2），
         这个值就对不上了 —— 那时下载要按当前内容重新导出，不能再发旧文件。 */
      nativeVersion: fields.native ? 1 : 0,
    }
    return this._write(deck)
  }

  async update(id, patch) {
    const current = await this.get(id)
    if (!current) return null
    const next = {
      ...current,
      ...patch,
      id: current.id,
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
      version: (Number(current.version) || 1) + 1,
    }
    if (patch && patch.doc) next.slides = Array.isArray(patch.doc.slides) ? patch.doc.slides.length : current.slides
    return this._write(next)
  }

  async remove(id) {
    if (!DECK_ID_PATTERN.test(String(id || ''))) return false
    try {
      await fs.unlink(this.path(id))
      /* 原生 .pptx 是附带的，删课件时一起清掉，不留孤儿。 */
      await fs.unlink(this.nativePath(id)).catch(() => {})
      return true
    } catch (e) {
      if (e && e.code === 'ENOENT') return false
      throw e
    }
  }

  async list({ limit = 50, offset = 0 } = {}) {
    let names = []
    try {
      names = await fs.readdir(this.dir)
    } catch (e) {
      if (e && e.code === 'ENOENT') return { items: [], total: 0 }
      throw e
    }
    const ids = names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5))
    const decks = []
    for (const id of ids) {
      const d = await this.get(id).catch(() => null)
      if (d) decks.push(d)
    }
    decks.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    const total = decks.length
    const start = Math.max(0, Number(offset) || 0)
    const end = start + Math.max(1, Math.min(200, Number(limit) || 50))
    return { items: decks.slice(start, end).map(summarizeDeck), total }
  }
}

/** 进程内仓库：测试与「宿主自己存」的场景用，进程退出即丢。 */
export class MemoryDeckStore {
  constructor() {
    this.map = new Map()
    this.natives = new Map()
    this.kind = 'memory'
  }

  async init() {
    return this
  }

  async get(id) {
    return this.map.get(String(id)) || null
  }

  async putNative(id, bytes) {
    this.natives.set(String(id), Buffer.from(bytes))
    return true
  }

  async getNative(id) {
    return this.natives.get(String(id)) || null
  }

  async create(fields) {
    const now = new Date().toISOString()
    const deck = {
      id: fields.id || newDeckId(),
      title: String(fields.title || '未命名演示').slice(0, 200),
      slides: Number(fields.slides) || (fields.doc && fields.doc.slides ? fields.doc.slides.length : 0),
      theme: fields.theme || '',
      model: fields.model || '',
      warnings: Array.isArray(fields.warnings) ? fields.warnings : [],
      source: fields.source || null,
      doc: fields.doc,
      createdAt: now,
      updatedAt: now,
      version: 1,
      nativeVersion: fields.native ? 1 : 0,
    }
    assertDeck(deck)
    this.map.set(deck.id, deck)
    return deck
  }

  async update(id, patch) {
    const current = await this.get(id)
    if (!current) return null
    const next = {
      ...current,
      ...patch,
      id: current.id,
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
      version: (Number(current.version) || 1) + 1,
    }
    if (patch && patch.doc) next.slides = Array.isArray(patch.doc.slides) ? patch.doc.slides.length : current.slides
    assertDeck(next)
    this.map.set(next.id, next)
    return next
  }

  async remove(id) {
    const gone = this.map.delete(String(id))
    this.natives.delete(String(id))
    return gone
  }

  async list({ limit = 50, offset = 0 } = {}) {
    const decks = [...this.map.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    const start = Math.max(0, Number(offset) || 0)
    const end = start + Math.max(1, Math.min(200, Number(limit) || 50))
    return { items: decks.slice(start, end).map(summarizeDeck), total: decks.length }
  }
}
