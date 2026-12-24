/**
 * PC 端媒体小工具：MIME 推断与媒体类型判断。
 *
 * 纯函数，不依赖 electron，便于在 Node 里直接测试。
 */

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.amr': 'audio/amr',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
}

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']
const VIDEO_EXTS = ['.mp4', '.webm', '.mov', '.m4v', '.mkv']
const AUDIO_EXTS = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.amr']

function extOf(fileName) {
  const s = String(fileName || '').toLowerCase()
  const i = s.lastIndexOf('.')
  return i >= 0 ? s.slice(i) : ''
}

/** 按扩展名推断 MIME；未知类型退回 fallback（默认 application/octet-stream） */
function inferMime(fileName, fallback = '') {
  return MIME_BY_EXT[extOf(fileName)] || fallback || 'application/octet-stream'
}

/**
 * 判定媒体类别：image / video / audio / file。
 * 优先看 MIME，MIME 缺失或不明确时按扩展名兜底。
 */
function mediaKindOf(mime, fileName = '') {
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

module.exports = { inferMime, mediaKindOf }
