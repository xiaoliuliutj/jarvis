/**
 * 多模态能力统一入口。
 *
 * 能力 → provider 驱动 的分发层：
 *   - 读取 config/multimodal.json 中该能力的 provider / baseUrl / apiKey / model
 *   - 调用已注册的驱动（目前：aliyun）
 *
 * 新增服务商时：在 ./<provider>.mjs 实现相同函数签名，加到 DRIVERS 即可。
 */

import * as aliyun from './aliyun.mjs'
import {
  MULTIMODAL_CAPABILITIES,
  CAPABILITY_LABELS,
  getCapabilityConfig,
  isCapabilityConfigured,
  loadMultimodalConfig,
  multimodalCapabilitySummary,
  multimodalConfigFile,
} from './config.mjs'

const DRIVERS = { aliyun }

function requireDriver(capability, overrides = {}) {
  const label = CAPABILITY_LABELS[capability] || capability
  let cfg
  try {
    cfg = getCapabilityConfig(capability, overrides)
  } catch (err) {
    throw new Error(`读取多模态配置失败：${err.message}`)
  }
  if (!cfg) throw new Error(`未配置「${label}」能力（config/multimodal.json → capabilities.${capability}）`)
  const driver = DRIVERS[cfg.provider]
  if (!driver) throw new Error(`不支持的多模态 provider：${cfg.provider}（${label}）`)
  return { cfg, driver, label }
}

/** 图片理解（默认能力 imageUnderstanding；videoUnderstanding 也复用同一路能力）。 */
export async function understandImage({ capability = 'imageUnderstanding', buffer, mimeType, prompt, model, maxTokens, temperature }) {
  const { cfg, driver } = requireDriver(capability)
  return await driver.understandImage(cfg, { buffer, mimeType, prompt, model, maxTokens, temperature })
}

export async function transcribeAudio(input) {
  const { cfg, driver } = requireDriver('speechUnderstanding')
  return await driver.transcribeAudio(cfg, input)
}

export async function synthesizeSpeech(input) {
  const { cfg, driver } = requireDriver('speechGeneration')
  return await driver.synthesizeSpeech(cfg, input)
}

export async function generateImage(input) {
  const { cfg, driver } = requireDriver('imageGeneration')
  return await driver.generateImage(cfg, input)
}

export async function generateVideo(input) {
  const { cfg, driver } = requireDriver('videoGeneration')
  return await driver.generateVideo(cfg, input)
}

export {
  MULTIMODAL_CAPABILITIES,
  CAPABILITY_LABELS,
  getCapabilityConfig,
  isCapabilityConfigured,
  loadMultimodalConfig,
  multimodalCapabilitySummary,
  multimodalConfigFile,
}
