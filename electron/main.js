/**
 * Electron 主进程
 *
 * 主会话是唯一的 maintainer，独占 main lane（本进程）。
 * 用户会话在 Bridge 进程里跑；这里只读用户会话列表/消息给 PC UI 展示。
 *
 * 所有 Agent 逻辑都通过 core/* 模块；这里只做窗口、IPC、Bridge WS。
 */

const { app, BrowserWindow, ipcMain, protocol, shell } = require('electron')
const path = require('path')
const http = require('http')
const fs = require('fs')
const { pathToFileURL } = require('url')
const { inferMime, mediaKindOf } = require('./media-utils')

const APP_DIR = path.resolve(__dirname, '..')
const PC_MAIN_ID = 'pc-main'

// 媒体文件自定义协议：渲染进程用 jarvis-media://media/<mediaId> 访问
// app-store 里保存的附件（用户发的图片/文件 + Jarvis 生成的文件）。
const MEDIA_SCHEME = 'jarvis-media'
protocol.registerSchemesAsPrivileged([
  {
    scheme: MEDIA_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
])

const MAX_ATTACHMENTS_PER_MESSAGE = 3
const MAX_ATTACHMENT_SIZE = 20 * 1024 * 1024

let core = null
let mainCron = null
let win = null

// ── 单实例锁 ──────────────────────────────────────────────────────────────────
// 两个 Electron 实例共用 %APPDATA%/jarvis 会争用 Cache/GPUCache 目录，
// 表现为 "Unable to move the cache: 拒绝访问 (0x5)"。确保只有一个实例。
//
// 重启兜底路径（app.relaunch）下旧实例可能还在退出，此时短暂重试而不是直接退出。

const RELAUNCH_RETRY_FLAG = '--jarvis-relaunch-retry'

async function acquireSingleInstanceLock() {
  if (app.requestSingleInstanceLock()) return true
  if (!process.argv.includes(RELAUNCH_RETRY_FLAG)) return false
  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 200))
    if (app.requestSingleInstanceLock()) {
      console.log('[main] 重启竞态解除，获得单实例锁')
      return true
    }
  }
  return false
}

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
})

// ── 重启调度 ──────────────────────────────────────────────────────────────────
// 重启请求会等到当前主会话回合结束、消息落盘后再执行，避免打断工具/命令。

let activeMainTurns = 0
let pendingRelaunch = false
let pendingRelaunchTimer = null
let relaunching = false

// 回合卡死时的兜底：10 分钟后强制重启。正常回合应远小于这个时间。
const RELAUNCH_WAIT_MS = 10 * 60 * 1000

function postSupervisor(pathname) {
  return new Promise(resolve => {
    const req = http.request({
      host: '127.0.0.1',
      port: 7781,
      path: pathname,
      method: 'POST',
      timeout: 1500,
    }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300))
    })
    req.on('timeout', () => { req.destroy(); resolve(false) })
    req.on('error', () => resolve(false))
    req.end()
  })
}

async function performRelaunch() {
  if (relaunching) return
  relaunching = true
  const ok = await postSupervisor('/restart-electron')
  if (!ok) {
    // 打包模式或 supervisor 不在：回退到 Electron 自带的 relaunch
    // 带上重试标记，让新实例在旧实例退出期间短暂等待单实例锁
    app.relaunch({ args: process.argv.slice(1).concat([RELAUNCH_RETRY_FLAG]) })
    app.exit(0)
  }
}

function clearPendingRelaunchTimer() {
  if (pendingRelaunchTimer) {
    clearTimeout(pendingRelaunchTimer)
    pendingRelaunchTimer = null
  }
}

