/**
 * Launch lines copied from Orca's provider-relay catalog.
 * Cursor: `examples/orca-main/src/main/cursor/cursor-acp-launch-spec.ts`
 * Claude: stream-json flags the Claude Agent SDK owns
 * (`examples/orca-main/src/main/claude/structured/launch/claude-structured-launch-args.ts`).
 */
export const CURSOR_COMMAND = 'cursor-agent'
export const CURSOR_ARGS = ['--disable-auto-update', 'acp'] as const

export const CLAUDE_COMMAND = 'claude'
export const CLAUDE_ARGS = [
  '--print',
  '--verbose',
  '--output-format',
  'stream-json',
  '--input-format',
  'stream-json',
  '--permission-prompt-tool',
  'stdio'
] as const

export function commandLine(command: string, args: readonly string[]): string {
  return [command, ...args].join(' ')
}
