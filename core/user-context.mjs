/**
 * 主人状态（user-context）。
 *
 * 把「主人在哪、在做什么、能不能打扰」记在一个小文件里，供日程提醒、
 * 主动联系和每轮对话上下文参考。
 *
 * 文件：userdata/<principalId>/user-context.json
 * {
 *   updatedAt,
 *   location: { city, district, address, lat, lon, accuracyM, source, at },
 *   activity: { key, text, source, at, until, note },
 *   note
 * }
 *
 * 写入来源：
 *   - 定位工具结果（android / windows / ip）→ 立即落盘，能反查就异步补地名
 *   - 主人聊天里说的（source=user）→ 模型调 user_context 工具写
 *   - 定时探测（source=probe）→ 模型判断后写
 * 读的时候再按时间惰性推导 activity / availability / 当前日程，不额外定时改文件。
 */

import fs from 'fs'
import path from 'path'
import { principalDir, ensureDir, USERDATA_DIR } from './paths.mjs'
import { readSchedules } from './schedule-store.mjs'

// 位置超过 2 小时视作过期（仍展示，但标注过期）
const LOCATION_STALE_MS = 2 * 3600_000
// 没有 until 的活动记录，3 小时内有效
const ACTIVITY_FRESH_MS = 3 * 3600_000

export const ACTIVITY_TEXT = {
  working: '上班',
  commuting: '通勤',
  eating: '吃饭',
  resting: '休息',
  leisure: '休闲',
  sleeping: '睡觉',
  busy: '忙（面试/考试/开会）',
  out: '外出办事',
  unknown: '未知',
}

export const ACTIVITY_KEYS = Object.keys(ACTIVITY_TEXT)

// 作息表默认值（可在 user-context.json 的 routine 里覆盖，或通过 user_context 工具改）。
// mode: work=工作日上班作息；free=休假/空档（工作日不再默认上班，白天按空闲处理）。
export const DEFAULT_ROUTINE = {
  mode: 'work',
  sleepStart: '23:30',
  sleepEnd: '07:00',
  workStart: '09:30',
  workEnd: '19:00',
  lunchStart: '12:00',
  lunchEnd: '14:00',
}

const ROUTINE_TIME_KEYS = ['sleepStart', 'sleepEnd', 'workStart', 'workEnd', 'lunchStart', 'lunchEnd']

function normalizeHm(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim())
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return null
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
}

function hmToMinutes(hm, fallback) {
  const s = normalizeHm(hm) || fallback
  const [h, m] = String(s).split(':').map(Number)
  return h * 60 + m
}

/** 把任意输入规整成完整作息配置：非法字段回退默认值。 */
export function normalizeRoutine(input) {
  const r = { ...DEFAULT_ROUTINE }
  if (input && typeof input === 'object') {
    if (input.mode === 'work' || input.mode === 'free') r.mode = input.mode
    for (const k of ROUTINE_TIME_KEYS) {
      const hm = normalizeHm(input[k])
      if (hm) r[k] = hm
    }
  }
  return r
}

// 日程标题命中这些词 → 正在做的事不便打扰（dnd）
const BUSY_SCHEDULE_RE = /面试|笔试|考试|答辩|开会|会议|签约|体检|汇报|培训|约谈/

const SOURCE_TEXT = {
  user: '主人说的',
  schedule: '日程',
  routine: '作息推算',
  probe: '定时探测',
  android: '手机定位',
  windows: '电脑定位',
  ip: 'IP 归属地',
  unknown: '未知',
}

const AVAIL_TEXT = {
  free: '可打扰',
  busy: '忙',
  dnd: '别打扰',
}

export function userContextFile(principalId) {
  return path.join(principalDir(principalId), 'user-context.json')
}

function emptyContext() {
  return { updatedAt: null, location: null, activity: null, note: '', routine: normalizeRoutine(null) }
}

export function readUserContext(principalId) {
  try {
    const raw = JSON.parse(fs.readFileSync(userContextFile(principalId), 'utf-8'))
    if (!raw || typeof raw !== 'object') return emptyContext()
    return {
      updatedAt: raw.updatedAt || null,
      location: raw.location && typeof raw.location === 'object' ? raw.location : null,
      activity: raw.activity && typeof raw.activity === 'object' ? raw.activity : null,
      note: typeof raw.note === 'string' ? raw.note : '',
      routine: normalizeRoutine(raw.routine),
    }
  } catch {
    return emptyContext()
  }
}

