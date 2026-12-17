/**
 * 心情状态机工具：Jarvis 可以自己上报事件 / 直接设置属性 / 重新加载定义 / 查看状态。
 * 状态机定义在 core/state-machine.json，运行时状态在 workspace/state.json。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import {
  stateEvent,
  stateSet,
  stateStatus,
  reloadStateDefinition,
} from '../../../core/state.mjs'

const principalId = process.env.JARVIS_PRINCIPAL_ID
if (!principalId) throw new Error('缺少 JARVIS_PRINCIPAL_ID')

const server = new McpServer({ name: 'state', version: '1.0.0' })

server.tool(
  'state',
  'Jarvis 心情状态机：action=event 按事件表触发状态变化；set 直接设置属性（mood/energy/affection）；get 查看当前状态；reload 重新加载 core/state-machine.json 定义。常用事件：praise 被夸/感谢、care 关心、apologize 道歉/哄、headpat 摸头、gift 投喂/礼物、fun_chat 有趣话题/陪玩、promise_kept 兑现承诺、scold 被凶、command 命令式催促、tail_grab 抓尾巴、tease 被逗、boring 反复无聊问题、dirty 嫌脏、jealous 吃醋、wronged 被冤枉、broken_promise 违诺、ignored 被冷落、night_interrupt 夜间打断、wake_for_work 睡眠时段被叫起来干活（切为醒着并撤销打断计罚）、sleep_again 干完活回到回笼觉。本轮有明确情绪事件时调用一次 event；普通任务不用调用。睡眠时段收到工作事务：先 event=wake_for_work 再干活，干完 event=sleep_again；闲聊/玩耍则不用切醒着。',
  {
    action: z.enum(['event', 'set', 'get', 'reload']).describe('要执行的操作'),
    name: z.string().optional().describe('event 专用：事件名，例如 praise'),
    attr: z.enum(['mood', 'energy', 'affection']).optional().describe('set 专用：属性名'),
    value: z.number().optional().describe('set 专用：新数值'),
    reason: z.string().max(200).optional().describe('event/set 的简短原因或说明'),
  },
  async (args) => {
    try {
      if (args.action === 'event') {
        if (!args.name) throw new Error('action=event 需要 name')
        const out = stateEvent(principalId, String(args.name).trim(), { note: args.reason || '' })
        return { content: [{ type: 'text', text: out.text }] }
      }
      if (args.action === 'set') {
        if (!args.attr) throw new Error('action=set 需要 attr')
        if (args.value === undefined || args.value === null) throw new Error('action=set 需要 value')
        const out = stateSet(principalId, args.attr, args.value, { reason: args.reason || '' })
        return { content: [{ type: 'text', text: out.text }] }
      }
      if (args.action === 'reload') {
        const out = reloadStateDefinition()
        return { content: [{ type: 'text', text: out.text }] }
      }
      const out = stateStatus(principalId)
      return { content: [{ type: 'text', text: out.text }] }
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `❌ ${err.message}` }] }
    }
  }
)

await server.connect(new StdioServerTransport())
