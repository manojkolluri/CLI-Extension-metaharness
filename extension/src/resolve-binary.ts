import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'
import { homedir } from 'node:os'

/** PATH plus `~/.local/bin`, which is Orca's default Cursor install directory. */
export function resolveBinary(command: string, env: NodeJS.ProcessEnv = process.env): string {
  const dirs = [join(homedir(), '.local', 'bin'), ...(env.PATH ?? '').split(delimiter)].filter(
    (dir) => dir.length > 0
  )
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', ''] : ['']
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const candidate = join(dir, command + suffix)
      try {
        accessSync(candidate, constants.X_OK)
        return candidate
      } catch {
        // Try the next directory.
      }
    }
  }
  throw new Error(
    `${command} is not installed. Install it and confirm it is on PATH, then send the prompt again.`
  )
}