function requestRelaunch({ force = false } = {}) {
  if (relaunching) return

  if (force) {
    clearPendingRelaunchTimer()
    if (activeMainTurns > 0) {
      console.warn('[main] 强制重启，当前回合会被中断')
    }
    pendingRelaunch = false
    void performRelaunch()
    return
  }

  if (activeMainTurns > 0) {
    pendingRelaunch = true
    if (!pendingRelaunchTimer) {
      pendingRelaunchTimer = setTimeout(() => {
        pendingRelaunchTimer = null
        if (!pendingRelaunch) return
        console.warn('[main] 重启等待超过 10 分钟，强制重启')
        pendingRelaunch = false
        void performRelaunch()
      }, RELAUNCH_WAIT_MS)
    }
    console.log('[main] 重启请求已挂起，等待当前回合结束')
    return
  }

  clearPendingRelaunchTimer()
  pendingRelaunch = false
  void performRelaunch()
}

async function withMainTurn(fn) {
  activeMainTurns += 1
  try {
    return await fn()
  } finally {
    activeMainTurns -= 1
    if (activeMainTurns === 0 && pendingRelaunch) {
      pendingRelaunch = false
      clearPendingRelaunchTimer()
      console.log('[main] 当前回合已结束，执行挂起的重启')
      void performRelaunch()
    }
  }
}

// ── 发件箱投递 ────────────────────────────────────────────────────────────────
// image_gen / abstract_image / screenshot / file_builder / ledger 等工具会把生成的
// 图片和文件放进 userdata/pc-main/files/outbox。App 端由 bridge 的 deliverOutbox 发送，
// PC 主会话在 Electron 里跑，没有 adapter —— 这里在回合结束后把它们转成会话里的
// file 消息（媒体存 app-store），UI 按图片/文件消息渲染。

function deliverMainOutbox(sessionId) {
  if (!sessionId) return []
  let files = []
  try {
    files = core.files.listOutboxFiles(PC_MAIN_ID)
  } catch (err) {
    console.error('[outbox] 读取失败:', err?.message || err)
    return []
  }
  if (!files.length) return []
  const delivered = []
  for (const file of files) {
    try {
      const buffer = fs.readFileSync(file.path)
      if (!buffer.length) {
        core.files.markOutboxSent(PC_MAIN_ID, file.path)
        continue
      }
      const mime = inferMime(file.name)
      const kind = mediaKindOf(mime, file.name)
      const saved = core.appStore.saveMedia(PC_MAIN_ID, { fileName: file.name, mime, buffer })
      const record = {
        type: 'file',
        mediaId: saved.id,
        fileName: saved.fileName,
        kind,
        mime: saved.mime,
        size: buffer.length,
        timestamp: new Date().toISOString(),
      }
      core.store.appendMessage(PC_MAIN_ID, sessionId, record)
      core.files.markOutboxSent(PC_MAIN_ID, file.path)
      delivered.push(record)
    } catch (err) {
      console.error('[outbox] 文件投递失败:', file.name, err?.message || err)
    }
  }
  if (delivered.length) {
    try { core.store.touchSession(PC_MAIN_ID, sessionId) } catch {}
  }
  return delivered
}

/** 主会话回合统一入口：跑完 runTurn 后把发件箱文件投递成会话里的 file 消息（聊天与 cron 共用） */
function runMainTurn(args) {
  return withMainTurn(async () => {
    const result = await core.conversation.runTurn({ principalId: PC_MAIN_ID, ...args })
    try {
      deliverMainOutbox(result?.sessionId)
    } catch (err) {
      console.error('[outbox] 投递失败:', err?.message || err)
    }
    return result
  })
}

// ── core 模块加载 ─────────────────────────────────────────────────────────────
// core 是 ESM；Electron 主进程是 CJS，用动态 import 加载。

async function initCore() {
  const imp = (rel) => import(pathToFileURL(path.join(APP_DIR, rel)).href)
  core = {
    paths: await imp('core/paths.mjs'),
    config: await imp('core/config.mjs'),
    store: await imp('core/user-store.mjs'),
    principals: await imp('core/principals.mjs'),
    conversation: await imp('core/conversation.mjs'),
    cron: await imp('core/cron.mjs'),
    cronInfo: await imp('core/cron-info.mjs'),
    schedule: await imp('core/schedule.mjs'),
    appStore: await imp('core/app-store.mjs'),
    files: await imp('core/files.mjs'),
    state: await imp('core/state.mjs'),
    agent: await imp('agents/agent.mjs'),
  }
}

