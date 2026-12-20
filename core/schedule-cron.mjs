/**
 * 日程 → 定时任务 桥接。
 *
 * 每条活着的日程在 crons.json 里对应两类内部一次性任务（cron__list / App 等用户可见列表会过滤掉）：
 *   1. kind='schedule_reminder'：到点前提醒一次
 *      { id: 'schedule-reminder:<scheduleId>', schedule: { at, maxLateMs }, prompt }
 *   2. kind='schedule_confirm'：到了预计完成时间，确认主人是否完成（闭环）
 *      { id: 'schedule-confirm:<scheduleId>', schedule: { at, maxLateMs }, prompt }
 *      同一日程只有这一条确认链：到点先让模型判断——已经知道还没完成
 *      （主人说过还没做/改到某时做，或备注里进度没做完）就静默跳过、不发询问，
 *      不计询问次数，顺延到次日 10:00 再看，连续跳过 MAX_CONFIRM_SKIPS 次停止询问；
 *      否则最多问 MAX_CONFIRM_ASKS 次，间隔 4h / 12h；第 3 次后 24h 仍无回复 →
 *      按规则视为完成（由 bridge/electron 的 prepareScheduleConfirm 走
 *      markConfirmTimeout）。主人确认完成/取消/改期都会重建或撤掉这条任务。
 *      固定时间窗日程（autoComplete=true，如演出/会议/乘车）：这条任务在
 *      expectedDoneAt（结束时间）触发后直接自动完成（markAutoCompleted），不询问。
 *
 * 本模块只依赖 user-store（crons.json），不 import schedule-store，避免循环依赖；
 * schedule-store 在增删改日程后调用 applyScheduleReminder / applyScheduleConfirm。
 */

import { readCrons, writeCrons } from './user-store.mjs'

export const SCHEDULE_TASK_KIND = 'schedule_reminder'
export const SCHEDULE_CONFIRM_KIND = 'schedule_confirm'
const TASK_PREFIX = 'schedule-reminder:'
const CONFIRM_PREFIX = 'schedule-confirm:'
// 与旧日程轮询器一致：超过「日程时间 + 15 分钟」不再补提醒
export const SCHEDULE_GRACE_MS = 15 * 60 * 1000

// ── 完成确认节奏（默认值，可按需调） ───────────────────────────────────────
export const MAX_CONFIRM_ASKS = 3
// 到点确认时已知还没完成 → 跳过不发询问；连续跳过上限，超过就停止询问
export const MAX_CONFIRM_SKIPS = 3
// 跳过后的下次检查：次日这个钟点（本地时间）
export const CONFIRM_SKIP_DEFER_HOUR = 10
// 第 1 次询问后等 4 小时再问第 2 次；第 2 次后等 12 小时再问第 3 次
export const CONFIRM_INTERVAL_AFTER_ASK_MS = [4 * 3600_000, 12 * 3600_000]
// 第 3 次询问后 24 小时仍无回复 → 按规则视为完成
export const CONFIRM_TIMEOUT_AFTER_LAST_ASK_MS = 24 * 3600_000
// 日程提醒与确认询问之间至少间隔 30 分钟，避免同一日程短时间连发两条
export const REMINDER_CONFIRM_COOLDOWN_MS = 30 * 60_000
// 模型估不出预计耗时时的兜底：1 小时
export const DEFAULT_ESTIMATED_MINUTES = 60
const CONFIRM_QUIET_START = 23
// 07:00–08:00 是起床问候（wake-greeting）的随机触发窗口，安静时段顺延到 08:30 再结束，
// 避免日程完成确认和起床问候一前一后发出，看起来像「连续两次早安」
const CONFIRM_QUIET_END_HOUR = 8
const CONFIRM_QUIET_END_MINUTE = 30

export function isScheduleReminderTask(task) {
  return !!task && (task.kind === SCHEDULE_TASK_KIND || String(task.id || '').startsWith(TASK_PREFIX))
}

