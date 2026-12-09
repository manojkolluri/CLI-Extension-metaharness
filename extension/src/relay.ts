import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { LineBuffer } from './line-buffer'

export type RelaySpawnSpec = {
  command: string
  args: readonly string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

/** The slice of a child process the relay uses. Tests can supply a fake. */
export type RelayChild = {
  stdin: { write(chunk: string): boolean; writable: boolean }
  stdout: EventEmitter
  stderr: EventEmitter
  pid?: number
  killed: boolean
  exitCode: number | null
  kill(signal?: NodeJS.Signals): boolean
  on(event: 'exit' | 'error', listener: (...args: unknown[]) => void): void
}

export type SpawnFn = (spec: RelaySpawnSpec) => RelayChild

function nodeSpawn(spec: RelaySpawnSpec): RelayChild {
  const child: ChildProcess = spawn(spec.command, [...spec.args], {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32'
  })
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  return child as RelayChild
}

/**
 * One exclusive stdio child, matching Orca's provider relay.
 * A second start while the child is alive throws `refused: chat-running`.
 */
export class ProviderRelay {
  private child: RelayChild | null = null
  private lines = new LineBuffer()
  private errors = new LineBuffer()

  constructor(private readonly spawnImpl: SpawnFn = nodeSpawn) {}

  get running(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed
  }

  get pid(): number | undefined {
    return this.child?.pid
  }

  start(
    spec: RelaySpawnSpec,
    onLine: (line: string) => void,
    onStderr: (line: string) => void,
    onExit: (code: number | null, error?: Error) => void
  ): void {
    if (this.running) {
      throw new Error('refused: chat-running')
    }
    this.lines = new LineBuffer()
    this.errors = new LineBuffer()
    const child = this.spawnImpl(spec)
    this.child = child
    child.stdout.on('data', (chunk: unknown) => {
      for (const line of this.lines.push(String(chunk))) {
        onLine(line)
      }
    })
    child.stderr.on('data', (chunk: unknown) => {
      for (const line of this.errors.push(String(chunk))) {
        onStderr(line)
      }
    })
    child.on('error', (error: unknown) => {
      onExit(null, error instanceof Error ? error : new Error(String(error)))
    })
    child.on('exit', (code: unknown) => {
      onExit(typeof code === 'number' ? code : null)
    })
  }

  write(value: unknown): void {
    if (!this.child?.stdin.writable) {
      throw new Error('relay is closed')
    }
    this.child.stdin.write(`${JSON.stringify(value)}\n`)
  }

  stop(): void {
    const child = this.child
    this.child = null
    if (!child || child.killed || child.exitCode !== null) {
      return
    }
    if (process.platform !== 'win32' && child.pid) {
      try {
        process.kill(-child.pid, 'SIGTERM')
        return
      } catch {
        // The child is not a process-group leader. Fall through to a direct kill.
      }
    }
    child.kill('SIGTERM')
  }
}