/** 注册媒体协议：jarvis-media://media/<mediaId> → pc-main 在 app-store 里保存的媒体文件 */
function registerMediaProtocol() {
  protocol.handle(MEDIA_SCHEME, (request) => {
    try {
      const url = new URL(request.url)
      const id = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
      const item = id ? core?.appStore?.getMedia(PC_MAIN_ID, id) : null
      if (!item || !fs.existsSync(item.filePath)) {
        return new Response('media not found', { status: 404 })
      }
      const data = fs.readFileSync(item.filePath)
      return new Response(data, {
        status: 200,
        headers: {
          'content-type': item.mime || inferMime(item.fileName),
          'cache-control': 'no-store',
        },
      })
    } catch (err) {
      console.error('[media] 读取失败:', err?.message || err)
      return new Response('media error', { status: 500 })
    }
  })
}

// ── 窗口 ──────────────────────────────────────────────────────────────────────

function createWindow() {
  win = new BrowserWindow({
    width: 960,
    height: 680,
    minWidth: 640,
    minHeight: 480,
    frame: false,
    resizable: true,
    backgroundColor: '#f7faf6',
    icon: path.join(APP_DIR, process.platform === 'win32' ? 'jarvis.ico' : 'jarvis-preview.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  loadRenderer()

  // 语音输入需要麦克风权限：只给本窗口的 media 放行
  try {
    const ses = win.webContents.session
    const allowMedia = (wc, permission) => permission === 'media' && wc === win?.webContents
    ses.setPermissionCheckHandler((wc, permission) => allowMedia(wc, permission))
    ses.setPermissionRequestHandler((wc, permission, callback) => {
      callback(allowMedia(wc, permission))
    })
  } catch (err) {
    console.warn('[main] 麦克风权限处理器设置失败:', err?.message || err)
  }
}

function viteIsRunning() {
  return new Promise(resolve => {
    const req = http.get({ host: 'localhost', port: 5173, path: '/', timeout: 800 }, res => {
      res.resume()
      resolve(res.statusCode >= 200 && res.statusCode < 500)
    })
    req.on('timeout', () => { req.destroy(); resolve(false) })
    req.on('error', () => resolve(false))
  })
}

/**
 * 开发模式优先连 Vite；如果直接 `npm start`/`electron .` 而 Vite 没开，
 * 就回退到 dist/index.html，避免只看到一个白窗口。
 */
async function loadRenderer() {
  if (!win) return

  if (!app.isPackaged && await viteIsRunning()) {
    win.loadURL('http://localhost:5173')
    if (process.env.JARVIS_DEVTOOLS === '1') win.webContents.openDevTools()
    return
  }

  const distFile = path.join(APP_DIR, 'dist', 'index.html')
  if (fs.existsSync(distFile)) {
    console.log('[main] Vite 未运行，加载 dist/index.html')
    win.loadFile(distFile)
    return
  }

  console.error('[main] Vite 未运行且 dist/index.html 不存在；请先 npm run dev 或 npm run build')
  win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    '<html><body style="font-family:Segoe UI,Microsoft YaHei;padding:40px;color:#1b2b22;background:#f7faf6">' +
    '<h2>Jarvis 前端未启动</h2>' +
    '<p>Vite 没有运行，dist/index.html 也不存在。</p>' +
    '<p>开发模式请运行 <code>npm run dev</code>。</p>' +
    '</body></html>'
  ))
}

// ── main cron ────────────────────────────────────────────────────────────────
// main 的定时任务在 Electron 内执行，和主会话共用 main lane / 同一把 principal 锁。
// 日程提醒也是内部一次性定时任务（kind=schedule_reminder），到点由 cron 引擎触发：
// 外部用户日程在 Bridge 里发回自己的账号；main 日程只推送到 PC UI（schedule-reminder）。

function startMainCron() {
  mainCron = core.cron.startCronManager({
    principalIds: [PC_MAIN_ID],
    runTask: (principal, task) => {
      if (task.kind === core.schedule.SCHEDULE_TASK_KIND) {
        const item = core.schedule.findSchedule(principal.id, task.scheduleId)
        if (item) {
          console.log(`[schedule] main reminder: ${item.title}`)
          win?.webContents.send('schedule-reminder', {
            principalId: principal.id,
            schedule: item,
          })
        }
        return Promise.resolve({ text: '', isError: false, sessionId: null })
      }
      if (task.kind === core.schedule.SCHEDULE_CONFIRM_KIND) {
        const prep = core.schedule.prepareScheduleConfirm(principal.id, task)
        if (prep.action !== 'ask') {
          return Promise.resolve({ text: '', isError: false, sessionId: null, scheduleConfirm: prep.action })
        }
        return runMainTurn({
          prompt: prep.prompt,
          source: 'cron',
          taskLabel: '日程完成确认',
          cronTag: false,
          cronMeta: { taskId: task.id || '', summary: '日程完成确认', request: task.prompt || prep.prompt },
          emit: (event) => win?.webContents.send('cron-event', event),
        }).then((res) => ({ ...res, scheduleConfirm: 'ask', scheduleId: task.scheduleId }))
          .catch((err) => ({ text: '', isError: true, error: err?.message || String(err), scheduleConfirm: 'ask', scheduleId: task.scheduleId }))
      }
      const summary = core.cronInfo.cronSummaryOf(task)
      return runMainTurn({
        prompt: task.prompt,
        source: 'cron',
        taskLabel: task.id || '定时任务',
        cronTag: !task.schedule?.idleHours,
        cronMeta: { taskId: task.id || '', summary, request: task.prompt },
        emit: (event) => win?.webContents.send('cron-event', event),
      })
    },
    deliver: async (principal, task, result) => {
      if (task.kind === core.schedule.SCHEDULE_TASK_KIND) {
        core.schedule.markScheduleReminderSent(principal.id, task.scheduleId)
        return
      }
      if (task.kind === core.schedule.SCHEDULE_CONFIRM_KIND) {
        if (result.scheduleConfirm !== 'ask') return
        // 空正文且没报错 = 模型按提示 [SILENT] 跳过（已知还没完成，不问）：不计询问次数
        const skipped = !result.isError && !result.text
        core.schedule.finalizeScheduleConfirm(principal.id, task.scheduleId, { skipped })
        if (skipped) return
        let text = result.text
        if (result.isError || !text) {
          text = core.schedule.formatScheduleConfirmTemplate(core.schedule.findSchedule(principal.id, task.scheduleId))
        }
        if (!text) return
        win?.webContents.send('cron-result', {
          principalId: principal.id,
          taskId: task.id,
          text,
          sessionId: result.sessionId,
          isError: false,
        })
        return
      }
      win?.webContents.send('cron-result', {
        principalId: principal.id,
        taskId: task.id,
        text: result.text,
        sessionId: result.sessionId,
        isError: result.isError,
      })
    },
    // main 只有一条 lane，promise 链由 ConversationService 的 principal 锁保证
    enqueue: (_id, fn) => fn(),
    onEvent: (event) => win?.webContents.send('cron-event', event),
  })
  // 启动对账：把 pending 日程的提醒同步进定时任务引擎（幂等）
  try { core.schedule.syncAllScheduleReminders(PC_MAIN_ID) } catch (err) { console.error('[schedule] main 启动同步失败:', err?.message || err) }
}

// ── 启动 ──────────────────────────────────────────────────────────────────────

app.whenReady().then(async () => {
  // 先拿单实例锁，避免和残留实例争用缓存目录
  if (!(await acquireSingleInstanceLock())) {
    console.log('[main] 已有实例在运行，退出')
    app.exit(0)
    return
  }

  await initCore()
  registerMediaProtocol()
  createWindow()
  startMainCron()
  connectBridgeWS()
})

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })

