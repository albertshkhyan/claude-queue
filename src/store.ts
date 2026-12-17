import { type DB, tx, now, kvGet, kvSet } from "./db.js";
import { type Status, canTransition, isStatus, EDITABLE, ACTIVE, DEP_FAILED, TERMINAL } from "./state.js";
import { projectId, projectName, detectProjectRoot, isValidProjectDir } from "./projects.js";

export type Mode = "managed" | "manual" | "same-session";
export type Scope = "normal" | "read-only" | "docs-only";
export type VerifyPolicy = "default" | "on" | "off";

export interface Task {
  id: number;
  project_id: string;
  project_path: string;
  title: string;
  prompt: string;
  status: Status;
  priority: number;
  position: number;
  mode: Mode;
  scope: Scope;
  verify_policy: VerifyPolicy;
  source: string;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  completed_at: number | null;
  attempt: number;
  retry_count: number;
  max_retries: number;
  next_retry_at: number | null;
  approved: number;
  session_id: string | null;
  lease_owner: string | null;
  lease_expires_at: number | null;
  activity: string | null;
  summary: string | null;
  report_json: string | null;
  verification_json: string | null;
  changed_files_json: string | null;
  error: string | null;
  error_kind: string | null;
  blocked_reason: string | null;
  wait_kind: string | null;
  resume_prompt: string | null;
  usage_json: string | null;
}

export interface TaskView extends Task {
  depends_on: number[];
  attachments: { id: number; original_path: string; stored_path: string; sha256: string; size: number }[];
}

export class QueueError extends Error {
  constructor(message: string, public code = "QUEUE_ERROR") { super(message); }
}

export function deriveTitle(prompt: string): string {
  const line = prompt.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? "(empty)";
  return line.length > 80 ? line.slice(0, 77) + "…" : line;
}

/** Heuristic scope inference. Conservative: only marks read-only when no change verbs are present. */
export function inferScope(prompt: string): Scope {
  const p = prompt.toLowerCase();
  const changeVerbs = /\b(fix|implement|change|update|add|create|write|refactor|remove|delete|install|build|rename|migrate|improve|apply)\b/;
  if (/\b(audit|review|analy[sz]e|investigate|inspect)\b/.test(p) && !changeVerbs.test(p)) return "read-only";
  return "normal";
}

// ---------------------------------------------------------------- projects

export function ensureProject(db: DB, path: string): { id: string; path: string; name: string } {
  const id = projectId(path);
  db.prepare("INSERT OR IGNORE INTO projects(id,path,name,created_at) VALUES(?,?,?,?)").run(id, path, projectName(path), now());
  return { id, path, name: projectName(path) };
}

export function listProjects(db: DB) {
  return db.prepare(`
    SELECT p.id, p.path, p.name,
      SUM(CASE WHEN t.status IN ('PENDING','WAITING_FOR_DEPENDENCY') THEN 1 ELSE 0 END) AS queued,
      SUM(CASE WHEN t.status IN ('RUNNING','VERIFYING') THEN 1 ELSE 0 END) AS running,
      SUM(CASE WHEN t.status IN ('FAILED','BLOCKED','WAITING_FOR_APPROVAL','INTERRUPTED') THEN 1 ELSE 0 END) AS attention,
      SUM(CASE WHEN t.status='COMPLETED' THEN 1 ELSE 0 END) AS completed
    FROM projects p LEFT JOIN tasks t ON t.project_id=p.id
    GROUP BY p.id ORDER BY p.name`).all() as unknown as { id: string; path: string; name: string; queued: number; running: number; attention: number; completed: number }[];
}

// ---------------------------------------------------------------- events

export function addEvent(db: DB, taskId: number | null, kind: string, message: string | null, from: Status | null = null, to: Status | null = null) {
  db.prepare("INSERT INTO events(task_id,at,kind,from_status,to_status,message) VALUES(?,?,?,?,?,?)").run(taskId, now(), kind, from, to, message);
}

