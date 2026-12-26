/**
 * Claude Code Agent
 *
 * 这一层只负责“调用 Claude Agent SDK 并产出事件”，不再负责：
 *   - 读取全局记忆 / 用户记忆（由 core/prompt 注入）
 *   - 会话存储（由 core/user-store + core/conversation 负责）
 *   - 工具注册（由 core/tools 注入 mcpServers）
 *   - 权限规则（由 core/permissions 注入 canUseTool）
 *
 * 插件接口：
 *   name / description / models / permissionModes
 *   run(prompt, options) -> async generator
 *     yield { type: 'session', sessionId }   // init 阶段尽早返回会话 ID
 *     yield { type: 'tool',   name, input }
 *     yield { type: 'text',   text }
 *     yield { type: 'memory', action, entry }
 *     yield { type: 'result', text, cost, turns, isError, sessionId }
 */

import path from 'path'
import crypto from 'crypto'
import { AgentSession } from './agent-session.mjs'

export const AUTO_COMPACT_WINDOW = 1000000

// 常驻会话保活时长：回合结束后这段时间内再发消息不再重新拉起 CLI 和 MCP 工具进程。
// 0 表示不保活（等价旧行为）；可用 JARVIS_AGENT_IDLE_MS 覆盖。
const WARM_SESSION_IDLE_MS = (() => {
  const raw = process.env.JARVIS_AGENT_IDLE_MS
  if (raw !== undefined && raw !== '') {
    const value = Number(raw)
    if (Number.isFinite(value) && value >= 0) return value
  }
  return 5 * 60 * 1000
})()

// 每个工作区（= 每个 principal）最多保活一个 CLI 会话
const warmSessions = new Map() // cwd -> { session, configFp, mcpFp }

function hashText(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex')
}

/** 决定常驻会话能否复用的配置指纹（不含每回合变化的 prompt/displayText/contextHints）。 */
function sessionFingerprint({ cwd, model, apiKey, baseUrl, authMode, agentEnv, systemPrompt, builtinTools, disallowedTools, mcpServers }) {
  const configFp = hashText(JSON.stringify({
    cwd: cwd || '',
    model: model || '',
    apiKey: apiKey || '',
    baseUrl: baseUrl || '',
    authMode: authMode || '',
    agentEnv: agentEnv || {},
    systemPrompt: systemPrompt || '',
    builtinTools: builtinTools || null,
    disallowedTools: disallowedTools || null,
  }))
  const mcpFp = hashText(JSON.stringify(mcpServers || {}))
  return { configFp, mcpFp }
}

async function acquireWarmSession(options, fingerprint) {
  const cwdKey = options.cwd || '__default__'
  const resumeSessionId = options.resumeSessionId || null
  const existing = warmSessions.get(cwdKey) || null
  const canReuse = !!(
    existing
    && !existing.session.disposed
    && !existing.session.busy
    && existing.configFp === fingerprint.configFp
    && existing.mcpFp === fingerprint.mcpFp
    && resumeSessionId
    && existing.session.activeSessionId === resumeSessionId
  )
  if (canReuse) return existing.session

  if (existing) {
    warmSessions.delete(cwdKey)
    await existing.session.disposeAsync('config-changed')
  }

  const sdkOptions = {
    cwd: options.cwd,
    model: options.model,
    permissionMode: 'default',
    ...(Array.isArray(options.builtinTools) ? { tools: options.builtinTools } : {}),
    ...(Array.isArray(options.disallowedTools) && options.disallowedTools.length
      ? { disallowedTools: options.disallowedTools }
      : {}),
    env: options.env,
    // 默认 SDK 会把首轮 system prompt 快照下来，后续 resume 即使传入新内容也不生效。
    // Jarvis 的人设/长期记忆/当前时间需要每轮刷新，所以显式关闭快照。
    ...(options.systemPrompt
      ? { systemPrompt: { type: 'custom', prompt: options.systemPrompt, snapshot: false } }
      : {}),
    mcpServers: options.mcpServers || {},
    canUseTool: options.canUseTool,
  }

  const entry = { session: null, configFp: fingerprint.configFp, mcpFp: fingerprint.mcpFp }
  const session = new AgentSession({
    sdkOptions,
    resumeSessionId,
    reloadMcpServers: options.reloadMcpServers || null,
    signalFile: SIGNAL_FILE,
    idleMs: WARM_SESSION_IDLE_MS,
    onDispose: () => {
      if (warmSessions.get(cwdKey) === entry) warmSessions.delete(cwdKey)
    },
    onMcpReloaded: (servers) => {
      entry.mcpFp = hashText(JSON.stringify(servers || {}))
    },
  })
  entry.session = session
  warmSessions.set(cwdKey, entry)
  return session
}

