/**
 * 心情状态机（纯代码管理，定义在 core/state-machine.json）。
 *
 * 三个属性：mood(-2~2) / energy(0~100) / affection(0~100)
 *   - 状态由属性派生：7 档心情 + 修饰状态（睡眠中/睡眠被打断/起床气/困倦/没劲/元气满满）
 *   - 事件表驱动属性变化（stateEvent），带最近事件记忆
 *   - 时间规则（睡眠结算/精力消耗/心情漂移/夜间打断）全部惰性结算：
 *     读状态时按时间戳补算，不依赖定时器
 *   - 每轮由 prepareState() 生成「内部状态」注入文本
 *   - 每用户运行时状态在 workspace/state.json；旧 mood.json 自动迁移
 */

import fs from 'fs'
import path from 'path'
import { workspaceDir, ensureDir } from './paths.mjs'

const DEF_FILE = path.join(import.meta.dirname, 'state-machine.json')
const HOUR = 3600_000
const MINUTE = 60_000

let defCache = { mtimeMs: 0, def: null }

export function readDefinition() {
  const st = fs.statSync(DEF_FILE)
  if (defCache.def && defCache.mtimeMs === st.mtimeMs) return defCache.def
  const def = JSON.parse(fs.readFileSync(DEF_FILE, 'utf-8'))
  validateDefinition(def)
  defCache = { mtimeMs: st.mtimeMs, def }
  return def
}

export function validateDefinition(def) {
  if (!def || typeof def !== 'object') throw new Error('状态机定义不是对象')
  if (!def.attributes?.mood || !def.attributes?.energy || !def.attributes?.affection) {
    throw new Error('状态机定义缺少 attributes(mood/energy/affection)')
  }
  if (!Array.isArray(def.states) || !def.states.length) throw new Error('状态机定义缺少 states')
  if (!def.events || typeof def.events !== 'object') throw new Error('状态机定义缺少 events')
  for (const s of def.states) {
    if (!s.id || !s.label || typeof s.min !== 'number') throw new Error(`state 定义不完整: ${JSON.stringify(s)}`)
  }
  return true
}

function clampAttr(attr, value, def) {
  const a = def.attributes[attr]
  const n = Number(value)
  if (!Number.isFinite(n)) return a.default ?? 0
  return Math.max(a.min, Math.min(a.max, n))
}

export function clampMood(value, def) {
  return clampAttr('mood', value, def)
}

// ── 睡眠窗口（确定性哈希，同一天一致） ─────────────────────────────────────

