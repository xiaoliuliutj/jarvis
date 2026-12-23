/**
 * 回合中断控制。
 *
 * 每个 principal 同一时刻只有一个进行中的 runTurn（由 conversation 的 principal 锁保证）。
 * 这里登记它的 AbortController，供「打断」入口（PC 按钮 / App 按钮 / HTTP 接口）随时中止：
 *   - beginTurn(principalId, { source }) → 回合开始时注册，返回本回合的 AbortController
 *   - endTurn(principalId, controller)   → 回合结束时只注销自己的那个 controller
 *   - interruptTurn(principalId)         → 中止当前回合（没有进行中的回合时返回 { ok:false }）
 */

const activeTurns = new Map() // principalId -> { controller, startedAt, source }

export function beginTurn(principalId, { source = 'chat' } = {}) {
  const controller = new AbortController()
  activeTurns.set(principalId, { controller, startedAt: Date.now(), source })
  return controller
}

export function endTurn(principalId, controller) {
  const current = activeTurns.get(principalId)
  if (current && current.controller === controller) activeTurns.delete(principalId)
}

export function interruptTurn(principalId) {
  const current = activeTurns.get(principalId)
  if (!current) return { ok: false, error: '当前没有进行中的回合' }
  if (!current.controller.signal.aborted) {
    current.controller.abort(new Error('user_interrupt'))
  }
  return { ok: true }
}

export function isTurnActive(principalId) {
  return activeTurns.has(principalId)
}

export function getActiveTurn(principalId) {
  const current = activeTurns.get(principalId)
  if (!current) return null
  return { startedAt: current.startedAt, source: current.source, aborted: current.controller.signal.aborted }
}
