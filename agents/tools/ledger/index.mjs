/**
 * 账本工具（系统工具）：查账、补录、纠错、删除、预算、图表。
 * 账本由手机支付通知 / 银行短信自动入账（core/notify-ledger.mjs），
 * 这里给 Jarvis 提供对话里的查询与手工维护能力。
 * 只作用于 JARVIS_PRINCIPAL_ID 自己的账本 workspace/记账/账目.json。
 */
import path from 'path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import {
  readLedger,
  summarizeLedger,
  monthKeyOf,
  computeBudgetStatus,
  formatSummaryText,
  formatEntryLine,
  listLedgerEntries,
  addManualEntry,
  updateLedgerEntry,
  deleteLedgerEntry,
  setMonthlyBudget,
  getBudgetStatus,
} from '../../../core/notify-ledger.mjs'
import { outboxDir } from '../../../core/paths.mjs'
import { renderLedgerChart } from '../../../core/ledger-chart.mjs'

const principalId = process.env.JARVIS_PRINCIPAL_ID
if (!principalId) throw new Error('缺少 JARVIS_PRINCIPAL_ID')

const server = new McpServer({ name: 'ledger', version: '1.0.0' })

function ok(text) {
  return { content: [{ type: 'text', text }] }
}
function fail(err) {
  return { isError: true, content: [{ type: 'text', text: `❌ ${err?.message || err}` }] }
}

