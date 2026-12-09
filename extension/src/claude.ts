import type { ProviderRelay } from './relay'

export type ClaudePermission = {
  requestId: string
  toolName: string
  toolUseId: string
  input: unknown
}

export type ClaudeHandlers = {
  onText: (text: string, messageId: string | undefined) => void
  onTool: (toolUseId: string, name: string, input: unknown) => void
  onToolResult: (toolUseId: string) => void
  onPermission: (request: ClaudePermission) => Promise<'allow' | 'deny'>
  onReady: (sessionId: string | undefined) => void
  onResult: () => void
  onStatus: (text: string) => void
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * A user frame for Claude stream-json.
 * `parent_tool_use_id` is explicit null. Orca treats an omitted field as insufficient.
 */
export function claudeUserFrame(text: string, sessionId: string): Record<string, unknown> {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'text', text }]
    },
    parent_tool_use_id: null,
    session_id: sessionId
  }
}

/** The control_response shape Orca writes for a Claude `can_use_tool` allow. */
export function claudeAllowResponse(
  requestId: string,
  input: unknown,
  toolUseId: string
): Record<string, unknown> {
  return {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: {
        behavior: 'allow',
        updatedInput: input,
        toolUseID: toolUseId
      }
    }
  }
}

export function claudeDenyResponse(requestId: string, toolUseId: string): Record<string, unknown> {
  return {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: {
        behavior: 'deny',
        message: 'The user denied this tool.',
        toolUseID: toolUseId
      }
    }
  }
}

function claudeSuccess(requestId: string, response: unknown): Record<string, unknown> {
  return {
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response }
  }
}

/**
 * Reads Claude Code stream-json lines and answers control_request frames.
 * This is the wire behind Orca's Claude structured adapter.
 */
export class ClaudeStream {
  private sessionId = ''
  private readySettled = false
  private resolveReady: () => void = () => {}
  readonly ready: Promise<void>
  private readonly turns: Array<(error?: Error) => void> = []

  constructor(
    private readonly relay: Pick<ProviderRelay, 'write'>,
    private readonly handlers: ClaudeHandlers
  ) {
    this.ready = new Promise((resolve) => {
      this.resolveReady = resolve
    })
  }

  markReady(sessionId?: string): void {
    if (sessionId) {
      this.sessionId = sessionId
    }
    if (this.readySettled) {
      return
    }
    this.readySettled = true
    this.resolveReady()
    this.handlers.onReady(this.sessionId || undefined)
  }

  sendPrompt(text: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.turns.push((error) => (error ? reject(error) : resolve()))
      try {
        this.relay.write(claudeUserFrame(text, this.sessionId))
      } catch (error) {
        this.turns.pop()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  failTurns(error: Error): void {
    const waiting = this.turns.splice(0)
    for (const settle of waiting) {
      settle(error)
    }
  }

  takeLine(line: string): void {
    let frame: Record<string, unknown>
    try {
      const parsed = JSON.parse(line) as unknown
      const row = record(parsed)
      if (!row) {
        return
      }
      frame = row
    } catch {
      return
    }
    const session = frame.session_id
    if (typeof session === 'string' && session.length > 0) {
      this.sessionId = session
    }
    if (frame.type === 'control_request') {
      void this.answerControl(frame)
      return
    }
    if (frame.type === 'system') {
      this.markReady(this.sessionId)
      return
    }
    if (frame.type === 'assistant') {
      this.readAssistant(frame.message)
      return
    }
    if (frame.type === 'user') {
      this.readToolResults(frame.message)
      return
    }
    if (frame.type === 'result') {
      this.finishTurn()
    }
  }

  private finishTurn(error?: Error): void {
    const settle = this.turns.shift()
    settle?.(error)
  }

  private readAssistant(message: unknown): void {
    const row = record(message)
    const messageId = typeof row?.id === 'string' ? row.id : undefined
    const content = row?.content
    const blocks = Array.isArray(content)
      ? content
      : typeof content === 'string'
        ? [{ type: 'text', text: content }]
        : []
    const text = blocks
      .map((block) => {
        const item = record(block)
        return item?.type === 'text' && typeof item.text === 'string' ? item.text : ''
      })
      .filter((part) => part.length > 0)
      .join('')
    if (text) {
      this.handlers.onText(text, messageId)
    }
    for (const block of blocks) {
      const item = record(block)
      if (item?.type === 'tool_use' && typeof item.id === 'string') {
        this.handlers.onTool(item.id, String(item.name ?? 'tool'), item.input)
      }
    }
  }

  private readToolResults(message: unknown): void {
    const row = record(message)
    const content = row?.content
    if (!Array.isArray(content)) {
      return
    }
    for (const block of content) {
      const item = record(block)
      if (item?.type === 'tool_result' && typeof item.tool_use_id === 'string') {
        this.handlers.onToolResult(item.tool_use_id)
      }
    }
  }

  private async answerControl(frame: Record<string, unknown>): Promise<void> {
    const requestId = typeof frame.request_id === 'string' ? frame.request_id : ''
    const request = record(frame.request) ?? {}
    const subtype = typeof request.subtype === 'string' ? request.subtype : ''
    if (!requestId) {
      return
    }
    if (subtype === 'initialize') {
      this.relay.write(
        claudeSuccess(requestId, {
          commands: [],
          output_style: 'normal',
          available_output_styles: ['normal'],
          models: [],
          account: {},
          pid: process.pid
        })
      )
      this.markReady(this.sessionId)
      return
    }
    if (subtype === 'can_use_tool') {
      const toolUseId = typeof request.tool_use_id === 'string' ? request.tool_use_id : ''
      const decision = await this.handlers.onPermission({
        requestId,
        toolName: String(request.tool_name ?? 'tool'),
        toolUseId,
        input: request.input ?? {}
      })
      this.relay.write(
        decision === 'deny'
          ? claudeDenyResponse(requestId, toolUseId)
          : claudeAllowResponse(requestId, request.input ?? {}, toolUseId)
      )
      return
    }
    if (subtype === 'hook_callback') {
      this.relay.write(claudeSuccess(requestId, { continue: true }))
      return
    }
    this.handlers.onStatus(`Claude control request ${subtype || 'unknown'}`)
    this.relay.write(claudeSuccess(requestId, {}))
  }
}
