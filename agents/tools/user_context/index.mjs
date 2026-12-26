/**
 * 主人状态工具：查看 / 更新「主人在哪、在做什么」。
 * 数据在 userdata/<principalId>/user-context.json；日程提醒、主动联系和每轮对话会参考它。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import {
  ACTIVITY_KEYS,
  ACTIVITY_TEXT,
  formatUserContextLine,
  updateUserContext,
} from '../../../core/user-context.mjs'

const principalId = process.env.JARVIS_PRINCIPAL_ID
if (!principalId) throw new Error('缺少 JARVIS_PRINCIPAL_ID')

const server = new McpServer({ name: 'user_context', version: '1.0.0' })

function parseUntil(value) {
  if (!value) return undefined
  const t = new Date(String(value).trim().replace(' ', 'T')).getTime()
  if (!Number.isFinite(t)) return undefined
  return new Date(t).toISOString()
}

// 模型调用时字段可能写成「空字符串」表清空/不改，这里按 undefined 处理
function hasValue(v) {
  return v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '')
}

server.tool(
  'user_context',
  '查看或更新「主人状态」（主人在哪 + 在做什么 + 能不能打扰）。' +
  'action=get 查看；action=update 更新：activityKey/activityText 描述主人在干什么，city/district/address/lat/lon 更新位置，note 写备注。' +
  '主人说自己在哪、在做什么（“我在公司”“今天在家”“在加班”“累了”）时调用 update。',
  {
    action: z.enum(['get', 'update']).optional().describe('get=查看（默认）；update=更新'),
    activityKey: z.enum(ACTIVITY_KEYS).optional().describe('活动类型：working 上班 / commuting 通勤 / eating 吃饭 / resting 休息 / leisure 休闲 / sleeping 睡觉 / busy 忙（面试/考试/开会）/ out 外出 / unknown'),
    activityText: z.string().optional().describe('活动描述，如「在公司加班」'),
    activityUntil: z.string().optional().describe('预计持续到什么时候（YYYY-MM-DD HH:mm 或 ISO 8601）'),
    note: z.string().optional().describe('备注（如主人说累了/不舒服）'),
    city: z.string().optional().describe('城市'),
    district: z.string().optional().describe('区县'),
    address: z.string().optional().describe('地址描述'),
    lat: z.number().optional().describe('纬度'),
    lon: z.number().optional().describe('经度'),
    routineMode: z.enum(['work', 'free']).optional().describe('作息模式：work=工作日上班作息；free=休假/不上班（工作日不再默认上班，白天按空闲处理）'),
    sleepStart: z.string().optional().describe('作息：入睡时间 HH:MM（默认 23:30）'),
    sleepEnd: z.string().optional().describe('作息：起床时间 HH:MM（默认 07:00）'),
    workStart: z.string().optional().describe('作息：上班/活动开始时间 HH:MM（默认 09:30；free 模式用作起床/早餐结束点）'),
    workEnd: z.string().optional().describe('作息：下班时间 HH:MM（默认 19:00）'),
    lunchStart: z.string().optional().describe('作息：午饭开始 HH:MM（默认 12:00）'),
    lunchEnd: z.string().optional().describe('作息：午饭结束 HH:MM（默认 14:00）'),
    source: z.enum(['user', 'probe']).optional().describe('可选：来源，默认 user（主人说的）；定时探测传 probe'),
  },
  async (input = {}) => {
    const hasUpdate = [
      'activityKey', 'activityText', 'activityUntil', 'note',
      'city', 'district', 'address', 'lat', 'lon',
      'routineMode', 'sleepStart', 'sleepEnd', 'workStart', 'workEnd', 'lunchStart', 'lunchEnd',
    ].some(k => input[k] !== undefined)
    const action = input.action || (hasUpdate ? 'update' : 'get')
    const source = input.source || 'user'

    if (action === 'update') {
      const patch = {}
      const activity = {}
      if (hasValue(input.activityKey)) activity.key = input.activityKey
      if (hasValue(input.activityText)) activity.text = input.activityText
      if (hasValue(input.activityUntil)) activity.until = parseUntil(input.activityUntil)
      if (activity.key && !activity.text) activity.text = ACTIVITY_TEXT[activity.key] || ''
      if (Object.keys(activity).length) patch.activity = { ...activity, source }

      const location = {}
      if (hasValue(input.city)) location.city = input.city
      if (hasValue(input.district)) location.district = input.district
      if (hasValue(input.address)) location.address = input.address
      if (Number.isFinite(input.lat)) location.lat = input.lat
      if (Number.isFinite(input.lon)) location.lon = input.lon
      if (Object.keys(location).length) patch.location = { ...location, source }

      const routine = {}
      if (hasValue(input.routineMode)) routine.mode = input.routineMode
      if (hasValue(input.sleepStart)) routine.sleepStart = input.sleepStart
      if (hasValue(input.sleepEnd)) routine.sleepEnd = input.sleepEnd
      if (hasValue(input.workStart)) routine.workStart = input.workStart
      if (hasValue(input.workEnd)) routine.workEnd = input.workEnd
      if (hasValue(input.lunchStart)) routine.lunchStart = input.lunchStart
      if (hasValue(input.lunchEnd)) routine.lunchEnd = input.lunchEnd
      if (Object.keys(routine).length) patch.routine = routine

      if (input.note !== undefined) patch.note = input.note
      if (!Object.keys(patch).length) {
        return { content: [{ type: 'text', text: '❌ 没有可更新的字段（activityKey/activityText/activityUntil/note/city/district/address/lat/lon/routineMode 至少给一个）' }] }
      }
      updateUserContext(principalId, patch)
      return {
        content: [{ type: 'text', text: `✅ 已更新主人状态\n${formatUserContextLine(principalId)}` }],
      }
    }

    return {
      content: [{ type: 'text', text: formatUserContextLine(principalId) || '（尚无主人状态）' }],
    }
  }
)

await server.connect(new StdioServerTransport())
