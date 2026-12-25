/**
 * 统一的对话入口。
 *
 * 主会话（Electron）和所有 adapter 用户（Bridge）都调用 runTurn：
 *   - 读取 principal / persona / 记忆 / 全局 rules
 *   - 组装 system prompt 和 MCP 工具
 *   - 选择或创建会话
 *   - 调 agent.run
 *   - 后端落盘 user/tool/assistant
 *   - 通过 emit 发统一事件
 *
 * 同一 principal 的 runTurn 在进程内串行；不同 principal 可并行。
 */

import { getPrincipal } from './principals.mjs'
import * as store from './user-store.mjs'
import { buildSystemPrompt, buildTimeLine } from './prompt.mjs'
import { formatUserContextLine } from './user-context.mjs'
import { prepareState, markWorkEnded } from './state.mjs'
import { buildCanUseTool } from './permissions.mjs'
import { buildMcpServers, getToolProfileSettings } from './tools.mjs'
import {
  getAgentEnv,
  getAnthropicCredentials,
  getModel,
  resolveAnthropicCredentials,
  resolveModel,
  buildAgentEnv,
} from './config.mjs'
import { logInfo, logWarn, logError } from './logger.mjs'
import {
  getChatRuntime,
  listModels,
  appendUsage,
  setSessionContext,
  getSessionContext,
  markSessionContextCompacted,
  readSettings,
} from './app-store.mjs'
import { readTranscriptUsage } from './usage-transcript.mjs'
import { compactSessionContext } from './context-compactor.mjs'
import { sanitizeOutgoingText, splitVoiceText } from './text-filter.mjs'
import { beginTurn, endTurn } from './turn-control.mjs'

export { interruptTurn, isTurnActive, getActiveTurn } from './turn-control.mjs'

const locks = new Map()
const DEFAULT_CONTEXT_WINDOW_TOKENS = 200000

function resolveContextWindowTokens(lastContext, agentEnv) {
  const fromSession = Number(lastContext?.maxTokens) || Number(lastContext?.rawMaxTokens) || 0
  const fromEnv = Number(agentEnv?.CLAUDE_CODE_AUTO_COMPACT_WINDOW) || 0
  return fromSession || fromEnv || DEFAULT_CONTEXT_WINDOW_TOKENS
}

function withPrincipalLock(principalId, fn) {
  const prev = locks.get(principalId) || Promise.resolve()
  const next = prev.catch(() => {}).then(fn)
  locks.set(principalId, next)
  return next.finally(() => {
    if (locks.get(principalId) === next) locks.delete(principalId)
  })
}

function sanitizeForUser(principal, text) {
  // 家庭用户看不到底层 API/凭证细节
  if (principal.role === 'user') return '服务暂时不可用，请稍后再试。'
  return text
}

/** App / 微信普通用户按 user 执行；带 owner token 时按 owner 执行。 */
function buildEffectivePrincipal(principalId, roleOverride) {
  const basePrincipal = getPrincipal(principalId)
  if (!roleOverride) return basePrincipal
  return {
    ...basePrincipal,
    role: roleOverride,
    capabilities: {
      ...basePrincipal.capabilities,
      editJarvisCode: roleOverride === 'owner' || roleOverride === 'maintainer',
      useGlobalModel: roleOverride === 'owner' || roleOverride === 'maintainer',
    },
  }
}

/**
 * 解析对话模型凭证；runTurn 和手动压缩共用。
 * 返回 { error } 或 { apiKey, baseUrl, authMode, activeModel, agentEnv }。
 */