export function taskEvents(db: DB, taskId: number) {
  return db.prepare("SELECT * FROM events WHERE task_id=? ORDER BY id").all(taskId) as unknown as { id: number; at: number; kind: string; from_status: string | null; to_status: string | null; message: string | null }[];
}

export function changeCounter(db: DB): number {
  const r = db.prepare("SELECT COALESCE(MAX(id),0) AS m FROM events").get() as { m: number };
  return r.m;
}

// ---------------------------------------------------------------- queries

function row(r: unknown): Task {
  const t = r as Task;
  if (!isStatus(t.status)) throw new QueueError(`Corrupt task record #${t.id}: unknown status ${String(t.status)}`, "CORRUPT");
  return { ...t };
}

export function getTask(db: DB, id: number): Task | undefined {
  const r = db.prepare("SELECT * FROM tasks WHERE id=?").get(id);
  return r ? row(r) : undefined;
}

export function mustGet(db: DB, id: number): Task {
  const t = getTask(db, id);
  if (!t) throw new QueueError(`Task #${id} not found`, "NOT_FOUND");
  return t;
}

export function getDeps(db: DB, id: number): number[] {
  return (db.prepare("SELECT depends_on FROM task_deps WHERE task_id=? ORDER BY depends_on").all(id) as { depends_on: number }[]).map((r) => r.depends_on);
}

export function viewTask(db: DB, t: Task): TaskView {
  const attachments = db.prepare("SELECT id, original_path, stored_path, sha256, size FROM attachments WHERE task_id=? ORDER BY id").all(t.id) as unknown as TaskView["attachments"];
  return { ...t, depends_on: getDeps(db, t.id), attachments };
}

export interface ListOpts { projectPath?: string; statuses?: Status[]; search?: string; limit?: number; order?: "queue" | "recent" }

export function listTasks(db: DB, o: ListOpts = {}): Task[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (o.projectPath) { where.push("project_path=?"); args.push(o.projectPath); }
  if (o.statuses?.length) { where.push(`status IN (${o.statuses.map(() => "?").join(",")})`); args.push(...o.statuses); }
  if (o.search) { where.push("(title LIKE ? OR prompt LIKE ? OR summary LIKE ?)"); const s = `%${o.search}%`; args.push(s, s, s); }
  const order = o.order === "recent" ? "COALESCE(completed_at, updated_at) DESC, id DESC" : "priority DESC, position ASC, id ASC";
  const sql = `SELECT * FROM tasks ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${order} ${o.limit ? "LIMIT " + Math.floor(o.limit) : ""}`;
  return (db.prepare(sql).all(...args) as unknown[]).map(row);
}

// ---------------------------------------------------------------- transitions

export interface TransitionOpts {
  /** Only transition if current status is one of these (optimistic guard). */
  from?: Status[];
  /** Only transition if lease owner + attempt match (prevents double processing by stale workers). */
  leaseOwner?: string;
  attempt?: number;
  fields?: Partial<Record<keyof Task, string | number | null>>;
  message?: string;
}