function dayKey(d) {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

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
 *   - 入睡：bedStartHour 起 bedStartSpanMin 分钟内随机（由前一天日期决定）
 *   - 起床：wakeStartHour 起 wakeSpanMin 分钟内随机（由当天日期决定）
 */
export function sleepWindow(now = new Date(), def = null) {
  const d = def || readDefinition()
  const sr = d.rules?.sleep || {}
  const base = new Date(now)
  base.setHours(0, 0, 0, 0)
  const prev = new Date(base)
  prev.setDate(prev.getDate() - 1)
  const startRand = hashRand(`sleep-start-${dayKey(prev)}`)
  const wakeRand = hashRand(`wake-${dayKey(base)}`)
  const start = base.getTime()
    + (Number(sr.bedStartHour) || 0) * HOUR
    + startRand * (Number(sr.bedStartSpanMin) || 60) * MINUTE
  const wake = base.getTime()
    + (Number(sr.wakeStartHour) || 7) * HOUR
    + wakeRand * (Number(sr.wakeSpanMin) || 60) * MINUTE
  return { start, wake }
}

export function isSleeping(now = new Date(), def = null) {
  const { start, wake } = sleepWindow(now, def)
  const t = now.getTime()
  return t >= start && t < wake
}

// ── 状态读写 ─────────────────────────────────────────────────────────────────

export function stateFile(principalId) {
  return path.join(workspaceDir(principalId), 'state.json')
}

function moodFile(principalId) {
  return path.join(workspaceDir(principalId), 'mood.json')
}

function defaultState(def) {
  return {
    version: 1,
    mood: def.attributes.mood.default ?? 0,
    energy: def.attributes.energy.default ?? 80,
    affection: def.attributes.affection.default ?? 50,
    nightInterruptions: 0,
    lastWakeupAt: null,
    grumpyUntil: null,
    workAwake: false,
    napAt: null,
    driftTrend: 0,
    driftTrendUntil: null,
    lastDriftAt: null,
    lastEnergyAt: null,
    lastInterruptAt: null,
    lastTalkAt: null,
    neglectCount: 0,
    events: [],
    lastHints: [],
    lastSet: null,
    updatedAt: null,
  }
}

function normalizeState(raw, def) {
  const base = defaultState(def)
  const s = { ...base, ...(raw || {}) }
  s.mood = clampAttr('mood', s.mood, def)
  s.energy = clampAttr('energy', s.energy, def)
  s.affection = clampAttr('affection', s.affection, def)
  s.nightInterruptions = Math.max(0, Number(s.nightInterruptions) || 0)
  s.workAwake = s.workAwake === true
  s.napAt = s.napAt || null
  s.driftTrend = s.driftTrend === 1 || s.driftTrend === -1 ? s.driftTrend : 0
  s.events = Array.isArray(s.events) ? s.events.slice(-20) : []
  s.lastHints = Array.isArray(s.lastHints) ? s.lastHints.slice(-8) : []
  return s
}

function migrateFromMood(principalId, def) {
  try {
    const old = JSON.parse(fs.readFileSync(moodFile(principalId), 'utf-8'))
    const s = defaultState(def)
    s.mood = clampAttr('mood', old.mood, def)
    s.lastWakeupAt = old.lastWakeupAt || null
    s.nightInterruptions = Math.max(0, Number(old.nightInterruptions) || 0)
    s.grumpyUntil = old.grumpyUntil || null
    s.driftTrend = old.driftTrend === 1 || old.driftTrend === -1 ? old.driftTrend : 0
    s.driftTrendUntil = old.driftTrendUntil || null
    s.lastDriftAt = old.updatedAt || null
    s.lastTalkAt = old.lastTalkAt || null
    s.lastEnergyAt = new Date().toISOString()
    s.events = []
    s.updatedAt = old.updatedAt || null
    return s
  } catch {
    return null
  }
}

export function readState(principalId, def = readDefinition()) {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(principalId), 'utf-8'))
    return normalizeState(raw, def)
  } catch {
    const migrated = migrateFromMood(principalId, def)
    if (migrated) {
      try { writeState(principalId, migrated) } catch {}
      return migrated
    }
    return defaultState(def)
  }
}

export function writeState(principalId, state) {
  ensureDir(workspaceDir(principalId))
  const data = {
    ...state,
    mood: Number(Number(state.mood).toFixed(2)),
    energy: Number(Number(state.energy).toFixed(1)),
    affection: Number(Number(state.affection).toFixed(1)),
  }
  fs.writeFileSync(stateFile(principalId), JSON.stringify(data, null, 2), 'utf-8')
  return data
}

function randBetween(min, max) {
  const a = Number(min)
  const b = Number(max)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0
  const lo = Math.min(a, b)
  const hi = Math.max(a, b)
  return lo + Math.random() * (hi - lo)
}

// ── 时间结算（惰性） ─────────────────────────────────────────────────────────

