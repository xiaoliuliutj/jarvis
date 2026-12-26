/**
 * 渲染进程的媒体工具。
 *
 * mediaId 对应的文件由主进程的 jarvis-media:// 协议提供（见 electron/main.js）。
 */

export function mediaUrl(mediaId) {
  const id = String(mediaId || '')
  return id ? `jarvis-media://media/${encodeURIComponent(id)}` : ''
}

export function formatFileSize(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']
const VIDEO_EXTS = ['.mp4', '.webm', '.mov', '.m4v', '.mkv']
const AUDIO_EXTS = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.amr']

function extOf(fileName) {
  const s = String(fileName || '').toLowerCase()
  const i = s.lastIndexOf('.')
  return i >= 0 ? s.slice(i) : ''
}

/** 与主进程 electron/media-utils.js 保持同一判定：image / video / audio / file */
export function mediaKindOf(mime, fileName = '') {
  const m = String(mime || '').toLowerCase()
  if (m.startsWith('image/')) return 'image'
  if (m.startsWith('video/')) return 'video'
  if (m.startsWith('audio/')) return 'audio'
  const ext = extOf(fileName)
  if (IMAGE_EXTS.includes(ext)) return 'image'
  if (VIDEO_EXTS.includes(ext)) return 'video'
  if (AUDIO_EXTS.includes(ext)) return 'audio'
  return 'file'
}
