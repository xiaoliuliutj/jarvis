import test from 'node:test'
import assert from 'node:assert/strict'
import { beginTurn, endTurn, interruptTurn, isTurnActive, getActiveTurn } from './turn-control.mjs'
import { run } from '../agents/agent.mjs'

test('interruptTurn：没有进行中的回合时返回 ok:false', () => {
  const pid = `_test_turn_none_${process.pid}`
  assert.equal(isTurnActive(pid), false)
  assert.equal(interruptTurn(pid).ok, false)
  assert.equal(getActiveTurn(pid), null)
})

test('beginTurn / interruptTurn / endTurn 生命周期', () => {
  const pid = `_test_turn_life_${process.pid}`
  const controller = beginTurn(pid, { source: 'app' })
  assert.equal(isTurnActive(pid), true)
  assert.equal(getActiveTurn(pid).source, 'app')

  const r = interruptTurn(pid)
  assert.equal(r.ok, true)
  assert.equal(controller.signal.aborted, true)
  // 重复打断保持幂等
  assert.equal(interruptTurn(pid).ok, true)

  endTurn(pid, controller)
  assert.equal(isTurnActive(pid), false)
  assert.equal(interruptTurn(pid).ok, false)
})

test('新回合替换旧 controller 后，旧回合迟到的 endTurn 不会注销新回合', () => {
  const pid = `_test_turn_swap_${process.pid}`
  const first = beginTurn(pid)
  const second = beginTurn(pid)
  endTurn(pid, first)
  assert.equal(isTurnActive(pid), true)
  endTurn(pid, second)
  assert.equal(isTurnActive(pid), false)
})

test('agent.run：开跑前已被打断 → 直接产出 interrupted 结果，不调用模型', async () => {
  const controller = new AbortController()
  controller.abort(new Error('user_interrupt'))
  const events = []
  for await (const ev of run('hello', { apiKey: 'test-key', abortController: controller })) {
    events.push(ev)
  }
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'result')
  assert.equal(events[0].interrupted, true)
  assert.equal(events[0].isError, false)
})