export function isScheduleConfirmTask(task) {
  return !!task && (task.kind === SCHEDULE_CONFIRM_KIND || String(task.id || '').startsWith(CONFIRM_PREFIX))
}

export function isInternalScheduleTask(task) {
  return isScheduleReminderTask(task) || isScheduleConfirmTask(task)
}

export function scheduleReminderTaskId(scheduleId) {
  return `${TASK_PREFIX}${scheduleId}`
}

export function scheduleConfirmTaskId(scheduleId) {
  return `${CONFIRM_PREFIX}${scheduleId}`
}

/** 询问落在 23:00–08:30 就顺延到 08:30：避免半夜追问，也避开 07:00–08:00 的起床问候窗口。 */
function shiftOutOfQuietHours(ms) {
  const d = new Date(ms)
  const minutesOfDay = d.getHours() * 60 + d.getMinutes()
  const quietEndMinutes = CONFIRM_QUIET_END_HOUR * 60 + CONFIRM_QUIET_END_MINUTE
  if (minutesOfDay >= CONFIRM_QUIET_START * 60) {
    d.setDate(d.getDate() + 1)
    d.setHours(CONFIRM_QUIET_END_HOUR, CONFIRM_QUIET_END_MINUTE, 0, 0)
    return d.getTime()
  }
  if (minutesOfDay < quietEndMinutes) {
    d.setHours(CONFIRM_QUIET_END_HOUR, CONFIRM_QUIET_END_MINUTE, 0, 0)
    return d.getTime()
  }
  return ms
}

/**
 * 首次确认询问时间（毫秒）：
 *   max(预计完成时间, 提醒时间 + 30 分钟冷却)，再避开 23:00–08:30。
 * 固定时间窗日程（autoComplete=true）不询问：直接在 expectedDoneAt 自动完成，
 * 不避让安静时段（静默完成，不打扰主人）。
 */
export function computeFirstConfirmAtMs(schedule) {
  if (!schedule) return null
  const start = Date.parse(schedule.startAt)
  if (!Number.isFinite(start)) return null
  let expected = Date.parse(schedule.expectedDoneAt || '')
  if (!Number.isFinite(expected)) {
    const est = Number(schedule.estimatedMinutes) > 0 ? Number(schedule.estimatedMinutes) : DEFAULT_ESTIMATED_MINUTES
    expected = start + est * 60_000
  }
  if (schedule.autoComplete) return expected
  const remindAt = start - (Number(schedule.remindBeforeMinutes) || 0) * 60_000
  const at = Math.max(expected, remindAt + REMINDER_CONFIRM_COOLDOWN_MS)
  return shiftOutOfQuietHours(at)
}

/**
 * 一次询问发生后的下次触发时间（毫秒）：
 *   confirmCount=1 → +4h；=2 → +12h；>=3 → +24h（超时检查）。
 */
export function computeNextConfirmAtMs(schedule, nowMs = Date.now()) {
  const count = Number(schedule?.confirmCount) || 0
  if (count >= MAX_CONFIRM_ASKS) {
    return nowMs + CONFIRM_TIMEOUT_AFTER_LAST_ASK_MS
  }
  const idx = Math.max(0, Math.min(CONFIRM_INTERVAL_AFTER_ASK_MS.length - 1, count - 1))
  const interval = CONFIRM_INTERVAL_AFTER_ASK_MS[idx]
  return shiftOutOfQuietHours(nowMs + interval)
}

/**
 * 已知还没完成被跳过后的下次确认时间（毫秒）：次日 CONFIRM_SKIP_DEFER_HOUR 点。
 */
export function computeSkippedConfirmAtMs(nowMs = Date.now()) {
  const d = new Date(nowMs)
  d.setDate(d.getDate() + 1)
  d.setHours(CONFIRM_SKIP_DEFER_HOUR, 0, 0, 0)
  return d.getTime()
}

