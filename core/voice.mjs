/**
 * 语音能力（语音理解 / 语音生成）。
 *
 * 优先走 config/multimodal.json 的 capabilities.speechUnderstanding /
 * capabilities.speechGeneration（当前默认 aliyun：qwen-audio-3.0-asr-flash /
 * qwen-audio-3.1-tts-plus）。
 * 未配置多模态时回退旧逻辑：智谱 GLM-ASR / GLM-TTS（Key 来自
 * credentials.json → imagegen.zhipu.apiKey 或环境变量 ZHIPU_API_KEY）。
 *
 * - transcribeAudio：语音转文字
 * - synthesizeSpeech / synthesizeSpeechResult：文字转语音（wav Buffer）
 *
 * 不打印、不外传凭证；失败时抛错，由调用方决定降级（只发文字等）。
 */

import { loadCredentials } from './config.mjs'
import { normalizeToMp3 } from './audio-utils.mjs'
import { getCapabilityConfig } from './multimodal/config.mjs'
import * as aliyun from './multimodal/aliyun.mjs'

const ZHIPU_BASE = 'https://open.bigmodel.cn/api/paas/v4'
const ASR_MODEL = 'glm-asr-2512'
const TTS_MODEL = 'glm-tts'
const TTS_VOICE = 'chuichui'
const TTS_MAX_CHARS = 1024

function getZhipuKey() {
  try {
    const creds = loadCredentials()
    return creds?.imagegen?.zhipu?.apiKey || process.env.ZHIPU_API_KEY || ''
  } catch {
    return process.env.ZHIPU_API_KEY || ''
  }
}

function getSpeechCapConfig(capability) {
  try {
    return getCapabilityConfig(capability)
  } catch {
    return null
  }
}

function isAliyunReady(cfg) {
  return !!(cfg && cfg.provider === 'aliyun' && cfg.apiKey && cfg.baseUrl)
}

export function hasVoiceConfig() {
  return isAliyunReady(getSpeechCapConfig('speechUnderstanding'))
    || isAliyunReady(getSpeechCapConfig('speechGeneration'))
    || !!getZhipuKey()
}

/** 去掉 Markdown/链接/代码块等不适合朗读的东西，截断到 TTS 上限。 */
export function textForSpeech(raw) {
  let t = String(raw || '')
  t = t.replace(/```[\s\S]*?```/g, '（代码略）')
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  t = t.replace(/https?:\/\/\S+/g, '')
  // 括号里的动作/神态描写（如「（爪子拍了拍）」）不朗读；含嵌套括号时逐层剥掉
  let prevT = ''
  while (prevT !== t) {
    prevT = t
    t = t.replace(/[（(][^（(）)]*[）)]/g, '')
  }
  t = t.replace(/[*_`#>~]+/g, '')
  t = t.replace(/\s+/g, ' ').trim()
  if (t.length > TTS_MAX_CHARS) t = t.slice(0, TTS_MAX_CHARS - 1) + '…'
  return t
}

/**
 * 语音转文字。
 * @param {Buffer} buffer 音频数据
 * @param {string} fileName 文件名（带扩展名，帮助识别格式）
 * @param {string} mime
 * @returns {Promise<string>} 转写文本
 */
export async function transcribeAudio(buffer, fileName = 'voice.m4a', mime = 'audio/mp4') {
  if (!buffer || !buffer.length) throw new Error('音频为空')
  if (buffer.length > 25 * 1024 * 1024) throw new Error('音频超过 25MB 限制')

  const cfg = getSpeechCapConfig('speechUnderstanding')
  if (isAliyunReady(cfg)) {
    try {
      const text = await aliyun.transcribeAudio(cfg, { buffer, fileName, mime })
      return String(text || '').trim()
    } catch (err) {
      throw new Error(`语音识别失败：${err.message}`)
    }
  }

  const apiKey = getZhipuKey()
  if (!apiKey) throw new Error('未配置语音识别 API Key')
  const norm = normalizeToMp3(buffer, fileName)
  const form = new FormData()
  form.append('model', ASR_MODEL)
  form.append('file', new Blob([norm.buffer], { type: norm.mime }), norm.fileName)
  const res = await fetch(`${ZHIPU_BASE}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(60_000),
  })
  const raw = await res.text()
  let data = null
  try { data = JSON.parse(raw) } catch {}
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || raw.slice(0, 200)
    throw new Error(`语音识别失败：HTTP ${res.status} ${msg}`)
  }
  const text = data?.text ?? data?.result ?? data?.choices?.[0]?.message?.content ?? ''
  return String(text || '').trim()
}

/**
 * 文字转语音（详细结果：buffer + mimeType + provider + model）。
 * @param {string} text
 * @param {{voice?: string, model?: string, speed?: number}} opts
 */
