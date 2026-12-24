import React from 'react'
import { HStack, Box, Text } from '@chakra-ui/react'
import { ui } from '../theme'

function moodEmoji(mood) {
  const m = Number(mood) || 0
  if (m >= 1.75) return '😻'
  if (m >= 1.1) return '😊'
  if (m >= 0.4) return '🙂'
  if (m > -0.4) return '😐'
  if (m > -1.1) return '😒'
  if (m > -1.75) return '😤'
  return '😠'
}

function moodLabel(mood) {
  const m = Number(mood) || 0
  if (m >= 1.75) return '超级开心'
  if (m >= 1.1) return '开心'
  if (m >= 0.4) return '平静愉快'
  if (m > -0.4) return '平静'
  if (m > -1.1) return '有点闷'
  if (m > -1.75) return '不爽'
  return '生气'
}

function formatTokens(n) {
  const v = Number(n) || 0
  if (v >= 1000000) return `${(v / 1000000).toFixed(1)}M`
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`
  return String(Math.round(v))
}

function contextTitle(context) {
  if (!context) return '等待下一次回复后显示上下文明细'
  const max = Number(context.maxTokens) || Number(context.rawMaxTokens) || 0
  const total = Number(context.totalTokens) || 0
  const pct = max > 0 ? Math.round((total / max) * 100) : Math.round(Number(context.percentage) || 0)
  const lines = [`上下文：${formatTokens(total)} / ${formatTokens(max)}（${pct}%）`]
  for (const category of context.categories || []) {
    if (!category || category.kind === 'deferred' || !category.tokens) continue
    lines.push(`${category.name}：${formatTokens(category.tokens)}`)
  }
  return lines.join('\n')
}

/** PC 顶栏状态：Jarvis 心情徽章 + 上下文窗口用量条 */
export default function SessionStatus({ status }) {
  const context = status?.context || null
  const mood = status?.mood || null

  const max = Number(context?.maxTokens) || Number(context?.rawMaxTokens) || 0
  const total = Number(context?.totalTokens) || 0
  const pct = context
    ? Math.max(0, Math.min(100, max > 0 ? (total / max) * 100 : (Number(context.percentage) || 0)))
    : 0

  const moodText = mood
    ? `${mood.special || moodLabel(mood.mood)}（${Number(mood.mood) >= 0 ? '+' : ''}${Number(mood.mood).toFixed(1)}）`
    : ''
  const moodTitle = mood
    ? `当前心情：${moodText}｜精力 ${mood.energy}/100｜亲密度 ${mood.affection}/100${mood.special ? '｜特殊状态' : ''}`
    : ''

  return (
    <HStack gap={2.5} align="center">
      {mood && (
        <HStack
          gap={1.5}
          px={2}
          py="3px"
          borderRadius="full"
          bg={ui.sidebar.accentSoft}
          title={moodTitle}
        >
          <Text fontSize="13px" lineHeight="1">{mood.special ? '😤' : moodEmoji(mood.mood)}</Text>
          <Text fontSize="11px" color={ui.sidebar.text}>{mood.special || moodLabel(mood.mood)}</Text>
          <Text fontSize="11px" color={ui.sidebar.subtext}>
            {`${Number(mood.mood) >= 0 ? '+' : ''}${Number(mood.mood).toFixed(1)}`}
          </Text>
        </HStack>
      )}
      {context ? (
        <HStack gap={1.5} title={contextTitle(context)} align="center">
          <Text fontSize="11px" color={ui.sidebar.subtext}>上下文</Text>
          <Box
            w="70px"
            h="6px"
            borderRadius="999px"
            bg="rgba(234, 244, 238, 0.16)"
            overflow="hidden"
          >
            <Box
              h="100%"
              w={`${pct}%`}
              bg={pct >= 75 ? '#e5a54b' : ui.sidebar.accent}
              transition="width 160ms ease"
            />
          </Box>
          <Text fontSize="11px" color={ui.sidebar.text}>{Math.round(pct)}%</Text>
        </HStack>
      ) : (
        <Text fontSize="11px" color={ui.sidebar.muted} title="等待下一次回复后显示上下文明细">
          上下文 —
        </Text>
      )}
    </HStack>
  )
}
