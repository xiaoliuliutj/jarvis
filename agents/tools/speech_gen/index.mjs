/**
 * 语音生成工具（文字转语音）。
 *
 * 默认走 config/multimodal.json → capabilities.speechGeneration
 * （aliyun：qwen-audio-3.1-tts-plus），未配置时回退智谱 GLM-TTS。
 * 生成结果保存为音频文件，sendToUser 默认 true 时放入发件箱，
 * 回合结束后自动作为音频消息发回给用户。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import fs from 'fs'
import path from 'path'
import { synthesizeSpeechResult } from '../../../core/voice.mjs'
import { logInfo, logError } from '../../../core/logger.mjs'

const ROOT = path.resolve(import.meta.dirname, '../../..')
const principalId = process.env.JARVIS_PRINCIPAL_ID || ''

const EXT_BY_MIME = {
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
}

function timestamp() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function sanitizeFileName(name) {
  const base = path.basename(String(name || 'speech'))
  const cleaned = base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim()
  return cleaned.slice(0, 80) || 'speech'
}

function defaultOutDir(sendToUser) {
  const pid = principalId || 'pc-main'
  return sendToUser
    ? path.join(ROOT, 'userdata', pid, 'files', 'outbox')
    : path.join(ROOT, 'userdata', pid, 'workspace')
}

async function handleGenerate(args) {
  const text = String(args.text || '').trim()
  if (!text) throw new Error('text 不能为空')

  const result = await synthesizeSpeechResult(text, { voice: args.voice, model: args.model })
  const ext = EXT_BY_MIME[result.mimeType] || '.wav'
  const dir = args.outDir ? path.resolve(args.outDir) : defaultOutDir(args.sendToUser !== false)
  fs.mkdirSync(dir, { recursive: true })
  const base = sanitizeFileName(args.fileName || `语音_${timestamp()}`)
  const fileName = base.toLowerCase().endsWith(ext) ? base : base + ext
  const outPath = path.join(dir, fileName)
  fs.writeFileSync(outPath, result.buffer)

  logInfo('speech.gen', '', {
    provider: result.provider,
    model: result.model,
    bytes: result.buffer.length,
  })

  return {
    path: outPath,
    sizeBytes: result.buffer.length,
    provider: result.provider,
    model: result.model,
    mimeType: result.mimeType,
    note: args.sendToUser !== false
      ? '语音已放入发件箱，回合结束后会自动以音频消息发回给用户。'
      : '语音已生成，可用 Read 读取路径。',
  }
}

const server = new McpServer({ name: 'speech_gen', version: '1.0.0' })

server.tool(
  'speech_gen',
  '语音生成（文字转语音）：调用阿里云百炼 qwen-audio-3.1-tts-plus 把文字合成语音（默认；按 config/multimodal.json → capabilities.speechGeneration 配置），发送到发件箱后自动以音频消息发回给用户。不限内容长度，超过 1024 字会截断。',
  {
    text: z.string().min(1).max(5000).describe('要朗读的文字（可含标点；Markdown/链接会被简化处理）'),
    voice: z.string().optional().describe('可选：音色名（默认按配置 longanlingxin_v3.1）'),
    model: z.string().optional().describe('可选：覆盖模型（默认 qwen-audio-3.1-tts-plus）'),
    sendToUser: z.boolean().optional().describe('是否自动放入发件箱发回给用户（默认 true）'),
    fileName: z.string().optional().describe('可选：输出文件名'),
    outDir: z.string().optional().describe('可选：输出目录（默认发件箱或工作区）'),
  },
  async (args) => {
    try {
      const result = await handleGenerate(args)
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
    } catch (err) {
      logError('speech.gen.fail', err.message)
      return { content: [{ type: 'text', text: `❌ ${err.message}` }] }
    }
  }
)

await server.connect(new StdioServerTransport())
