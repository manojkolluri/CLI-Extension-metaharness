export type HarnessId = 'claude' | 'cursor'

export type ChatOption = { id: string; label: string }

export type ChatLine =
  | { id: string; kind: 'user'; text: string }
  | { id: string; kind: 'assistant'; text: string }
  | { id: string; kind: 'thought'; text: string }
  | { id: string; kind: 'tool'; toolCallId: string; title: string; detail: string; status: string }
  | {
      id: string
      kind: 'permission'
      requestId: string
      title: string
      detail: string
      options: ChatOption[]
      done?: string
    }
  | { id: string; kind: 'status'; text: string }
  | { id: string; kind: 'error'; text: string }

export type WorkspaceSnapshot = {
  repoName: string
  branch: string
  machine: string
  files: string[]
  changeLines: string[]
}

export type AgentState = WorkspaceSnapshot & {
  title: string
  harness: HarnessId
  busy: boolean
  running: boolean
  lines: ChatLine[]
  transport: string
  stderr: string
}

export type HostAnswer = {
  optionId?: string
  answers?: { questionId: string; optionId: string }[]
}
