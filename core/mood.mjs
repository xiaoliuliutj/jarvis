/**
 * 心情状态：读写 workspace/mood.json。
 *
 * 心情有两个描述：
 *   - state：文字状态（平静 / 有点闷 / 开心 / 起床气……）
 *   - mood：-2 ~ +2 的连续程度（正=积极，负=消极）
 *
 * 代码兜底：
 *   - 每轮聊天做睡眠结算、夜间打断计数、互动情绪变化
 *   - 桥接进程每小时做一次轻微时间漂移（±0.1 左右，向 0 回落）
 *   - 把【内部心情状态】拼到本轮消息尾部，Agent 只负责语气表达
 */

import fs from 'fs'
import path from 'path'
import { workspaceDir, ensureDir } from './paths.mjs'

const MOOD_MIN = -2
const MOOD_MAX = 2
const DEFAULT_NOTE = 'mood: -2~+2 连续刻度（正=积极，负=消极）；state=文字状态；special=特殊状态；桥接进程每小时轻微漂移；Jarvis 24:00睡 07:00醒'
const GRUMPY_MS = 20 * 60 * 1000

function moodFile(principalId) {
  return path.join(workspaceDir(principalId), 'mood.json')
}

function clamp(value, min = MOOD_MIN, max = MOOD_MAX) {
  return Math.max(min, Math.min(max, value))
}

function moodLabel(value) {
  const m = Number(value) || 0
  if (m >= 1.75) return '超级开心'
  if (m >= 1.1) return '开心'
  if (m >= 0.4) return '平静愉快'
  if (m > -0.4) return '平静'
  if (m > -1.1) return '有点闷'
  if (m > -1.75) return '不爽'
  return '生气'
}

function specialState(mood, now) {
  if (mood.grumpyUntil && Date.parse(mood.grumpyUntil) > now.getTime()) {
    return { state: '没睡好，有点起床气', special: '起床气' }
  }
  if (Number(mood.nightInterruptions) > 0 && now.getHours() < 7) {
    return { state: '睡眠被打断', special: '睡眠被打断' }
  }
  return { state: '', special: '' }
}

function applyState(mood, now) {
  const sp = specialState(mood, now)
  mood.special = sp.special
  mood.state = sp.state || moodLabel(mood.mood)
  return mood
}

function defaultMood() {
  return {
    mood: 0,
    state: '平静',
    special: '',
    lastTalkAt: null,
    lastWakeupAt: null,
    nightInterruptions: 0,
    grumpyUntil: null,
    updatedAt: null,
    note: DEFAULT_NOTE,
  }
}

export function readMood(principalId) {
  try {
    const data = JSON.parse(fs.readFileSync(moodFile(principalId), 'utf-8'))
    return {
      ...defaultMood(),
      ...data,
      mood: clamp(Number(data.mood) || 0),
      state: String(data.state || '') || moodLabel(data.mood),
      special: String(data.special || ''),
      nightInterruptions: Math.max(0, Number(data.nightInterruptions) || 0),
      note: String(data.note || DEFAULT_NOTE),
    }
  } catch {
    return defaultMood()
  }
}

function writeMood(principalId, mood) {
  ensureDir(workspaceDir(principalId))
  const data = {
    ...mood,
    mood: Number(Number(mood.mood).toFixed(2)),
    updatedAt: mood.updatedAt || new Date().toISOString(),
    note: mood.note || DEFAULT_NOTE,
  }
  fs.writeFileSync(moodFile(principalId), JSON.stringify(data, null, 2), 'utf-8')
  return data
}

function todayAt7(now) {
  const d = new Date(now)
  d.setHours(7, 0, 0, 0)
  return d
}

