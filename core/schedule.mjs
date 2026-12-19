/**
 * 日程的执行层：提醒与完成确认都交给独立的定时任务引擎。
 *
 * 日程只管数据（schedules.json / schedule-store.mjs）；增/改/完成/取消日程时，
 * 由 schedule-cron.mjs 在 crons.json 里登记/更新/撤掉两类内部一次性任务：
 *   - schedule_reminder：到点提醒
 *   - schedule_confirm ：到预计完成时间询问是否完成（闭环，最多问 3 次）；
 *     固定时间窗日程（autoComplete=true）则到结束时间直接自动完成，不询问
 * 到点由定时任务引擎（core/cron.mjs）触发，bridge/electron 用本模块现拼 prompt
 * （带上最新的「主人状态」）。完成确认只询问，不自行判断完成；只有主人明确确认
 * 或「问满 3 次后 24 小时无回复 → 按规则视为完成」才会标 done（固定时间窗的自动完成除外）。
 */

import {
  readSchedules,
  markReminderSent,
  markConfirmAsked,
  markConfirmTimeout,
  markAutoCompleted,
  migrateLegacySchedules,
  formatDateTime,
  formatScheduleConfirmTemplate,
} from './schedule-store.mjs'
import { formatUserContextLine } from './user-context.mjs'
import {
  SCHEDULE_TASK_KIND,
  SCHEDULE_CONFIRM_KIND,
  reconcileScheduleReminders,
  MAX_CONFIRM_ASKS,
} from './schedule-cron.mjs'

export { SCHEDULE_TASK_KIND, SCHEDULE_CONFIRM_KIND, MAX_CONFIRM_ASKS, formatScheduleConfirmTemplate }

/**
 * 启动对账：先迁移旧版日程，再把 pending 日程的提醒任务 + 完成确认任务补齐 / 清理孤儿任务。
 */
export function syncAllScheduleReminders(principalId) {
  try {
    migrateLegacySchedules(principalId)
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
    '要求：口语化、简短（1-3 句）、保持你的人设，不用 Markdown。只做提醒，不要追问是否完成，也不要提“完成确认”。',
  ].filter(Boolean).join('\n')
}

/**
 * 定时任务触发日程完成确认时现拼 prompt。
 * 只让模型问一句“做完了没”，不允许自行标完成。
 */
export function buildScheduleConfirmPrompt(principalId, scheduleId, { attempt } = {}) {
  const schedule = findSchedule(principalId, scheduleId)
  if (!schedule) return null
  const askNo = Number(attempt) || Number(schedule.confirmCount) || 1
  const ctxLine = formatUserContextLine(principalId).trim()
  return [
    '【日程完成确认】到了日程的预计完成时间，请用符合你人设的语气、自然简短地问主人这件事做完了没有（1-2 句，口语化，不用 Markdown，不要列清单）。',
    `日程：${schedule.title}`,
    schedule.expectedDoneAt ? `预计完成：${formatDateTime(schedule.expectedDoneAt)}` : '',
    schedule.notes ? `备注：${schedule.notes}` : '',
    ctxLine,
    `这是第 ${Math.min(askNo, MAX_CONFIRM_ASKS)}/${MAX_CONFIRM_ASKS} 次询问。本轮只负责提问：不要猜测或宣布主人已完成，也不要调用 schedule__update 修改状态。`,
    `主人回复时：说做完了/完成了 → 调用 schedule__update(id="${schedule.id}", confirmReply="done")；说没做/还没 → 调用 schedule__update(id="${schedule.id}", confirmReply="not_done")。`,
  ].filter(Boolean).join('\n')
}

/**
 * 定时任务引擎触发确认任务时调用：
 *   - 已完成/已取消/停问 → skip（不发消息）
 *   - 固定时间窗日程（autoComplete） → auto-done（到结束时间直接自动完成，不发消息）
 *   - 问满 3 次后的超时检查 → timeout（自动按规则视为完成，不发消息）
 *   - 其余 → 记一次询问（写 confirmCount / nextConfirmAt / 下次任务），返回 ask + prompt
 */
export function prepareScheduleConfirm(principalId, task) {
  const scheduleId = task?.scheduleId
  if (!scheduleId) return { action: 'skip' }
  const current = findSchedule(principalId, scheduleId)
  if (!current) return { action: 'skip' }
  if (!['pending', 'unconfirmed'].includes(current.status) || current.confirmStoppedAt) {
    return { action: 'skip' }
  }
  if (current.autoComplete) {
    const closed = markAutoCompleted(principalId, scheduleId)
    return closed ? { action: 'auto-done', schedule: closed } : { action: 'skip' }
  }
  const count = Number(current.confirmCount) || 0
  if (current.status === 'unconfirmed' && count >= MAX_CONFIRM_ASKS) {
    const closed = markConfirmTimeout(principalId, scheduleId)
    return closed ? { action: 'timeout', schedule: closed } : { action: 'skip' }
  }
  const updated = markConfirmAsked(principalId, scheduleId)
  if (!updated) return { action: 'skip' }
  return {
    action: 'ask',
    schedule: updated,
    prompt: buildScheduleConfirmPrompt(principalId, scheduleId, { attempt: updated.confirmCount }) || '',
  }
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
