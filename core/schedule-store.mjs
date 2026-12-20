/**
 * 每个用户的日程存储。
 *
 * 文件：userdata/<principalId>/schedules.json
 * 结构：
 *   {
 *     id, title, notes,
 *     startAt,              ISO 时间
 *     remindBeforeMinutes,  提前多少分钟提醒（0-10080）
 *     reminderSentAt,       已提醒时间；null 表示待提醒
 *     status,               pending 待完成 / unconfirmed 未确定 / done 已完成 / cancelled 已取消
 *     doneAt, outcome, priority,
 *     estimatedMinutes,     预计需要多少分钟（模型按内容估；估不出兜底 60）
 *     expectedDoneAt,       预计完成时间（到点开始确认询问）
 *     confirmCount,         已询问次数（上限 3 次）
 *     confirmSkipCount,     连续跳过次数（到点确认时已知还没完成 → 跳过不发问；上限 3 次）
 *     lastConfirmAt,        最近一次询问时间
 *     nextConfirmAt,        下次询问/超时检查时间
 *     confirmSource,        '' | 'user' | 'timeout' | 'auto' | 'not-done' | 'skipped' | 'legacy'
 *     confirmStoppedAt,     停止继续询问的时间（次数用尽 / 连续跳过 / 旧版遗留）
 *     autoComplete,         固定时间窗日程：true 时到 expectedDoneAt 自动完成，不询问
 *     createdAt, updatedAt
 *   }
 *
 * 状态流转：
 *   pending → (到 expectedDoneAt 询问) → unconfirmed → 用户确认 → done（confirmSource=user）
 *   到点确认时已经知道还没完成（主人说过还没做/改到某时做，或备注进度没做完）→
 *   不发询问、不计询问次数，顺延到次日 10:00 再看；连续跳过 3 次 → 停止询问（confirmSource=skipped）
 *   unconfirmed 按 4h / 12h 间隔再问；第 3 次后 24h 仍无回复 → done（confirmSource=timeout，视为完成）
 *   固定时间窗（autoComplete=true）→ 到 expectedDoneAt 直接 done（confirmSource=auto，不询问）
 *   用户明确说没做且次数用尽 → 停在 unconfirmed 且停止询问（confirmSource=not-done）
 *   非固定时间窗的日程：模型自己猜测完成不算数，只有用户确认（或上述超时规则）才标 done。
 *
 * 这里只放「活着的日程」（提醒/确认任务只看这里）；终态日程在上下文压缩时
 * 由 core/schedule-memory.mjs 移进长期记忆「日程」区（超限再进日程历史）。
 * 日程只属于当前 principal；工具没有跨用户参数。
 */

import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { schedulesFile, ensureDir } from './paths.mjs'
import { ensureUser } from './user-store.mjs'
import {
  applyScheduleReminder,
  removeScheduleReminderTask,
  applyScheduleConfirm,
  removeScheduleConfirmTask,
  computeFirstConfirmAtMs,
  computeNextConfirmAtMs,
  computeSkippedConfirmAtMs,
  MAX_CONFIRM_ASKS,
  MAX_CONFIRM_SKIPS,
  DEFAULT_ESTIMATED_MINUTES,
} from './schedule-cron.mjs'

const MAX_REMIND_MINUTES = 7 * 24 * 60
const MAX_ESTIMATE_MINUTES = 30 * 24 * 60
const STATUSES = new Set(['pending', 'unconfirmed', 'done', 'cancelled'])
const PRIORITIES = new Set(['low', 'normal', 'high'])

