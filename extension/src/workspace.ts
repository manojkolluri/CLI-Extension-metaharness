import { execFile } from 'node:child_process'
import * as vscode from 'vscode'
import type { WorkspaceSnapshot } from './types'

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd }, (_error, stdout) => {
      resolve(stdout ?? '')
    })
  })
}

const SKIP = new Set(['node_modules', 'out', 'dist'])

async function listFiles(root: vscode.Uri): Promise<string[]> {
  const found: string[] = []
  let top: [string, vscode.FileType][]
  try {
    top = await vscode.workspace.fs.readDirectory(root)
  } catch {
    return found
  }
  for (const [name, kind] of top) {
    if (name.startsWith('.') || SKIP.has(name)) {
      continue
    }
    if (kind === vscode.FileType.File) {
      found.push(name)
    } else if (kind === vscode.FileType.Directory) {
      found.push(`${name}/`)
      try {
        const children = await vscode.workspace.fs.readDirectory(vscode.Uri.joinPath(root, name))
        for (const [child, childKind] of children.slice(0, 8)) {
          if (child.startsWith('.') || SKIP.has(child)) {
            continue
          }
          found.push(`${name}/${child}${childKind === vscode.FileType.Directory ? '/' : ''}`)
        }
      } catch {
        // Skip a directory the window cannot read.
      }
    }
    if (found.length >= 40) {
      break
    }
  }
  return found
}

export async function readWorkspaceSnapshot(root: vscode.Uri, repoName: string): Promise<WorkspaceSnapshot> {
  const cwd = root.fsPath
  const [branch, status, files] = await Promise.all([
    git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(cwd, ['status', '--porcelain']),
    listFiles(root)
  ])
  return {
    repoName,
    branch: branch.trim() || 'no branch',
    machine: process.platform === 'darwin' ? 'This Mac' : process.platform,
    files,
    changeLines: status
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0)
  }
}
