import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { writeFileSync, readFileSync, existsSync, unlinkSync } from "node:fs";
import { type DB, tx, now, kvGet, kvSet } from "./db.js";
import { loadConfig, projectConfig, type Config } from "./config.js";
import { paths, taskLogPath } from "./paths.js";
import {
  type Task, claimNext, renewLease, recoverExpired, transition, updateFields, getTask, mustGet, viewTask,
  getDeps, addEvent, setPaused, isPaused, refreshDependencies, listTasks,
} from "./store.js";
import { busyProjects, pruneSessions } from "./sessions.js";
import { type ExecutionProvider, type RunResult, ClaudeCliProvider } from "./provider.js";
import { buildPrompt, parseReport, resumePrompt, systemAppend, type CompletionReport } from "./report.js";
import { gitSnapshot, changedFiles, scopeViolations, detectChecks, runCheck, type GitSnapshot, type CheckResult, type Check } from "./verify.js";
import { checkStoredAttachments, attachmentDir } from "./attachments.js";
import { notify } from "./notify.js";

export interface WorkerOptions {
  provider?: ExecutionProvider;
  /** Run the Telegram bridge inside this worker (default: true unless exitWhenIdle). */
  telegram?: boolean;
  /** Exit when no task is runnable (used by tests and `cq worker --once`). */
  exitWhenIdle?: boolean;
  log?: (msg: string) => void;
}

const TRANSIENT = new Set(["network", "server", "crash", "spawn"]);

export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** IDs of workers whose heartbeat is fresh and (on this host) whose process is alive. */
export function liveWorkers(db: DB, staleMs: number): Set<string> {
  const rows = db.prepare("SELECT * FROM workers WHERE status='running'").all() as { id: string; pid: number; host: string; heartbeat_at: number }[];
  const out = new Set<string>();
  for (const w of rows) {
    const fresh = now() - w.heartbeat_at < staleMs;
    const alive = w.host !== hostname() || pidAlive(w.pid);
    if (fresh && alive) out.add(w.id);
  }
  return out;
}

export function workerStatus(db: DB, staleMs = 30_000) {
  const live = liveWorkers(db, staleMs);
  const rows = db.prepare("SELECT * FROM workers ORDER BY heartbeat_at DESC LIMIT 5").all() as { id: string; pid: number; host: string; started_at: number; heartbeat_at: number; status: string }[];
  return { online: live.size > 0, live: [...live], recent: rows };
}

export class Worker {
  readonly id = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  private stopping = false;
  private current: { task: Task; cancel: (r: string) => void } | null = null;
  private hadWork = false;
  private log: (m: string) => void;
  private provider: ExecutionProvider;
  private wake: (() => void) | null = null;

  constructor(private db: DB, private opts: WorkerOptions = {}) {
    this.log = opts.log ?? ((m) => process.stdout.write(`[${new Date().toISOString()}] ${m}\n`));
    this.provider = opts.provider ?? new ClaudeCliProvider(loadConfig().claudeBin);
  }

  private cfg(): Config { return loadConfig(); }

  /** Register; refuse to start if another live worker exists (one worker serializes the whole queue). */
  register(): void {
    const cfg = this.cfg();
    tx(this.db, () => {
      const live = liveWorkers(this.db, cfg.leaseSeconds * 1000);
      if (live.size > 0) throw new Error(`another worker is already running (${[...live].join(", ")})`);
      this.db.prepare("INSERT INTO workers(id,pid,host,started_at,heartbeat_at,status) VALUES(?,?,?,?,?,'running')").run(this.id, process.pid, hostname(), now(), now());
      addEvent(this.db, null, "worker", `started ${this.id}`);
    });
    if (!process.env.CQ_TEST) writeFileSync(paths.workerPid, String(process.pid), { mode: 0o600 });
  }

  heartbeat(): void {
    this.db.prepare("UPDATE workers SET heartbeat_at=? WHERE id=?").run(now(), this.id);
  }

  requestStop(reason = "worker stopping"): void {
    this.stopping = true;
    if (this.current) this.current.cancel(reason);
    this.wake?.();
  }

