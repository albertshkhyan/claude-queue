/**
 * Claude Code hook entry point (command hook). Registered for session lifecycle events.
 * Responsibilities:
 *  1. Track interactive sessions (busy / waiting / idle / ended) so the worker never competes with them.
 *  2. Intercept `/queue …` prompts in UserPromptSubmit and handle them deterministically (no model tokens).
 *  3. Optional same-session mode: on Stop, hand the next queued task to the idle session.
 * It must never break Claude Code: every failure exits 0 with no output.
 */
import { readFileSync, openSync, fstatSync, readSync, closeSync, statSync } from "node:fs";
import { openDb, tx, now, kvSet, type DB } from "./db.js";
import { recordHookEvent, type SessionRow } from "./sessions.js";
import { loadConfig, projectConfig } from "./config.js";
import { lineReader } from "./args.js";
import { execute, COMMANDS } from "./commands.js";
import { listTasks, transition, refreshDependencies, isPaused, viewTask, getDeps, getTask, mustGet, updateFields, type Task } from "./store.js";
import { parseReport, buildPrompt, systemAppend } from "./report.js";
import { gitSnapshot } from "./verify.js";
import { createRequest, waitForAnswer, isAway, cancelSessionRequests, cancelMatchingToolRequest } from "./remote.js";
import { loadTg } from "./telegram.js";
import { workerStatus } from "./worker.js";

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
    // The session moved on, so anything it was waiting for was decided on the Mac: retract it in Telegram.
    if (session && ["UserPromptSubmit", "Stop", "StopFailure", "Interrupt", "SessionEnd"].includes(event)) cancelSessionRequests(db, session.session_id);
    if (session && (event === "PostToolUse" || event === "PostToolUseFailure")) cancelMatchingToolRequest(db, session.session_id, String(input.tool_name ?? ""), input.tool_input);
    if (event === "UserPromptSubmit") await onPrompt(db, input);
    else if (event === "PermissionRequest") await onPermission(db, input, session);
    else if (event === "PreToolUse" && input.tool_name === "AskUserQuestion") await onAskUser(db, input, session);
    else if (event === "Stop" && session) { if (!onStop(db, input, session)) await onAwayStop(db, input, session); }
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
  let rest = (m[1] ?? "").trim();
  // Files dropped into the chat arrive as quoted absolute paths: turn them into real attachments.
  const { files, text } = extractDroppedFiles(rest);
  if (files.length) {
    const first = text.split(/\s+/)[0]?.toLowerCase() ?? "";
    if (first && COMMANDS.includes(first) && first !== "add") {
      emit({ decision: "block", reason: `Files can only be attached when adding a task: /queue <instruction> + the files.`, hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true } });
      return;
    }
    const instruction = first === "add" ? text.slice(3).trim() : text;
    if (!instruction) {
      emit({ decision: "block", reason: `Not queued: ${files.length} file(s) but no instruction.\nWrite what to do with them, e.g.\n/queue Implement the screens shown in these references  <drop the files here>`, hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true } });
      return;
    }
    const q = (p: string) => (p.includes('"') ? `'${p}'` : `"${p}"`);
    rest = `add ${files.map((f) => `--file ${q(f)}`).join(" ")} ${instruction.startsWith("-") && !instruction.startsWith("--") ? "-- " : ""}${instruction}`;
  }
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

/**
 * Pull out absolute paths of existing files that were dropped into the prompt ('…', "…" or bare /Users/… tokens).
 * Everything else stays as the instruction text.
 */
export function extractDroppedFiles(input: string): { files: string[]; text: string } {
  const files: string[] = [];
  const re = /'(\/[^'\n]+)'|"(\/[^"\n]+)"|(?:^|\s)(\/(?:Users|Volumes|private|tmp)\/\S+)/g;
  const text = input.replace(re, (whole, a: string | undefined, b: string | undefined, c: string | undefined) => {
    const p = (a ?? b ?? c ?? "").replace(/\\ /g, " ");
    try { if (p && statSync(p).isFile()) { files.push(p); return " "; } } catch { /* not a file */ }
    return whole;
  });
  return { files: [...new Set(files)], text: text.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim() };
}

/** Same-session mode: on Stop, record the finished handoff task and hand over the next one. */
function onStop(db: DB, input: Record<string, unknown>, session: SessionRow): boolean {
  if (session.managed_task_id || !session.project_path) return false;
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
  if (!pc.sameSession || !cfg.auto) return false;
  if (Array.isArray(input.background_tasks) && input.background_tasks.length) return false; // still working in background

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
  if (!next) return false;
  const view = viewTask(db, next);
  const deps = getDeps(db, next.id).map((d) => getTask(db, d)).filter((d): d is Task => !!d).map((d) => ({ id: d.id, title: d.title, summary: d.summary, changed: d.changed_files_json ? JSON.parse(d.changed_files_json) as string[] : [] }));
  emit({ decision: "block", reason: `Next task from Claude Queue (#${next.id}). Treat it as a new user request.\n\n${systemAppend()}\n\n---\n${buildPrompt(view, deps)}` });
  return true;
}

