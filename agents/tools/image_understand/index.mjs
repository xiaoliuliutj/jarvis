/**
 * 图片理解工具（视觉大模型）。
 *
 * 默认走 config/multimodal.json → capabilities.imageUnderstanding
 * （aliyun：qwen3.8-omni-flash），可回答问题或描述图片内容。
 * 支持本地图片路径：绝对路径，或相对当前用户工作区的路径。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import fs from 'fs'
import path from 'path'
import { workspaceDir } from '../../../core/paths.mjs'
import { understandImage } from '../../../core/multimodal/index.mjs'
import { logInfo, logError } from '../../../core/logger.mjs'

const principalId = process.env.JARVIS_PRINCIPAL_ID || ''

const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024

function resolveImagePath(input) {
  const raw = String(input || '').trim().replace(/^["']|["']$/g, '')
  if (!raw) return ''
  if (path.isAbsolute(raw)) return raw
  if (principalId) {
    const inWorkspace = path.join(workspaceDir(principalId), raw)
    if (fs.existsSync(inWorkspace)) return inWorkspace
  }
  return raw
}

async function handleUnderstand(args) {
  const imgPath = resolveImagePath(args.imagePath)
  if (!imgPath || !fs.existsSync(imgPath)) throw new Error(`图片文件不存在：${args.imagePath}`)
  const stat = fs.statSync(imgPath)
  if (!stat.isFile()) throw new Error(`不是文件：${imgPath}`)
  if (stat.size > MAX_IMAGE_BYTES) throw new Error('图片超过 20MB 限制')
  const mimeType = IMAGE_MIME[path.extname(imgPath).toLowerCase()]
  if (!mimeType) throw new Error(`不支持的图片格式：${path.extname(imgPath) || '（无扩展名）'}`)

  const buffer = fs.readFileSync(imgPath)
  const res = await understandImage({
    buffer,
    mimeType,
    prompt: args.question,
    model: args.model,
  })
  logInfo('image.understand', '', { model: res.model, bytes: stat.size })
  return { path: imgPath, model: res.model, text: res.text }
}

const server = new McpServer({ name: 'image_understand', version: '1.0.0' })

server.tool(
  'image_understand',
  '图片理解：调用视觉大模型（默认阿里云百炼 qwen3.8-omni-flash，按 config/multimodal.json → capabilities.imageUnderstanding 配置）分析本地图片，可回答关于图片的问题或描述画面内容。支持 png/jpg/jpeg/webp/gif/bmp，单张不超过 20MB。',
  {
    imagePath: z.string().describe('本地图片路径（绝对路径，或相对工作区的路径）'),
    question: z.string().optional().describe('想从图片里知道什么（例如"图里写了什么""这是什么动物"）；不传则描述图片内容'),
    model: z.string().optional().describe('可选：覆盖默认视觉模型（默认按配置）'),
  },
  async (args) => {
    try {
      const result = await handleUnderstand(args)
      return { content: [{ type: 'text', text: `🖼️ 图片理解（${result.model}）：\n${result.text}` }] }
    } catch (err) {
      logError('image.understand.fail', err.message)
      return { content: [{ type: 'text', text: `❌ ${err.message}` }] }
    }
  }
)

await server.connect(new StdioServerTransport())
