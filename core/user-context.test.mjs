import test from 'node:test'
import assert from 'node:assert/strict'
import { routineFor, normalizeRoutine, DEFAULT_ROUTINE } from './user-context.mjs'

const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi)

test('默认 work 模式：工作日按上班作息推算', () => {
  assert.equal(routineFor(at(2026, 12, 25, 10, 0)).key, 'working')
  assert.equal(routineFor(at(2026, 12, 25, 12, 30)).text, '午饭/午休')
  assert.equal(routineFor(at(2026, 12, 25, 15, 0)).key, 'working')
  assert.equal(routineFor(at(2026, 12, 25, 20, 0)).text, '下班放松')
  assert.equal(routineFor(at(2026, 12, 25, 2, 0)).key, 'sleeping')
  assert.equal(routineFor(at(2026, 12, 26, 15, 0)).text, '周末休闲')
})

test('free 模式：工作日不再默认上班，白天按休假空闲处理', () => {
  const free = { mode: 'free' }
  assert.equal(routineFor(at(2026, 12, 28, 10, 0), free).key, 'leisure')
  assert.equal(routineFor(at(2026, 12, 28, 15, 0), free).text, '休假')
  assert.equal(routineFor(at(2026, 12, 28, 8, 0), free).text, '起床/早餐')
  assert.equal(routineFor(at(2026, 12, 28, 2, 0), free).key, 'sleeping')
  assert.equal(routineFor(at(2026, 12, 26, 15, 0), free).text, '周末休闲')
})

test('作息时间可自定义，非法值回退默认', () => {
  const r = normalizeRoutine({ mode: 'free', sleepStart: '22:00', sleepEnd: '6:30', workStart: '99:99' })
  assert.equal(r.sleepStart, '22:00')
  assert.equal(r.sleepEnd, '06:30')
  assert.equal(r.workStart, DEFAULT_ROUTINE.workStart)
  assert.equal(routineFor(at(2026, 12, 28, 6, 45), r).text, '起床/早餐')
  assert.equal(routineFor(at(2026, 12, 28, 22, 30), r).key, 'sleeping')
})
