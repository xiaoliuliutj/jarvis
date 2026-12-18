/**
 * 列出当前用户（或 main 视角下所有用户）的定时任务。
 * 任务存储在 userdata/<principalId>/crons.json。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { listPrincipals } from '../../../core/principals.mjs'
import { readCrons } from '../../../core/user-store.mjs'
import { isScheduleReminderTask } from '../../../core/schedule-cron.mjs'

const callerId = process.env.JARVIS_PRINCIPAL_ID
const role = process.env.JARVIS_ROLE

const server = new McpServer({ name: 'cron__list', version: '2.0.0' })

function scheduleText(s = {}) {
  if (s.at !== undefined) {
    const d = new Date(Number(s.at))
    const pad = (n) => String(n).padStart(2, '0')
    return `一次性 ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  if (s.idleHours !== undefined) {
    let refire = ''
    if (s.refireHoursMin !== undefined) refire = `，之后每${s.refireHoursMin}-${s.refireHoursMax ?? s.refireHoursMin}小时`
    else if (s.refireHours !== undefined) refire = `，之后每${s.refireHours}小时`
    const quiet = s.quietHours ? `，${s.quietHours.start}:00-${s.quietHours.end}:00 安静` : ''
    return `空闲${s.idleHours}小时触发${refire}${quiet}`
  }
  const h = s.hour === undefined ? '*' : String(s.hour).padStart(2, '0')
  const m = s.minute === undefined ? '*' : String(s.minute).padStart(2, '0')
  const d = s.dayOfWeek === undefined ? '' : ` 周${s.dayOfWeek}`
  return `${h}:${m}${d}`
}

server.tool(
  'cron__list',
  '列出当前用户自己的定时任务；main 可以列出所有用户的任务。',
  {
    principalId: z.string().optional().describe('仅 main 可用：查看指定用户的任务'),
  },
  async ({ principalId }) => {
    let targets
    if (role === 'maintainer') {
      targets = principalId ? [principalId] : listPrincipals().map(p => p.id)
    } else {
      if (principalId && principalId !== callerId) {
        return { content: [{ type: 'text', text: '❌ 只能查看自己的定时任务。' }] }
      }
      targets = [callerId]
    }

    const blocks = []
    for (const id of targets) {
      // 日程提醒用的内部任务（kind=schedule_reminder）由日程系统管理，不在定时任务列表里展示
      const crons = readCrons(id).filter(c => !isScheduleReminderTask(c))
      if (!crons.length) continue
      const lines = crons.map(c =>
        `- id: ${c.id} | ${c.enabled ? '启用' : '禁用'} | ${scheduleText(c.schedule)} | ${c.prompt}`
      )
      blocks.push(`### ${id}\n${lines.join('\n')}`)
    }
    if (!blocks.length) return { content: [{ type: 'text', text: '当前没有定时任务。' }] }
    return { content: [{ type: 'text', text: blocks.join('\n\n') }] }
  }
)

await server.connect(new StdioServerTransport())