function resolveChatModel({ principalId, principal }) {
  const userModel = getChatRuntime(principalId)
  const canUseGlobal = !!principal.capabilities?.useGlobalModel
    || principal.role === 'owner'
    || principal.role === 'maintainer'

  // 普通用户没有自己的模型 Key 时，不能静默使用 owner 的全局 Key。
  if (!userModel && !canUseGlobal) {
    const hasChatConfig = listModels(principalId).some(m => m.capability === 'chat' && m.enabled !== false)
    return {
      error: hasChatConfig
        ? '你的对话模型还没有配置 API Key，请在 App 设置 → 模型与能力里补上。'
        : '当前账号还没有配置对话模型 API，请在 App 设置 → 模型与能力里添加自己的模型。',
    }
  }

  let apiKey, baseUrl, authMode, activeModel, agentEnv
  if (userModel?.rawConfig) {
    // 用户整段配置：按 Claude Code settings 的同一套解析逻辑使用
    const rawCreds = resolveAnthropicCredentials(userModel.rawConfig, {})
    apiKey = rawCreds.apiKey
    baseUrl = rawCreds.baseUrl
    authMode = rawCreds.authMode
    activeModel = resolveModel(userModel.rawConfig)
    agentEnv = buildAgentEnv(userModel.rawConfig)
  } else {
    const globalCreds = canUseGlobal
      ? getAnthropicCredentials()
      : { apiKey: '', baseUrl: '', authMode: 'both' }
    apiKey = userModel?.apiKey || globalCreds.apiKey
    baseUrl = userModel?.baseUrl || (canUseGlobal ? globalCreds.baseUrl : '')
    authMode = userModel?.authMode || (canUseGlobal ? globalCreds.authMode : 'both')
    activeModel = userModel?.model || (canUseGlobal ? getModel() : '')
    agentEnv = canUseGlobal ? getAgentEnv() : {}
  }
  // 上下文窗口优先用模型配置页里单独保存的 contextWindow（非敏感字段），
  // 不用改原始 JSON；没配置就沿用原始 JSON / 全局配置 / 模型默认值。
  const contextWindow = Number(userModel?.contextWindow) || 0
  if (contextWindow >= 100000 && contextWindow <= 1000000) {
    agentEnv = { ...agentEnv, CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(contextWindow) }
  }
  if (!apiKey) {
    return {
      error: userModel
        ? '模型配置里没有可用的 API Key，请检查配置。'
        : sanitizeForUser(principal, '未配置 API Key（config/agent.json 或 config/credentials.json）'),
    }
  }
  return { apiKey, baseUrl, authMode, activeModel, agentEnv, provider: userModel?.provider || '' }
}

/**
 * @param {object} opts
 * @param {string} opts.principalId
 * @param {string} opts.prompt
 * @param {string|null} opts.sessionId   指定续接的会话；为空时用当前会话
 * @param {boolean} opts.forceNew        强制新会话
 * @param {(event: object) => void} opts.emit
 * @returns {Promise<{text, cost, turns, isError, sessionId}>}
 */