  async run(): Promise<void> {
    this.register();
    let bridge: { stop(): void } | null = null;
    if (this.opts.telegram ?? !this.opts.exitWhenIdle) {
      const { TelegramBridge } = await import("./telegram.js");
      const b = new TelegramBridge(this.db, { log: this.log });
      bridge = b;
      void b.run();
    }
    const awake = keepAwake(this.cfg().keepAwake === "always");
    try {
      while (!this.stopping) {
        const cfg = this.cfg();
        this.heartbeat();
        const did = await this.tick(cfg);
        if (!did && this.opts.exitWhenIdle) break;
        if (!did) await this.sleep(cfg.pollMs);
      }
    } finally {
      bridge?.stop();
      awake.stop();
      this.db.prepare("UPDATE workers SET status='stopped', heartbeat_at=? WHERE id=?").run(now(), this.id);
      addEvent(this.db, null, "worker", `stopped ${this.id}`);
      try { if (existsSync(paths.workerPid) && readFileSync(paths.workerPid, "utf8").trim() === String(process.pid)) unlinkSync(paths.workerPid); } catch { /* ignore */ }
    }
  }

  private sleep(ms: number) {
    return new Promise<void>((r) => { const t = setTimeout(r, ms); this.wake = () => { clearTimeout(t); r(); }; });
  }

  /** One scheduling step. Returns true if a task was processed. */
  async tick(cfg: Config): Promise<boolean> {
    const db = this.db;
    // 1. Recovery: leases of dead workers → INTERRUPTED (never auto-restarted).
    for (const id of recoverExpired(db, liveWorkers(db, cfg.leaseSeconds * 1000))) {
      this.log(`task #${id} interrupted (worker lease expired)`);
      notify("Claude Queue: task interrupted", `#${id} was interrupted; inspect and run cq retry ${id}`, cfg.notifications);
    }
    // 2. Usage-limit backoff: unblock tasks whose wait expired.
    tx(db, () => {
      for (const t of listTasks(db, { statuses: ["BLOCKED"] })) {
        if (t.error_kind === "usage_limit" && (t.next_retry_at ?? 0) <= now()) transition(db, t.id, "PENDING", { from: ["BLOCKED"], fields: { blocked_reason: null }, message: "usage-limit wait elapsed" });
      }
      refreshDependencies(db);
    });
    // 3. Same-session tasks that finished in an interactive session need verification.
    const sameSession = listTasks(db, { statuses: ["VERIFYING"] }).find((t) => !t.lease_owner);
    if (sameSession) { await this.verifySameSession(sameSession, cfg); return true; }

    if (isPaused(db)) return false;
    const limitedUntil = Number(kvGet(db, "usage_limited_until") ?? 0);
    if (limitedUntil > now()) return false;
    const runNext = kvGet(db, "run_next") === "1";
    if (!cfg.auto && !runNext) return false;

    const busy = busyProjects(db, cfg.sessionStaleMinutes * 60_000, cfg.idleGraceSeconds * 1000);
    const reserved = new Set(Object.entries(cfg.projects).filter(([, p]) => p.sameSession).map(([k]) => k));
    const claim = claimNext(db, { workerId: this.id, leaseMs: cfg.leaseSeconds * 1000, busyProjects: new Set(busy.keys()), excludeProjects: reserved });
    for (const id of claim.approvalsRequested) notify("Claude Queue: approval needed", `#${id} ${mustGet(db, id).title}`, cfg.notifications);
    if (!claim.task) {
      if (this.hadWork && listTasks(db, { statuses: ["PENDING", "WAITING_FOR_DEPENDENCY", "RUNNING", "VERIFYING"] }).length === 0) {
        this.hadWork = false;
        addEvent(db, null, "queue_empty", null);
        notify("Claude Queue", "Queue is empty", cfg.notifications);
        this.log("queue empty");
      }
      if (Math.random() < 0.01) pruneSessions(db);
      return false;
    }
    if (runNext) kvSet(db, "run_next", "0");
    this.hadWork = true;
    await this.runTask(claim.task, cfg);
    return true;
  }

