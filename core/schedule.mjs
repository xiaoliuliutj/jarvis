/**
 * 日程的提醒执行层：把日程的提醒交给独立的定时任务引擎。
 *
 * 过去日程有自己的轮询器（每 10 秒扫 schedules.json），和定时任务的执行层混在一起。
 * 现在：
 *   - 日程只管数据（schedules.json / schedule-store.mjs）
 *   - 增/改/完成/取消日程时，由 schedule-cron.mjs 在 crons.json 里登记/更新/撤掉
 *     一条一次性的内部定时任务（kind='schedule_reminder'）
 *   - 到点由定时任务引擎（core/cron.mjs）触发，bridge/electron 用本模块现拼提醒 prompt
 *     （带上最新的「主人状态」）
 *   - 日程不再有自己的轮询器
 */

import { readSchedules, markReminderSent } from './schedule-store.mjs'
import { formatUserContextLine } from './user-context.mjs'
import {
  SCHEDULE_TASK_KIND,
  reconcileScheduleReminders,
} from './schedule-cron.mjs'

export { SCHEDULE_TASK_KIND }

/** 启动时对账：把现有 pending 日程的提醒任务补齐 / 清理孤儿任务。 */
export function syncAllScheduleReminders(principalId) {
  try {
    return reconcileScheduleReminders(principalId, readSchedules(principalId))
  } catch (err) {
    console.error(`[schedule] 同步 ${principalId} 的提醒任务失败:`, err?.message || err)
    return false
  }
}

export function findSchedule(principalId, scheduleId) {
  try {
    return readSchedules(principalId).find(s => s.id === scheduleId) || null
  } catch {
    return null
  }
}

/**
 * 定时任务触发日程提醒时现拼 prompt：带最新的主人状态（位置/活动/能不能打扰）。
 * 日程已不存在则返回 null。
 */
export function buildScheduleReminderPrompt(principalId, scheduleId) {
  const schedule = findSchedule(principalId, scheduleId)
  if (!schedule) return null
  const ctxLine = formatUserContextLine(principalId).trim()
  return [
    '【日程提醒】现在是用户设置的日程提醒时间，请用符合你人设的语气给用户发一条简短的提醒。',
    `日程：${schedule.title}`,
    schedule.notes ? `备注：${schedule.notes}` : '',
    ctxLine,
    '要求：口语化、简短（1-3 句）、保持你的人设，不用 Markdown。',
  ].filter(Boolean).join('\n')
}

/** 提醒已发出后标记（schedule-store 顺手会把对应提醒任务撤掉）。 */
export function markScheduleReminderSent(principalId, scheduleId) {
  try {
    markReminderSent(principalId, scheduleId)
    return true
  } catch {
    return false
  }
}