/** 兼容旧数据：缺 status 的按 pending；补齐常用标记。 */
function normalizeSchedule(item) {
  const est = Number(item.estimatedMinutes)
  const confirmCount = Number(item.confirmCount)
  const confirmSkipCount = Number(item.confirmSkipCount)
  return {
    ...item,
    status: STATUSES.has(item.status) ? item.status : 'pending',
    doneAt: item.doneAt || null,
    outcome: typeof item.outcome === 'string' ? item.outcome : '',
    priority: PRIORITIES.has(item.priority) ? item.priority : 'normal',
    source: typeof item.source === 'string' ? item.source : 'manual',
    estimatedMinutes: Number.isFinite(est) && est > 0 ? est : null,
    expectedDoneAt: item.expectedDoneAt || null,
    confirmCount: Number.isInteger(confirmCount) && confirmCount > 0 ? confirmCount : 0,
    confirmSkipCount: Number.isInteger(confirmSkipCount) && confirmSkipCount > 0 ? confirmSkipCount : 0,
    lastConfirmAt: item.lastConfirmAt || null,
    nextConfirmAt: item.nextConfirmAt || null,
    confirmSource: typeof item.confirmSource === 'string' ? item.confirmSource : '',
    confirmStoppedAt: item.confirmStoppedAt || null,
    autoComplete: !!item.autoComplete,
  }
}

function normalizeStatus(value) {
  const status = String(value || '').trim()
  if (!STATUSES.has(status)) throw new Error('status 只能是 pending / unconfirmed / done / cancelled')
  return status
}

function normalizePriority(value) {
  if (value === undefined || value === null || value === '') return 'normal'
  const priority = String(value).trim()
  if (!PRIORITIES.has(priority)) throw new Error('priority 只能是 low / normal / high')
  return priority
}

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback
  return JSON.parse(fs.readFileSync(file, 'utf-8'))
}

function writeJson(file, value) {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf-8')
}

function parseStartAt(value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new Error('startAt 不是有效时间；请使用 YYYY-MM-DD HH:mm 或 ISO 8601')
  }
  return date.toISOString()
}

function parseExpectedDoneAt(value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new Error('expectedDoneAt 不是有效时间；请使用 YYYY-MM-DD HH:mm 或 ISO 8601')
  }
  return date.toISOString()
}

function normalizeEstimatedMinutes(value) {
  if (value === undefined || value === null || value === '') return null
  const minutes = Number(value)
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_ESTIMATE_MINUTES) {
    throw new Error(`预计耗时必须是 1-${MAX_ESTIMATE_MINUTES} 的整数分钟`)
  }
  return minutes
}

function normalizeRemindBefore(value) {
  if (value === undefined || value === null || value === '') return 0
  const minutes = Number(value)
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_REMIND_MINUTES) {
    throw new Error(`提前提醒必须是 0-${MAX_REMIND_MINUTES} 的整数分钟`)
  }
  return minutes
}

function normalizeTitle(value) {
  const title = String(value ?? '').trim()
  if (!title) throw new Error('title 不能为空')
  return title
}

function normalizeNotes(value) {
  return String(value ?? '').trim()
}

/** 由 startAt + 预计耗时/兜底估算出 expectedDoneAt；保证不早于 startAt。 */
function defaultExpectedDoneAt(startAt, estimatedMinutes) {
  const est = estimatedMinutes || DEFAULT_ESTIMATED_MINUTES
  return {
    expectedDoneAt: new Date(Date.parse(startAt) + est * 60_000).toISOString(),
    estimatedMinutes: est,
  }
}

export function readSchedules(principalId) {
  ensureUser(principalId)
  return readJson(schedulesFile(principalId), [])
    .map(normalizeSchedule)
    .sort((a, b) => new Date(a.startAt) - new Date(b.startAt))
}

export function writeSchedules(principalId, schedules) {
  ensureUser(principalId)
  writeJson(schedulesFile(principalId), schedules)
}

export function listSchedules(principalId, {
  includePast = false,
  includeDone = false,
  includeCancelled = false,
} = {}) {
  const now = Date.now()
  return readSchedules(principalId).filter(item => {
    if (item.status === 'done' && !includeDone) return false
    if (item.status === 'cancelled' && !includeCancelled) return false
    // 停止询问的未确定（含旧版遗留）视为终态，默认不列出
    if (item.status === 'unconfirmed' && item.confirmStoppedAt && !includeDone) return false
    if (includePast) return true
    return new Date(item.startAt).getTime() >= now
  })
}

/**
 * 一次性迁移旧版日程（没有 expectedDoneAt 字段的）：
 *   - 已经过去的 pending → 未确定（confirmSource=legacy，停止询问，待压缩归档）
 *   - 还没到的 pending → 用兜底 1 小时补上预计完成时间，进入确认闭环
 * 幂等；启动对账时调用。
 */
