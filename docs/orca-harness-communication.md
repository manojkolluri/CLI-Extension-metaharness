# Orca harness communication

| Item | Value |
| --- | --- |
| Document type | Description and design |
| Source product | Orca 1.4.214 |
| Source tree | `examples/orca-main` |
| Upstream | https://github.com/stablyai/orca |
| Language | Simplified Technical English, about 80 percent of ASD-STE100 |

This document uses short sentences, the active voice, and one name for each idea. Technical names stay as they appear in the source. Compliance is about 80 percent of ASD-STE100. A full approved-word check is outside this task.

## 1. Purpose

This document explains how the Orca desktop application is built. It explains how that application talks to many agent harnesses. It then specifies a smaller product that gives the same user experience.

Use this document to design the meta-harness in this repository. Do not use it as a line-by-line port of Orca.

## 2. Scope

The study covers the desktop application, the backend that owns harness processes, the two ways Orca talks to a harness, remote hosts, and worker orchestration.

The study does not cover plugin internals, the editor, billing, or the full mobile user interface.

## 3. Definitions

| Term | Meaning in this document |
| --- | --- |
| Harness | A command-line agent program. Examples: Claude Code, Codex, Cursor CLI, Grok, Copilot. |
| Desktop application | The Orca window. The user sees workspaces, panes, and prompts here. |
| Backend | The long-lived process that starts harnesses and keeps their sessions. Orca calls the headless form `orcad`. |
| Session | One running conversation with one harness. |
| Workspace | One working folder. Orca stores this as a worktree. |
| Pane | One visible surface for one session. A pane can show a terminal or a chat. |
| Coordinator | The harness that splits a task and starts workers. |
| Worker | A harness that does one assigned task and returns a result. |
| Runtime RPC | The request channel between a client and the backend. RPC means remote procedure call. |
| PTY | A pseudo-terminal. The harness believes it has a real terminal. |
| Provider relay | A backend channel that starts a harness on standard-input and standard-output pipes. The backend reads line-delimited JSON. |
| ACP | Agent Client Protocol. A stdio session protocol that many harnesses speak. |
| Journal | The stored record of a native chat session. |

Use these names in later text. Do not replace them with synonyms.

## 4. What the user experiences

The user opens one desktop application. The user selects a workspace. The user starts one or more harnesses in that workspace.

Each harness has its own pane. The user can show the raw terminal, or a structured chat, for the same conversation. The user types a prompt in the pane. The harness continues when the window is in the background.

The user can give a large task to one harness. That harness becomes the coordinator. The coordinator starts worker harnesses. Each worker can use a different harness and a different workspace. The coordinator reads the worker results and reports them in the coordinator pane.

The same backend serves the desktop window, the `orca` command-line tool, and a paired phone. The backend owns the harness processes. The window is a client of that backend.

## 5. How Orca is made

### 5.1 Stack

| Layer | Choice | Evidence |
| --- | --- | --- |
| Language runtime | Node.js 24 | `package.json` `engines`, `docs/development.md` |
| Package manager | pnpm 12.18.0 | `package.json` `packageManager` |
| Desktop shell | Electron 45.6.1 | `package.json` `devDependencies` |
| User interface | React 19.2 and Tailwind 4 | `package.json` |
| Bundler | electron-vite 6 and Vite 8 | `electron.vite.config.ts` |
| Packager | electron-builder 26.15.3 | `config/electron-builder.config.cjs` |
| Terminal library | node-pty 1.1 and xterm | `package.json` |
| Native helpers | Rust, Swift, and C++ addons | `native/` |
| Contracts | TypeScript types and Zod schemas | `src/shared/` |

The command-line tool and the headless backend share this source tree. The phone application lives in `mobile/` and uses the same runtime RPC.

### 5.2 Source layout

| Path | Responsibility |
| --- | --- |
| `src/main` | Desktop main process, backend, daemon, harness adapters, orchestration |
| `src/preload` | The only bridge from the window to the main process |
| `src/renderer` | React user interface |
| `src/cli` | The `orca` command-line tool |
| `src/shared` | Types and protocols used by every process |
| `src/packages` | Small libraries. `@orca/process-host` controls child processes |
| `src/wsl-guest` | Code that runs inside Windows Subsystem for Linux |
| `native/` | Terminal host and platform helpers |
| `cloud/` | Relay and other network services. The desktop package leaves this directory out |

### 5.3 Build order