export async function synthesizeSpeechResult(text, opts = {}) {
  const input = textForSpeech(text)
  if (!input) throw new Error('没有可朗读的文本')

  const cfg = getSpeechCapConfig('speechGeneration')
  if (isAliyunReady(cfg)) {
    try {
      const r = await aliyun.synthesizeSpeech(cfg, {
        text: input,
        voice: opts.voice,
        model: opts.model,
        rate: opts.rate,
        pitch: opts.pitch,
        volume: opts.volume,
        instruction: opts.instruction,
      })
      return { ...r, provider: 'aliyun' }
    } catch (err) {
      throw new Error(`语音合成失败：${err.message}`)
    }
  }

  const apiKey = getZhipuKey()
  if (!apiKey) throw new Error('未配置语音合成 API Key')
  const body = {
    model: TTS_MODEL,
    input,
    voice: opts.voice || TTS_VOICE,
    response_format: 'wav',
    speed: opts.speed || 1.0,
  }
  const res = await fetch(`${ZHIPU_BASE}/audio/speech`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  })
  const ct = String(res.headers.get('content-type') || '')
  if (!res.ok) {
    const raw = await res.text().catch(() => '')
    let msg = raw.slice(0, 200)
    try { msg = JSON.parse(raw)?.error?.message || msg } catch {}
    throw new Error(`语音合成失败：HTTP ${res.status} ${msg}`)
  }
  if (ct.includes('application/json')) {
    const raw = await res.text()
    let data = null
    try { data = JSON.parse(raw) } catch {}
    const b64 = data?.data ?? data?.audio ?? data?.content
    if (b64) {
      return {
        buffer: Buffer.from(String(b64).replace(/^data:audio\/\w+;base64,/, ''), 'base64'),
        mimeType: 'audio/wav',
        provider: 'zhipu',
        model: TTS_MODEL,
      }
    }
    throw new Error(`语音合成返回了 JSON 而非音频：${raw.slice(0, 120)}`)
  }
  const ab = await res.arrayBuffer()
  return { buffer: Buffer.from(ab), mimeType: 'audio/wav', provider: 'zhipu', model: TTS_MODEL }
}

/**
 * 文字转语音（wav）。
 * @param {string} text
 * @param {{voice?: string, model?: string, speed?: number}} opts
 * @returns {Promise<Buffer>}
 */
export async function synthesizeSpeech(text, opts = {}) {
  const r = await synthesizeSpeechResult(text, opts)
  return r.buffer
}

/**
 * 按当前状态生成 TTS 风格参数：基础猫娘音色不变，只调语速 / 音调 / 音量 + 自然语言风格指令。
 * 输入来自 core/state.mjs：readState() 的 mood/energy/affection + evaluateState() 的 modifiers/special。
 */
export function voiceStyleForState({ mood = 0, energy = 50, affection = 50, modifiers = [], special = '' } = {}) {
  const modIds = new Set((modifiers || []).map(m => (typeof m === 'string' ? m : m?.id)).filter(Boolean))
  let rate = 1.0
  let pitch = 1.09 // 基础猫娘音：音调略高、偏清亮
  let volume = 55
  let tag = ''
  const cues = [
    '请用普通话，以活泼俏皮的年轻猫娘口吻来说，像凑在主人身边撒娇聊天：声音有笑意和起伏，语尾轻轻上扬，节奏轻快有灵气，带一点小傲娇和机灵劲儿；不要播音腔，不要平铺直叙地念稿',
  ]

  if (mood >= 1.75) { rate += 0.09; pitch += 0.09; tag = '[excited]'; cues.push('超级开心雀跃，笑意藏不住，语调上扬带跳跃感，像忍不住要蹦起来撒娇') }
  else if (mood >= 1.1) { rate += 0.06; pitch += 0.05; tag = '[excited]'; cues.push('心情很好，俏皮灵动又爱撒娇，语气轻快带笑') }
  else if (mood >= 0.4) { rate += 0.03; pitch += 0.03; tag = '[mischievously]'; cues.push('心情愉快，语气俏皮带点小坏笑，活泼自然') }
  else if (mood <= -1.1) { rate -= 0.06; pitch -= 0.06; volume -= 6; cues.push('很不爽、带小脾气，语气偏冷偏冲，透着傲娇的嫌弃感') }
  else if (mood <= -0.4) { rate -= 0.03; pitch -= 0.03; cues.push('有点闷闷的，语气淡淡的、带着小情绪') }
  else cues.push('心情平稳，语气温柔自然、亲近，像和熟人聊天，带一点俏皮')

  if (modIds.has('exhausted') || energy < 20) { rate -= 0.12; pitch -= 0.06; volume -= 10; tag = '[tired]'; cues.push('很累没劲，声音软绵绵、语速慢，气音多一点') }
  else if (modIds.has('sleepy_late') || energy < 40) { rate -= 0.1; pitch -= 0.04; volume -= 8; tag = '[tired]'; cues.push('困得打哈欠，语速慢、黏糊糊的') }
  else if (modIds.has('drowsy') || modIds.has('nap')) { rate -= 0.05; volume -= 4; cues.push('有点犯困，懒洋洋的') }
  else if (modIds.has('energized')) { rate += 0.03; pitch += 0.03; if (!tag) tag = '[excited]'; cues.push('精神头足、语速利落，活力满满') }

  if (modIds.has('grumpy')) cues.push('有点起床气，小声嘟囔不情愿')
  if (special) cues.push(String(special))

  if (affection >= 80) cues.push('很黏人，撒娇黏糊糊的')
  else if (affection >= 60) cues.push('语气自然亲近')
  else if (affection < 30) cues.push('语气客气疏离、话少一点')

  return {
    rate: Math.round(Math.min(1.5, Math.max(0.7, rate)) * 100) / 100,
    pitch: Math.round(Math.min(1.5, Math.max(0.7, pitch)) * 100) / 100,
    volume: Math.max(20, Math.min(80, Math.round(volume))),
    instruction: cues.join('；'),
    tag, // TTS 情绪控制标签（如 [excited]），只拼进合成文本，不进正文
  }
}
