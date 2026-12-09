import type { ProviderRelay } from './relay'

export type JsonRpcMessage = {
  jsonrpc?: string
  id?: number | string
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string }
}

type Pending = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

export type AcpHandlers = {
  onRequest: (method: string, params: unknown) => Promise<unknown>
  onNotification: (method: string, params: unknown) => void
}

/**
 * Newline JSON-RPC for the Agent Client Protocol.
 * Orca uses this on the Cursor provider relay (`cursor-agent acp`).
 */
export class AcpClient {
  private nextId = 1
  private readonly pending = new Map<number | string, Pending>()

  constructor(
    private readonly relay: Pick<ProviderRelay, 'write'>,
    private readonly handlers: AcpHandlers
  ) {}

  request(method: string, params: unknown, timeoutMs: number | null): Promise<unknown> {
    const id = this.nextId++
    const message: JsonRpcMessage = { jsonrpc: '2.0', id, method, params }
    return new Promise((resolve, reject) => {
      const pending: Pending = { resolve, reject }
      if (timeoutMs !== null) {
        pending.timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new Error(`${method} timed out`))
        }, timeoutMs)
      }
      this.pending.set(id, pending)
      try {
        this.relay.write(message)
      } catch (error) {
        clearTimeout(pending.timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  notify(method: string, params: unknown): void {
    this.relay.write({ jsonrpc: '2.0', method, params })
  }

  takeLine(line: string): void {
    let message: JsonRpcMessage
    try {
      message = JSON.parse(line) as JsonRpcMessage
    } catch {
      return
    }
    if (message.method && message.id !== undefined) {
      void this.answer(message)
      return
    }
    if (message.id !== undefined && (message.result !== undefined || message.error)) {
      this.settle(message)
      return
    }
    if (message.method) {
      this.handlers.onNotification(message.method, message.params ?? {})
    }
  }

  failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.pending.delete(id)
    }
  }

  private settle(message: JsonRpcMessage): void {
    const id = message.id
    if (id === undefined) {
      return
    }
    const pending = this.pending.get(id)
    if (!pending) {
      return
    }
    clearTimeout(pending.timer)
    this.pending.delete(id)
    if (message.error) {
      pending.reject(new Error(message.error.message || 'ACP request failed'))
      return
    }
    pending.resolve(message.result)
  }

  private async answer(message: JsonRpcMessage): Promise<void> {
    const method = message.method ?? ''
    try {
      const result = await this.handlers.onRequest(method, message.params ?? {})
      this.relay.write({ jsonrpc: '2.0', id: message.id, result })
    } catch (error) {
      const coded = error as { code?: number; message?: string }
      this.relay.write({
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: typeof coded.code === 'number' ? coded.code : -32603,
          message: error instanceof Error ? error.message : String(error)
        }
      })
    }
  }
}
