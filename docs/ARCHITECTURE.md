# Architecture

```
 you ──/queue (Claude Code CLI / VS Code / Cursor)──► UserPromptSubmit hook ─┐
 you ──cq add (any terminal)─────────────────────────────────────────────────┤
 you ──dashboard (127.0.0.1)─────────────────────────────────────────────────┤
                                                                             ▼
 Claude Code hooks (interactive sessions) ──session state──►  ~/.claude-queue/queue.db (SQLite, WAL)
                                                                             ▲   │ claim (BEGIN IMMEDIATE + lease)
                                                                             │   ▼
                                                      worker (one process) ──► claude -p --output-format stream-json
                                                         │  heartbeat/lease       (fresh session per task; --resume to continue)
                                                         └─ git snapshots, cq-report parsing, project checks, notifications
```

## Components

| Path | Role |
|---|---|
| `src/db.ts` | SQLite schema, WAL, `busy_timeout`, `tx()` = `BEGIN IMMEDIATE` with busy retry |
| `src/state.ts` | Status list and the full transition table |
| `src/store.ts` | Tasks, dependencies (cycle check), ordering, guarded transitions, claiming, leases, recovery |
| `src/sessions.ts` | Maps hook events to interactive session state; `busyProjects()` |
| `src/worker.ts` | Scheduling loop, runs tasks, classifies results, verification, retries, notifications |
| `src/provider.ts` | `ClaudeCliProvider`: spawns `claude` with no shell; prompt on stdin; parses stream-json; kills the process group on cancel or timeout |
| `src/report.ts` | System-prompt rules, prompt building, `cq-report` parser |
| `src/verify.ts` | Git snapshots and changed files, scope checks, project check detection and running |
| `src/hook.ts` | Hook entry point: session tracking, `/queue` interception, optional same-session handoff |
| `src/hooks-install.ts` | Safe merge into and removal from `~/.claude/settings.json` |
| `src/commands.ts` / `src/cli.ts` / `src/args.ts` | `cq` commands, shared by the CLI, the `/queue` hook and the skill |
| `src/dashboard/server.ts` + `static/` | Localhost API with Server-Sent Events, and the UI |
| `src/launchd.ts`, `src/notify.ts`, `src/doctor.ts` | macOS integration and diagnostics |

### Why these choices

- **The CLI rather than the Agent SDK for execution.** `claude -p` is the officially supported non-interactive interface. It uses whatever account your Claude Code is already logged into, so there's no separate API billing. The Agent SDK is aimed at API-key use. The CLI also gives stream-json events, `--session-id`, `--resume`, `--append-system-prompt`, `--permission-mode`, `--allowedTools`, `--add-dir` and `--max-budget-usd`. All of these were checked against `claude --help` of v2.1.352.
- **`node:sqlite`** instead of `better-sqlite3`, so there's no native build on Apple Silicon and no dependency drift. It prints an "experimental" warning, which the shims silence.
- **A dashboard with no build step** (plain DOM and a strict CSP) instead of React and Vite. It's one less toolchain to break, it renders all task text through `textContent`, and the spec asked for the simplest reliable option. It still has live updates, drag-and-drop, an editor, history, logs, keyboard navigation and a responsive layout.
- **One worker for all projects**, running tasks one at a time in FIFO and priority order. Running in parallel across projects would only take a concurrency setting, but sequential is safer for usage limits.

## Research findings (official hooks reference, code.claude.com/docs/en/hooks, December 2026)

