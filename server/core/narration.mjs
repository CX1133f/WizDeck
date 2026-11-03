/* ============================================================================
   server/core/narration.mjs — 演讲者备注 → 语音旁白（上游 notes_to_audio 路线）
   ----------------------------------------------------------------------------
   上游把「旁白」当成一条**独立的 stage**（generate-audio），它的链路是：

     notes/*.md ──notes_to_audio.py──▶ audio/<stem>.mp3 + audio/<stem>.srt
                                   └──▶ audio/manifest.json（ppt-master.narration.v1）
     svg_to_pptx.py --recorded-narration audio
                                   └──▶ 音频进 ppt/media/narration<N>.mp3，
                                        并按音频时长写 p:timing 的自动换页

   三个硬约束（上游的，不是宿主的）：
     1. **每一页都要有音频**（--recorded-narration 缺页直接报错；低阶的
        --narration-audio-dir 才允许缺页）；
     2. **拒绝 on-click 动效** —— 旁白导出要的是「播完自动翻页」，
        所以动效只能是 with-previous / after-previous；
     3. 音频格式只接受 mp3 / wav / m4a。

   宿主原来这一整段是空的：design_spec §I 永远写着 "Narration Audio | disabled"，
   备注只以**文字**进 .pptx（notes/），没有声音。

   默认后端选 edge（免 key，但要装 edge-tts）：上游五个后端里只有它不需要凭据。
   ========================================================================== */

/** 上游支持的后端（notes_to_audio.py:449）。 */
import fs from 'node:fs'
import path from 'node:path'

export const NARRATION_PROVIDERS = ['edge', 'elevenlabs', 'minimax', 'qwen', 'cosyvoice']

/** 各后端需要的凭据（上游 backend_common.read_api_key 的环境变量名）。 */
export const PROVIDER_KEY_ENV = {
  edge: [],
  elevenlabs: ['ELEVENLABS_API_KEY'],
  minimax: ['MINIMAX_API_KEY'],
  qwen: ['QWEN_API_KEY', 'DASHSCOPE_API_KEY'],
  cosyvoice: ['COSYVOICE_API_KEY', 'DASHSCOPE_API_KEY'],
}

/** edge 的常用音色（上游 backend_edge.COMMON_VOICES 的中文那几条）。 */
export const EDGE_VOICES = [
  'zh-CN-XiaoxiaoNeural',
  'zh-CN-YunxiNeural',
  'zh-CN-YunjianNeural',
  'zh-CN-XiaoyiNeural',
  'zh-CN-liaoning-XiaobeiNeural',
  'zh-CN-shaanxi-XiaoniNeural',
]

export const DEFAULT_PROVIDER = 'edge'
export const DEFAULT_VOICE = 'zh-CN-XiaoxiaoNeural'

const clean = (v) => String(v == null ? '' : v).trim()

/**
 * 这台机器能不能出旁白。
 * edge 需要解释器里装了 edge-tts；其它后端需要各自的 key。
 *
 * @param {{pythonPath?: string, provider?: string, voice?: string, env?: object}} opts
 */
export function narrationCapability(opts = {}) {
  const env = opts.env || process.env
  const provider = NARRATION_PROVIDERS.includes(clean(opts.provider))
    ? clean(opts.provider)
    : DEFAULT_PROVIDER
  const voice = clean(opts.voice) || (provider === 'edge' ? DEFAULT_VOICE : '')
  const keys = PROVIDER_KEY_ENV[provider] || []
  const missing = keys.filter((k) => !clean(env[k]))
  if (provider === 'edge') {
    return {
      ok: true,
      provider,
      voice,
      needsKey: false,
      needsPackage: 'edge-tts',
      reason: 'edge-tts 免 key（需要解释器里装了 edge-tts）',
      missing: [],
    }
  }
  return {
    ok: missing.length === 0,
    provider,
    voice,
    needsKey: missing.length > 0,
    needsPackage: '',
    reason: missing.length ? `缺少环境变量：${missing.join('、')}` : '已就绪',
    missing,
  }
}

/**
 * 从上游生成的 audio/manifest.json 里读回这一稿的旁白摘要。
 * 上游的 manifest：schema / generated_at / provider / model / voice_ref /
 * audio_format / settings / subtitles。
 */
export function readNarrationManifest(audioDir) {
  const file = path.join(audioDir, 'manifest.json')
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      ok: true,
      provider: data.provider || '',
      model: data.model || '',
      voice: data.voice_ref || '',
      format: data.audio_format || '',
      subtitles: Array.isArray(data.subtitles) ? data.subtitles.length : 0,
    }
  } catch (e) {
    return { ok: false, error: (e && e.message) || '读不到旁白清单' }
  }
}

/** 这一稿旁白的可展示摘要（回给界面）。 */
export function narrationSummary(manifest, files = []) {
  if (!manifest || !manifest.ok) return null
  return {
    provider: manifest.provider,
    model: manifest.model,
    format: manifest.format,
    slides: files.length,
    subtitles: manifest.subtitles || 0,
  }
}
