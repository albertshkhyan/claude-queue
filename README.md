# Claude Queue

A local, persistent task queue for Claude Code. Queue prompts while Claude is busy. When the current work finishes, a local worker runs the next task in its own headless Claude Code session. It checks the result with evidence (a completion report, git changes and your project's own checks) before it moves on. You never need to type "continue".

```
cq "Improve the math keyboard animations"
cq add --after 1 "Implement the improvements from the audit"
cq add --file ~/Downloads/reference.png "Implement the missing Infinite Rise assets"
/queue Run tests and install the app on my iPhone        # inside Claude Code
```

- **Storage:** SQLite (`node:sqlite`, built into Node 22.5+, no native modules). Lives in `~/.claude-queue/` with mode 0700.
- **Execution:** the official Claude Code CLI, `claude -p --output-format stream-json`. The prompt goes on stdin and never through a shell. Each task gets its own session id, and answers, retries and interrupted runs `--resume` that same session.
- **Detection:** Claude Code hooks (SessionStart, UserPromptSubmit, PreToolUse on AskUserQuestion, PostToolUse, PermissionRequest, Notification, Stop, StopFailure, Interrupt, SessionEnd) record whether *your* interactive sessions are busy. The worker never starts in a project where one is busy.
- **Dashboard:** a page served by a small Node server bound to `127.0.0.1`, protected by a token, with live updates. It has no build step.
- **No** Redis, Docker, cloud services or extra billing. Nothing bypasses permissions.

## Install (macOS)

```bash
# put this folder at ~/Developer/claude-queue (or run install.sh from anywhere; it copies itself there)
cd ~/Developer/claude-queue
./install.sh            # builds, links ~/.local/bin/cq, installs ~/.claude/skills/queue, merges hooks
cq doctor
cq start                # starts the background worker
```

Requirements: Node.js 22.5 or newer, the Claude Code CLI (`claude`) logged in, and git. The installer:

- copies the sources to `~/Developer/claude-queue`, runs `npm ci` (the only dependency is TypeScript) and builds
- symlinks `~/.local/bin/cq`. Add `export PATH="$HOME/.local/bin:$PATH"` to `~/.zshrc` if it isn't already on your PATH.
- copies the skill to `~/.claude/skills/queue/SKILL.md`, backing up any different `/queue` skill first
- **merges** its hooks into `~/.claude/settings.json`. It backs the file up to `~/.claude-queue/backups/` first, keeps every other hook, skill, MCP server and setting, and running it twice doesn't create duplicates. Use `./install.sh --no-hooks` to skip this.
- **does not** enable start at login. That needs `cq launchd install`.

Restart open Claude Code sessions (terminal, VS Code, Cursor) afterwards so they pick up the hooks and the skill.

### Allow the tools unattended tasks need

Headless runs (`-p`) cannot show permission prompts. With the Telegram bot on, each request is sent to your phone to allow once or deny ([docs/TELEGRAM.md](docs/TELEGRAM.md)). Without it, or with no answer in time, a tool that isn't allowed is **denied** and the task stops as `WAITING_FOR_APPROVAL (permission)`. Nothing is ever approved automatically. Allow what your projects routinely need in `~/.claude/settings.json` (`permissions.allow`) or in the queue's config:

```bash
cq settings allowedTools '["Bash(npm test:*)","Bash(npm run:*)","Bash(git status:*)","Bash(git diff:*)","Bash(xcodebuild:*)","Bash(swift build:*)"]'
```

File edits are allowed by the default `permissionMode: "acceptEdits"`. `bypassPermissions` and `--dangerously-skip-permissions` are refused by config validation and by the process launcher.

## Daily use

| Where | How |
|---|---|
| Terminal (any, e.g. a second one while Claude works) | `cq "prompt"`, `cq add …`, `cq list`, `cq status`, `cq pause`, `cq resume` |
| Claude Code CLI, VS Code or Cursor chat | `/queue prompt`, `/queue list` and so on. The UserPromptSubmit hook handles these without using model tokens. If the hooks aren't installed, the `/queue` skill handles them. |
| Browser | `cq dashboard` opens `http://127.0.0.1:7377/#token=…` |
| Phone (away from the Mac) | Telegram bot: send a message to queue it, **approve permissions and answer Claude's questions** (queue tasks always; your own VS Code/Cursor sessions in `/away` mode), tap Retry/Accept/Skip. Setup: `cq telegram setup` (see [docs/TELEGRAM.md](docs/TELEGRAM.md)) |

### Commands

```
cq "<prompt>" | cq add [--after ID,ID] [--file PATH]… [--priority low|high|urgent|N] [--manual]
                       [--read-only | --docs-only] [--verify on|off] [--title T] [--project DIR] [--prompt-file F | --stdin]
cq list [--all|--project DIR] · status · history [query] · show ID · logs ID [--raw] · projects · sessions [clear]
cq start · pause · resume · stop [--yes] · next          (next = run one task when auto is off)
cq remove|cancel ID · retry ID · skip ID · hold ID · release ID · approve ID [answer] · answer ID text · accept ID
cq priority ID [level] · move ID POS · edit ID <prompt>|--prompt-file F · deps ID 3,4|none
cq auto on|off · verify on|off · on-error pause|continue · away on|off · settings [KEY [JSON]]
cq clear [--pending --yes] · recover · backup · doctor · dashboard
cq worker run|start|stop|status · hooks install|uninstall|status · launchd install|uninstall|status
cq telegram setup|status|test|enable|disable|unpair|default NAME|alias NAME PATH|notify KIND on|off
```

`/queue <same arguments>` works the same way inside Claude Code.

## How a task runs

1. **Waiting.** The worker claims a task only when all of these hold: the queue isn't paused, its dependencies are `COMPLETED`, no other queue task is running in that project, no task in the project is waiting for your approval, and **none of your interactive Claude sessions in that project is busy**. "Busy" means a prompt was submitted or tools are running, with no Stop since, or it is waiting on a permission dialog. After your session stops it also waits a 20-second grace period. Claiming happens inside a `BEGIN IMMEDIATE` transaction with a lease, so a task is never claimed twice.
2. **Running.** The worker runs `claude -p --output-format stream-json --verbose --session-id <uuid> --permission-mode acceptEdits --append-system-prompt <rules>` in the project folder, with the prompt on stdin. The rules ask Claude to stay in scope, never push, deploy or run destructive git commands, ask instead of guessing, and finish with a ```` ```cq-report ```` JSON block. Summaries of completed dependencies and attachment paths are added to the prompt.
3. **Evidence.** When Claude exits, the worker parses the report and compares git snapshots taken before and after (including untracked files and new commits).
   - No report → `WAITING_FOR_APPROVAL (review)`. A clean exit alone is never treated as success.
   - `needs_input`, or a denied permission → `WAITING_FOR_APPROVAL (question/permission)`. `cq approve ID "answer"` resumes **the same session**.
   - `blocked` → `BLOCKED`. `failed` → `FAILED`. `partial` → review.
   - Files changed outside a `--read-only` or `--docs-only` scope → `FAILED (scope_violation)` and the queue pauses. The changes are kept and nothing is reverted.
4. **Verification** (`VERIFYING`). Runs your project's own checks: the `typecheck`, `lint` and `test` scripts in package.json (with the right package manager), `swift build`, `cargo check`, `go build`, or `verifyCommands` you configure per project. It skips them when nothing changed. Any failure → `FAILED (verification)`, and `cq retry` resumes the session with the failing output. Claude's own claims are stored separately and never replace these checks.
5. **Done.** `COMPLETED`, a notification, and the next task.

Failures: network, server or crash errors **with no file changes** are retried automatically with backoff (30 s, 60 s, … up to `maxRetries`, default 2). Everything else needs you to act. With `on-error pause` (the default) the queue pauses on a failure. With `on-error continue` it carries on with unrelated tasks, and dependents stay `BLOCKED`. A usage limit puts the task in `BLOCKED` and makes the queue wait 30 minutes, then the same session continues. An authentication failure pauses the queue until you log in again.

## State machine

`PENDING → RUNNING → VERIFYING → COMPLETED` · `WAITING_FOR_DEPENDENCY` · `WAITING_FOR_APPROVAL` · `BLOCKED` · `FAILED` · `PAUSED` (single-task hold) · `INTERRUPTED` · `CANCELLED` · `SKIPPED`. The full transition table is in `src/state.ts`. Every transition is a guarded `UPDATE … WHERE status=? AND lease_owner=? AND attempt=?` and is written to the `events` table, so stale workers and duplicate completion events have no effect.

## Docs

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): design, the research it is based on, what is and isn't supported
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md): every setting
- [docs/WORKFLOWS.md](docs/WORKFLOWS.md): example workflows
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md): problems, recovery, backups
- [docs/TELEGRAM.md](docs/TELEGRAM.md): remote control from your phone

## Uninstall

```bash
~/Developer/claude-queue/uninstall.sh          # removes hooks (backs up settings first), skill, login item, cq link; keeps tasks
~/Developer/claude-queue/uninstall.sh --purge  # also archives ~/.claude-queue to ~/claude-queue-data-<date>.tar.gz and removes it
```

## Tests

`npm test` runs 42 tests against a mock `claude` binary (`test/fixtures/mock-claude.mjs`), so they use no Claude usage. They cover FIFO and priority order, dependencies and cycles, pause and resume, locking, duplicate prevention, recovery, approvals, persistence, attachments, project isolation, hook recursion, 16 parallel submissions, cancellation, hostile prompt text, settings merging, dashboard security, and the Telegram bot and remote approvals against a fake Bot API.