1. Install dependencies with pnpm.
2. Build workspace packages (`build:packages`).
3. Build native modules for the Electron runtime.
4. Build the desktop bundles with electron-vite. Output goes to `out/main`, `out/preload`, and `out/renderer`.
5. Build the command-line tool to `out/cli`.
6. Build the headless backend with `build:orcad` when a remote host needs it.
7. Package the desktop application with electron-builder.

`pnpm dev` performs the development form of steps 2 and 3, then starts electron-vite.

## 6. Process model

Orca splits the product into clients and one backend.

| Process | Role |
| --- | --- |
| Renderer | Draws the window. Sends runtime calls. The backend starts harnesses. |
| Preload | Exposes a small API with `contextBridge`. |
| Electron main | Owns the window. Forwards runtime calls when the backend is a child process. |
| Backend | Runs `startBackendCore` in `src/main/backend/core-runtime.ts`. Owns sessions, the daemon, and runtime RPC. |
| Daemon | Owns PTY sessions and provider-relay child processes. |
| `orcad` | The same backend without Electron. Entry: `src/main/orcad/main.ts`. |

`ORCA_DESKTOP_CORE_OWNER` selects the owner of the backend. The owner is the Electron main process or a backend child process. The preload API stays the same in both cases. The supervisor is `src/main/backend-desktop/backend-supervisor.ts`.

Clients connect to the backend in two ways:

- The desktop window uses Electron IPC. The channel name is `runtime:call`.
- The command-line tool, a second desktop, and the phone use a WebSocket.

Both paths enter the same runtime service. The protocol version is `RUNTIME_PROTOCOL_VERSION = 3` in `src/shared/remote-runtime/protocol/protocol-version.ts`. A client and a server can differ by application version. They must speak a compatible protocol. The minimum compatible client version and server version are 2.

Each request has an id, an authentication token, a method name, and parameters. The shape lives in `src/main/runtime/rpc/core.ts`.

```
Window -> preload -> runtime:call -> backend
Command-line tool -> WebSocket -> backend
Phone -> WebSocket -> backend
Backend -> daemon socket -> PTY or provider relay -> harness
```

## 7. How the backend talks to harnesses

Orca supports any harness that runs in a terminal. It also has a structured path for harnesses that speak a known protocol.

The terminal catalog is the `TuiAgent` union in `src/shared/agent-launch/catalog/tui-agent.ts`. The catalog includes claude, codex, cursor, copilot, grok, opencode, muse, dsh, and many others. A new terminal harness needs a new union member and a config row in `tui-agent-config.ts`. The config supplies the detect command, the start command, and the prompt method.

The structured catalog is `STRUCTURED_AGENT_RUNTIME_REGISTRATIONS` in `src/main/runtime/agent-session/installation/structured-agent-runtime-registrations.ts`. Three families are registered there:

| Family | Harnesses | Wire format |
| --- | --- | --- |
| Codex adapter | codex | JSON-RPC to the Codex app server |
| Claude adapter | claude | Newline JSON `control_request` messages |
| Pi adapter | pi | Pi RPC |
| ACP adapter | One adapter for each `AcpLaunchSpec` | Agent Client Protocol on standard I/O |

The ACP launch specs in `src/main/acp/launch/acp-launch-registry.ts` include grok, opencode, omp, antigravity, copilot, kimi, cursor, hermes, kiro, goose, auggie, kilo, mimo-code, gemini, droid, qwen-code, cline, devin, codebuddy, dsh, and qoder-cn.

A harness can appear in both catalogs. The user setting selects the surface. Terminal mode and native chat mode each have a separate transport and a separate event stream.

### 7.1 Terminal mode

1. The client calls terminal create on the runtime.
2. The runtime asks the daemon to start a PTY in the workspace directory.
3. The daemon starts the harness with the catalog command.
4. The daemon injects the first prompt by arguments, by standard input, or by a flag. The catalog field is `promptInjectionMode`.
5. Output bytes go to the pane through terminal stream frames.
6. The harness also sends status through agent hooks.

The terminal stream frame format is in `src/shared/terminal/stream/terminal-stream-protocol.ts`. Opcodes include output, snapshot, resize, input, and subscribe.

Agent hooks are a second channel. The harness, or a small hook script, posts events to `AgentHookServer`. The envelope type is `AgentHookRelayEnvelope` in `src/shared/agent-hook-listener/transport/agent-hook-relay.ts`. The envelope carries the harness name, the pane key, the provider session, and tool identity. Hook sources include claude, codex, cursor, copilot, opencode, grok, and the other names in `AGENT_HOOK_SOURCES`.

