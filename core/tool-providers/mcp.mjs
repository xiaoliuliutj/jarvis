/**
 * 外接 MCP provider：external-tools 里 provider='mcp' 的全局定义 → 本地 stdio MCP server。
 *
 * 每条定义对应一个 MCP server，SDK 会把该 server 暴露的工具挂在同一个会话里
 * （工具名形如 mcp__<server>__<tool>）。与 Jarvis 工具（local-mcp，node 脚本）不同，
 * 这里的 command 可以是任意可执行文件（如 Python 的 selvedge-server.exe）。
 *
 * impl 字段（全部可选，command 必填才会挂载）：
 *   - command    string   启动命令（可执行文件绝对路径，或 PATH 上的命令）
 *   - args       string[] 启动参数
 *   - env        object   追加的环境变量（字符串值，叠加在通用 env 之上）
 *   - server     string   SDK 里的 server 名（默认 = 工具 id）
 *   - timeout    number   单次工具调用超时毫秒（<1000 忽略）
 *   - alwaysLoad boolean  启动即加载（不等首次工具调用）
 *
 * 注意：SDK 的 stdio MCP 配置没有 cwd 字段，会话工作目录由 SDK 统一指定（用户工作区）；
 * 需要项目路径的 server 用 env 传（例如 SELVEDGE_DB=<项目>/.selvedge/selvedge.db）。
 */

function toEnvObject(value) {
  const out = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined || raw === null) continue
    const name = String(key).trim()
    if (!name) continue
    out[name] = String(raw)
  }
  return out
}

export function build(definitions = [], ctx = {}) {
  const servers = {}
  for (const def of definitions) {
    if (def.provider !== 'mcp' || def.kind !== 'tool' || !def.available) continue
    const impl = def.impl || {}
    const command = String(impl.command || '').trim()
    if (!command) continue
    const serverName = String(impl.server || def.id || '').trim()
    if (!serverName) continue
    if (servers[serverName]) throw new Error(`工具名冲突：${serverName}`)

    const args = Array.isArray(impl.args) ? impl.args.map(item => String(item)) : []
    const config = {
      command,
      args,
      env: { ...(ctx.env || {}), ...toEnvObject(impl.env) },
    }
    const timeout = Number(impl.timeout)
    if (Number.isFinite(timeout) && timeout >= 1000) config.timeout = timeout
    if (impl.alwaysLoad === true) config.alwaysLoad = true
    servers[serverName] = config
  }
  return servers
}
