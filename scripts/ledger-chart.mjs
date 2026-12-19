#!/usr/bin/env node
/**
 * 账本图表 CLI：生成本月分类占比 + 近 6 个月趋势 PNG。
 *
 * 用法：
 *   node scripts/ledger-chart.mjs [--pid <principalId>] [--month YYYY-MM] [--out <png路径>]
 *   - 不传 --month 用当前月；不传 --out 存到 <workspace>/记账/charts/账单-<YYYY-MM>.png
 */
import fs from 'fs'
import path from 'path'
import { renderLedgerChart } from '../core/ledger-chart.mjs'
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
  console.error('用法: node scripts/ledger-chart.mjs --pid <principalId> [--month YYYY-MM] [--out <png>]')
  process.exit(1)
}

const month = arg('--month')
const out = arg('--out')
const res = renderLedgerChart(pid, { month, outPath: out })
console.log(res.outPath)
