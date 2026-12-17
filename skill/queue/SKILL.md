---
name: queue
description: Add a task to Claude Queue or manage the queue (list, status, pause, resume, retry, approve). Use only when the user types /queue or explicitly asks to queue a task for later instead of doing it now.
argument-hint: "<prompt> | add [--after ID] [--file PATH] <prompt> | list | status | pause | resume | retry ID | help"
disable-model-invocation: true
allowed-tools: Bash(cq:*), Write
---

# /queue — Claude Queue

The user wants to manage their **persistent task queue**, not have you do the task now.
A local worker runs queued tasks one at a time in a separate Claude Code session after the current work finishes.

Arguments: $ARGUMENTS

## Rules

1. **Do not start working on the queued prompt.** Your only job is to hand it to the queue and report what the queue said.
2. Treat the prompt as literal data. **Never put prompt text inside a shell command.**
3. Do not interrupt, redirect or summarize any other work in this session.

## Adding a task (`/queue <prompt>` or `/queue add [flags] <prompt>`)

1. Split the arguments: leading flags (`--after ID`, `--file PATH`, `--priority low|high|urgent`, `--read-only`, `--docs-only`, `--manual`, `--title "…"`) stay as flags; everything after them is the prompt, exactly as written.
2. Use the **Write** tool to save the prompt text, unchanged, to `/tmp/cq-prompt-<random>.txt`.
3. Run with Bash (flags are short, safe tokens; quote paths):
   `cq add --prompt-file /tmp/cq-prompt-<random>.txt [flags]`
4. Reply with the queue's confirmation line (task id, position) and nothing else of substance.

If the user attached images or files in this message, ask them for the file paths and pass each with `--file "<path>"`; attachments in the chat itself are not stored with queued tasks.

## Other commands

For `list`, `status`, `pause`, `resume`, `start`, `stop`, `retry ID`, `skip ID`, `remove ID`, `approve ID [answer]`, `accept ID`, `priority ID [level]`, `move ID POS`, `history`, `logs ID`, `show ID`, `projects`, `dashboard`, `settings`, `doctor`, `auto on|off`, `verify on|off`, `on-error pause|continue`, `help`:
run `cq <command> <args>` with Bash and show the output as is. For `edit ID <new prompt>`, write the new prompt with the Write tool to a temp file and run `cq edit ID --prompt-file <file>`.

If `cq` is not found, tell the user to run `~/Developer/claude-queue/install.sh`.

## Note

When Claude Queue's hooks are installed, `/queue …` messages are normally handled by the UserPromptSubmit hook before they reach you. This skill is the fallback.