export async function runTurn({ principalId, prompt, displayText = null, userAttachments = [], sessionId = null, forceNew = false, source = 'chat', taskLabel = null, cronTag = false, cronMeta = null, emit = () => {}, roleOverride = null }) {
  const principal = buildEffectivePrincipal(principalId, roleOverride)

  return withPrincipalLock(principalId, async () => {
    const turnStartedAt = Date.now()
    const turnId = `t_${turnStartedAt.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const messagePreview = source === 'cron'
      ? '定时任务'
      : (String(displayText ?? prompt ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || '（媒体消息）')
    store.ensureUser(principalId)

    const workspace = store.workspaceDir(principalId)
    const isCron = source === 'cron'
    const current = store.getCurrentSession(principalId)
    // 定时任务和普通聊天共用同一个显示会话和 Agent 会话：cron 回合 resume 聊天的
    // agentSessionId，直接带着最近的聊天历史；system prompt / 工具也和聊天一致，缓存能命中。
    const displaySessionId = isCron
      ? (sessionId || current?.sessionId || null)
      : (forceNew ? null : (sessionId || current?.sessionId || null))
    const resumeId = displaySessionId
    const sessionRecord = displaySessionId ? store.getSession(principalId, displaySessionId) : null
    let agentSessionId = forceNew ? null : (sessionRecord?.agentSessionId || displaySessionId || null)
    // 手动压缩（App 按钮）已完成：本回合换新 Agent 会话，并注入最近对话交接。
    const pendingHandoff = !isCron && sessionRecord
      && typeof sessionRecord.pendingHandoff === 'string'
      ? sessionRecord.pendingHandoff
      : null
    let rotateAgent = pendingHandoff !== null
    let handoffBlock = pendingHandoff || ''

    const persona = store.readPersona(principalId)
    const rules = store.readRulesText()

    const modelConfig = resolveChatModel({ principalId, principal })
    if (modelConfig.error) {
      return {
        text: modelConfig.error,
        cost: 0,
        turns: 0,
        isError: true,
        sessionId: resumeId,
      }
    }
    const { apiKey, baseUrl, authMode, activeModel, agentEnv, provider } = modelConfig

    // 长期记忆预算按当前上下文窗口的 2%-4% 计算：
    // 低于 4% 原样保留，超过 4% 压缩到 2%，保证摘要/偏好始终有一席之地。
    const lastContext = displaySessionId
      ? getSessionContext(principalId, displaySessionId)
      : null
    const contextWindowTokens = resolveContextWindowTokens(lastContext, agentEnv)

    // 工具按角色裁剪：owner/maintainer 用 full，其他用户用 chat。
    // 定时任务沿用和聊天同一套 profile —— system prompt 和工具要跟聊天完全一致，缓存才能命中。
    const toolProfile = (principal.role === 'maintainer' || principal.role === 'owner') ? 'full' : 'chat'
    const toolSettings = getToolProfileSettings(toolProfile)
    const buildServers = () => buildMcpServers(principal, { profile: toolProfile })

    // 长期记忆快照：会话内冻结，只有换挡（agentSessionId 变化）或压缩时重建。
    // 记忆写入仍然实时落库，只是不再每轮改写 system prompt。
    // 定时任务和聊天共用同一份快照（同一会话）。
    const promptSnapshot = displaySessionId
      ? store.readPromptSnapshot(principalId, displaySessionId)
      : null
    const snapshotMatchesAgent = !!(
      promptSnapshot
      && (!promptSnapshot.agentSessionId
        || !agentSessionId
        || promptSnapshot.agentSessionId === agentSessionId)
    )
    // 按换挡（agentSessionId 变化）/压缩刷新
    const useSnapshot = snapshotMatchesAgent
    let memory = useSnapshot
      ? promptSnapshot.memoryText
      : store.formatMemory(principalId, {
          contextWindowTokens,
          deterministic: true,
          maxProjectFiles: 40,
        })
    let memorySnapshotDirty = !useSnapshot
    let systemPrompt = buildSystemPrompt({ principal, rules, persona, memory, toolProfile })
    const mcpServers = buildServers()
    const canUseTool = buildCanUseTool({ principal, workspace })
    let toolChars = 0
    try { toolChars = JSON.stringify(mcpServers || {}).length } catch {}
    let contextHints = {
      systemChars: Math.max(0, systemPrompt.length - memory.length),
      memoryChars: memory?.length || 0,
      toolChars,
    }

    // 上下文达到窗口 75%（或历史兜底）时，把较早对话压成长期记忆，
    // 并换一个新的 Agent 会话；App 的显示会话保持不变，所以历史聊天记录不会消失。
    // 手动压缩（App 按钮）已经在待命，本回合跳过重复压缩。
    // 定时任务走独立的共享会话，不参与聊天历史的压缩/换挡。
    if (pendingHandoff === null && !isCron && !forceNew && displaySessionId && agentSessionId) {
      const ratio = lastContext
        ? (Number(lastContext.percentage) || (
          Number(lastContext.maxTokens) > 0
            ? Number(lastContext.totalTokens) / Number(lastContext.maxTokens) * 100
            : 0
        ))
        : 0
      // 首次启用压缩、还没有 context 数据时，用历史消息数量兜底，避免老会话一直不压缩。
      const bootCompact = !lastContext
        && displaySessionId
        && store.readMessages(principalId, displaySessionId).length >= 400
      if (ratio >= 75 || bootCompact) {
        const compacted = await compactSessionContext({
          principalId,
          displaySessionId,
          apiKey,
          baseUrl,
          authMode,
          model: activeModel,
        })
        if (compacted) {
          if (compacted.partial) {
            // 还有旧消息没压完：先不换 Agent 会话，避免最近那段未压缩消息被手交丢掉。
            // 下一回合上下文仍超阈值，会从 compactedUpto 继续压。
            logInfo('context.compact.partial', '', {
              principalId,
              sessionId: displaySessionId,
              ratio: Math.round(ratio),
              compactedUpto: compacted.compactedUpto,
            })
          } else {
            rotateAgent = true
            handoffBlock = compacted.handoffBlock || ''
            memory = store.formatMemory(principalId, {
              contextWindowTokens,
              deterministic: true,
              maxProjectFiles: 40,
            })
            memorySnapshotDirty = true
            // 先写一个不绑定 Agent 会话的临时快照：即使本回合失败，
            // 下一回合也不会继续用压缩前的旧记忆。
            store.writePromptSnapshot(principalId, displaySessionId, {
              memoryText: memory,
              agentSessionId: null,
            })
            systemPrompt = buildSystemPrompt({ principal, rules, persona, memory, toolProfile })
            contextHints = {
              systemChars: Math.max(0, systemPrompt.length - memory.length),
              memoryChars: memory?.length || 0,
              toolChars,
            }
            logInfo('context.compact.rotate', '', {
              principalId,
              sessionId: displaySessionId,
              ratio: Math.round(ratio),
            })
          }
        }
      }
    }

    // cron 的内部 prompt 不是用户发的消息，不写入聊天记录。
    const includeUser = source !== 'cron'
    // 首次会话的名称：主会话固定叫“主会话”；用户 chat 取第一条消息；cron 叫“定时任务”
    const sessionName = isCron
      ? '定时任务'
      : (principal.role === 'maintainer'
        ? '主会话'
        : (includeUser ? prompt.slice(0, 20) : '定时任务'))
    // 定时任务新建的显示会话不抢主会话的 isCurrent / isMain
    const isMain = !isCron && principal.role === 'maintainer'

    // ── 进行中即落盘 ─────────────────────────────────────────────────────────
    // 用户消息和工具记录不等回合结束才写。否则回合进行中切换会话/刷新历史时，
    // 已发出的消息和已执行的工具会“消失”，回合结束后才重新出现。
    let persistSessionId = displaySessionId // App 显示会话 ID；新会话等 init 事件带回
    let userPersisted = false
    let toolsPersisted = 0

    const userRecord = includeUser
      ? {
          type: 'user',
          text: displayText !== null ? displayText : prompt,
          ...(userAttachments.length ? { attachments: userAttachments } : {}),
          timestamp: new Date().toISOString(),
        }
      : null

    if (includeUser && persistSessionId) {
      store.ensureSession(principalId, persistSessionId, { name: sessionName, isMain })
      store.appendMessage(principalId, persistSessionId, userRecord)
      userPersisted = true
    }

    let result = null
    const toolRecords = []
    const llmUsageRecords = []
    const { run } = await import('../agents/agent.mjs')
    // 时间放在本轮用户消息的最前面（压缩交接之后），只动尾部，不动 system 前缀。
    // 定时任务加一个醒目标记；聊天回合在尾部带上最近一次 cron 结果，方便接话。
    const cronLabelText = String(taskLabel || '后台任务').replace(/\s+/g, ' ').trim().slice(0, 40) || '后台任务'
    const cronPromptLabel = isCron ? `【定时任务｜${cronLabelText}｜只执行本轮】\n` : ''
    const lastCronResult = !isCron ? store.readLastCronResult(principalId) : null
    const recentCronBlock = lastCronResult?.text
      && (Date.now() - (Date.parse(lastCronResult.at) || 0)) < 2 * 60 * 60 * 1000
      ? `【最近的定时任务结果（供你接话用，不要主动重复）】\n${lastCronResult.text.slice(0, 800)}\n\n`
      : ''
    // 心情状态机：每轮注入状态卡（时间结算惰性完成）；只拼在尾部，system prompt 保持不变。
    let moodLine = ''
    try {
      let recentAssistant = []
      if (!isCron && displaySessionId) {
        try {
          recentAssistant = store.readMessages(principalId, displaySessionId)
            .filter(m => m.type === 'assistant' && m.text)
            .slice(-2)
            .map(m => String(m.text).replace(/\s+/g, ' ').trim().slice(0, 10))
        } catch {}
      }
      const prepared = prepareState(principalId, { isChat: !isCron, recentAssistant })
      moodLine = prepared.line
    } catch {}
    // 主人状态（位置/活动/可打扰）：和「当前时间」一样只拼在尾部，不动 system 前缀。
    let userContextLine = ''
    try { userContextLine = formatUserContextLine(principalId) } catch {}
    const agentPrompt = `${handoffBlock}${buildTimeLine()}${userContextLine}${moodLine}${recentCronBlock}${cronPromptLabel}${prompt}`

    const runOnce = async () => {
      result = null
      llmUsageRecords.length = 0
      for await (const event of run(agentPrompt, {
        model: activeModel,
        apiKey,
        baseUrl,
        authMode,
        agentEnv,
        cwd: workspace,
        displayText,
        source,
        resumeSessionId: rotateAgent ? null : (agentSessionId || null),
        systemPrompt,
        mcpServers,
        builtinTools: toolSettings.builtinTools,
        disallowedTools: toolSettings.disallowedTools,
        canUseTool,
        contextHints,
        reloadMcpServers: () => buildServers(),
        abortController,
        memory: { append: (entry) => store.appendMemory(principalId, entry) },
      })) {
        if (event.type === 'session' && event.sessionId) {
          agentSessionId = event.sessionId
          // 新的显示会话：init 带回 sessionId，立刻补写用户消息
          if (!persistSessionId) persistSessionId = event.sessionId
          // 压缩后的首轮已经创建了新 Agent 会话，后续重试应续接它
          rotateAgent = false
          if (includeUser && !userPersisted) {
            store.ensureSession(principalId, persistSessionId, { name: sessionName, isMain })
            store.appendMessage(principalId, persistSessionId, userRecord)
            userPersisted = true
          }
        } else if (event.type === 'tool') {
          const rec = {
            type: 'tool',
            name: event.name,
            input: event.input,
            timestamp: new Date().toISOString(),
          }
          toolRecords.push(rec)
          logInfo('tool.call', event.name, { principalId })
          if (persistSessionId) {
            store.appendMessage(principalId, persistSessionId, rec)
            toolsPersisted++
          }
          emit({ ...event, principalId, sessionId: persistSessionId })
        } else if (event.type === 'text') {
          emit({ ...event, principalId, sessionId: persistSessionId })
        } else if (event.type === 'llm_usage') {
          llmUsageRecords.push(event)
        } else if (event.type === 'memory') {
          emit({ ...event, principalId, sessionId: persistSessionId })
        } else if (event.type === 'result') {
          result = event
        }
      }
    }

    // 登记本回合的 AbortController：PC / App 的「打断」入口通过 core/turn-control 中止它
    const abortController = beginTurn(principalId, { source })
    try {
      await runOnce()

      if (!result) throw new Error('Agent 没有返回 result')

      // Bridge 重启后的首条消息：SDK 的 resume 有时会先返回一个空的 0 回合 result。
      // 这里重试一次；仍为空则给用户一句兜底，避免静默丢消息。被打断的回合不重试。
      if (!result.interrupted && !result.text && !result.isError && (result.turns ?? 0) === 0 && toolRecords.length === 0) {
        logWarn('turn.empty.retry', '', { principalId, source })
        await runOnce()
        if (!result) throw new Error('Agent 没有返回 result')
      }
    } finally {
      endTurn(principalId, abortController)
    }

    logInfo('turn.result', '', {
      principalId,
      source,
      isError: !!result.isError,
      interrupted: !!result.interrupted,
      cost: result.cost ?? 0,
      turns: result.turns ?? 0,
    })

    // 过了 00:00 的「真干活」结束：安排今晚顺延的入睡时间（结束 + 5~30 分钟内；纯闲聊/表情不算）。
    // 睡眠中被叫起来干活的回合（调过 wake_for_work）交给 sleep_again 处理，不在这里重排。
    try {
      if (!isCron) {
        const CHAT_ONLY_TOOLS = new Set(['mcp__state__state', 'mcp__abstract_image__abstract_image'])
        const didWork = toolRecords.some(r => r.name && !CHAT_ONLY_TOOLS.has(r.name))
        const wokenForWork = toolRecords.some(r => r.name === 'mcp__state__state' && r.input?.name === 'wake_for_work')
        if (didWork && !wokenForWork) markWorkEnded(principalId, { now: new Date() })
      }
    } catch (err) {
      logWarn('state.work_end.fail', err.message, { principalId })
    }

    const finalAgentSessionId = result.sessionId || agentSessionId || persistSessionId
    const finalSessionId = persistSessionId || finalAgentSessionId
    if (!finalSessionId || !finalAgentSessionId) {
      if (result.interrupted) {
        // 还没拿到会话 ID 就被打断：不落盘，直接结束本回合
        logInfo('turn.interrupted', '', { principalId, source, beforeSession: true })
        const earlyText = source === 'cron' ? '' : '（已打断）'
        const early = { text: earlyText, cost: 0, turns: 0, isError: false, interrupted: true, sessionId: null }
        emit({ type: 'result', principalId, sessionId: null, ...early })
        return early
      }
      throw new Error('Agent 没有返回 sessionId')
    }

    let text = result.isError
      ? sanitizeForUser(principal, result.text)
      : result.text
    let silentTurn = false
    if (result.interrupted) {
      // 用户打断：聊天回合告诉用户已停手（带上已经吐出的部分文字）；定时任务静默收尾，不打扰。
      if (source === 'cron') {
        text = ''
        silentTurn = true
      } else {
        const partial = text ? splitVoiceText(sanitizeOutgoingText(text).text).text : ''
        text = partial ? `${partial}\n\n（已打断）` : '（已打断）'
      }
    } else if (!result.isError) {
      // 所有面向用户的回复统一清理控制标记；cron 的 silent 表示本次不打扰。
      const clean = sanitizeOutgoingText(text)
      if (source === 'cron' && clean.silent) {
        text = ''
        silentTurn = true
      } else {
        text = clean.text
      }
    }
    if (!text && !result.isError && !silentTurn && !result.interrupted) {
      logWarn('turn.empty', '', { principalId, source, turns: result.turns ?? 0 })
      text = '刚才那条没处理成功，再说一遍喵～'
    }

    // 语音回复：<voice>…</voice> 里是「要念出来的口语段」，拆分出来给语音合成用。
    // 语音回复开启时，口语段只进语音条、不再重复留在正文里；未开启时残留标记只去标记、内容保留在正文。
    let voiceText = ''
    if (!result.isError && !silentTurn && text) {
      let voiceReplyOn = false
      try { voiceReplyOn = !!readSettings(principalId)?.voiceReply } catch {}
      const split = splitVoiceText(text, { hideVoice: voiceReplyOn && !result.interrupted })
      text = split.text
      if (!result.interrupted) voiceText = split.voiceText
    }

    store.ensureSession(principalId, finalSessionId, {
      name: sessionName,
      isMain,
      makeCurrent: !isCron,
    })
    // cron 和聊天共用 Agent 会话：每次回合结束都回写 agentSessionId（cron 也可能新建/换会话）。
    store.setSessionAgentId(principalId, finalSessionId, finalAgentSessionId)
    // 手动压缩的交接已经进入新 Agent 会话，清掉暂存，避免下回合重复换挡。
    if (pendingHandoff !== null) {
      store.clearSessionPendingHandoff(principalId, finalSessionId)
    }
    if (memorySnapshotDirty) {
      store.writePromptSnapshot(principalId, finalSessionId, {
        memoryText: memory,
        agentSessionId: finalAgentSessionId,
      })
    }
    // 补写还没落盘的记录（新会话 sessionId 来得太晚 / cron 等场景）
    if (includeUser && !userPersisted) {
      store.appendMessage(principalId, finalSessionId, userRecord)
    }
    if (toolsPersisted < toolRecords.length) {
      for (const rec of toolRecords.slice(toolsPersisted)) {
        store.appendMessage(principalId, finalSessionId, rec)
      }
    }
    // cron 的 silent 回合没有正文，不写入会话，避免之后在 App/通知里露出来。
    if (text) {
      store.appendMessage(principalId, finalSessionId, {
        type: 'assistant',
        text,
        source,
        // 固定时间的定时任务打标，空闲主动消息不打标
        cronTag: source === 'cron' && !!cronTag,
        // 定时任务的简要任务描述 / 任务 id（App 气泡标签、任务列表用）
        ...(source === 'cron' ? {
          cronSummary: cronMeta?.summary || '',
          cronTaskId: cronMeta?.taskId || '',
        } : {}),
        isError: !!result.isError,
        ...(result.interrupted ? { interrupted: true } : {}),
        timestamp: new Date().toISOString(),
      })
    }
    // 记下最近一次 cron 结果；下一轮聊天在尾部带上，方便主人追问时接话。
    if (source === 'cron' && text && !silentTurn && !result.isError) {
      try {
        store.writeLastCronResult(principalId, {
          text,
          at: new Date().toISOString(),
          source,
        })
      } catch {}
    }
    // 每次 cron 运行：workspace/cron-history.md 留痕 + cron-archive.jsonl 留完整请求/响应
    // + cron-last.json 记每个任务最近一次结果。
    if (source === 'cron') {
      const at = new Date().toISOString()
      const archiveEntry = {
        at,
        taskId: cronMeta?.taskId || '',
        task: taskLabel || '定时任务',
        summary: cronMeta?.summary || '',
        request: cronMeta?.request || prompt,
        response: text || '',
        silent: !!silentTurn,
        isError: !!result.isError,
        tools: toolRecords.map(record => record.name),
      }
      try { store.appendCronArchive(principalId, archiveEntry) } catch {}
      if (archiveEntry.taskId) {
        try {
          store.writeCronLast(principalId, archiveEntry.taskId, {
            at,
            text: String(text || '').slice(0, 500),
            silent: !!silentTurn,
            isError: !!result.isError,
          })
        } catch {}
      }
      try {
        store.appendCronHistory(principalId, {
          at,
          task: taskLabel || '定时任务',
          text: text || '',
          silent: silentTurn,
          isError: !!result.isError,
          tools: toolRecords.map(record => record.name),
        })
      } catch {}
    }
    store.touchSession(principalId, finalSessionId)

    try {
      let transcriptEvents = []
      try {
        transcriptEvents = readTranscriptUsage(finalAgentSessionId, { sinceMs: turnStartedAt - 100 })
      } catch (err) {
        logWarn('usage.transcript.fail', err.message, { principalId })
      }

      // transcript 有本次回合的完整逐次 usage（含 output），优先使用；
      // 只有 transcript 不可用时，才退回流事件并按 messageId 去重。
      let callEvents = []
      if (transcriptEvents.length) {
        callEvents = transcriptEvents.filter(event => {
          const usage = event.usage || {}
          return (Number(usage.input_tokens) || 0)
            + (Number(usage.output_tokens) || 0)
            + (Number(usage.cache_read_input_tokens) || 0)
            + (Number(usage.cache_creation_input_tokens) || 0) > 0
        })
      } else {
        const callMap = new Map()
        for (const event of llmUsageRecords) {
          const usage = event.usage || {}
          const key = event.messageId
            || `${event.ts || ''}|${event.model || ''}|${usage.input_tokens || 0}|${usage.cache_read_input_tokens || 0}`
          if (!callMap.has(key)) {
            callMap.set(key, {
              ...event,
              messageId: key,
              usage: {
                input_tokens: Number(usage.input_tokens) || 0,
                output_tokens: Number(usage.output_tokens) || 0,
                cache_creation_input_tokens: Number(usage.cache_creation_input_tokens) || 0,
                cache_read_input_tokens: Number(usage.cache_read_input_tokens) || 0,
              },
              tools: Array.isArray(event.tools) ? [...event.tools] : [],
            })
            continue
          }
          const existing = callMap.get(key)
          for (const field of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
            existing.usage[field] = Math.max(
              existing.usage[field] || 0,
              Number(usage[field]) || 0,
            )
          }
          for (const tool of (event.tools || [])) {
            if (tool && !existing.tools.includes(tool)) existing.tools.push(tool)
          }
          existing.subagent = !!(existing.subagent || event.subagent)
          if (!existing.model && event.model) existing.model = event.model
        }
        callEvents = [...callMap.values()].filter(event => {
          const usage = event.usage || {}
          return (Number(usage.input_tokens) || 0)
            + (Number(usage.output_tokens) || 0)
            + (Number(usage.cache_read_input_tokens) || 0)
            + (Number(usage.cache_creation_input_tokens) || 0) > 0
        }).sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0))
      }

      if (callEvents.length) {
        for (const [callIndex, event] of callEvents.entries()) {
          const usage = event.usage || {}
          appendUsage(principalId, {
            sessionId: finalSessionId,
            turnId,
            level: 'call',
            messagePreview: callIndex === 0 ? messagePreview : '',
            source,
            capability: 'chat',
            model: event.model || activeModel,
            provider,
            inputTokens: usage.input_tokens ?? usage.prompt_tokens ?? 0,
            outputTokens: usage.output_tokens ?? usage.completion_tokens ?? 0,
            cacheReadTokens: usage.cache_read_input_tokens ?? 0,
            cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
            turns: 1,
            latencyMs: 0,
            status: 'ok',
            tools: event.tools || [],
            subagent: !!event.subagent,
            ts: event.ts,
          })
        }
        logInfo('usage.calls', '', {
          principalId,
          sessionId: finalSessionId,
          count: callEvents.length,
          inputTokens: callEvents.reduce((sum, e) => sum + (Number(e.usage?.input_tokens) || 0), 0),
          outputTokens: callEvents.reduce((sum, e) => sum + (Number(e.usage?.output_tokens) || 0), 0),
          aggInputTokens: result.usage?.input_tokens ?? 0,
          aggOutputTokens: result.usage?.output_tokens ?? 0,
        })
      } else {
        // 没拿到逐次 usage 时退回整轮汇总记录，保证用量不丢
        appendUsage(principalId, {
          sessionId: finalSessionId,
          turnId,
          level: 'turn',
          messagePreview,
          source,
          capability: 'chat',
          model: activeModel,
          provider,
          inputTokens: result.usage?.input_tokens ?? result.usage?.prompt_tokens ?? 0,
          outputTokens: result.usage?.output_tokens ?? result.usage?.completion_tokens ?? 0,
          cacheReadTokens: result.usage?.cache_read_input_tokens ?? 0,
          cacheWriteTokens: result.usage?.cache_creation_input_tokens ?? 0,
          turns: result.turns ?? 0,
          latencyMs: Date.now() - turnStartedAt,
          status: result.isError ? 'error' : 'ok',
          tools: toolRecords.map(r => r.name),
        })
      }
    } catch (err) {
      logWarn('usage.append.fail', err.message, { principalId })
    }

    let savedContext = null
    // cron 和聊天共用同一个 Agent 会话：上下文统计也一起更新（下次聊天按它算压缩比例）。
    if (result.context) {
      try {
        savedContext = setSessionContext(principalId, finalSessionId, result.context)
        if (savedContext) {
          emit({ type: 'context', principalId, sessionId: finalSessionId, context: savedContext })
        }
      } catch (err) {
        logWarn('context.save.fail', err.message, { principalId })
      }
    }

    const finalResult = {
      text,
      ...(voiceText ? { voiceText } : {}),
      cost: result.cost ?? 0,
      turns: result.turns ?? 0,
      isError: !!result.isError,
      interrupted: !!result.interrupted,
      sessionId: finalSessionId,
    }
    emit({ type: 'result', principalId, sessionId: finalSessionId, ...finalResult })
    return finalResult
  })
}

/**
 * 手动压缩当前会话上下文（App 顶部上下文条的按钮）。
 *
 * 与自动压缩共用 compactSessionContext：把较早消息压成长期记忆摘要。
 * 压缩完成后不立即换 Agent 会话，而是暂存「最近对话交接」；
 * 下一回合由 runTurn 换新 Agent 会话并注入，App 的聊天历史保持不变。
 *
 * @returns {Promise<{ok: boolean, error?: string, partial?: boolean, compactedUpto?: number}>}
 */
export async function compactSessionNow({ principalId, roleOverride = null } = {}) {
  if (!principalId) return { ok: false, error: '缺少用户信息' }
  const principal = buildEffectivePrincipal(principalId, roleOverride)

  return withPrincipalLock(principalId, async () => {
    const current = store.getCurrentSession(principalId)
    const displaySessionId = current?.sessionId || null
    if (!displaySessionId) {
      return { ok: false, error: '还没有会话，先发一条消息再来压缩喵' }
    }
    const modelConfig = resolveChatModel({ principalId, principal })
    if (modelConfig.error) {
      return { ok: false, error: modelConfig.error }
    }
    const compacted = await compactSessionContext({
      principalId,
      displaySessionId,
      apiKey: modelConfig.apiKey,
      baseUrl: modelConfig.baseUrl,
      authMode: modelConfig.authMode,
      model: modelConfig.activeModel,
    })
    if (!compacted) {
      return { ok: false, error: '没有可压缩的内容（消息太少，或已经处理过了）' }
    }
    if (compacted.partial) {
      // 旧消息还没压完：保留旧 Agent 会话，用户再点一次继续。
      return { ok: true, partial: true, compactedUpto: compacted.compactedUpto }
    }
    // 丢弃旧快照，下一回合按含压缩摘要的最新长期记忆重建 system prompt。
    store.clearPromptSnapshot(principalId, displaySessionId)
    store.setSessionPendingHandoff(principalId, displaySessionId, compacted.handoffBlock || '')
    // 上下文条跟着整理：压缩后旧历史会缩成交接块，先写一份预估快照，
    // 下一轮回复拿到真实 usage 后自然覆盖。pendingCompact 用于 App 标出「压缩后」。
    try {
      markSessionContextCompacted(principalId, displaySessionId, {
        handoffChars: String(compacted.handoffBlock || '').length,
      })
    } catch (err) {
      logWarn('context.compact.snapshot.fail', err.message, { principalId })
    }
    logInfo('context.compact.manual', '', {
      principalId,
      sessionId: displaySessionId,
      compactedUpto: compacted.compactedUpto,
      handoffChars: (compacted.handoffBlock || '').length,
    })
    return { ok: true, partial: false, compactedUpto: compacted.compactedUpto }
  })
}
