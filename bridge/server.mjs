/**
 * Bridge Server
 *
 * 职责：
 *   - 接收外部 adapter 的消息
 *   - 把外部用户映射成 principal
 *   - 交给每用户调度器 + ConversationService
 *   - 通过 WebSocket 广播事件给 Electron
 *   - 执行非 main 用户的定时任务
 *
 * 端口只绑定 127.0.0.1；不对外网开放。
 */

import express from 'express'
import { WebSocketServer } from 'ws'
import { createServer, request as httpRequest } from 'http'
import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { ROOT, PC_MAIN_ID, outboxDir } from '../core/paths.mjs'
import { loadBridgeConfig } from '../core/config.mjs'
import { resolvePrincipal, getPrincipal, listPrincipals, getPrimaryAccount } from '../core/principals.mjs'
import { ensureUser, getCurrentSession, readPersona, lastUserMessageAt } from '../core/user-store.mjs'
import { generateInterimNotice } from '../core/interim-notice.mjs'
import { runTurn } from '../core/conversation.mjs'
import { killAllWarmSessions, disposeAllWarmSessions } from '../agents/agent.mjs'
import { Scheduler } from '../core/scheduler.mjs'
import { startCronManager } from '../core/cron.mjs'
import { syncAllScheduleReminders, buildScheduleReminderPrompt, markScheduleReminderSent, findSchedule, prepareScheduleConfirm, finalizeScheduleConfirm, formatScheduleConfirmTemplate, SCHEDULE_TASK_KIND, SCHEDULE_CONFIRM_KIND } from '../core/schedule.mjs'
import { formatScheduleReminder } from '../core/schedule-store.mjs'
import { cronSummaryOf } from '../core/cron-info.mjs'
import { recordAndroidLocation } from '../core/user-context.mjs'
import { ingestLedgerEvent } from '../core/notify-ledger.mjs'
import { orderDeliveryAccounts } from '../core/delivery.mjs'
import { listDevices, isToolEnabled, readSettings as readAppSettings } from '../core/app-store.mjs'
import { getExternalToolDefinition } from '../core/external-tools.mjs'
import { handleIncomingOnboarding } from '../core/onboarding.mjs'
import { loadAdapters } from '../core/adapters.mjs'
import { sanitizeOutgoingText } from '../core/text-filter.mjs'
import { readOwnerToken, verifyOwnerToken } from '../core/owner-token.mjs'
import { createApproval, waitForDecision } from '../core/admin-approvals.mjs'
import { ensureFileDirs, prepareInbound, listOutboxFiles, takeOutboxBatch, markOutboxSent, isImageFile } from '../core/files.mjs'
import { synthesizeSpeechResult, voiceStyleForState } from '../core/voice.mjs'
import { readState, evaluateState } from '../core/state.mjs'
import { logInfo, logWarn, logError } from '../core/logger.mjs'

const config = loadBridgeConfig()
const HTTP_PORT = config.httpPort ?? 7779
const WS_PORT = config.wsPort ?? 7780
const HOST = '127.0.0.1'

// 工具子进程 -> Bridge 的内部通道。只给 android_native provider 注入，且只监听本机。
const INTERNAL_TOKEN = process.env.JARVIS_INTERNAL_TOKEN || crypto.randomBytes(24).toString('hex')
process.env.JARVIS_INTERNAL_TOKEN = INTERNAL_TOKEN
process.env.JARVIS_BRIDGE_INTERNAL_URL = `http://127.0.0.1:${HTTP_PORT}`

// 非主会话：超过这个时间还没最终回复，先发一句「正在处理」提示
const INTERIM_NOTICE_DELAY_MS = 10_000

// 单回合最多发送的文件数：微信 iLink 对单次入站消息的回复数量有限制，
// 一次发太多会触发 ret:-2 prepare failed，多出的文件留到下一回合。
const MAX_OUTBOX_FILES_PER_TURN = 6

// 用户最后互动时间（用于空闲触发任务，例如「长时间没见就无聊」）；Bridge 启动时间作为初始基线
const bridgeStartedAt = Date.now()
const lastActivity = new Map()

function getLastActivityFor(principalId) {
  if (lastActivity.has(principalId)) return lastActivity.get(principalId)
  // Bridge 刚重启、内存里没有：从会话记录里恢复最后一条用户消息时间
  const fromSessions = lastUserMessageAt(principalId)
  if (fromSessions) {
    lastActivity.set(principalId, fromSessions)
    return fromSessions
  }
  return bridgeStartedAt
}

// ── WebSocket 广播 ────────────────────────────────────────────────────────────

const wss = new WebSocketServer({ host: HOST, port: WS_PORT })

function broadcast(event) {
  const data = JSON.stringify(event)
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data)
  }
}

setInterval(() => {
  for (const ws of wss.clients) if (ws.readyState === 1) ws.ping()
}, 25_000).unref()

// 心情的时间漂移改为在 core/state.mjs 里按时间戳惰性结算（不再需要定时器）

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'status', ...getStatus() }))
})

// ── Adapter 加载 ──────────────────────────────────────────────────────────────

const adapters = await loadAdapters()

// 手机端上报的事件（票务通知监听 → 自动同步行程），处理函数定义在下方。
adapters.app?.setDeviceEventHandler?.((payload) => handleDeviceEvent(payload))

// 每个 principal 正在处理/排队的回合数：用于 App 的持续运行状态。
const pendingTurns = new Map()

function changePendingTurns(principalId, delta) {
  const next = Math.max(0, (pendingTurns.get(principalId) || 0) + delta)
  if (next) pendingTurns.set(principalId, next)
  else pendingTurns.delete(principalId)
  return next
}

