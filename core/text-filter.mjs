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

// <voice>…</voice>：标记「适合念出来的口语部分」，只把这段合成为语音条；正文去掉标签、保留内容照常显示。
const VOICE_TAG_RE = /<voice>([\s\S]*?)<\/voice>/gi

/**
 * 拆分语音段：text 为去掉 <voice> 标签后的正文，voiceText 为各语音段拼接（无语音段时为空）。
 */
export function splitVoiceText(text) {
  const raw = typeof text === 'string' ? text : ''
  const parts = []
  const visible = raw.replace(VOICE_TAG_RE, (_, inner) => {
    const t = String(inner || '').trim()
    if (t) parts.push(t)
    return inner
  }).replace(/<\/?voice>/gi, '')
  return {
    text: visible.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(),
    voiceText: parts.join('\n').trim(),
  }
}