export function writeUserContext(principalId, ctx) {
  ensureDir(principalDir(principalId))
  fs.writeFileSync(userContextFile(principalId), JSON.stringify(ctx, null, 2), 'utf-8')
}

function pruneUndefined(obj) {
  const out = {}
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) out[k] = v
  }
  return out
}

/**
 * 合并更新。patch 形状：
 *   { location: {...}, activity: {...}, note: '...' }
 * activity/location 的 at 自动补当前时间（除非显式传入）。
 */
export function updateUserContext(principalId, patch = {}, { now = new Date() } = {}) {
  const ctx = readUserContext(principalId)
  const iso = now.toISOString()

  if (patch.location && typeof patch.location === 'object') {
    ctx.location = { ...(ctx.location || {}), ...pruneUndefined(patch.location), at: patch.location.at || iso }
  }
  if (patch.activity && typeof patch.activity === 'object') {
    const next = { ...(ctx.activity || {}), ...pruneUndefined(patch.activity), at: patch.activity.at || iso }
    if (!next.key) next.key = 'unknown'
    if (!next.text) next.text = ACTIVITY_TEXT[next.key] || ''
    ctx.activity = next
  }
  if (patch.note !== undefined) ctx.note = String(patch.note ?? '').slice(0, 500)
  if (patch.routine && typeof patch.routine === 'object') {
    ctx.routine = normalizeRoutine({ ...(ctx.routine || {}), ...patch.routine })
  }

  ctx.updatedAt = iso
  writeUserContext(principalId, ctx)
  return ctx
}

function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000
  const toRad = (d) => (d * Math.PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLon = toRad(lon2 - lon1)
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(a))
}

/**
 * 记录一次定位结果。
 * input: { lat, lon, accuracyM?, city?, district?, address?, source }
 */
export function recordLocation(principalId, input = {}, { now = new Date(), regeo = true } = {}) {
  const loc = {}
  if (Number.isFinite(input.lat)) loc.lat = input.lat
  if (Number.isFinite(input.lon)) loc.lon = input.lon
  if (input.accuracyM !== undefined && input.accuracyM !== null) loc.accuracyM = input.accuracyM
  if (input.city) loc.city = input.city
  if (input.district) loc.district = input.district
  if (input.address) loc.address = input.address
  if (!loc.city && loc.lat === undefined) return null
  loc.source = input.source || 'unknown'

  const prev = readUserContext(principalId).location
  // 位置大幅移动（>2km）且这次没带地名 → 清掉旧地名，免得拿旧城市骗人
  if (prev && Number.isFinite(prev.lat) && Number.isFinite(loc.lat) && !loc.city) {
    const moved = haversineM(prev.lat, prev.lon, loc.lat, loc.lon)
    if (moved > 2000) {
      loc.city = ''
      loc.district = ''
      loc.address = ''
    }
  }

  const ctx = updateUserContext(principalId, { location: loc }, { now })

  if (regeo && loc.lat !== undefined && !loc.city) {
    // 异步补地名（高德 regeo），不阻塞调用方；没配 key 就静默放弃
    resolveAmapRegeo(principalId, loc.lat, loc.lon)
      .then((name) => {
        if (name) updateUserContext(principalId, { location: { ...name, at: new Date().toISOString() } })
      })
      .catch(() => {})
  }
  return ctx.location
}

/** 解析 android_location 返回的文本：`lat=41.786593 lon=123.391676 acc=53m src=network age=5s` */
export function parseAndroidLocationText(text) {
  if (!text) return null
  const m = /lat=(-?[\d.]+)\s+lon=(-?[\d.]+)/.exec(String(text))
  if (!m) return null
  const acc = /acc=([\d.]+)m/.exec(String(text))
  return {
    lat: Number(m[1]),
    lon: Number(m[2]),
    accuracyM: acc ? Math.round(Number(acc[1])) : null,
  }
}

