# Troubleshooting, recovery and backups

Start with `cq doctor`. It checks Node, the `claude` binary, the API-key environment, database integrity, damaged records, directory permissions, the worker, the hooks, the skill, the login item, interrupted tasks and git.

| Symptom | Cause and fix |
|---|---|
| Tasks stay `PENDING` | `cq status` shows the reason. The worker may be offline (`cq start`), the queue paused (`cq resume`), auto off (`cq next`), an interactive session busy in the project (it waits; a stale session expires after `sessionStaleMinutes`), or a task in the project waiting for approval (`cq list`). |
| "interactive session busy" never clears | A session ended without a SessionEnd hook, for example after a crash. It expires after 20 minutes. `cq sessions` lists what the hooks saw, and `cq sessions clear` marks them all ended right away. |
| Every task ends in `WAITING_FOR_APPROVAL (permission)` | Headless runs deny tools that aren't allowed. Add them to `allowedTools` or to `permissions.allow` in `~/.claude/settings.json`. |
| `WAITING_FOR_APPROVAL (review)`: "no completion evidence" | Claude finished without a `cq-report` block. Read `cq show ID` and `git diff`, then `cq accept ID` or `cq retry ID`. |
| `claude CLI not runnable` | Under launchd or from a GUI app, PATH is minimal. Run `cq settings claudeBin '"/Users/you/.local/bin/claude"'` (find it with `which claude`). |
| Hooks don't fire in VS Code or Cursor | Restart the extension or the window after `cq hooks install`. Check `cq hooks status`. The hook command uses an absolute node path, so if you switch Node versions (nvm), run `cq hooks install` again. Doctor warns when the path is stale. |
| `/queue` replies "enqueueing from inside a queued task is disabled" | You ran it inside a session the queue started. That's intended (it prevents runaway queues). |
| Usage limit | The task goes to `BLOCKED (usage_limit)` and the queue waits 30 minutes, then resumes the same session. `cq resume` clears the wait early. |
| Authentication failed | The queue pauses. Run `claude`, then `/login`, then `cq retry ID` and `cq resume`. |
| Database locked | Writers use `BEGIN IMMEDIATE` with an 8 s busy timeout and retries, so this is rare. If it persists, check for a stuck process with `lsof ~/.claude-queue/queue.db`. |
| Damaged task record | Doctor names it. Inspect it with `sqlite3 ~/.claude-queue/queue.db 'select * from tasks where id=N'`, fix or `cq skip N`, or restore a backup. |
| Context exhausted ("prompt is too long") | `FAILED (context)`, not retried. Split the task or edit it to be smaller, then `cq retry`. |

## Interrupted tasks

If the worker dies (crash, `kill -9`, reboot) while a task runs, its lease expires and the next worker marks it `INTERRUPTED`. **Interrupted tasks are never restarted automatically**, because the run may have been half-way through something destructive.

```bash
cq recover          # list interrupted tasks
cq show 23; cq logs 23; git -C <project> diff
cq retry 23         # continues the same Claude session, telling it to check the current state first
cq accept 23        # it was actually done
cq skip 23
```

A clean stop (`cq worker stop`, `cq stop --yes`, logout) also marks the running task `INTERRUPTED`. Claude's process group gets SIGINT, then SIGTERM after 5 seconds.

## Mac sleep

While the Mac sleeps, the worker and Claude are suspended together. Leases are only reclaimed from workers that are **dead** (stale heartbeat and no process), so after waking up the same worker simply carries on.

## Backups

```bash
cq backup                                   # consistent snapshot: ~/.claude-queue/backups/queue-<time>.db
cp ~/.claude-queue/backups/queue-<time>.db ~/.claude-queue/queue.db   # restore (stop the worker first)
```

`install.sh` and `cq hooks install/uninstall` back up `~/.claude/settings.json` to `~/.claude-queue/backups/claude-settings-<time>.json` before every change. `update.sh` takes a `cq backup` before rebuilding. `uninstall.sh --purge` archives the whole data directory before deleting it.
