import * as vscode from 'vscode'
import { AgentHost } from './host'
import { agentPanelHtml } from './panel-html'
import type { HarnessId, HostAnswer } from './types'
import { readWorkspaceSnapshot } from './workspace'

function isHarness(value: unknown): value is HarnessId {
  return value === 'claude' || value === 'cursor'
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('metaHarness.open', () => {
      void openAgent(context)
    })
  )
}

export function deactivate(): void {}

async function openAgent(context: vscode.ExtensionContext): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]
  if (!folder) {
    void vscode.window.showErrorMessage('Open a folder first. The agent runs in that folder.')
    return
  }

  const panel = vscode.window.createWebviewPanel('metaHarness.agent', 'New chat', vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]
  })
  const host = new AgentHost({
    cwd: folder.uri.fsPath,
    repoName: folder.name,
    post: (message) => {
      void panel.webview.postMessage(message)
      const row = message as { state?: { title?: string } }
      if (row.state?.title) {
        panel.title = row.state.title
      }
    }
  })

  panel.webview.html = agentPanelHtml(panel.webview, context.extensionUri)
  panel.webview.onDidReceiveMessage(async (message: { type?: string; text?: string; harness?: string; requestId?: string; optionId?: string; path?: string }) => {
    if (message.type === 'ready') {
      host.setWorkspace(await readWorkspaceSnapshot(folder.uri, folder.name))
      return
    }
    if (message.type === 'send' && isHarness(message.harness)) {
      await host.send(message.harness, message.text ?? '')
      host.setWorkspace(await readWorkspaceSnapshot(folder.uri, folder.name))
      return
    }
    if (message.type === 'answer' && message.requestId) {
      const answer: HostAnswer = { optionId: message.optionId }
      host.answer(message.requestId, answer)
      return
    }
    if (message.type === 'stop') {
      host.stop()
      return
    }
    if (message.type === 'new') {
      host.newChat()
      return
    }
    if (message.type === 'open' && message.path) {
      const target = vscode.Uri.joinPath(folder.uri, message.path.replace(/\/$/, ''))
      try {
        const document = await vscode.workspace.openTextDocument(target)
        await vscode.window.showTextDocument(document, vscode.ViewColumn.Beside)
      } catch {
        void vscode.window.showWarningMessage(`Cannot open ${message.path}`)
      }
    }
  })
  panel.onDidDispose(() => host.stop())
  host.setWorkspace(await readWorkspaceSnapshot(folder.uri, folder.name))
}