  async runTask(task: Task, cfg: Config): Promise<void> {
    const db = this.db;
    const pc = projectConfig(cfg, task.project_path);
    const attempt = task.attempt;
    const leaseMs = cfg.leaseSeconds * 1000;
    const view = viewTask(db, task);
    this.log(`task #${task.id} attempt ${attempt} starting: ${task.title}`);

    const guard = { leaseOwner: this.id, attempt };
    const fail = (to: "FAILED" | "BLOCKED" | "WAITING_FOR_APPROVAL" | "INTERRUPTED", fields: Record<string, string | number | null>, message: string) =>
      tx(db, () => { const r = transition(db, task.id, to, { ...guard, from: ["RUNNING", "VERIFYING"], fields: { activity: null, ...fields }, message }); refreshDependencies(db); return r; });

    // Attachments must still be present and intact.
    const problems = checkStoredAttachments(view.attachments);
    if (problems.length) {
      fail("BLOCKED", { error: problems.join("; "), error_kind: "missing_attachment", blocked_reason: "attachment problem" }, "attachments invalid");
      notify("Claude Queue: task blocked", `#${task.id}: ${problems[0]}`, cfg.notifications);
      return;
    }

    const deps = getDeps(db, task.id).map((d) => getTask(db, d)).filter((d): d is Task => !!d).map((d) => ({
      id: d.id, title: d.title, summary: d.summary, changed: d.changed_files_json ? (JSON.parse(d.changed_files_json) as string[]) : [],
    }));

    const resume = !!(task.resume_prompt && task.session_id);
    const sessionId = resume ? task.session_id! : randomUUID();
    const prompt = resume ? resumePrompt(task, task.resume_prompt!) : buildPrompt(view, deps);
    updateFields(db, task.id, { session_id: sessionId, resume_prompt: null, activity: resume ? "resuming session" : "starting Claude" });

    const before = gitSnapshot(task.project_path);
    const env: NodeJS.ProcessEnv = { ...process.env, CQ_TASK_ID: String(task.id), CQ_WORKER: "1", CQ_SESSION_ID: sessionId };
    if (cfg.stripApiKey) delete env.ANTHROPIC_API_KEY;

    let lastActivityWrite = 0;
    const handle = this.provider.run({
      taskId: task.id,
      cwd: task.project_path,
      prompt,
      sessionId: resume ? undefined : sessionId,
      resumeSessionId: resume ? sessionId : undefined,
      systemAppend: systemAppend(),
      permissionMode: task.scope === "read-only" ? "plan" : pc.permissionMode ?? cfg.permissionMode,
      allowedTools: pc.allowedTools ?? cfg.allowedTools,
      addDirs: view.attachments.length ? [attachmentDir(task.id)] : [],
      maxBudgetUsd: cfg.maxBudgetUsd,
      extraArgs: cfg.claudeExtraArgs,
      timeoutMs: cfg.taskTimeoutMinutes * 60_000,
      env,
      logFile: taskLogPath(task.id, attempt),
      onActivity: (a) => { if (Date.now() - lastActivityWrite > 1500) { lastActivityWrite = Date.now(); updateFields(db, task.id, { activity: a }); } },
      onSession: (sid) => updateFields(db, task.id, { session_id: sid }),
    });
    this.current = { task, cancel: handle.cancel };
    const taskAwake = keepAwake(cfg.keepAwake === "tasks");

    // Heartbeat: renew lease, and stop the child if the user cancelled/interrupted the task.
    const hb = setInterval(() => {
      try {
        this.heartbeat();
        const ok = renewLease(db, task.id, this.id, attempt, leaseMs);
        if (!ok) handle.cancel("task state changed by user");
      } catch (e) { this.log(`heartbeat error: ${(e as Error).message}`); }
    }, Math.max(1000, Math.floor(leaseMs / 3)));

    let result: RunResult;
    try { result = await handle.result; } finally { clearInterval(hb); this.current = null; taskAwake.stop(); }

    const after = gitSnapshot(task.project_path);
    const changed = changedFiles(task.project_path, before, after);
    const usage = JSON.stringify({ usage: result.usage, costUsd: result.costUsd, numTurns: result.numTurns, durationMs: result.durationMs });
    updateFields(db, task.id, { usage_json: usage, changed_files_json: JSON.stringify(changed), session_id: result.sessionId ?? sessionId });

    const current = getTask(db, task.id);
    if (!current || current.status !== "RUNNING" || current.lease_owner !== this.id) {
      this.log(`task #${task.id} was changed externally (${current?.status}); leaving it as is`);
      return;
    }
    if (this.stopping && result.errorKind === "cancelled") {
      fail("INTERRUPTED", { error: "worker stopped during task", error_kind: "interrupted" }, "worker stopped");
      return;
    }

    if (result.errorKind) return this.handleError(task, result, changed, cfg);
    return this.handleSuccess(task, result, before, after, changed, cfg);
  }