/** Validate and persist a state transition (call inside tx or standalone). Returns the updated task, or null if a guard did not match. */
export function transition(db: DB, id: number, to: Status, o: TransitionOpts = {}): Task | null {
  const t = mustGet(db, id);
  if (o.from && !o.from.includes(t.status)) return null;
  if (o.leaseOwner !== undefined && t.lease_owner !== o.leaseOwner) return null;
  if (o.attempt !== undefined && t.attempt !== o.attempt) return null;
  if (!canTransition(t.status, to)) throw new QueueError(`Invalid transition for #${id}: ${t.status} → ${to}`, "INVALID_TRANSITION");
  const fields: Record<string, string | number | null> = { ...(o.fields ?? {}), status: to, updated_at: now() };
  if (TERMINAL.has(to) || to === "FAILED") fields.completed_at = fields.completed_at ?? now();
  if (!ACTIVE.has(to)) { fields.lease_owner = null; fields.lease_expires_at = null; }
  const keys = Object.keys(fields);
  const guardSql = " AND status=?" + (o.leaseOwner !== undefined ? " AND lease_owner IS ?" : "") + (o.attempt !== undefined ? " AND attempt=?" : "");
  const guardArgs: (string | number | null)[] = [t.status];
  if (o.leaseOwner !== undefined) guardArgs.push(o.leaseOwner);
  if (o.attempt !== undefined) guardArgs.push(o.attempt);
  const res = db.prepare(`UPDATE tasks SET ${keys.map((k) => `${k}=?`).join(",")} WHERE id=?${guardSql}`)
    .run(...keys.map((k) => fields[k] as string | number | null), id, ...guardArgs);
  if (Number(res.changes) !== 1) return null;
  addEvent(db, id, "transition", o.message ?? null, t.status, to);
  return mustGet(db, id);
}

export function updateFields(db: DB, id: number, fields: Partial<Record<keyof Task, string | number | null>>) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  db.prepare(`UPDATE tasks SET ${keys.map((k) => `${k}=?`).join(",")}, updated_at=? WHERE id=?`)
    .run(...keys.map((k) => (fields as Record<string, string | number | null>)[k]), now(), id);
}

// ---------------------------------------------------------------- add / edit

export interface AddInput {
  cwd: string;
  prompt: string;
  title?: string;
  priority?: number;
  dependsOn?: number[];
  mode?: Mode;
  scope?: Scope;
  verifyPolicy?: VerifyPolicy;
  maxRetries?: number;
  source?: string;
  /** Called inside the transaction to store attachments; must throw to abort. */
  attach?: (taskId: number) => { original: string; stored: string; sha256: string; size: number }[];
}

export function addTask(db: DB, input: AddInput, defaultMaxRetries = 2): TaskView {
  if (typeof input.prompt !== "string" || input.prompt.trim() === "") throw new QueueError("Prompt is empty", "BAD_INPUT");
  if (input.prompt.length > 200_000) throw new QueueError("Prompt is too long (max 200k chars)", "BAD_INPUT");
  const projectPath = detectProjectRoot(input.cwd);
  if (!isValidProjectDir(projectPath)) throw new QueueError(`Project directory does not exist: ${projectPath}`, "BAD_PROJECT");
  return tx(db, () => {
    const proj = ensureProject(db, projectPath);
    const pos = (db.prepare("SELECT COALESCE(MAX(position),0)+1 AS p FROM tasks").get() as { p: number }).p;
    const t = now();
    const res = db.prepare(`INSERT INTO tasks(project_id,project_path,title,prompt,status,priority,position,mode,scope,verify_policy,source,created_at,updated_at,max_retries)
      VALUES(?,?,?,?, 'PENDING', ?,?,?,?,?,?,?,?,?)`).run(
      proj.id, projectPath, input.title?.trim() || deriveTitle(input.prompt), input.prompt,
      input.priority ?? 0, pos, input.mode ?? "managed", input.scope ?? inferScope(input.prompt),
      input.verifyPolicy ?? "default", input.source ?? "cli", t, t, input.maxRetries ?? defaultMaxRetries);
    const id = Number(res.lastInsertRowid);
    addEvent(db, id, "created", `source=${input.source ?? "cli"}`, null, "PENDING");
    if (input.dependsOn?.length) setDepsInTx(db, id, input.dependsOn);
    if (input.attach) {
      for (const a of input.attach(id)) {
        db.prepare("INSERT INTO attachments(task_id,original_path,stored_path,sha256,size,created_at) VALUES(?,?,?,?,?,?)").run(id, a.original, a.stored, a.sha256, a.size, now());
      }
    }
    refreshDependencies(db);
    return viewTask(db, mustGet(db, id));
  });
}