/** 把回合状态推给该用户已连接的 App；App 离线时由 /session/current 兜底。 */
function notifyAppStatus(principalId, patch) {
  try {
    adapters.app?.setTurnStatus?.(principalId, patch)
  } catch {}
}

// ── 调度器 ────────────────────────────────────────────────────────────────────

const scheduler = new Scheduler({
  concurrency: config.scheduler?.userConcurrency ?? 2,
  onEvent: (event) => broadcast(event),
})

// ── 入站消息 ──────────────────────────────────────────────────────────────────

async function sendText(principalId, sourceType, accountId, externalUserId, text, replyTo = null, opts = {}) {
  const adapter = adapters[sourceType]
  if (!adapter) throw new Error(`未知 adapter: ${sourceType}`)
  await adapter.send(replyTo || externalUserId, text, { accountId, principalId, ...opts })
}

async function sendReply(principalId, sourceType, accountId, externalUserId, result, replyTo = null) {
  if (!result.text) return
  try {
    await sendText(principalId, sourceType, accountId, externalUserId, result.text, replyTo)
  } catch (err) {
    logError('reply.fail', err.message, { principalId, sourceType })
  }
}

/**
 * 语音回复：App 设置里开启「语音回复」后，把回复里 <voice>…</voice> 圈出的口语段
 * 合成为语音写入发件箱，随后 deliverOutbox 会把它作为音频消息发出。
 * 没有 <voice> 段或合成失败时只发文字，不影响正常回复。
 */
async function queueVoiceReply(principalId, sourceType, result) {
  if (sourceType !== 'app') return
  const text = String(result?.voiceText || '').trim()
  if (!text || result?.isError) return
  let enabled = false
  try { enabled = !!readAppSettings(principalId)?.voiceReply } catch {}
  if (!enabled) return
  // 先取当前状态，再按状态生成语音风格（基础猫娘音色不变，调语速/音调/音量 + 风格指令）
  let style = null
  let stateInfo = null
  try {
    const st = readState(principalId)
    const view = evaluateState(st, new Date())
    stateInfo = {
      mood: Number(st.mood) || 0,
      energy: Math.round(Number(st.energy) || 0),
      affection: Math.round(Number(st.affection) || 0),
      state: view.stateLabel || '',
      special: view.special || '',
    }
    style = voiceStyleForState({
      mood: st.mood,
      energy: st.energy,
      affection: st.affection,
      modifiers: view.modifiers,
      special: view.special,
    })
  } catch {}
  try {
    // 情绪控制标签只拼进给 TTS 的文本，不会出现在正文里
    const speechText = style?.tag ? `${style.tag}${text}` : text
    const speech = await synthesizeSpeechResult(speechText, style || {})
    const ext = speech.mimeType === 'audio/mpeg' ? '.mp3' : '.wav'
    const dir = outboxDir(principalId)
    fs.mkdirSync(dir, { recursive: true })
    const d = new Date()
    const pad = n => String(n).padStart(2, '0')
    const fileName = `语音回复_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${ext}`
    fs.writeFileSync(path.join(dir, fileName), speech.buffer)
    logInfo('voice.reply.gen', fileName, {
      principalId,
      bytes: speech.buffer.length,
      provider: speech.provider || '',
      model: speech.model || '',
      state: stateInfo,
      style: style ? { rate: style.rate, pitch: style.pitch, volume: style.volume, tag: style.tag || '', instruction: style.instruction } : null,
    })
  } catch (err) {
    logWarn('voice.reply.fail', err.message, { principalId })
  }
}

/**
 * 回合结束后投递发件箱：把 outbox 里的文件逐个发送，成功后归档到 sent/。
 * adapter 未实现 sendFile 时静默跳过。
 */
async function deliverOutbox(principalId, sourceType, accountId, externalUserId, replyTo = null) {
  const adapter = adapters[sourceType]
  if (!adapter?.sendFile) return
  const target = replyTo || externalUserId

  let files = []
  try {
    files = listOutboxFiles(principalId)
  } catch (err) {
    logError('outbox.read.fail', err.message, { principalId })
    return
  }
  if (!files.length) return

  // 限制单回合发送数量，避免触发微信回复条数限制（ret:-2 prepare failed）
  const { batch, remaining } = takeOutboxBatch(files, MAX_OUTBOX_FILES_PER_TURN)
  if (remaining > 0) {
    logWarn('outbox.defer', `本轮发送 ${batch.length} 个，剩余 ${remaining} 个留待下一回合`, {
      principalId,
      total: files.length,
    })
    broadcast({ type: 'outbox_defer', principalId, sent: batch.length, remaining })
  }

  for (const f of batch) {
    try {
      // 图片走图片消息通道（微信里直接显示为图片），其余走文件通道
      const useImage = isImageFile(f.name) && typeof adapter.sendImage === 'function'
      const sendOne = useImage ? adapter.sendImage : adapter.sendFile
      await sendOne.call(adapter, target, f.path, { accountId, fileName: f.name, principalId })
      markOutboxSent(principalId, f.path)
      broadcast({ type: 'outbound_file', principalId, fileName: f.name, ok: true, kind: useImage ? 'image' : 'file' })
      logInfo('file.sent', f.name, { principalId, kind: useImage ? 'image' : 'file' })
    } catch (err) {
      logError('file.fail', err.message, { principalId, file: f.name })
      broadcast({ type: 'outbound_file', principalId, fileName: f.name, ok: false, error: err.message })
    }
  }
}

/**
 * 选择一个投递账号：主动消息 App 优先；App 离线也选 App，
 * 由 app adapter 排队，等 App 后台服务重连后补发。
 */
/** 取该 principal 最近活跃的 App 设备（只用于路由，不代表身份）。 */
function pickAppDevice(principal) {
  try {
    const devices = listDevices(principal.id)
    return devices.find(device => device?.deviceId) || null
  } catch {
    return null
  }
}

