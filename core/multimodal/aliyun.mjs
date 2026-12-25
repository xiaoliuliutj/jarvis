/**
 * 阿里云百炼（Model Studio）多模态驱动。
 *
 * 覆盖能力：
 *   - 图片 / 视频理解：OpenAI 兼容 chat/completions（qwen3.8-omni-flash 等，图片走 data URI）
 *   - 语音理解：qwen-audio-3.0-asr-flash（multimodal-generation，音频走 data URI）
 *   - 语音生成：qwen-audio-3.1-tts-plus（SpeechSynthesizer，拿音频 URL 再下载）
 *   - 图片生成 / 编辑：qwen-image-3.0 系列（multimodal-generation，支持 1-3 张参考图）
 *   - 视频生成：wan3.0-video / happywan（video-synthesis 异步任务 + 轮询）
 *
 * 每项能力的 apiKey / baseUrl / model 由 config/multimodal.json 的 capabilities 段提供。
 * 驱动层不落盘、不打印任何 Key。
 */

import { normalizeToMp3 } from '../audio-utils.mjs'

const PATHS = {
  chat: '/compatible-mode/v1/chat/completions',
  multimodal: '/api/v1/services/aigc/multimodal-generation/generation',
  tts: '/api/v1/services/audio/tts/SpeechSynthesizer',
  videoSynthesis: '/api/v1/services/aigc/video-generation/video-synthesis',
  tasks: '/api/v1/tasks',
}

function endpoint(cfg, suffix) {
  return String(cfg.baseUrl || '').replace(/\/+$/, '') + suffix
}

function requireBase(cfg, label) {
  if (!cfg?.apiKey) throw new Error(`未配置阿里云百炼「${label}」API Key（config/multimodal.json → capabilities）`)
  if (!cfg?.baseUrl) throw new Error(`未配置阿里云百炼「${label}」baseUrl（config/multimodal.json → capabilities）`)
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function errorMessage(res) {
  const raw = await res.text().catch(() => '')
  try {
    const j = JSON.parse(raw)
    return j.error?.message || j.message || j.code || raw.slice(0, 200)
  } catch {
    return raw.slice(0, 200) || res.statusText
  }
}

async function fetchJson(url, { method = 'POST', apiKey, headers = {}, body, timeoutMs = 120_000 }) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const raw = await res.text()
  let data = null
  try { data = JSON.parse(raw) } catch {}
  if (!res.ok || data?.error || (data?.code && !data?.output)) {
    const msg = data?.error?.message || data?.message || data?.code || raw.slice(0, 200)
    throw new Error(`HTTP ${res.status}：${msg}`)
  }
  return data ?? {}
}

async function downloadBuffer(url, timeoutMs = 180_000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`下载失败：HTTP ${res.status} ${url.slice(0, 80)}`)
  return Buffer.from(await res.arrayBuffer())
}

function joinContentText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(part => (typeof part === 'string' ? part : part?.text || '')).join('')
  }
  return String(content || '')
}

// ── 对话 / 图片理解 ──────────────────────────────────────────────────────────

/** OpenAI 兼容 chat/completions（messages 原样传入）。 */
export async function chat(cfg, { model, messages, maxTokens = 1024, temperature = 0.2, timeoutMs = 120_000 }) {
  requireBase(cfg, '对话')
  const data = await fetchJson(endpoint(cfg, PATHS.chat), {
    apiKey: cfg.apiKey,
    body: { model: model || cfg.model, messages, max_tokens: maxTokens, temperature },
    timeoutMs,
  })
  const text = joinContentText(data?.choices?.[0]?.message?.content).trim()
  if (!text) throw new Error('模型返回内容为空')
  return { text, model: data.model || model || cfg.model, usage: data.usage || null }
}

/** 图片理解：传入图片 Buffer + 可选问题，返回模型文字结论。 */
export async function understandImage(cfg, { buffer, mimeType = 'image/png', prompt, model, maxTokens = 1024, temperature = 0.2, timeoutMs = 120_000 }) {
  requireBase(cfg, '图片理解')
  if (!buffer || !buffer.length) throw new Error('图片为空')
  const dataUri = `data:${mimeType};base64,${buffer.toString('base64')}`
  return await chat(cfg, {
    model: model || cfg.model || 'qwen3.8-omni-flash',
    messages: [{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: dataUri } },
        { type: 'text', text: String(prompt || '请描述这张图片的内容。') },
      ],
    }],
    maxTokens,
    temperature,
    timeoutMs,
  })
}