server.tool(
  'ledger',
  '记账本工具（手机支付通知/银行短信自动记账的配套）。' +
  'action=summary 按月份统计（支出/收入/分类排行/预算进度，month 默认本月，传 "all" 看全部）；' +
  'action=list 查明细（可按 month/category/keyword/direction 筛选，返回带 id 的账目行）；' +
  'action=add 手动补录一笔（现金消费、漏记的，amount 必填；不填 category 会按商户/备注自动分类）；' +
  'action=update 修改一笔（id + 要改的字段：amount/direction/merchant/category/detail/time/note）；' +
  'action=delete 删除一笔（id）；' +
  'action=budget 查看预算，传 monthly 设置月预算（超过时自动提醒一次，0=取消）；' +
  'action=chart 生成当月账单图表（分类环形图+近6月趋势）并直接发回给主人。' +
  '用法示例：主人问「这个月花了多少/餐饮花了多少」→ summary；「昨天那笔记错了」→ list 找 id → update；「现金买菜 20」→ add。',
  {
    action: z.enum(['summary', 'list', 'add', 'update', 'delete', 'budget', 'chart']).describe('操作类型'),
    month: z.string().optional().describe('月份 YYYY-MM；summary/chart 默认当前月，summary 可用 "all" 统计全部'),
    category: z.string().optional().describe('list 筛选：分类（餐饮/交通出行/购物/娱乐/医疗/学习/人情/其他）'),
    keyword: z.string().optional().describe('list 筛选：关键词（商户/备注/分类/渠道）'),
    direction: z.enum(['expense', 'income']).optional().describe('list 筛选：expense 支出 / income 收入'),
    limit: z.number().int().min(1).max(200).optional().describe('list 返回条数，默认 20'),
    id: z.string().optional().describe('update / delete 必填：账目 id（形如 led_xxxxxxxx）'),
    amount: z.number().positive().optional().describe('add 必填 / update 可选：金额（元）'),
    merchant: z.string().optional().describe('商户/对象，如「美团」「北京地铁」'),
    detail: z.string().optional().describe('子类，如「外卖/餐饮」「打车」'),
    time: z.string().optional().describe('时间（本地 "YYYY-MM-DD HH:mm" 或 ISO 8601），不传=现在'),
    note: z.string().optional().describe('备注'),
    monthly: z.number().nonnegative().optional().describe('budget 专用：月预算金额（元），0=取消；不传=查看'),
  },
  async (args) => {
    try {
      switch (args.action) {
        case 'summary': {
          const month = args.month === 'all' ? 'all' : (args.month || monthKeyOf())
          const ledger = readLedger(principalId)
          const summary = summarizeLedger(ledger.entries, { month: month === 'all' ? '' : month })
          const budget = month === 'all' ? null : computeBudgetStatus(ledger, month)
          return ok(formatSummaryText(summary, { month, budget }))
        }
        case 'list': {
          const list = listLedgerEntries(principalId, {
            month: args.month || '',
            category: args.category || '',
            keyword: args.keyword || '',
            direction: args.direction || '',
            limit: args.limit || 20,
          })
          if (!list.length) return ok('没有符合条件的账目。')
          const lines = list.map(formatEntryLine)
          return ok(`共 ${list.length} 条（最新在前）：\n${lines.join('\n')}`)
        }
        case 'add': {
          if (args.amount === undefined) return fail('add 需要 amount（金额，元）')
          const { entry, budgetText } = addManualEntry(principalId, {
            amount: args.amount,
            direction: args.direction,
            merchant: args.merchant,
            category: args.category,
            detail: args.detail,
            time: args.time,
            note: args.note,
          })
          let text = `✅ 已补录：${formatEntryLine(entry)}`
          if (budgetText) text += `\n${budgetText}`
          return ok(text)
        }
        case 'update': {
          if (!args.id) return fail('update 需要 id')
          const patch = {}
          for (const k of ['amount', 'direction', 'merchant', 'category', 'detail', 'time', 'note']) {
            if (args[k] !== undefined) patch[k] = args[k]
          }
          const { entry, budgetText } = updateLedgerEntry(principalId, args.id, patch)
          let text = `✅ 已修改：${formatEntryLine(entry)}`
          if (budgetText) text += `\n${budgetText}`
          return ok(text)
        }
        case 'delete': {
          if (!args.id) return fail('delete 需要 id')
          const entry = deleteLedgerEntry(principalId, args.id)
          return ok(`🗑️ 已删除：${formatEntryLine(entry)}`)
        }
        case 'budget': {
          if (args.monthly === undefined) {
            const st = getBudgetStatus(principalId, monthKeyOf())
            if (!st.monthly) return ok('还没设置月预算。用 action=budget, monthly=<金额> 设置（0 取消）。')
            const state = st.exceeded
              ? `⚠️ 已超支 ¥${(st.spent - st.monthly).toFixed(2)}`
              : `剩余 ¥${st.remaining.toFixed(2)}`
            return ok(`本月预算 ¥${st.monthly.toFixed(2)}｜已花 ¥${st.spent.toFixed(2)}（已用 ${st.percent}%）｜${state}`)
          }
          setMonthlyBudget(principalId, args.monthly)
          const st = getBudgetStatus(principalId, monthKeyOf())
          if (!st.monthly) return ok('✅ 已取消月度预算。')
          const tail = st.exceeded
            ? `⚠️ 按当前支出已经超支 ¥${(st.spent - st.monthly).toFixed(2)}`
            : `本月已花 ¥${st.spent.toFixed(2)}，还剩 ¥${st.remaining.toFixed(2)}`
          return ok(`✅ 已设月预算 ¥${st.monthly.toFixed(2)}，超过时会自动提醒一次（每月最多一次）。${tail}`)
        }
        case 'chart': {
          const month = /^\d{4}-\d{2}$/.test(String(args.month || '')) ? args.month : monthKeyOf()
          const out = path.join(outboxDir(principalId), `账单-${month}.png`)
          const res = renderLedgerChart(principalId, { month, outPath: out })
          return ok(`✅ 已生成 ${res.month} 账单图表并放入发件箱（本轮结束后会自动发回给主人）：${res.outPath}\n当月支出 ¥${res.summary.expense.toFixed(2)}，共 ${res.summary.count} 笔。`)
        }
        default:
          return fail('未知 action')
      }
    } catch (err) {
      return fail(err)
    }
  }
)

await server.connect(new StdioServerTransport())