function pickDeliveryAccount(principal) {
  const appDevice = pickAppDevice(principal)
  if (appDevice && adapters.app?.send) {
    return { sourceType: 'app', accountId: 'default', externalUserId: appDevice.deviceId }
  }
  const accounts = orderDeliveryAccounts(principal)
  const appAccount = accounts.find(a => a.sourceType === 'app' && adapters.app?.send
    && a.externalUserId === 'owner')
    || accounts.find(a => a.sourceType === 'app' && adapters.app?.send)
  if (appAccount) return appAccount
  for (const account of accounts) {
    const adapter = adapters[account.sourceType]
    if (adapter?.send) return account
  }
  return null
}

/**
 * 主动消息（定时任务/日程提醒）优先投递 App；App 离线时排队，不自动转微信。
 * 微信回复仍由 sendReply 按原消息来源发送，不受这里影响。
 */
async function sendToPrincipal(principal, text, opts = {}) {
  const appDevice = pickAppDevice(principal)
  if (appDevice && adapters.app?.send) {
    try {
      await adapters.app.send(appDevice.deviceId, text, {
        accountId: 'default',
        principalId: principal.id,
        tag: opts.tag || '',
        cronSummary: opts.cronSummary || '',
      })
      return { sourceType: 'app', accountId: 'default', externalUserId: appDevice.deviceId }
    } catch (err) {
      logWarn('deliver.fail', err.message, { principalId: principal.id, sourceType: 'app' })
    }
  }
  const accounts = orderDeliveryAccounts(principal)
  const appAccount = accounts.find(a => a.sourceType === 'app' && adapters.app?.send
    && a.externalUserId === 'owner')
    || accounts.find(a => a.sourceType === 'app' && adapters.app?.send)
  if (appAccount) {
    try {
      await adapters.app.send(appAccount.externalUserId, text, {
        accountId: appAccount.accountId,
        principalId: principal.id,
        tag: opts.tag || '',
        cronSummary: opts.cronSummary || '',
      })
      return appAccount
    } catch (err) {
      logWarn('deliver.fail', err.message, { principalId: principal.id, sourceType: 'app' })
      return null
    }
  }
  for (const account of accounts) {
    const adapter = adapters[account.sourceType]
    if (!adapter?.send) continue
    try {
      await adapter.send(account.externalUserId, text, { accountId: account.accountId })
      return account
    } catch (err) {
      logWarn('deliver.fail', err.message, { principalId: principal.id, sourceType: account.sourceType })
    }
  }
  return null
}

export function routeIncoming({
  sourceType,
  accountId = 'default',
  externalUserId,
  principalId = null,
  replyTo = null,
  text,
  attachments = [],
  media = [],
  timestamp = new Date().toISOString(),
  owner = false,
}) {
  const principal = principalId
    ? getPrincipal(principalId)
    : resolvePrincipal({ sourceType, accountId, externalUserId })
  ensureUser(principal.id)
  lastActivity.set(principal.id, Date.now())
  const current = getCurrentSession(principal.id)

  logInfo('message.in', '', {
    principalId: principal.id,
    sourceType,
    textLen: String(text || '').length,
    attachments: attachments?.length || 0,
    owner: !!owner,
  })

  // 让 PC 端实时看到用户发来的消息；source 只用于 UI/路由
  broadcast({
    type: 'incoming',
    sourceType,
    accountId,
    principalId: principal.id,
    displayName: principal.displayName,
    sessionId: current?.sessionId || null,
    payload: {
      from: externalUserId,
      text,
      // 只广播元信息，不把二进制内容发到 WS
      attachments: (attachments || []).map(a => ({
        kind: a.kind || 'file',
        fileName: a.fileName || '',
        size: Buffer.isBuffer(a.buffer) ? a.buffer.length : (a.size ?? 0),
      })),
      timestamp,
    },
  })

  // 新用户先做风格引导，不进入模型
  const onboarding = handleIncomingOnboarding({
    principalId: principal.id,
    isNew: !!principal.isNew,
    text,
  })
  if (onboarding.handled) {
    sendText(principal.id, sourceType, accountId, externalUserId, onboarding.reply, replyTo).catch(err => {
      console.error(`[onboarding] ${principal.id} 发送引导失败:`, err.message)
    })
    return { ok: true, principalId: principal.id, onboarding: true }
  }

  const pending = changePendingTurns(principal.id, 1)
  notifyAppStatus(principal.id, { state: 'queued', pending })

  scheduler.enqueue(principal.id, async () => {
    let result
    let replyDone = false
    let interimTimer = null
    notifyAppStatus(principal.id, { state: 'started', pending: pendingTurns.get(principal.id) || pending })

    // 非主会话：10 秒内没有最终回复时，先发一句符合人设的「正在处理」
    if (principal.id !== PC_MAIN_ID) {
      interimTimer = setTimeout(async () => {
        if (replyDone) return
        try {
          const persona = readPersona(principal.id)
          const appSettings = readAppSettings(principal.id)
          const rawNotice = await generateInterimNotice({
            persona,
            displayName: principal.displayName,
            statusStyle: appSettings.aiStatusStyle,
            statusSuffix: appSettings.aiStatusSuffix,
          })
          if (replyDone) return
          const notice = sanitizeOutgoingText(rawNotice).text
          if (!notice) return
          // App 里用持续状态条展示，不额外插入一条临时消息。
          notifyAppStatus(principal.id, { state: 'interim', text: notice })
          await sendText(principal.id, sourceType, accountId, externalUserId, notice, replyTo, { interim: true })
          console.log(`[bridge] 已发送「正在处理」提示 (${principal.id}): ${notice}`)
        } catch (err) {
          console.warn(`[bridge] 「正在处理」提示发送失败 (${principal.id}):`, err.message)
        }
      }, INTERIM_NOTICE_DELAY_MS)
    }

    const turnStarted = Date.now()
    try {
      ensureFileDirs(principal.id)
      // 附件落盘 + 解析预览，拼进 prompt
      const attachmentBlock = attachments?.length
        ? await prepareInbound(principal.id, attachments)
        : ''
      const prompt = [text, attachmentBlock].filter(Boolean).join('\n\n')

      if (!prompt) {
        result = { text: '', cost: 0, turns: 0, isError: false, sessionId: current?.sessionId || null }
      } else {
        result = await runTurn({
          principalId: principal.id,
          prompt,
          displayText: text,
          userAttachments: media,
          // owner 只由 owner token 决定；App/微信没有 token 都按普通用户执行。
          roleOverride: owner ? 'owner' : ((sourceType === 'app' || sourceType === 'weixin') ? 'user' : null),
          emit: (event) => {
            broadcast({
              ...event,
              sourceType,
              accountId,
              displayName: principal.displayName,
            })
            // App 的持续运行状态：不混入消息时间线。
            if (event.type === 'tool') {
              notifyAppStatus(principal.id, { state: 'tool', tool: event.name })
            } else if (event.type === 'text') {
              notifyAppStatus(principal.id, { state: 'writing' })
            }
          },
        })
      }
    } catch (err) {
      logError('turn.fail', err?.message || String(err), { principalId: principal.id })
      result = { text: '服务暂时不可用，请稍后再试。', isError: true }
    }

    logInfo('turn.done', '', {
      principalId: principal.id,
      sourceType,
      ms: Date.now() - turnStarted,
      isError: !!result?.isError,
      cost: result?.cost ?? 0,
      turns: result?.turns ?? 0,
    })

    // 最终回复开始发送：停掉「正在处理」计时器
    replyDone = true
    if (interimTimer) clearTimeout(interimTimer)

    // 成功或失败都给用户一条回复；失败时的文案已在 conversation 里对普通用户脱敏
    await sendReply(principal.id, sourceType, accountId, externalUserId, result, replyTo)
    if (result.isError) {
      broadcast({
        type: 'error',
        sourceType,
        accountId,
        principalId: principal.id,
        sessionId: result.sessionId || null,
        text: result.text,
      })
    }

    // 开启「语音回复」时，把文字回复合成为语音一并写入发件箱
    await queueVoiceReply(principal.id, sourceType, result)

    // 回合结束后投递发件箱
    await deliverOutbox(principal.id, sourceType, accountId, externalUserId, replyTo)
  }).finally(() => {
    const left = changePendingTurns(principal.id, -1)
    notifyAppStatus(principal.id, left ? { state: 'queued', pending: left } : { state: 'done' })
  }).catch(err => {
    logError('turn.queue.fail', err?.message || String(err), { principalId: principal.id })
  })

  return { ok: true, principalId: principal.id }
}