export function migrateLegacySchedules(principalId, now = Date.now()) {
  ensureUser(principalId)
  const file = schedulesFile(principalId)
  const raw = readJson(file, [])
  if (!Array.isArray(raw) || !raw.length) return false
  const nowIso = new Date(now).toISOString()
  let changed = false
  for (const item of raw) {
    const status = STATUSES.has(item.status) ? item.status : 'pending'
    if (status !== 'pending') continue
    if (item.expectedDoneAt) continue
    const start = Date.parse(item.startAt)
    if (!Number.isFinite(start)) continue
    if (start < now) {
      item.status = 'unconfirmed'
      item.confirmSource = 'legacy'
      item.confirmStoppedAt = nowIso
      item.nextConfirmAt = null
      if (!item.outcome) item.outcome = '旧版日程，未确认（自动归档）'
    } else {
      const timing = defaultExpectedDoneAt(new Date(start).toISOString(), normalizeEstimatedMinutes(item.estimatedMinutes))
      item.estimatedMinutes = timing.estimatedMinutes
      item.expectedDoneAt = timing.expectedDoneAt
      item.confirmCount = 0
      item.confirmSkipCount = 0
      item.lastConfirmAt = null
      item.confirmSource = ''
      item.confirmStoppedAt = null
      const firstAt = computeFirstConfirmAtMs({ ...item, startAt: new Date(start).toISOString() })
      item.nextConfirmAt = firstAt ? new Date(firstAt).toISOString() : null
    }
    changed = true
  }
  if (changed) writeJson(file, raw)
  return changed
}

export function addSchedule(principalId, input) {
  const now = new Date().toISOString()
  const startAt = parseStartAt(input.startAt)
  let estimatedMinutes = normalizeEstimatedMinutes(input.estimatedMinutes)
  let expectedDoneAt
  if (input.expectedDoneAt !== undefined && input.expectedDoneAt !== null && input.expectedDoneAt !== '') {
    expectedDoneAt = parseExpectedDoneAt(input.expectedDoneAt)
    if (Date.parse(expectedDoneAt) < Date.parse(startAt)) {
      const fallback = defaultExpectedDoneAt(startAt, estimatedMinutes)
      expectedDoneAt = fallback.expectedDoneAt
      estimatedMinutes = fallback.estimatedMinutes
    } else if (!estimatedMinutes) {
      estimatedMinutes = Math.max(1, Math.round((Date.parse(expectedDoneAt) - Date.parse(startAt)) / 60_000))
    }
  } else {
    const fallback = defaultExpectedDoneAt(startAt, estimatedMinutes)
    expectedDoneAt = fallback.expectedDoneAt
    estimatedMinutes = fallback.estimatedMinutes
  }

  const schedule = {
    id: randomUUID(),
    title: normalizeTitle(input.title),
    notes: normalizeNotes(input.notes),
    startAt,
    remindBeforeMinutes: normalizeRemindBefore(input.remindBeforeMinutes),
    reminderSentAt: null,
    // 完成状态先留在日程本身，压缩时再归档进长期记忆
    status: 'pending',
    doneAt: null,
    outcome: '',
    priority: normalizePriority(input.priority),
    source: String(input.source || 'manual').slice(0, 40),
    estimatedMinutes,
    expectedDoneAt,
    confirmCount: 0,
    confirmSkipCount: 0,
    lastConfirmAt: null,
    nextConfirmAt: null,
    confirmSource: '',
    confirmStoppedAt: null,
    autoComplete: !!input.autoComplete,
    createdAt: now,
    updatedAt: now,
  }
  const firstAt = computeFirstConfirmAtMs(schedule)
  schedule.nextConfirmAt = firstAt ? new Date(firstAt).toISOString() : null

  const schedules = readSchedules(principalId)
  schedules.push(schedule)
  writeSchedules(principalId, schedules)
  // 日程调用定时任务：在 crons.json 里登记提醒任务 + 完成确认任务（失败不影响日程本身）
  try { applyScheduleReminder(principalId, schedule) } catch (err) { console.error('[schedule] 登记提醒任务失败:', err?.message || err) }
  try { applyScheduleConfirm(principalId, schedule) } catch (err) { console.error('[schedule] 登记确认任务失败:', err?.message || err) }
  return schedule
}

