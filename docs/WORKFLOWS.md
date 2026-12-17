# Example workflows

![Adding a task from the dashboard, with a dependency](assets/add-task.png)

## Queue while Claude works (the main use case)

Claude is implementing Task A in VS Code or Cursor. In a second terminal inside the project:

```bash
cq "Improve the math keyboard animations"
cq "Implement the missing Infinite Rise assets"
cq "Audit performance and fix animation issues"
cq --manual "Run tests and install the app on my iPhone"   # waits for your approval before running
cq list
```

Task A keeps going. The hooks show its session as busy, so the queue waits. When Task A stops and the grace period (20 s) has passed, the worker runs the queued tasks one after another in separate headless sessions. You can follow along with `cq status` or `cq dashboard`.

You can type `/queue …` in the chat too. When Claude is idle it's handled right away without a model turn. While Claude is busy, Claude Code may hold the message until the current turn ends, so use the terminal or dashboard if you need it stored instantly.

## Dependent pipeline

```bash
cq --read-only "Audit the current keyboard implementation and list concrete problems"     # → #12
cq add --after 12 "Implement the improvements from the audit"                             # → #13
cq add --after 13 "Run the UI tests and fix failures"                                     # → #14
cq add --after 14 --manual "Install the verified build on my iPhone"                     # → #15
```

Each dependent task receives the summaries and changed-file lists of the tasks it depends on. If #13 fails, #14 and #15 stay `BLOCKED`. After you fix things, `cq retry 13`, and the rest unblocks automatically when #13 completes.

## Attachments

```bash
cq add --file ~/Downloads/reference.png --file specs/rise.json "Implement the missing visual details from this reference"
```

The files are copied into `~/.claude-queue/attachments/<id>/` and checksummed, so deleting them from Downloads doesn't matter. The run gets `--add-dir` for that folder and the file paths in its prompt.

## When something needs you

```bash
cq list                          # look for ? (approval), ✗ (failed), ■ (blocked), ! (interrupted)
cq show 17                       # reason, completion report, verification output, changed files, history
cq logs 17                       # what Claude did (tool calls, messages)
cq approve 17 "Use the blue palette"   # answer a question; continues the same session
cq retry 17                      # run again (resumes the session for verification failures and interruptions)
cq accept 17                     # you reviewed it and it's done
cq skip 17                       # give up on it; dependents stay blocked
cq resume                        # if the queue paused because of on-error pause
```

## Run unattended overnight

1. Allow the commands the tasks need without prompts (`cq settings allowedTools …`, see the README).
2. Optional: `cq on-error continue` so one failure doesn't stop unrelated work.
3. Optional: `cq launchd install` so the worker comes back after a reboot.
4. Queue the tasks. In the morning, check `cq history` or the dashboard.
