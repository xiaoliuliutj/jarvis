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
import { readLedger, summarizeLedger, formatSummaryText, computeBudgetStatus, monthKeyOf } from '../core/notify-ledger.mjs'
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
const budget = month ? computeBudgetStatus(ledger, month) : computeBudgetStatus(ledger, monthKeyOf())

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ ...summary, budget }, null, 2))
  process.exit(0)
}

console.log(formatSummaryText(summary, { month, budget: month ? budget : null }))