/** 记录 android_location 的工具文本结果（bridge 内部通道调用）。 */
export function recordAndroidLocation(principalId, text, opts = {}) {
  const parsed = parseAndroidLocationText(text)
  if (!parsed) return null
  return recordLocation(principalId, { ...parsed, source: 'android' }, opts)
}

/** 用主人自己配的高德 Web 服务 Key 反查城市/区/地标；没有 key 或失败返回 null。 */
export async function resolveAmapRegeo(principalId, lat, lon) {
  try {
    const cfgFile = path.join(USERDATA_DIR, 'tools', principalId, 'amap', 'config.json')
    const legacyFile = path.join(USERDATA_DIR, 'tools', principalId, 'amap-config.json')
    let key = ''
    for (const file of [cfgFile, legacyFile]) {
      try {
        const cfg = JSON.parse(fs.readFileSync(file, 'utf-8'))
        if (cfg?.key) { key = cfg.key; break }
      } catch {}
    }
    if (!key) return null
    const url = `https://restapi.amap.com/v3/geocode/regeo?location=${encodeURIComponent(`${lon},${lat}`)}&key=${encodeURIComponent(key)}&extensions=base`
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
    const data = await res.json()
    if (data.status !== '1' || !data.regeocode) return null
    const ac = data.regeocode.addressComponent || {}
    const city = Array.isArray(ac.city) ? (ac.province || '') : (ac.city || ac.province || '')
    const district = ac.district || ''
    const address = data.regeocode.formatted_address || ''
    if (!city && !district && !address) return null
    return { city: String(city), district: String(district), address: String(address) }
  } catch {
    return null
  }
}

/** 按作息表推算此刻的默认活动（工作日/周末；mode=free 时工作日不再默认上班）。 */
export function routineFor(now = new Date(), routineInput = null) {
  const r = normalizeRoutine(routineInput)
  const mins = now.getHours() * 60 + now.getMinutes()
  const weekend = now.getDay() === 0 || now.getDay() === 6
  const sleepStart = hmToMinutes(r.sleepStart, DEFAULT_ROUTINE.sleepStart)
  const sleepEnd = hmToMinutes(r.sleepEnd, DEFAULT_ROUTINE.sleepEnd)
  const asleep = sleepStart > sleepEnd
    ? (mins >= sleepStart || mins < sleepEnd)
    : (mins >= sleepStart && mins < sleepEnd)
  if (asleep) return { key: 'sleeping', text: '睡觉' }
  if (weekend) return { key: 'leisure', text: '周末休闲' }
  const workStart = hmToMinutes(r.workStart, DEFAULT_ROUTINE.workStart)
  if (r.mode === 'free') {
    if (mins < workStart) return { key: 'resting', text: '起床/早餐' }
    if (mins < sleepStart) return { key: 'leisure', text: '休假' }
    return { key: 'leisure', text: '睡前' }
  }
  const lunchStart = hmToMinutes(r.lunchStart, DEFAULT_ROUTINE.lunchStart)
  const lunchEnd = hmToMinutes(r.lunchEnd, DEFAULT_ROUTINE.lunchEnd)
  const workEnd = hmToMinutes(r.workEnd, DEFAULT_ROUTINE.workEnd)
  if (mins < workStart) return { key: 'resting', text: '起床/早餐' }
  if (mins < lunchStart) return { key: 'working', text: '上班' }
  if (mins < lunchEnd) return { key: 'eating', text: '午饭/午休' }
  if (mins < workEnd) return { key: 'working', text: '上班' }
  if (mins < 23 * 60) return { key: 'leisure', text: '下班放松' }
  return { key: 'leisure', text: '睡前' }
}

function scheduleStartMs(s) {
  return Date.parse(s?.startAt)
}

/**
 * 惰性推导主人此刻状态：
 *  - activity：新鲜的活动记录（source=user/probe）> 正在进行的日程 > 作息兜底
 *  - availability：睡觉/正在进行面试类日程 → dnd；上班/忙 → busy；其余 free
 *  - currentSchedule：startAt 起 60 分钟内视作正在进行
 *  - upcoming：未来 2 小时内的 pending 日程（最多 3 条）
 */
