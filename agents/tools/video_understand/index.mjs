/**
 * 视频理解工具（ffmpeg 抽帧 + 可选视觉大模型分析）。
 *
 * 流程：
 *   1. ffprobe 读元数据（时长/分辨率/fps/编码/音轨）
 *   2. ffmpeg 按时间均匀或固定间隔抽帧（JPEG），保存到
 *      userdata/<principal>/files/video-frames/<批次>/（保留 7 天、最近 30 批）
 *   3. 返回每帧时间戳和路径，模型可直接用 Read 查看图片；
 *      如果传了 question，还会把抽出的帧拼成一张拼图，交给视觉大模型分析。
 *      默认走 config/multimodal.json → capabilities.videoUnderstanding
 *      （aliyun：qwen3.8-omni-flash）；未配置时回退智谱 GLM-4.6V-Flash / GLM-4V-Flash。
 *   只处理画面，不做音频转写。
 *
 * ffmpeg / ffprobe 查找顺序：
 *   1. process.env.JARVIS_FFMPEG_DIR
 *   2. 项目 tools/ffmpeg/bin/ffmpeg.exe / ffprobe.exe
 *   3. 系统 PATH
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { filesDir, workspaceDir, ensureDir } from '../../../core/paths.mjs'
import { loadCredentials } from '../../../core/config.mjs'
import { getCapabilityConfig } from '../../../core/multimodal/config.mjs'
import * as aliyunDriver from '../../../core/multimodal/aliyun.mjs'

const ROOT = path.resolve(import.meta.dirname, '../../..')
const principalId = process.env.JARVIS_PRINCIPAL_ID || ''

const MAX_FRAMES = 24
const FRAME_KEEP_DAYS = 7
const FRAME_KEEP_BATCHES = 30
const ZHIPU_CHAT_URL = 'https://open.bigmodel.cn/api/paas/v4/chat/completions'
const ZHIPU_VISION_MODELS = ['glm-4.6v-flash', 'glm-4v-flash']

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

/** 把抽好的帧（frame_01.jpg ...）拼成一张网格拼图，供视觉模型一次看完。 */
function buildContactSheet(ffmpeg, outDir, frameCount, outFile) {
  const cols = Math.min(4, Math.max(1, Math.ceil(Math.sqrt(frameCount))))
  const rows = Math.max(1, Math.ceil(frameCount / cols))
  const inputPattern = path.join(outDir, 'frame_%02d.jpg')
  try {
    execFileSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-framerate', '1',
      '-start_number', '1',
      '-i', inputPattern,
      '-vf', `tile=${cols}x${rows}`,
      '-frames:v', '1',
      '-q:v', '3',
      '-y', outFile,
    ], { timeout: 30_000, windowsHide: true, stdio: 'pipe' })
  } catch {}
  return fs.existsSync(outFile) && fs.statSync(outFile).size > 0 ? outFile : ''
}

function getZhipuKey() {
  try {
    const creds = loadCredentials()
    return creds?.imagegen?.zhipu?.apiKey || process.env.ZHIPU_API_KEY || ''
  } catch {
    return process.env.ZHIPU_API_KEY || ''
  }
}

function buildVideoPrompt(timestamps, question) {
  const timeList = timestamps.map(t => formatDuration(t)).join('、')
  return [
    `下面这张图片是从同一个视频中按时间顺序抽取的 ${timestamps.length} 帧画面拼成的拼图（按从左到右、先上后下的顺序排列），对应的时间点依次为：${timeList}。`,
    '请把这些格子理解成同一段视频在不同时刻的连续画面（不是一张静态图），注意描述随时间发生的动作和变化；看不清或不确定的地方请直接说明。',
    `问题：${question}`,
  ].join('\n')
}

/** 调智谱视觉大模型分析拼图；模型按顺序回退（GLM-4.6V-Flash 限流时用 GLM-4V-Flash）。 */
async function analyzeWithZhipu({ sheetPath, timestamps, question, model: preferredModel }) {
  const apiKey = getZhipuKey()
  if (!apiKey) throw new Error('未配置智谱 API Key（config/credentials.json → imagegen.zhipu.apiKey）')
  const b64 = fs.readFileSync(sheetPath).toString('base64')
  const promptText = buildVideoPrompt(timestamps, question)

  const models = preferredModel ? [preferredModel, ...ZHIPU_VISION_MODELS.filter(m => m !== preferredModel)] : ZHIPU_VISION_MODELS
  const errors = []
  for (const model of models) {
    try {
      const res = await fetch(ZHIPU_CHAT_URL, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [{
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
              { type: 'text', text: promptText },
            ],
          }],
          temperature: 0.2,
          max_tokens: 1024,
        }),
        signal: AbortSignal.timeout(120_000),
      })
      let data = {}
      try { data = await res.json() } catch {}
      if (!res.ok || data?.error) {
        errors.push(`${model}: ${data?.error?.message || `HTTP ${res.status}`}`)
        continue
      }
      const raw = data?.choices?.[0]?.message?.content
      const text = Array.isArray(raw)
        ? raw.map(part => (typeof part === 'string' ? part : part?.text || '')).join('\n')
        : String(raw || '')
      if (!text.trim()) {
        errors.push(`${model}: 返回内容为空`)
        continue
      }
      return { model, text: text.trim() }
    } catch (err) {
      errors.push(`${model}: ${err.message}`)
    }
  }
  throw new Error(errors.join('；') || '模型调用失败')
}

