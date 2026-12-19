#!/usr/bin/env node
/**
 * 账本统计脚本：读 userdata/<pid>/workspace/记账/账目.json
 *
 * 用法：
 *   node scripts/ledger-summary.mjs [--pid <principalId>] [--month YYYY-MM] [--json]
 *   - 不传 --month 统计全部；不传 --pid 时自动找唯一有账本的用户
 */
import fs from 'fs'
import path from 'path'
import { readLedger, summarizeLedger } from '../core/notify-ledger.mjs'
import { USERDATA_DIR } from '../core/paths.mjs'

function arg(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? String(process.argv[i + 1] || '') : ''
}

let pid = arg('--pid')
if (!pid) {
  try {
    const dirs = fs.readdirSync(USERDATA_DIR).filter(d =>
      fs.existsSync(path.join(USERDATA_DIR, d, 'workspace', '记账', '账目.json')))
    if (dirs.length === 1) pid = dirs[0]
  } catch {}
}
if (!pid) {
  console.error('用法: node scripts/ledger-summary.mjs --pid <principalId> [--month YYYY-MM] [--json]')
  process.exit(1)
}

const month = arg('--month')
const ledger = readLedger(pid)
const summary = summarizeLedger(ledger.entries, { month })

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(summary, null, 2))
  process.exit(0)
}

const title = month ? `${month} 月度账本` : '全部账本'
const lines = []
lines.push(`📒 ${title}`)
lines.push(`共 ${summary.count} 笔｜支出 ¥${summary.expense.toFixed(2)}｜收入 ¥${summary.income.toFixed(2)}`)
const cats = Object.entries(summary.byCategory).sort((a, b) => b[1].total - a[1].total)
for (const [cat, v] of cats) {
  const detail = Object.keys(v.details || {}).length
    ? `：${Object.entries(v.details).map(([k, val]) => `${k} ¥${val.toFixed(2)}`).join('、')}`
    : ''
  lines.push(`- ${cat} ¥${v.total.toFixed(2)}（${v.count} 笔）${detail}`)
}
console.log(lines.join('\n'))
