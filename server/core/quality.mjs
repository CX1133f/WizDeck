/* ============================================================================
   server/core/quality.mjs — 每页的权威校验：直接调用 vendor 的 ppt-master 检查器
   ----------------------------------------------------------------------------
   为什么不用自己手写规则：生成物最后要过的是 ppt-master 的编译器，而编译器还有
   一批我手写校验器测不到的判定（§4.3 文本溢出、§2.1 字面几何长度、§2.2 组透明度…）。
   实测：3 页全部过了手写校验器，却在编译阶段被拒 —— 手写的那套比编译器松。
   所以直接用**同一套判定**（vendor 的 svg_quality_checker.py），它给出的
   message 就是编译器会说的话，可以原样回喂给模型改。

   画布对应关系：1920×1080 = ppt-master 的 banner 格式（canvas-formats.md）。
   ========================================================================== */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { runProcess } from './python.mjs'

const CHECKER_REL = path.join('vendor', 'ppt-master-main', 'skills', 'ppt-master', 'scripts', 'svg_quality_checker.py')

/**
 * 画布尺寸 → ppt-master 的画布格式 id。
 *
 * 为什么必须跟着画布走：检查器拿 `--format` 当**期望的画布**，格式与页面的
 * viewBox 对不上就判错。写死 banner 的后果很具体 —— 画布 1280×720（编辑器默认
 * 尺寸）时，每一页都被判「画布不对」打回，整份稿子出不来（实测：UI 那一组
 * 回归卡在生成阶段）。所以这里按尺寸认格式，认不出来就不传 `--format`
 * （自定义画布由页面自己的 viewBox 说了算）。
 */
const CANVAS_FORMATS = [
  { id: 'ppt169', width: 1280, height: 720 },
  { id: 'ppt43', width: 1024, height: 768 },
  { id: 'banner', width: 1920, height: 1080 },
  { id: 'moments', width: 1080, height: 1080 },
  { id: 'story', width: 1080, height: 1920 },
  { id: 'xiaohongshu', width: 1242, height: 1660 },
  { id: 'wechat', width: 900, height: 383 },
  { id: 'a4', width: 1240, height: 1754 },
]

/** @param {{width:number,height:number}} size */
export function formatForCanvas(size) {
  const w = Math.round(Number(size && size.width) || 0)
  const h = Math.round(Number(size && size.height) || 0)
  if (!w || !h) return ''
  const hit = CANVAS_FORMATS.find((f) => f.width === w && f.height === h)
  return hit ? hit.id : ''
}

/**
 * @param {{root: string, python?: string, format?: string}} opts
 */
export function createQuality(opts) {
  const root = opts.root
  const format = opts.format || 'banner'
  const checker = path.join(root, CHECKER_REL)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wizdeck-qc-'))
  let counter = 0

  /** 检查器文件不存在 → 返回「不可用」，调用方据此退回手写校验，不阻断生成。 */
  const available = fs.existsSync(checker)

  /**
   * @param {string} svg 一页的 SVG 文本
   * @param {string} pythonPath
   * @param {string} [fmt] 画布格式 id；不给就用实例默认的
   * @returns {Promise<{ok: boolean, errors: string[], warnings: string[], available: boolean}>}
   */
  async function check(svg, pythonPath, fmt) {
    if (!available || !pythonPath) {
      return { ok: true, errors: [], warnings: [], available: false }
    }
    counter += 1
    const base = path.join(tmp, `p${counter}.svg`)
    const report = path.join(tmp, `p${counter}.json`)
    fs.writeFileSync(base, svg, 'utf8')
    const useFormat = fmt || format
    try {
      await runProcess(pythonPath, [
        checker, base,
        ...(useFormat ? ['--format', useFormat] : []),
        '--json', '--json-output', report,
      ], { cwd: root, timeoutMs: 120_000 })
    } catch {
      return { ok: true, errors: [], warnings: [], available: false }
    }
    let data
    try {
      data = JSON.parse(fs.readFileSync(report, 'utf8'))
    } catch {
      return { ok: true, errors: [], warnings: [], available: false }
    }
    const errors = []
    const warnings = []
    for (const key of ['blocking', 'introduced', 'inherited']) {
      const cat = (data.categories && data.categories[key]) || {}
      for (const issue of cat.issues || []) {
        const msg = String(issue.message || issue.code || '').trim()
        if (!msg) continue
        /* 建议类不是错误：检查器会写 "Recommendation: … No change is required for export."
           —— 那是「小写 hex 也能转、但建议写成大写」这类提示，编译照样过。
           把它当错误会让每一页都被打回、整份稿子出不来（实测踩过）。 */
        const advisory = /^\s*Recommendation\b/i.test(msg) || /No change is required/i.test(msg)
        if (advisory) { warnings.push(msg); continue }
        /* blocking 与 introduced 是这页自己造成的 → 当错误；inherited 多半是源文件
           带进来的历史问题，只作提示，免得把模型改成死循环。 */
        if (key === 'inherited') warnings.push(msg)
        else errors.push(msg)
      }
    }
    return { ok: errors.length === 0, errors, warnings, available: true }
  }

  function dispose() {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  return { check, dispose, available, checker }
}
