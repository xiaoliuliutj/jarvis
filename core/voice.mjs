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