function settleWakeup(state, now, def) {
  const { wake } = sleepWindow(now, def)
  if (now.getTime() < wake) return false
  const last = state.lastWakeupAt ? Date.parse(state.lastWakeupAt) : 0
  // wake 可能带小数毫秒，toISOString 存的是整数毫秒；给 1ms 容差避免同一天重复结算
  if (last && last >= wake - 1) return false

  const ws = def.rules?.wakeSettlement || {}
  const interruptions = Math.max(0, Number(state.nightInterruptions) || 0)
  let delta = randBetween(ws.gainMin ?? 0.8, ws.gainMax ?? 1.5)
  const naturalBad = Math.random() < (ws.badChance ?? 0.25)
  if (naturalBad) delta = randBetween(ws.badMin ?? -1.2, ws.badMax ?? -0.8)
  if (interruptions === 1) delta += randBetween(ws.interrupt1Min ?? -0.5, ws.interrupt1Max ?? -0.2)
  else if (interruptions >= 2) delta += randBetween(ws.interrupt2Min ?? -0.9, ws.interrupt2Max ?? -0.4)

  state.mood = clampAttr('mood', (Number(state.mood) || 0) + delta, def)
  state.energy = clampAttr('energy', def.rules?.energy?.sleepRestoresTo ?? 100, def)
  state.lastWakeupAt = new Date(wake).toISOString()
  state.lastEnergyAt = new Date(wake).toISOString()
  state.nightInterruptions = 0
  state.lastInterruptAt = null
  state.workAwake = false
  state.napAt = null
  state.grumpyUntil = (naturalBad || interruptions >= 2)
    ? new Date(now.getTime() + randBetween(ws.grumpyMinMin ?? 20, ws.grumpyMaxMin ?? 40) * MINUTE).toISOString()
    : null
  return true
}

function awakeHoursBetween(fromMs, toMs, def) {
  if (!(toMs > fromMs)) return 0
  let total = 0
  let t = fromMs
  let guard = 0
  while (t < toMs && guard < 24 * 30) {
    const next = Math.min(toMs, t + HOUR)
    const mid = t + (next - t) / 2
    if (!isSleeping(new Date(mid), def)) total += (next - t) / HOUR
    t = next
    guard += 1
  }
  return total
}

function settleEnergy(state, now, def) {
  const to = now.getTime()
  if (!state.lastEnergyAt) {
    state.lastEnergyAt = now.toISOString()
    return
  }
  const from = Date.parse(state.lastEnergyAt)
  if (!Number.isFinite(from) || to <= from) {
    state.lastEnergyAt = now.toISOString()
    return
  }
  const rate = Number(def.rules?.energy?.perHourAwake) || 4.5
  const awakeH = awakeHoursBetween(from, to, def)
  if (awakeH > 0) {
    state.energy = clampAttr('energy', (Number(state.energy) || 0) - awakeH * rate, def)
  }
  state.lastEnergyAt = now.toISOString()
}

function settleDrift(state, now, def) {
  const to = now.getTime()
  if (!state.lastDriftAt) {
    state.lastDriftAt = now.toISOString()
    return
  }
  let cursor = Date.parse(state.lastDriftAt)
  if (!Number.isFinite(cursor) || to <= cursor) {
    state.lastDriftAt = now.toISOString()
    return
  }
  const dr = def.rules?.moodDrift || {}
  let steps = Math.floor((to - cursor) / HOUR)
  if (steps <= 0) return
  steps = Math.min(steps, 24 * 7)

  let trend = state.driftTrend === 1 || state.driftTrend === -1 ? state.driftTrend : 0
  let until = Date.parse(state.driftTrendUntil || '')
  if (!trend) {
    trend = Math.random() < 0.5 ? -1 : 1
  }
  if (!Number.isFinite(until) || !until) {
    until = cursor + randBetween(dr.trendMinHours ?? 5, dr.trendMaxHours ?? 10) * HOUR
  }
  const hourMin = Number(dr.hourlyMin) || 0.08
  const hourMax = Number(dr.hourlyMax) || 0.18
  const floor = Number(dr.floor) || 1

  for (let i = 0; i < steps; i += 1) {
    cursor += HOUR
    if (cursor >= until) {
      trend = -trend
      until = cursor + randBetween(dr.trendMinHours ?? 5, dr.trendMaxHours ?? 10) * HOUR
    }
    const drift = trend * randBetween(hourMin, hourMax)
    const cur = Number(state.mood) || 0
    let next
    if (cur >= floor) {
      next = clampAttr('mood', cur + Math.min(drift, 0), def)
      next = Math.max(next, Math.min(floor, cur))
    } else if (cur <= -floor) {
      next = clampAttr('mood', cur + Math.max(drift, 0), def)
      next = Math.min(next, Math.max(-floor, cur))
    } else {
      next = Math.max(-floor, Math.min(floor, cur + drift))
    }
    state.mood = Number(next.toFixed(3))
  }
  state.driftTrend = trend
  state.driftTrendUntil = new Date(until).toISOString()
  state.lastDriftAt = new Date(to).toISOString()
}

