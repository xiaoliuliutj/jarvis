/**
 * 定时任务的展示辅助：一句话简介 + 时间规则文本。
 * 给 cron__list、App 任务列表、消息气泡和提醒文案共用。
 */

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/**
 * 任务的一句话简介：优先 task.summary；没有就从 prompt 第一行的【…】里取，
 * 例如「【邮件监控｜163 邮箱】…」→「邮件监控 · 163 邮箱」。
 */
export function cronSummaryOf(task) {
  if (!task) return '定时任务'
  const explicit = String(task.summary || '').trim()
  if (explicit) return explicit.slice(0, 60)
  const prompt = String(task.prompt || '').trim()
  const m = /^【([^】\n]{1,40})】/.exec(prompt)
  if (m) return m[1].replace(/\s*[｜|]\s*/g, ' · ').slice(0, 60)
  const firstLine = prompt.split('\n')[0].trim()
  if (firstLine) return firstLine.slice(0, 30)
  return String(task.id || '定时任务').slice(0, 30)
}

/** 时间规则的可读文本（与 cron__list 原来的格式保持一致）。 */
export function formatCronSchedule(s = {}) {
  if (!s) return ''
  const pad = (n) => String(n).padStart(2, '0')
  if (s.at !== undefined) {
    const d = new Date(Number(s.at))
    if (Number.isNaN(d.getTime())) return '一次性'
    return `一次性 ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  if (s.idleHours !== undefined) {
    let refire = ''
    if (s.refireHoursMin !== undefined) refire = `，之后每${s.refireHoursMin}-${s.refireHoursMax ?? s.refireHoursMin}小时`
    else if (s.refireHours !== undefined) refire = `，之后每${s.refireHours}小时`
    const quiet = s.quietHours ? `，${s.quietHours.start}:00-${s.quietHours.end}:00 安静` : ''
    return `空闲${s.idleHours}小时触发${refire}${quiet}`
  }
  if (s.dailyRandom === 'sleep-start') return '每天随机时刻（入睡）'
  if (s.dailyRandom === 'wake') return '每天随机时刻（起床）'
  const d = s.dayOfWeek === undefined ? '' : `${WEEK[s.dayOfWeek] ?? ''} `
  const dom = s.dayOfMonth === undefined
    ? ''
    : `每月${Array.isArray(s.dayOfMonth) ? s.dayOfMonth.join('/') : s.dayOfMonth}日 `
  if (s.hour === undefined) {
    return s.minute === undefined ? '未设置时间' : `${d}${dom}每小时 :${pad(s.minute)}`
  }
  const h = pad(s.hour)
  const m = s.minute === undefined ? '*' : pad(s.minute)
  return `${dom}${d}${h}:${m}`
}

/** 是否是定时任务系统内部使用的任务（日程提醒 / 日程完成确认，不展示给用户）。 */
export function isInternalCronTask(task) {
  return !!task && (
    task.kind === 'schedule_reminder' || String(task.id || '').startsWith('schedule-reminder:')
    || task.kind === 'schedule_confirm' || String(task.id || '').startsWith('schedule-confirm:')
  )
}
