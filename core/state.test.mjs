import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  readDefinition,
  validateDefinition,
  FALLBACK_DEFINITION,
  evaluateState,
  buildStateCard,
  readState,
  writeState,
  prepareState,
  stateEvent,
  stateSet,
  sleepWindow,
  wakeTimeOn,
  markWorkEnded,
  isSleeping,
  stateFile,
  reloadStateDefinition,
} from './state.mjs'
import { workspaceDir } from './paths.mjs'

const def = readDefinition()
let seq = 0

function newPrincipal() {
  seq += 1
  return `_test_state_${process.pid}_${seq}`
}

function cleanup(id) {
  try { fs.rmSync(path.join(workspaceDir(id), '..'), { recursive: true, force: true }) } catch {}
}

function baseState(over = {}) {
  return {
    version: 1,
    mood: 0,
    energy: 50,
    affection: 50,
    nightInterruptions: 0,
    lastWakeupAt: null,
    grumpyUntil: null,
    driftTrend: 0,
    driftTrendUntil: null,
    lastDriftAt: null,
    lastEnergyAt: null,
    lastInterruptAt: null,
    events: [],
    lastHints: [],
    ...over,
  }
}

test('状态阈值：mood 映射到 7 档', () => {
  const now = new Date(2026, 11, 17, 12, 0, 0)
  const cases = [
    [2, 'super_happy'],
    [1.5, 'happy'],
    [0.9, 'pleased'],
    [0, 'calm'],
    [-0.5, 'meh'],
    [-1.5, 'annoyed'],
    [-2, 'angry'],
  ]
  for (const [mood, id] of cases) {
    const v = evaluateState(baseState({ mood, energy: 50 }), now, def)
    assert.equal(v.moodState.id, id)
  }
})

test('stateEvent：praise 改属性并记入最近事件', () => {
  const id = newPrincipal()
  try {
    const now = new Date(2026, 11, 17, 3, 0, 0) // 睡眠时段：stateEvent 只做时间结算，不计数打断
    const out = stateEvent(id, 'praise', { now })
    assert.equal(out.ok, true)
    assert.equal(out.state.mood, 0.9)
    assert.equal(out.state.affection, 52)
    assert.equal(out.state.energy, 80)
    assert.equal(out.state.events.at(-1).name, 'praise')
    assert.equal(out.state.events.at(-1).label, '被主人夸了')
    assert.throws(() => stateEvent(id, 'nope', { now }), /未知事件/)
  } finally {
    cleanup(id)
  }
})

test('stateSet：clamp 到属性范围', () => {
  const id = newPrincipal()
  try {
    const now = new Date(2026, 11, 17, 12, 0, 0)
    const out = stateSet(id, 'mood', 5, { reason: 'test', now })
    assert.equal(out.state.mood, 2)
    assert.equal(out.state.lastSet.attr, 'mood')
    assert.throws(() => stateSet(id, 'nope', 1, { now }), /attr/)
  } finally {
    cleanup(id)
  }
})

test('夜间打断：睡眠中聊天计数并扣属性，状态带睡眠被打断', () => {
  const id = newPrincipal()
  try {
    const now = new Date(2026, 11, 17, 3, 0, 0)
    writeState(id, baseState({ mood: 0, energy: 80 }))
    const p = prepareState(id, { isChat: true, now })
    assert.equal(p.state.nightInterruptions, 1)
    assert.equal(p.state.mood, -0.5)
    assert.equal(p.state.energy, 77)
    assert.ok(p.view.modifiers.some(m => m.id === 'sleeping'))
    assert.ok(p.view.modifiers.some(m => m.id === 'sleep_interrupted'))
    assert.equal(p.view.special, '睡眠被打断')
  } finally {
    cleanup(id)
  }
})

