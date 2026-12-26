/**
 * 工具权限。
 *
 * 个人项目，不做 OS 沙箱；这里做路径级约束：
 *   - credentials.json / agent.json：任何 Agent 都不可读/写（均可能包含 token）
 *   - rules.md：可读，不可写
 *   - 自己的 userdata：可读写
 *   - 其他用户的数据：不可读写
 *   - 用户工具：所有用户可读；只有创建者/主会话可写
 *   - 项目代码：只有 editJarvisCode 的用户可写
 *   - Bash：放行，靠 prompt 约束（信任边界）
 */

import path from 'path'
import {
  ROOT,
  CONFIG_DIR,
  USERDATA_DIR,
  USER_TOOLS_DIR,
  CREDENTIALS_FILE,
  AGENT_CONFIG_FILE,
  RULES_FILE,
  principalDir,
  isInside,
} from './paths.mjs'

const FILE_TOOLS = new Set(['Read', 'Glob', 'Grep', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'LS'])
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const APP_SECRETS_KEY_FILE = path.join(CONFIG_DIR, 'app-secrets.key')
const APP_SECRETS_DIR = path.join(USERDATA_DIR, '_secrets')

// 迁移前遗留的全局会话/记忆目录：不再使用，但含个人数据，禁止文件工具访问
const LEGACY_DATA_DIRS = [
  path.join(ROOT, 'agents', 'memory'),
  path.join(ROOT, 'agents', 'sessions'),
]

const allow = () => ({ behavior: 'allow' })
const deny = (message) => ({ behavior: 'deny', message })

function toolPath(toolName, input, workspace) {
  if (toolName === 'NotebookEdit') return input?.notebook_path
  if (toolName === 'Read' || toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit') {
    return input?.file_path || input?.path
  }
  if (toolName === 'Glob' || toolName === 'Grep' || toolName === 'LS') {
    return input?.path || workspace
  }
  return input?.path
}

/**
 * @param {object} opts
 * @param {object} opts.principal
 * @param {string} opts.workspace  当前用户工作区（无 path 参数时的默认目录）
 */
export function buildCanUseTool({ principal, workspace }) {
  const ownRoot = principalDir(principal.id)
  const canEditCode = !!principal.capabilities?.editJarvisCode
  const isMaintainer = principal.role === 'maintainer'

  return async (toolName, input = {}) => {
    // Bash 的 run_in_background 在 Jarvis 里没法跨回合用：后台任务留下的
    // task-notification 会在下一轮注入成独立消息，打断本轮的权限流（表现为
    // 「Tool permission request failed: Stream closed」+ 空回复重试）。
    // 这里统一改回前台执行，仍受模型自己传的 timeout 约束。
    if (toolName === 'Bash' && input?.run_in_background) {
      return { behavior: 'allow', updatedInput: { ...input, run_in_background: false } }
    }

    // 非文件工具（Bash、MCP 工具等）不在这里做路径判断
    if (!FILE_TOOLS.has(toolName)) return allow()

    const raw = toolPath(toolName, input, workspace)
    if (!raw) return allow()
    const abs = path.resolve(raw)
    const write = WRITE_TOOLS.has(toolName)

    // 凭证：不可读、不可写。agent.json 里现在也可能放 ANTHROPIC_AUTH_TOKEN
    if (abs === path.resolve(CREDENTIALS_FILE) || abs === path.resolve(AGENT_CONFIG_FILE)) {
      return deny('该配置包含模型凭证，不能读取或修改。')
    }

    // App 每用户 API Key 的主密钥与密文库：Agent 文件工具不可读
    if (abs === path.resolve(APP_SECRETS_KEY_FILE) || isInside(APP_SECRETS_DIR, abs)) {
      return deny('该文件包含用户 API 凭证，不能读取或修改。')
    }

    // 迁移前的历史会话/记忆：保留在磁盘，但不允许 Agent 访问
    if (LEGACY_DATA_DIRS.some(dir => isInside(dir, abs))) {
      return deny('历史会话数据不可访问。')
    }

    // 全局 rules：可读不可写
    if (abs === path.resolve(RULES_FILE)) {
      return write ? deny('全局规则只能由用户手动修改。') : allow()
    }

    // 整目录的 Grep/Glob/LS 会绕过上面的单文件检查，直接拒绝 config 根目录
    if ((toolName === 'Grep' || toolName === 'Glob' || toolName === 'LS')
      && abs === path.resolve(CONFIG_DIR)) {
      return deny('config 目录包含受保护凭证，不能整目录搜索。')
    }

    // 旧配置备份可能含历史 token，整棵子树都不可访问
    if (isInside(CONFIG_DIR, abs)) {
      const rel = path.relative(path.resolve(CONFIG_DIR), abs)
      if (rel.split(path.sep)[0].startsWith('_legacy')) {
        return deny('历史配置备份包含凭证，不能读取或修改。')
      }
    }

    // 自己的用户目录：全部允许
    if (isInside(ownRoot, abs)) return allow()

    // 用户工具：所有用户可读；创建者或主会话可写
    if (isInside(USER_TOOLS_DIR, abs)) {
      if (!write) return allow()
      const rel = path.relative(USER_TOOLS_DIR, abs)
      const ownerId = rel.split(path.sep)[0]
      if (isMaintainer || ownerId === principal.id) return allow()
      return deny('只能修改自己创建的工具。')
    }

    // 其他用户的数据：不可读写
    if (isInside(USERDATA_DIR, abs)) {
      return deny('不能访问其他用户的数据。')
    }

    // 项目目录
    if (isInside(ROOT, abs)) {
      // config 下除凭证/rules 外的普通配置：读放行，写需要代码权限
      if (isInside(CONFIG_DIR, abs)) {
        return write && !canEditCode
          ? deny('普通用户不能修改系统配置。')
          : allow()
      }

      if (!write) return allow()
      return canEditCode
        ? allow()
        : deny('普通用户不能修改 Jarvis 项目代码。')
    }

    // 项目外路径：maintainer/owner 可访问；普通用户拒绝
    if (canEditCode) return allow()
    return deny('该路径不在可访问范围内。')
  }
}