  private handleError(task: Task, r: RunResult, changed: string[], cfg: Config) {
    const db = this.db;
    const guard = { leaseOwner: this.id, attempt: task.attempt, from: ["RUNNING" as const] };
    const kind = r.errorKind!;
    const msg = r.errorMessage ?? kind;
    this.log(`task #${task.id} error ${kind}: ${msg.slice(0, 200)}`);

    if (kind === "usage_limit") {
      const until = now() + 30 * 60_000;
      tx(db, () => {
        transition(db, task.id, "BLOCKED", { ...guard, fields: { error: msg, error_kind: "usage_limit", blocked_reason: `usage limit; retry after ${new Date(until).toLocaleTimeString()}`, next_retry_at: until, resume_prompt: r.sessionId ? "You hit a usage limit earlier. Continue the task from where you left off." : null, activity: null }, message: "usage limit" });
        kvSet(db, "usage_limited_until", String(until));
      });
      notify("Claude Queue: usage limit", `Queue waits until ${new Date(until).toLocaleTimeString()}`, cfg.notifications);
      return;
    }
    if (kind === "auth") {
      tx(db, () => transition(db, task.id, "BLOCKED", { ...guard, fields: { error: msg, error_kind: "auth", blocked_reason: "authentication failed: run `claude` and /login, then cq retry", activity: null }, message: "auth" }));
      setPaused(db, true, "authentication failed");
      notify("Claude Queue: sign-in needed", "Claude authentication failed; queue paused", cfg.notifications);
      return;
    }
    const canAutoRetry = TRANSIENT.has(kind) && changed.length === 0 && task.retry_count < task.max_retries;
    if (canAutoRetry) {
      const delay = Math.min(15 * 60_000, 30_000 * 2 ** task.retry_count);
      tx(db, () => {
        const f = transition(db, task.id, "FAILED", { ...guard, fields: { error: msg, error_kind: kind, activity: null }, message: `transient ${kind}` });
        if (f) transition(db, task.id, "PENDING", { from: ["FAILED"], fields: { retry_count: task.retry_count + 1, next_retry_at: now() + delay, completed_at: null }, message: `auto-retry ${task.retry_count + 1}/${task.max_retries} in ${Math.round(delay / 1000)}s` });
      });
      return;
    }
    const why = TRANSIENT.has(kind) && changed.length ? "not retried automatically: files were changed before the failure" : undefined;
    tx(db, () => { transition(db, task.id, "FAILED", { ...guard, fields: { error: why ? `${msg}\n(${why})` : msg, error_kind: kind, activity: null }, message: kind }); refreshDependencies(db); });
    this.afterFailure(task, `${kind}: ${msg.slice(0, 120)}`, cfg);
  }

  private afterFailure(task: Task, reason: string, cfg: Config) {
    notify("Claude Queue: task failed", `#${task.id} ${task.title} — ${reason}`, cfg.notifications);
    if (cfg.onError === "pause") setPaused(this.db, true, `task #${task.id} failed (on-error pause)`);
  }

