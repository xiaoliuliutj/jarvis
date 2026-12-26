/**
 * Claude Agent SDK 常驻会话。
 *
 * 每轮都新起一个 query() 会重新拉起 claude CLI 子进程和全部 MCP 工具子进程
 * （每个 Jarvis 工具一个 node 进程），固定开销 6~8 秒，用户每条消息都要等。
 *
 * 这里用 SDK 的 streaming input 模式把 CLI 进程在回合之间保活：
 *   - runTurn(prompt) 把用户消息推进同一条输入流，按 SDK 的 result 消息划分回合
 *   - 空闲超时 / 配置变化 / 用户打断 / 消费方异常退出时 dispose，并杀掉整棵子进程树
 *   - 读循环只转发旧实现关心的三类消息（system/init、assistant、result），其余忽略
 */

import { query } from '@anthropic-ai/claude-agent-sdk'
import { spawn } from 'node:child_process'
import fs from 'fs'

/**
 * 打断时把 CLI 子进程连同它启动的工具进程（Bash 里跑的 sleep/node/构建等）一起杀掉。
 * SDK 自己只结束 CLI 进程本身，工具子进程会变成孤儿继续跑，所以这里按 pid 杀整棵进程树。
 * 拿不到 pid（SDK 换了实现）时静默跳过，仍由 SDK 的 abort 负责停掉回合。
 */
export function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      killer.on('error', () => {})
      killer.unref?.()
    } else {
      try { process.kill(pid, 'SIGTERM') } catch {}
      const killer = spawn('pkill', ['-TERM', '-P', String(pid)], { stdio: 'ignore' })
      killer.on('error', () => {})
      killer.unref?.()
    }
  } catch {}
}

/** 推入式输入流：保持打开，runTurn 每回合往里塞一条 user 消息。 */
function createInputChannel() {
  const queue = []
  let resolveNext = null
  let closed = false
  return {
    push(text) {
      if (closed) return false
      const message = {
        type: 'user',
        session_id: '',
        message: { role: 'user', content: [{ type: 'text', text: String(text ?? '') }] },
        parent_tool_use_id: null,
      }
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = null
        resolve({ value: message, done: false })
      } else {
        queue.push(message)
      }
      return true
    },
    close() {
      if (closed) return
      closed = true
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = null
        resolve({ value: undefined, done: true })
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length) return Promise.resolve({ value: queue.shift(), done: false })
          if (closed) return Promise.resolve({ value: undefined, done: true })
          return new Promise((resolve) => { resolveNext = resolve })
        },
        return() { return Promise.resolve({ value: undefined, done: true }) },
        throw(err) { return Promise.reject(err) },
      }
    },
  }
}

const CLOSE_WAIT_MS = 3000

export class AgentSession {
  /**
   * @param {object} init
   * @param {object} init.sdkOptions        传给 SDK query() 的选项（不含 prompt/abortController/onProcessSpawned）
   * @param {string|null} init.resumeSessionId
   * @param {Function|null} init.reloadMcpServers  工具热加载回调：返回最新的 mcpServers 配置
   * @param {string|null} init.signalFile   工具热加载信号文件
   * @param {number} init.idleMs            回合结束后保活多久（0 = 不自动回收）
   * @param {Function|null} init.onDispose
   * @param {Function|null} init.onMcpReloaded
   */
  constructor({
    sdkOptions = {},
    resumeSessionId = null,
    reloadMcpServers = null,
    signalFile = null,
    idleMs = 0,
    onDispose = null,
    onMcpReloaded = null,
  } = {}) {
    this.reloadMcpServers = typeof reloadMcpServers === 'function' ? reloadMcpServers : null
    this.signalFile = signalFile
    this.idleMs = Number(idleMs) > 0 ? Number(idleMs) : 0
    this.onDispose = onDispose
    this.onMcpReloaded = onMcpReloaded

    this.dead = false
    this.disposed = false
    this.busy = false
    this.activeSessionId = resumeSessionId || null
    this.cliPid = null
    this.currentTurn = null
    this.idleTimer = null
    this.signalWatcher = null
    this.disposeReason = ''
    this.resolveClosed = null
    this.closedPromise = new Promise((resolve) => { this.resolveClosed = resolve })

    this.abortController = new AbortController()
    this.input = createInputChannel()

    this.q = query({
      prompt: this.input,
      options: {
        ...sdkOptions,
        ...(resumeSessionId ? { resume: resumeSessionId } : {}),
        abortController: this.abortController,
        onProcessSpawned: (pid) => { if (Number.isInteger(pid)) this.cliPid = pid },
      },
    })

    this.reader = this.readLoop()
    this.watchReloadSignal()
  }

  async getContextUsage() {
    if (this.disposed || typeof this.q?.getContextUsage !== 'function') return null
    return this.q.getContextUsage({ detail: 'summary' })
  }

  /**
   * 跑一个回合：把 prompt 推进输入流，按顺序产出 SDK 消息，直到本回合的 result。
   * 消费方在 result 分支拿到需要的东西后 return 即可；提前 break/return 视为异常退出，会销毁会话。
   * 回合被 abortController 打断时：关闭会话、结束产出（不抛错），由上层按 interrupted 收尾。
   */
  async *runTurn(prompt, { abortController = null } = {}) {
    if (this.disposed || this.dead) throw new Error('Agent 会话已关闭')
    if (this.currentTurn || this.busy) throw new Error('Agent 会话正忙')
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }

    const turn = {
      queue: [],
      resultSeen: false,
      ended: false,
      aborted: false,
      error: null,
      resolveWake: null,
    }
    this.currentTurn = turn
    this.busy = true

