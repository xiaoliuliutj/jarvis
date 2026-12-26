/**
 * 音频工具：定位 ffmpeg、把各种容器音频统一转成 16k 单声道 mp3。
 * 供语音识别（voice.mjs / 多模态 aliyun 驱动）共用。
 */

import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'

export function findFfmpeg() {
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

/**
 * 把任意音频统一成 mp3（16kHz 单声道 48k 码率）。
 * 已经是 wav/mp3 的直接返回（不做重编码）。
 * @returns {{buffer: Buffer, fileName: string, mime: string, format: 'wav'|'mp3'}}
 */
export function normalizeToMp3(buffer, fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase()
  if (ext === '.mp3') return { buffer, fileName: 'voice.mp3', mime: 'audio/mpeg', format: 'mp3' }
  if (ext === '.wav') return { buffer, fileName: 'voice.wav', mime: 'audio/wav', format: 'wav' }
  const ffmpeg = findFfmpeg()
  if (!ffmpeg) {
    return { buffer, fileName: `voice${ext || '.m4a'}`, mime: 'application/octet-stream', format: ext.replace('.', '') || 'm4a' }
  }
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
    return { buffer: fs.readFileSync(output), fileName: 'voice.mp3', mime: 'audio/mpeg', format: 'mp3' }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  }
}