/** 建任务时存的固定提醒 prompt（到点触发时还会用最新状态重建，见 core/schedule.mjs）。 */
export function buildScheduleReminderPromptBase(schedule) {
  return [
    '【日程提醒】现在是用户设置的日程提醒时间，请用符合你人设的语气给用户发一条简短的提醒。',
    `日程：${schedule.title}`,
    schedule.notes ? `备注：${schedule.notes}` : '',
    '要求：口语化、简短（1-3 句）、保持你的人设，不用 Markdown。只做提醒，不要追问是否完成，也不要提“完成确认”。',
  ].filter(Boolean).join('\n')
}

/** 建任务时存的确认询问占位 prompt（到点触发时由 core/schedule.mjs 现拼）。 */
export function buildScheduleConfirmPromptBase(schedule) {
  const expected = schedule.expectedDoneAt ? new Date(schedule.expectedDoneAt).toLocaleString('zh-CN', { hour12: false }) : ''
  return [
    '【日程完成确认】到了日程的预计完成时间：如果已经知道还没完成就不要问（只输出 [SILENT]），否则用符合人设的语气简短询问主人这件事做完了没有。',
    `日程：${schedule.title}`,
    expected ? `预计完成：${expected}` : '',
  ].filter(Boolean).join('\n')
}

/**
 * 根据日程算它该有的提醒任务；不该有（完成/取消了、已提醒过、已过期）返回 null。
 *  - 提醒时刻 = startAt - remindBeforeMinutes
 *  - 登记时已经过了提醒时刻但还在「startAt + 15 分钟」内 → at 取 now，立即触发
 *  - maxLateMs 把补发窗口卡到 startAt + 15 分钟（与旧行为一致）
 */
export function buildReminderTask(schedule, now = Date.now()) {
  if (!schedule || schedule.status !== 'pending' || schedule.reminderSentAt) return null
  const start = Date.parse(schedule.startAt)
  if (!Number.isFinite(start)) return null
  if (now > start + SCHEDULE_GRACE_MS) return null
  const remindAt = start - (Number(schedule.remindBeforeMinutes) || 0) * 60_000
  const at = Math.max(remindAt, now)
  const stamp = new Date(now).toISOString()
  return {
    id: scheduleReminderTaskId(schedule.id),
    enabled: true,
    kind: SCHEDULE_TASK_KIND,
    scheduleId: schedule.id,
    schedule: { at, maxLateMs: Math.max(0, start + SCHEDULE_GRACE_MS - at) },
    prompt: buildScheduleReminderPromptBase(schedule),
    createdAt: stamp,
    updatedAt: stamp,
  }
}

/**
 * 根据日程算它该有的完成确认任务；不该有（已完成/取消、停问、旧版遗留）返回 null。
 */
export function buildConfirmTask(schedule, now = Date.now()) {
  if (!schedule || !['pending', 'unconfirmed'].includes(schedule.status)) return null
  if (schedule.confirmStoppedAt || schedule.confirmSource === 'legacy') return null
  const count = Number(schedule.confirmCount) || 0
  // nextConfirmAt 优先：跳过确认时 confirmCount 还是 0，但下次时间是顺延后的
  let plannedAt = Date.parse(schedule.nextConfirmAt || '')
  if (!Number.isFinite(plannedAt)) {
    plannedAt = count <= 0 ? computeFirstConfirmAtMs(schedule) : computeNextConfirmAtMs(schedule, now)
  }
  if (!Number.isFinite(plannedAt)) return null
  // 错过时间也按 now 立即处理（不要卡死在已过去的时间点上反复重建）
  const at = Math.max(plannedAt, now)
  const stamp = new Date(now).toISOString()
  return {
    id: scheduleConfirmTaskId(schedule.id),
    enabled: true,
    kind: SCHEDULE_CONFIRM_KIND,
    scheduleId: schedule.id,
    schedule: { at, maxLateMs: 24 * 3600_000 },
    prompt: buildScheduleConfirmPromptBase(schedule),
    createdAt: stamp,
    updatedAt: stamp,
  }
}