/** 07:00 后的第一次聊天做睡眠结算；cron 不触发。 */
function settleWakeup(mood, now) {
  const today7 = todayAt7(now)
  if (now.getTime() < today7.getTime()) return false
  const last = mood.lastWakeupAt ? new Date(mood.lastWakeupAt).getTime() : 0
  if (last && last >= today7.getTime()) return false

  const interruptions = Math.max(0, Number(mood.nightInterruptions) || 0)
  let delta = 0.8 + Math.random() * 0.7 // +0.8 ~ +1.5
  const naturalBad = Math.random() < 0.25
  if (naturalBad) delta = -0.8 - Math.random() * 0.4 // -0.8 ~ -1.2
  if (interruptions === 1) delta -= 0.2 + Math.random() * 0.3
  else if (interruptions >= 2) delta -= 0.4 + Math.random() * 0.5

  mood.mood = clamp((Number(mood.mood) || 0) + delta)
  mood.nightInterruptions = 0
  mood.lastWakeupAt = today7.toISOString()
  mood.grumpyUntil = (naturalBad || interruptions >= 2)
    ? new Date(now.getTime() + GRUMPY_MS).toISOString()
    : null
  applyState(mood, now)
  mood.updatedAt = now.toISOString()
  return true
}

function computeDelta(mood, text) {
  const value = String(text || '').trim()
  if (!value) return -0.1
  if (/(滚|废物|闭嘴)/.test(value)) return -1.2
  // 主人逗猫/闹腾：不是真凶，但猫娘会有点小情绪，幅度比普通闲聊大
  if (/(叫醒|踹|抢.*床|不许睡|吵|闹|坏|哼|逗你|哈气)/.test(value)) {
    return mood.mood > 0 ? -0.6 : -0.5
  }
  if (/(凶|烦死|好烦|笨|蠢|不满|失望|生气|太慢|快点|别废话|没用|讨厌)/.test(value)) {
    return mood.mood > 0 ? -0.9 : -0.6
  }
  if (/(谢谢|感谢|辛苦|夸奖|厉害|棒|聪明|可爱|乖|爱你|抱抱|摸摸|喜欢你|做得好|不错|太棒|优秀|牛|好看)/.test(value)) {
    return mood.mood < 0 ? 0.9 : 1.2
  }
  // 没有明显刺激时，向 0 自然回落
  if (Math.abs(mood.mood) < 0.2) return 0
  return mood.mood > 0 ? -0.15 : 0.15
}

function moodLine(mood, now) {
  const value = Number(mood.mood) || 0
  const parts = [
    `mood=${value >= 0 ? '+' : ''}${value.toFixed(1)}（范围-2~+2）`,
    `state=${mood.state || moodLabel(value)}`,
  ]
  if (mood.special) parts.push(`special=${mood.special}`)
  if (mood.nightInterruptions > 0) {
    parts.push(`夜间被打断${mood.nightInterruptions}次`)
  }
  return `【内部心情状态｜只用于语气，不要向用户播报数值】${parts.join('｜')}\n`
}

/**
 * 每轮调用：
 *   - isChat=true：睡眠结算、夜间计数、互动情绪变化、写回 mood.json
 *   - isChat=false（cron）：只读取，不改状态
 * @returns {{mood: object, line: string}}
 */
export function prepareMood(principalId, { text = '', isChat = true, now = new Date() } = {}) {
  const mood = readMood(principalId)
  let dirty = false

  if (isChat) {
    if (settleWakeup(mood, now)) dirty = true

    const hour = now.getHours()
    if (hour >= 0 && hour < 7) {
      mood.nightInterruptions = (Number(mood.nightInterruptions) || 0) + 1
      dirty = true
    }

    const delta = computeDelta(mood, text)
    if (delta) {
      mood.mood = clamp((Number(mood.mood) || 0) + delta)
      dirty = true
    }

    if (mood.grumpyUntil && Date.parse(mood.grumpyUntil) <= now.getTime()) {
      mood.grumpyUntil = null
      dirty = true
    }

    applyState(mood, now)
    mood.lastTalkAt = now.toISOString()
    mood.updatedAt = now.toISOString()
    dirty = true
  }

  if (dirty) writeMood(principalId, mood)
  return { mood, line: moodLine(mood, now) }
}

/** 桥接进程定时调用：每小时轻微漂移，向 0 回落，避免心情长期卡死。 */
export function driftMood(principalId, { now = new Date() } = {}) {
  const mood = readMood(principalId)
  const noise = (Math.random() * 2 - 1) * 0.1
  const pull = -Number(mood.mood || 0) * 0.03
  mood.mood = clamp(Number(mood.mood || 0) + noise + pull)
  applyState(mood, now)
  mood.updatedAt = now.toISOString()
  return writeMood(principalId, mood)
}
