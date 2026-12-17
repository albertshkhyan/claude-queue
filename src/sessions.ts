import { type DB, now } from "./db.js";
import { detectProjectRoot } from "./projects.js";

export type SessionState = "active" | "busy" | "waiting" | "idle" | "error" | "interrupted" | "ended";

export interface SessionRow {
  session_id: string;
  cwd: string | null;
  project_path: string | null;
  client: string | null;
  managed_task_id: number | null;
  state: SessionState;
  last_event: string | null;
  last_event_at: number;
  started_at: number;
  handoff_task_id: number | null;
  detail: string | null;
}

/** Map an official hook event (+ payload) to an observed session state. */
export function stateForEvent(event: string, input: Record<string, unknown>): SessionState | null {
  switch (event) {
    case "SessionStart": return "active";
    case "UserPromptSubmit":
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure":
    case "SubagentStart":
      return "busy";
    case "PermissionRequest":
      return "waiting";
    case "Notification": {
      const nt = String(input.notification_type ?? "");
      if (["permission_prompt", "elicitation_dialog", "elicitation_url_dialog", "agent_needs_input"].includes(nt)) return "waiting";
      if (nt === "idle_prompt") return "idle";
      return null;
    }
    case "Stop": {
      // Stop = Claude finished *responding*. Background tasks may still be running.
      const bg = input.background_tasks;
      return Array.isArray(bg) && bg.length > 0 ? "busy" : "idle";
    }
    case "StopFailure": return "error";
    case "Interrupt": return "interrupted";
    case "SessionEnd": return "ended";
    default: return null;
  }
}

export function recordHookEvent(db: DB, event: string, input: Record<string, unknown>, env: NodeJS.ProcessEnv): SessionRow | null {
  const sessionId = typeof input.session_id === "string" ? input.session_id : null;
  if (!sessionId) return null;
  const state = stateForEvent(event, input);
  const cwd = typeof input.cwd === "string" ? input.cwd : env.CLAUDE_PROJECT_DIR ?? null;
  const projectPath = env.CLAUDE_PROJECT_DIR ? detectProjectRoot(env.CLAUDE_PROJECT_DIR) : cwd ? detectProjectRoot(cwd) : null;
  const managed = env.CQ_TASK_ID ? Number(env.CQ_TASK_ID) : null;
  const client = env.CLAUDE_CODE_ENTRYPOINT ?? null;
  const t = now();
  let detail: string | null = null;
  if (event === "StopFailure") detail = String(input.error ?? "unknown");
  else if (event === "Interrupt") detail = `${String(input.source ?? "")}/${String(input.reason ?? "")}`;
  else if (event === "Notification") detail = String(input.notification_type ?? "");
  else if (event === "SessionEnd") detail = String(input.reason ?? "");
  const existing = db.prepare("SELECT * FROM sessions WHERE session_id=?").get(sessionId) as SessionRow | undefined;
  if (!existing) {
    db.prepare(`INSERT INTO sessions(session_id,cwd,project_path,client,managed_task_id,state,last_event,last_event_at,started_at,detail) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(sessionId, cwd, projectPath, client, managed, state ?? "active", event, t, t, detail);
  } else {
    db.prepare(`UPDATE sessions SET cwd=COALESCE(?,cwd), project_path=COALESCE(?,project_path), client=COALESCE(?,client),
      managed_task_id=COALESCE(?,managed_task_id), state=COALESCE(?,state), last_event=?, last_event_at=?, detail=COALESCE(?,detail) WHERE session_id=?`)
      .run(cwd, projectPath, client, managed, state, event, t, detail, sessionId);
  }
  return db.prepare("SELECT * FROM sessions WHERE session_id=?").get(sessionId) as unknown as SessionRow;
}

/**
 * Projects where a non-queue (interactive) Claude session is doing or about to do work.
 * - busy/waiting within the stale window → blocked (never start a competing worker)
 * - idle/interrupted/error within the grace window → blocked briefly so a quick follow-up from the user wins
 */
export function busyProjects(db: DB, staleMs: number, graceMs: number): Map<string, SessionRow> {
  const t = now();
  const rows = db.prepare("SELECT * FROM sessions WHERE managed_task_id IS NULL AND project_path IS NOT NULL AND state != 'ended'").all() as unknown as SessionRow[];
  const out = new Map<string, SessionRow>();
  for (const r of rows) {
    const age = t - r.last_event_at;
    const busy = (r.state === "busy" || r.state === "waiting") && age < staleMs;
    const recent = (r.state === "idle" || r.state === "interrupted" || r.state === "error") && age < graceMs;
    if ((busy || recent) && r.project_path) out.set(r.project_path, r);
  }
  return out;
}

export function listSessions(db: DB, includeEnded = false): SessionRow[] {
  return db.prepare(`SELECT * FROM sessions ${includeEnded ? "" : "WHERE state != 'ended'"} ORDER BY last_event_at DESC LIMIT 50`).all() as unknown as SessionRow[];
}

/** Drop session rows older than 7 days. */
export function pruneSessions(db: DB) {
  db.prepare("DELETE FROM sessions WHERE last_event_at < ?").run(now() - 7 * 864e5);
}