test('睡眠时段叫起来干活：wake_for_work 撤销打断并切为醒着，过了一点干完不切回睡眠', () => {
  const id = newPrincipal()
  try {
    const now = new Date(2026, 11, 17, 3, 0, 0) // 必在睡眠窗口内，离起床还早
    writeState(id, baseState({ mood: 0, energy: 80 }))
    // 这一轮进来先被当成夜间打断（和真实 prepareState 一致）
    const p = prepareState(id, { isChat: true, now })
    assert.equal(p.state.nightInterruptions, 1)
    assert.equal(p.state.mood, -0.5)
    assert.match(p.line, /wake_for_work/) // 状态卡里应给出睡眠时段处理协议

    // 模型判断是干活 → 切醒着，打断计罚被撤销
    const woke = stateEvent(id, 'wake_for_work', { now: new Date(now.getTime() + 5000) })
    assert.equal(woke.state.workAwake, true)
    assert.equal(woke.state.nightInterruptions, 0)
    assert.ok(Math.abs(woke.state.mood) < 1e-6, `mood=${woke.state.mood}`)
    assert.ok(Math.abs(woke.state.energy - 80) < 1e-6, `energy=${woke.state.energy}`)
    assert.ok(woke.view.modifiers.some(m => m.id === 'work_awake'))
    assert.ok(!woke.view.modifiers.some(m => m.id === 'sleeping'))
    assert.ok(!woke.state.events.some(e => e.name === 'night_interrupt'))
    assert.equal(woke.state.events.at(-1).name, 'wake_for_work')

    // 干活期间继续对话：不再算夜间打断
    const p2 = prepareState(id, { isChat: true, now: new Date(now.getTime() + 60_000) })
    assert.equal(p2.state.nightInterruptions, 0)
    assert.ok(Math.abs(p2.state.mood) < 1e-6, `mood=${p2.state.mood}`)
    assert.ok(p2.view.modifiers.some(m => m.id === 'work_awake'))
    assert.match(p2.line, /sleep_again/)

    // 凌晨 3 点干完活：过了一点，不直接切回睡眠，保持醒着喊困
    const back = stateEvent(id, 'sleep_again', { now: new Date(now.getTime() + 120_000) })
    assert.equal(back.state.workAwake, false)
    assert.equal(back.state.napAt, null)
    assert.equal(back.state.sleepPlan.startAt, null)
    assert.ok(!back.view.modifiers.some(m => m.id === 'sleeping'))
    assert.ok(back.view.modifiers.some(m => m.id === 'sleepy_late'))
    assert.notEqual(back.view.special, '回笼觉')
  } finally {
    cleanup(id)
  }
})

test('起床前被叫起来干活：干完回去睡才算回笼觉', () => {
  const id = newPrincipal()
  try {
    const day = new Date(2026, 11, 17, 12, 0, 0)
    const { wake } = wakeTimeOn(day, def)
    const now = new Date(wake - 30 * 60_000) // 起床前 30 分钟，仍在睡眠窗口内
    assert.ok(isSleeping(now, def))
    writeState(id, baseState({
      mood: 0, energy: 80,
      lastWakeupAt: new Date(wake - 24 * 3600_000).toISOString(),
      lastEnergyAt: now.toISOString(),
      lastDriftAt: now.toISOString(),
    }))
    prepareState(id, { isChat: true, now })
    stateEvent(id, 'wake_for_work', { now: new Date(now.getTime() + 5000) })
    const back = stateEvent(id, 'sleep_again', { now: new Date(now.getTime() + 60_000) })
    assert.equal(back.state.workAwake, false)
    assert.ok(back.state.napAt)
    assert.ok(back.view.modifiers.some(m => m.id === 'nap'))
    assert.ok(!back.view.modifiers.some(m => m.id === 'work_awake'))
    assert.equal(back.view.special, '回笼觉')
  } finally {
    cleanup(id)
  }
})