The PTY shows the text. The hooks tell the desktop application what the harness is doing. Examples: a turn started, a tool is running, the harness needs a decision.

### 7.2 Native chat mode

1. The client calls `agentSession.create`.
2. `StructuredAgentSessionHost` selects the adapter for that harness.
3. The adapter builds a `ProviderRelaySpawnSpec`.
4. `ProviderRelayChannel` asks the daemon to start the harness with pipes.
5. The daemon writes JSON lines to the harness and reads JSON lines from the harness.
6. The adapter turns those lines into journal events.
7. The client calls `agentSession.subscribe` and receives `AgentSessionSubscribeEvent` batches.

The spawn specification is in `src/main/daemon/protocol/daemon-provider-relay-protocol.ts`. Required fields are `command`, `args`, `cwd`, `env`, and `ownerExecutable`. The field `exclusive: true` means one live relay for that chat. The daemon refuses a second start with `refused: 'chat-running'`. The chat key is the session id.

Provider relay protocol version 63 is the base. Later versions add keep, acknowledgements, a tool-relay front, flow control, and typed dialogs. A newer desktop application can drive an older daemon when the hello handshake agrees on the shared capability set.

ACP start is a normal provider-relay start plus an ACP session. `AcpLaunchSpec` names the command and the arguments. Example: Grok starts as `grok agent stdio`. OpenCode starts as `opencode acp`. The connection type is `AcpAgentConnection`. The session runtime is `AcpSessionRuntime`.

Codex uses `codex-app-server-relay.ts`. Claude uses newline JSON with `type: 'control_request'`. Those two adapters sit beside the ACP registry.

### 7.3 Comparison

| Topic | Terminal mode | Native chat mode |
| --- | --- | --- |
| User surface | Terminal pane | Chat timeline |
| Process owner | Daemon PTY | Daemon provider relay |
| Bytes | Terminal bytes | JSON lines |
| Status | Agent hooks | Adapter events in the journal |
| Prompt | Paste, arguments, or a flag | `agentSession.send` |
| History | Terminal scrollback and hook transcripts | Journal rows and `agentSession.history` |
| Decision prompts | Often inside the terminal | Adapter approval methods |

### 7.4 Session life cycle

The life cycle is the same for every harness. The adapter changes only the wire format.

1. **Start.** Resolve the command, the directory, the environment, and the account. The daemon starts the process.
2. **Prompt.** Send the user text by the method for that mode.
3. **Stream.** Forward output or journal events to each subscribed client.
4. **Decision.** When the harness asks for permission, show the request in the pane and return the answer on the same wire.
5. **Tools.** Record each tool call against the session.
6. **Resume.** Store provider session metadata. A later start uses `getAgentResumeArgv` or the structured resume parameters.
7. **Stop.** The daemon stops the process. The layout releases the pane. A keep policy can leave a relay in place for a later attach.

## 8. Many harnesses at one time

The backend can run many harnesses. Isolation is by workspace, pane, and session.

| Rule | Behavior |
| --- | --- |
| Workspace | Each workspace has its own directory, tabs, and terminal host. |
| Pane | Each pane has a `paneKey` and a `tabId`. Many panes can be active in one workspace. |
| Native chat | Each chat key has at most one live provider relay. |
| Parking | The window can hide a terminal pane. The daemon keeps the PTY. |
| Claims | The daemon records which client owns an agent session. |
| Remote host | A remote machine runs its own `orcad` and its own daemon. |

The layout owner stores tabs, groups, and splits. Tab types are in `src/shared/workspace-layout/tab-groups/tab-types.ts`. The layout model is in `src/shared/workspace-layout/workspace-layout-model.ts`. A tab points at a terminal, a file, or an agent session. The backend owns the process. The tab stores the reference.

## 9. Remote machines and the phone

The desktop application can show a session that runs on another machine.

1. The desktop application connects with SSH or the Windows Subsystem for Linux transport.
2. `deployOrcad` in `src/main/managed-server/install/orcad-remote-deploy.ts` copies a versioned backend to the remote home directory.
3. The remote `orcad` starts and listens.
4. The desktop application sends runtime RPC and terminal frames to that backend.
5. The window still draws the panes.

The phone uses the same RPC methods on a WebSocket. Pairing issues a device credential. Optional end-to-end encryption uses the v2 device-key capabilities in the protocol module. A relay in `cloud/` lets the phone reach the backend from another network.

