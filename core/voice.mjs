/**
 * 语音能力（智谱 GLM-ASR / GLM-TTS）。
 *
 * - transcribeAudio：语音转文字（glm-asr-2512，multipart，≤30s/25MB）
 * - synthesizeSpeech：文字转语音（glm-tts，返回 wav Buffer）
 *
 * API Key 复用 credentials.json 里的 imagegen.zhipu.apiKey（或环境变量 ZHIPU_API_KEY）；
 * 不打印、不外传凭证。失败时抛错，由调用方决定降级（只发文字等）。
 */

import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { loadCredentials } from './config.mjs'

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

export function hasVoiceConfig() {
  return !!getZhipuKey()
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

function findFfmpeg() {
  const envDir = process.env.JARVIS_FFMPEG_DIR || ''
  const root = process.env.JARVIS_ROOT || path.resolve(import.meta.dirname, '..')
  const candidates = [
    envDir ? path.join(envDir, 'bin', 'ffmpeg.exe') : '',
    envDir ? path.join(envDir, 'ffmpeg.exe') : '',
    path.join(root, 'tools', 'ffmpeg', 'bin', 'ffmpeg.exe'),
    path.join(root, 'tools', 'ffmpeg', 'bin', 'ffmpeg'),
  ].filter(Boolean)
  for (const f of candidates) if (fs.existsSync(f)) return f
  try {
    const which = process.platform === 'win32' ? 'where.exe' : 'which'
    const out = execFileSync(which, ['ffmpeg'], { encoding: 'utf-8', timeout: 5000, windowsHide: true })
      .split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0]
    if (out && fs.existsSync(out)) return out
  } catch {}
  return ''
}

/** 把任意音频转成 mp3（智谱 ASR 不支持 m4a/webm 等容器，只收 wav/mp3 等）。 */
function normalizeToMp3(buffer, fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase()
  if (ext === '.mp3' || ext === '.wav') return { buffer, fileName: `voice${ext}`, mime: ext === '.wav' ? 'audio/wav' : 'audio/mpeg' }
  const ffmpeg = findFfmpeg()
  if (!ffmpeg) return { buffer, fileName: `voice${ext || '.m4a'}`, mime: 'application/octet-stream' }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-voice-'))
  const input = path.join(tmpDir, `input${ext || '.audio'}`)
  const output = path.join(tmpDir, 'voice.mp3')
  try {
    fs.writeFileSync(input, buffer)
    execFileSync(ffmpeg, ['-y', '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '48k', output], {
      stdio: 'ignore',
      timeout: 60_000,
      windowsHide: true,
    })
    if (!fs.existsSync(output)) throw new Error('转换后没有输出文件')
    return { buffer: fs.readFileSync(output), fileName: 'voice.mp3', mime: 'audio/mpeg' }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  }
}

/**
 * 语音转文字。
 * @param {Buffer} buffer 音频数据
 * @param {string} fileName 文件名（带扩展名，帮助识别格式）
 * @param {string} mime
 * @returns {Promise<string>} 转写文本
 */
export async function transcribeAudio(buffer, fileName = 'voice.m4a', mime = 'audio/mp4') {
  const apiKey = getZhipuKey()
  if (!apiKey) throw new Error('未配置语音识别 API Key')
  if (!buffer || !buffer.length) throw new Error('音频为空')
  if (buffer.length > 25 * 1024 * 1024) throw new Error('音频超过 25MB 限制')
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
 * 文字转语音（wav）。
 * @param {string} text
 * @param {{voice?: string, speed?: number}} opts
 * @returns {Promise<Buffer>}
 */
export async function synthesizeSpeech(text, opts = {}) {
  const apiKey = getZhipuKey()
  if (!apiKey) throw new Error('未配置语音合成 API Key')
  const input = textForSpeech(text)
  if (!input) throw new Error('没有可朗读的文本')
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
    if (b64) return Buffer.from(String(b64).replace(/^data:audio\/\w+;base64,/, ''), 'base64')
    throw new Error(`语音合成返回了 JSON 而非音频：${raw.slice(0, 120)}`)
  }
  const ab = await res.arrayBuffer()
  return Buffer.from(ab)
}
