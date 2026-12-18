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
import { cronSummaryOf, formatCronSchedule } from '../../../core/cron-info.mjs'

const callerId = process.env.JARVIS_PRINCIPAL_ID
const role = process.env.JARVIS_ROLE

const server = new McpServer({ name: 'cron__list', version: '2.0.0' })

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
        `- id: ${c.id} | ${c.enabled ? '启用' : '禁用'} | ${formatCronSchedule(c.schedule)} | 简介：${cronSummaryOf(c)} | ${c.prompt}`
      )
      blocks.push(`### ${id}\n${lines.join('\n')}`)
    }
    if (!blocks.length) return { content: [{ type: 'text', text: '当前没有定时任务。' }] }
    return { content: [{ type: 'text', text: blocks.join('\n\n') }] }
  }
)

await server.connect(new StdioServerTransport())