/** 进程退出前收尾：杀掉所有常驻会话的 CLI 进程树（同步触发 taskkill/pkill）。 */
export function killAllWarmSessions(reason = 'shutdown') {
  const entries = [...warmSessions.values()]
  warmSessions.clear()
  for (const entry of entries) {
    try { entry.session.dispose(reason) } catch {}
  }
  return entries
}

/** 等待所有常驻会话的读循环退出（bridge 优雅关闭时用，带超时）。 */
export async function disposeAllWarmSessions(reason = 'shutdown') {
  const entries = killAllWarmSessions(reason)
  await Promise.all(entries.map((entry) => Promise.race([
    entry.session.closedPromise,
    new Promise((resolve) => { const timer = setTimeout(resolve, 3000); timer.unref?.() }),
  ]).catch(() => {})))
}

export const name = 'Claude Code'
export const description = '基于 Claude Agent SDK，内置完整 Claude Code 工具集（Read/Bash/Edit/Grep/Glob…）'

export const models = [
  { id: 'claude-opus-5-5',   label: 'Opus 5.5',   desc: '最强 · $4/$20',    default: false },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', desc: '均衡 · $2/$10',    default: true  },
  { id: 'claude-haiku-5-5',  label: 'Haiku 5.5',  desc: '快速 · $0.1/$0.5', default: false },
]

export const permissionModes = [
  { id: 'default', label: '规则控制（core/permissions）' },
]

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const MEMORY_TRIGGER_RE = /记住|记一下|别忘了|记录一下|remember\s+that|make\s+a\s+note/i
const SIGNAL_FILE = path.join(import.meta.dirname, 'tools', '_reload.signal')

/**
 * 计算自动记忆兜底要保存的文本：只认用户实际发送的文本（displayText）。
 * 绝不回退到 agent prompt —— prompt 里拼了时间/心情/最近 cron 结果/压缩交接，
 * 且 cron 正文本身就可能含「别忘了」，行级过滤容易漏，宁可不记也不污染长期记忆。
 * 定时任务不参与自动记忆兜底（由调用方保证）。
 */
export function resolveMemoryFallbackText(_prompt, displayText = null) {
  if (displayText === null || displayText === undefined) return ''
  return String(displayText).trim()
}

/**
 * SDK 会把整段 system prompt 都算进 system_prompt；
 * 把长期记忆的估算 token 拆到 memory_files，上下文条才能看出记忆占了多少。
 * persona/规则仍然留在 system_prompt 里。只对 SDK 真实统计生效；fallback 已经自己拆分过。
 */