export function updateSchedule(principalId, id, updates) {
  const schedules = readSchedules(principalId)
  const schedule = schedules.find(item => item.id === id)
  if (!schedule) throw new Error(`找不到日程：${id}`)

  const nowIso = new Date().toISOString()
  const prevStatus = schedule.status

  if (updates.title !== undefined) schedule.title = normalizeTitle(updates.title)
  if (updates.notes !== undefined) schedule.notes = normalizeNotes(updates.notes)

  let startChanged = false
  if (updates.startAt !== undefined) {
    const nextStart = parseStartAt(updates.startAt)
    if (nextStart !== schedule.startAt) startChanged = true
    schedule.startAt = nextStart
    schedule.reminderSentAt = null
  }
  if (updates.remindBeforeMinutes !== undefined) {
    schedule.remindBeforeMinutes = normalizeRemindBefore(updates.remindBeforeMinutes)
    schedule.reminderSentAt = null
  }

  let timingChanged = startChanged
  if (updates.estimatedMinutes !== undefined || updates.expectedDoneAt !== undefined) timingChanged = true
  if (updates.autoComplete !== undefined && !!updates.autoComplete !== !!schedule.autoComplete) {
    schedule.autoComplete = !!updates.autoComplete
    timingChanged = true
  }
  if (timingChanged) {
    let est = updates.estimatedMinutes !== undefined
      ? normalizeEstimatedMinutes(updates.estimatedMinutes)
      : schedule.estimatedMinutes
    let expected = schedule.expectedDoneAt
    if (updates.expectedDoneAt !== undefined && updates.expectedDoneAt !== null && updates.expectedDoneAt !== '') {
      expected = parseExpectedDoneAt(updates.expectedDoneAt)
      if (updates.estimatedMinutes === undefined) {
        const delta = Date.parse(expected) - Date.parse(schedule.startAt)
        if (delta > 0) est = Math.max(1, Math.round(delta / 60_000))
      }
    } else {
      const fallback = defaultExpectedDoneAt(schedule.startAt, est)
      expected = fallback.expectedDoneAt
      est = fallback.estimatedMinutes
    }
    if (Date.parse(expected) < Date.parse(schedule.startAt)) {
      const fallback = defaultExpectedDoneAt(schedule.startAt, est)
      expected = fallback.expectedDoneAt
      est = fallback.estimatedMinutes
    }
    schedule.estimatedMinutes = est
    schedule.expectedDoneAt = expected
  }

  const reply = updates.confirmReply !== undefined ? String(updates.confirmReply || '').trim() : ''
  if (reply && !['done', 'not_done'].includes(reply)) {
    throw new Error("confirmReply 只能是 done 或 not_done")
  }

  if (reply === 'done') {
    schedule.status = 'done'
    schedule.doneAt = nowIso
    schedule.confirmSource = 'user'
    schedule.nextConfirmAt = null
    schedule.confirmStoppedAt = null
  } else if (reply === 'not_done') {
    if (['pending', 'unconfirmed'].includes(schedule.status)
      && (Number(schedule.confirmCount) || 0) >= MAX_CONFIRM_ASKS) {
      // 已经问满上限，主人明确说没做：停止再问，保持未确定（不按超时视为完成）
      schedule.status = 'unconfirmed'
      schedule.confirmSource = 'not-done'
      schedule.confirmStoppedAt = nowIso
      schedule.nextConfirmAt = null
    }
    // 次数未到上限：确认链继续按既有间隔走
  } else if (updates.status !== undefined) {
    const status = normalizeStatus(updates.status)
    schedule.status = status
    if (status === 'pending') {
      schedule.doneAt = null
      if (prevStatus !== 'pending') {
        schedule.confirmCount = 0
        schedule.confirmSkipCount = 0
        schedule.lastConfirmAt = null
        schedule.confirmSource = ''
        schedule.confirmStoppedAt = null
        schedule.nextConfirmAt = null
      }
    } else if (status === 'done') {
      schedule.doneAt = nowIso
      schedule.confirmSource = schedule.confirmSource === 'timeout' ? 'timeout' : 'user'
      schedule.nextConfirmAt = null
      schedule.confirmStoppedAt = null
    } else if (status === 'cancelled') {
      schedule.doneAt = nowIso
      schedule.nextConfirmAt = null
    }
  }

  if (updates.outcome !== undefined) schedule.outcome = String(updates.outcome || '').trim().slice(0, 500)
  if (updates.priority !== undefined) schedule.priority = normalizePriority(updates.priority)

  // 改了开始时间或预计完成时间 → 重新从新的预计完成时间开始确认链
  if (timingChanged && ['pending', 'unconfirmed'].includes(schedule.status)) {
    schedule.status = 'pending'
    schedule.doneAt = null
    schedule.confirmCount = 0
    schedule.confirmSkipCount = 0
    schedule.lastConfirmAt = null
    schedule.confirmSource = ''
    schedule.confirmStoppedAt = null
    schedule.nextConfirmAt = null
  }

  // 维护 nextConfirmAt（跳过确认时 confirmCount 仍是 0，但 nextConfirmAt 已经顺延，不能覆盖）
  if (['pending', 'unconfirmed'].includes(schedule.status) && !schedule.confirmStoppedAt) {
    if ((Number(schedule.confirmCount) || 0) === 0) {
      const deferredBySkip = (Number(schedule.confirmSkipCount) || 0) > 0 && !!schedule.nextConfirmAt
      if (!deferredBySkip) {
        const firstAt = computeFirstConfirmAtMs(schedule)
        schedule.nextConfirmAt = firstAt ? new Date(firstAt).toISOString() : null
      }
    } else if (!schedule.nextConfirmAt) {
      schedule.nextConfirmAt = new Date(computeNextConfirmAtMs(schedule)).toISOString()
    }
  } else {
    schedule.nextConfirmAt = null
  }
  schedule.updatedAt = nowIso

  writeSchedules(principalId, schedules)
  // 日程改动后重建/撤掉对应的提醒与确认任务（完成、取消、改时间都会走到这里）
  try { applyScheduleReminder(principalId, schedule) } catch (err) { console.error('[schedule] 更新提醒任务失败:', err?.message || err) }
  try { applyScheduleConfirm(principalId, schedule) } catch (err) { console.error('[schedule] 更新确认任务失败:', err?.message || err) }
  return schedule
}