The command-line tool uses this same RPC. An agent inside a harness can call `orca` to start a workspace, a worker, or a browser action. The skill stub is `skills/orchestration/SKILL.md`. The tool resolves one `orca` executable for the session and keeps that executable.

## 10. Coordinator and workers

Orchestration is a runtime service. The service starts a normal harness and stores the parent link.

Important RPC methods:

| Method | Use |
| --- | --- |
| `orchestration.dispatch` | Assign work from a coordinator |
| `orchestration.workerStart` | Start a worker harness |
| `orchestration.workerRead` | Read worker status |
| `orchestration.workerTranscript` | Read worker output |

`WorkerStartParams` is in `src/shared/rpc-contract/orchestration/orchestration-worker-start-params.ts`. The caller must send `from`. The caller must send `task` or `spec`, and must not send both. Optional fields select `agent`, `model`, `worktree`, `terminal`, `timeoutMs`, and a parent link for a remote coordinator.

The command-line handler is `src/cli/orchestration/workers/worker-launch-handler.ts`. It calls `orchestration.workerStart`.

A worker can be a terminal session or a native chat session. `chatLineage: true` keeps the new worker in the chat lineage of the coordinator. A remote coordinator can pass `crossStoreParent` so the worker on this machine has a parent on the other machine.

The coordinator loop is:

1. The user gives a task to the coordinator harness.
2. The coordinator calls the Orca command-line tool.
3. The backend starts a worker with the requested harness and workspace.
4. The worker runs until it finishes, fails, or reaches `timeoutMs`.
5. The coordinator calls the read methods.
6. The coordinator writes the result into its own session.

Dispatch authority ties each worker to the parent terminal or chat. Settings can auto-release workers and can require coordinator approval.

## 11. A similar experience

Build a smaller desktop application with the same user-visible behavior. Keep the process boundary that makes the behavior safe.

### 11.1 What the user can do

The user can do all of the following:

1. Open one window.
2. Add a workspace by choosing a folder.
3. Start a harness from a fixed catalog. The first catalog is Claude Code, Codex, Cursor CLI, and one ACP harness.
4. See each harness in its own pane.
5. Send a prompt to the focused pane.
6. Watch output while other harnesses keep running.
7. Switch a supported harness between terminal mode and chat mode.
8. Ask the focused harness to start workers. Workers appear as new panes.
9. Close the window and open it later. Running sessions attach again.
10. Use a command-line tool that calls the same backend methods.

### 11.2 Parts to build

Build the parts in this order. Each part is usable before the next part exists.

| Order | Part | Minimum behavior |
| --- | --- | --- |
| 1 | Shared contracts | Types for Workspace, Session, Pane, Prompt, OutputChunk, and WorkerStart |
| 2 | Backend | One process that accepts runtime calls and owns child processes |
| 3 | Daemon | Start, write, read, resize, and stop a PTY. One socket. One authentication token |
| 4 | Desktop shell | Electron main, preload, and renderer. The renderer cannot start a process |
| 5 | Terminal panes | One xterm pane for each session. Bytes flow through the backend |
| 6 | Harness catalog | Detect command, start command, and prompt method for each harness |
| 7 | Hooks | A small HTTP endpoint. Map hook posts to session status |
| 8 | Provider relay | Start a harness on pipes. Read and write JSON lines. One live relay for each chat |
| 9 | One structured adapter | ACP for one harness, or the Codex JSON-RPC adapter |
| 10 | Journal | Store chat events. Support subscribe and history |
| 11 | Orchestration | `workerStart`, `workerRead`, and `workerTranscript` |
| 12 | Command-line tool | A thin client of the same RPC |
| 13 | Attach after restart | The daemon keeps sessions. The window subscribes again |

Wait on these Orca parts until a user need is real: phone pairing, the cloud relay, SSH deploy, Rust terminal host, plugins, skill cloud sync, and the Monaco editor.

### 11.3 Backend contracts

The backend must provide these methods before the product matches the Orca experience.

| Method | Result |
| --- | --- |
| `workspace.list` | The known workspaces |
| `session.create` | A new session for a harness in a workspace |
| `session.send` | The prompt is delivered |
| `session.subscribe` | A stream of output or journal events |
| `session.stop` | The harness process stops |
| `session.resume` | A stopped session continues with the saved provider id |
| `worker.start` | A worker session starts and links to a parent |
| `worker.read` | Status and the latest result text |

