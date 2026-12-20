import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { workspaceDir } from './paths.mjs'
import { readCrons } from './user-store.mjs'
import {
  addSchedule,
  readSchedules,
  writeSchedules,
  updateSchedule,
  markConfirmAsked,
  markConfirmSkipped,
} from './schedule-store.mjs'
import {
  prepareScheduleConfirm,
  finalizeScheduleConfirm,
} from './schedule.mjs'
import {
  scheduleConfirmTaskId,
  computeFirstConfirmAtMs,
  MAX_CONFIRM_SKIPS,
  MAX_CONFIRM_ASKS,
} from './schedule-cron.mjs'

let seq = 0

function newPrincipal() {
  seq += 1
  return `_test_schedule_confirm_${process.pid}_${seq}`
}

function cleanup(id) {
  try { fs.rmSync(path.join(workspaceDir(id), '..'), { recursive: true, force: true }) } catch {}
}

function forceNextConfirm(pid, id, ms) {
  const list = readSchedules(pid)
  const item = list.find(s => s.id === id)
  item.nextConfirmAt = new Date(ms).toISOString()
  writeSchedules(pid, list)
}

/** 建一条已经到点的日程（nextConfirmAt 设在 1 分钟前），方便直接触发确认 */
function makeDueSchedule(pid, extra = {}) {
  const s = addSchedule(pid, {
    title: extra.title || '测试事项',
    startAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
    estimatedMinutes: 30,
    notes: extra.notes,
  })
  forceNextConfirm(pid, s.id, Date.now() - 60_000)
  return s.id
}

function confirmCron(pid, id) {
  return readCrons(pid).find(t => t.id === scheduleConfirmTaskId(id)) || null
}

test('prepareScheduleConfirm 只拼 prompt，不提前记询问次数（可跳过）', () => {
  const pid = newPrincipal()
  try {
    const id = makeDueSchedule(pid, { notes: '进度 4/5，剩下两样明天做' })
    const prep = prepareScheduleConfirm(pid, { scheduleId: id })
    assert.equal(prep.action, 'ask')
    const item = readSchedules(pid).find(s => s.id === id)
    assert.equal(item.confirmCount, 0)
    assert.equal(item.confirmSkipCount, 0)
    assert.equal(item.status, 'pending')
    assert.ok(prep.prompt.includes('[SILENT]'))
    assert.ok(prep.prompt.includes('schedule__update'))
    assert.ok(prep.prompt.includes('第 1/3 次'))
    assert.ok(prep.prompt.includes('进度 4/5'))
  } finally { cleanup(pid) }
})

test('finalize(asked)：记一次询问并排下次任务', () => {
  const pid = newPrincipal()
  try {
    const id = makeDueSchedule(pid)
    const r = finalizeScheduleConfirm(pid, id, { skipped: false })
    assert.equal(r.action, 'asked')
    const item = readSchedules(pid).find(s => s.id === id)
    assert.equal(item.status, 'unconfirmed')
    assert.equal(item.confirmCount, 1)
    assert.equal(item.confirmSkipCount, 0)
    assert.ok(Date.parse(item.nextConfirmAt) > Date.now())
    const task = confirmCron(pid, id)
    assert.ok(task)
    assert.equal(task.schedule.at, Date.parse(item.nextConfirmAt))
  } finally { cleanup(pid) }
})

test('finalize(skipped)：不计询问次数，顺延到次日 10:00', () => {
  const pid = newPrincipal()
  try {
    const id = makeDueSchedule(pid)
    const r = finalizeScheduleConfirm(pid, id, { skipped: true })
    assert.equal(r.action, 'skipped')
    const item = readSchedules(pid).find(s => s.id === id)
    assert.equal(item.status, 'unconfirmed')
    assert.equal(item.confirmCount, 0)
    assert.equal(item.confirmSkipCount, 1)
    const next = new Date(item.nextConfirmAt)
    assert.equal(next.getHours(), 10)
    assert.equal(next.getMinutes(), 0)
    const tomorrow = new Date()
    tomorrow.setDate(tomorrow.getDate() + 1)
    assert.equal(next.getDate(), tomorrow.getDate())
    assert.ok(next.getTime() > Date.now())
    const task = confirmCron(pid, id)
    assert.ok(task)
    assert.equal(task.schedule.at, Date.parse(item.nextConfirmAt))
  } finally { cleanup(pid) }
})

test('连续跳过 MAX_CONFIRM_SKIPS 次停止询问，且不会按超时视为完成', () => {
  const pid = newPrincipal()
  try {
    const id = makeDueSchedule(pid)
    let now = Date.now()
    for (let i = 1; i <= MAX_CONFIRM_SKIPS; i += 1) {
      const r = markConfirmSkipped(pid, id, now)
      assert.ok(r)
      assert.equal(r.confirmSkipCount, i)
      assert.equal(r.confirmCount, 0)
      if (i < MAX_CONFIRM_SKIPS) now = Date.parse(r.nextConfirmAt)
    }
    const item = readSchedules(pid).find(s => s.id === id)
    assert.equal(item.status, 'unconfirmed')
    assert.equal(item.confirmSource, 'skipped')
    assert.ok(item.confirmStoppedAt)
    assert.equal(item.nextConfirmAt, null)
    assert.equal(confirmCron(pid, id), null)
    assert.equal(prepareScheduleConfirm(pid, { scheduleId: id }).action, 'skip')
  } finally { cleanup(pid) }
})

