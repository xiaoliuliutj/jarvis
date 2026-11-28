/**
 * 用一张方形 PNG 生成全平台图标：
 *   - app/web/icon.png（网页 / PWA / favicon）
 *   - app/android/app/src/main/res/drawable/icon.png（安卓启动图标）
 *   - jarvis.ico（Windows 窗口 / 快捷方式）
 *   - jarvis-preview.png（256px 预览）
 *
 * 用法：node scripts/make-icon-from-image.mjs <源图.png>
 */
import { createCanvas, loadImage } from 'canvas'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const src = process.argv[2]
if (!src || !fs.existsSync(src)) {
  console.error('用法：node scripts/make-icon-from-image.mjs <源图.png>')
  process.exit(1)
}

const image = await loadImage(src)

function render(size) {
  const canvas = createCanvas(size, size)
  const ctx = canvas.getContext('2d')
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(image, 0, 0, size, size)
  return canvas.toBuffer('image/png')
}

// 网页 / PWA / favicon
fs.writeFileSync(path.join(ROOT, 'app/web/icon.png'), render(256))
// 安卓 drawable 启动图标
fs.writeFileSync(path.join(ROOT, 'app/android/app/src/main/res/drawable/icon.png'), render(256))
// 预览
fs.writeFileSync(path.join(ROOT, 'jarvis-preview.png'), render(256))

// Windows ICO：16/32/48/64/128/256
const sizes = [16, 32, 48, 64, 128, 256]
const pngs = sizes.map(render)
const entries = []
const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(sizes.length, 4)
entries.push(header)
let offset = 6 + 16 * sizes.length
for (let i = 0; i < sizes.length; i += 1) {
  const entry = Buffer.alloc(16)
  const dim = sizes[i] === 256 ? 0 : sizes[i]
  entry.writeUInt8(dim, 0)
  entry.writeUInt8(dim, 1)
  entry.writeUInt8(0, 2)
  entry.writeUInt8(0, 3)
  entry.writeUInt16LE(1, 4)
  entry.writeUInt16LE(32, 6)
  entry.writeUInt32LE(pngs[i].length, 8)
  entry.writeUInt32LE(offset, 12)
  offset += pngs[i].length
  entries.push(entry)
}
fs.writeFileSync(path.join(ROOT, 'jarvis.ico'), Buffer.concat([...entries, ...pngs]))

console.log('已生成：app/web/icon.png、安卓 drawable/icon.png、jarvis.ico、jarvis-preview.png')