function splitMemoryContext(contextUsage, hints = {}) {
  if (!contextUsage || contextUsage.estimated) return contextUsage
  const memoryChars = Number(hints.memoryChars) || 0
  const systemChars = Number(hints.systemChars) || 0
  const memoryTokens = Math.round(memoryChars / 3)
  // 系统提示里除了记忆还有规则/工具提示/文件路径等；至少把这部分留在「系统」里，
  // 不能因为记忆估算偏大就把 system_prompt 直接扣成 0。
  const baseSystemTokens = Math.round(systemChars / 3)
  if (memoryTokens <= 0) return contextUsage
  const categories = Array.isArray(contextUsage.categories) ? contextUsage.categories : []
  const system = categories.find(c => c && c.id === 'system_prompt')
  if (!system) return contextUsage
  const systemTokens = Number(system.tokens) || 0
  const moved = Math.min(memoryTokens, Math.max(0, systemTokens - baseSystemTokens))
  if (moved <= 0) return contextUsage

  const next = {
    ...contextUsage,
    categories: categories.map(c => ({ ...c })),
  }
  const nextSystem = next.categories.find(c => c && c.id === 'system_prompt')
  nextSystem.tokens = Math.max(0, systemTokens - moved)
  const memory = next.categories.find(c => c && c.id === 'memory_files')
  if (memory) {
    memory.tokens = (Number(memory.tokens) || 0) + moved
  } else {
    next.categories.push({ id: 'memory_files', name: 'Long-term memory', tokens: moved, kind: 'used' })
  }
  return next
}

/**
 * 构造 Agent 子进程环境。
 *
 * 规则：
 *   - agent.json 的 env 优先级高于启动 Jarvis 的 shell 环境
 *   - shell 里继承的 ANTHROPIC_* / CLAUDE_CODE_* 全部清掉，避免串用当前 CLI 的凭证
 *   - authMode 决定注入 AUTH_TOKEN（Bearer）还是 API_KEY（x-api-key）
 */
export function buildInjectedEnv({
  apiKey,
  baseUrl,
  authMode = 'both',
  agentEnv = {},
  patchedPATH,
  baseEnv = process.env,
} = {}) {
  const injectedEnv = { ...baseEnv, ...agentEnv, ...(patchedPATH ? { PATH: patchedPATH } : {}) }

  for (const key of Object.keys(injectedEnv)) {
    if (key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_CODE_')) {
      if (!(key in agentEnv)) delete injectedEnv[key]
    }
  }
  delete injectedEnv.CLAUDECODE

  // 不再注入默认的自动压缩窗口：有模型配置就用配置，没有就交给模型/SDK 决定。

  if (authMode === 'auth_token') {
    injectedEnv.ANTHROPIC_AUTH_TOKEN = apiKey
    delete injectedEnv.ANTHROPIC_API_KEY
  } else if (authMode === 'api_key') {
    injectedEnv.ANTHROPIC_API_KEY = apiKey
    delete injectedEnv.ANTHROPIC_AUTH_TOKEN
  } else {
    injectedEnv.ANTHROPIC_API_KEY = apiKey
    injectedEnv.ANTHROPIC_AUTH_TOKEN = apiKey
  }
  if (baseUrl) injectedEnv.ANTHROPIC_BASE_URL = baseUrl

  return injectedEnv
}

/**
 * @param {string} prompt
 * @param {object} options
 * @param {string} options.model
 * @param {string} options.apiKey
 * @param {string} options.baseUrl
 * @param {'auth_token'|'api_key'|'both'} options.authMode
 * @param {Record<string,string>} options.agentEnv  来自 config/agent.json 的额外环境变量
 * @param {string} options.cwd
 * @param {string|null} options.resumeSessionId
 * @param {string} options.systemPrompt        由 core/prompt 生成的完整 prompt
 * @param {object} options.mcpServers          由 core/tools 生成的 MCP 配置
 * @param {Function} options.canUseTool        由 core/permissions 生成的权限回调
 * @param {{append: Function}} options.memory  记忆写入回调（按 principal）
 * @param {Function} options.reloadMcpServers  工具热加载回调
 * @param {string|null} options.displayText    用户实际发送的文本（不含内部前缀），用于自动记忆兜底
 * @param {string} options.source              回合来源：chat / app / cron 等
 * @param {AbortController|null} options.abortController 外部打断：中止后 SDK 子进程被终止，本函数产出 interrupted 结果
 */