// ── 用户 Cron（main 的 cron 在 Electron 里跑） ───────────────────────────────
// 「定时任务」是独立的调度引擎（core/cron.mjs）。日程的提醒也是一种内部一次性
// 定时任务里的日程内部任务：
//   - kind=schedule_reminder：到点提醒（用最新主人状态现拼 prompt，提醒后标已提醒）
//   - kind=schedule_confirm ：到预计完成时间询问是否完成（最多 3 次，问满后 24h 无回复视为完成）
// 日程本身不再有自己的轮询器。

const cron = startCronManager({
  // main 的 cron 在 Electron 进程里跑；这里动态覆盖所有非 main 用户
  principalFilter: (p) => p.id !== 'pc-main',
  onEvent: (event) => broadcast(event),
  enqueue: (principalId, fn) => scheduler.enqueue(principalId, fn),
  getLastActivity: getLastActivityFor,
  runTask: (principal, task) => {
    const isScheduleReminder = task.kind === SCHEDULE_TASK_KIND
    const isScheduleConfirm = task.kind === SCHEDULE_CONFIRM_KIND
    if (isScheduleConfirm) {
      // 先判断这次确认是否还该进行（完成/取消/停问/超时/auto 直接结算）；
      // ask 的询问结算在 deliver（模型可能判断“已知还没完成”而跳过）
      const prep = prepareScheduleConfirm(principal.id, task)
      if (prep.action !== 'ask') {
        return Promise.resolve({ text: '', isError: false, sessionId: null, scheduleConfirm: prep.action })
      }
      return runTurn({
        principalId: principal.id,
        prompt: prep.prompt,
        source: 'cron',
        taskLabel: '日程完成确认',
        cronTag: false,
        cronMeta: { taskId: task.id || '', summary: '日程完成确认', request: task.prompt || prep.prompt },
        emit: (event) => broadcast({
          ...event,
          sourceType: getPrimaryAccount(principal)?.sourceType,
          displayName: principal.displayName,
        }),
      }).then((res) => ({ ...res, scheduleConfirm: 'ask', scheduleId: task.scheduleId }))
        .catch((err) => ({ text: '', isError: true, error: err?.message || String(err), scheduleConfirm: 'ask', scheduleId: task.scheduleId }))
    }
    const prompt = isScheduleReminder
      ? (buildScheduleReminderPrompt(principal.id, task.scheduleId) || task.prompt)
      : task.prompt
    const summary = isScheduleReminder ? '日程提醒' : cronSummaryOf(task)
    return runTurn({
      principalId: principal.id,
      prompt,
      source: 'cron',
      taskLabel: isScheduleReminder ? '日程提醒' : (task.id || '定时任务'),
      // 固定时间的任务打「定时任务」标；空闲主动消息、日程提醒不打标
      cronTag: !task.schedule?.idleHours && !isScheduleReminder,
      // 给气泡标签 + 完整留档用：任务 id / 一句话简介 / 原始任务请求
      cronMeta: { taskId: task.id || '', summary, request: task.prompt || prompt },
      emit: (event) => broadcast({
        ...event,
        sourceType: getPrimaryAccount(principal)?.sourceType,
        displayName: principal.displayName,
      }),
    })
  },
  deliver: async (principal, task, result) => {
    const isScheduleReminder = task.kind === SCHEDULE_TASK_KIND
    const isScheduleConfirm = task.kind === SCHEDULE_CONFIRM_KIND

    if (isScheduleConfirm) {
      if (result.scheduleConfirm !== 'ask') {
        logInfo('cron.silent', '', { principalId: principal.id, taskId: task.id, confirm: result.scheduleConfirm || 'skip' })
        return
      }
      // 空正文且没报错 = 模型按提示 [SILENT] 跳过（已知还没完成，不问）：
      // 不计询问次数、不发模板兜底，系统顺延下次确认
      const skipped = !result.isError && !result.text
      finalizeScheduleConfirm(principal.id, task.scheduleId, { skipped })
      if (skipped) {
        logInfo('cron.silent', '', { principalId: principal.id, taskId: task.id, confirm: 'skipped' })
        return
      }
      let replyText = result.text
      if (result.isError || !replyText) {
        replyText = formatScheduleConfirmTemplate(findSchedule(principal.id, task.scheduleId))
      }
      if (!replyText) return
      const account = await sendToPrincipal(principal, replyText, { tag: '', cronSummary: '' })
      if (!account) {
        logWarn('cron.no-account', '', { principalId: principal.id, taskId: task.id })
        return
      }
      logInfo('cron.deliver', '', { principalId: principal.id, taskId: task.id, sourceType: account.sourceType })
      await deliverOutbox(principal.id, account.sourceType, account.accountId, account.externalUserId)
      broadcast({ type: 'cron_result', principalId: principal.id, taskId: task.id, text: replyText, sessionId: result.sessionId })
      return
    }

    // 日程提醒：无论文案发没发出去，都标记已提醒（一次性任务已被 cron 引擎删除；
    // 不标记的话下次启动对账会把这条提醒重建出来重发）
    if (isScheduleReminder && task.scheduleId) markScheduleReminderSent(principal.id, task.scheduleId)

    // 日程提醒的模型回合失败/空文本 → 退回模板文案，尽量把提醒发出去（旧行为）
    let replyText = result.text
    if (isScheduleReminder && (result.isError || !replyText)) {
      const item = findSchedule(principal.id, task.scheduleId)
      if (item) replyText = formatScheduleReminder(item)
    }
    if (result.isError && !isScheduleReminder) return
    // [SILENT]：夜间等场景下不打扰用户（runTurn 已统一清理，silent 回合 text 为空）
    if (!replyText) {
      logInfo('cron.silent', '', { principalId: principal.id, taskId: task.id })
      return
    }
    // App 在线时优先发到 App，否则回退到微信等主账号
    const showCronTag = !(task.schedule?.idleHours || isScheduleReminder)
    const account = await sendToPrincipal(principal, replyText, {
      tag: showCronTag ? 'cron' : '',
      // App 气泡上的「定时任务 · <简要描述>」用
      cronSummary: showCronTag ? cronSummaryOf(task) : '',
    })
    if (!account) {
      logWarn('cron.no-account', '', { principalId: principal.id, taskId: task.id })
      return
    }
    logInfo('cron.deliver', '', { principalId: principal.id, taskId: task.id, sourceType: account.sourceType })
    await deliverOutbox(principal.id, account.sourceType, account.accountId, account.externalUserId)
    broadcast({ type: 'cron_result', principalId: principal.id, taskId: task.id, text: replyText, sessionId: result.sessionId })
  },
})

