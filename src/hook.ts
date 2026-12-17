/**
 * Claude Code hook entry point (command hook). Registered for session lifecycle events.
 * Responsibilities:
 *  1. Track interactive sessions (busy / waiting / idle / ended) so the worker never competes with them.
 *  2. Intercept `/queue …` prompts in UserPromptSubmit and handle them deterministically (no model tokens).
 *  3. Optional same-session mode: on Stop, hand the next queued task to the idle session.
 * It must never break Claude Code: every failure exits 0 with no output.
 */
import { readFileSync } from "node:fs";
import { openDb, tx, now, kvSet, type DB } from "./db.js";
import { recordHookEvent, type SessionRow } from "./sessions.js";
import { loadConfig, projectConfig } from "./config.js";
import { lineReader } from "./args.js";
import { execute } from "./commands.js";
import { listTasks, transition, refreshDependencies, isPaused, viewTask, getDeps, getTask, mustGet, updateFields, type Task } from "./store.js";
import { parseReport, buildPrompt, systemAppend } from "./report.js";
import { gitSnapshot } from "./verify.js";

process.umask(0o077);

const QUEUE_RE = /^\s*\/queue(?:\s+([\s\S]*))?$/;

function emit(obj: unknown) { process.stdout.write(JSON.stringify(obj)); }

async function main() {
  if (process.env.CQ_HOOK_ACTIVE === "1") return; // re-entrancy guard
  process.env.CQ_HOOK_ACTIVE = "1";
  let raw = "";
  try { raw = readFileSync(0, "utf8"); } catch { return; }
  let input: Record<string, unknown>;
  try { input = JSON.parse(raw); } catch { return; }
  const event = String(input.hook_event_name ?? process.argv[2] ?? "");
  const db = openDb();
  try {
    const session = tx(db, () => recordHookEvent(db, event, input, process.env));
    if (event === "UserPromptSubmit") await onPrompt(db, input);
    else if (event === "Stop" && session) onStop(db, input, session);
    else if (session && ["StopFailure", "Interrupt", "SessionEnd"].includes(event)) onSessionProblem(db, event, input, session);
  } finally { db.close(); }
}

async function onPrompt(db: DB, input: Record<string, unknown>) {
  const cfg = loadConfig();
  if (cfg.interceptQueueCommand === false) return;
  const prompt = typeof input.prompt === "string" ? input.prompt : "";
  const m = QUEUE_RE.exec(prompt);
  if (!m) return;
  const cwd = typeof input.cwd === "string" ? input.cwd : process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const rest = (m[1] ?? "").trim();
  let res = rest ? await execute(lineReader(rest), { db, cwd, source: "hook", env: process.env }) : await execute(lineReader("help"), { db, cwd, source: "hook", env: process.env });
  const atts = Array.isArray(input.attachments) ? input.attachments : [];
  if (atts.length && res.code === 0) {
    res = { ...res, out: res.out + `\n⚠ ${atts.length} attachment(s) in this message were not stored with the task. Re-add with: cq add --file <path> "<prompt>"` };
  }
  emit({
    decision: "block",
    reason: res.out,
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true },
  });
}