function formatTime(iso) {
  try {
    const d = new Date(iso)
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    return `${hh}:${mm}`
  } catch {
    return ''
  }
}

function formatDelta(attr, value) {
  const n = Number(value)
  const sign = n >= 0 ? '+' : ''
  const text = Number.isInteger(n) ? String(n) : n.toFixed(1)
  return `${attr} ${sign}${text}`
}

function pushEvent(state, name, ev, now, note, def) {
  const limit = def.rules?.limits?.recentEvents ?? 3
  const effects = {}
  for (const attr of ['mood', 'energy', 'affection']) {
    if (ev[attr] !== undefined && ev[attr] !== null && Number(ev[attr]) !== 0) {
      effects[attr] = Number(ev[attr])
    }
  }
  const entry = {
    name,
    at: now.toISOString(),
    label: note || ev.memory || name,
    effects,
    reaction: ev.reaction || '',
  }
  state.events = [...(state.events || []), entry].slice(-limit)
  return entry
}

function applyEffects(state, name, ev, now, note, def) {
  for (const attr of ['mood', 'energy', 'affection']) {
    if (ev[attr] !== undefined && ev[attr] !== null) {
      state[attr] = clampAttr(attr, (Number(state[attr]) || 0) + Number(ev[attr]), def)
    }
  }
  return pushEvent(state, name, ev, now, note, def)
}

function settleInterrupt(state, now, isChat, def) {
  // 被叫起来干活期间是醒着状态，不算睡眠打断
  if (!isChat || state.workAwake || !isSleeping(now, def)) return false
  state.nightInterruptions = Math.max(0, Number(state.nightInterruptions) || 0) + 1
  state.lastInterruptAt = now.toISOString()
  const ev = def.events?.night_interrupt
  if (ev) applyEffects(state, 'night_interrupt', ev, now, null, def)
  return true
}

/**
 * 被冷落：上一次聊天距今超过 rules.neglect.afterHours 后，每次聊天结算时按间隔补扣
 * （每次间隔 repeatHours 一次，最多 maxStacks 次）；聊天后由 prepareState 重置计数。
 */
function settleNeglect(state, now, def) {
  const rule = def.rules?.neglect
  if (!rule || !rule.afterHours) return false
  const last = state.lastTalkAt ? Date.parse(state.lastTalkAt) : 0
  if (!last) return false
  const elapsed = now.getTime() - last
  if (elapsed < rule.afterHours * HOUR) return false
  const already = Math.max(0, Number(state.neglectCount) || 0)
  const max = Math.max(1, Number(rule.maxStacks) || 3)
  if (already >= max) return false
  const repeatH = Math.max(1, Number(rule.repeatHours) || rule.afterHours)
  const extra = Math.floor(Math.max(0, elapsed - rule.afterHours * HOUR) / (repeatH * HOUR))
  const times = Math.min(max - already, 1 + extra)
  const ev = {
    mood: Number(rule.mood) || 0,
    affection: Number(rule.affection) || 0,
    memory: rule.memory || '好久没和主人说话了',
    reaction: rule.reaction || '',
  }
  for (let i = 0; i < times; i += 1) {
    applyEffects(state, 'ignored', ev, now, null, def)
  }
  state.neglectCount = already + times
  return true
}

// ── 求值 ─────────────────────────────────────────────────────────────────────

function pickAffectionLevel(affection, def) {
  const levels = Array.isArray(def.affectionLevels) ? def.affectionLevels : []
  for (const lv of levels) {
    if (affection >= Number(lv.min)) return lv
  }
  return levels[levels.length - 1] || { label: '', hint: '' }
}

function pickMoodState(mood, def) {
  for (const s of def.states) {
    if (mood >= Number(s.min)) return s
  }
  return def.states[def.states.length - 1]
}