// ── 语音理解（识别 / 转写） ────────────────────────────────────────────────────

export async function transcribeAudio(cfg, { buffer, fileName = 'voice.m4a', mime = 'audio/mp4', timeoutMs = 120_000 }) {
  requireBase(cfg, '语音理解')
  if (!buffer || !buffer.length) throw new Error('音频为空')
  const norm = normalizeToMp3(buffer, fileName)
  const format = norm.format === 'wav' ? 'wav' : 'mp3'
  const dataUri = `data:${format === 'wav' ? 'audio/wav' : 'audio/mp3'};base64,${norm.buffer.toString('base64')}`
  const parameters = { format }
  if (format === 'mp3') parameters.sample_rate = '16000'
  const data = await fetchJson(endpoint(cfg, PATHS.multimodal), {
    apiKey: cfg.apiKey,
    headers: { 'X-DashScope-SSE': 'disable' },
    body: {
      model: cfg.model || 'qwen-audio-3.0-asr-flash',
      input: { messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: dataUri } }] }] },
      parameters,
    },
    timeoutMs,
  })
  const text = data?.output?.text ?? data?.text ?? data?.output?.sentence?.text ?? data?.sentence?.text ?? ''
  return String(text || '').trim()
}

// ── 语音生成（文字转语音） ────────────────────────────────────────────────────

export async function synthesizeSpeech(cfg, { text, voice, model, format = 'wav', sampleRate = 24000, rate, pitch, volume, instruction, timeoutMs = 120_000 }) {
  requireBase(cfg, '语音生成')
  if (!text) throw new Error('text 不能为空')
  const input = {
    text: String(text),
    voice: voice || cfg.voice || 'longanlingxin_v3.1',
    format,
    sample_rate: sampleRate,
  }
  // 语速 / 音调 / 音量 / 自然语言风格指令：调用参数优先，其次 config/multimodal.json → capabilities.speechGeneration
  const numOf = v => (v === undefined || v === null || v === '' ? NaN : Number(v))
  const rateVal = numOf(rate ?? cfg.rate)
  if (Number.isFinite(rateVal)) input.rate = rateVal
  const pitchVal = numOf(pitch ?? cfg.pitch)
  if (Number.isFinite(pitchVal)) input.pitch = pitchVal
  const volumeVal = numOf(volume ?? cfg.volume)
  if (Number.isFinite(volumeVal)) input.volume = volumeVal
  const instrVal = instruction ?? cfg.instruction
  if (instrVal) input.instruction = String(instrVal)
  const body = {
    model: model || cfg.model || 'qwen-audio-3.1-tts-plus',
    input,
  }
  const data = await fetchJson(endpoint(cfg, PATHS.tts), { apiKey: cfg.apiKey, body, timeoutMs })
  const audio = data?.output?.audio || {}
  let buffer
  if (audio.url) {
    buffer = await downloadBuffer(audio.url, timeoutMs)
  } else if (audio.data) {
    buffer = Buffer.from(String(audio.data).replace(/^data:audio\/\w+;base64,/, ''), 'base64')
  } else {
    throw new Error('语音合成未返回音频地址')
  }
  return {
    buffer,
    mimeType: format === 'mp3' ? 'audio/mpeg' : 'audio/wav',
    format,
    model: body.model,
    usage: data.usage || null,
  }
}

// ── 图片生成 / 编辑 ──────────────────────────────────────────────────────────

function normalizeSize(size) {
  const s = String(size || '').trim().replace(/[xX×]/, '*')
  if (!s) return ''
  if (!/^\d{2,5}\*\d{2,5}$/.test(s)) throw new Error('size 格式应为 宽x高（如 1024x1024）')
  return s
}