function setDepsInTx(db: DB, id: number, deps: number[]) {
  const uniq = [...new Set(deps)];
  for (const d of uniq) {
    if (d === id) throw new QueueError(`Task #${id} cannot depend on itself`, "CYCLE");
    if (!getTask(db, d)) throw new QueueError(`Dependency #${d} does not exist`, "NOT_FOUND");
  }
  db.prepare("DELETE FROM task_deps WHERE task_id=?").run(id);
  for (const d of uniq) db.prepare("INSERT INTO task_deps(task_id,depends_on) VALUES(?,?)").run(id, d);
  if (hasCycle(db, id)) throw new QueueError(`Dependencies of #${id} would create a cycle`, "CYCLE");
}

export function setDeps(db: DB, id: number, deps: number[]) {
  tx(db, () => {
    const t = mustGet(db, id);
    if (!EDITABLE.has(t.status)) throw new QueueError(`Task #${id} is ${t.status}; dependencies can no longer change`, "NOT_EDITABLE");
    setDepsInTx(db, id, deps);
    addEvent(db, id, "deps", `depends on ${deps.join(",") || "nothing"}`);
    refreshDependencies(db);
  });
}

/** DFS from `start` along depends_on edges; a cycle exists if we can return to start. */
export function hasCycle(db: DB, start: number): boolean {
  const edges = db.prepare("SELECT depends_on FROM task_deps WHERE task_id=?");
  const seen = new Set<number>();
  const stack = (edges.all(start) as { depends_on: number }[]).map((r) => r.depends_on);
  while (stack.length) {
    const n = stack.pop()!;
    if (n === start) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    for (const r of edges.all(n) as { depends_on: number }[]) stack.push(r.depends_on);
  }
  return false;
}

export function editTask(db: DB, id: number, prompt: string): Task {
  if (!prompt.trim()) throw new QueueError("Prompt is empty", "BAD_INPUT");
  return tx(db, () => {
    const t = mustGet(db, id);
    if (!EDITABLE.has(t.status)) throw new QueueError(`Task #${id} is ${t.status}; only queued, blocked or failed tasks can be edited`, "NOT_EDITABLE");
    updateFields(db, id, { prompt, title: deriveTitle(prompt), scope: inferScope(prompt) });
    addEvent(db, id, "edited", null);
    return mustGet(db, id);
  });
}

// ---------------------------------------------------------------- ordering

export function setPriority(db: DB, id: number, priority: number): Task {
  return tx(db, () => {
    const t = mustGet(db, id);
    if (TERMINAL.has(t.status) || ACTIVE.has(t.status)) throw new QueueError(`Task #${id} is ${t.status}`, "NOT_EDITABLE");
    updateFields(db, id, { priority });
    addEvent(db, id, "priority", String(priority));
    return mustGet(db, id);
  });
}

/** Move a queued task to a 1-based position within its project's queued tasks (same priority band ordering applies). */
export function moveTask(db: DB, id: number, position: number): Task {
  return tx(db, () => {
    const t = mustGet(db, id);
    if (!["PENDING", "WAITING_FOR_DEPENDENCY", "PAUSED"].includes(t.status)) throw new QueueError(`Task #${id} is ${t.status}; only queued tasks can be moved`, "NOT_EDITABLE");
    const queued = listTasks(db, { projectPath: t.project_path, statuses: ["PENDING", "WAITING_FOR_DEPENDENCY", "PAUSED"] }).filter((x) => x.id !== id);
    const idx = Math.max(0, Math.min(queued.length, Math.floor(position) - 1));
    const before = queued[idx - 1];
    const after = queued[idx];
    // Adopt neighbour priority so the move is visible regardless of priority bands.
    const priority = (after ?? before)?.priority ?? t.priority;
    let pos: number;
    if (before && after) pos = (before.position + after.position) / 2;
    else if (after) pos = after.position - 1;
    else if (before) pos = before.position + 1;
    else pos = t.position;
    updateFields(db, id, { position: pos, priority });
    addEvent(db, id, "moved", `to position ${idx + 1}`);
    return mustGet(db, id);
  });
}

