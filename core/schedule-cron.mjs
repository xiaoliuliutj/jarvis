/**
 * 日程 → 定时任务 桥接。
 *
 * 日程系统自己不再轮询：每条待提醒的日程在 crons.json 里对应一条内部一次性任务
 *   { id: 'schedule-reminder:<scheduleId>', kind: 'schedule_reminder', scheduleId,
 *     schedule: { at: <毫秒时间戳>, maxLateMs }, prompt }
 * 由定时任务引擎（core/cron.mjs）到点触发；cron__list 等用户可见列表会过滤掉这类内部任务。
 *
 * 本模块只依赖 user-store（crons.json），不 import schedule-store，避免循环依赖；
 * schedule-store 在增删改日程后调用 applyScheduleReminder / removeScheduleReminderTask。
 */

import { readCrons, writeCrons } from './user-store.mjs'

export const SCHEDULE_TASK_KIND = 'schedule_reminder'
const TASK_PREFIX = 'schedule-reminder:'
// 与旧日程轮询器一致：超过「日程时间 + 15 分钟」不再补提醒
export const SCHEDULE_GRACE_MS = 15 * 60 * 1000

export function isScheduleReminderTask(task) {
  return !!task && (task.kind === SCHEDULE_TASK_KIND || String(task.id || '').startsWith(TASK_PREFIX))
}

export function scheduleReminderTaskId(scheduleId) {
  return `${TASK_PREFIX}${scheduleId}`
}

/** 建任务时存的固定提醒 prompt（到点触发时还会用最新状态重建，见 core/schedule.mjs）。 */
export function buildScheduleReminderPromptBase(schedule) {
  return [
    '【日程提醒】现在是用户设置的日程提醒时间，请用符合你人设的语气给用户发一条简短的提醒。',
    `日程：${schedule.title}`,
    schedule.notes ? `备注：${schedule.notes}` : '',
    '要求：口语化、简短（1-3 句）、保持你的人设，不用 Markdown。',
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

/**
 * 启动对账：按现有 schedules 重建全部内部提醒任务（孤儿任务清掉、缺的补上）。
 * 已有任务的 at 还没到点时保留原 at，避免每次重启把触发时间往后挪。
 */
export function reconcileScheduleReminders(principalId, schedules, now = Date.now()) {
  let crons
  try { crons = readCrons(principalId) } catch { return false }
  const others = crons.filter(c => !isScheduleReminderTask(c))
  const prevById = new Map(crons.filter(isScheduleReminderTask).map(c => [c.id, c]))
  const next = [...others]

  for (const s of schedules || []) {
    const task = buildReminderTask(s, now)
    if (!task) continue
    const prev = prevById.get(task.id)
    if (prev) {
      task.createdAt = prev.createdAt || task.createdAt
      if (Number(prev.schedule?.at) >= now) {
        task.schedule = prev.schedule
        task.prompt = prev.prompt || task.prompt
      }
    }
    next.push(task)
  }

  const changed = JSON.stringify(next) !== JSON.stringify(crons)
  if (changed) writeCrons(principalId, next)
  return changed
}