export async function generateImage(cfg, { prompt, size, model, imageBuffer, imageMimeType = 'image/png', negativePrompt, timeoutMs = 240_000 }) {
  requireBase(cfg, '图片生成')
  if (!prompt) throw new Error('prompt 不能为空')
  const content = []
  if (imageBuffer && imageBuffer.length) {
    content.push({ image: `data:${imageMimeType};base64,${imageBuffer.toString('base64')}` })
  }
  content.push({ text: String(prompt) })
  const parameters = {}
  const normSize = normalizeSize(size)
  if (normSize) parameters.size = normSize
  if (negativePrompt) parameters.negative_prompt = String(negativePrompt).slice(0, 500)

  const data = await fetchJson(endpoint(cfg, PATHS.multimodal), {
    apiKey: cfg.apiKey,
    body: {
      model: model || cfg.model || 'qwen-image-3.0',
      input: { messages: [{ role: 'user', content }] },
      parameters,
    },
    timeoutMs,
  })
  const parts = data?.output?.choices?.[0]?.message?.content || []
  const imagePart = Array.isArray(parts) ? parts.find(p => p?.image || p?.image_url?.url) : null
  const url = imagePart?.image || imagePart?.image_url?.url || ''
  if (!url) throw new Error('图片生成未返回图片地址')
  const buffer = await downloadBuffer(url, timeoutMs)
  return {
    buffer,
    mimeType: 'image/png',
    model: model || cfg.model || 'qwen-image-3.0',
    usage: data.usage || null,
  }
}

// ── 视频生成（异步任务 + 轮询） ────────────────────────────────────────────────

export async function generateVideo(cfg, {
  prompt,
  model,
  duration,
  resolution,
  ratio,
  audio,
  seed,
  imageUrl,
  pollIntervalMs = 5000,
  timeoutMs = 900_000,
  onStatus,
}) {
  requireBase(cfg, '视频生成')
  const text = String(prompt || '').trim()
  if (!text && !imageUrl) throw new Error('prompt 和 imageUrl 至少提供一个')

  const input = {}
  if (text) input.prompt = text
  if (imageUrl) input.media = [{ type: 'first_frame', url: String(imageUrl) }]
  const parameters = {
    resolution: resolution || '720P',
    ratio: ratio || 'adaptive',
    duration: duration ?? 5,
    audio: audio !== false,
    prompt_extend: true,
    watermark: false,
  }
  if (seed !== undefined && seed !== null) parameters.seed = seed

  const finalModel = model || cfg.model || 'wan3.0-video'
  const created = await fetchJson(endpoint(cfg, PATHS.videoSynthesis), {
    apiKey: cfg.apiKey,
    headers: { 'X-DashScope-Async': 'enable' },
    body: { model: finalModel, input, parameters },
    timeoutMs: 120_000,
  })
  const taskId = created?.output?.task_id
  if (!taskId) throw new Error('视频生成任务创建失败：未返回 task_id')

  const deadline = Date.now() + timeoutMs
  let lastStatus = ''
  while (Date.now() < deadline) {
    await sleep(pollIntervalMs)
    const info = await fetchJson(`${endpoint(cfg, PATHS.tasks)}/${taskId}`, {
      method: 'GET',
      apiKey: cfg.apiKey,
      timeoutMs: 60_000,
    })
    const out = info?.output || {}
    const status = String(out.task_status || '').toUpperCase()
    if (status && status !== lastStatus) {
      lastStatus = status
      if (typeof onStatus === 'function') { try { onStatus(status) } catch {} }
    }
    if (status === 'SUCCEEDED') {
      const url = out.video_url || out.videoUrl
      if (!url) throw new Error('视频生成完成但未返回 video_url')
      const buffer = await downloadBuffer(url, 300_000)
      return {
        buffer,
        mimeType: 'video/mp4',
        model: finalModel,
        taskId,
        duration: out.duration ?? parameters.duration,
        resolution: out.SR ?? parameters.resolution,
        usage: info?.usage || null,
      }
    }
    if (['FAILED', 'CANCELED', 'CANCELLED', 'UNKNOWN'].includes(status)) {
      throw new Error(`视频生成失败：${out.message || out.code || status}`)
    }
  }
  throw new Error(`视频生成超时（task_id=${taskId}，已等 ${Math.round(timeoutMs / 1000)} 秒）`)
}
