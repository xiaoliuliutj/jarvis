/**
 * 图像生成 provider 注册表。
 *
 * 每个 provider：
 *   {
 *     id: 'zhipu',
 *     label: '智谱 GLM-Image',
 *     supportsImageInput: false,          // 是否支持图生图
 *     supportedModels?: [string],
 *     generate({ prompt, size }, config) → Promise<{ buffer, mimeType, meta }>
 *   }
 *
 * 默认 provider 的优先级：
 *   1. config/multimodal.json → capabilities.imageGeneration（provider / apiKey / baseUrl / model）
 *   2. config/credentials.json → imagegen.default（旧配置）
 *
 * 新增服务商：新建 provider 文件加入 BUILTIN_PROVIDERS；若走多模态配置体系，
 * 在 core/multimodal 下实现驱动并在 config/multimodal.json 配置即可。
 */

import zhipu from './zhipu.mjs'
import necodex from './necodex.mjs'
import aliyun from './aliyun.mjs'
import { loadCredentials } from '../config.mjs'
import { getCapabilityConfig } from '../multimodal/config.mjs'

const BUILTIN_PROVIDERS = [zhipu, necodex, aliyun]

const providers = [...BUILTIN_PROVIDERS]

export function registerProvider(provider) {
  if (!provider?.id || typeof provider.generate !== 'function') {
    throw new Error('provider 需要 id / generate')
  }
  providers.push(provider)
}

export function getProvider(id) {
  return providers.find(p => p.id === id) || null
}

export function listProviders() {
  return providers.map(p => ({
    id: p.id,
    label: p.label,
    supportsImageInput: !!p.supportsImageInput,
    ...(p.supportedModels ? { supportedModels: p.supportedModels } : {}),
  }))
}

/** 当前默认图像 provider（未显式指定时用）。返回 '' 表示无可用默认。 */
export function resolveDefaultProviderId() {
  try {
    const cap = getCapabilityConfig('imageGeneration')
    if (cap?.provider && cap.apiKey && cap.baseUrl && getProvider(cap.provider)) return cap.provider
  } catch {}
  try {
    const imgCfg = loadCredentials()?.imagegen || {}
    if (imgCfg.default && getProvider(imgCfg.default)) return imgCfg.default
  } catch {}
  return ''
}

/** provider 是否已配置（credentials.imagegen 或 multimodal.imageGeneration 任一有 key）。 */
export function isProviderConfigured(id) {
  try {
    const imgCfg = loadCredentials()?.imagegen || {}
    if (imgCfg[id]?.apiKey) return true
  } catch {}
  try {
    const cap = getCapabilityConfig('imageGeneration')
    if (cap?.provider === id && cap.apiKey && cap.baseUrl) return true
  } catch {}
  return false
}

/**
 * 生成（或编辑）一张图片。
 * @param {{prompt: string, size?: string, model?: string, imageBuffer?: Buffer,
 *          imageName?: string, mimeType?: string, providerId: string, config: object}} opts
 */
export async function generateImage({ prompt, size, model, imageBuffer, imageName, mimeType, providerId, config = {} }) {
  const provider = getProvider(providerId)
  if (!provider) {
    throw new Error(`未知图像 provider：${providerId}（支持：${providers.map(p => p.id).join(', ')}）`)
  }
  if (imageBuffer && !provider.supportsImageInput) {
    throw new Error(`provider "${providerId}" 不支持图生图，请换用支持编辑的 provider`)
  }
  return await provider.generate({ prompt, size, model, imageBuffer, imageName, mimeType }, config)
}
