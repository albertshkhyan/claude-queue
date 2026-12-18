# Remote control from Telegram

Control the queue on your Mac from your phone. You can add tasks (with photos), check progress, answer Claude's questions, approve, retry or skip tasks, and get a message when something finishes or needs you.

```
you (phone) ──Telegram──► api.telegram.org ◄──long polling── worker on your Mac ──► claude -p … in your project
```

- **No open ports, no server, no webhook.** The worker asks Telegram for new messages (long polling), so nothing on your Mac is exposed to the internet.
- **The bot obeys exactly one Telegram account:** the one you pair with a one-time code. Messages from anyone else, and from groups, are ignored.
- **Your phone can't name file paths.** Tasks go into projects you've already used on this Mac, chosen by name, or into aliases you set on the Mac.
- **Some commands are Mac-only:** settings, hooks, permissions, the login item and Telegram setup can't be changed from Telegram.
- **The same limits apply as on the Mac:** no permission bypass, no push or deploy, and denied permissions wait for you.

## Setup (once, about 3 minutes)

1. In Telegram, open **@BotFather**, send `/newbot` and pick a name and username. Keep the token it gives you secret.
2. On the Mac:
   ```bash
   cq telegram setup
   ```
   Paste the token. The input is hidden, and it's stored only in `~/.claude-queue/telegram.json` (mode 0600). The command then shows a 6-digit code.
3. On your phone, open your bot and send `/pair 123456` with your code. It must be a private chat with the bot. Setup confirms on the Mac and in Telegram.
4. Choose a default project, keep the Mac awake, and restart the worker:
   ```bash
   cq telegram default rapid-math-game          # a project you've queued from before, or:
   cq telegram alias game ~/Developer/rapid-math-game
   cq settings keepAwake '"always"'
   cq worker stop; cq start
   cq telegram test                              # sends you a test message
   ```
5. Recommended: `cq launchd install`, so the worker and the bot come back after a reboot or logout.

**The Mac must be awake and online.** `keepAwake: "always"` runs `caffeinate -i -s` while the worker runs. That prevents sleep while on power, but **closing the lid on battery still sleeps the Mac**. Leave it plugged in. A sleeping Mac gets your messages when it wakes, because Telegram holds them.

## Using it

| Send | Effect |
|---|---|
| type `/` | Telegram shows the command menu, including a **shortcut for each project** (for example `/rapid_math_game`). The menu updates itself when you use a new project on the Mac. |
| `/rapid_math_game Improve the keyboard` | Queue in that project. The shortcut alone makes it the default project. |
| `/use` | Buttons to pick the default project |
| any text | Queue it in the default project |
| `/add [--after 3] [--priority high] [--read-only\|--docs-only] [--manual] text` | Queue with options |
| `/in landing-site Fix hero spacing` | Queue in a specific project |
| photo or file **with a caption** | Queue the caption as a task with the file attached (≤ 20 MB) |
| `/use <project>` · `/projects` | Default project, list of projects |
| `/status` · `/list` · `/show 5` · `/log 5` · `/history` | Look at the queue, a task, or Claude's last steps |
| **reply** to a "❓ Claude asks…" message | Your reply is the answer, and Claude continues the **same session** |
| `/approve 5 [answer]` · `/accept 5` · `/retry 5` · `/skip 5` · `/cancel 5` | Decisions (the buttons under notifications do the same) |
| `/pause` · `/resume` · `/next` · `/stop yes` | Queue control (`/stop` asks you to confirm) |
| `/away` · `/back` · `/requests` | Forward approvals from your own sessions on or off · list open requests |
| `/priority 5 urgent` · `/move 5 1` · `/hold 5` · `/release 5` | Reordering |

Task notifications (switch each on or off with `cq telegram notify <kind> on|off`):
- ✅ done: summary, number of changed files, check results. **completed**
- ❌ failed / ⚠️ interrupted / ⏸ queue paused, with Retry, Skip, Accept and Log buttons. **failed**
- ❓ question / 🔐 permission / 👀 review / 🟡 manual approval / ⛔ blocked, with buttons. **attention**
- 📭 queue empty. **queueEmpty**
- ▶️ task started. **started**, off by default.

