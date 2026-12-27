import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from './mcp.mjs'

test('mcp provider：只挂 available 且有 command 的 mcp 定义，env 合并通用 env', () => {
  const servers = build([
    {
      id: 'selvedge',
      provider: 'mcp',
      kind: 'tool',
      available: true,
      impl: {
        type: 'mcp',
        command: 'E:/lhx/tools/selvedge-venv/Scripts/selvedge-server.exe',
        args: ['--flag'],
        env: { SELVEDGE_DB: 'E:/Jarvis/.selvedge/selvedge.db', PYTHONIOENCODING: 'utf-8' },
        server: 'selvedge',
        timeout: 30000,
      },
    },
    { id: 'not-ready', provider: 'mcp', kind: 'tool', available: false, impl: { command: 'x' } },
    { id: 'no-command', provider: 'mcp', kind: 'tool', available: true, impl: { command: '  ' } },
    { id: 'cap', provider: 'mcp', kind: 'capability', available: true, impl: { command: 'x' } },
    { id: 'other', provider: 'http', kind: 'tool', available: true, impl: { type: 'http' } },
  ], { env: { JARVIS_PRINCIPAL_ID: 'u1', JARVIS_ROLE: 'owner' } })

  assert.deepEqual(Object.keys(servers), ['selvedge'])
  const s = servers.selvedge
  assert.equal(s.command, 'E:/lhx/tools/selvedge-venv/Scripts/selvedge-server.exe')
  assert.deepEqual(s.args, ['--flag'])
  assert.equal(s.env.SELVEDGE_DB, 'E:/Jarvis/.selvedge/selvedge.db')
  assert.equal(s.env.PYTHONIOENCODING, 'utf-8')
  assert.equal(s.env.JARVIS_PRINCIPAL_ID, 'u1')
  assert.equal(s.env.JARVIS_ROLE, 'owner')
  assert.equal(s.timeout, 30000)
  assert.equal(s.alwaysLoad, undefined)
})

test('mcp provider：server 名默认取工具 id，重名抛错', () => {
  const servers = build([
    { id: 'a', provider: 'mcp', kind: 'tool', available: true, impl: { command: 'cmd-a' } },
  ])
  assert.ok(servers.a)
  assert.deepEqual(servers.a.args, [])
  assert.deepEqual(servers.a.env, {})

  assert.throws(() => build([
    { id: 'a', provider: 'mcp', kind: 'tool', available: true, impl: { command: 'c1', server: 'dup' } },
    { id: 'b', provider: 'mcp', kind: 'tool', available: true, impl: { command: 'c2', server: 'dup' } },
  ]), /工具名冲突/)
})

test('mcp provider：非法 env / args / timeout 被安全忽略', () => {
  const servers = build([
    {
      id: 'x',
      provider: 'mcp',
      kind: 'tool',
      available: true,
      impl: { command: 'cmd', args: 'not-array', env: ['bad'], timeout: 500, alwaysLoad: true },
    },
  ])
  assert.deepEqual(servers.x.args, [])
  assert.deepEqual(servers.x.env, {})
  assert.equal(servers.x.timeout, undefined)
  assert.equal(servers.x.alwaysLoad, true)
})
