import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { AgentHost } from './host'
import type { AgentState } from './types'
import type { RelayChild, RelaySpawnSpec } from './relay'

function scriptedChild(script: (message: Record<string, unknown>) => unknown[]): RelayChild {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const stdin = new PassThrough()
  let pending = ''
  stdin.on('data', (chunk: Buffer | string) => {
    pending += chunk.toString()
    let newline = pending.indexOf('\n')
    while (newline >= 0) {
      const line = pending.slice(0, newline)
      pending = pending.slice(newline + 1)
      const replies = script(JSON.parse(line) as Record<string, unknown>)
      for (const reply of replies) {
        stdout.write(`${JSON.stringify(reply)}\n`)
      }
      newline = pending.indexOf('\n')
    }
  })
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    pid: 42,
    killed: false,
    exitCode: null as number | null,
    kill() {
      this.killed = true
      return true
    }
  })
  return child
}

test('cursor prompt uses ACP initialize, session/new, and session/prompt', async () => {
  const spawned: RelaySpawnSpec[] = []
  const states: AgentState[] = []
  const host = new AgentHost({
    cwd: '/work/demo',
    repoName: 'demo',
    post: (message) => {
      const row = message as { type?: string; state?: AgentState }
      if (row.type === 'state' && row.state) {
        states.push(row.state)
      }
    },
    resolveBinary: () => '/bin/cursor-agent',
    spawn: (spec) => {
      spawned.push(spec)
      return scriptedChild((message) => {
        if (message.method === 'initialize') {
          return [{ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } }]
        }
        if (message.method === 'session/new') {
          const params = message.params as { cwd?: string; mcpServers?: unknown[] }
          assert.equal(params.cwd, '/work/demo')
          assert.deepEqual(params.mcpServers, [])
          return [{ jsonrpc: '2.0', id: message.id, result: { sessionId: 'session-1' } }]
        }
        if (message.method === 'session/prompt') {
          return [
            {
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'session-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Hello from Cursor' }
                }
              }
            },
            { jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } }
          ]
        }
        return []
      })
    }
  })

  await host.send('cursor', 'hi')
  assert.equal(spawned.length, 1)
  assert.deepEqual(spawned[0]?.args, ['--disable-auto-update', 'acp'])
  const last = states.at(-1)
  assert.equal(last?.lines.some((line) => line.kind === 'assistant' && line.text === 'Hello from Cursor'), true)
  assert.equal(last?.busy, false)
})

test('claude prompt uses stream-json and answers initialize', async () => {
  const spawned: RelaySpawnSpec[] = []
  const seen: string[] = []
  const states: AgentState[] = []
  const host = new AgentHost({
    cwd: '/work/demo',
    repoName: 'demo',
    post: (message) => {
      const row = message as { type?: string; state?: AgentState }
      if (row.type === 'state' && row.state) states.push(row.state)
    },
    resolveBinary: (command) => `/bin/${command}`,
    spawn: (spec) => {
      spawned.push(spec)
      const child = scriptedChild((message) => {
        seen.push(String(message.type))
        if (message.type === 'user') {
          const frame = message.message as { content?: { text?: string }[] }
          assert.equal(message.parent_tool_use_id, null)
          assert.equal(frame.content?.[0]?.text, 'hi')
          return [
            {
              type: 'assistant',
              message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Hello from Claude' }] }
            },
            { type: 'result', subtype: 'success' }
          ]
        }
        return []
      })
      const stdout = child.stdout as PassThrough
      queueMicrotask(() => {
        stdout.write(
          `${JSON.stringify({
            type: 'control_request',
            request_id: 'init-1',
            request: { subtype: 'initialize' }
          })}\n`
        )
      })
      return child
    }
  })

  await host.send('claude', 'hi')
  assert.deepEqual(spawned[0]?.args, [
    '--print',
    '--verbose',
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--permission-prompt-tool',
    'stdio'
  ])
  assert.ok(seen.includes('control_response'))
  assert.ok(seen.includes('user'))
  const last = states.at(-1)
  assert.equal(last?.lines.some((line) => line.kind === 'assistant' && line.text === 'Hello from Claude'), true)
})