  private async handleSuccess(task: Task, r: RunResult, before: GitSnapshot, after: GitSnapshot, changed: string[], cfg: Config) {
    const db = this.db;
    const guard = { leaseOwner: this.id, attempt: task.attempt };
    const { report, problem } = parseReport(r.resultText, task.id);
    const violations = scopeViolations(task.scope, changed);
    const fields = (extra: Record<string, string | number | null>) => ({ report_json: report ? JSON.stringify(report) : null, summary: report?.summary ?? null, activity: null, ...extra });

    if (violations.length) {
      tx(db, () => transition(db, task.id, "FAILED", { ...guard, from: ["RUNNING"], fields: fields({ error: `scope ${task.scope} violated; changed: ${violations.join(", ")} (changes were kept, nothing reverted)`, error_kind: "scope_violation" }), message: "scope violation" }));
      setPaused(db, true, `task #${task.id} changed files outside its ${task.scope} scope`);
      notify("Claude Queue: scope violation", `#${task.id} changed ${violations.length} file(s) outside scope; queue paused`, cfg.notifications);
      return;
    }
    if (!report) {
      tx(db, () => transition(db, task.id, "WAITING_FOR_APPROVAL", { ...guard, from: ["RUNNING"], fields: fields({ wait_kind: "review", blocked_reason: `no completion evidence: ${problem}. Review, then cq accept ${task.id} or cq retry ${task.id}`, summary: (r.resultText ?? "").slice(0, 1500) }), message: "no completion report" }));
      notify("Claude Queue: review needed", `#${task.id} finished without a completion report`, cfg.notifications);
      return;
    }
    if (report.outcome === "needs_input" || (r.permissionDenials.length > 0 && report.outcome !== "completed")) {
      const isPerm = r.permissionDenials.length > 0 && report.outcome !== "needs_input";
      const q = report.question ?? (isPerm ? `Permission denied for: ${describeDenials(r.permissionDenials)}` : "Claude needs input");
      tx(db, () => transition(db, task.id, "WAITING_FOR_APPROVAL", { ...guard, from: ["RUNNING"], fields: fields({ wait_kind: isPerm ? "permission" : "question", blocked_reason: q }), message: isPerm ? "permission needed" : "question" }));
      notify("Claude Queue: input needed", `#${task.id}: ${q}`, cfg.notifications);
      return;
    }
    if (report.outcome === "blocked") {
      tx(db, () => { transition(db, task.id, "BLOCKED", { ...guard, from: ["RUNNING"], fields: fields({ blocked_reason: `reported blocker: ${report.blockers.join("; ") || report.summary}`, error_kind: "reported_blocked" }), message: "Claude reported blocked" }); refreshDependencies(db); });
      notify("Claude Queue: task blocked", `#${task.id} ${task.title}`, cfg.notifications);
      return;
    }
    if (report.outcome === "failed") {
      tx(db, () => { transition(db, task.id, "FAILED", { ...guard, from: ["RUNNING"], fields: fields({ error: report.summary, error_kind: "reported_failed" }), message: "Claude reported failure" }); refreshDependencies(db); });
      this.afterFailure(task, "Claude reported failure", cfg);
      return;
    }
    if (report.outcome === "partial") {
      tx(db, () => transition(db, task.id, "WAITING_FOR_APPROVAL", { ...guard, from: ["RUNNING"], fields: fields({ wait_kind: "review", blocked_reason: `partial: ${report.remaining_issues.join("; ") || "see report"}` }), message: "partial result" }));
      notify("Claude Queue: review needed", `#${task.id} partially done`, cfg.notifications);
      return;
    }

    // outcome === completed → independent verification
    const v = tx(db, () => transition(db, task.id, "VERIFYING", { ...guard, from: ["RUNNING"], fields: fields({ activity: "running verification" }), message: "Claude reported completed" }));
    if (!v) return;
    const verification = await this.verify(task, report, before, after, changed, cfg);
    this.finishVerification(task, verification, cfg, guard);
  }

  private async verify(task: Task, report: CompletionReport, before: GitSnapshot, _after: GitSnapshot, changed: string[], cfg: Config) {
    const pc = projectConfig(cfg, task.project_path);
    const notes: string[] = [];
    const checks: CheckResult[] = [];
    if (!before.isRepo) notes.push("not a git repository: changed files could not be independently confirmed");
    else {
      const claimed = new Set(report.changed_files);
      if (claimed.size && changed.length === 0) notes.push("report lists changed files but git shows no changes");
      const unreported = changed.filter((f) => !claimed.has(f));
      if (unreported.length) notes.push(`changed but not listed in report: ${unreported.slice(0, 20).join(", ")}`);
      const preexisting = Object.keys(before.files);
      if (preexisting.length) notes.push(`${preexisting.length} file(s) were already uncommitted before the task (left untouched by the queue)`);
    }
    const enabled = task.verify_policy === "on" || (task.verify_policy === "default" && cfg.verify);
    const shouldRun = enabled && task.scope === "normal" && (changed.length > 0 || task.verify_policy === "on" || !before.isRepo);
    if (enabled && !shouldRun) notes.push(task.scope !== "normal" ? `code checks skipped for ${task.scope} task` : "no files changed; code checks skipped");
    if (shouldRun) {
      let list: Check[] = [];
      if (pc.verifyCommands?.length) list = pc.verifyCommands.filter((a) => Array.isArray(a) && a.length).map((argv) => ({ name: argv.join(" "), argv }));
      else if (pc.verifyAutodetect !== false) { const d = detectChecks(task.project_path); list = d.checks; notes.push(...d.notes); }
      if (!list.length) notes.push("no verification commands detected or configured");
      for (const c of list) {
        updateFields(this.db, task.id, { activity: `verifying: ${c.name}` });
        this.heartbeat();
        renewLease(this.db, task.id, this.id, task.attempt, cfg.leaseSeconds * 1000);
        const hb = setInterval(() => { this.heartbeat(); renewLease(this.db, task.id, this.id, task.attempt, cfg.leaseSeconds * 1000); }, 10_000);
        try { checks.push(await runCheck(task.project_path, c, 20 * 60_000)); } finally { clearInterval(hb); }
      }
    }
    return { enabled, checks, notes, reportedChecks: report.verification, changedFiles: changed };
  }