test('起床结算：睡醒回精力 + 心情增加（随机固定）', () => {
  const id = newPrincipal()
  const realRandom = Math.random
  try {
    const now = new Date(2026, 11, 17, 10, 0, 0)
    const { wake } = wakeTimeOn(now, def)
    writeState(id, baseState({
      mood: 0,
      energy: 20,
      lastWakeupAt: new Date(wake - 24 * 3600_000).toISOString(),
      lastEnergyAt: new Date(wake - 2 * 3600_000).toISOString(),
      lastDriftAt: now.toISOString(),
    }))
    Math.random = () => 0.5
    const p = prepareState(id, { isChat: true, now })
    // gain = 0.8 + 0.5*(1.5-0.8) = 1.15；0.5 不小于 badChance 0.25 → 不是自然起床气
    assert.ok(Math.abs(p.state.mood - 1.15) < 1e-6, `mood=${p.state.mood}`)
    assert.equal(p.state.lastWakeupAt, new Date(wake).toISOString())
    assert.ok(p.state.energy < 100 && p.state.energy > 70, `energy=${p.state.energy}`)
    assert.equal(p.state.nightInterruptions, 0)
  } finally {
    Math.random = realRandom
    cleanup(id)
  }
})

test('自然起床气：25% 分支进入 grumpy', () => {
  const id = newPrincipal()
  const realRandom = Math.random
  try {
    const now = new Date(2026, 11, 17, 10, 0, 0)
    writeState(id, baseState({
      mood: 0,
      energy: 50,
      lastWakeupAt: new Date(now.getTime() - 30 * 3600_000).toISOString(),
      lastDriftAt: now.toISOString(),
    }))
    Math.random = () => 0.1 // < 0.25 → 自然起床气
    const p = prepareState(id, { isChat: true, now })
    assert.ok(p.state.mood < 0)
    assert.ok(p.state.grumpyUntil)
    assert.equal(p.view.special, '起床气')
    assert.ok(p.view.modifiers.some(m => m.id === 'grumpy'))
  } finally {
    Math.random = realRandom
    cleanup(id)
  }
})

test('漂移：按小时补算且限制在 ±1（不推极端）', () => {
  const id = newPrincipal()
  try {
    const now = new Date(2026, 11, 17, 12, 0, 0)
    writeState(id, baseState({
      mood: 0,
      energy: 50,
      driftTrend: 1,
      driftTrendUntil: new Date(now.getTime() + 5 * 3600_000).toISOString(),
      lastDriftAt: new Date(now.getTime() - 3 * 3600_000).toISOString(),
      lastEnergyAt: now.toISOString(),
      lastWakeupAt: new Date(wakeTimeOn(now, def).wake).toISOString(),
    }))
    const p = prepareState(id, { isChat: true, now })
    // 3 小时正向漂移：0.24 ~ 0.54，且被限制在 1 以内
    assert.ok(p.state.mood >= 0.24 - 1e-6 && p.state.mood <= 0.54 + 1e-6, `mood=${p.state.mood}`)
    // 极端值只往 ±1 回落
    const st2 = baseState({
      mood: 2,
      driftTrend: -1,
      driftTrendUntil: new Date(now.getTime() + 5 * 3600_000).toISOString(),
      lastDriftAt: new Date(now.getTime() - 2 * 3600_000).toISOString(),
      lastEnergyAt: now.toISOString(),
      lastWakeupAt: new Date(wakeTimeOn(now, def).wake).toISOString(),
    })
    writeState(id, st2)
    const p2 = prepareState(id, { isChat: true, now })
    assert.ok(p2.state.mood < 2 && p2.state.mood >= 1, `mood=${p2.state.mood}`)
  } finally {
    cleanup(id)
  }
})

test('冷落：超过 8 小时没互动后补扣（最多 3 次），聊天后重置', () => {
  const id = newPrincipal()
  try {
    const now = new Date(2026, 11, 17, 12, 0, 0)
    const { wake } = wakeTimeOn(now, def)
    writeState(id, baseState({
      mood: 1,
      energy: 80,
      affection: 50,
      lastTalkAt: new Date(now.getTime() - 20 * 3600_000).toISOString(),
      lastWakeupAt: new Date(wake).toISOString(),
      lastEnergyAt: now.toISOString(),
      lastDriftAt: now.toISOString(),
    }))
    const p = prepareState(id, { isChat: true, now })
    // 20 小时未聊：afterHours 8 / repeat 8 → 2 次 ignored：mood -0.6，affection -2
    assert.ok(Math.abs(p.state.mood - 0.4) < 1e-6, `mood=${p.state.mood}`)
    assert.ok(Math.abs(p.state.affection - 48) < 1e-6, `aff=${p.state.affection}`)
    assert.equal(p.state.neglectCount, 0)
    assert.ok(p.state.events.some(e => e.name === 'ignored'))
    assert.equal(p.state.lastTalkAt, now.toISOString())
  } finally {
    cleanup(id)
  }
})