// ---------------------------------------------------------------- user actions

function act(db: DB, id: number, to: Status, allowed: Status[], msg: string, fields: TransitionOpts["fields"] = {}) {
  return tx(db, () => {
    const t = mustGet(db, id);
    if (!allowed.includes(t.status)) throw new QueueError(`Task #${id} is ${t.status}; cannot ${msg}`, "INVALID_TRANSITION");
    const r = transition(db, id, to, { from: [t.status], fields, message: msg });
    if (!r) throw new QueueError(`Task #${id} changed concurrently; try again`, "CONFLICT");
    refreshDependencies(db);
    return r;
  });
}

export const removeTask = (db: DB, id: number) =>
  act(db, id, "CANCELLED", ["PENDING", "WAITING_FOR_DEPENDENCY", "PAUSED", "BLOCKED", "WAITING_FOR_APPROVAL", "FAILED", "INTERRUPTED"], "remove (cancel)");

export const skipTask = (db: DB, id: number) =>
  act(db, id, "SKIPPED", ["PENDING", "WAITING_FOR_DEPENDENCY", "PAUSED", "BLOCKED", "WAITING_FOR_APPROVAL", "FAILED", "INTERRUPTED"], "skip");

export const holdTask = (db: DB, id: number) =>
  act(db, id, "PAUSED", ["PENDING", "WAITING_FOR_DEPENDENCY"], "hold");

export const releaseTask = (db: DB, id: number) =>
  act(db, id, "PENDING", ["PAUSED"], "release");

/** Manual retry: also used to resume INTERRUPTED tasks after inspection. Resets automatic retry budget. */
export function retryTask(db: DB, id: number) {
  const t = mustGet(db, id);
  // An interrupted task with a known session continues that session, after checking what was already done.
  const resume = t.status === "INTERRUPTED" && t.session_id
    ? "Your previous run of this task was interrupted (worker stopped, crash or restart). Check the current state of the files (e.g. git status / git diff) before doing anything, then finish the task without redoing completed steps."
    : t.resume_prompt;
  return act(db, id, "PENDING", ["FAILED", "INTERRUPTED", "BLOCKED", "WAITING_FOR_APPROVAL"], "retry",
    { error: null, error_kind: null, blocked_reason: null, wait_kind: null, next_retry_at: null, retry_count: 0, activity: null, resume_prompt: resume });
}

/** Approve a task waiting for a decision. For a question/permission wait, the optional text is sent to the same session on resume. */
export function approveTask(db: DB, id: number, answer?: string) {
  const t = mustGet(db, id);
  const resume = t.wait_kind === "question" || t.wait_kind === "permission"
    ? (answer?.trim() || (t.wait_kind === "permission" ? "The required permission has been granted. Continue the task." : "Proceed with your best judgement."))
    : null;
  return act(db, id, "PENDING", ["WAITING_FOR_APPROVAL"], answer ? "answered" : "approve",
    { approved: 1, blocked_reason: null, error: null, error_kind: null, wait_kind: null, resume_prompt: resume });
}

/** Accept a task's result after human review (no completion report, partial, failed verification, interrupted). */
export const acceptTask = (db: DB, id: number) =>
  act(db, id, "COMPLETED", ["WAITING_FOR_APPROVAL", "FAILED", "INTERRUPTED"], "accepted by user after review", { wait_kind: null, blocked_reason: null });