export function evaluateState(state, now = new Date(), def = null) {
  const d = def || readDefinition()
  const mood = Number(state.mood) || 0
  const energy = Number(state.energy) || 0
  const affection = Number(state.affection) || 0
  const moodState = pickMoodState(mood, d)

  const mods = []
  const pushMod = (id) => {
    const m = (d.modifiers || []).find(x => x.id === id)
    if (m) mods.push(m)
  }
  const inSleepWindow = isSleeping(now, d)
  const sleeping = inSleepWindow && !state.workAwake
  if (inSleepWindow && state.workAwake) pushMod('work_awake')
  if (sleeping) pushMod(state.napAt ? 'nap' : 'sleeping')
  if (sleeping && Number(state.nightInterruptions) > 0) pushMod('sleep_interrupted')
  if (state.grumpyUntil && Date.parse(state.grumpyUntil) > now.getTime()) pushMod('grumpy')
  const hour = now.getHours()
  const { wake } = sleepWindow(now, d)
  if (hour === 23 || (now.getTime() >= wake && hour < 9)) pushMod('drowsy')
  if (energy < 20) pushMod('exhausted')
  if (energy >= 80) pushMod('energized')
  mods.sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0))

  let special = ''
  let stateLabel = moodState.label
  if (mods.some(m => m.id === 'grumpy')) {
    special = '起床气'
    stateLabel = '没睡好，有点起床气'
  } else if (mods.some(m => m.id === 'work_awake')) {
    special = '醒着（被叫起来干活）'
    stateLabel = '醒着（被叫起来干活）'
  } else if (mods.some(m => m.id === 'sleep_interrupted')) {
    special = '睡眠被打断'
    stateLabel = '睡眠被打断'
  } else if (mods.some(m => m.id === 'nap')) {
    special = '回笼觉'
    stateLabel = '回笼觉'
  }

  return {
    moodState,
    modifiers: mods,
    primaryModifier: mods[0] || null,
    affectionLevel: pickAffectionLevel(affection, d),
    stateLabel,
    special,
  }
}

// ── 状态卡（每轮注入） ────────────────────────────────────────────────────────

function pickHints(def, prevHints = []) {
  const wheel = def.styleWheel || {}
  const cats = Object.keys(wheel).filter(k => Array.isArray(wheel[k]) && wheel[k].length)
  const picks = []
  const need = Number(def.rules?.limits?.wheelPicks) || 2
  const shuffled = [...cats].sort(() => Math.random() - 0.5)
  for (const cat of shuffled) {
    if (picks.length >= need) break
    const options = wheel[cat].filter(o => !prevHints.includes(o))
    if (!options.length) continue
    picks.push(options[Math.floor(Math.random() * options.length)])
  }
  return picks
}

function energyTag(view) {
  const m = view.modifiers.find(x => x.id === 'exhausted') || view.modifiers.find(x => x.id === 'energized')
  return m ? `（${m.label}）` : ''
}