test('跳过后只改备注等字段：不覆盖顺延的 nextConfirmAt', () => {
  const pid = newPrincipal()
  try {
    const id = makeDueSchedule(pid)
    const skipped = markConfirmSkipped(pid, id, Date.now())
    assert.ok(skipped.nextConfirmAt)
    updateSchedule(pid, id, { notes: '补一句备注' })
    const after = readSchedules(pid).find(s => s.id === id)
    assert.equal(after.nextConfirmAt, skipped.nextConfirmAt)
    assert.equal(after.confirmSkipCount, 1)
    assert.equal(after.confirmCount, 0)
  } finally { cleanup(pid) }
})

test('回合里模型把 expectedDoneAt 改到未来：跳过结算不覆盖新时间', () => {
  const pid = newPrincipal()
  try {
    const id = makeDueSchedule(pid)
    const newExpectedIso = new Date(Date.now() + 3 * 3600_000).toISOString()
    updateSchedule(pid, id, { expectedDoneAt: newExpectedIso })
    const before = readSchedules(pid).find(s => s.id === id)
    assert.ok(Date.parse(before.nextConfirmAt) > Date.now() + 60_000)
    const r = finalizeScheduleConfirm(pid, id, { skipped: true })
    assert.equal(r.action, 'noop')
    const after = readSchedules(pid).find(s => s.id === id)
    assert.equal(after.nextConfirmAt, before.nextConfirmAt)
    assert.equal(after.confirmCount, 0)
    assert.equal(after.confirmSkipCount, 0)
    assert.equal(after.status, 'pending')
  } finally { cleanup(pid) }
})

test('询问成功后跳过计数清零；问满 3 次后再触发走超时视为完成', () => {
  const pid = newPrincipal()
  try {
    const id = makeDueSchedule(pid)
    markConfirmSkipped(pid, id, Date.now())
    let item = readSchedules(pid).find(s => s.id === id)
    assert.equal(item.confirmSkipCount, 1)
    // 到下次确认时间真的问了一次（用顺延后的时间当 now）
    const asked = markConfirmAsked(pid, id, Date.parse(item.nextConfirmAt))
    assert.ok(asked)
    assert.equal(asked.confirmCount, 1)
    assert.equal(asked.confirmSkipCount, 0)
    // 再问满剩下两次
    forceNextConfirm(pid, id, Date.now() - 60_000)
    markConfirmAsked(pid, id)
    forceNextConfirm(pid, id, Date.now() - 60_000)
    item = markConfirmAsked(pid, id)
    assert.equal(item.confirmCount, MAX_CONFIRM_ASKS)
    // 再触发：超时检查 → 视为完成
    forceNextConfirm(pid, id, Date.now() - 60_000)
    const prep = prepareScheduleConfirm(pid, { scheduleId: id })
    assert.equal(prep.action, 'timeout')
    const done = readSchedules(pid).find(s => s.id === id)
    assert.equal(done.status, 'done')
    assert.equal(done.confirmSource, 'timeout')
  } finally { cleanup(pid) }
})

test('首次确认避开起床问候窗口：07:00 顺延到 08:30', () => {
  const expected = new Date()
  expected.setHours(7, 0, 0, 0)
  const start = new Date(expected.getTime() - 3600_000)
  const at = new Date(computeFirstConfirmAtMs({
    startAt: start.toISOString(),
    expectedDoneAt: expected.toISOString(),
  }))
  assert.equal(at.getDate(), expected.getDate())
  assert.equal(at.getHours(), 8)
  assert.equal(at.getMinutes(), 30)
})

test('首次确认落在深夜：23:00 之后顺延到次日 08:30', () => {
  const expected = new Date()
  expected.setHours(23, 30, 0, 0)
  const start = new Date(expected.getTime() - 3600_000)
  const at = new Date(computeFirstConfirmAtMs({
    startAt: start.toISOString(),
    expectedDoneAt: expected.toISOString(),
  }))
  const nextDay = new Date(expected)
  nextDay.setDate(nextDay.getDate() + 1)
  assert.equal(at.getDate(), nextDay.getDate())
  assert.equal(at.getHours(), 8)
  assert.equal(at.getMinutes(), 30)
})

test('白天的确认时间不会被顺延', () => {
  const expected = new Date()
  expected.setHours(15, 0, 0, 0)
  const start = new Date(expected.getTime() - 3600_000)
  const at = new Date(computeFirstConfirmAtMs({
    startAt: start.toISOString(),
    expectedDoneAt: expected.toISOString(),
  }))
  assert.equal(at.getHours(), 15)
  assert.equal(at.getMinutes(), 0)
})
