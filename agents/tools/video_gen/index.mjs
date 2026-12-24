/**
 * 视频生成工具（默认阿里云百炼 Wan 3.0：wan3.0-video / happywan）。
 *
 * 走 config/multimodal.json → capabilities.videoGeneration。
 * 异步任务 + 轮询，完成后下载 MP4 保存到发件箱（sendToUser 默认 true），
 * 回合结束后自动作为文件消息发回给用户。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import fs from 'fs'
import path from 'path'
import { generateVideo } from '../../../core/multimodal/index.mjs'
import { logInfo, logError } from '../../../core/logger.mjs'

const ROOT = path.resolve(import.meta.dirname, '../../..')
const principalId = process.env.JARVIS_PRINCIPAL_ID || ''

function timestamp() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function sanitizeFileName(name) {
  const base = path.basename(String(name || 'video'))
  const cleaned = base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim()
  return cleaned.slice(0, 80) || 'video'
}

function defaultOutDir(sendToUser) {
  const pid = principalId || 'pc-main'
  return sendToUser
    ? path.join(ROOT, 'userdata', pid, 'files', 'outbox')
    : path.join(ROOT, 'userdata', pid, 'workspace')
}

async function handleGenerate(args) {
  const prompt = String(args.prompt || '').trim()
  if (!prompt && !args.imageUrl) throw new Error('prompt 与 imageUrl 不能同时为空')
  if ([...prompt].length > 5000) throw new Error('prompt 最长 5000 字符')

  const timeoutMs = Math.max(10, Math.min(1800, Number(args.waitSeconds) || 900)) * 1000
  const result = await generateVideo({
    prompt,
    model: args.model,
    duration: Number.isFinite(args.duration) ? args.duration : undefined,
    resolution: args.resolution,
    ratio: args.ratio,
    audio: args.audio,
    seed: args.seed,
    imageUrl: args.imageUrl,
    timeoutMs,
  })

  const dir = args.outDir ? path.resolve(args.outDir) : defaultOutDir(args.sendToUser !== false)
  fs.mkdirSync(dir, { recursive: true })
  const base = sanitizeFileName(args.fileName || `视频_${timestamp()}`)
  const fileName = base.toLowerCase().endsWith('.mp4') ? base : base + '.mp4'
  const outPath = path.join(dir, fileName)
  fs.writeFileSync(outPath, result.buffer)

  logInfo('video.gen', '', {
    provider: 'aliyun',
    model: result.model,
    taskId: result.taskId,
    bytes: result.buffer.length,
    duration: result.duration,
    resolution: result.resolution,
  })

  return {
    path: outPath,
    sizeBytes: result.buffer.length,
    provider: 'aliyun',
    model: result.model,
    taskId: result.taskId,
    duration: result.duration,
    resolution: result.resolution,
    note: args.sendToUser !== false
      ? '视频已放入发件箱，回合结束后会自动作为文件消息发回给用户。'
      : '视频已生成，可用 Read 或 video_understand 查看。',
  }
}

const server = new McpServer({ name: 'video_gen', version: '1.0.0' })

server.tool(
  'video_gen',
  'AI 视频生成：调用阿里云百炼 Wan 3.0（默认 wan3.0-video，可选 happywan / wan3.0-video-prime）根据文字描述生成视频（最长 30 秒，可带 AI 音轨）。' +
  '默认 720P / 5 秒 / 自适应比例，异步生成完成后自动把 MP4 放入发件箱发回给用户。',
  {
    prompt: z.string().min(1).max(5000).describe('视频描述（主体、动作、场景、镜头运动、风格；越具体越好）'),
    duration: z.number().int().min(2).max(30).optional().describe('视频时长（秒），2-30，默认 5'),
    resolution: z.enum(['480P', '720P', '1080P']).optional().describe('分辨率，默认 720P'),
    ratio: z.enum(['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16']).optional().describe('画面比例，默认 adaptive'),
    audio: z.boolean().optional().describe('是否生成 AI 音轨，默认 true'),
    seed: z.number().int().optional().describe('随机种子（可选）'),
    imageUrl: z.string().optional().describe('可选：公网可访问的首帧图片 URL（图生视频）'),
    model: z.string().optional().describe('可选：模型名（默认按配置 wan3.0-video；可选 wan3.0-video-prime / happywan）'),
    waitSeconds: z.number().int().min(10).max(1800).optional().describe('最长等待秒数，默认 900'),
    sendToUser: z.boolean().optional().describe('是否自动放入发件箱发回给用户（默认 true）'),
    fileName: z.string().optional().describe('可选：输出文件名'),
    outDir: z.string().optional().describe('可选：输出目录（默认发件箱或工作区）'),
  },
  async (args) => {
    try {
      const result = await handleGenerate(args)
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
    } catch (err) {
      logError('video.gen.fail', err.message, { model: args.model || '' })
      return { content: [{ type: 'text', text: `❌ ${err.message}` }] }
    }
  }
)

await server.connect(new StdioServerTransport())