Terminal subscribe events carry bytes. Chat subscribe events carry typed records: user text, assistant text, tool call, tool result, approval request, and turn end.

Approval request is mandatory on the chat path. The backend holds the harness read until the client sends an approval response.

### 11.4 Catalog record

Store one record for each harness. Use the same fields for every harness.

| Field | Meaning |
| --- | --- |
| `id` | Stable name, such as `codex` |
| `detect` | Command that proves the harness is installed |
| `terminalCommand` | Arguments for PTY mode |
| `promptMode` | `argv`, `stdin`, or `flag` |
| `chatCommand` | Arguments for provider-relay mode. Empty when chat mode is absent |
| `wire` | `pty`, `acp`, `codex-jsonrpc`, or `claude-control` |
| `resume` | How to continue a saved provider session |

Add a harness by adding a record. Do not add a new window type.

### 11.5 Message path for a prompt

1. The user submits text in a pane.
2. The renderer calls `session.send` through the preload bridge.
3. The backend loads the session and checks the owner token.
4. In terminal mode, the daemon writes the text to the PTY.
5. In chat mode, the adapter writes one protocol message to the provider relay.
6. The harness produces output.
7. The backend emits subscribe events to every client of that session.
8. The renderer appends the events to the focused pane and to any other open view of that session.

The command-line tool uses steps 3 through 7. It calls the backend on the WebSocket.

### 11.6 Message path for a worker

1. The coordinator harness runs the meta-harness command-line tool with a task, a parent id, and a harness id.
2. The tool calls `worker.start` with the coordinator token as `from`.
3. The backend creates a workspace when the request asks for a new folder.
4. The backend creates a session with the catalog record for that harness.
5. The backend stores the parent link.
6. The worker prompt is the task text.
7. The coordinator calls `worker.read` until the worker reaches a terminal state.
8. The coordinator writes a summary into its own session.

Reject `worker.start` when `from` is missing. Reject it when the parent session is unknown.

### 11.7 Security rules

1. The renderer must not receive a shell. It receives session methods only.
2. Every client presents a token. The backend rejects an unknown token.
3. A session has one writer for prompts. Many clients may subscribe.
4. The daemon accepts connections only from the local backend, with the daemon token.
5. Put harness credentials in the harness home directory. Do not copy them into the window.
6. Record the command, the directory, and the session id for each start. Omit secret environment values from logs.

## 12. Source index

| Topic | Path under `examples/orca-main` |
| --- | --- |
| Backend entry | `src/main/backend/core-runtime.ts` |
| Headless backend | `src/main/orcad/main.ts` |
| Desktop backend supervisor | `src/main/backend-desktop/backend-supervisor.ts` |
| Runtime protocol version | `src/shared/remote-runtime/protocol/protocol-version.ts` |
| RPC request shape | `src/main/runtime/rpc/core.ts` |
| Terminal harness catalog | `src/shared/agent-launch/catalog/tui-agent.ts` |
| Terminal harness config | `src/shared/agent-launch/catalog/tui-agent-config.ts` |
| Structured registration | `src/main/runtime/agent-session/installation/structured-agent-runtime-registrations.ts` |
| ACP launch specs | `src/main/acp/launch/acp-launch-registry.ts` |
| Provider relay | `src/main/daemon/protocol/daemon-provider-relay-protocol.ts` |
| Provider relay channel | `src/main/provider-relay/provider-relay-channel.ts` |
| Codex relay | `src/main/codex/app-server/codex-app-server-relay.ts` |
| Agent hooks | `src/shared/agent-hook-listener/transport/agent-hook-relay.ts` |
| Terminal frames | `src/shared/terminal/stream/terminal-stream-protocol.ts` |
| Worker start parameters | `src/shared/rpc-contract/orchestration/orchestration-worker-start-params.ts` |
| Worker command | `src/cli/orchestration/workers/worker-launch-handler.ts` |
| Remote deploy | `src/main/managed-server/install/orcad-remote-deploy.ts` |
| Worktree type | `src/shared/worktree/types.ts` |
| Tab type | `src/shared/workspace-layout/tab-groups/tab-types.ts` |

## 13. Limits

This document describes Orca 1.4.214 as it exists in `examples/orca-main`. Later upstream commits can move files. Protocol numbers in Section 6 and Section 7.2 are from that tree.

The similar experience in Section 11 is a design. Implementation of that section is later work.