test('迁移：旧 mood.json 自动转 state.json', () => {
  const id = newPrincipal()
  try {
    const dir = workspaceDir(id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'mood.json'), JSON.stringify({
      mood: 1.5,
      driftTrend: 1,
      driftTrendUntil: new Date().toISOString(),
      lastWakeupAt: null,
      nightInterruptions: 0,
      grumpyUntil: null,
      updatedAt: new Date().toISOString(),
    }))
    const st = readState(id, def)
    assert.equal(st.mood, 1.5)
    assert.equal(st.energy, 80)
    assert.equal(st.affection, 50)
    assert.ok(fs.existsSync(stateFile(id)))
  } finally {
    cleanup(id)
  }
})

test('状态卡：含状态/精力/亲密度/表现/提示字段', () => {
  const now = new Date(2026, 11, 17, 12, 0, 0)
  const st = baseState({ mood: 1.9, energy: 85, affection: 64, events: [{ name: 'praise', at: now.toISOString(), label: '被主人夸了', effects: { mood: 0.9, affection: 2 }, reaction: '先别扭一下再露出高兴，不否认到底' }] })
  const v = evaluateState(st, now, def)
  const card = buildStateCard(st, v, { isChat: true, hints: ['动作落在耳朵上'], recentAssistant: ['（尾巴甩了甩）好的'], def })
  assert.match(card, /内部状态/)
  assert.match(card, /超级开心/)
  assert.match(card, /精力 85\/100/)
  assert.match(card, /亲密度 64\/100（亲近）/)
  assert.match(card, /最近事件/)
  assert.match(card, /事件反应/)
  assert.match(card, /表达提示/)
  assert.match(card, /通用规则/)
})

test('过 00:00 还在真干活：最后结束 + 5~30 分钟内入睡，12 点前干完不算', () => {
  const id = newPrincipal()
  const realRandom = Math.random
  try {
    // 晚上 9 点干完：不影响入睡，照旧 00:00-00:30 默认睡
    writeState(id, baseState({ energy: 100, mood: 0 }))
    const early = markWorkEnded(id, { now: new Date(2026, 11, 17, 21, 0, 0) })
    assert.equal(early.updated, false)

    const now = new Date(2026, 11, 18, 0, 10, 0)
    writeState(id, baseState({ energy: 100, mood: 0 }))
    Math.random = () => 0.5 // delay = 5 + 0.5*(30-5) = 17.5 分钟
    const out = markWorkEnded(id, { now })
    assert.equal(out.updated, true)
    assert.equal(out.nightKey, '2026-12-18')
    const start = Date.parse(out.startAt)
    assert.equal(Math.round((start - now.getTime()) / 60000), 18) // 17.5 分钟

    const st = readState(id, def)
    assert.equal(isSleeping(new Date(start - 60_000), def, st), false)
    assert.equal(isSleeping(new Date(start + 60_000), def, st), true)

    // 更晚又干了一次活（还在睡眠预备期里）：入睡时间跟着重排到更晚
    const later = new Date(2026, 11, 18, 0, 20, 0)
    const out2 = markWorkEnded(id, { now: later })
    assert.equal(out2.updated, true)
    assert.ok(Date.parse(out2.startAt) > Date.parse(out.startAt))
    assert.equal(isSleeping(new Date(start + 60_000), def, readState(id, def)), false)
  } finally {
    Math.random = realRandom
    cleanup(id)
  }
})

