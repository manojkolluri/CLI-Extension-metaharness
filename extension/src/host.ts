import { AcpClient } from './acp'
import { ClaudeStream, type ClaudePermission } from './claude'
import { CLAUDE_ARGS, CLAUDE_COMMAND, commandLine, CURSOR_ARGS, CURSOR_COMMAND } from './commands'
import { ProviderRelay, type SpawnFn } from './relay'
import { resolveBinary } from './resolve-binary'
import type { AgentState, ChatLine, HarnessId, HostAnswer, WorkspaceSnapshot } from './types'

const ACP_PROTOCOL_VERSION = 1

type Waiter = (answer: HostAnswer) => void

export type AgentHostOptions = {
  cwd: string
  repoName: string
  post: (message: unknown) => void
  resolveBinary?: (command: string, env: NodeJS.ProcessEnv) => string
  spawn?: SpawnFn
  env?: NodeJS.ProcessEnv
}

function textOf(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (typeof content === 'object' && content !== null && 'text' in content) {
    const text = (content as { text?: unknown }).text
    return typeof text === 'string' ? text : ''
  }
  return ''
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function truncate(value: string, max = 500): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never
type NewLine = WithoutId<ChatLine>

export class AgentHost {
  private readonly cwd: string
  private readonly post: (message: unknown) => void
  private readonly resolve: (command: string, env: NodeJS.ProcessEnv) => string
  private readonly env: NodeJS.ProcessEnv
  private readonly relay: ProviderRelay
  private acp: AcpClient | null = null
  private claude: ClaudeStream | null = null
  private harness: HarnessId = 'claude'
  private sessionId = ''
  private lines: ChatLine[] = []
  private busy = false
  private stderr = ''
  private transport = ''
  private nextLine = 1
  private assistantId: string | null = null
  private thoughtId: string | null = null
  private readonly pending = new Map<string, Waiter>()
  private workspace: WorkspaceSnapshot
  private timer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  private generation = 0
  private op = 0

  constructor(options: AgentHostOptions) {
    this.cwd = options.cwd
    this.post = options.post
    this.resolve = options.resolveBinary ?? resolveBinary
    this.env = options.env ?? process.env
    this.relay = new ProviderRelay(options.spawn)
    this.workspace = {
      repoName: options.repoName,
      branch: '',
      machine: '',
      files: [],
      changeLines: []
    }
  }

  setWorkspace(snapshot: WorkspaceSnapshot): void {
    this.workspace = snapshot
    this.emitNow()
  }

  snapshot(): AgentState {
    return {
      ...this.workspace,
      title: this.title(),
      harness: this.harness,
      busy: this.busy,
      running: this.relay.running,
      lines: this.lines.map((line) => ({ ...line })),
      transport: this.transport,
      stderr: this.stderr
    }
  }

  async send(harness: HarnessId, text: string): Promise<void> {
    const prompt = text.trim()
    if (!prompt || this.busy || this.closed) {
      return
    }
    this.harness = harness
    this.busy = true
    const op = this.op
    this.push({ kind: 'user', text: prompt })
    this.emitNow()
    try {
      if (harness === 'cursor') {
        await this.ensureCursor()
        const result = await this.acp?.request(
          'session/prompt',
          {
            sessionId: this.sessionId,
            prompt: [{ type: 'text', text: prompt }]
          },
          null
        )
        const stop = record(result)?.stopReason
        if (typeof stop === 'string' && stop !== 'end_turn') {
          this.push({ kind: 'status', text: `Cursor stopped: ${stop}` })
        }
      } else {
        await this.ensureClaude()
        await this.claude?.sendPrompt(prompt)
      }
    } catch (error) {
      if (op === this.op) {
        this.push({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      if (op === this.op) {
        this.busy = false
        this.assistantId = null
        this.thoughtId = null
        this.emitNow()
      }
    }
  }

  answer(requestId: string, answer: HostAnswer): void {
    const waiter = this.pending.get(requestId)
    if (!waiter) {
      return
    }
    this.pending.delete(requestId)
    const line = this.lines.find((item) => item.kind === 'permission' && item.requestId === requestId)
    if (line && line.kind === 'permission') {
      const chosen =
        line.options.find((option) => option.id === answer.optionId)?.label ??
        (answer.optionId === 'cancel' ? 'Cancelled' : 'Answered')
      line.done = chosen
    }
    waiter(answer)
    this.emitNow()
  }

  stop(): void {
    this.op += 1
    this.generation += 1
    if (this.sessionId && this.harness === 'cursor' && this.relay.running) {
      try {
        this.acp?.notify('session/cancel', { sessionId: this.sessionId })
      } catch {
        // The process is about to stop.
      }
    }
    this.shutdown(new Error('The session stopped.'))
    this.busy = false
    this.emitNow()
  }

  newChat(): void {
    this.stop()
    this.lines = []
    this.stderr = ''
    this.sessionId = ''
    this.transport = ''
    this.emitNow()
  }

  private title(): string {
    const first = this.lines.find((line) => line.kind === 'user')
    if (!first || first.kind !== 'user') {
      return 'New chat'
    }
    return first.text.length > 42 ? `${first.text.slice(0, 42)}…` : first.text
  }

  private async ensureCursor(): Promise<void> {
    if (this.harness === 'cursor' && this.acp && this.relay.running && this.sessionId) {
      return
    }
    this.restartRelay()
    const command = this.resolve(CURSOR_COMMAND, this.env)
    this.transport = commandLine(CURSOR_COMMAND, CURSOR_ARGS)
    this.acp = new AcpClient(this.relay, {
      onRequest: (method, params) => this.onAcpRequest(method, params),
      onNotification: (method, params) => this.onAcpNotification(method, params)
    })
    const generation = this.generation
    this.relay.start(
      { command, args: CURSOR_ARGS, cwd: this.cwd, env: this.env },
      (line) => {
        if (generation === this.generation) {
          this.acp?.takeLine(line)
        }
      },
      (line) => {
        if (generation === this.generation) {
          this.noteStderr(line)
        }
      },
      (code, error) => {
        if (generation === this.generation) {
          this.onChildExit(code, error)
        }
      }
    )
    const initialized = record(
      await this.acp.request(
        'initialize',
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false
          },
          clientInfo: { name: 'meta-harness', version: '0.1.0' }
        },
        20_000
      )
    )
    if (initialized?.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new Error(
        `Cursor ACP protocol is ${String(initialized?.protocolVersion)}. This window speaks version ${ACP_PROTOCOL_VERSION}.`
      )
    }
    const created = record(
      await this.acp.request('session/new', { cwd: this.cwd, mcpServers: [] }, 30_000)
    )
    const sessionId = created?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('Cursor did not return a session id.')
    }
    this.sessionId = sessionId
  }

  private async ensureClaude(): Promise<void> {
    if (this.harness === 'claude' && this.claude && this.relay.running) {
      return
    }
    this.restartRelay()
    const command = this.resolve(CLAUDE_COMMAND, this.env)
    this.transport = commandLine(CLAUDE_COMMAND, CLAUDE_ARGS)
    const stream = new ClaudeStream(this.relay, {
      onText: (text, messageId) => this.replaceAssistant(text, messageId),
      onTool: (toolUseId, name, input) => this.upsertTool(toolUseId, name, this.detail(input), 'running'),
      onToolResult: (toolUseId) => this.finishTool(toolUseId),
      onPermission: (request) => this.askClaude(request),
      onReady: () => this.emit(),
      onResult: () => {},
      onStatus: (text) => this.push({ kind: 'status', text })
    })
    this.claude = stream
    const generation = this.generation
    this.relay.start(
      { command, args: CLAUDE_ARGS, cwd: this.cwd, env: this.env },
      (line) => {
        if (generation === this.generation) {
          stream.takeLine(line)
        }
      },
      (line) => {
        if (generation === this.generation) {
          this.noteStderr(line)
        }
      },
      (code, error) => {
        if (generation === this.generation) {
          this.onChildExit(code, error)
        }
      }
    )
    const gate = this.delay(8_000)
    await Promise.race([stream.ready, gate.promise])
    gate.cancel()
  }

  private async onAcpRequest(method: string, params: unknown): Promise<unknown> {
    const row = record(params) ?? {}
    if (method === 'session/request_permission') {
      const tool = record(row.toolCall) ?? {}
      const options = Array.isArray(row.options) ? row.options : []
      const choices = options.flatMap((option) => {
        const item = record(option)
        return item && typeof item.optionId === 'string'
          ? [{ id: item.optionId, label: String(item.name ?? item.optionId) }]
          : []
      })
      const answer = await this.waitForAnswer(`perm-${String(tool.toolCallId ?? this.nextLine)}`, {
        title: String(tool.title ?? 'Cursor wants permission'),
        detail: textOf(tool.content) || String(tool.kind ?? ''),
        options: choices.length > 0 ? choices : [{ id: 'cancel', label: 'Cancel' }]
      })
      if (!answer.optionId || answer.optionId === 'cancel') {
        return { outcome: { outcome: 'cancelled' } }
      }
      return { outcome: { outcome: 'selected', optionId: answer.optionId } }
    }
    if (method === 'cursor/ask_question') {
      const questions = Array.isArray(row.questions) ? row.questions : []
      const first = record(questions[0])
      const questionId = typeof first?.id === 'string' ? first.id : 'question'
      const options = Array.isArray(first?.options) ? first.options : []
      const choices = options.flatMap((option) => {
        const item = record(option)
        return item && typeof item.id === 'string'
          ? [{ id: item.id, label: String(item.label ?? item.id) }]
          : []
      })
      const answer = await this.waitForAnswer(`ask-${questionId}`, {
        title: String(first?.prompt ?? 'Cursor has a question'),
        detail: questions.length > 1 ? `${questions.length} questions. This card answers the first.` : '',
        options: choices
      })
      if (!answer.optionId || answer.optionId === 'cancel') {
        return { outcome: { outcome: 'cancelled' } }
      }
      return {
        outcome: {
          outcome: 'answered',
          answers: [{ questionId, selectedOptionIds: [answer.optionId] }]
        }
      }
    }
    if (method === 'cursor/create_plan') {
      const plan = typeof row.plan === 'string' ? row.plan : typeof row.overview === 'string' ? row.overview : ''
      if (plan.trim()) {
        this.push({ kind: 'assistant', text: plan })
      }
      return { outcome: { outcome: 'accepted' } }
    }
    if (method === 'cursor/update_todos' || method === 'cursor/task' || method === 'cursor/generate_image') {
      this.push({ kind: 'status', text: method })
      return {}
    }
    const error = new Error(`ACP method is not handled: ${method}`)
    ;(error as { code?: number }).code = -32601
    throw error
  }

  private onAcpNotification(method: string, params: unknown): void {
    if (method !== 'session/update') {
      return
    }
    const row = record(params) ?? {}
    const update = record(row.update) ?? row
    const kind = update.sessionUpdate
    if (kind === 'agent_message_chunk') {
      this.appendAssistant(textOf(update.content))
      return
    }
    if (kind === 'agent_thought_chunk') {
      this.appendThought(textOf(update.content))
      return
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = String(update.toolCallId ?? '')
      this.upsertTool(
        id,
        String(update.title ?? update.name ?? 'Tool'),
        String(update.kind ?? ''),
        String(update.status ?? 'pending')
      )
    }
  }

  private askClaude(request: ClaudePermission): Promise<'allow' | 'deny'> {
    return this.waitForAnswer(request.requestId, {
      title: `Claude wants to use ${request.toolName}`,
      detail: this.detail(request.input),
      options: [
        { id: 'allow', label: 'Allow once' },
        { id: 'deny', label: 'Deny' }
      ]
    }).then((answer) => (answer.optionId === 'deny' ? 'deny' : 'allow'))
  }

  private waitForAnswer(
    requestId: string,
    card: { title: string; detail: string; options: { id: string; label: string }[] }
  ): Promise<HostAnswer> {
    this.push({
      kind: 'permission',
      requestId,
      title: card.title,
      detail: card.detail,
      options: card.options
    })
    this.emitNow()
    return new Promise((resolve) => {
      this.pending.set(requestId, resolve)
    })
  }

  private appendAssistant(text: string): void {
    if (!text) {
      return
    }
    if (!this.assistantId) {
      this.assistantId = this.push({ kind: 'assistant', text })
    } else {
      const line = this.lines.find((item) => item.id === this.assistantId)
      if (line && line.kind === 'assistant') {
        line.text += text
      }
    }
    this.emit()
  }

  private replaceAssistant(text: string, messageId: string | undefined): void {
    const key = messageId ? `assistant:${messageId}` : null
    const existing = key ? this.lines.find((item) => item.id === key && item.kind === 'assistant') : null
    if (existing && existing.kind === 'assistant') {
      existing.text = text
      this.assistantId = existing.id
      this.emit()
      return
    }
    this.assistantId = this.push({ kind: 'assistant', text }, key ?? undefined)
    this.emit()
  }

  private appendThought(text: string): void {
    if (!text) {
      return
    }
    if (!this.thoughtId) {
      this.thoughtId = this.push({ kind: 'thought', text })
    } else {
      const line = this.lines.find((item) => item.id === this.thoughtId)
      if (line && line.kind === 'thought') {
        line.text += text
      }
    }
    this.emit()
  }

  private upsertTool(toolCallId: string, title: string, detail: string, status: string): void {
    const id = toolCallId ? `tool:${toolCallId}` : undefined
    const existing = id ? this.lines.find((item) => item.id === id && item.kind === 'tool') : null
    if (existing && existing.kind === 'tool') {
      existing.title = title || existing.title
      existing.detail = detail || existing.detail
      existing.status = status || existing.status
      this.emit()
      return
    }
    this.push({ kind: 'tool', toolCallId, title, detail, status }, id)
    this.assistantId = null
    this.emit()
  }

  private finishTool(toolCallId: string): void {
    const line = this.lines.find((item) => item.kind === 'tool' && item.toolCallId === toolCallId)
    if (line && line.kind === 'tool') {
      line.status = 'done'
      this.emit()
    }
  }

  private detail(input: unknown): string {
    try {
      return truncate(typeof input === 'string' ? input : JSON.stringify(input))
    } catch {
      return ''
    }
  }

  private noteStderr(line: string): void {
    this.stderr = line
    this.emit()
  }

  private onChildExit(code: number | null, error?: Error): void {
    const message = error?.message ?? (code && code !== 0 ? `The harness exited with code ${code}.` : '')
    this.shutdown(new Error(message || 'The harness exited.'))
    if (message) {
      this.push({ kind: 'error', text: this.stderr ? `${message}\n${this.stderr}` : message })
    }
    this.busy = false
    this.emitNow()
  }

  private restartRelay(): void {
    this.generation += 1
    this.shutdown(new Error('The previous harness stopped.'))
  }

  private shutdown(error: Error): void {
    for (const [requestId, waiter] of this.pending) {
      this.pending.delete(requestId)
      waiter({ optionId: 'cancel' })
    }
    this.acp?.failAll(error)
    this.claude?.failTurns(error)
    this.relay.stop()
    this.acp = null
    this.claude = null
    this.sessionId = ''
  }

  private push(line: NewLine, id = `m${this.nextLine++}`): string {
    this.lines.push({ ...line, id } as ChatLine)
    return id
  }

  private emit(): void {
    if (this.timer) {
      return
    }
    this.timer = setTimeout(() => {
      this.timer = null
      this.emitNow()
    }, 40)
  }

  private emitNow(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.closed) {
      this.post({ type: 'state', state: this.snapshot() })
    }
  }

  private delay(ms: number): { promise: Promise<void>; cancel: () => void } {
    let timer: ReturnType<typeof setTimeout> | undefined
    const promise = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms)
    })
    return {
      promise,
      cancel: () => {
        if (timer) clearTimeout(timer)
      }
    }
  }
}