/** Delete finished tasks from history (COMPLETED/CANCELLED/SKIPPED), optionally per project. */
export function clearHistory(db: DB, projectPath?: string): number {
  return tx(db, () => {
    const ids = listTasks(db, { projectPath, statuses: ["COMPLETED", "CANCELLED", "SKIPPED"] }).map((t) => t.id);
    // Keep tasks that others still depend on (their summaries feed dependents).
    const needed = new Set((db.prepare(`SELECT depends_on FROM task_deps d JOIN tasks t ON t.id=d.task_id WHERE t.status NOT IN ('COMPLETED','CANCELLED','SKIPPED')`).all() as { depends_on: number }[]).map((r) => r.depends_on));
    let n = 0;
    for (const id of ids) {
      if (needed.has(id)) continue;
      db.prepare("DELETE FROM tasks WHERE id=?").run(id);
      n++;
    }
    addEvent(db, null, "clear", `removed ${n} finished tasks`);
    return n;
  });
}

// ---------------------------------------------------------------- pause

export function isPaused(db: DB): boolean { return kvGet(db, "paused") === "1"; }
export function setPaused(db: DB, paused: boolean, reason?: string) {
  tx(db, () => {
    kvSet(db, "paused", paused ? "1" : "0");
    kvSet(db, "paused_reason", paused ? reason ?? "paused by user" : "");
    addEvent(db, null, paused ? "paused" : "resumed", reason ?? null);
  });
}
export function pausedReason(db: DB): string { return kvGet(db, "paused_reason") ?? ""; }

// ---------------------------------------------------------------- dependencies

/** Recompute PENDING / WAITING_FOR_DEPENDENCY / dependency-BLOCKED states. Call inside tx. */
export function refreshDependencies(db: DB): void {
  const candidates = listTasks(db, { statuses: ["PENDING", "WAITING_FOR_DEPENDENCY", "BLOCKED"] });
  for (const t of candidates) {
    if (t.status === "BLOCKED" && !(t.blocked_reason ?? "").startsWith("dependency")) continue;
    const deps = getDeps(db, t.id).map((d) => getTask(db, d)).filter((d): d is Task => !!d);
    const failed = deps.find((d) => DEP_FAILED.has(d.status));
    const allDone = deps.every((d) => d.status === "COMPLETED");
    if (failed) {
      if (t.status !== "BLOCKED") transition(db, t.id, "BLOCKED", { from: [t.status], fields: { blocked_reason: `dependency #${failed.id} is ${failed.status}` }, message: `dependency #${failed.id} ${failed.status}` });
      else if (t.blocked_reason !== `dependency #${failed.id} is ${failed.status}`) updateFields(db, t.id, { blocked_reason: `dependency #${failed.id} is ${failed.status}` });
    } else if (allDone) {
      if (t.status !== "PENDING") transition(db, t.id, "PENDING", { from: [t.status], fields: { blocked_reason: null }, message: "dependencies satisfied" });
    } else if (t.status !== "WAITING_FOR_DEPENDENCY") {
      transition(db, t.id, "WAITING_FOR_DEPENDENCY", { from: [t.status], fields: { blocked_reason: null }, message: "waiting for dependencies" });
    }
  }
}

// ---------------------------------------------------------------- claiming

export interface ClaimOpts {
  workerId: string;
  leaseMs: number;
  /** Projects where an interactive (non-managed) session is busy, waiting or just went idle. */
  busyProjects: Set<string>;
  /** Projects whose execution is reserved by same-session handoff. */
  excludeProjects?: Set<string>;
}

export interface ClaimResult { task?: Task; skipped: { id: number; reason: string }[]; approvalsRequested: number[] }

/**
 * Atomically claim the next eligible task. One task per project at a time; global order is
 * priority DESC, position ASC. Uses BEGIN IMMEDIATE so two workers cannot claim the same task.
 */