export function deleteSchedule(principalId, id) {
  const schedules = readSchedules(principalId)
  const index = schedules.findIndex(item => item.id === id)
  if (index === -1) throw new Error(`找不到日程：${id}`)
  const [removed] = schedules.splice(index, 1)
  writeSchedules(principalId, schedules)
  try { removeScheduleReminderTask(principalId, id) } catch (err) { console.error('[schedule] 撤销提醒任务失败:', err?.message || err) }
  try { removeScheduleConfirmTask(principalId, id) } catch (err) { console.error('[schedule] 撤销确认任务失败:', err?.message || err) }
  return removed
}

export function markReminderSent(principalId, id) {
  const schedules = readSchedules(principalId)
  const schedule = schedules.find(item => item.id === id)
  if (!schedule) return
  schedule.reminderSentAt = new Date().toISOString()
  writeSchedules(principalId, schedules)
  try { removeScheduleReminderTask(principalId, id) } catch (err) { console.error('[schedule] 撤销提醒任务失败:', err?.message || err) }
}

/**
 * 到点真正发出了确认询问：状态转未确定，confirmCount+1，并排好下次询问/超时检查。
 * 由确认回合结束后的 finalizeScheduleConfirm 调用（模型没跳过时才走到这里）。
 */
export function markConfirmAsked(principalId, id, now = Date.now()) {
  const schedules = readSchedules(principalId)
  const schedule = schedules.find(item => item.id === id)
  if (!schedule) return null
  if (!['pending', 'unconfirmed'].includes(schedule.status)) return null
  if (schedule.confirmStoppedAt || schedule.confirmSource === 'legacy') return null
  if ((Number(schedule.confirmCount) || 0) >= MAX_CONFIRM_ASKS) return null
  // 硬闸门：没到 nextConfirmAt 前不允许再次询问（防重复/多进程同时触发）
  const plannedAt = Date.parse(schedule.nextConfirmAt || '')
  if (Number.isFinite(plannedAt) && now + 60_000 < plannedAt) return null
  const iso = new Date(now).toISOString()
  schedule.status = 'unconfirmed'
  schedule.confirmCount = (Number(schedule.confirmCount) || 0) + 1
  schedule.confirmSkipCount = 0
  schedule.lastConfirmAt = iso
  schedule.nextConfirmAt = new Date(computeNextConfirmAtMs(schedule, now)).toISOString()
  schedule.updatedAt = iso
  writeSchedules(principalId, schedules)
  try { applyScheduleConfirm(principalId, schedule, now) } catch (err) { console.error('[schedule] 更新确认任务失败:', err?.message || err) }
  return schedule
}

