# OpenCode Connect

OpenCode Connect **0.18.0** projects native OpenCode sessions, Linux host
operations and optional Chrome controls into ChatGPT over MCP.
It pins `@opencode/client` to **2.0.24**.

Run commands directly, delegate a task to OpenCode or Codex, and check the
result against the files, process or application that changed. You can resume
work after a disconnect using the original session and command identifiers.

An independent project for one trusted operator on a self-hosted machine.
OpenCode and OpenAI do not sponsor or endorse it.

## Getting started

**Already connected?** Give ChatGPT a project path, the outcome you want and
any limits. For a read-only first check, ask it to find the current branch,
inspect the working tree and summarize changes without editing anything.

**Setting up a host?** Use Node.js 24+, npm and a private OpenCode 2.0.24
runtime on Linux. Install from the repository root. Use a dedicated checkout
if a running development console depends on the installed packages.

```sh
npm ci --include=dev
npm run check:all
npm run test:all
npm run operator:benchmark
npm run build
npm run verify:integration
```

For local development, `npm run dev` starts the connector. The default
addresses are `http://127.0.0.1:8788/health` and `http://127.0.0.1:8788/mcp`.
Keep both private. For ChatGPT access, configure a separate authenticated
HTTPS ingress for `/mcp`. See the [transport requirements](docs/mcp-contract.md)
and [trust boundary](SECURITY.md). A working health endpoint alone does not
establish authenticated ChatGPT access.

Configure providers, models and permission rules in OpenCode. To use Codex,
load the bundled [Codex plugin](packages/codex-plugin/README.md) in OpenCode
and configure Codex on the host. For Chrome, follow the [browser setup](docs/browser-capability.md).
Both capabilities depend on the host's own configuration.

## Choose a tool

The server exposes 72 core tools and 23 optional browser tools. Most tasks
start with one of the following operations. Discover the rest as needed.

| Task | Start with | Check before moving on |
| --- | --- | --- |
| Read a project | `file.list`, `file.find`, `file.read` | Confirm the working directory and path. Use `command.run` for content searches. |
| Review a change | `git.status`, `git.diff` | Check unrelated files and the full patch. |
| Run a check | `command.run` | Check exit status and read until `drained`. |
| Use an interactive process | `terminal.start`, `terminal.input` | Keep the terminal kind and handle. Inspect output before sending more input. |
| Delegate work | `opencode.create` | Save the runtime and session ID, plus the prompt ID for OpenCode. |
| Use a browser | `browser.tabs`, `browser.attach`, `browser.snapshot` | Verify the target, the saved change and any neighboring values that must stay unchanged. Release the lease with `browser.detach`. |
| Diagnose a connection | `connector.readiness` | Check `opencode.runtime` for worker capabilities or `browser.status` for Chrome. |

A short command can finish in one call. For example, pass this to `command.run`.

```json
{"cwd":"/absolute/project","command":"npm run check","waitMs":10000}
```

`waitMs` limits observation. `timeoutMs` limits the process itself. If the
response includes `nextCall`, use its exact arguments to continue reading.
An exited process may still have unread output. If a write or command start
loses its response, check existing state before trying again.

## Recover a worker

| What you know | Next operation |
| --- | --- |
| The start response was lost | `opencode.recovery` lists active and recent OpenCode workers. Use `runtime: "codex"` for locally supervised Codex workers. If unsure, check both. |
| The Codex plugin restarted | `opencode.sessions` with `runtime: "codex"` lists stored conversations. Match the project and message history before continuing. |
| You know the session | `opencode.activity` shows current work and pending decisions. |
| You need the worker to finish | `opencode.wait` returns when the turn ends, needs input or reaches the wait limit. |
| You need the answer | `opencode.result` returns status and text. Finish selection before interpreting the outcome, then verify the actual deliverable. |

OpenCode can identify a specific prompt by `messageId`. Codex uses the current
turn. A recovered Codex turn can have a verified outcome and no answer.
When the previous mode is unknown, supply an explicit mode to continue.
`opencode.codexQuota` reports Codex limits. `opencode.usage` reports OpenCode
token activity.

## Operation and maintenance

ChatGPT carries the task and its authorization. The connector works with host
files, processes, Git and Chrome. OpenCode manages worker sessions and routes
Codex calls through the `codex-sessions` plugin. Workers can share a filesystem
and user account. Select sandbox and permission settings accordingly.

- Review [architecture](docs/architecture.md) and [MCP contracts](docs/mcp-contract.md) for ownership, permissions, pagination and recovery.
- Follow the [release runbook](docs/release-cutover.md) to prepare, activate or roll back a build. Record the connector and loaded plugin separately. Reloading the plugin can stop active Codex workers.
- Check the [catalog migration](docs/catalog-migration.md) before updating clients or saved workflows. Refresh a stale ChatGPT connection after deployment.
- Use [operator acceptance](docs/operator-acceptance.md) for end-to-end checks. The local benchmark measures an in-memory fixture.
- Use `npm run operator:introspect` to summarize existing [local traffic captures](docs/operator-introspection.md) without changing inspection settings.
- See the [repository guide](AGENTS.md) for source ownership and development checks.