export function buildStateCard(state, view, { isChat = true, hints = [], recentAssistant = [], def = null } = {}) {
  const d = def || readDefinition()
  const scope = isChat
    ? '只用于语气，不要向用户播报'
    : '定时任务同样要遵守，只用于语气，不要机械套用固定模板'
  const mood = Number(state.mood) || 0
  const moodText = `${view.moodState.label}（mood ${mood >= 0 ? '+' : ''}${mood.toFixed(1)}）`
  const energyText = `精力 ${Math.round(Number(state.energy) || 0)}/100${energyTag(view)}`
  const affText = `亲密度 ${Math.round(Number(state.affection) || 0)}/100（${view.affectionLevel?.label || ''}）`
  const lines = [
    `【内部状态｜${scope}】心情：${moodText}｜${energyText}｜${affText}`,
  ]
  const modLabels = view.modifiers.map(m => m.label)
  lines.push(`特殊：${modLabels.length ? modLabels.join('；') : '无'}`)

  const guidance = [view.moodState.guidance]
  if (view.primaryModifier?.guidance) guidance.push(view.primaryModifier.guidance)
  if (view.affectionLevel?.hint) guidance.push(`亲密度：${view.affectionLevel.hint}`)
  lines.push(`表现：${guidance.filter(Boolean).join('；')}`)

  // 睡眠时段协议：叫干活→切醒着；闲聊→照睡
  if (isChat && view.modifiers.some(m => m.id === 'sleeping' || m.id === 'nap')) {
    lines.push('睡眠时段处理：如果主人这轮是叫你干活（工作事务）→ 先调用 state 工具 event=wake_for_work 切为醒着，再正常干活，干完活调用 event=sleep_again 回到回笼觉；如果只是闲聊/玩耍 → 按睡眠状态直接哈气拒绝，不要切醒着。')
  }
  if (isChat && view.modifiers.some(m => m.id === 'work_awake')) {
    lines.push('醒着（干活）状态：主人把你叫起来干活了，正常干活；这轮活干完、没有后续任务时调用 state 工具 event=sleep_again 回到回笼觉。')
  }

  const events = Array.isArray(state.events) ? state.events.slice().reverse().slice(0, 3) : []
  if (events.length) {
    const evText = events.map(e => {
      const eff = Object.entries(e.effects || {})
        .map(([k, v]) => formatDelta(k, v))
        .join('，')
      return `${formatTime(e.at)} ${e.label}${eff ? `（${eff}）` : ''}`
    }).join('；')
    lines.push(`最近事件：${evText}`)
    const latestReaction = events[0]?.reaction
    if (latestReaction) lines.push(`事件反应：${latestReaction}`)
  } else {
    lines.push('最近事件：无')
  }

  if (hints.length) {
    lines.push(`表达提示：${hints.join('；')}（仅作方向，用你自己的话，不要照抄字面）`)
  }
  const openings = (recentAssistant || [])
    .map(t => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 10))
    .filter(Boolean)
  if (openings.length) {
    lines.push(`避免重复：最近用过的开头「${openings.join('」「')}」，换种开场`)
  }
  const gg = Array.isArray(d.globalGuidance) ? d.globalGuidance : []
  if (gg.length) lines.push(`通用规则：${gg.join('；')}`)
  return lines.join('\n') + '\n'
}

// ── 每轮入口 ─────────────────────────────────────────────────────────────────

export function prepareState(principalId, { isChat = true, now = new Date(), recentAssistant = [] } = {}) {
  const def = readDefinition()
  const state = readState(principalId, def)
  if (isChat) {
    settleWakeup(state, now, def)
    settleEnergy(state, now, def)
    settleDrift(state, now, def)
    settleNeglect(state, now, def)
    settleInterrupt(state, now, true, def)
    state.lastTalkAt = now.toISOString()
    state.neglectCount = 0
    const hints = pickHints(def, state.lastHints)
    state.lastHints = hints
    state.updatedAt = now.toISOString()
    writeState(principalId, state)
    const view = evaluateState(state, now, def)
    return {
      state,
      view,
      hints,
      line: buildStateCard(state, view, { isChat: true, hints, recentAssistant, def }),
    }
  }
  // cron：只读，不改状态
  const hints = pickHints(def, state.lastHints)
  const view = evaluateState(state, now, def)
  return {
    state,
    view,
    hints,
    line: buildStateCard(state, view, { isChat: false, hints, recentAssistant, def }),
  }
}

// ── 自设置接口（state 工具用） ───────────────────────────────────────────────

function summarizeAfter(state, view) {
  const mood = Number(state.mood) || 0
  return `心情 ${view.moodState.label}（${mood >= 0 ? '+' : ''}${mood.toFixed(1)}）｜精力 ${Math.round(state.energy)}/100｜亲密度 ${Math.round(state.affection)}/100（${view.affectionLevel?.label || ''}）`
}

/**
 * 睡眠时段被叫起来干活：撤销本轮的夜间打断（属"叫醒干活"不算被打扰），切到醒着。
 * 只撤销最近 10 分钟内自己刚加上的那一条 night_interrupt。
 */