/**
 * 确认任务到点但模型判断「已经知道还没完成」→ 跳过本次询问（不发消息）：
 *   - 不计入 confirmCount，也不触发「问满 3 次后 24h 视为完成」
 *   - 顺延到次日 10:00 再看；连续跳过 MAX_CONFIRM_SKIPS 次 → 停止询问（confirmSource=skipped）
 *   - 本回合里模型已把 expectedDoneAt 改到未来（nextConfirmAt 被排到未来）→ 尊重改期，不动
 */
export function markConfirmSkipped(principalId, id, now = Date.now()) {
  const schedules = readSchedules(principalId)
  const schedule = schedules.find(item => item.id === id)
  if (!schedule) return null
  if (!['pending', 'unconfirmed'].includes(schedule.status)) return null
  if (schedule.confirmStoppedAt || schedule.confirmSource === 'legacy') return null
  const plannedAt = Date.parse(schedule.nextConfirmAt || '')
  if (Number.isFinite(plannedAt) && plannedAt > now + 60_000) return null
  const iso = new Date(now).toISOString()
  schedule.status = 'unconfirmed'
  schedule.confirmSkipCount = (Number(schedule.confirmSkipCount) || 0) + 1
  schedule.updatedAt = iso
  if (schedule.confirmSkipCount >= MAX_CONFIRM_SKIPS) {
    schedule.confirmStoppedAt = iso
    schedule.confirmSource = 'skipped'
    schedule.nextConfirmAt = null
    if (!schedule.outcome) schedule.outcome = `连续 ${MAX_CONFIRM_SKIPS} 次到点确认时已知未完成，已停止询问`
  } else {
    schedule.nextConfirmAt = new Date(computeSkippedConfirmAtMs(now)).toISOString()
  }
  writeSchedules(principalId, schedules)
  try { applyScheduleConfirm(principalId, schedule, now) } catch (err) { console.error('[schedule] 更新确认任务失败:', err?.message || err) }
  return schedule
}

/**
 * 第 3 次询问后 24 小时仍无回复 → 按规则视为完成（confirmSource=timeout）。
 * 仅当状态仍是 unconfirmed、未停问、且问满次数时才生效。
 */
export function markConfirmTimeout(principalId, id, now = Date.now()) {
  const schedules = readSchedules(principalId)
  const schedule = schedules.find(item => item.id === id)
  if (!schedule) return null
  if (schedule.status !== 'unconfirmed') return null
  if (schedule.confirmStoppedAt) return null
  if (schedule.confirmSource && schedule.confirmSource !== '') return null
  if ((Number(schedule.confirmCount) || 0) < MAX_CONFIRM_ASKS) return null
  const nextAt = Date.parse(schedule.nextConfirmAt || '')
  if (!Number.isFinite(nextAt) || now < nextAt) return null
  const iso = new Date(now).toISOString()
  schedule.status = 'done'
  schedule.doneAt = iso
  schedule.confirmSource = 'timeout'
  schedule.nextConfirmAt = null
  schedule.updatedAt = iso
  if (!schedule.outcome) schedule.outcome = `多次询问未回复（${MAX_CONFIRM_ASKS} 次），按规则视为完成`
  writeSchedules(principalId, schedules)
  try { applyScheduleConfirm(principalId, schedule, now) } catch (err) { console.error('[schedule] 撤销确认任务失败:', err?.message || err) }
  return schedule
}