export function deriveUserContext(principalId, { now = new Date() } = {}) {
  const ctx = readUserContext(principalId)
  const nowMs = now.getTime()
  const routine = routineFor(now, ctx.routine)

  let schedules = []
  try { schedules = readSchedules(principalId) } catch {}
  const pending = (schedules || []).filter(s => s.status === 'pending')
  const ongoing = (s) => {
    const start = scheduleStartMs(s)
    if (!Number.isFinite(start)) return false
    const durationMin = Number(s.estimatedMinutes) || Number(s.durationMinutes) || 60
    const end = start + durationMin * 60_000
    return nowMs >= start && nowMs < end
  }
  const currentSchedule = pending.find(ongoing) || null
  const upcoming = pending
    .filter(s => {
      const t = scheduleStartMs(s)
      return Number.isFinite(t) && t > nowMs && t <= nowMs + 2 * 3600_000
    })
    .sort((a, b) => scheduleStartMs(a) - scheduleStartMs(b))
    .slice(0, 3)

  let activity = null
  const a = ctx.activity
  if (a && a.key) {
    const at = Date.parse(a.at || '')
    const until = a.until ? Date.parse(a.until) : NaN
    const fresh = Number.isFinite(until)
      ? until > nowMs
      : (Number.isFinite(at) && nowMs - at < ACTIVITY_FRESH_MS)
    if (fresh) activity = { ...a, source: a.source || 'user' }
  }
  if (!activity && currentSchedule) {
    activity = { key: 'busy', text: currentSchedule.title, source: 'schedule', at: currentSchedule.startAt }
  }
  if (!activity) activity = { ...routine, source: 'routine' }

  let availability = 'free'
  if (activity.key === 'sleeping') availability = 'dnd'
  else if (currentSchedule && BUSY_SCHEDULE_RE.test(String(currentSchedule.title || ''))) availability = 'dnd'
  else if (activity.key === 'working' || activity.key === 'busy') availability = 'busy'

  const loc = ctx.location
  let location = null
  if (loc && (Number.isFinite(loc.lat) || loc.city)) {
    const at = Date.parse(loc.at || '')
    const ageMin = Number.isFinite(at) ? Math.max(0, Math.round((nowMs - at) / 60_000)) : null
    location = {
      ...loc,
      ageMin,
      stale: ageMin === null || ageMin * 60_000 > LOCATION_STALE_MS,
    }
  }

  return {
    location,
    activity,
    availability,
    currentSchedule,
    upcoming,
    routine,
    note: ctx.note || '',
  }
}

function formatAge(min) {
  if (min === null || min === undefined) return ''
  if (min < 1) return '刚刚'
  if (min < 60) return `${min}分钟前`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h}小时前`
  return `${Math.floor(h / 24)}天前`
}

function hmOf(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * 一行可读的主人状态（给 prompt 用）。
 * 例：`【主人状态】位置 北京市·昌平区（20分钟前）｜活动 上班（作息推算）｜可打扰 忙｜接下来：12:00 午饭`
 */
export function formatUserContextLine(principalId, { now = new Date() } = {}) {
  try {
    const d = deriveUserContext(principalId, { now })
    const parts = []

    const loc = d.location
    if (loc) {
      const name = [loc.city, loc.district].filter(Boolean).join('·')
        || (Number.isFinite(loc.lat) ? `${loc.lat.toFixed(2)},${loc.lon.toFixed(2)}` : '未知')
      const age = loc.ageMin !== null && loc.ageMin !== undefined ? `（${formatAge(loc.ageMin)}）` : ''
      parts.push(`位置 ${name}${age}`)
    } else {
      parts.push('位置 未知')
    }

    const src = SOURCE_TEXT[d.activity?.source] || d.activity?.source || ''
    parts.push(`活动 ${d.activity?.text || '未知'}${src ? `（${src}）` : ''}`)
    parts.push(`可打扰 ${AVAIL_TEXT[d.availability] || d.availability}`)
    if (d.currentSchedule) parts.push(`当前日程「${d.currentSchedule.title}」`)
    if (d.upcoming.length) {
      parts.push(`接下来：${d.upcoming.map(s => `${hmOf(s.startAt)} ${s.title}`).join('、')}`)
    }
    if (d.note) parts.push(`备注：${d.note}`)
    return `【主人状态】${parts.join('｜')}\n`
  } catch {
    return ''
  }
}