/** 调阿里云百炼视觉模型（qwen3.8-omni-flash 等）分析拼图。 */
async function analyzeWithAliyun(cfg, { sheetPath, timestamps, question, model }) {
  const b64 = fs.readFileSync(sheetPath).toString('base64')
  const promptText = buildVideoPrompt(timestamps, question)
  const res = await aliyunDriver.chat(cfg, {
    model: model || cfg.model || 'qwen3.8-omni-flash',
    messages: [{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
        { type: 'text', text: promptText },
      ],
    }],
    maxTokens: 1024,
    temperature: 0.2,
  })
  return { model: res.model, text: res.text }
}

function resolveVideoVisionBackend() {
  let cfg = null
  try { cfg = getCapabilityConfig('videoUnderstanding') } catch {}
  if (cfg && cfg.provider === 'aliyun' && cfg.apiKey && cfg.baseUrl) return { kind: 'aliyun', cfg }
  return { kind: 'zhipu' }
}

const visionBackend = resolveVideoVisionBackend()
const visionBackendDesc = visionBackend.kind === 'aliyun'
  ? `阿里云百炼 ${visionBackend.cfg.model || 'qwen3.8-omni-flash'}`
  : '智谱 GLM-4.6V-Flash / GLM-4V-Flash'

const server = new McpServer({ name: 'video_understand', version: '1.2.0' })

server.tool(
  'video_understand',
  `视频理解：用 ffmpeg 从视频文件抽取关键帧（JPEG，带时间戳）返回图片路径，可用 Read 查看；如果提供 question，还会把帧拼成拼图交给视觉大模型（当前默认 ${visionBackendDesc}）分析并返回文字结论。支持均匀抽帧或固定秒数间隔抽帧、起止时间与最大宽度；只处理画面，不做音频转写。`,
  {
    filePath: z.string().describe('视频文件路径（绝对路径，或相对工作区的路径）；收件箱里的视频直接填保存路径'),
    question: z.string().optional().describe('想从视频里知道什么/分析任务（例如"描述视频内容""画面里发生了什么"）。提供时调用视觉大模型分析抽帧拼图并返回文字结论；不提供则只返回帧图路径'),
    frames: z.number().int().min(1).max(MAX_FRAMES).optional().describe(`均匀抽取的帧数，默认 8，最大 ${MAX_FRAMES}`),
    intervalSeconds: z.number().positive().optional().describe('按固定间隔秒数抽帧（例如 2 表示每 2 秒一帧）；指定后忽略 frames，最多抽 24 帧'),
    startSeconds: z.number().min(0).optional().describe('起始时间（秒），默认从头开始'),
    endSeconds: z.number().min(0).optional().describe('结束时间（秒），默认到视频结尾'),
    maxWidth: z.number().int().min(240).max(1920).optional().describe('每帧图片的最大宽度（像素），默认 768'),
    model: z.string().optional().describe('模型分析用模型（默认按配置；aliyun 默认 qwen3.8-omni-flash，智谱默认 glm-4.6v-flash 并自动回退 glm-4v-flash）'),
  },
  async ({ filePath, question, frames = 8, intervalSeconds, startSeconds, endSeconds, maxWidth = 768, model }) => {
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
      for (const t of timestamps) {
        const seq = String(outFrames.length + 1).padStart(2, '0')
        const file = path.join(outDir, `frame_${seq}.jpg`)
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
            outFrames.push({ index: outFrames.length + 1, t, file })
          }
        } catch {}
      }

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

      // 传了 question：拼图 + 调视觉大模型
      const ask = String(question || '').trim()
      if (ask) {
        const sheetPath = buildContactSheet(ffmpeg, outDir, outFrames.length, path.join(outDir, 'sheet.jpg'))
        if (!sheetPath) {
          lines.push('', `⚠️ 模型分析失败：拼图生成失败（可改用 Read 查看上面的帧）`)
        } else {
          try {
            const framesTs = outFrames.map(f => f.t)
            const result = visionBackend.kind === 'aliyun'
              ? await analyzeWithAliyun(visionBackend.cfg, { sheetPath, timestamps: framesTs, question: ask, model })
              : await analyzeWithZhipu({ sheetPath, timestamps: framesTs, question: ask, model })
            lines.push('', `🤖 模型分析（${result.model}）：`, result.text)
          } catch (err) {
            lines.push('', `⚠️ 模型分析失败：${err.message}（可改用 Read 查看上面的帧）`)
          }
        }
      } else {
        lines.push('')
        lines.push('请用 Read 工具依次查看上面的图片帧来判断视频内容；需要更细的时间点可调整 frames / intervalSeconds / startSeconds / endSeconds 再抽一次，或传 question 让视觉大模型直接分析。')
      }

      return { content: [{ type: 'text', text: lines.join('\n') }] }
    } catch (err) {
      return { content: [{ type: 'text', text: `❌ 视频处理失败：${err.message}` }] }
    }
  }
)

await server.connect(new StdioServerTransport())