export function claimNext(db: DB, o: ClaimOpts): ClaimResult {
  return tx(db, () => {
    const out: ClaimResult = { skipped: [], approvalsRequested: [] };
    refreshDependencies(db);
    if (isPaused(db)) return out;
    const activeProjects = new Set((db.prepare("SELECT DISTINCT project_path FROM tasks WHERE status IN ('RUNNING','VERIFYING')").all() as { project_path: string }[]).map((r) => r.project_path));
    // A project halts while it has a task awaiting a human decision (approval/answer).
    const haltedProjects = new Set((db.prepare("SELECT DISTINCT project_path FROM tasks WHERE status='WAITING_FOR_APPROVAL'").all() as { project_path: string }[]).map((r) => r.project_path));
    const t0 = now();
    for (const t of listTasks(db, { statuses: ["PENDING"] })) {
      if (t.next_retry_at && t.next_retry_at > t0) { out.skipped.push({ id: t.id, reason: "backoff" }); continue; }
      if (activeProjects.has(t.project_path)) { out.skipped.push({ id: t.id, reason: "project busy (queue task running)" }); continue; }
      if (haltedProjects.has(t.project_path)) { out.skipped.push({ id: t.id, reason: "project waiting for approval" }); continue; }
      if (o.busyProjects.has(t.project_path)) { out.skipped.push({ id: t.id, reason: "interactive Claude session active in project" }); continue; }
      if (o.excludeProjects?.has(t.project_path)) { out.skipped.push({ id: t.id, reason: "reserved for same-session handoff" }); continue; }
      if (t.mode === "same-session") { out.skipped.push({ id: t.id, reason: "same-session task (runs via Stop hook)" }); continue; }
      if (!isValidProjectDir(t.project_path)) {
        transition(db, t.id, "BLOCKED", { from: ["PENDING"], fields: { blocked_reason: "project path missing", error_kind: "invalid_project" }, message: "project path missing" });
        continue;
      }
      if (t.mode === "manual" && !t.approved) {
        transition(db, t.id, "WAITING_FOR_APPROVAL", { from: ["PENDING"], fields: { blocked_reason: "manual review: approve to run", wait_kind: "manual" }, message: "manual-review mode" });
        out.approvalsRequested.push(t.id);
        haltedProjects.add(t.project_path);
        continue;
      }
      const claimed = transition(db, t.id, "RUNNING", {
        from: ["PENDING"],
        fields: { lease_owner: o.workerId, lease_expires_at: t0 + o.leaseMs, started_at: t0, attempt: t.attempt + 1, activity: "starting", error: null, error_kind: null, next_retry_at: null },
        message: `claimed by ${o.workerId}`,
      });
      if (claimed) { out.task = claimed; return out; }
    }
    return out;
  });
}

export function renewLease(db: DB, id: number, workerId: string, attempt: number, leaseMs: number): boolean {
  const r = db.prepare("UPDATE tasks SET lease_expires_at=? WHERE id=? AND lease_owner=? AND attempt=? AND status IN ('RUNNING','VERIFYING')").run(now() + leaseMs, id, workerId, attempt);
  return Number(r.changes) === 1;
}

/**
 * Mark tasks whose lease expired (worker died, Mac rebooted, process killed) as INTERRUPTED.
 * They are never restarted automatically: the user inspects and runs `cq retry <id>`.
 */
export function recoverExpired(db: DB, liveWorkerIds: Set<string>): number[] {
  return tx(db, () => {
    const out: number[] = [];
    const t0 = now();
    for (const t of listTasks(db, { statuses: ["RUNNING", "VERIFYING"] })) {
      if (t.mode === "same-session") continue; // tracked via sessions table instead
      const expired = (t.lease_expires_at ?? 0) < t0;
      if (!expired || (t.lease_owner && liveWorkerIds.has(t.lease_owner))) continue;
      const r = transition(db, t.id, "INTERRUPTED", {
        from: [t.status],
        fields: { error: `worker ${t.lease_owner ?? "?"} stopped while task was ${t.status}`, error_kind: "interrupted", activity: null },
        message: "lease expired; not restarted automatically",
      });
      if (r) out.push(t.id);
    }
    refreshDependencies(db);
    return out;
  });
}