/** Same-session mode: on Stop, record the finished handoff task and hand over the next one. */
function onStop(db: DB, input: Record<string, unknown>, session: SessionRow) {
  if (session.managed_task_id || !session.project_path) return;
  const cfg = loadConfig();
  const pc = projectConfig(cfg, session.project_path);
  const lastMsg = typeof input.last_assistant_message === "string" ? input.last_assistant_message : "";
  const snapNow = pc.sameSession || session.handoff_task_id ? gitSnapshot(session.project_path) : null;

  // 1. Close out the task this session was working on.
  if (session.handoff_task_id) {
    const prev = getTask(db, session.handoff_task_id);
    tx(db, () => {
      if (prev && prev.status === "RUNNING" && prev.session_id === session.session_id) {
        const { report } = parseReport(lastMsg, prev.id);
        transition(db, prev.id, "VERIFYING", { from: ["RUNNING"], fields: { report_json: report ? JSON.stringify(report) : null, summary: report?.summary ?? lastMsg.slice(0, 1500), lease_owner: null, lease_expires_at: null, activity: "awaiting verification" }, message: "interactive session stopped" });
        if (snapNow) kvSet(db, `snap-after:${prev.id}`, JSON.stringify(snapNow));
      }
      db.prepare("UPDATE sessions SET handoff_task_id=NULL WHERE session_id=?").run(session.session_id);
    });
  }
  if (!pc.sameSession || !cfg.auto) return;
  if (Array.isArray(input.background_tasks) && input.background_tasks.length) return; // still working in background

  // 2. Claim the next task for this project and hand it to the session.
  const next = tx(db, (): Task | null => {
    refreshDependencies(db);
    if (isPaused(db)) return null;
    const busy = listTasks(db, { projectPath: session.project_path!, statuses: ["RUNNING", "VERIFYING", "WAITING_FOR_APPROVAL"] });
    if (busy.length) return null;
    const cand = listTasks(db, { projectPath: session.project_path!, statuses: ["PENDING"] }).find((t) => (!t.next_retry_at || t.next_retry_at <= now()) && t.mode !== "manual");
    if (!cand) return null;
    const r = transition(db, cand.id, "RUNNING", { from: ["PENDING"], fields: { session_id: session.session_id, started_at: now(), attempt: cand.attempt + 1, activity: "running in interactive session", lease_owner: `session:${session.session_id}`, lease_expires_at: now() + 365 * 864e5 }, message: `handed to interactive session ${session.session_id.slice(0, 8)}` });
    if (r) {
      db.prepare("UPDATE sessions SET handoff_task_id=? WHERE session_id=?").run(r.id, session.session_id);
      if (snapNow) kvSet(db, `snap:${r.id}`, JSON.stringify(snapNow));
    }
    return r;
  });
  if (!next) return;
  const view = viewTask(db, next);
  const deps = getDeps(db, next.id).map((d) => getTask(db, d)).filter((d): d is Task => !!d).map((d) => ({ id: d.id, title: d.title, summary: d.summary, changed: d.changed_files_json ? JSON.parse(d.changed_files_json) as string[] : [] }));
  emit({ decision: "block", reason: `Next task from Claude Queue (#${next.id}). Treat it as a new user request.\n\n${systemAppend()}\n\n---\n${buildPrompt(view, deps)}` });
}

function onSessionProblem(db: DB, event: string, input: Record<string, unknown>, session: SessionRow) {
  if (!session.handoff_task_id) return;
  const t = getTask(db, session.handoff_task_id);
  if (!t || t.status !== "RUNNING" || t.session_id !== session.session_id) return;
  tx(db, () => {
    if (event === "StopFailure" && String(input.error) === "rate_limit") {
      transition(db, t.id, "BLOCKED", { from: ["RUNNING"], fields: { error_kind: "usage_limit", blocked_reason: "usage limit in interactive session", next_retry_at: now() + 30 * 60_000, error: String(input.last_assistant_message ?? "rate limit") }, message: "rate limit" });
    } else if (event === "StopFailure") {
      transition(db, t.id, "FAILED", { from: ["RUNNING"], fields: { error_kind: String(input.error ?? "unknown"), error: String(input.last_assistant_message ?? input.error ?? "error") }, message: "StopFailure" });
    } else {
      transition(db, t.id, "INTERRUPTED", { from: ["RUNNING"], fields: { error_kind: "interrupted", error: `${event} ${String(input.reason ?? input.source ?? "")}`.trim() }, message: event });
    }
    db.prepare("UPDATE sessions SET handoff_task_id=NULL WHERE session_id=?").run(session.session_id);
    updateFields(db, t.id, { activity: null });
    refreshDependencies(db);
  });
  void mustGet;
}

main().catch(() => { /* never break Claude Code */ }).finally(() => { process.exitCode = 0; });