// ── 窗口控制 ──────────────────────────────────────────────────────────────────

ipcMain.on('minimize-window', () => win?.minimize())
ipcMain.on('close-window', () => win?.close())

// ── 主会话 IPC ────────────────────────────────────────────────────────────────

/**
 * 把渲染进程传来的附件整理成：
 *   - inbound: [{kind, fileName, mime, buffer}] → core/files.prepareInbound 落盘、解析预览 / 语音转写
 *   - media:   [{id, fileName, kind, mime, size}] → 写进消息记录，供 UI 渲染媒体
 */
function prepareIncomingAttachments(attachments) {
  const list = Array.isArray(attachments) ? attachments : []
  const inbound = []
  const media = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    if (inbound.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
      return { error: `一条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件` }
    }
    let buffer = null
    try {
      if (Buffer.isBuffer(raw.data)) buffer = raw.data
      else if (raw.data instanceof ArrayBuffer) buffer = Buffer.from(new Uint8Array(raw.data))
      else if (ArrayBuffer.isView(raw.data)) buffer = Buffer.from(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength)
    } catch {}
    if (!buffer || !buffer.length) continue
    const fileName = core.files.sanitizeFileName(raw.fileName || 'file')
    if (buffer.length > MAX_ATTACHMENT_SIZE) {
      return { error: `「${fileName}」超过 20MB，发不了喵` }
    }
    const mime = String(raw.mime || '').slice(0, 100) || inferMime(fileName)
    const kind = mediaKindOf(mime, fileName)
    inbound.push({ kind, fileName, mime, buffer })
  }
  for (const item of inbound) {
    const saved = core.appStore.saveMedia(PC_MAIN_ID, {
      fileName: item.fileName,
      mime: item.mime,
      buffer: item.buffer,
    })
    media.push({ id: saved.id, fileName: saved.fileName, kind: item.kind, mime: saved.mime, size: saved.size })
  }
  return { inbound, media }
}