test('越困睡眠预备时间越短，但不短于最小值', () => {
  const id = newPrincipal()
  const realRandom = Math.random
  try {
    Math.random = () => 0.5
    writeState(id, baseState({ energy: 0, mood: 0 }))
    const low = markWorkEnded(id, { now: new Date(2026, 11, 18, 0, 5, 0) })
    assert.equal(Math.round(low.delayMin), 5) // 精力 0 → 只剩最小值 5 分钟
    writeState(id, baseState({ energy: 100, mood: 0 }))
    const high = markWorkEnded(id, { now: new Date(2026, 11, 18, 0, 5, 0) })
    assert.ok(high.delayMin > low.delayMin && high.delayMin <= 30)
  } finally {
    Math.random = realRandom
    cleanup(id)
  }
})

test('白天干活不安排入睡；默认入睡窗口是前一晚 23:00-23:30', () => {
  const id = newPrincipal()
  try {
    writeState(id, baseState({ energy: 80, mood: 0 }))
    const out = markWorkEnded(id, { now: new Date(2026, 11, 17, 15, 0, 0) })
    assert.equal(out.updated, false)

    const day = new Date(2026, 11, 18, 0, 10, 0)
    const { start, wake } = sleepWindow(day, def, readState(id, def))
    assert.ok(start >= new Date(2026, 11, 17, 23, 0, 0).getTime())
    assert.ok(start <= new Date(2026, 11, 17, 23, 30, 0).getTime())
    assert.equal(wake, wakeTimeOn(day, def).wake)
    // 23:00 之后就是睡觉时间了
    assert.equal(isSleeping(new Date(2026, 11, 17, 23, 40, 0), def, readState(id, def)), true)
  } finally {
    cleanup(id)
  }
})

test('过了一点干完活：不直接切回睡眠，只喊困', () => {
  const id = newPrincipal()
  try {
    const at = new Date(2026, 11, 18, 1, 10, 0)
    writeState(id, baseState({
      mood: 0, energy: 60, workAwake: true,
      sleepPlan: { nightKey: '2026-12-18', startAt: new Date(2026, 11, 18, 0, 10, 0).toISOString(), source: 'work', at: '' },
      lastWakeupAt: new Date(wakeTimeOn(at, def).wake - 24 * 3600_000).toISOString(),
      lastEnergyAt: at.toISOString(),
      lastDriftAt: at.toISOString(),
    }))
    const out = stateEvent(id, 'sleep_again', { now: at })
    assert.equal(out.state.workAwake, false)
    assert.equal(out.state.sleepPlan.startAt, null)
    assert.ok(!out.view.modifiers.some(m => m.id === 'sleeping' || m.id === 'nap'))
    assert.ok(out.view.modifiers.some(m => m.id === 'sleepy_late'))
    assert.equal(isSleeping(new Date(2026, 11, 18, 2, 0, 0), def, out.state), false)
  } finally {
    cleanup(id)
  }
})

test('reload 定义', () => {
  const out = reloadStateDefinition()
  assert.equal(out.ok, true)
  assert.ok(out.def.states.length === 7)
})

test('定义文件缺失：不抛错——有旧定义沿用旧定义，否则用内置兜底', () => {
  // 1) 从没成功读过的文件：退回内置兜底，兜底能通过校验、能正常求值
  const missing = path.join(os.tmpdir(), `jarvis-no-such-def-${process.pid}-${Date.now()}.json`)
  const fallback = readDefinition(missing)
  assert.equal(fallback, FALLBACK_DEFINITION)
  assert.equal(validateDefinition(fallback), true)
  const now = new Date(2026, 11, 18, 12, 0, 0)
  const view = evaluateState(baseState({ mood: 0.5, energy: 50 }), now, fallback)
  assert.ok(view.moodState.label)
  assert.ok(Number.isFinite(sleepWindow(now, fallback).start))

  // 2) 曾经读到过：文件被删后沿用上次有效定义
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-state-def-'))
  const tmpDef = path.join(dir, 'state-machine.json')
  try {
    fs.copyFileSync(path.join(import.meta.dirname, 'state-machine.json'), tmpDef)
    const first = readDefinition(tmpDef)
    assert.equal(first.states.length, def.states.length)
    fs.unlinkSync(tmpDef)
    const second = readDefinition(tmpDef)
    assert.equal(second.version, def.version)
    assert.equal(second.states.length, def.states.length)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
