<div align="center">

# Claude Queue

**Keep Claude Code busy while you're busy elsewhere.**

Queue prompts while Claude is still working. Each task runs in its own Claude Code session, is checked against real evidence, and the next one starts automatically. Approve permissions and answer Claude's questions from your phone.

[![tests](https://github.com/albertshkhyan/claude-queue/actions/workflows/test.yml/badge.svg)](https://github.com/albertshkhyan/claude-queue/actions/workflows/test.yml)
![node](https://img.shields.io/badge/node-%E2%89%A522.5-339933?logo=node.js&logoColor=white)
![platform](https://img.shields.io/badge/platform-macOS-lightgrey?logo=apple)
![deps](https://img.shields.io/badge/runtime%20deps-0-brightgreen)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

<img src="docs/assets/dashboard.png" alt="Claude Queue dashboard: running, up next, needs attention and completed tasks across several projects" width="100%">

</div>

---

## Why

You're in the middle of something with Claude Code and three more ideas come up. You can interrupt it, keep a notes file, or wait and type "continue" after each step. Claude Queue gives you a fourth option:

```bash
cq "Improve the math keyboard animations"
cq "Implement the missing Infinite Rise assets"
cq --read-only "Audit performance of the game loop"
cq add --after 3 "Fix what the audit found"
```

Whatever Claude is doing now keeps going. When it finishes, the queue takes over: it runs one task at a time, checks the results, and pings you when it needs you.

## Highlights

| | |
|---|---|
| 🧵 **Never interrupts you** | Hooks see when *your* Claude session (CLI, VS Code, Cursor) is busy. The queue waits until it's idle, so it never edits the same repo at the same time. |
| ✅ **Done means verified** | A clean exit is not success. Each task must end with a structured completion report. Changed files come from git, and your project's own checks run (typecheck, lint, tests, `swift build`, `xcodebuild`). |
| 📱 **Remote control from Telegram** | Queue tasks, approve a permission with **one tap**, answer Claude's questions, reply to continue a conversation, and get done/failed notifications. Your phone never sees a file path or a setting. |
| 🔗 **Dependencies and handoff** | `--after 12` chains tasks. Each dependent task receives the summaries and changed files of the tasks it depends on. |
| 🔁 **Same-session follow-ups** | Answers, permission retries, verification fixes and interrupted runs `--resume` the *same* Claude session, with full context. |
| 🛡️ **Safe by construction** | Permissions are never bypassed and never approved automatically. No pushes, no deploys, no `reset` or `stash`. Scope violations are reported, not reverted. Prompts never pass through a shell. |
| 💾 **Boringly reliable** | SQLite with transactional claiming, worker leases, crash recovery and an explicit state machine. It survives restarts of the editor, the worker and the Mac. |
| 🪶 **Lightweight** | Node 22's built-in SQLite, the official `claude` CLI, and zero runtime dependencies. No Docker, Redis or cloud service. It uses your existing Claude subscription. |

## See it

<table>
<tr>
<td width="50%"><img src="docs/assets/task-detail.png" alt="Task detail: completion report, independent verification (typecheck, lint, tests passed), changed files from git, history"><br><sub><b>Evidence, not vibes.</b> Claude's report, independent checks, files changed according to git, and a full history.</sub></td>
<td width="50%"><img src="docs/assets/question.png" alt="Task waiting for an answer: Claude's question and an answer box that continues the same session"><br><sub><b>Claude asks, you answer.</b> Your answer continues the same session. From the dashboard, the terminal or Telegram.</sub></td>
</tr>
<tr>
<td colspan="2"><img src="docs/assets/terminal.png" alt="Terminal: cq adds a task and cq list shows running, pending, waiting, failed and approval states"><br><sub><b>Terminal first.</b> <code>cq</code> works from any terminal while Claude is busy in another.</sub></td>
</tr>
</table>

<!--
  Telegram screenshots: take them on your phone and save as
  docs/assets/telegram-approve.png and docs/assets/telegram-done.png, then uncomment:

<p align="center">
  <img src="docs/assets/telegram-approve.png" alt="Telegram: permission request with Allow once / Deny buttons" width="32%">
  <img src="docs/assets/telegram-done.png" alt="Telegram: task completed notification with verification results" width="32%">
</p>
-->

## Quick start

Requirements: macOS, Node.js ≥ 22.5, git, and the [Claude Code](https://code.claude.com/docs) CLI, logged in.

```bash
git clone https://github.com/albertshkhyan/claude-queue ~/Developer/claude-queue
~/Developer/claude-queue/install.sh   # builds, links `cq`, installs the /queue skill, merges hooks (with backup)
cq doctor                             # checks everything
cq start                              # starts the background worker
```

Restart open Claude Code sessions so they load the hooks. Then:

```bash
cd ~/Developer/my-app
cq "Add dark mode to the settings screen"
cq dashboard                          # http://127.0.0.1:7377
```

Optional extras:

```bash
cq launchd install                    # start the worker at login
cq telegram setup                     # pair your phone (about 3 minutes, see docs/TELEGRAM.md)
```

## Three ways to use it

**From a terminal**, including a second one while Claude is busy:
```bash
cq "prompt"                         cq list            cq show 12      cq logs 12
cq add --after 12 --file mock.png "Implement this screen"
cq approve 14 "Use the blue palette"     cq retry 15     cq accept 16     cq pause / resume
```

**Inside Claude Code** (CLI, VS Code, Cursor): `/queue Improve the onboarding copy`, `/queue list`, `/queue status`. A hook handles these on the spot, without spending model tokens. Files you drop into a `/queue` message are attached to the task.

**From your phone** (Telegram):

| You send | It does |
|---|---|
| `Fix the flaky login test` | Queued in your default project |
| `/rapid_math_app Add haptics` | Queued in that project (every project gets a `/` shortcut) |
| *photo + caption* | Task with the image attached |
| tap **✅ Allow once** | Approves that one permission request |
| *reply to "❓ Claude asks…"* | Your answer goes back into the same session |
| `/away` · `/back` | Forward permissions and questions from your own Cursor/VS Code sessions, or stop forwarding |

## How it works

```mermaid
flowchart LR
  subgraph You
    T[Terminal<br/>cq add]
    C[Claude Code<br/>/queue]
    P[Phone<br/>Telegram]
    D[Dashboard<br/>127.0.0.1]
  end
  subgraph Mac["Your Mac"]
    H[Claude Code hooks<br/>busy / idle / permission]
    DB[(SQLite queue<br/>~/.claude-queue)]
    W[Worker<br/>+ Telegram bot]
    CL["claude -p<br/>(one session per task)"]
    V[Verification<br/>git diff · tests · build]
  end
  T --> DB
  C --> H --> DB
  D --> DB
  P <-->|long polling| W
  W <--> DB
  W --> CL --> V --> DB
```

1. **Wait.** A task is claimed only when its dependencies are done, no other queue task is running in that project, and **no interactive Claude session is busy there**.
2. **Run.** `claude -p --output-format stream-json --session-id <uuid>` runs in the project, with the prompt on stdin and your normal permission settings. Claude is asked to finish with a structured `cq-report`.
3. **Check.** Parse the report, compare git snapshots, enforce read-only or docs-only scope, and run the project's checks.
4. **Decide.** `COMPLETED`, or stop for you: a question, a permission, a review, a failure. Transient errors are retried with backoff. A usage limit makes the queue wait, then resume the same session.

The full design, the research behind it and the support matrix are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Safety model

- **No permission bypass, ever.** `--dangerously-skip-permissions` and `bypassPermissions` are refused in three separate places.
- **Nothing is approved automatically.** In headless runs, permissions go to your phone (*allow once*) or are denied. A question without an answer stops the task. It doesn't guess.
- **Your work is left alone.** The queue never runs git commands that write. Uncommitted changes stay where they are. Interrupted tasks are never restarted automatically.
- **Prompts are data.** They go to Claude on stdin and every process is spawned with argv arrays. Tests cover hostile input such as `$(rm -rf ~)`.
- **Locked-down dashboard.** It listens only on 127.0.0.1, needs a 256-bit token, rejects foreign Host and Origin headers (DNS rebinding, CSRF), sends a strict CSP, and has no endpoint that runs commands.
- **One phone only.** The Telegram bot obeys one paired account in a private chat. Paths, settings and hooks can only be changed on the Mac.
- **No surprise billing.** `ANTHROPIC_API_KEY` is removed from task environments, so tasks use the plan you're logged into.

## FAQ

**Does it cost anything?** No. It's MIT-licensed and runs locally, and the Telegram Bot API is free. Tasks use your existing Claude Code login (Pro or Max) and count toward that plan's usage limits like any other Claude Code use.

**Is this an official Anthropic product?** No. It's an independent open-source tool built on Claude Code's documented interfaces: the `claude -p` CLI and hooks. It uses no private APIs, UI automation or token extraction.

**Does it work with Cursor and VS Code?** It's designed to. The Claude Code extension runs the same hooks, so the queue can see when those sessions are busy, and `/queue` works there. In away mode, permission prompts from those sessions can also be answered from Telegram, and on the Mac whichever answer comes first wins. The [support matrix](docs/ARCHITECTURE.md#support-matrix) shows which parts have been verified on real installs.

**Linux?** The core (queue, worker, CLI, dashboard, Telegram) is plain Node and the test suite runs on Linux in CI. Notifications, the login item and keep-awake are macOS-only.

**What if my Mac sleeps?** Use `cq settings keepAwake '"always"'` and keep it on power. Telegram holds messages until the Mac wakes.

## Status

Built and tested against a mock Claude CLI and a mock Telegram Bot API: 49 automated tests covering ordering, dependencies, locking, crash recovery, approvals, attachments, hooks, the dashboard's security and remote approvals. A few integrations depend on real Claude Code builds and real devices, and they're listed honestly as *implemented but not yet verified* in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#support-matrix). Feedback and bug reports are very welcome.

## Roadmap

- [ ] `/ask`: read-only questions about your codebase from the phone
- [ ] One branch and git worktree per task, with diff, merge or discard from Telegram
- [ ] Continue a finished Cursor or terminal session from the phone
- [ ] Live progress message, plus iOS Simulator screenshots after UI tasks
- [ ] Voice messages, transcribed locally with whisper.cpp

## Docs

[Architecture](docs/ARCHITECTURE.md) · [Configuration](docs/CONFIGURATION.md) · [Workflows](docs/WORKFLOWS.md) · [Telegram](docs/TELEGRAM.md) · [Troubleshooting & backups](docs/TROUBLESHOOTING.md)

## Contributing

```bash
npm ci && npm test        # 49 tests, no Claude usage (mock CLI + mock Telegram)
```

Issues and PRs are welcome. Please keep the core rule: **never bypass or auto-approve permissions.**

## Uninstall

```bash
~/Developer/claude-queue/uninstall.sh          # removes hooks (with backup), skill, login item, cq link
~/Developer/claude-queue/uninstall.sh --purge  # also archives and removes ~/.claude-queue
```

---

<sub>MIT © Albert Shkhyan. Not affiliated with or endorsed by Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic.</sub>