// ── 手机通知事件（票务通知 → 自动同步行程 / 邮件通知 → 触发邮件监控） ──────
// 手机端 NotificationListenerService 读到 12306 票务通知 / 邮箱 App 新邮件通知后，
// 经 App WebSocket 发来 device_event；这里走和定时任务相同的 runTurn 流程处理。

const recentDeviceEvents = new Set()
const DEVICE_EVENT_DEDUPE_LIMIT = 200
const DEVICE_EVENT_KINDS = new Set(['ticket_notification', 'email_notification'])

function buildTicketNotificationPrompt(event) {
  const appName = event.app || event.package || '手机应用'
  let when = ''
  try { when = new Date(event.at || Date.now()).toLocaleString('zh-CN', { hour12: false }) } catch {}
  const raw = [event.title, event.text].filter(Boolean).join('\n').trim()
  return [
    '【手机通知监听｜票务行程自动同步】',
    `手机在 ${when} 收到一条来自「${appName}」的票务通知，原文如下：`,
    '"""',
    raw,
    '"""',
    '请按行程管理规则自动处理：',
    '1. 通知里有明确的车次/航班号、日期、出发到达时间等完整出票信息时：把已确认的信息更新到 workspace/行程规划.md 的「近期行程」（标注已购票），并按 workspace/schedule-reminder-rules.md 用 amap 算好出发时间与路程，用 schedule 工具创建「出发前约1小时提醒」和「出发时刻」两段日程（赶火车至少提前30分钟到站、赶飞机至少提前1.5小时到机场；大型出行再加一条提前一天准备物品的提醒）；',
    '2. 信息不完整或不确定时不要猜车次，只简短告诉主人收到了什么、还缺什么；',
    '3. 最后用符合人设的语气简短告诉主人处理结果（1-3句）。',
  ].join('\n')
}

