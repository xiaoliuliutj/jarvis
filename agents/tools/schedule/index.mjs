/**
 * 日程工具。
 *
 * 作用和 cron 不同：
 *   - cron 是周期性执行任务
 *   - schedule 是用户的具体日程，到点前按用户选择的提前量提醒
 *
 * 所有操作都只作用于 JARVIS_PRINCIPAL_ID 自己的 schedules.json。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import {
  addSchedule,
  listSchedules,
  updateSchedule,
  deleteSchedule,
  formatScheduleLine,
  formatDateTime,
  formatAdvance,
} from '../../../core/schedule-store.mjs'

const principalId = process.env.JARVIS_PRINCIPAL_ID
if (!principalId) throw new Error('缺少 JARVIS_PRINCIPAL_ID')

const server = new McpServer({ name: 'schedule', version: '1.0.0' })

function fail(err) {
  return { isError: true, content: [{ type: 'text', text: `❌ ${err.message}` }] }
}

server.tool(
  'schedule__add',
  '为当前用户添加日程，并设置提前提醒和完成确认。startAt 用本地时间，例如 2026-11-20 15:00；remindBeforeMinutes 是提前多少分钟，0 表示准时。创建时必须按内容预估预计耗时 estimatedMinutes（如回复邮件 15、投论文 60、改论文 180、通勤按到达时长）；火车到站/航班落地/面试结束/体检结束等硬节点可以直接传 expectedDoneAt。固定时间窗事件（固定开始+固定结束：演出/会议/面试/乘车/航班/体检等）传 expectedDoneAt=结束时间并设 autoComplete=true，到结束时间自动完成、不再询问是否完成；自己的任务类（改论文/改简历等没有硬时间）不要设 autoComplete，用 estimatedMinutes，到预计完成时间后会偶尔询问是否完成。实在估不出来才用 60 分钟兜底，不要不看内容就填固定值。',
  {
    title: z.string().min(1).describe('日程标题'),
    startAt: z.string().describe('日程时间，本地时间字符串或 ISO 8601，例如 2026-11-20 15:00'),
    remindBeforeMinutes: z.number().int().min(0).max(10080).optional().describe('提前多少分钟提醒，默认 0；1 天 = 1440'),
    notes: z.string().optional().describe('备注'),
    priority: z.enum(['low', 'normal', 'high']).optional().describe('优先级，默认 normal'),
    estimatedMinutes: z.number().int().min(1).max(43200).optional().describe('预计需要多少分钟完成（按任务内容估，不填固定值；实在估不出来才用 60 兜底）'),
    expectedDoneAt: z.string().optional().describe('预计完成时间（本地时间或 ISO 8601）；知道确切完成时刻（火车到站/航班落地/面试结束/演出结束）时直接传，优先于 estimatedMinutes'),
    autoComplete: z.boolean().optional().describe('固定时间窗事件自动完成：固定开始+固定结束（演出/会议/面试/乘车/航班/体检等）时传 true，同时传 expectedDoneAt=结束时间；到结束时间自动标记完成，不再询问是否完成。自己的任务类不要传'),
  },
  async ({ title, startAt, remindBeforeMinutes = 0, notes, priority = 'normal', estimatedMinutes, expectedDoneAt, autoComplete }) => {
    try {
      const item = addSchedule(principalId, { title, startAt, remindBeforeMinutes, notes, priority, estimatedMinutes, expectedDoneAt, autoComplete })
      return {
        content: [{
          type: 'text',
          text: `✅ 已添加日程：${item.title}\n时间：${formatDateTime(item.startAt)}\n提醒：${formatAdvance(item.remindBeforeMinutes)}\n预计完成：${formatDateTime(item.expectedDoneAt)}${item.autoComplete ? '（固定时间窗，到点自动完成）' : (item.estimatedMinutes ? `（预计耗时 ${item.estimatedMinutes} 分钟）` : '')}\nid: ${item.id}`,
        }],
      }
    } catch (err) {
      return fail(err)
    }
  }
)

server.tool(
  'schedule__list',
  '列出当前用户自己还活着的日程（schedules.json）。默认只看未完成的未来日程；includePast=true 看历史，includeDone=true 包含已完成，includeCancelled=true 包含已取消。已归档的完成/取消记录不在这里：最近 30 条在长期记忆「日程」区，更早的在当前用户工作区「日程历史.md」。',
  {
    includePast: z.boolean().optional().describe('是否包含已经开始的日程，默认 false'),
    includeDone: z.boolean().optional().describe('是否包含已完成（status=done）的日程，默认 false'),
    includeCancelled: z.boolean().optional().describe('是否包含已取消（status=cancelled）的日程，默认 false'),
  },
  async ({ includePast = false, includeDone = false, includeCancelled = false } = {}) => {
    try {
      const items = listSchedules(principalId, { includePast, includeDone, includeCancelled })
      if (!items.length) return { content: [{ type: 'text', text: '📅 暂无日程' }] }
      return {
        content: [{
          type: 'text',
          text: `📅 你的日程（${items.length}）\n\n${items.map(formatScheduleLine).join('\n\n')}`,
        }],
      }
    } catch (err) {
      return fail(err)
    }
  }
)

server.tool(
  'schedule__update',
  '修改当前用户自己的日程。修改时间或预计完成时间后会重新等待提醒与确认（按新的预计完成时间重新开始确认链）。只有主人明确确认完成时才能标 done（聊天里说“做完了”→ confirmReply="done"，App 里点完成同理），你不能自己推断完成；主人说“没做/还没”→ confirmReply="not_done"；主人说了新的完成时间（如“今晚做”“明天做”）就把 expectedDoneAt 一起改过去。可在 outcome 里记一句结果；不要为此写长期记忆。',
  {
    id: z.string().describe('日程 id，先用 schedule__list 查看'),
    title: z.string().optional(),
    startAt: z.string().optional().describe('本地时间字符串或 ISO 8601'),
    remindBeforeMinutes: z.number().int().min(0).max(10080).optional(),
    notes: z.string().optional(),
    status: z.enum(['pending', 'done', 'cancelled']).optional().describe('日程状态；done=已完成（仅主人确认后），cancelled=已取消，pending=恢复待办'),
    outcome: z.string().max(500).optional().describe('完成结果/简短备注（可选）'),
    priority: z.enum(['low', 'normal', 'high']).optional().describe('优先级，默认 normal'),
    estimatedMinutes: z.number().int().min(1).max(43200).optional().describe('重新预估耗时（分钟）'),
    expectedDoneAt: z.string().optional().describe('重新指定预计完成时间（本地时间或 ISO 8601）'),
    autoComplete: z.boolean().optional().describe('固定时间窗自动完成：true=到结束时间自动完成不询问（需同时有 expectedDoneAt=结束时间）；false=恢复普通完成确认'),
    confirmReply: z.enum(['done', 'not_done']).optional().describe('主人对完成确认询问的回答：done=确认完成，not_done=明确说没做完'),
  },
  async ({ id, ...updates } = {}) => {
    try {
      const item = updateSchedule(principalId, id, updates)
      return { content: [{ type: 'text', text: `✅ 已更新日程：${item.title}\n${formatScheduleLine(item)}` }] }
    } catch (err) {
      return fail(err)
    }
  }
)

server.tool(
  'schedule__delete',
  '删除当前用户自己的日程。',
  {
    id: z.string().describe('日程 id，先用 schedule__list 查看'),
  },
  async ({ id }) => {
    try {
      const item = deleteSchedule(principalId, id)
      return { content: [{ type: 'text', text: `✅ 已删除日程：${item.title}` }] }
    } catch (err) {
      return fail(err)
    }
  }
)

await server.connect(new StdioServerTransport())
