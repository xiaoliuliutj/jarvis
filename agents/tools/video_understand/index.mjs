/**
 * 视频理解工具（基于 ffmpeg 抽帧）。
 *
 * 用 ffmpeg/ffprobe 读取视频元数据，并按时间均匀（或固定间隔）抽取若干关键帧
 * 保存为 JPEG，返回每帧的时间戳和文件路径；模型再用 Read 工具查看这些图片，
 * 从而"看懂"视频内容。只处理画面，不做音频转写。
 *
 * ffmpeg / ffprobe 查找顺序：
 *   1. process.env.JARVIS_FFMPEG_DIR 目录下的 ffmpeg / ffprobe
 *   2. 项目自带 tools/ffmpeg/bin/ffmpeg.exe / ffprobe.exe
 *   3. 系统 PATH 中的 ffmpeg / ffprobe
 *
 * 抽帧保存到 userdata/<principal>/files/video-frames/<批次目录>/，
 * 自动清理 7 天前且只保留最近 30 个批次。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { filesDir, workspaceDir, ensureDir } from '../../../core/paths.mjs'

const ROOT = path.resolve(import.meta.dirname, '../../..')
const principalId = process.env.JARVIS_PRINCIPAL_ID || ''

const MAX_FRAMES = 24
const FRAME_KEEP_DAYS = 7
const FRAME_KEEP_BATCHES = 30

function findBin(name) {
  const envDir = process.env.JARVIS_FFMPEG_DIR || ''
  const candidates = [
    envDir ? path.join(envDir, 'bin', `${name}.exe`) : '',
    envDir ? path.join(envDir, `${name}.exe`) : '',
    path.join(ROOT, 'tools', 'ffmpeg', 'bin', `${name}.exe`),
    path.join(ROOT, 'tools', 'ffmpeg', 'bin', name),
  ].filter(Boolean)
  for (const file of candidates) {
    if (fs.existsSync(file)) return file
  }
  // PATH 兜底
  try {
    const which = process.platform === 'win32' ? 'where.exe' : 'which'
    const out = execFileSync(which, [name], { encoding: 'utf-8', timeout: 5000, windowsHide: true })
      .split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0]
    if (out && fs.existsSync(out)) return out
  } catch {}
  return ''
}

function probeVideo(filePath) {
  const ffprobe = findBin('ffprobe')
  if (!ffprobe) throw new Error('找不到 ffprobe，请检查 tools/ffmpeg/bin 或 PATH')
  const raw = execFileSync(ffprobe, [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath,
  ], { encoding: 'utf-8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true })
  const data = JSON.parse(raw || '{}')
  const streams = Array.isArray(data.streams) ? data.streams : []
  const video = streams.find(s => s.codec_type === 'video') || null
  const audio = streams.find(s => s.codec_type === 'audio') || null
  const format = data.format || {}

  let duration = Number(format.duration) || Number(video?.duration) || 0
  if (!Number.isFinite(duration) || duration <= 0) duration = 0

  let fps = 0
  const rate = String(video?.avg_frame_rate || video?.r_frame_rate || '')
  const [num, den] = rate.split('/').map(Number)
  if (Number.isFinite(num) && Number.isFinite(den) && den > 0) fps = num / den

  return {
    duration,
    width: Number(video?.width) || 0,
    height: Number(video?.height) || 0,
    fps: Number.isFinite(fps) ? Math.round(fps * 100) / 100 : 0,
    videoCodec: video?.codec_name || '',
    audioCodec: audio?.codec_name || '',
    hasAudio: !!audio,
    size: Number(format.size) || fs.statSync(filePath).size,
    formatName: format.format_name || '',
  }
}

function formatDuration(seconds) {
  const s = Math.max(0, Number(seconds) || 0)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${sec.toFixed(1).padStart(4, '0')}`
  return `${m}:${sec.toFixed(1).padStart(4, '0')}`
}

function formatSize(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function stamp(ts) {
  const s = Math.max(0, Number(ts) || 0)
  const m = Math.floor(s / 60)
  const sec = s - m * 60
  return `${String(m).padStart(2, '0')}m${sec.toFixed(1).padStart(4, '0')}s`
}

function pruneFrameBatches(dir) {
  try {
    if (!fs.existsSync(dir)) return
    const cutoff = Date.now() - FRAME_KEEP_DAYS * 24 * 3600_000
    const entries = fs.readdirSync(dir)
      .map(name => {
        const p = path.join(dir, name)
        try {
          const st = fs.statSync(p)
          return st.isDirectory() ? { p, mtimeMs: st.mtimeMs } : null
        } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    entries.forEach((entry, index) => {
      if (entry.mtimeMs < cutoff || index >= FRAME_KEEP_BATCHES) {
        try { fs.rmSync(entry.p, { recursive: true, force: true }) } catch {}
      }
    })
  } catch {}
}

function resolveVideoPath(input) {
  const raw = String(input || '').trim().replace(/^["']|["']$/g, '')
  if (!raw) return ''
  if (path.isAbsolute(raw)) return raw
  if (principalId) {
    const inWorkspace = path.join(workspaceDir(principalId), raw)
    if (fs.existsSync(inWorkspace)) return inWorkspace
  }
  return raw
}

const server = new McpServer({ name: 'video_understand', version: '1.0.0' })

server.tool(
  'video_understand',
  '视频理解：用 ffmpeg 从视频文件抽取关键帧（JPEG，带时间戳），返回画面路径，随后用 Read 工具查看这些图片即可理解视频内容。支持均匀抽帧或按固定秒数间隔抽帧，可选起止时间与最大宽度；只抽画面，不做音频转写。',
  {
    filePath: z.string().describe('视频文件路径（绝对路径，或相对工作区的路径）；收件箱里的视频直接填保存路径'),
    frames: z.number().int().min(1).max(MAX_FRAMES).optional().describe(`均匀抽取的帧数，默认 8，最大 ${MAX_FRAMES}`),
    intervalSeconds: z.number().positive().optional().describe('按固定间隔秒数抽帧（例如 2 表示每 2 秒一帧）；指定后忽略 frames，最多抽 24 帧'),
    startSeconds: z.number().min(0).optional().describe('起始时间（秒），默认从头开始'),
    endSeconds: z.number().min(0).optional().describe('结束时间（秒），默认到视频结尾'),
    maxWidth: z.number().int().min(240).max(1920).optional().describe('每帧图片的最大宽度（像素），默认 768'),
  },
  async ({ filePath, frames = 8, intervalSeconds, startSeconds, endSeconds, maxWidth = 768 }) => {
    try {
      const videoPath = resolveVideoPath(filePath)
      if (!videoPath || !fs.existsSync(videoPath)) {
        return { content: [{ type: 'text', text: `❌ 视频文件不存在：${filePath}` }] }
      }
      const stat = fs.statSync(videoPath)
      if (!stat.isFile()) {
        return { content: [{ type: 'text', text: `❌ 不是文件：${videoPath}` }] }
      }
      const ffmpeg = findBin('ffmpeg')
      if (!ffmpeg) {
        return { content: [{ type: 'text', text: '❌ 找不到 ffmpeg，请检查 tools/ffmpeg/bin 或 PATH' }] }
      }

      const info = probeVideo(videoPath)
      if (!info.duration || !info.width || !info.height) {
        return { content: [{ type: 'text', text: '❌ 无法读取视频信息（可能不是有效的视频文件）' }] }
      }

      const start = Math.min(Math.max(0, Number(startSeconds) || 0), Math.max(0, info.duration - 0.05))
      const end = endSeconds && Number(endSeconds) > start
        ? Math.min(Number(endSeconds), info.duration)
        : info.duration
      const span = Math.max(0.05, end - start)

      let timestamps = []
      if (intervalSeconds && Number(intervalSeconds) > 0) {
        const step = Number(intervalSeconds)
        for (let t = start, i = 0; t < end && i < MAX_FRAMES; t += step, i++) timestamps.push(t)
      } else {
        const count = Math.max(1, Math.min(MAX_FRAMES, Number(frames) || 8))
        for (let i = 0; i < count; i++) timestamps.push(start + span * (i + 0.5) / count)
      }
      if (!timestamps.length) timestamps = [start]

      const base = principalId ? filesDir(principalId) : path.join(ROOT, 'userdata', 'tmp')
      const framesRoot = path.join(base, 'video-frames')
      pruneFrameBatches(framesRoot)
      const batchName = `v_${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}_${Math.random().toString(16).slice(2, 8)}`
      const outDir = path.join(framesRoot, batchName)
      ensureDir(outDir)

      const scaleFilter = `scale='min(${Math.round(maxWidth)}\\,iw)':-2`
      const outFrames = []
      timestamps.forEach((t, index) => {
        const file = path.join(outDir, `frame_${String(index + 1).padStart(2, '0')}_${stamp(t).replace('.', '_')}.jpg`)
        try {
          execFileSync(ffmpeg, [
            '-hide_banner', '-loglevel', 'error',
            '-ss', String(Math.max(0, t).toFixed(3)),
            '-i', videoPath,
            '-frames:v', '1',
            '-vf', scaleFilter,
            '-q:v', '3',
            '-y', file,
          ], { encoding: 'utf-8', timeout: 30_000, windowsHide: true, stdio: 'pipe' })
          if (fs.existsSync(file) && fs.statSync(file).size > 0) {
            outFrames.push({ index: index + 1, t, file })
          }
        } catch {}
      })

      if (!outFrames.length) {
        return { content: [{ type: 'text', text: '❌ 抽帧失败：ffmpeg 没有生成任何画面' }] }
      }

      const lines = []
      lines.push('🎬 视频信息')
      lines.push(`- 文件：${path.basename(videoPath)}（${formatSize(info.size)}）`)
      lines.push(`- 画面：${info.width}×${info.height}，${info.fps || '?'} fps${info.videoCodec ? `，${info.videoCodec}` : ''}`)
      lines.push(`- 时长：${formatDuration(info.duration)}（${info.duration.toFixed(2)} 秒）`)
      lines.push(`- 音频：${info.hasAudio ? `有（${info.audioCodec || '未知编码'}，未转写）` : '无'}`)
      lines.push('')
      lines.push(`📸 已抽取 ${outFrames.length} 帧，保存在：${outDir}`)
      outFrames.forEach(f => {
        lines.push(`${f.index}. [${formatDuration(f.t)}] ${f.file}`)
      })
      if (outFrames.length < timestamps.length) {
        lines.push(`（有 ${timestamps.length - outFrames.length} 个时间点抽帧失败，已跳过）`)
      }
      lines.push('')
      lines.push('请用 Read 工具依次查看上面的图片帧来判断视频内容；需要更细的时间点可调整 frames / intervalSeconds / startSeconds / endSeconds 再抽一次。')

      return { content: [{ type: 'text', text: lines.join('\n') }] }
    } catch (err) {
      return { content: [{ type: 'text', text: `❌ 视频处理失败：${err.message}` }] }
    }
  }
)

await server.connect(new StdioServerTransport())