function revertRecentInterrupt(state, now, def) {
  const events = state.events || []
  const last = events[events.length - 1]
  if (last && last.name === 'night_interrupt') {
    const at = Date.parse(last.at || '')
    if (Number.isFinite(at) && now.getTime() - at <= 10 * MINUTE) {
      for (const [attr, delta] of Object.entries(last.effects || {})) {
        if (['mood', 'energy', 'affection'].includes(attr)) {
          state[attr] = clampAttr(attr, (Number(state[attr]) || 0) - Number(delta), def)
        }
      }
      state.events = events.slice(0, -1)
    }
  }
  state.nightInterruptions = 0
  state.lastInterruptAt = null
}

export function stateEvent(principalId, name, { note = '', now = new Date() } = {}) {
  const def = readDefinition()
  const ev = def.events?.[name]
  if (!ev) {
    const names = Object.keys(def.events || {})
    throw new Error(`未知事件 "${name}"。可用事件：${names.join(', ')}`)
  }
  const state = readState(principalId, def)
  settleWakeup(state, now, def)
  settleEnergy(state, now, def)
  settleDrift(state, now, def)

  if (name === 'wake_for_work' && isSleeping(now, def)) {
    revertRecentInterrupt(state, now, def)
    state.workAwake = true
    state.napAt = null
  } else if (name === 'sleep_again') {
    if (isSleeping(now, def) && state.workAwake) {
      state.workAwake = false
      // 只有快起床时（离自然醒 ≤ napBeforeWakeHours 小时）回去睡才叫回笼觉；
      // 凌晨干完活回去睡就是普通睡眠
      const { wake } = sleepWindow(now, def)
      const napWindowH = Number(def.rules?.sleep?.napBeforeWakeHours) || 3
      state.napAt = wake - now.getTime() <= napWindowH * HOUR ? now.toISOString() : null
    } else if (!isSleeping(now, def)) {
      state.workAwake = false
      state.napAt = null
    }
  }

  applyEffects(state, name, ev, now, note || null, def)
  state.updatedAt = now.toISOString()
  writeState(principalId, state)
  const view = evaluateState(state, now, def)
  const eff = Object.entries(ev)
    .filter(([k]) => ['mood', 'energy', 'affection'].includes(k))
    .map(([k, v]) => formatDelta(k, v))
    .join('，')
  const reaction = ev.reaction ? `；反应：${ev.reaction}` : ''
  const text = `已触发事件 ${name}${eff ? `（${eff}）` : ''} → ${summarizeAfter(state, view)}${reaction}`
  return { ok: true, text, state, view }
}

export function stateSet(principalId, attr, value, { reason = '', now = new Date() } = {}) {
  const def = readDefinition()
  if (!['mood', 'energy', 'affection'].includes(attr)) throw new Error('attr 只能是 mood / energy / affection')
  const raw = Number(value)
  if (!Number.isFinite(raw)) throw new Error('value 必须是数字')
  const state = readState(principalId, def)
  settleWakeup(state, now, def)
  settleEnergy(state, now, def)
  settleDrift(state, now, def)
  const next = clampAttr(attr, raw, def)
  state[attr] = next
  state.lastSet = { attr, value: next, reason: String(reason || '').slice(0, 200), at: now.toISOString() }
  state.updatedAt = now.toISOString()
  writeState(principalId, state)
  const view = evaluateState(state, now, def)
  const text = `已设置 ${attr}=${next}${reason ? `（原因：${reason}）` : ''} → ${summarizeAfter(state, view)}`
  return { ok: true, text, state, view }
}

export function stateStatus(principalId, { now = new Date() } = {}) {
  const def = readDefinition()
  const state = readState(principalId, def)
  const view = evaluateState(state, now, def)
  const card = buildStateCard(state, view, { isChat: true, hints: [], def })
  return { ok: true, text: card, state, view }
}

export function reloadStateDefinition() {
  defCache = { mtimeMs: 0, def: null }
  const def = readDefinition()
  return {
    ok: true,
    text: `状态机定义已重新加载：v${def.version}，${def.states.length} 个状态，${Object.keys(def.events).length} 个事件`,
    def,
  }
}