  private finishVerification(task: Task, verification: { checks: CheckResult[]; notes: string[] }, cfg: Config, guard: { leaseOwner?: string; attempt: number }) {
    const db = this.db;
    const failed = verification.checks.filter((c) => c.status !== "pass");
    const vjson = JSON.stringify(verification);
    if (failed.length) {
      tx(db, () => { transition(db, task.id, "FAILED", { ...guard, from: ["VERIFYING"], fields: { verification_json: vjson, error: `verification failed: ${failed.map((f) => `${f.name} (${f.status})`).join(", ")}`, error_kind: "verification", activity: null, resume_prompt: `Verification failed after your changes:\n${failed.map((f) => `$ ${f.command}\n${f.outputTail.slice(-1500)}`).join("\n\n")}\nFix these failures within the original task scope.` }, message: "verification failed" }); refreshDependencies(db); });
      this.afterFailure(task, "verification failed", cfg);
      return;
    }
    tx(db, () => { transition(db, task.id, "COMPLETED", { ...guard, from: ["VERIFYING"], fields: { verification_json: vjson, activity: null }, message: verification.checks.length ? `verified (${verification.checks.length} checks passed)` : "completed (no automated checks ran)" }); refreshDependencies(db); });
    this.log(`task #${task.id} completed`);
    notify("Claude Queue: task done", `#${task.id} ${task.title}`, cfg.notifications);
  }

  /** Verify a task that ran inside an interactive session (same-session mode). */
  private async verifySameSession(task: Task, cfg: Config) {
    const db = this.db;
    const claimed = tx(db, () => {
      const r = db.prepare("UPDATE tasks SET lease_owner=?, lease_expires_at=? WHERE id=? AND status='VERIFYING' AND lease_owner IS NULL").run(this.id, now() + cfg.leaseSeconds * 1000, task.id);
      return Number(r.changes) === 1;
    });
    if (!claimed) return;
    const t = mustGet(db, task.id);
    const snap = kvGet(db, `snap:${task.id}`);
    const before: GitSnapshot = snap ? JSON.parse(snap) : gitSnapshot(t.project_path);
    const afterRaw = kvGet(db, `snap-after:${task.id}`);
    const after: GitSnapshot = afterRaw ? JSON.parse(afterRaw) : gitSnapshot(t.project_path);
    const changed = changedFiles(t.project_path, before, after);
    updateFields(db, t.id, { changed_files_json: JSON.stringify(changed) });
    const report = t.report_json ? (JSON.parse(t.report_json) as CompletionReport) : null;
    if (!report || report.outcome !== "completed") {
      tx(db, () => transition(db, t.id, "WAITING_FOR_APPROVAL", { leaseOwner: this.id, from: ["VERIFYING"], fields: { wait_kind: "review", blocked_reason: report ? `outcome ${report.outcome}` : "no completion report from interactive session" }, message: "same-session review" }));
      return;
    }
    const violations = scopeViolations(t.scope, changed);
    if (violations.length) {
      tx(db, () => transition(db, t.id, "FAILED", { leaseOwner: this.id, from: ["VERIFYING"], fields: { error: `scope violated: ${violations.join(", ")}`, error_kind: "scope_violation" }, message: "scope violation" }));
      setPaused(db, true, `task #${t.id} scope violation`);
      return;
    }
    const v = await this.verify(t, report, before, after, changed, cfg);
    this.finishVerification(t, v, cfg, { leaseOwner: this.id, attempt: t.attempt });
  }
}

function describeDenials(d: unknown[]): string {
  return d.slice(0, 5).map((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    const input = (o.tool_input ?? {}) as Record<string, unknown>;
    return `${String(o.tool_name ?? "tool")}${input.command ? ` (${String(input.command).slice(0, 60)})` : input.file_path ? ` (${String(input.file_path)})` : ""}`;
  }).join(", ");
}

/** Prevent idle and (on AC power) system sleep on macOS while `on` is true. No-op elsewhere. */
export function keepAwake(on: boolean): { stop(): void } {
  if (!on || process.platform !== "darwin" || process.env.CQ_TEST) return { stop() {} };
  try {
    const child = spawn("caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore" });
    child.on("error", () => { /* caffeinate missing */ });
    return { stop() { try { child.kill(); } catch { /* gone */ } } };
  } catch { return { stop() {} }; }
}