ipcMain.handle('send-message', async (event, payload = {}) => {
  const { prompt, sessionId, attachments } = payload || {}
  const text = typeof prompt === 'string' ? prompt : ''
  const prepared = prepareIncomingAttachments(attachments)
  if (prepared.error) {
    return { text: prepared.error, cost: 0, turns: 0, isError: true, sessionId: sessionId || null }
  }
  if (!text.trim() && !prepared.inbound.length) {
    return { text: '消息是空的喵～', cost: 0, turns: 0, isError: true, sessionId: sessionId || null }
  }
  const attachmentBlock = prepared.inbound.length
    ? await core.files.prepareInbound(PC_MAIN_ID, prepared.inbound)
    : ''
  const fullPrompt = [text, attachmentBlock].filter(Boolean).join('\n\n')
  return runMainTurn({
    prompt: fullPrompt,
    // PC 主会话也把用户原文传下去：自动记忆兜底只认它，避免把内部时间/心情/cron 行写进长期记忆。
    displayText: text,
    userAttachments: prepared.media,
    sessionId: sessionId || null,
    emit: (ev) => {
      if (ev.type === 'text') event.sender.send('stream-text', ev)
      else if (ev.type === 'tool') event.sender.send('stream-tool', ev)
      else if (ev.type === 'memory') event.sender.send('memory-event', ev)
    },
  })
})

// 打断当前主会话回合（ChatArea 的「打断」按钮）：中止 agent 子进程，界面收到 interrupted 结果后重载历史
ipcMain.handle('interrupt-turn', () => core.conversation.interruptTurn(PC_MAIN_ID))

ipcMain.handle('get-main-session', () => core.store.getCurrentSession(PC_MAIN_ID))

ipcMain.handle('get-session-info', () => ({
  sessions: core.store.listSessions(PC_MAIN_ID),
}))

ipcMain.handle('read-session-messages', (_event, { sessionId }) =>
  core.store.readMessages(PC_MAIN_ID, sessionId)
)