## Approving permissions and answering Claude from your phone

This uses Claude Code's official hooks. **PermissionRequest** lets a hook answer allow or deny. **PreToolUse** on `AskUserQuestion` lets a hook supply the answers. **Stop** with `decision: "block"` keeps Claude going with your reply.

| Situation | What arrives in Telegram | What you do |
|---|---|---|
| A **queue task** needs a permission (always forwarded while the bot is on) | 🔐 What Claude **wants to do** in plain words, the exact command, file or URL, and a risk hint (👀 read-only / ✏️ changes files / ⚠️ can delete) | **✅ Allow once** or **❌ Deny**, or reply with text to deny and tell Claude what to do instead |
| A **queue task** or an **away-mode session** asks a multiple-choice question | ❓ one question at a time, with what Claude was doing just before, numbered options with their descriptions, and one button per option | Tap an option, reply with its number (or several, like `1,3`), or reply with your own answer. The next question follows, and Claude continues once all are answered. |
| **Away mode:** your own VS Code, Cursor or terminal session needs a permission | 🔐 as above | Same. On VS Code and Cursor, the dialog on the Mac stays open too, and whichever answers first wins. |
| **Away mode:** your session finishes a turn, for example with a question in plain text | 💬 Claude's last message | Reply to continue the conversation in that same session, or tap **Done** |

Turn away mode on and off:
- from your phone: `/away` and `/back`
- on the Mac: `cq away on` and `cq away off`

Send `/back` (or run `cq away off`) when you're at the Mac again. Otherwise every finished turn waits up to `remoteWaitMinutes` for an answer from your phone before it finishes.

Rules:
- "Allow" always means **this one call**. It never adds a permanent rule, and nothing is approved automatically.
- **No answer within `remoteWaitMinutes`** (default 15, at most 25): queue tasks treat it as **denied** and stop as "needs input". In interactive sessions the dialog simply stays open on the Mac.
- If you decide on the Mac first, the Telegram message is withdrawn ("handled on the Mac"). Buttons on old or expired messages do nothing.
- Forwarding needs the worker to be running, because the bot lives inside it. When the worker is off, everything uses the normal dialogs.
- **Privacy:** the commands, file paths and URLs Claude wants to use, and Claude's messages in away mode, are sent to Telegram.

**Permanent permissions are only changed on the Mac.** If you keep allowing the same command, add it to `allowedTools` (or `permissions.allow` in `~/.claude/settings.json`) so it isn't asked again.

## Commands on the Mac

```
cq telegram setup | status | test | enable | disable | unpair
cq telegram default <project> | alias <name> <path> | unalias <name>
cq telegram notify completed|failed|attention|started|queueEmpty on|off
```

`cq telegram unpair` deletes the token and the paired user. If the token may have leaked, also revoke it in @BotFather (`/revoke`).

## Formatting

Messages use Telegram's HTML formatting. Claude's Markdown (headings, **bold**, `code`, code blocks, lists, quotes, links) is converted and shown formatted, and commands appear in code blocks. Text is always escaped. If Telegram ever rejects a message's formatting, it is resent as plain text, so nothing is lost.

## Privacy

Prompts, summaries and error messages travel through Telegram's servers. Bot chats are not end-to-end encrypted. Don't send secrets in task text. Code and files stay on your Mac. Only the text of notifications and attachments you send are transmitted.

## Verification status

The bot was tested here against a fake Bot API server: pairing, ignoring strangers and groups, queueing, `/in`, refusing paths and Mac-only commands, photo attachments, notifications with buttons, answering by reply in the same session, never handling a message twice after a restart, and a worker-plus-bot run from start to finish, and remote approvals: queue-task permission allowed from a button, an interactive session forwarded only in away mode, deny with instructions by reply, multiple-choice questions answered by button and by typed text, a reply continuing an away-mode session, expiry turning into a denial for queue tasks only, and requests decided on the Mac being withdrawn while parallel requests stay answerable. It has **not** been run against the real api.telegram.org from your Mac yet. The first `cq telegram setup` is that test.