- Hook events used: `SessionStart`, `UserPromptSubmit`, `PostToolUse` (heartbeat), `PermissionRequest`, `Notification` (`permission_prompt`, `idle_prompt`, `elicitation_dialog`, `agent_needs_input`, …), `Stop`, `StopFailure` (`error`: `rate_limit`, `authentication_failed`, `billing_error`, `server_error`, …), `Interrupt` (`source`, `reason`), `SessionEnd` (`reason`).
- **Stop is not completion.** Stop fires when Claude finishes *responding*. It doesn't fire on user interrupts (`Interrupt` fires instead) or on API errors (`StopFailure` fires instead), and it carries `background_tasks`. The queue therefore never treats Stop alone as "task done". For queue tasks it relies on the cq-report and verification, and for interactive sessions it only uses Stop to mean "no longer busy".
- `UserPromptSubmit` can block a prompt with `decision: "block"`. The `reason` is shown to the user and not added to Claude's context, and `suppressOriginalPrompt` keeps the original text out of the message. The queue uses this to handle `/queue …` without starting a model turn.
- Stop with `decision: "block"` keeps Claude working and gives it `reason` as the next instruction. Claude Code caps consecutive stop-hook continuations at 8, and the count resets whenever Claude calls a tool. That is the only supported way to make an *interactive* session continue on its own, and it's what the opt-in same-session mode uses.
- In the VS Code extension and Claude Desktop, permission requests go through the SDK's `canUseTool`, and `permission_prompt` notifications fire about 6 seconds after a request. The queue treats both `PermissionRequest` and that notification as "waiting".
- Hooks run in `-p` mode too, so queue-run sessions fire the same hooks. The worker sets `CQ_TASK_ID` in the child's environment and the hook marks those sessions as *managed*, so the queue never blocks itself and a queued task can't enqueue more tasks (`allowNestedEnqueue=false`). The hook script also has a re-entrancy guard (`CQ_HOOK_ACTIVE`) and never calls `claude` itself, so hooks can't recurse.

## Support matrix

| Capability | Status |
|---|---|
| Queue from any terminal (`cq`) while Claude is busy | **Verified** (sandbox, Linux, mock CLI) |
| Persistent queue across process, worker and DB restarts | **Verified** (tests and e2e) |
| Detecting a busy interactive session from hook events, and waiting for it | **Verified** with recorded hook payloads. **Not verified** in real VS Code or Cursor sessions on your Mac. |
| `/queue` handled by the UserPromptSubmit hook | **Verified** with synthetic payloads. **Not verified** in a real session. Claude Code may queue a message you type *while Claude is busy* and fire UserPromptSubmit only when it is processed. The docs don't say when. |
| Typing `/queue` into the VS Code or Cursor chat **while Claude is running** and having it stored instantly | **Unsupported / not guaranteed.** Use `cq add` in a second terminal or the dashboard for instant capture. |
| Managed worker mode (fresh headless session per task) | **Implemented.** Verified against a CLI mock; **not verified** against the real `claude` binary. |
| Fresh-session mode with handoff summaries from dependencies | Implemented and verified (mock) |
| Same-session continuation of a *queue* session (answers, permission retries, verification fixes, usage-limit resume, interrupted retry) via `--resume` | Implemented and verified (mock) |
| Same-session mode in your *interactive* session (Stop-hook handoff, opt-in per project) | **Implemented but not verified.** Experimental. |
| Resuming a session that is active in another client | **Refused by design** |
| Manual-review mode (`--manual`) | Verified (mock) |
| Attachments via `--file` or the dashboard upload (copied, checksummed, checked before the run) | Verified |
| Attachments pasted into the extension chat | **Unsupported**: not stored. `/queue` warns when the hook payload contains attachments. |
| macOS notifications (`osascript`), launchd login item | **Implemented but not verified** (built on Linux) |
| Usage-limit, auth and network classification of CLI errors | Implemented. The patterns are heuristics and **not verified** against real limit messages. |
| Mac sleep and wake | By design: leases are only reclaimed from *dead* workers, so a worker that slept keeps its task. Not verified on a Mac. |

## Security model

- Prompts are data. They reach Claude on stdin, and every child process is spawned with an argv array and no shell. Checks run as argv arrays too, with no shell. Hook commands contain only fixed paths that are single-quoted.
- Permission bypass is refused in three places: config validation, the argv builder and the system rules. Denied permissions become a human decision and are never approved automatically.
- The queue never runs git commands that write. It only reads with `status`, `diff` and `rev-parse`. Dirty work trees are left alone and scope violations are reported, not reverted.
- Data directory and files are 0700/0600 (umask 077). The dashboard binds to `127.0.0.1`, checks the Host header (against DNS rebinding) and the Origin header, and needs a 256-bit bearer token kept in `~/.claude-queue/dashboard.token`. The token reaches the page in the URL fragment, which the browser never sends to the server. It sends no CORS headers, requires JSON content-type for POST, and sets CSP `script-src 'self'` and `frame-ancestors 'none'`. No endpoint runs commands.
- `ANTHROPIC_API_KEY` is removed from the worker's child environment by default (`stripApiKey`), so tasks don't switch to API billing without you noticing.
