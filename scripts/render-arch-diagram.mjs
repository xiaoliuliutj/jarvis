/**
 * 结构图渲染：把简单的节点/连线 JSON 画成 PNG。
 *
 * 用法：
 *   node scripts/render-arch-diagram.mjs <spec.json> <out.png>
 *
 * spec 格式：
 * {
 *   "title": "Jarvis 消息链路",
 *   "groups": [
 *     { "id": "client", "label": "客户端" },
 *     { "id": "edge",   "label": "接入层" },
 *     { "id": "core",   "label": "服务端" }
 *   ],
 *   "nodes": [
 *     { "id": "app",   "label": "手机 App", "group": "client" },
 *     { "id": "nginx", "label": "Nginx / TLS", "group": "edge" },
 *     { "id": "bridge","label": "Bridge 17779", "group": "core" }
 *   ],
 *   "edges": [
 *     { "from": "app", "to": "nginx", "label": "HTTPS" },
 *     { "from": "nginx", "to": "bridge" }
 *   ]
 * }
 *
 * 布局：groups 从左到右一列，组内节点从上到下；连线自动带箭头。
 * 依赖本机 Edge/Chrome 无头截图，不需要额外 npm 包。
 */

import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'

const GROUP_WIDTH = 210
const GROUP_GAP = 96
const NODE_HEIGHT = 54
const NODE_GAP = 26
const MARGIN = 28
const HEADER = 96

function esc(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function findBrowser() {
  const candidates = [
    process.env.EDGE_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ].filter(Boolean)
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p } catch {}
  }
  return ''
}

