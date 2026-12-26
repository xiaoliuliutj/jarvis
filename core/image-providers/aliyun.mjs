/**
 * 阿里云百炼 Qwen-Image 图像生成 / 编辑 provider。
 *
 * API: POST {baseUrl}/api/v1/services/aigc/multimodal-generation/generation
 * 配置来自 config/multimodal.json → capabilities.imageGeneration
 * （provider=aliyun, apiKey, baseUrl, model）；credentials.json 的 imagegen.aliyun 可覆盖。
 * 支持文生图与图生图（qwen-image-3.0 系列最多 3 张参考图）。
 */

import { getCapabilityConfig } from '../multimodal/config.mjs'
import * as aliyun from '../multimodal/aliyun.mjs'

const SUPPORTED_MODELS = [
  'qwen-image-3.0',
  'qwen-image-3.0-pro',
  'qwen-image-2.1-pro',
  'wan2.7-image',
  'wan2.7-image-pro',
  'z-image-turbo',
]

export default {
  id: 'aliyun',
  label: '阿里云百炼 Qwen-Image',
  supportsImageInput: true,
  supportedModels: SUPPORTED_MODELS,

  async generate({ prompt, size, model, imageBuffer, mimeType }, config = {}) {
    let cap = {}
    try { cap = getCapabilityConfig('imageGeneration') || {} } catch {}
    const cfg = { ...cap, ...(config || {}) }
    if (!cfg.apiKey) {
      throw new Error('未配置阿里云百炼图片生成 API Key（config/multimodal.json → capabilities.imageGeneration）')
    }
    if (!cfg.baseUrl) {
      throw new Error('未配置阿里云百炼 baseUrl（config/multimodal.json → capabilities.imageGeneration）')
    }
    const useModel = model || cfg.model || 'qwen-image-3.0'
    const res = await aliyun.generateImage(cfg, {
      prompt,
      size,
      model: useModel,
      imageBuffer,
      imageMimeType: mimeType || 'image/png',
    })
    return {
      buffer: res.buffer,
      mimeType: res.mimeType || 'image/png',
      meta: {
        provider: 'aliyun',
        model: res.model || useModel,
        size: size || '',
        mode: imageBuffer ? 'edit' : 'generate',
      },
    }
  },
}