/**
 * 固定时间窗日程（autoComplete=true）到结束时间 → 直接自动完成（confirmSource='auto'），不发询问。
 */
export function markAutoCompleted(principalId, id, now = Date.now()) {
  const schedules = readSchedules(principalId)
  const schedule = schedules.find(item => item.id === id)
  if (!schedule) return null
  if (!['pending', 'unconfirmed'].includes(schedule.status)) return null
  if (!schedule.autoComplete) return null
  const iso = new Date(now).toISOString()
  schedule.status = 'done'
  schedule.doneAt = iso
  schedule.confirmSource = 'auto'
  schedule.nextConfirmAt = null
  schedule.confirmStoppedAt = null
  schedule.updatedAt = iso
  if (!schedule.outcome) schedule.outcome = '固定时间窗日程，到结束时间自动完成'
  writeSchedules(principalId, schedules)
  try { applyScheduleConfirm(principalId, schedule, now) } catch (err) { console.error('[schedule] 撤销确认任务失败:', err?.message || err) }
  return schedule
}

export function formatDateTime(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function formatAdvance(minutes = 0) {
  if (!minutes) return '准时'
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  return [
    days ? `${days}天` : '',
    hours ? `${hours}小时` : '',
    mins ? `${mins}分钟` : '',
  ].filter(Boolean).join('') + '前'
}

export function formatScheduleLine(item, index = 0) {
  let status
  if (item.status === 'done') {
    const sourceNote = item.confirmSource === 'timeout'
      ? '｜按规则视为完成'
      : (item.confirmSource === 'auto' ? '｜固定时间窗，到点自动完成' : '')
    status = `已完成${item.doneAt ? `（${formatDateTime(item.doneAt)}）` : ''}${sourceNote}`
  } else if (item.status === 'cancelled') {
    status = '已取消'
  } else if (item.status === 'unconfirmed') {
    const count = Number(item.confirmCount) || 0
    const skipCount = Number(item.confirmSkipCount) || 0
    const parts = [`已询问 ${count}/${MAX_CONFIRM_ASKS} 次`]
    if (skipCount > 0) parts.push(`已跳过 ${skipCount} 次`)
    if (item.confirmStoppedAt) parts.push(item.confirmSource === 'legacy' ? '旧版遗留，已停止询问' : '已停止询问')
    else if (item.nextConfirmAt) parts.push(`下次询问：${formatDateTime(item.nextConfirmAt)}`)
    status = `未确定（${parts.join('，')}）`
  } else {
    status = item.reminderSentAt ? '已提醒，待完成' : '待提醒'
  }
  const priority = item.priority && item.priority !== 'normal'
    ? `｜优先级：${item.priority === 'high' ? '高' : '低'}`
    : ''
  const expectLine = item.expectedDoneAt
    ? `\n   预计完成：${formatDateTime(item.expectedDoneAt)}${item.autoComplete ? '（固定时间窗，到点自动完成）' : (item.estimatedMinutes ? `（预计耗时 ${item.estimatedMinutes} 分钟）` : '')}`
    : ''
  const notes = item.notes ? `\n   ${item.notes}` : ''
  const outcome = item.outcome ? `\n   结果：${item.outcome}` : ''
  return `${index + 1}. ${item.title}\n   时间：${formatDateTime(item.startAt)}｜提前：${formatAdvance(item.remindBeforeMinutes)}｜${status}${priority}${expectLine}\n   id: ${item.id}${notes}${outcome}`
}

export function formatScheduleReminder(item) {
  return [
    `⏰ 日程提醒：${item.title}`,
    `时间：${formatDateTime(item.startAt)}`,
    item.notes ? `备注：${item.notes}` : '',
  ].filter(Boolean).join('\n')
}

export function formatScheduleConfirmTemplate(item) {
  if (!item) return ''
  return `主人，「${item.title}」做完了吗？`
}
