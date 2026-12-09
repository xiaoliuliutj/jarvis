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
const DEFAULT_NOTE = 'mood: -2~+2 连续刻度（正=积极，负=消极）；state=文字状态；special=特殊状态；driftTrend=时间漂移方向；driftTrendUntil=趋势转向时间；桥接进程每小时按趋势漂移，趋势持续5-10小时后转向，时间漂移上限 ±1；Jarvis 入睡 00:00-01:00、起床 07:00-08:00，每天按日期随机'
const GRUMPY_MS = 20 * 60 * 1000

/** 日期键（本地时区），用于"当天随机但全天一致"的作息种子。 */
function dayKey(d) {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

/** 简单确定性哈希 → 0~1，同一 key 永远同一个值（保证一天内作息判断一致）。 */
function hashRand(key) {
  let h = 2166136261
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ((h >>> 0) % 1000000) / 1000000
}

/**
 * 当天的睡眠窗口：
 *   - 入睡：00:00 ~ 01:00 之间随机（由前一天日期决定，整天一致）
 *   - 起床：07:00 ~ 08:00 之间随机（由当天日期决定）
 * 23:00-24:00 不算睡眠（还没到入睡点，属于困倦时间）。
 */
export function sleepWindow(now) {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  const prev = new Date(d)
  prev.setDate(prev.getDate() - 1)
  const startRand = hashRand(`sleep-start-${dayKey(prev)}`)
  const wakeRand = hashRand(`wake-${dayKey(now)}`)
  const start = d.getTime() + startRand * 3600_000
  const wake = d.getTime() + 7 * 3600_000 + wakeRand * 3600_000
  return { start, wake }
}

export function isSleeping(now = new Date()) {
  const { start, wake } = sleepWindow(now)
  const t = now.getTime()
  return t >= start && t < wake
}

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
  if (Number(mood.nightInterruptions) > 0 && isSleeping(now)) {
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
    driftTrend: 0,
    driftTrendUntil: null,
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
      driftTrend: Math.max(-1, Math.min(1, Number(data.driftTrend) || 0)),
      driftTrendUntil: data.driftTrendUntil || null,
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

/** 起床点后的第一次聊天做睡眠结算；cron 不触发。 */
function settleWakeup(mood, now) {
  const { wake } = sleepWindow(now)
  if (now.getTime() < wake) return false
  const last = mood.lastWakeupAt ? new Date(mood.lastWakeupAt).getTime() : 0
  if (last && last >= wake) return false

  const interruptions = Math.max(0, Number(mood.nightInterruptions) || 0)
  let delta = 0.8 + Math.random() * 0.7 // +0.8 ~ +1.5
  const naturalBad = Math.random() < 0.25
  if (naturalBad) delta = -0.8 - Math.random() * 0.4 // -0.8 ~ -1.2
  if (interruptions === 1) delta -= 0.2 + Math.random() * 0.3
  else if (interruptions >= 2) delta -= 0.4 + Math.random() * 0.5

  mood.mood = clamp((Number(mood.mood) || 0) + delta)
  mood.nightInterruptions = 0
  mood.lastWakeupAt = new Date(wake).toISOString()
  mood.grumpyUntil = (naturalBad || interruptions >= 2)
    ? new Date(now.getTime() + GRUMPY_MS).toISOString()
    : null
  applyState(mood, now)
  mood.updatedAt = now.toISOString()
  return true
}

// 心情变化不再由关键词规则计算：改由 mood-judge 在回合结束后用模型判定，
// 通过 applyMoodDelta 异步写回。prepareMood 只负责系统结算（睡眠/打断/漂移）。

function moodLine(mood, now, { isChat = true } = {}) {
  const value = Number(mood.mood) || 0
  const parts = [
    `mood=${value >= 0 ? '+' : ''}${value.toFixed(1)}（范围-2~+2）`,
    `state=${mood.state || moodLabel(value)}`,
  ]
  if (mood.special) parts.push(`special=${mood.special}`)
  if (mood.nightInterruptions > 0) {
    parts.push(`夜间被打断${mood.nightInterruptions}次`)
  }
  const scope = isChat
    ? '只用于语气'
    : '定时任务同样要遵守，只用于语气，不要机械套用固定模板'
  return `【内部心情状态｜${scope}，不要向用户播报数值】${parts.join('｜')}\n`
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

    if (isSleeping(now)) {
      mood.nightInterruptions = (Number(mood.nightInterruptions) || 0) + 1
      dirty = true
    }

    // 心情变化由 LLM 结算器（mood-judge）异步写入，不在本函数里按关键词改分。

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
  return { mood, line: moodLine(mood, now, { isChat }) }
}

// 供 mood-judge 异步写回：串行化，避免连续回合并发覆盖。
let moodDeltaQueue = Promise.resolve()

export function applyMoodDelta(principalId, delta, reason = '') {
  const value = Number(delta)
  if (!Number.isFinite(value) || value === 0) return moodDeltaQueue
  moodDeltaQueue = moodDeltaQueue
    .catch(() => {})
    .then(() => {
      const mood = readMood(principalId)
      mood.mood = clamp((Number(mood.mood) || 0) + value)
      applyState(mood, new Date())
      mood.lastJudge = {
        delta: value,
        reason: String(reason || '').slice(0, 40),
        at: new Date().toISOString(),
      }
      mood.updatedAt = new Date().toISOString()
      writeMood(principalId, mood)
    })
    .catch(() => {})
  return moodDeltaQueue
}

/**
 * 桥接进程定时调用：按一个持续时间较长的趋势慢慢变好/变差。
 *   - driftTrend = ±1，每小时 15% 概率转向
 *   - 每小时幅度 0.08~0.18
 *   - 时间漂移只能把心情带到 ±1；|mood| > 1 时只允许往 ±1 回落，不继续推极端
 */
export function driftMood(principalId, { now = new Date() } = {}) {
  const mood = readMood(principalId)
  const current = Number(mood.mood) || 0
  const nowMs = now.getTime()
  let trend = Number(mood.driftTrend) || 0
  let trendUntil = Date.parse(mood.driftTrendUntil) || 0

  // 趋势持续 5~10 小时后转向；旧数据没有 until 时补一个时长，不立刻转向
  if (!trend) {
    trend = Math.random() < 0.5 ? -1 : 1
    trendUntil = nowMs + (5 + Math.random() * 5) * 3600_000
  } else if (!Number.isFinite(trendUntil) || !trendUntil) {
    trendUntil = nowMs + (5 + Math.random() * 5) * 3600_000
  } else if (nowMs >= trendUntil) {
    trend = -trend
    trendUntil = nowMs + (5 + Math.random() * 5) * 3600_000
  }

  const magnitude = 0.08 + Math.random() * 0.1 // 0.08 ~ 0.18
  const drift = trend * magnitude

  let next
  if (current >= 1) {
    // 已经在积极极端：时间只能把它往 1 拉回，不能继续推高
    next = clamp(current + Math.min(drift, 0), 1, MOOD_MAX)
  } else if (current <= -1) {
    // 已经在消极极端：时间只能把它往 -1 拉回，不能继续推低
    next = clamp(current + Math.max(drift, 0), MOOD_MIN, -1)
  } else {
    // 时间漂移的正常范围：-1 ~ +1
    next = clamp(current + drift, -1, 1)
  }

  mood.mood = next
  mood.driftTrend = trend
  mood.driftTrendUntil = new Date(trendUntil).toISOString()
  applyState(mood, now)
  mood.updatedAt = now.toISOString()
  return writeMood(principalId, mood)
}