/** 日程增/改/完成/取消后：重建（或撤掉）对应的提醒任务。 */
export function applyScheduleReminder(principalId, schedule, now = Date.now()) {
  let crons
  try { crons = readCrons(principalId) } catch { return null }
  const taskId = scheduleReminderTaskId(schedule.id)
  const idx = crons.findIndex(c => c.id === taskId)
  const task = buildReminderTask(schedule, now)

  if (!task) {
    if (idx !== -1) {
      crons.splice(idx, 1)
      writeCrons(principalId, crons)
    }
    return null
  }
  if (idx !== -1) {
    task.createdAt = crons[idx].createdAt || task.createdAt
    crons[idx] = task
  } else {
    crons.push(task)
  }
  writeCrons(principalId, crons)
  return task
}

/** 日程增/改/完成/取消后：重建（或撤掉）对应的完成确认任务。 */
export function applyScheduleConfirm(principalId, schedule, now = Date.now()) {
  let crons
  try { crons = readCrons(principalId) } catch { return null }
  const taskId = scheduleConfirmTaskId(schedule.id)
  const idx = crons.findIndex(c => c.id === taskId)
  const task = buildConfirmTask(schedule, now)

  if (!task) {
    if (idx !== -1) {
      crons.splice(idx, 1)
      writeCrons(principalId, crons)
    }
    return null
  }
  if (idx !== -1) {
    task.createdAt = crons[idx].createdAt || task.createdAt
    crons[idx] = task
  } else {
    crons.push(task)
  }
  writeCrons(principalId, crons)
  return task
}

/** 删/撤掉某条日程的提醒任务。 */
export function removeScheduleReminderTask(principalId, scheduleId) {
  let crons
  try { crons = readCrons(principalId) } catch { return false }
  const taskId = scheduleReminderTaskId(scheduleId)
  const next = crons.filter(c => c.id !== taskId)
  if (next.length === crons.length) return false
  writeCrons(principalId, next)
  return true
}

/** 删/撤掉某条日程的确认任务。 */
export function removeScheduleConfirmTask(principalId, scheduleId) {
  let crons
  try { crons = readCrons(principalId) } catch { return false }
  const taskId = scheduleConfirmTaskId(scheduleId)
  const next = crons.filter(c => c.id !== taskId)
  if (next.length === crons.length) return false
  writeCrons(principalId, next)
  return true
}

/**
 * 启动对账：按现有 schedules 重建全部内部任务（提醒 + 完成确认）。

 * 孤儿任务清掉、缺的补上；提醒任务原 at 未到点时保留原 at，避免每次重启把触发时间往后挪。
 * 确认任务按日程里的 nextConfirmAt / confirmCount 重建，天然幂等、重复执行不会重复问。
 */
export function reconcileScheduleReminders(principalId, schedules, now = Date.now()) {
  let crons
  try { crons = readCrons(principalId) } catch { return false }
  const others = crons.filter(c => !isInternalScheduleTask(c))
  const prevReminderById = new Map(crons.filter(isScheduleReminderTask).map(c => [c.id, c]))
  const prevConfirmById = new Map(crons.filter(isScheduleConfirmTask).map(c => [c.id, c]))
  const next = [...others]

  for (const s of schedules || []) {
    const task = buildReminderTask(s, now)
    if (!task) continue
    const prev = prevReminderById.get(task.id)
    if (prev) {
      task.createdAt = prev.createdAt || task.createdAt
      if (Number(prev.schedule?.at) >= now) {
        task.schedule = prev.schedule
        task.prompt = prev.prompt || task.prompt
      }
    }
    next.push(task)
  }

  for (const s of schedules || []) {
    const task = buildConfirmTask(s, now)
    if (!task) continue
    const prev = prevConfirmById.get(task.id)
    if (prev) task.createdAt = prev.createdAt || task.createdAt
    next.push(task)
  }

  const changed = JSON.stringify(next) !== JSON.stringify(crons)
  if (changed) writeCrons(principalId, next)
  return changed
}
