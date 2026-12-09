/** Splits a stdio byte stream into complete lines. Partial lines stay buffered. */
export class LineBuffer {
  private pending = ''

  push(chunk: string): string[] {
    this.pending += chunk
    const lines: string[] = []
    let newline = this.pending.indexOf('\n')
    while (newline >= 0) {
      const line = this.pending.slice(0, newline).replace(/\r$/, '')
      this.pending = this.pending.slice(newline + 1)
      if (line.trim().length > 0) {
        lines.push(line)
      }
      newline = this.pending.indexOf('\n')
    }
    return lines
  }
}