function buildEmailNotificationPrompt(event) {
  const appName = event.app || event.package || '邮箱 App'
  let when = ''
  try { when = new Date(event.at || Date.now()).toLocaleString('zh-CN', { hour12: false }) } catch {}
  const raw = [event.title, event.text].filter(Boolean).join('\n').trim()
  return [
    '【邮件通知推送｜新邮件自动检查】',
    `手机邮箱 App「${appName}」在 ${when} 弹了新邮件通知，原文如下：`,
    '"""',
    raw,
    '"""',
    '请按 workspace/email-rules.md 的规则处理邮箱新邮件：',
    '1. 读取 workspace/email-watch-state.json 的 lastProcessedUid；用 email 工具（action=list, limit=20）列出 INBOX 最近邮件，对本轮新邮件（uid > lastProcessedUid）逐封 action=read 读正文并按规则分类。',
    '2. 广告/推销/系统通知 → 静默跳过；事务性/需要行动的 → 发简洁的猫娘风格提醒并问要不要建日程（有明确时间地点给出建议时间）；不确定的先问主人并问这类邮件以后怎么处理。',
    '3. 处理完把 email-watch-state.json 的 lastProcessedUid 更新为本批最大 uid（包括跳过的），updatedAt 写当前时间。',
    '4. 需要提醒就正常输出提醒文案；不需要提醒就只输出 [SILENT]（不要输出任何其他文字）。',
    '5. 创建外出日程前先读 workspace/schedule-reminder-rules.md，用 amap 算行程并按规则建出发前提醒（固定时间窗事件用 expectedDoneAt + autoComplete=true）。',
  ].join('\n')
}

// 支付/短信事件 → 自动记账（不走 LLM，纯规则解析 + 去重 + 入账；出行类才发提醒）
function handleLedgerDeviceEvent({ principalId, deviceId, event }) {
  const principal = getPrincipal(principalId)
  if (!principal) return
  const result = ingestLedgerEvent(principalId, event)
  if (!result || result.action === 'ignored' || result.action === 'duplicate') return
  if (result.action === 'error') {
    logWarn('notify.ledger.error', result.error || '', { principalId, kind: event.kind || '' })
    return
  }
  logInfo('notify.ledger', result.action, {
    principalId,
    kind: event.kind || '',
    app: event.app || '',
    entryId: result.entry?.id || '',
    category: result.entry?.category || '',
    amount: result.entry?.amount ?? null,
    direction: result.entry?.direction || '',
  })
  // 出行差旅提醒 + 预算超支提醒（可能是空）
  const ledgerMessage = [result.notifyText, result.budgetText].filter(Boolean).join('\n')
  if (!ledgerMessage) return
  sendToPrincipal(principal, ledgerMessage, { tag: '', cronSummary: '' })
    .then(async (account) => {
      if (!account) {
        logWarn('notify.ledger.no-account', '', { principalId })
        return
      }
      await deliverOutbox(principal.id, account.sourceType, account.accountId, account.externalUserId)
      broadcast({ type: 'cron_result', principalId: principal.id, taskId: 'device-ledger', text: ledgerMessage, sessionId: null })
    })
    .catch(err => logError('notify.ledger.deliver_fail', err?.message || String(err), { principalId }))
}

function handleDeviceEvent({ principalId, deviceId, event }) {
  if (event && (event.kind === 'sms_received' || event.kind === 'payment_notification')) {
    handleLedgerDeviceEvent({ principalId, deviceId, event })
    return
  }
  if (!event || !DEVICE_EVENT_KINDS.has(event.kind)) return
  const raw = [event.title, event.text].filter(Boolean).join('\n').trim()
  if (!raw) return
  const key = event.id || `${event.kind}|${event.at}|${raw}`
  if (recentDeviceEvents.has(key)) return
  recentDeviceEvents.add(key)
  if (recentDeviceEvents.size > DEVICE_EVENT_DEDUPE_LIMIT) {
    recentDeviceEvents.delete(recentDeviceEvents.values().next().value)
  }
  const principal = getPrincipal(principalId)
  if (!principal) return
  const isEmail = event.kind === 'email_notification'
  const taskLabel = isEmail ? '邮件推送' : '票务通知'
  const taskId = isEmail ? 'device-email' : 'device-ticket'
  const prompt = isEmail ? buildEmailNotificationPrompt(event) : buildTicketNotificationPrompt(event)
  logInfo('device_event.handle', '', {
    principalId,
    deviceId: deviceId || '',
    kind: event.kind,
    app: event.app || '',
    eventId: event.id || '',
  })
  scheduler.enqueue(principal.id, async () => {
    changePendingTurns(principal.id, 1)
    try {
      const result = await runTurn({
        principalId: principal.id,
        prompt,
        source: 'cron',
        taskLabel,
        cronTag: false,
        cronMeta: { taskId, summary: taskLabel, request: raw },
        emit: (ev) => broadcast({
          ...ev,
          sourceType: getPrimaryAccount(principal)?.sourceType,
          displayName: principal.displayName,
        }),
      })
      if (result?.isError) {
        logWarn('device_event.turn_failed', result?.error || '', { principalId, eventId: event.id || '' })
        return
      }
      // [SILENT] 回合 text 已被 runTurn 清空：不打扰主人
      if (!result?.text) {
        logInfo('device_event.silent', '', { principalId, taskId })
        return
      }
      const account = await sendToPrincipal(principal, result.text, { tag: '', cronSummary: '' })
      if (!account) {
        logWarn('device_event.no-account', '', { principalId })
        return
      }
      await deliverOutbox(principal.id, account.sourceType, account.accountId, account.externalUserId)
      broadcast({ type: 'cron_result', principalId: principal.id, taskId, text: result.text, sessionId: result.sessionId })
    } finally {
      const left = changePendingTurns(principal.id, -1)
      notifyAppStatus(principal.id, left ? { state: 'queued', pending: left } : { state: 'done' })
    }
  }).catch(err => {
    logError('device_event.fail', err?.message || String(err), { principalId })
  })
}