// 打开消息里的文件（文件卡片点击）：用系统默认程序打开
ipcMain.handle('open-media', async (_event, { mediaId } = {}) => {
  const item = core.appStore.getMedia(PC_MAIN_ID, String(mediaId || ''))
  if (!item || !fs.existsSync(item.filePath)) return { ok: false, error: '文件不存在或已清理' }
  const error = await shell.openPath(item.filePath)
  return error ? { ok: false, error } : { ok: true }
})

// 顶栏状态：上下文窗口用量 + Jarvis 当前心情（与 App 端 /api/v1/context、/api/v1/mood 对应）
ipcMain.handle('get-session-status', (_event, { sessionId } = {}) => {
  const current = core.store.getCurrentSession(PC_MAIN_ID)
  const sid = sessionId || current?.sessionId || ''
  let context = null
  try { context = sid ? core.appStore.getSessionContext(PC_MAIN_ID, sid) : null } catch {}
  let mood = null
  try {
    const def = core.state.readDefinition()
    const st = core.state.readState(PC_MAIN_ID, def)
    const view = core.state.evaluateState(st, new Date(), def)
    mood = {
      mood: Math.max(-2, Math.min(2, Number(st.mood) || 0)),
      state: view.stateLabel || '',
      special: view.special || '',
      energy: Math.round(Number(st.energy) || 0),
      affection: Math.round(Number(st.affection) || 0),
    }
  } catch {}
  return { sessionId: sid, context, mood }
})

// 用户会话：PC UI 只读展示
ipcMain.handle('get-user-sessions', () => {
  return core.principals.listPrincipals()
    .filter(p => p.id !== PC_MAIN_ID)
    .map(p => ({
      principalId: p.id,
      displayName: p.displayName,
      role: p.role,
      sessions: core.store.listSessions(p.id),
    }))
})

ipcMain.handle('read-user-session-messages', (_event, { principalId, sessionId }) =>
  core.store.readMessages(principalId, sessionId)
)

// 配置：只暴露模型等非敏感信息；凭证不进入 UI
ipcMain.handle('get-config', () => ({
  model: core.config.getModel(),
  activeAgent: 'jarvis',
  availableAgents: ['jarvis'],
}))

ipcMain.handle('get-agent-meta', async () => {
  const mod = await import(pathToFileURL(path.join(APP_DIR, 'agents', 'agent.mjs')).href)
  return {
    name: mod.name,
    description: mod.description,
    models: mod.models,
    permissionModes: mod.permissionModes,
  }
})

// ── Bridge WS ────────────────────────────────────────────────────────────────
// Bridge 只在本机；事件带 principalId/sessionId，前端按用户/会话过滤。

let bridgeWs = null
let bridgeReconnectTimer = null

function connectBridgeWS() {
  const { WebSocket: WS } = require('ws')
  bridgeWs = new WS('ws://127.0.0.1:7780')

  bridgeWs.on('open', () => {
    if (bridgeReconnectTimer) {
      clearTimeout(bridgeReconnectTimer)
      bridgeReconnectTimer = null
    }
  })

  bridgeWs.on('message', (data) => {
    const event = JSON.parse(data)
    if (event.type === 'relaunch-electron') {
      requestRelaunch({ force: !!event.force })
      return
    }
    win?.webContents.send('bridge-event', event)
  })

  // Bridge 可能还没启动；连接错误不弹出未处理异常，等 close 重连
  bridgeWs.on('error', () => {})

  bridgeWs.on('close', () => {
    bridgeWs = null
    bridgeReconnectTimer = setTimeout(connectBridgeWS, 5000)
  })
}

app.on('will-quit', () => {
  mainCron?.stop()
  if (bridgeReconnectTimer) clearTimeout(bridgeReconnectTimer)
  bridgeWs?.close()
  // 杀掉主会话常驻 Agent 会话的 CLI 进程树（含 MCP 工具子进程）
  try { core?.agent?.killAllWarmSessions?.('electron-quit') } catch {}
})
