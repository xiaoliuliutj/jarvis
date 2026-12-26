/**
 * 多模态能力配置（图片 / 视频 / 语音 的理解与生成）。
 *
 * 配置文件：config/multimodal.json（不入库，模板见 config/multimodal.example.json）。
 * 每个能力单独配置 provider / baseUrl / apiKey / model，按能力拆分 Key，便于用量审计。
 *
 * 能力名：
 *   imageUnderstanding   图片理解
 *   videoUnderstanding   视频理解
 *   speechUnderstanding  语音理解（语音识别 / 转写）
 *   imageGeneration      图片生成
 *   videoGeneration      视频生成
 *   speechGeneration     语音生成（文字转语音）
 *
 * 环境变量 JARVIS_MULTIMODAL_CONFIG 可指向自定义配置文件（测试用）。
 */

import fs from 'fs'
import path from 'path'
import { CONFIG_DIR } from '../paths.mjs'

export const MULTIMODAL_CAPABILITIES = [
  'imageUnderstanding',
  'videoUnderstanding',
  'speechUnderstanding',
  'imageGeneration',
  'videoGeneration',
  'speechGeneration',
]

export const CAPABILITY_LABELS = {
  imageUnderstanding: '图片理解',
  videoUnderstanding: '视频理解',
  speechUnderstanding: '语音理解',
  imageGeneration: '图片生成',
  videoGeneration: '视频生成',
  speechGeneration: '语音生成',
}

export function multimodalConfigFile() {
  return process.env.JARVIS_MULTIMODAL_CONFIG || path.join(CONFIG_DIR, 'multimodal.json')
}

/** 读取多模态配置；文件不存在时返回 {}（调用方按未配置处理）。 */
export function loadMultimodalConfig() {
  const file = multimodalConfigFile()
  let raw
  try {
    raw = fs.readFileSync(file, 'utf-8')
  } catch (err) {
    if (err?.code === 'ENOENT') return {}
    throw err
  }
  try {
    return JSON.parse(raw)
  } catch (err) {
    throw new Error(`多模态配置文件 JSON 格式错误：${file}（${err.message}）`)
  }
}

/**
 * 取某个能力的配置。未配置（或缺少 provider）返回 null。
 * overrides 用于请求级临时覆盖（如工具里显式传 model）。
 */
export function getCapabilityConfig(capability, overrides = {}) {
  const config = loadMultimodalConfig()
  const entry = config?.capabilities?.[capability]
  if (!entry || !entry.provider) return null
  const clean = {}
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined && v !== null && v !== '') clean[k] = v
  }
  return { ...entry, ...clean }
}

export function isCapabilityConfigured(capability) {
  try {
    const cfg = getCapabilityConfig(capability)
    return !!(cfg && cfg.provider && cfg.apiKey && cfg.baseUrl)
  } catch {
    return false
  }
}

/** 诊断用：列出每个能力当前配置到的 provider / model（不含 Key）。 */
export function multimodalCapabilitySummary() {
  const config = loadMultimodalConfig()
  const caps = config?.capabilities || {}
  return MULTIMODAL_CAPABILITIES.map(name => {
    const c = caps[name]
    return {
      capability: name,
      label: CAPABILITY_LABELS[name],
      configured: !!(c?.provider && c?.apiKey && c?.baseUrl),
      provider: c?.provider || null,
      model: c?.model || null,
    }
  })
}