// 启动对账：把现有 pending 日程的提醒同步成定时任务（幂等，缺的补上、孤儿清掉）
for (const p of listPrincipals()) {
  if (p.id === 'pc-main') continue
  try { syncAllScheduleReminders(p.id) } catch (err) { console.error('[schedule] 启动同步失败', p.id, err?.message || err) }
}

// ── 启动 adapter ──────────────────────────────────────────────────────────────

for (const [adapterId, adapterConf] of Object.entries(config.adapters ?? {})) {
  if (!adapterConf.enabled) continue
  const adapter = adapters[adapterId]
  if (!adapter) {
    console.warn(`[bridge] 未找到 adapter 模块：${adapterId}`)
    continue
  }
  const accountKeys = Array.isArray(adapterConf.accounts) && adapterConf.accounts.length
    ? [...new Set(adapterConf.accounts)]
    : [adapterConf.account || 'default']

  for (const accountId of accountKeys) {
    adapter.start((payload) => {
      let owner = payload.owner === true
      // 微信兜底方案 A：对绑定为 owner 的微信账号，服务端代持 owner token。
      // 权限判定仍然只比较 token；这里的角色只决定是否注入服务端持有的 token。
      if (!owner && adapterId === 'weixin' && payload.from) {
        try {
          const p = resolvePrincipal({
            sourceType: adapterId,
            accountId,
            externalUserId: payload.from,
          })
          if (p?.role === 'owner') {
            owner = verifyOwnerToken(readOwnerToken())
          }
        } catch {}
      }
      return routeIncoming({
        sourceType: adapterId,
        accountId,
        externalUserId: payload.from,
        principalId: payload.principalId || null,
        replyTo: payload.replyTo || null,
        text: payload.text,
        attachments: payload.attachments,
        media: payload.media || [],
        timestamp: payload.timestamp,
        owner,
      })
    }, { accountId }).catch(err => {
      logError('adapter.fail', err.message, { adapterId, accountId })
    })
    logInfo('adapter.start', '', { adapterId, accountId })
  }
}

// ── HTTP ──────────────────────────────────────────────────────────────────────

const app = express()
app.use(express.json())

function getStatus() {
  return {
    scheduler: scheduler.getStatus(),
    principals: listPrincipals().map(p => ({ id: p.id, role: p.role, displayName: p.displayName })),
  }
}

app.get('/health', (_req, res) => res.json({ ok: true, uptime: process.uptime() }))
app.get('/status', (_req, res) => res.json(getStatus()))

app.post('/message', (req, res) => {
  const { adapterId, accountId = 'default', from, text, attachments } = req.body ?? {}
  if (!adapterId || !from || text == null) {
    return res.status(400).json({ ok: false, error: 'adapterId, from, text 均为必填' })
  }
  if (!config.adapters?.[adapterId]) {
    return res.status(400).json({ ok: false, error: `未知 adapterId: ${adapterId}` })
  }
  const result = routeIncoming({
    sourceType: adapterId,
    accountId,
    externalUserId: from,
    text,
    attachments: attachments ?? [],
  })
  res.json(result)
})

app.post('/reload-renderer', (_req, res) => {
  broadcast({ type: 'reload-renderer' })
  res.json({ ok: true })
})

// 开发模式由 scripts/dev-supervisor.mjs 托管 Vite + Electron。
// 优先让 supervisor 只重启 Electron；没有 supervisor（打包模式）时回退到 app.relaunch。
function postSupervisor(pathname) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port: 7781,
      path: pathname,
      method: 'POST',
      timeout: 1500,
    }, res => {
      res.resume()
      res.on('end', () => resolve())
    })
    req.on('timeout', () => req.destroy(new Error('supervisor timeout')))
    req.on('error', reject)
    req.end()
  })
}

app.post('/relaunch-electron', async (req, res) => {
  const force = req.query.force === '1'

  // Electron 在线时交给它调度：当前主会话回合结束后再重启。
  if (wss.clients.size > 0) {
    broadcast({ type: 'relaunch-electron', force })
    res.json({ ok: true, mode: 'electron', force })
    return
  }

  // PC UI 没连接（例如窗口已关）时，直接让 supervisor 拉起来。
  try {
    await postSupervisor('/restart-electron')
    res.json({ ok: true, mode: 'supervisor' })
  } catch {
    res.json({ ok: false, error: 'Electron 未连接，supervisor 也不可用' })
  }
})

function restartBridgeProcess(delayMs = 500) {
  setTimeout(() => {
    console.log('[bridge] 收到重启指令，正在重启...')

    // 自动重启也要继续写日志；stdio:'ignore' 会导致新进程完全失联。
    const logFile = path.join(ROOT, 'bridge', 'bridge.log')
    const errFile = path.join(ROOT, 'bridge', 'bridge.err.log')
    const outFd = fs.openSync(logFile, 'a')
    const errFd = fs.openSync(errFile, 'a')

    const child = spawn('node', [path.join(ROOT, 'bridge', 'server.mjs')], {
      detached: true,
      stdio: ['ignore', outFd, errFd],
      env: { ...process.env, CLAUDECODE: '' },
    })
    child.unref()
    fs.closeSync(outFd)
    fs.closeSync(errFd)
    // 先杀掉常驻 Agent 会话的 CLI 进程树（含 MCP 工具子进程），别让它们变成孤儿
    try { killAllWarmSessions('bridge-restart') } catch {}
    process.exit(0)
  }, delayMs)
}

