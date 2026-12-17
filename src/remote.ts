/**
 * Remote decisions: a hook process files a request (permission / question / "Claude stopped, reply?"),
 * the Telegram bridge (inside the worker) shows it with buttons, and the hook waits for the answer.
 * The database is the only channel between them, so only one process ever polls Telegram.
 */
import { type DB, now, kvGet, kvSet, tx } from "./db.js";

export type RequestKind = "permission" | "question" | "stop";
export type RequestStatus = "pending" | "answered" | "expired" | "cancelled";

export interface RemoteRequest {
  id: number;
  kind: RequestKind;
  session_id: string | null;
  task_id: number | null;
  project_path: string | null;
  payload: string;          // JSON (tool_name/tool_input, questions, or last message)
  status: RequestStatus;
  answer: string | null;    // JSON
  tg_message_ids: string | null;
  closed_noted: number;
  created_at: number;
  expires_at: number;
}


export function createRequest(db: DB, r: { kind: RequestKind; sessionId: string | null; taskId: number | null; projectPath: string | null; payload: unknown; ttlMs: number }): number {
  const res = db.prepare("INSERT INTO remote_requests(kind,session_id,task_id,project_path,payload,created_at,expires_at) VALUES(?,?,?,?,?,?,?)")
    .run(r.kind, r.sessionId, r.taskId, r.projectPath, JSON.stringify(r.payload), now(), now() + r.ttlMs);
  return Number(res.lastInsertRowid);
}

export function getRequest(db: DB, id: number): RemoteRequest | undefined {
  return db.prepare("SELECT * FROM remote_requests WHERE id=?").get(id) as RemoteRequest | undefined;
}

/** Record an answer once; later or concurrent answers are ignored. Returns true if this call answered it. */
export function answerRequest(db: DB, id: number, answer: unknown): boolean {
  const r = db.prepare("UPDATE remote_requests SET status='answered', answer=? WHERE id=? AND status='pending' AND expires_at > ?").run(JSON.stringify(answer), id, now());
  return Number(r.changes) === 1;
}

export function pendingRequests(db: DB): RemoteRequest[] {
  return db.prepare("SELECT * FROM remote_requests WHERE status='pending' ORDER BY id").all() as unknown as RemoteRequest[];
}

/** Expire overdue requests, then return expired/cancelled ones the user hasn't been told about yet (marking them noted). */
export function closedUnnoted(db: DB): RemoteRequest[] {
  return tx(db, () => {
    db.prepare("UPDATE remote_requests SET status='expired' WHERE status='pending' AND expires_at <= ?").run(now());
    const rows = db.prepare("SELECT * FROM remote_requests WHERE status IN ('expired','cancelled') AND closed_noted=0").all() as unknown as RemoteRequest[];
    db.prepare("UPDATE remote_requests SET closed_noted=1 WHERE status IN ('expired','cancelled') AND closed_noted=0").run();
    return rows;
  });
}

/** The turn ended (or a new prompt came) → the session's open requests were decided on the Mac. */
export function cancelSessionRequests(db: DB, sessionId: string) {
  db.prepare("UPDATE remote_requests SET status='cancelled' WHERE session_id=? AND status='pending'").run(sessionId);
}

/** A tool call already ran → only the request for that exact call was decided on the Mac (parallel calls stay open). */
export function cancelMatchingToolRequest(db: DB, sessionId: string, toolName: string, toolInput: unknown) {
  const key = JSON.stringify(toolInput ?? {});
  for (const r of db.prepare("SELECT id, kind, payload FROM remote_requests WHERE session_id=? AND status='pending'").all(sessionId) as { id: number; kind: string; payload: string }[]) {
    const p = JSON.parse(r.payload) as { tool_name?: string; tool_input?: unknown };
    const same = r.kind === "permission" ? p.tool_name === toolName && JSON.stringify(p.tool_input ?? {}) === key : r.kind === "question" && toolName === "AskUserQuestion";
    if (same) db.prepare("UPDATE remote_requests SET status='cancelled' WHERE id=? AND status='pending'").run(r.id);
  }
}

export function cancelRequest(db: DB, id: number) {
  db.prepare("UPDATE remote_requests SET status='cancelled' WHERE id=? AND status='pending'").run(id);
}

/** Poll until answered or expired. Never throws; returns null on timeout/cancel. */
export async function waitForAnswer(db: DB, id: number, pollMs = 500): Promise<unknown | null> {
  for (;;) {
    const r = getRequest(db, id);
    if (!r) return null;
    if (r.status === "answered") return r.answer ? JSON.parse(r.answer) : null;
    if (r.status !== "pending") return null;
    if (r.expires_at <= now()) { db.prepare("UPDATE remote_requests SET status='expired' WHERE id=? AND status='pending'").run(id); return null; }
    await new Promise((res) => setTimeout(res, pollMs));
  }
}

// ---------------------------------------------------------------- away mode

export function isAway(db: DB): boolean { return kvGet(db, "away") === "1"; }
export function setAway(db: DB, away: boolean) { kvSet(db, "away", away ? "1" : "0"); }

/** One-line, human-readable description of a tool call for an approval message. */
export function describeToolCall(tool: string, input: Record<string, unknown>): string {
  const s = (v: unknown, n = 900) => String(v ?? "").slice(0, n);
  switch (tool) {
    case "Bash": return `Run command:\n${s(input.command)}${input.description ? `\n(${s(input.description, 200)})` : ""}`;
    case "Edit": case "MultiEdit": return `Edit file: ${s(input.file_path)}`;
    case "Write": return `Write file: ${s(input.file_path)} (${String(input.content ?? "").length} chars)`;
    case "NotebookEdit": return `Edit notebook: ${s(input.notebook_path)}`;
    case "WebFetch": return `Fetch URL: ${s(input.url)}`;
    case "WebSearch": return `Web search: ${s(input.query)}`;
    case "Read": return `Read file: ${s(input.file_path)}`;
    default: return `${tool}: ${s(JSON.stringify(input), 900)}`;
  }
}