function main() {
  const [specPath, outPath] = process.argv.slice(2)
  if (!specPath || !outPath) {
    console.error('用法: node scripts/render-arch-diagram.mjs <spec.json> <out.png>')
    process.exit(1)
  }
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'))
  const groups = Array.isArray(spec.groups) ? spec.groups : []
  const nodes = Array.isArray(spec.nodes) ? spec.nodes : []
  const edges = Array.isArray(spec.edges) ? spec.edges : []
  if (!groups.length || !nodes.length) throw new Error('spec 至少需要 groups 和 nodes')

  const groupIndex = new Map(groups.map((g, i) => [g.id, i]))
  const byGroup = new Map(groups.map(g => [g.id, []]))
  for (const node of nodes) {
    const gid = node.group || groups[0].id
    if (!byGroup.has(gid)) byGroup.set(gid, [])
    byGroup.get(gid).push(node)
  }
  const maxNodes = Math.max(1, ...[...byGroup.values()].map(list => list.length))
  const width = Math.max(492, MARGIN * 2 + groups.length * GROUP_WIDTH + (groups.length - 1) * GROUP_GAP)
  const height = HEADER + maxNodes * NODE_HEIGHT + (maxNodes - 1) * NODE_GAP + MARGIN * 2

  const positions = new Map()
  groups.forEach((group, gi) => {
    const gx = MARGIN + gi * (GROUP_WIDTH + GROUP_GAP)
    const list = byGroup.get(group.id) || []
    list.forEach((node, ni) => {
      positions.set(node.id, {
        x: gx,
        y: HEADER + ni * (NODE_HEIGHT + NODE_GAP),
        w: GROUP_WIDTH,
        h: NODE_HEIGHT,
        cx: gx + GROUP_WIDTH / 2,
        cy: HEADER + ni * (NODE_HEIGHT + NODE_GAP) + NODE_HEIGHT / 2,
      })
    })
  })

  const edgeSvg = []
  for (const edge of edges) {
    const a = positions.get(edge.from)
    const b = positions.get(edge.to)
    if (!a || !b) continue
    let x1, y1, x2, y2
    if (b.x > a.x) {
      x1 = a.x + a.w; y1 = a.cy; x2 = b.x; y2 = b.cy
    } else if (b.x < a.x) {
      x1 = a.x; y1 = a.cy; x2 = b.x + b.w; y2 = b.cy
    } else {
      x1 = a.cx; y1 = a.y + a.h; x2 = b.cx; y2 = b.y
    }
    const dx = Math.max(40, Math.abs(x2 - x1) * 0.45)
    const c1 = b.x > a.x ? x1 + dx : x1 - dx
    const c2 = b.x > a.x ? x2 - dx : x2 + dx
    const d = b.x === a.x
      ? `M ${x1} ${y1} C ${x1} ${y1 + 30}, ${x2} ${y2 - 30}, ${x2} ${y2}`
      : `M ${x1} ${y1} C ${c1} ${y1}, ${c2} ${y2}, ${x2} ${y2}`
    edgeSvg.push(`<path d="${d}" fill="none" stroke="#7d8b83" stroke-width="1.6" marker-end="url(#arrow)"/>`)
    if (edge.label) {
      const lx = (x1 + x2) / 2
      const ly = (y1 + y2) / 2 - 5
      edgeSvg.push(`<text x="${lx}" y="${ly}" text-anchor="middle" font-size="11" fill="#6f7a73" font-family="'Microsoft YaHei',sans-serif" paint-order="stroke" stroke="#f7f5ef" stroke-width="3">${esc(edge.label)}</text>`)
    }
  }

  const groupLabels = groups.map((group, gi) => {
    const gx = MARGIN + gi * (GROUP_WIDTH + GROUP_GAP)
    return `<div class="group-label" style="left:${gx}px;top:${HEADER - 26}px;width:${GROUP_WIDTH}px">${esc(group.label || group.id)}</div>`
  }).join('')

  const nodeHtml = nodes.map(node => {
    const p = positions.get(node.id)
    if (!p) return ''
    const label = esc(node.label || node.id).replace(/\n/g, '<br>')
    return `<div class="node" style="left:${p.x}px;top:${p.y}px;width:${p.w}px;height:${p.h}px"><span>${label}</span></div>`
  }).join('')

  const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
  html, body { margin: 0; width: ${width}px; height: ${height}px; overflow: hidden; background: #f7f5ef; }
  body { font-family: "Microsoft YaHei", "Segoe UI", sans-serif; color: #1d2521; position: relative; }
  .title { position: absolute; left: ${MARGIN}px; top: 22px; font-size: 20px; font-weight: 700; letter-spacing: .2px; }
  .subtitle { position: absolute; right: ${MARGIN}px; top: 28px; font-size: 11px; color: #7d8b83; }
  .group-label { position: absolute; text-align: center; font-size: 12px; color: #6f7a73; letter-spacing: .5px; }
  .node {
    position: absolute; display: flex; align-items: center; justify-content: center; text-align: center;
    padding: 6px 10px; border-radius: 10px; background: #ffffff; border: 1px solid #dcd8cc;
    box-shadow: 0 3px 10px rgba(18,59,47,.06); font-size: 13px; line-height: 1.35;
    white-space: normal; overflow-wrap: anywhere;
  }
  svg { position: absolute; left: 0; top: 0; pointer-events: none; }
</style></head><body>
<div class="title">${esc(spec.title || '结构图')}</div>
<div class="subtitle">Jarvis · 结构图</div>
${groupLabels}
<svg width="${width}" height="${height}">
  <defs><marker id="arrow" markerWidth="9" markerHeight="9" refX="7" refY="4.5" orient="auto"><path d="M0,0 L9,4.5 L0,9 z" fill="#7d8b83"/></marker></defs>
  ${edgeSvg.join('')}
</svg>
${nodeHtml}
</body></html>`

  const tmp = path.join(os.tmpdir(), `jarvis-diagram-${Date.now()}.html`)
  fs.writeFileSync(tmp, html, 'utf8')
  try {
    const browser = findBrowser()
    if (!browser) throw new Error('找不到 Edge/Chrome，无法渲染结构图')
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true })
    const result = spawnSync(browser, [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      `--window-size=${width},${height}`,
      `--screenshot=${path.resolve(outPath)}`,
      `file:///${tmp.replace(/\\/g, '/')}`,
    ], { timeout: 30000 })
    if (result.status !== 0 || !fs.existsSync(outPath)) {
      throw new Error(`渲染失败：${String(result.stderr || '').slice(0, 200) || '未知错误'}`)
    }
    console.log(JSON.stringify({ ok: true, path: path.resolve(outPath), width, height }))
  } finally {
    try { fs.unlinkSync(tmp) } catch {}
  }
}

try {
  main()
} catch (err) {
  console.error('FAIL:', err.message)
  process.exit(1)
}
