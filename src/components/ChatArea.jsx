import React, { useState, useEffect, useRef } from 'react'
import { VStack, HStack, Box, Text, Textarea, Button } from '@chakra-ui/react'
import MessageList from './MessageList'
import ImageLightbox from './ImageLightbox'
import { ui, thinScrollbar } from '../theme'
import { formatFileSize, mediaKindOf } from '../media'

const MAX_ATTACHMENTS = 3
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const VOICE_MAX_MS = 28000

const toolButton = {
  px: 3,
  h: '40px',
  borderRadius: '12px',
  borderWidth: ui.dividerWidth,
  borderColor: ui.canvas.borderStrong,
  bg: ui.canvas.surface,
  color: ui.canvas.subtext,
  _hover: { bg: ui.canvas.surfaceMuted },
  _disabled: { bg: ui.canvas.surfaceMuted, color: ui.canvas.muted, cursor: 'not-allowed' },
}

function formatRecordTime(sec) {
  const n = Math.max(0, Number(sec) || 0)
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`
}

/** 输入框上方的待发送附件小条 */
function AttachmentChip({ att, onRemove }) {
  return (
    <HStack
      gap={2}
      px={2}
      py={1.5}
      bg={ui.canvas.surface}
      borderWidth={ui.dividerWidth}
      borderColor={ui.canvas.border}
      borderRadius="10px"
      maxW="260px"
    >
      {att.previewUrl && att.kind === 'image' ? (
        <Box
          as="img"
          src={att.previewUrl}
          alt={att.fileName}
          w="28px"
          h="28px"
          objectFit="cover"
          borderRadius="6px"
          flexShrink={0}
        />
      ) : (
        <Box
          w="28px"
          h="28px"
          borderRadius="6px"
          bg={ui.accent.soft}
          color={ui.accent.strong}
          fontSize="9px"
          fontWeight={700}
          display="flex"
          alignItems="center"
          justifyContent="center"
          flexShrink={0}
        >
          {att.kind === 'audio' ? '语音' : att.kind === 'video' ? '视频' : '文件'}
        </Box>
      )}
      <Box minW={0}>
        <Text fontSize="12px" color={ui.canvas.text} lineClamp={1} wordBreak="break-all">
          {att.fileName}
        </Text>
        <Text fontSize="10px" color={ui.canvas.muted}>{formatFileSize(att.size)}</Text>
      </Box>
      <Box
        as="button"
        type="button"
        onClick={() => onRemove?.(att.localId)}
        aria-label={`移除 ${att.fileName}`}
        color={ui.canvas.muted}
        fontSize="13px"
        w="20px"
        h="20px"
        borderRadius="full"
        flexShrink={0}
        cursor="pointer"
        _hover={{ bg: ui.canvas.surfaceMuted, color: ui.canvas.text }}
      >
        ✕
      </Box>
    </HStack>
  )
}

/**
 * 对话区。
 *
 * 主会话：可发送，走 Electron IPC → ConversationService。
 * 用户会话：只读，展示该用户自己的历史与实时事件。
 */
export default function ChatArea({
  current,
  busy,
  onBusyChange,
  onSessionChange,
  onRefreshMain,
  onRefreshUsers,
}) {
  const [messages, setMessages] = useState([])
  const [input, setInput] = useState('')
  const [pending, setPending] = useState(null)
  const [interrupting, setInterrupting] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [attachments, setAttachments] = useState([])
  const [attachError, setAttachError] = useState('')
  const [imagePreview, setImagePreview] = useState(null)
  const [recording, setRecording] = useState(false)
  const [recordSeconds, setRecordSeconds] = useState(0)
  const [dragOver, setDragOver] = useState(false)
  const dragDepthRef = useRef(0)
  const pendingRef = useRef(null)
  const scrollContainerRef = useRef(null)
  const fileInputRef = useRef(null)
  const mediaRecorderRef = useRef(null)
  const voiceChunksRef = useRef([])
  const voiceStreamRef = useRef(null)
  const voiceTimerRef = useRef(null)
  const voiceMaxTimerRef = useRef(null)
  const voiceStartRef = useRef(0)
  const voiceCancelRef = useRef(false)
  const currentRef = useRef(current)
  currentRef.current = current

  // 卸载时收尾：停掉计时器与麦克风
  useEffect(() => () => {
    if (voiceTimerRef.current) clearInterval(voiceTimerRef.current)
    if (voiceMaxTimerRef.current) clearTimeout(voiceMaxTimerRef.current)
    try { voiceStreamRef.current?.getTracks().forEach(t => t.stop()) } catch {}
  }, [])

  // 回合结束（成功或被打断）后，把「打断」按钮复位回「发送」
  useEffect(() => {
    if (!busy) setInterrupting(false)
  }, [busy])

  // 加载当前会话历史
  useEffect(() => {
    let cancelled = false
    pendingRef.current = null
    setPending(null)
    setMessages([])

    async function load() {
      try {
        if (current.kind === 'user') {
          if (!current.principalId || !current.sessionId) return
          const history = await window.jarvis.readUserSessionMessages(current.principalId, current.sessionId)
          if (!cancelled) setMessages(history || [])
        } else if (current.sessionId) {
          const history = await window.jarvis.readSessionMessages(current.sessionId)
          if (!cancelled) setMessages(history || [])
        }
      } catch (err) {
        console.error('[ChatArea] 加载历史失败:', err)
      }
    }

    load()
    return () => { cancelled = true }
  }, [current.kind, current.principalId, current.sessionId, reloadKey])

  // 主会话流式事件：合并成一个正在生成的回复
  useEffect(() => {
    const unsubText = window.jarvis.onStreamText?.((data) => {
      if (currentRef.current.kind !== 'main') return
      const prev = pendingRef.current || { text: '', tools: [] }
      const next = { ...prev, text: (prev.text || '') + (data.text || '') }
      pendingRef.current = next
      setPending(next)
    })

    const unsubTool = window.jarvis.onStreamTool?.((data) => {
      if (currentRef.current.kind !== 'main') return
      const prev = pendingRef.current || { text: '', tools: [] }
      const next = { ...prev, tools: [...(prev.tools || []), { type: 'tool', name: data.name, input: data.input }] }
      pendingRef.current = next
      setPending(next)
    })

    return () => {
      unsubText?.()
      unsubTool?.()
    }
  }, [])

  // 用户会话的实时事件
  useEffect(() => {
    const unsub = window.jarvis.onBridgeEvent?.((event) => {
      const cur = currentRef.current
      if (cur.kind !== 'user') return
      if (event.principalId && event.principalId !== cur.principalId) return

      // 只把事件显示到当前正在看的那个会话；新会话在 result 后刷新列表再进入
      const sameSession = !!event.sessionId && !!cur.sessionId && event.sessionId === cur.sessionId

      if (event.type === 'incoming') {
        if (!sameSession) return
        setMessages(prev => [...prev, {
          type: 'user',
          text: event.payload?.text || '',
          attachments: event.payload?.attachments || undefined,
          from: event.payload?.from,
        }])
      } else if (event.type === 'tool') {
        if (!sameSession) return
        setMessages(prev => [...prev, { type: 'tool', name: event.name, input: event.input }])
      } else if (event.type === 'result') {
        if (sameSession) {
          setMessages(prev => [...prev, { type: 'assistant', text: event.text || '' }])
        }
        onRefreshUsers?.()
      } else if (event.type === 'error') {
        if (!sameSession) return
        setMessages(prev => [...prev, { type: 'error', text: event.text || '服务暂时不可用' }])
      }
    })
    return () => unsub?.()
  }, [onRefreshUsers])

  // main 的定时任务结果：刷新主会话历史
  useEffect(() => {
    const unsub = window.jarvis.onCronResult?.(() => {
      if (currentRef.current.kind !== 'main') return
      setReloadKey(k => k + 1)
      onRefreshMain?.()
    })
    return () => unsub?.()
  }, [onRefreshMain])

  // 只滚动消息容器，不能 scrollIntoView：那会把整个 HStack/页面一起滚走，
  // 导致侧边栏被滚出屏幕、聊天区高度失控。
  useEffect(() => {
    const el = scrollContainerRef.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [messages, pending])

  function addFiles(fileList) {
    const incoming = Array.from(fileList || [])
    if (!incoming.length) return
    let error = ''
    const next = [...attachments]
    for (const file of incoming) {
      if (!file) continue
      if (next.length >= MAX_ATTACHMENTS) {
        error = `一条消息最多 ${MAX_ATTACHMENTS} 个附件`
        break
      }
      if (!file.size) continue
      if (file.size > MAX_ATTACHMENT_BYTES) {
        error = `「${file.name || '文件'}」超过 20MB，发不了喵`
        continue
      }
      const kind = mediaKindOf(file.type, file.name)
      next.push({
        localId: `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        fileName: file.name || (kind === 'image' ? '图片.png' : 'file'),
        mime: file.type || '',
        kind,
        size: file.size,
        file,
        previewUrl: (kind === 'image' || kind === 'video') ? URL.createObjectURL(file) : '',
      })
    }
    setAttachments(next)
    setAttachError(error)
  }

  function removeAttachment(localId) {
    setAttachments(prev => {
      const target = prev.find(a => a.localId === localId)
      if (target?.previewUrl) {
        try { URL.revokeObjectURL(target.previewUrl) } catch {}
      }
      return prev.filter(a => a.localId !== localId)
    })
    setAttachError('')
  }

  function isFileDrag(e) {
    return Array.from(e.dataTransfer?.types || []).includes('Files')
  }

  function handleDragEnter(e) {
    if (current.kind !== 'main' || !isFileDrag(e)) return
    e.preventDefault()
    dragDepthRef.current += 1
    setDragOver(true)
  }

  function handleDragOver(e) {
    if (current.kind !== 'main' || !isFileDrag(e)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }

  function handleDragLeave() {
    if (current.kind !== 'main') return
    if (dragDepthRef.current <= 0) return
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragOver(false)
  }

  function handleDrop(e) {
    if (current.kind !== 'main') return
    e.preventDefault()
    dragDepthRef.current = 0
    setDragOver(false)
    const files = e.dataTransfer?.files
    if (files?.length) addFiles(files)
  }

  // 粘贴截图/文件：剪贴板里的图片更名成「截图_…」
  function handlePaste(e) {
    const clipFiles = []
    for (const item of Array.from(e.clipboardData?.items || [])) {
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (file) clipFiles.push(file)
    }
    if (!clipFiles.length) {
      for (const file of Array.from(e.clipboardData?.files || [])) clipFiles.push(file)
    }
    if (!clipFiles.length) return
    e.preventDefault()
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const files = clipFiles.map((file, i) => {
      if (file.type?.startsWith('image/') && (!file.name || /^image\.\w+$/i.test(file.name))) {
        const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg')
        return new File([file], `截图_${stamp}_${i + 1}.${ext}`, { type: file.type })
      }
      return file
    })
    addFiles(files)
  }

  async function startVoice() {
    if (recording || busy || current.kind !== 'main') return
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setAttachError('当前环境不支持录音喵，可以点 📎 选一个音频文件')
      return
    }
    setAttachError('')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const preferred = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : (MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '')
      const recorder = preferred ? new MediaRecorder(stream, { mimeType: preferred }) : new MediaRecorder(stream)
      voiceStreamRef.current = stream
      voiceChunksRef.current = []
      voiceCancelRef.current = false
      voiceStartRef.current = Date.now()
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size) voiceChunksRef.current.push(e.data)
      }
      recorder.onstop = () => {
        if (voiceTimerRef.current) { clearInterval(voiceTimerRef.current); voiceTimerRef.current = null }
        if (voiceMaxTimerRef.current) { clearTimeout(voiceMaxTimerRef.current); voiceMaxTimerRef.current = null }
        const duration = Date.now() - voiceStartRef.current
        const type = recorder.mimeType || preferred || 'audio/webm'
        const chunks = voiceChunksRef.current
        voiceChunksRef.current = []
        try { voiceStreamRef.current?.getTracks().forEach(t => t.stop()) } catch {}
        voiceStreamRef.current = null
        mediaRecorderRef.current = null
        setRecording(false)
        setRecordSeconds(0)
        if (voiceCancelRef.current) {
          voiceCancelRef.current = false
          return
        }
        if (duration < 500) {
          setAttachError('说话时间太短啦，再说久一点喵')
          return
        }
        const blob = new Blob(chunks, { type })
        const ext = type.includes('mp4') ? 'm4a' : 'webm'
        const file = new File([blob], `语音_${Date.now()}.${ext}`, { type })
        const att = {
          localId: `local_${Date.now()}_voice`,
          fileName: file.name,
          mime: type || 'audio/webm',
          kind: 'audio',
          size: file.size,
          file,
          previewUrl: '',
        }
        void submitTurn('', [att])
      }
      mediaRecorderRef.current = recorder
      recorder.start()
      setRecording(true)
      setRecordSeconds(0)
      voiceTimerRef.current = setInterval(() => {
        setRecordSeconds(Math.floor((Date.now() - voiceStartRef.current) / 1000))
      }, 250)
      voiceMaxTimerRef.current = setTimeout(() => stopVoice(false), VOICE_MAX_MS)
    } catch (err) {
      try { voiceStreamRef.current?.getTracks().forEach(t => t.stop()) } catch {}
      voiceStreamRef.current = null
      mediaRecorderRef.current = null
      setRecording(false)
      setAttachError(
        err?.name === 'NotAllowedError' || err?.name === 'SecurityError'
          ? '麦克风权限被拒绝，看看系统隐私设置里有没有放行喵'
          : `录音启动失败：${err?.message || err}`
      )
    }
  }

  function stopVoice(cancel = false) {
    voiceCancelRef.current = !!cancel
    if (voiceTimerRef.current) { clearInterval(voiceTimerRef.current); voiceTimerRef.current = null }
    if (voiceMaxTimerRef.current) { clearTimeout(voiceMaxTimerRef.current); voiceMaxTimerRef.current = null }
    const recorder = mediaRecorderRef.current
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.stop() } catch {}
    } else {
      setRecording(false)
      setRecordSeconds(0)
    }
  }

  async function handleSend() {
    if (busy || current.kind !== 'main') return
    const text = input.trim()
    const files = attachments
    if (!text && !files.length) return
    setInput('')
    setAttachments([])
    setAttachError('')
    await submitTurn(text, files)
  }

  async function submitTurn(text, files = []) {
    if (busy || current.kind !== 'main') return
    if (!text && !files.length) return
    const sentSessionId = current.sessionId || null

    onBusyChange(true)
    setMessages(prev => [...prev, {
      type: 'user',
      text,
      ...(files.length ? {
        attachments: files.map(a => ({
          id: a.localId,
          fileName: a.fileName,
          kind: a.kind,
          mime: a.mime,
          size: a.size,
          previewUrl: a.previewUrl,
        })),
      } : {}),
    }])

    const turn = { text: '', tools: [] }
    pendingRef.current = turn
    setPending(turn)

    try {
      const attachmentsPayload = await Promise.all(files.map(async (att) => ({
        fileName: att.fileName,
        mime: att.mime,
        data: await att.file.arrayBuffer(),
      })))
      const result = await window.jarvis.sendMessage({
        prompt: text,
        sessionId: sentSessionId,
        attachments: attachmentsPayload,
      })

      pendingRef.current = null
      setPending(null)

      // 新会话拿到真实 sessionId：仅当还停留在发送时的会话才切换视图
      if (result?.sessionId && result.sessionId !== sentSessionId) {
        const cur = currentRef.current
        const stillViewingSent = cur.kind === 'main' && (cur.sessionId || null) === sentSessionId
        if (stillViewingSent) onSessionChange(result.sessionId)
      }

      // 用户消息和工具记录在回合进行中已实时落盘；
      // 结束后统一从磁盘重载历史（user/tool/assistant 全在），避免与实时事件重复。
      if (currentRef.current.kind === 'main') setReloadKey(k => k + 1)
      onRefreshMain?.()
    } catch (err) {
      pendingRef.current = null
      setPending(null)
      // IPC 层面的失败不会进历史，直接在界面上提示
      if (currentRef.current.kind === 'main') {
        setMessages(prev => [...prev, { type: 'error', text: err.message || '发送失败' }])
      }
      console.error('[ChatArea] 发送失败:', err)
    } finally {
      onBusyChange(false)
    }
  }

  function handleKeyDown(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSend()
    }
  }

  // 打断当前主会话回合：中止 agent 子进程，回合会以「（已打断）」收尾
  async function handleInterrupt() {
    if (interrupting) return
    setInterrupting(true)
    try {
      const result = await window.jarvis.interruptTurn?.()
      if (!result?.ok) {
        console.warn('[ChatArea] 打断未生效:', result)
        setInterrupting(false)
      }
    } catch (err) {
      console.error('[ChatArea] 打断失败:', err)
      setInterrupting(false)
    }
  }

  const isUserSession = current.kind === 'user'

  return (
    <>
      <VStack
        flex={1}
        h="100%"
        minH={0}
        bg={ui.canvas.bg}
        gap={0}
        overflow="hidden"
        position="relative"
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <Box
          ref={scrollContainerRef}
          flex={1}
          w="100%"
          minH={0}
          overflow="auto"
          px={4}
          py={4}
          css={thinScrollbar(ui.canvas.scrollbar, ui.canvas.scrollbarHover)}
        >
          <MessageList
            messages={messages}
            pending={pending}
            userName={isUserSession ? current.displayName : ''}
            isUserSession={isUserSession}
            onPreview={setImagePreview}
          />
        </Box>

        {isUserSession ? (
          <HStack w="100%" px={4} py={3} bg={ui.canvas.surface} borderTopWidth={ui.dividerWidth} borderColor={ui.canvas.border} justify="center">
            <Text fontSize="12px" color={ui.canvas.muted}>
              🔒 这是 {current.displayName} 的会话，只读；请通过用户自己的渠道回复
            </Text>
          </HStack>
        ) : (
          <VStack
            w="100%"
            px={4}
            py={3}
            bg={ui.canvas.surface}
            borderTopWidth={ui.dividerWidth}
            borderColor={ui.canvas.border}
            gap={2}
            align="stretch"
          >
            {attachments.length > 0 && (
              <HStack gap={2} flexWrap="wrap">
                {attachments.map(att => (
                  <AttachmentChip key={att.localId} att={att} onRemove={removeAttachment} />
                ))}
              </HStack>
            )}
            {attachError && (
              <Text fontSize="12px" color={ui.error.text}>{attachError}</Text>
            )}
            <HStack w="100%" gap={2} align="flex-end">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => { addFiles(e.target.files); e.target.value = '' }}
              />
              {recording ? (
                <>
                  <Button
                    onClick={() => stopVoice(false)}
                    flexShrink={0}
                    title="停止并发送语音"
                    bg={ui.danger.base}
                    color={ui.danger.on}
                    _hover={{ bg: ui.danger.strong }}
                    _active={{ bg: ui.danger.strong }}
                    _focusVisible={{ outline: `2px solid ${ui.danger.base}`, outlineOffset: '2px' }}
                  >
                    ■ {formatRecordTime(recordSeconds)} 发送
                  </Button>
                  <Box
                    flex={1}
                    h="40px"
                    display="flex"
                    alignItems="center"
                    px={3}
                    fontSize="14px"
                    color={ui.canvas.subtext}
                    bg={ui.canvas.surfaceMuted}
                    borderRadius="12px"
                    borderWidth={ui.dividerWidth}
                    borderColor={ui.canvas.border}
                  >
                    🎙️ 正在录音…（最长 28 秒，点左边发送）
                  </Box>
                  <Button
                    onClick={() => stopVoice(true)}
                    flexShrink={0}
                    title="取消录音"
                    {...toolButton}
                  >
                    取消
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    onClick={() => fileInputRef.current?.click()}
                    disabled={busy}
                    flexShrink={0}
                    title="添加图片 / 文件"
                    aria-label="添加图片或文件"
                    {...toolButton}
                  >
                    📎
                  </Button>
                  <Textarea
                    flex={1}
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={handleKeyDown}
                    onPaste={handlePaste}
                    placeholder="输入消息，Shift+Enter 换行，Enter 发送…"
                    disabled={busy}
                    rows={1}
                    resize="none"
                    maxH="120px"
                    fontSize="15px"
                    lineHeight={1.5}
                    borderWidth={ui.dividerWidth}
                    borderRadius="12px"
                    bg={ui.canvas.surface}
                    color={ui.canvas.text}
                    borderColor={ui.canvas.borderStrong}
                    _placeholder={{ color: ui.canvas.placeholder }}
                    _focus={{ borderColor: ui.accent.base, boxShadow: `0 0 0 1px ${ui.accent.base}` }}
                  />
                  <Button
                    onClick={startVoice}
                    disabled={busy}
                    flexShrink={0}
                    title="语音输入：点一下开始录音，再点发送"
                    aria-label="语音输入"
                    {...toolButton}
                  >
                    🎤
                  </Button>
                  {busy ? (
                    <Button
                      onClick={handleInterrupt}
                      disabled={interrupting}
                      flexShrink={0}
                      bg={ui.danger.base}
                      color={ui.danger.on}
                      _hover={{ bg: ui.danger.strong }}
                      _active={{ bg: ui.danger.strong }}
                      _focusVisible={{ outline: `2px solid ${ui.danger.base}`, outlineOffset: '2px' }}
                      _disabled={{ bg: ui.canvas.surfaceMuted, color: ui.canvas.muted, cursor: 'not-allowed' }}
                    >
                      {interrupting ? '打断中…' : '打断'}
                    </Button>
                  ) : (
                    <Button
                      colorPalette="green"
                      onClick={handleSend}
                      disabled={!input.trim() && attachments.length === 0}
                      flexShrink={0}
                      bg={ui.accent.base}
                      color={ui.accent.on}
                      _hover={{ bg: ui.accent.strong }}
                      _active={{ bg: ui.accent.strong }}
                      _focusVisible={{ outline: `2px solid ${ui.accent.base}`, outlineOffset: '2px' }}
                      _disabled={{ bg: ui.canvas.surfaceMuted, color: ui.canvas.muted, cursor: 'not-allowed' }}
                    >
                      发送
                    </Button>
                  )}
                </>
              )}
            </HStack>
          </VStack>
        )}
        {dragOver && !isUserSession && (
          <Box
            position="absolute"
            inset={0}
            zIndex={200}
            bg="rgba(247, 250, 246, 0.88)"
            borderWidth="2px"
            borderStyle="dashed"
            borderColor={ui.accent.base}
            display="flex"
            alignItems="center"
            justifyContent="center"
            pointerEvents="none"
          >
            <Text fontSize="16px" fontWeight={600} color={ui.accent.strong}>
              松手发送图片 / 文件
            </Text>
          </Box>
        )}
      </VStack>
      <ImageLightbox image={imagePreview} onClose={() => setImagePreview(null)} />
    </>
  )
}
