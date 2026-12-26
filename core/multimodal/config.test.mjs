import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  MULTIMODAL_CAPABILITIES,
  getCapabilityConfig,
  isCapabilityConfigured,
  loadMultimodalConfig,
  multimodalCapabilitySummary,
  multimodalConfigFile,
} from './config.mjs'
import { resolveDefaultProviderId } from '../image-providers/index.mjs'

function withTempConfig(contents, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-mm-test-'))
  const file = path.join(dir, 'multimodal.json')
  if (contents !== null) fs.writeFileSync(file, JSON.stringify(contents), 'utf8')
  const prev = process.env.JARVIS_MULTIMODAL_CONFIG
  process.env.JARVIS_MULTIMODAL_CONFIG = file
  try {
    return fn(file)
  } finally {
    if (prev === undefined) delete process.env.JARVIS_MULTIMODAL_CONFIG
    else process.env.JARVIS_MULTIMODAL_CONFIG = prev
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('缺少配置文件时视为未配置', () => {
  withTempConfig(null, () => {
    assert.deepEqual(loadMultimodalConfig(), {})
    assert.equal(getCapabilityConfig('imageUnderstanding'), null)
    assert.equal(isCapabilityConfigured('imageGeneration'), false)
  })
})

test('按能力读取 provider / model / apiKey 与临时覆盖', () => {
  const config = {
    capabilities: {
      imageUnderstanding: { provider: 'aliyun', baseUrl: 'https://x', apiKey: 'sk-a', model: 'qwen3.8-omni-flash' },
      imageGeneration: { provider: 'aliyun', baseUrl: 'https://x', apiKey: 'sk-b', model: 'qwen-image-3.0' },
    },
  }
  withTempConfig(config, () => {
    const cap = getCapabilityConfig('imageUnderstanding')
    assert.equal(cap.provider, 'aliyun')
    assert.equal(cap.model, 'qwen3.8-omni-flash')
    assert.equal(getCapabilityConfig('imageUnderstanding', { model: 'qwen3.5-omni-plus' }).model, 'qwen3.5-omni-plus')
    // 空覆盖不生效
    assert.equal(getCapabilityConfig('imageGeneration', { model: '' }).model, 'qwen-image-3.0')
    assert.equal(isCapabilityConfigured('imageUnderstanding'), true)
    assert.equal(isCapabilityConfigured('videoGeneration'), false)
  })
})

test('能力汇总不暴露 apiKey', () => {
  const config = {
    capabilities: {
      speechGeneration: { provider: 'aliyun', baseUrl: 'https://x', apiKey: 'sk-secret', model: 'qwen-audio-3.1-tts-plus' },
    },
  }
  withTempConfig(config, () => {
    const summary = multimodalCapabilitySummary()
    assert.equal(summary.length, MULTIMODAL_CAPABILITIES.length)
    const tts = summary.find(s => s.capability === 'speechGeneration')
    assert.equal(tts.configured, true)
    assert.equal(tts.model, 'qwen-audio-3.1-tts-plus')
    assert.equal(JSON.stringify(summary).includes('sk-secret'), false)
  })
})

test('多模态配置的 imageGeneration 决定默认图像 provider', () => {
  const config = {
    capabilities: {
      imageGeneration: { provider: 'aliyun', baseUrl: 'https://x', apiKey: 'sk-x', model: 'qwen-image-3.0' },
    },
  }
  withTempConfig(config, () => {
    assert.equal(multimodalConfigFile(), process.env.JARVIS_MULTIMODAL_CONFIG)
    assert.equal(resolveDefaultProviderId(), 'aliyun')
  })
})