let bridgeRestartQueued = false

/**
 * 不在回合中途重启：等调度器没有 active/queued 任务后再退出。
 * 否则当前回合的回复还没发出去，Bridge 就先死了，用户会看到“没反应”。
 */
function scheduleBridgeRestart(delayMs = 500) {
  if (bridgeRestartQueued) return
  bridgeRestartQueued = true
  const check = () => {
    const status = scheduler.getStatus()
    if (status.active === 0 && status.principals.length === 0) {
      restartBridgeProcess(delayMs)
      return
    }
    setTimeout(check, 1000)
  }
  setTimeout(check, delayMs)
}

app.post('/restart-bridge', (_req, res) => {
  res.json({ ok: true, message: 'Bridge Server 将在当前回合结束后重启' })
  scheduleBridgeRestart()
})

// 同时重启 Bridge 和 Electron。Electron 仍走回合感知的重启队列。
app.post('/restart-all', (req, res) => {
  const force = req.query.force === '1'
  if (wss.clients.size > 0) {
    broadcast({ type: 'relaunch-electron', force })
  } else {
    void postSupervisor('/restart-electron').catch(() => {})
  }
  res.json({ ok: true, message: 'Bridge 将在当前回合结束后重启；Electron 将按原重启队列执行' })
  scheduleBridgeRestart(700)
})

// 内部：本地工具 -> 向手机推送管理员授权请求，并等待主人远程允许/拒绝。
// Bridge HTTP 只绑定 127.0.0.1，本接口仅供本机工具进程使用。
app.post('/admin-approval', async (req, res) => {
  const { principalId, summary, command, timeoutSec } = req.body || {}
  if (!summary || !command) {
    return res.status(400).json({ ok: false, error: 'summary 和 command 必填' })
  }
  // 主会话（pc-main）的授权请求投递给 owner 用户（优先有 App 设备的）
  let target = null
  if (principalId && principalId !== PC_MAIN_ID) target = getPrincipal(principalId)
  if (!target) {
    const owners = listPrincipals().filter(p => p.role === 'owner')
    target = owners.find(p => {
      try { return listDevices(p.id).length > 0 } catch { return false }
    }) || owners[0] || null
  }
  if (!target) {
    return res.status(400).json({ ok: false, error: '找不到可接收授权请求的用户' })
  }

  const approval = createApproval({ principalId: target.id, summary, command, timeoutSec })
  let delivered = false
  try {
    delivered = adapters.app?.pushApprovalRequest?.(target.id, approval) || false
  } catch (err) {
    logWarn('approval.push.fail', err.message, { principalId: target.id })
  }
  if (!delivered) {
    // 手机不在线：不空等，直接告诉工具改走别的路
    return res.json({ ok: true, decision: 'phone_offline', delivered: false, approvalId: approval.id })
  }
  const waitMs = Math.min(Math.max(Number(timeoutSec) || 300, 30), 1800) * 1000
  const decision = await waitForDecision(approval.id, waitMs)
  logInfo('approval.result', '', { principalId: target.id, approvalId: approval.id, decision })
  res.json({ ok: true, decision, delivered: true, approvalId: approval.id })
})

// 内部：MCP 工具进程 -> Bridge -> App 原生执行通道。
// 只监听 127.0.0.1，并校验进程内随机 token；不暴露给外部 adapter。
app.post('/internal/native-tool', async (req, res) => {
  if (String(req.headers['x-jarvis-internal-token'] || '') !== INTERNAL_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const { principalId, tool, args, timeoutMs } = req.body || {}
  if (!principalId || !tool) {
    return res.status(400).json({ ok: false, error: 'principalId 和 tool 必填' })
  }
  const definition = getExternalToolDefinition(tool)
  if (!definition || definition.provider !== 'android-native' || !definition.available) {
    return res.status(400).json({ ok: false, error: '该外接工具不可用' })
  }
  if (!isToolEnabled(principalId, tool, definition.enabledByDefault === true)) {
    return res.status(403).json({ ok: false, error: '该用户未启用此工具' })
  }
  if (typeof adapters.app?.callNativeTool !== 'function') {
    return res.status(503).json({ ok: false, error: 'App 适配器未启用' })
  }
  try {
    const result = await adapters.app.callNativeTool(principalId, tool, args || {}, { timeoutMs })
    if (!result?.ok) {
      return res.status(502).json({ ok: false, error: result?.error || '手机执行失败' })
    }
    const text = result.result?.text || (result.result?.delivered ? '通知已发送' : '已执行')
    // 手机定位拿到就顺手写进「主人状态」（异步补地名，不阻塞本次返回）
    if (tool === 'android_location' && result.result?.text) {
      try { recordAndroidLocation(principalId, result.result.text) } catch {}
    }
    return res.json({ ok: true, result: result.result || {}, text })
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message })
  }
})

const server = createServer(app)
server.listen(HTTP_PORT, HOST, () => {
  console.log(`[bridge] HTTP  listening on ${HOST}:${HTTP_PORT}`)
  console.log(`[bridge] WS    listening on ${HOST}:${WS_PORT}`)
  console.log(JSON.stringify({ type: 'ready', httpPort: HTTP_PORT, wsPort: WS_PORT }))
})

server.on('error', (err) => {
  console.error('[bridge] server error:', err.message)
  process.exit(1)
})

// ── 退出 ──────────────────────────────────────────────────────────────────────

async function shutdown() {
  console.log('[bridge] shutting down...')
  cron.stop()
  clearInterval(moodDriftTimer)
  for (const adapter of Object.values(adapters)) adapter.stop?.()
  server.close()
  wss.close()
  try { await disposeAllWarmSessions('shutdown') } catch {}
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