export async function* run(prompt, options = {}) {
  const {
    model,
    apiKey,
    baseUrl,
    authMode = 'both',
    agentEnv = {},
    cwd,
    resumeSessionId,
    systemPrompt = '',
    mcpServers = {},
    builtinTools,
    disallowedTools,
    canUseTool,
    memory,
    reloadMcpServers,
    contextHints = {},
    displayText = null,
    source = 'chat',
    abortController = null,
  } = options

  // 还没开跑就被打断（例如排队期间用户按了「打断」）：直接给出 interrupted 结果，不启动 SDK。
  if (abortController?.signal?.aborted) {
    yield { type: 'result', text: '', cost: 0, turns: 0, isError: false, interrupted: true, sessionId: resumeSessionId || null }
    return
  }

  if (!apiKey) {
    yield { type: 'result', text: '未配置 API Key（config/agent.json 或 config/credentials.json）', cost: 0, turns: 0, isError: true, sessionId: null }
    return
  }

  // Claude Agent SDK 通过 PATH 找 node 来启动 MCP server；把当前 node 目录补进去。
  const nodeBinDir = path.dirname(process.execPath)
  const envPATH = process.env.PATH || ''
  const patchedPATH = envPATH.includes(nodeBinDir) ? envPATH : `${nodeBinDir}${path.delimiter}${envPATH}`

  const injectedEnv = buildInjectedEnv({
    apiKey,
    baseUrl,
    authMode,
    agentEnv,
    patchedPATH,
  })

  const isAborted = () => !!abortController?.signal?.aborted

  let collectedText = ''
  const fileOpsThisTurn = []
  const seenAssistantUsage = new Set()
  let lastAssistantUsage = null
  let activeSessionId = resumeSessionId || null
  let session = null

  try {
    // 常驻会话：同一条配置/同一个 Agent 会话的下一条消息直接复用已拉起的 CLI + MCP 进程，
    // 不再每轮重付 6~8 秒启动开销；配置变化（人设/记忆快照/模型/工具）或压缩换挡时自动换新进程。
    session = await acquireWarmSession({
      cwd,
      model,
      apiKey,
      baseUrl,
      authMode,
      agentEnv,
      systemPrompt,
      mcpServers,
      builtinTools,
      disallowedTools,
      canUseTool,
      reloadMcpServers,
      resumeSessionId: resumeSessionId || null,
      env: injectedEnv,
    }, sessionFingerprint({
      cwd, model, apiKey, baseUrl, authMode, agentEnv, systemPrompt, builtinTools, disallowedTools, mcpServers,
    }))

    for await (const msg of session.runTurn(prompt, { abortController })) {
      if (msg.type === 'system' && msg.subtype === 'init' && msg.session_id) {
        activeSessionId = msg.session_id
        // 把新建会话的 sessionId 尽早告知调用方，便于进行中就落盘用户消息
        yield { type: 'session', sessionId: activeSessionId }
      }

      if (msg.type === 'assistant') {
        const usage = msg.message?.usage
        const usageKey = msg.message?.id || msg.uuid || ''
        const hasUsage = usage && (
          Number(usage.input_tokens)
          || Number(usage.output_tokens)
          || Number(usage.cache_read_input_tokens)
          || Number(usage.cache_creation_input_tokens)
        )
        if (hasUsage) lastAssistantUsage = usage
        if (hasUsage && (!usageKey || !seenAssistantUsage.has(usageKey))) {
          if (usageKey) seenAssistantUsage.add(usageKey)
          yield {
            type: 'llm_usage',
            messageId: usageKey,
            usage,
            model: msg.message?.model || '',
            tools: (msg.message?.content ?? [])
              .filter(block => block.type === 'tool_use')
              .map(block => block.name),
            subagent: !!msg.parent_tool_use_id,
            ts: new Date().toISOString(),
          }
        }

        for (const block of (msg.message?.content ?? [])) {
          if (block.type === 'tool_use') {
            yield { type: 'tool', name: block.name, input: block.input }

            if (WRITE_TOOLS.has(block.name)) {
              const filePath = block.input?.path || block.input?.file_path || ''
              if (filePath) fileOpsThisTurn.push({ tool: block.name, path: filePath })
            }
          } else if (block.type === 'text' && block.text) {
            const cleanText = block.text.replace(/<thinking>[\s\S]*?<\/thinking>/g, '').trim()
            if (cleanText) {
              collectedText += cleanText
              yield { type: 'text', text: cleanText }
            }
          }
        }
        continue
      }

      if (msg.type === 'result') {
        // 被用户打断：SDK 可能抛错、也可能给一个 error result；统一收成 interrupted 结果，
        // 不走记忆提取 / 上下文统计，只把已经产出的文字带回给上层。
        if (isAborted()) {
          yield {
            type: 'result',
            text: collectedText,
            cost: msg.total_cost_usd ?? 0,
            turns: msg.num_turns ?? 0,
            isError: false,
            interrupted: true,
            sessionId: msg.session_id ?? activeSessionId,
          }
          return
        }
        const text = msg.result || collectedText

        // [MEMORY:type:content] → 当前用户长期记忆
        // 大小写不敏感：模型偶尔会写成 [Memory:preference:...]，之前漏存了一批记忆。
        const memoryMatches = [...text.matchAll(/\[MEMORY:(\w+):([^\]]+)\]/gi)]
        for (const [, rawType, rawContent] of memoryMatches) {
          if (!memory?.append) continue
          const mType = rawType.trim().toLowerCase()
          const mContent = rawContent.trim()
          // 模型偶尔会把格式模板原样输出成 [MEMORY:type:content]，不当记忆存。
          if (!mContent || (mType === 'type' && mContent === 'content')) continue
          const entry = memory.append({ content: mContent, type: mType, refs: [] })
          yield { type: 'memory', action: 'append', entry }
        }

        // 文件写操作也记入当前用户记忆
        for (const op of fileOpsThisTurn) {
          if (!memory?.append) continue
          const entry = memory.append({
            content: `${op.tool === 'Write' ? '创建' : '编辑'}了文件 ${op.path}`,
            type: 'project_file',
            refs: [op.path],
          })
          yield { type: 'memory', action: 'file_op', entry }
        }

        // 自动记忆兜底：只针对用户聊天文本，且不能把内部时间/心情/cron 提示词写进长期记忆。
        // 定时任务 prompt 里常有“别忘了”等字样，绝不能触发自动记忆。
        const memoryFallbackText = source === 'cron' ? '' : resolveMemoryFallbackText(prompt, displayText)
        if (memoryFallbackText && MEMORY_TRIGGER_RE.test(memoryFallbackText) && !memoryMatches.length && memory?.append) {
          const entry = memory.append({ content: `用户要求记住：${memoryFallbackText.slice(0, 200)}`, type: 'fact', refs: [] })
          yield { type: 'memory', action: 'append', entry }
        }

        let contextUsage = null
        try {
          contextUsage = await session.getContextUsage()
        } catch (err) {
          // 上下文统计不可用时不影响正常回复
          console.warn('[agent] context usage failed:', err.message)
        }
        if (!contextUsage) {
          console.warn('[agent] context usage returned empty')
        }

        // 模型配置页单独保存的窗口额度优先用于展示，保证上下文条与自动压缩阈值一致。
        const configuredWindow = Number(agentEnv?.CLAUDE_CODE_AUTO_COMPACT_WINDOW) || 0
        const effectiveWindow = configuredWindow >= 100000 && configuredWindow <= 1000000 ? configuredWindow : 0
        if (effectiveWindow && contextUsage) {
          const total = Number(contextUsage.totalTokens) || 0
          contextUsage = {
            ...contextUsage,
            maxTokens: effectiveWindow,
            rawMaxTokens: effectiveWindow,
            percentage: total
              ? total / effectiveWindow * 100
              : (Number(contextUsage.percentage) || 0),
          }
        }

        const hasUsedContext = !!(contextUsage?.categories || []).some(category => (
          category
          && category.kind !== 'free'
          && category.kind !== 'deferred'
          && Number(category.tokens) > 0
        ))
        if ((!contextUsage || !hasUsedContext) && lastAssistantUsage) {
          const usage = lastAssistantUsage
          const contextTokens = (Number(usage.input_tokens) || 0)
            + (Number(usage.cache_read_input_tokens) || 0)
            + (Number(usage.cache_creation_input_tokens) || 0)
          const fallbackWindow = effectiveWindow || AUTO_COMPACT_WINDOW
          let maxTokens = Math.max(
            0,
            ...Object.values(msg.modelUsage || {}).map(item => Number(item?.contextWindow) || 0),
          )
          if (fallbackWindow >= 100000 && fallbackWindow <= 1000000) {
            maxTokens = fallbackWindow
          }
          if (!maxTokens) maxTokens = 1000000
          const hints = contextHints || {}
          let systemTokens = Math.max(0, Math.round((Number(hints.systemChars) || 0) / 3))
          let memoryTokens = Math.max(0, Math.round((Number(hints.memoryChars) || 0) / 3))
          let toolTokens = Math.max(0, Math.round((Number(hints.toolChars) || 0) / 4))
          const overhead = systemTokens + memoryTokens + toolTokens
          if (overhead > contextTokens && overhead > 0) {
            const scale = contextTokens / overhead
            systemTokens = Math.round(systemTokens * scale)
            memoryTokens = Math.round(memoryTokens * scale)
            toolTokens = Math.round(toolTokens * scale)
          }
          const messageTokens = Math.max(
            0,
            contextTokens - systemTokens - memoryTokens - toolTokens,
          )
          contextUsage = {
            estimated: true,
            totalTokens: contextTokens,
            maxTokens,
            rawMaxTokens: maxTokens,
            percentage: maxTokens ? contextTokens / maxTokens * 100 : 0,
            categories: [
              { id: 'system_prompt', name: 'System prompt', tokens: systemTokens, kind: 'used' },
              { id: 'messages', name: 'Messages', tokens: messageTokens, kind: 'used' },
              { id: 'mcp_tools', name: 'MCP tools', tokens: toolTokens, kind: 'used' },
              { id: 'memory_files', name: 'Memory files', tokens: memoryTokens, kind: 'used' },
              {
                id: 'free_space',
                name: 'Free space',
                tokens: Math.max(0, maxTokens - contextTokens),
                kind: 'free',
              },
            ],
          }
          console.log('[agent] context usage fallback', contextTokens, maxTokens)
        }

        yield {
          type: 'result',
          text,
          cost: msg.total_cost_usd ?? 0,
          turns: msg.num_turns ?? 0,
          isError: msg.is_error ?? (msg.subtype !== 'success'),
          sessionId: msg.session_id ?? activeSessionId,
          usage: msg.usage ?? null,
          context: splitMemoryContext(contextUsage, contextHints),
        }
        return
      }
    }

    if (isAborted()) {
      yield { type: 'result', text: collectedText, cost: 0, turns: 0, isError: false, interrupted: true, sessionId: activeSessionId }
      return
    }
    yield {
      type: 'result',
      text: collectedText,
      cost: 0,
      turns: 0,
      isError: !collectedText,
      sessionId: activeSessionId,
    }
  } catch (err) {
    if (isAborted()) {
      // 用户打断会终止 SDK 子进程，抛出的中止异常不是真正的错误
      yield { type: 'result', text: collectedText, cost: 0, turns: 0, isError: false, interrupted: true, sessionId: activeSessionId }
    } else {
      yield { type: 'result', text: `Error: ${err.message}`, cost: 0, turns: 0, isError: true, sessionId: session?.activeSessionId || activeSessionId }
    }
  }
}
