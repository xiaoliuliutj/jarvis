import React, { useEffect, useRef, useState } from 'react'
import { Box, HStack, Text } from '@chakra-ui/react'
import { ui } from '../theme'
import { mediaUrl, formatFileSize, mediaKindOf } from '../media'

function displayName(att) {
  return att?.fileName || att?.name || '文件'
}

function resolveUrl(att) {
  if (att?.previewUrl) return att.previewUrl
  return mediaUrl(att?.mediaId || att?.id)
}

function formatDuration(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0))
  const m = Math.floor(n / 60)
  const s = String(n % 60).padStart(2, '0')
  return `${m}:${s}`
}

function ImageMedia({ att, url, onPreview }) {
  const [broken, setBroken] = useState(false)
  if (broken) return <FileCard att={att} />
  return (
    <Box
      as="img"
      src={url}
      alt={displayName(att)}
      onError={() => setBroken(true)}
      onClick={() => onPreview?.({ url, name: displayName(att) })}
      maxW="280px"
      maxH="280px"
      objectFit="contain"
      display="block"
      borderRadius="12px"
      borderWidth={ui.dividerWidth}
      borderColor={ui.canvas.border}
      bg={ui.canvas.surface}
      cursor="zoom-in"
      title="点击查看大图"
    />
  )
}

function VideoMedia({ att, url }) {
  return (
    <Box
      as="video"
      src={url}
      controls
      maxW="320px"
      maxH="260px"
      borderRadius="12px"
      bg="#0b1812"
      display="block"
      borderWidth={ui.dividerWidth}
      borderColor={ui.canvas.border}
    />
  )
}

/** 微信风格语音条：播放/暂停 + 进度线 + 时长 */
function AudioMedia({ att, url }) {
  const audioRef = useRef(null)
  const [playing, setPlaying] = useState(false)
  const [duration, setDuration] = useState(Number(att?.duration) || 0)
  const [current, setCurrent] = useState(0)

  useEffect(() => {
    setPlaying(false)
    setCurrent(0)
  }, [url])

  function toggle() {
    const audio = audioRef.current
    if (!audio) return
    if (audio.paused) {
      const played = audio.play()
      if (played?.catch) played.catch(() => {})
    } else {
      audio.pause()
    }
  }

  const percent = duration > 0 ? Math.min(100, (current / duration) * 100) : 0

  return (
    <HStack
      gap={2}
      px={3}
      py={2}
      bg={ui.canvas.surface}
      borderWidth={ui.dividerWidth}
      borderColor={ui.canvas.border}
      borderRadius="16px"
      maxW="280px"
      w="fit-content"
    >
      <Box
        as="button"
        type="button"
        onClick={toggle}
        aria-label={playing ? '暂停语音' : '播放语音'}
        w="28px"
        h="28px"
        borderRadius="full"
        bg={ui.accent.base}
        color={ui.accent.on}
        fontSize="11px"
        lineHeight="28px"
        textAlign="center"
        flexShrink={0}
        cursor="pointer"
        _hover={{ bg: ui.accent.strong }}
      >
        {playing ? '⏸' : '▶'}
      </Box>
      <Box flex={1} minW="90px">
        <Box h="4px" borderRadius="999px" bg={ui.canvas.surfaceMuted} overflow="hidden">
          <Box h="100%" w={`${percent}%`} bg={ui.accent.base} transition="width 120ms linear" />
        </Box>
        <HStack justify="space-between" mt="3px">
          <Text fontSize="11px" color={ui.canvas.muted}>语音</Text>
          <Text fontSize="11px" color={ui.canvas.subtext}>{formatDuration(duration)}</Text>
        </HStack>
      </Box>
      <audio
        ref={audioRef}
        src={url}
        preload="metadata"
        onLoadedMetadata={(e) => {
          const d = Number(e.currentTarget.duration)
          if (Number.isFinite(d) && d > 0) setDuration(d)
        }}
        onTimeUpdate={(e) => setCurrent(Number(e.currentTarget.currentTime) || 0)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setCurrent(0) }}
      />
    </HStack>
  )
}

function FileCard({ att }) {
  const name = displayName(att)
  const ext = name.includes('.') ? name.split('.').pop().slice(0, 4).toUpperCase() : 'FILE'
  const mediaId = att?.mediaId || att?.id || ''

  async function open() {
    if (!mediaId || !window.jarvis?.openMedia) return
    try {
      const result = await window.jarvis.openMedia(mediaId)
      if (result && result.ok === false) console.warn('[media] 打开失败:', result.error)
    } catch (err) {
      console.error('[media] 打开失败:', err)
    }
  }

  return (
    <HStack
      as="button"
      type="button"
      onClick={open}
      gap={2.5}
      px={3}
      py={2.5}
      w="fit-content"
      maxW="300px"
      bg={ui.canvas.surface}
      borderWidth={ui.dividerWidth}
      borderColor={ui.canvas.border}
      borderRadius="12px"
      cursor={mediaId ? 'pointer' : 'default'}
      textAlign="left"
      _hover={mediaId ? { borderColor: ui.canvas.borderStrong, bg: ui.canvas.surfaceMuted } : undefined}
      title={mediaId ? '点击用系统默认程序打开' : name}
    >
      <Box
        w="34px"
        h="34px"
        borderRadius="8px"
        bg={ui.accent.soft}
        color={ui.accent.strong}
        fontSize="10px"
        fontWeight={700}
        display="flex"
        alignItems="center"
        justifyContent="center"
        flexShrink={0}
      >
        {ext}
      </Box>
      <Box minW={0}>
        <Text fontSize="13px" fontWeight={500} color={ui.canvas.text} wordBreak="break-all" lineClamp={1}>
          {name}
        </Text>
        <Text fontSize="11px" color={ui.canvas.muted}>
          {att?.size ? formatFileSize(att.size) : '文件'}
        </Text>
      </Box>
    </HStack>
  )
}

/**
 * 消息里的一个媒体附件：图片 / 视频 / 语音 / 文件卡片。
 * att 可以是历史记录里的 attachment（{mediaId|id, fileName, kind, mime, size}），
 * 也可以带本地 previewUrl（发送中的乐观消息）。
 */
export default function MediaAttachment({ att, onPreview }) {
  if (!att) return null
  const kind = att.kind || mediaKindOf(att.mime, att.fileName || att.name)
  const url = resolveUrl(att)
  if (!url && kind !== 'file') return null

  if (kind === 'image') return <ImageMedia att={att} url={url} onPreview={onPreview} />
  if (kind === 'video') return <VideoMedia att={att} url={url} />
  if (kind === 'audio') return <AudioMedia att={att} url={url} />
  return <FileCard att={att} />
}