// ---------------------------------------------------------------- remote decisions via Telegram

/**
 * Forward to Telegram when: the bot is paired and enabled, the worker (which runs the bot) is online, and
 * either this is a queue-run session (nobody is at its dialog) or you switched on away mode.
 */
function remoteEligible(db: DB): { ok: boolean; managed: boolean; ttlMs: number } {
  const managed = !!process.env.CQ_TASK_ID;
  const ttlMs = process.env.CQ_TEST && process.env.CQ_REMOTE_TTL_MS ? Number(process.env.CQ_REMOTE_TTL_MS) : Math.min(25, Math.max(1, loadConfig().remoteWaitMinutes)) * 60_000;
  try {
    const tg = loadTg();
    if (!tg.enabled || !tg.allowedUserId) return { ok: false, managed, ttlMs };
  } catch { return { ok: false, managed, ttlMs }; }
  if (!workerStatus(db).online) return { ok: false, managed, ttlMs };
  return { ok: managed || isAway(db), managed, ttlMs };
}

/** Best effort: the last thing Claude said before asking, from the session transcript (JSONL). Never throws. */
function lastAssistantText(input: Record<string, unknown>): string {
  try {
    const p = typeof input.transcript_path === "string" ? input.transcript_path : "";
    if (!p) return "";
    const fd = openSync(p, "r");
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, 256 * 1024);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString("utf8").split("\n").reverse();
      for (const l of lines) {
        let e: { type?: string; message?: { content?: unknown } };
        try { e = JSON.parse(l); } catch { continue; }
        if (e.type !== "assistant" || !Array.isArray(e.message?.content)) continue;
        const text = (e.message!.content as { type?: string; text?: string }[]).filter((c) => c.type === "text" && c.text).map((c) => c.text).join("\n").trim();
        if (text) return text.slice(-1200);
      }
    } finally { closeSync(fd); }
  } catch { /* no context */ }
  return "";
}

function origin(session: SessionRow | null) {
  return { projectPath: session?.project_path ?? null, taskId: process.env.CQ_TASK_ID ? Number(process.env.CQ_TASK_ID) : null, client: session?.client ?? null };
}

async function onPermission(db: DB, input: Record<string, unknown>, session: SessionRow | null) {
  const el = remoteEligible(db);
  if (!el.ok) return; // no decision: normal dialog (interactive) / denied (headless)
  const o = origin(session);
  const id = createRequest(db, { kind: "permission", sessionId: String(input.session_id ?? ""), taskId: o.taskId, projectPath: o.projectPath, ttlMs: el.ttlMs,
    payload: { tool_name: String(input.tool_name ?? "tool"), tool_input: (input.tool_input ?? {}) as Record<string, unknown>, client: o.client, context: lastAssistantText(input) } });
  const ans = (await waitForAnswer(db, id)) as { decision?: string; message?: string } | null;
  if (ans?.decision === "allow") {
    emit({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
  } else if (ans?.decision === "deny") {
    emit({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: ans.message ? `The user denied this from their phone and said: ${ans.message}` : "The user denied this from their phone." } } });
  } else if (el.managed) {
    emit({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "No answer from the user (they are away). Do not retry this action; finish what you can and report outcome needs_input." } } });
  }
  // interactive + no answer: no output, the dialog on the Mac stays open
}

async function onAskUser(db: DB, input: Record<string, unknown>, session: SessionRow | null) {
  const el = remoteEligible(db);
  if (!el.ok) return;
  const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
  const questions = Array.isArray(toolInput.questions) ? toolInput.questions : [];
  if (!questions.length) return;
  const o = origin(session);
  const id = createRequest(db, { kind: "question", sessionId: String(input.session_id ?? ""), taskId: o.taskId, projectPath: o.projectPath, ttlMs: el.ttlMs, payload: { questions, client: o.client, context: lastAssistantText(input) } });
  const ans = (await waitForAnswer(db, id)) as { answers?: Record<string, string> } | null;
  if (ans?.answers) {
    emit({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { ...toolInput, answers: ans.answers } } });
  }
}

/** Away mode: when your interactive session finishes a turn, send its last message; your reply continues the conversation. */
async function onAwayStop(db: DB, input: Record<string, unknown>, session: SessionRow) {
  if (session.managed_task_id || process.env.CQ_TASK_ID) return;
  if (!loadConfig().remoteAwayStop) return;
  const el = remoteEligible(db);
  if (!el.ok) return;
  const msg = typeof input.last_assistant_message === "string" ? input.last_assistant_message : "";
  if (!msg.trim()) return;
  const id = createRequest(db, { kind: "stop", sessionId: session.session_id, taskId: null, projectPath: session.project_path, ttlMs: el.ttlMs, payload: { message: msg.slice(0, 6000), client: session.client } });
  const ans = (await waitForAnswer(db, id)) as { reply?: string } | null;
  if (ans?.reply) emit({ decision: "block", reason: `The user replied from their phone (Telegram): ${ans.reply}` });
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
