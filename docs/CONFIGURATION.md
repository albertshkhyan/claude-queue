# Configuration

The config file is `~/.claude-queue/config.json` (0600). Change it with `cq settings KEY JSON`, for example `cq settings maxRetries 3`, or edit the file directly. The worker re-reads it on every loop. Invalid values are rejected.

| Key | Default | Meaning |
|---|---|---|
| `auto` | `true` | Start eligible tasks automatically. `cq auto off` stops this, and then `cq next` runs one task. |
| `verify` | `true` | Run project checks after a task reports completion (`cq verify on/off`). Per task: `--verify on/off`. |
| `onError` | `"pause"` | `pause` pauses the queue on a failure. `continue` keeps running unrelated tasks (dependents stay blocked). |
| `claudeBin` | `"claude"` | Path to the Claude Code CLI. Use an absolute path if the worker runs under launchd. |
| `permissionMode` | `"acceptEdits"` | Passed as `--permission-mode`. `default`, `acceptEdits`, `plan`, `dontAsk`, `manual` and `auto` are accepted. `bypassPermissions` is refused. Read-only tasks always use `plan`. |
| `allowedTools` | `[]` | Passed as `--allowedTools`, for example `["Bash(npm test:*)"]`. Anything not allowed is denied in headless mode, and the task waits for you. |
| `claudeExtraArgs` | `[]` | Extra CLI args, for example `["--model","sonnet"]`. Permission-bypass flags are refused. |
| `maxBudgetUsd` | `null` | `--max-budget-usd` per task. Only relevant if your CLI uses API billing. |
| `maxRetries` | `2` | Automatic retries for transient errors (network, server, crash) when no files changed. |
| `taskTimeoutMinutes` | `90` | Hard limit per task. The task becomes `FAILED (timeout)` and isn't retried automatically. |
| `leaseSeconds` | `60` | Worker lease, renewed every lease/3. An expired lease held by a dead worker → `INTERRUPTED`. |
| `pollMs` | `2000` | How often the worker polls. |
| `sessionStaleMinutes` | `20` | A busy interactive session with no hook event for this long is treated as gone. |
| `idleGraceSeconds` | `20` | Wait after your interactive session stops before the queue starts work in that project. |
| `stripApiKey` | `true` | Remove `ANTHROPIC_API_KEY` from the worker's child environment. |
| `notifications` | `true` | macOS notifications. |
| `dashboardPort` | `7377` | The dashboard listens on 127.0.0.1 only. |
| `keepAwake` | `"tasks"` | macOS `caffeinate -i -s`: `"tasks"` while a task runs, `"always"` while the worker runs (needed for Telegram), `"off"`. |
| `remoteWaitMinutes` | `15` | How long a hook waits for your answer from Telegram (1 to 25). No answer: queue tasks are denied, interactive dialogs stay open. |
| `remoteAwayStop` | `true` | In away mode, send "Claude finished a turn" messages that you can reply to. |
| `interceptQueueCommand` | `true` | Handle `/queue …` in the UserPromptSubmit hook. |
| `allowNestedEnqueue` | `false` | Let a queued task add tasks to the queue. |
| `projects` | `{}` | Per-project overrides keyed by absolute path (see below). |

## Per-project overrides

```json
"projects": {
  "/Users/you/Developer/rapid-math-game": {
    "verifyCommands": [["npm","run","typecheck"],["npm","test"],
                       ["xcodebuild","-scheme","RapidMath","-destination","generic/platform=iOS Simulator","build"]],
    "allowedTools": ["Bash(npm test:*)","Bash(xcodebuild:*)"],
    "permissionMode": "acceptEdits",
    "sameSession": false
  }
}
```

- `verifyCommands`: argv arrays, run without a shell. They replace auto-detection.
- `verifyAutodetect: false`: no checks unless `verifyCommands` is set.
- `sameSession: true` (**experimental, not verified**): the worker leaves this project alone. When your interactive session in it stops, the Stop hook gives it the next queued task (`decision: block`), and the worker verifies the result afterwards. Use it only if you want queued tasks to run *inside* the chat you have open.

## Files

```
~/.claude-queue/
  queue.db (+ -wal, -shm)        tasks, dependencies, attachments, events, workers, sessions
  config.json                     settings
  logs/task-<id>-attempt-<n>.jsonl   raw stream-json from Claude for each attempt
  logs/worker.log, dashboard.log
  attachments/<task-id>/          stored copies of attached files
  backups/                        settings.json backups, cq backup snapshots
  dashboard.token                 dashboard bearer token (0600)
  telegram.json                   bot token, paired user, default project, aliases (0600)
~/.claude/skills/queue/SKILL.md   /queue skill
~/.claude/settings.json           hook entries tagged "# claude-queue-hook"
~/.local/bin/cq                   symlink to ~/Developer/claude-queue/bin/cq
~/Library/LaunchAgents/com.claude-queue.worker.plist   only after `cq launchd install`
```
