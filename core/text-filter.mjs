/**
 * 面向用户文本的统一清理。
 *
 * 约定：模型可以用 [SILENT]（或单独一个 silent）表示「这次不打扰用户」。
 * 控制标记只能用于路由/投递判断，绝不能作为正文出现在聊天、通知或同步消息里。
 */

const SILENT_BRACKET_RE = /[\[【(（]\s*silent\b[^\]】)）]*[\]】)）]/gi
const SILENT_ONLY_RE = /^[\s"'“”‘’]*silent[\s"'“”‘’。.!！?？]*$/i
// [MEMORY:type:content] 是写入长期记忆的控制标记，大小写都可能出现，不面向用户展示。
const MEMORY_BRACKET_RE = /\[\s*memory\s*:[^\]\n]*\]/gi

/** 去掉正文里的 [SILENT] / [silent:原因] / [MEMORY:type:content] 等控制标记。 */
export function stripSilentMarkers(text) {
  if (typeof text !== 'string') return ''
  return text
    .replace(SILENT_BRACKET_RE, '')
    .replace(MEMORY_BRACKET_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 整条消息是否只是在表达「静默」。 */
export function isSilentText(text) {
  if (typeof text !== 'string') return true
  const trimmed = stripSilentMarkers(text)
  if (!trimmed) return true
  return SILENT_ONLY_RE.test(trimmed)
}

/**
 * 返回可直接面向用户的结果：
 *   silent=true  → 这条消息不该展示（text 为空）
 *   silent=false → text 已去掉控制标记
 */
export function sanitizeOutgoingText(text) {
  const raw = typeof text === 'string' ? text : ''
  const silent = isSilentText(raw)
  return { text: silent ? '' : stripSilentMarkers(raw), silent }
}

// voice 标记：圈出「适合念出来的口语部分」，只把这段合成为语音条；正文去掉标记。
// 模型偶尔会写成 [voice]、全角括号等变体，这里按「voice 控制标记」统一识别各种常见括号写法，
// 开/闭标记允许省略斜杠、允许不同括号混用，避免标记漏进正文或语音段丢失。
const VOICE_MARKER_RE = /<\s*\/?\s*voice\s*>|＜\s*\/?\s*voice\s*＞|\[\s*\/?\s*voice\s*\]|［\s*\/?\s*voice\s*］|【\s*\/?\s*voice\s*】|〔\s*\/?\s*voice\s*〕/gi
// 代码块/行内代码里的 <voice> 是字面示例，不当作控制标记处理
const CODE_SPAN_RE = /```[\s\S]*?```|`[^`\n]*`/g

function findVoiceMarkers(raw) {
  const codeRanges = []
  CODE_SPAN_RE.lastIndex = 0
  let cm
  while ((cm = CODE_SPAN_RE.exec(raw))) codeRanges.push([cm.index, cm.index + cm[0].length])
  const inCode = (i) => codeRanges.some(([a, b]) => i >= a && i < b)
  const markers = []
  VOICE_MARKER_RE.lastIndex = 0
  let m
  while ((m = VOICE_MARKER_RE.exec(raw))) {
    if (!inCode(m.index)) {
      markers.push({
        start: m.index,
        end: m.index + m[0].length,
        isClose: m[0].includes('/'),
      })
    }
  }
  return markers
}

/**
 * 拆分语音段：text 为去掉 voice 标记后的正文，voiceText 为各语音段拼接（无语音段时为空）。
 * 只有开标记没有闭标记时，语音段收到文末；孤立的闭标记只从正文去掉、不产生语音段。
 * hideVoice=true 时（语音回复已开启），语音段内容只进 voiceText，不再重复留在正文里。
 */
export function splitVoiceText(text, { hideVoice = false } = {}) {
  const raw = typeof text === 'string' ? text : ''
  const markers = findVoiceMarkers(raw)
  const parts = []
  let visible = ''
  let cursor = 0
  let segContentStart = -1
  for (const mk of markers) {
    if (segContentStart === -1) {
      visible += raw.slice(cursor, mk.start)
      cursor = mk.end
      if (!mk.isClose) segContentStart = mk.end
    } else {
      const seg = raw.slice(segContentStart, mk.start).trim()
      if (seg) parts.push(seg)
      if (!hideVoice) visible += raw.slice(cursor, mk.start)
      cursor = mk.end
      segContentStart = -1
    }
  }
  if (segContentStart === -1) {
    visible += raw.slice(cursor)
  } else {
    const seg = raw.slice(segContentStart).trim()
    if (seg) parts.push(seg)
    if (!hideVoice) visible += raw.slice(cursor)
  }
  return {
    text: visible.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(),
    voiceText: parts.join('\n').trim(),
  }
}