    const wake = () => {
      if (turn.resolveWake) {
        const resolve = turn.resolveWake
        turn.resolveWake = null
        resolve()
      }
    }
    turn.wake = wake

    const onAbort = () => {
      if (turn.aborted) return
      turn.aborted = true
      this.dispose('turn-abort')
    }
    if (abortController) {
      if (abortController.signal.aborted) onAbort()
      else abortController.signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      if (!this.disposed && !this.input.push(prompt)) throw new Error('Agent 会话已关闭')
      while (true) {
        if (turn.queue.length) {
          yield turn.queue.shift()
          continue
        }
        if (turn.ended) {
          if (turn.error) throw turn.error
          return
        }
        if (this.disposed && !turn.ended) {
          // dispose 时一定会收尾当前回合；这里兜底防止悬挂
          return
        }
        await new Promise((resolve) => { turn.resolveWake = resolve })
      }
    } finally {
      abortController?.signal?.removeEventListener('abort', onAbort)
      if (this.currentTurn === turn) {
        this.currentTurn = null
        this.busy = false
      }
      if (turn.resultSeen && !turn.aborted && !this.disposed) {
        this.scheduleIdleDispose()
      } else if (!turn.resultSeen && !turn.aborted && !this.disposed) {
        // 消费方在拿到 result 之前退出：会话状态不可信，直接回收
        this.dispose('consumer-closed')
      }
    }
  }

  /** 结束当前回合（可能被 dispose 多处调用，幂等）。 */
  endCurrentTurn({ aborted = false, error = null } = {}) {
    const turn = this.currentTurn
    if (!turn || turn.ended) return
    turn.ended = true
    if (aborted) turn.aborted = true
    if (!turn.resultSeen && error) turn.error = error
    turn.wake?.()
  }

  handleMessage(msg) {
    const type = msg?.type
    if (type === 'system') {
      if (msg.subtype !== 'init') return
      if (msg.session_id) this.activeSessionId = msg.session_id
    } else if (type !== 'assistant' && type !== 'result') {
      // 与旧的单回合实现一致：只处理 init / assistant / result，其余（user/tool_progress/thinking_tokens…）忽略
      return
    }

    const turn = this.currentTurn
    if (!turn || turn.resultSeen) {
      // 没有进行中的回合（例如空闲时 CLI 自己跑了一轮后台任务通知）：忽略，不误当成本回合事件
      if (type === 'result' || type === 'assistant') {
        console.warn('[agent-session] 空闲时收到未请求的 SDK 消息，已忽略:', type, msg.subtype || '')
      }
      return
    }
    turn.queue.push(msg)
    if (type === 'result') {
      turn.resultSeen = true
      turn.ended = true
    }
    turn.wake?.()
  }

  async readLoop() {
    let failure = null
    try {
      for await (const msg of this.q) this.handleMessage(msg)
    } catch (err) {
      failure = err
    } finally {
      if (!this.disposed) {
        const aborted = this.abortController.signal.aborted
        this.dispose(aborted ? 'aborted' : 'eof', failure)
      } else if (this.currentTurn) {
        const aborted = this.disposeReason === 'turn-abort' || this.disposeReason === 'aborted'
        this.endCurrentTurn({ aborted, error: aborted ? null : (failure || new Error('Agent 会话已结束')) })
      }
      this.resolveClosed?.()
    }
  }

  watchReloadSignal() {
    if (!this.signalFile || !this.reloadMcpServers) return
    try {
      if (!fs.existsSync(this.signalFile)) fs.writeFileSync(this.signalFile, '', 'utf-8')
    } catch {}
    let lastSignal = ''
    try {
      this.signalWatcher = fs.watch(this.signalFile, async () => {
        if (this.disposed) return
        try {
          const sig = fs.readFileSync(this.signalFile, 'utf-8').trim()
          if (sig === lastSignal) return
          lastSignal = sig
          const servers = await this.reloadMcpServers()
          if (this.disposed) return
          await this.q.setMcpServers(servers || {})
          this.onMcpReloaded?.(servers || {})
        } catch (err) {
          console.error('[agent] 工具热加载失败:', err.message)
        }
      })
    } catch (err) {
      console.warn('[agent] 无法监听工具热加载信号:', err.message)
    }
  }

  scheduleIdleDispose() {
    if (!this.idleMs || this.disposed) return
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.dispose('idle')
    }, this.idleMs)
    this.idleTimer.unref?.()
  }

  /**
   * 关闭会话：结束当前回合、杀 CLI 进程树、释放 MCP 子进程。同步部分立刻生效；
   * 需要等读循环退出时用 disposeAsync()。
   */
  dispose(reason = 'dispose', failure = null) {
    if (this.disposed) return
    this.disposed = true
    this.dead = true
    this.disposeReason = reason
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }
    try { this.signalWatcher?.close() } catch {}
    this.signalWatcher = null

    const aborted = reason === 'turn-abort' || reason === 'aborted'
    if (this.currentTurn) {
      this.endCurrentTurn({
        aborted,
        error: aborted ? null : (failure || new Error(`Agent 会话已关闭（${reason}）`)),
      })
    }

    try { this.onDispose?.(this) } catch {}
    killProcessTree(this.cliPid)
    try { this.abortController.abort(new Error(reason)) } catch {}
    this.input.close()
  }

  async disposeAsync(reason = 'dispose') {
    this.dispose(reason)
    await Promise.race([
      this.closedPromise,
      new Promise((resolve) => {
        const timer = setTimeout(resolve, CLOSE_WAIT_MS)
        timer.unref?.()
      }),
    ])
  }
}
