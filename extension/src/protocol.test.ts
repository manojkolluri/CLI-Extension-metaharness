import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { AcpClient } from './acp'
import { claudeAllowResponse, claudeUserFrame } from './claude'
import { LineBuffer } from './line-buffer'
import { ProviderRelay, type RelayChild } from './relay'

test('line buffer keeps a partial line', () => {
  const buffer = new LineBuffer()
  assert.deepEqual(buffer.push('{"a":1}\n{"b"'), ['{"a":1}'])
  assert.deepEqual(buffer.push(':2}\n'), ['{"b":2}'])
})

test('claude user frame sets a null parent tool id', () => {
  const frame = claudeUserFrame('hello', 'session-1')
  assert.equal(frame.type, 'user')
  assert.equal(frame.parent_tool_use_id, null)
  assert.equal(frame.session_id, 'session-1')
  const message = frame.message as { content: { text: string }[] }
  assert.equal(message.content[0]?.text, 'hello')
})

test('claude allow response matches the control_response shape', () => {
  const frame = claudeAllowResponse('req-1', { command: 'ls' }, 'tool-1')
  assert.equal(frame.type, 'control_response')
  const response = frame.response as {
    subtype: string
    request_id: string
    response: { behavior: string; toolUseID: string }
  }
  assert.equal(response.subtype, 'success')
  assert.equal(response.request_id, 'req-1')
  assert.equal(response.response.behavior, 'allow')
  assert.equal(response.response.toolUseID, 'tool-1')
})

test('ACP request resolves from a result line', async () => {
  const written: unknown[] = []
  const client = new AcpClient(
    { write: (value) => written.push(value) },
    { onRequest: async () => ({}), onNotification: () => {} }
  )
  const pending = client.request('initialize', { protocolVersion: 1 }, 1000)
  const sent = written[0] as { id: number }
  client.takeLine(JSON.stringify({ jsonrpc: '2.0', id: sent.id, result: { protocolVersion: 1 } }))
  assert.deepEqual(await pending, { protocolVersion: 1 })
})

test('ACP answers an agent permission request', async () => {
  const written: unknown[] = []
  const client = new AcpClient(
    { write: (value) => written.push(value) },
    {
      onRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
      onNotification: () => {}
    }
  )
  client.takeLine(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 'q',
      method: 'session/request_permission',
      params: { sessionId: 's' }
    })
  )
  await new Promise((resolve) => setImmediate(resolve))
  const reply = written[0] as { result: { outcome: { outcome: string } } }
  assert.equal(reply.result.outcome.outcome, 'cancelled')
})

function idleChild(): RelayChild {
  const stdout = new EventEmitter()
  const stderr = new EventEmitter()
  return {
    stdin: { writable: true, write: () => true },
    stdout,
    stderr,
    pid: 7,
    killed: false,
    exitCode: null,
    kill() {
      this.killed = true
      return true
    },
    on() {}
  }
}

test('provider relay refuses a second live child', () => {
  const relay = new ProviderRelay(() => idleChild())
  const ignore = () => {}
  relay.start({ command: 'a', args: [], cwd: '/', env: {} }, ignore, ignore, ignore)
  assert.throws(
    () => relay.start({ command: 'b', args: [], cwd: '/', env: {} }, ignore, ignore, ignore),
    /chat-running/
  )
})
