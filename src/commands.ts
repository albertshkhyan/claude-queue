import { spawn } from "node:child_process";
import { existsSync, readFileSync, openSync } from "node:fs";
import { join } from "node:path";
import { type DB, kvSet, kvGet, now } from "./db.js";
import { loadConfig, updateConfig, validateConfig, type Config } from "./config.js";
import { paths, installRoot, taskLogPath, ensureHome } from "./paths.js";
import { type Reader, readFlags, parseId, parseIdList } from "./args.js";
import {
  addTask, listTasks, mustGet, viewTask, removeTask, retryTask, skipTask, setPriority, moveTask, editTask,
  clearHistory, setPaused, isPaused, pausedReason, listProjects, approveTask, acceptTask, holdTask, releaseTask,
  setDeps, taskEvents, transition, type Task, type Mode, type Scope, type VerifyPolicy, QueueError,
} from "./store.js";
import { tx } from "./db.js";
import { detectProjectRoot } from "./projects.js";
import { validateAttachmentInputs, storeAttachments } from "./attachments.js";
import { workerStatus, pidAlive } from "./worker.js";
import { listSessions, busyProjects } from "./sessions.js";
import type { Status } from "./state.js";

export interface Ctx { db: DB; cwd: string; source: string; env: NodeJS.ProcessEnv; json?: boolean }
export interface Out { code: number; out: string; data?: unknown }

const ok = (out: string, data?: unknown): Out => ({ code: 0, out, data });
const bad = (out: string): Out => ({ code: 1, out });

export const COMMANDS = [
  "add", "list", "ls", "status", "start", "next", "pause", "resume", "stop", "remove", "rm", "cancel", "retry", "skip",
  "priority", "move", "edit", "deps", "history", "clear", "logs", "show", "projects", "sessions", "dashboard", "settings",
  "doctor", "help", "auto", "verify", "on-error", "approve", "answer", "accept", "hold", "release", "worker", "recover",
  "hooks", "launchd", "backup", "telegram", "away",
];

const ICON: Record<Status, string> = {
  PENDING: "·", WAITING_FOR_DEPENDENCY: "⧗", RUNNING: "▶", VERIFYING: "✓?", COMPLETED: "✓", FAILED: "✗", BLOCKED: "■",
  WAITING_FOR_APPROVAL: "?", PAUSED: "‖", CANCELLED: "–", SKIPPED: "»", INTERRUPTED: "!",
};

function ago(ms: number | null) {
  if (!ms) return "";
  const s = Math.round((now() - ms) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function line(t: Task, showProject: boolean): string {
  const extra = t.status === "RUNNING" || t.status === "VERIFYING" ? `  (${ago(t.started_at)}${t.activity ? " · " + t.activity : ""})`
    : t.blocked_reason ? `  — ${t.blocked_reason}` : t.error ? `  — ${t.error.split("\n")[0].slice(0, 100)}` : "";
  const prio = t.priority ? ` [p${t.priority}]` : "";
  const flags = [t.mode !== "managed" ? t.mode : "", t.scope !== "normal" ? t.scope : ""].filter(Boolean).join(",");
  return `${ICON[t.status].padEnd(2)} #${String(t.id).padEnd(4)} ${t.status.padEnd(22)} ${showProject ? `[${t.project_path.split("/").pop()}] ` : ""}${t.title}${prio}${flags ? ` {${flags}}` : ""}${extra}`;
}

function projectFilter(ctx: Ctx, v: string[] | undefined, all: boolean): string | undefined {
  if (all) return undefined;
  if (v?.length) return v[0] === "." ? detectProjectRoot(ctx.cwd) : detectProjectRoot(v[0]);
  return undefined;
}

const ADD_FLAGS = new Set(["--after", "-a", "--file", "-f", "--priority", "-p", "--mode", "--scope", "--verify", "--title", "-t", "--project", "--max-retries", "--prompt-file", "--manual", "--read-only", "--docs-only", "--stdin"]);

function pkgVersion(): string {
  try { return JSON.parse(readFileSync(join(installRoot(), "package.json"), "utf8")).version; } catch { return "?"; }
}

export async function execute(r: Reader, ctx: Ctx): Promise<Out> {
  const first = r.peek();
  if (first === undefined) return help();
  let cmd = first.toLowerCase();
  if (["-h", "--help", "-help", "?"].includes(cmd)) return help();
  if (["-v", "--version", "version"].includes(cmd)) return ok("claude-queue " + pkgVersion());
  if (COMMANDS.includes(cmd)) r.next();
  else if (cmd.startsWith("-") && !ADD_FLAGS.has(cmd.split("=")[0])) {
    // Never turn a mistyped option into a queued task.
    return bad(`error: unknown option ${first}. Run cq help. (To queue text that starts with "-", use: cq add -- "<text>")`);
  } else cmd = "add"; // `/queue <prompt>` and `cq "<prompt>"`
  try {
    return await dispatch(cmd, r, ctx);
  } catch (e) {
    if (e instanceof QueueError || e instanceof Error) return bad(`error: ${e.message}`);
    throw e;
  }
}

async function dispatch(cmd: string, r: Reader, ctx: Ctx): Promise<Out> {
  const { db } = ctx;
  const cfg = loadConfig();
  switch (cmd) {
    case "add": {
      if (ctx.env.CQ_TASK_ID && !cfg.allowNestedEnqueue) return bad("error: enqueueing from inside a queued task is disabled (allowNestedEnqueue=false)");
      const { flags, bools } = readFlags(r, ["after", "file", "priority", "mode", "scope", "verify", "title", "project", "max-retries", "prompt-file"], ["manual", "read-only", "docs-only", "stdin"]);
      let prompt = r.rest();
      if (flags["prompt-file"]) {
        if (prompt.trim()) return bad("error: give the prompt either as text or with --prompt-file, not both");
        prompt = readFileSync(flags["prompt-file"][0], "utf8");
      }
      if (bools.has("stdin") || prompt === "-") prompt = readFileSync(0, "utf8");
      if (!prompt.trim()) return bad("error: prompt is empty. Usage: cq add [--after ID] [--file PATH] \"prompt\"");
      const cwd = flags.project?.[0] ? flags.project[0] : ctx.cwd;
      const files = validateAttachmentInputs(flags.file ?? [], ctx.cwd);
      const mode = (bools.has("manual") ? "manual" : flags.mode?.[0] ?? "managed") as Mode;
      if (!["managed", "manual", "same-session"].includes(mode)) return bad("error: --mode must be managed|manual|same-session");
      const scope = (bools.has("read-only") ? "read-only" : bools.has("docs-only") ? "docs-only" : flags.scope?.[0]) as Scope | undefined;
      if (scope && !["normal", "read-only", "docs-only"].includes(scope)) return bad("error: --scope must be normal|read-only|docs-only");
      const verify = (flags.verify?.[0] ?? "default") as VerifyPolicy;
      const t = addTask(db, {
        cwd, prompt, title: flags.title?.[0], priority: parsePriority(flags.priority?.[0]), dependsOn: (flags.after ?? []).flatMap(parseIdList),
        mode, scope, verifyPolicy: ["on", "off"].includes(verify) ? verify : "default",
        maxRetries: flags["max-retries"] ? Number(flags["max-retries"][0]) : cfg.maxRetries, source: ctx.source,
        attach: files.length ? (id) => storeAttachments(id, files) : undefined,
      }, cfg.maxRetries);
      const ahead = listTasks(db, { statuses: ["PENDING", "WAITING_FOR_DEPENDENCY", "RUNNING", "VERIFYING"] }).filter((x) => x.id !== t.id && (x.priority > t.priority || (x.priority === t.priority && x.position < t.position))).length;
      const w = workerStatus(db);
      const notes = [
        t.depends_on.length ? `after #${t.depends_on.join(", #")}` : "",
        t.attachments.length ? `${t.attachments.length} attachment(s) stored` : "",
        t.scope !== "normal" ? `scope ${t.scope}` : "",
        t.mode !== "managed" ? `mode ${t.mode}` : "",
      ].filter(Boolean).join(" · ");
      const warn = [
        isPaused(db) ? `queue is paused (${pausedReason(db)}); run: cq resume` : "",
        !w.online ? "worker is not running; start it with: cq start" : "",
        !cfg.auto ? "auto mode is off; run tasks with: cq next" : "",
      ].filter(Boolean);
      return ok(`Queued #${t.id} [${t.project_path.split("/").pop()}] ${t.title}\n${ahead} task(s) ahead${notes ? " · " + notes : ""}${warn.length ? "\n⚠ " + warn.join("\n⚠ ") : ""}`, t);
    }
    case "list": case "ls": {
      const { flags, bools } = readFlags(r, ["project"], ["all", "json"]);
      const pp = projectFilter(ctx, flags.project, bools.has("all"));
      const tasks = listTasks(db, { projectPath: pp, statuses: ["RUNNING", "VERIFYING", "PENDING", "WAITING_FOR_DEPENDENCY", "WAITING_FOR_APPROVAL", "BLOCKED", "FAILED", "INTERRUPTED", "PAUSED"] });
      if (bools.has("json") || ctx.json) return ok(JSON.stringify(tasks, null, 2), tasks);
      const head = statusLine(db, cfg);
      if (!tasks.length) return ok(`${head}\nQueue is empty.`, tasks);
      const multi = new Set(tasks.map((t) => t.project_path)).size > 1;
      const order = (t: Task) => ["RUNNING", "VERIFYING"].includes(t.status) ? 0 : ["PENDING", "WAITING_FOR_DEPENDENCY", "PAUSED"].includes(t.status) ? 1 : 2;
      const sorted = [...tasks].sort((a, b) => order(a) - order(b));
      return ok(`${head}\n${sorted.map((t) => line(t, multi)).join("\n")}`, tasks);
    }
    case "status": {
      const { bools } = readFlags(r, [], ["json"]);
      const w = workerStatus(db);
      const running = listTasks(db, { statuses: ["RUNNING", "VERIFYING"] });
      const counts = db.prepare("SELECT status, COUNT(*) n FROM tasks GROUP BY status").all() as { status: string; n: number }[];
      const busy = busyProjects(db, cfg.sessionStaleMinutes * 60_000, cfg.idleGraceSeconds * 1000);
      const data = { worker: w, paused: isPaused(db), pausedReason: pausedReason(db), auto: cfg.auto, verify: cfg.verify, onError: cfg.onError, running, counts, interactiveBusy: [...busy.entries()].map(([p, s]) => ({ project: p, state: s.state, session: s.session_id })), usageLimitedUntil: Number(kvGet(db, "usage_limited_until") ?? 0) || null };
      if (bools.has("json") || ctx.json) return ok(JSON.stringify(data, null, 2), data);
      const lines = [statusLine(db, cfg)];
      for (const t of running) lines.push(line(t, true));
      lines.push("counts: " + (counts.map((c) => `${c.status.toLowerCase()} ${c.n}`).join(", ") || "none"));
      for (const b of data.interactiveBusy) lines.push(`interactive session ${b.state} in ${b.project} → queue waits for it`);
      if (data.usageLimitedUntil && data.usageLimitedUntil > now()) lines.push(`usage limit: waiting until ${new Date(data.usageLimitedUntil).toLocaleTimeString()}`);
      return ok(lines.join("\n"), data);
    }
    case "start": {
      const msgs: string[] = [];
      if (isPaused(db)) { setPaused(db, false); msgs.push("queue resumed"); }
      msgs.push(await ensureWorker(db));
      return ok(msgs.join("\n"));
    }
    case "next": {
      kvSet(db, "run_next", "1");
      return ok(`the next eligible task will start${workerStatus(db).online ? "" : " once the worker runs (cq start)"}`);
    }
    case "pause": setPaused(db, true, "paused by user"); return ok("queue paused (the running task, if any, continues; use cq stop to interrupt it)");
    case "resume": setPaused(db, false); kvSet(db, "usage_limited_until", "0"); db.prepare("UPDATE tasks SET next_retry_at=0 WHERE status='BLOCKED' AND error_kind='usage_limit'").run(); return ok(`queue resumed${workerStatus(db).online ? "" : "\n⚠ worker is not running; start it with: cq start"}`);
    case "stop": {
      const { bools } = readFlags(r, [], ["yes", "keep-worker"]);
      const running = listTasks(db, { statuses: ["RUNNING", "VERIFYING"] });
      setPaused(db, true, "stopped by user");
      const out = ["queue paused"];
      if (running.length && !bools.has("yes") && ctx.source !== "cli-confirmed") {
        out.push(`running: ${running.map((t) => `#${t.id}`).join(", ")} — add --yes to interrupt it (it will be marked INTERRUPTED, changes are kept)`);
        return ok(out.join("\n"));
      }
      for (const t of running) {
        tx(db, () => transition(db, t.id, "INTERRUPTED", { from: [t.status], fields: { error: "stopped by user", error_kind: "user_stop", activity: null }, message: "stopped by user" }));
        out.push(`#${t.id} interrupted (worker stops its Claude process within a few seconds)`);
      }
      return ok(out.join("\n"));
    }
    case "remove": case "rm": case "cancel": {
      const id = parseId(r.next());
      const t = mustGet(db, id);
      if (t.status === "RUNNING" || t.status === "VERIFYING") {
        tx(db, () => transition(db, id, "CANCELLED", { from: [t.status], fields: { error: "cancelled by user", error_kind: "cancelled", activity: null }, message: "cancelled while running" }));
        return ok(`#${id} cancelled; its Claude process is being stopped (changes made so far are kept)`);
      }
      removeTask(db, id);
      return ok(`#${id} removed (cancelled)`);
    }
    case "retry": { const id = parseId(r.next()); const t = retryTask(db, id); return ok(`#${id} queued again${t.resume_prompt && t.session_id ? " (continues its previous session with the failure details)" : ""}`); }
    case "skip": { const id = parseId(r.next()); skipTask(db, id); return ok(`#${id} skipped`); }
    case "hold": { const id = parseId(r.next()); holdTask(db, id); return ok(`#${id} on hold (cq release ${id} to queue it again)`); }
    case "release": { const id = parseId(r.next()); releaseTask(db, id); return ok(`#${id} released`); }
    case "approve": case "answer": {
      const id = parseId(r.next());
      const text = r.rest();
      approveTask(db, id, text || undefined);
      return ok(`#${id} approved${text ? " with your answer" : ""}; it will run when its turn comes`);
    }
    case "accept": { const id = parseId(r.next()); acceptTask(db, id); return ok(`#${id} marked COMPLETED (accepted after review)`); }
    case "priority": {
      const id = parseId(r.next());
      const lvl = r.next();
      const top = Math.max(0, ...listTasks(db, { statuses: ["PENDING", "WAITING_FOR_DEPENDENCY"] }).map((t) => t.priority));
      const p = lvl === undefined || lvl === "top" || lvl === "urgent" ? top + 1 : parsePriority(lvl);
      setPriority(db, id, p);
      return ok(`#${id} priority ${p}`);
    }
    case "move": { const id = parseId(r.next()); const pos = Number(r.next()); if (!Number.isInteger(pos) || pos < 1) return bad("error: position must be a positive integer"); moveTask(db, id, pos); return ok(`#${id} moved to position ${pos} in its project queue`); }
    case "edit": { const id = parseId(r.next()); const { flags } = readFlags(r, ["prompt-file"], []); const p = flags["prompt-file"] ? readFileSync(flags["prompt-file"][0], "utf8") : r.rest(); const t = editTask(db, id, p); return ok(`#${id} updated: ${t.title}`); }
    case "deps": { const id = parseId(r.next()); const rest = r.rest(); setDeps(db, id, rest.trim() && rest.trim() !== "none" ? parseIdList(rest) : []); return ok(`#${id} depends on ${rest.trim() || "nothing"}`); }
    case "history": {
      const { flags, bools } = readFlags(r, ["limit", "search", "project"], ["all", "json"]);
      const tasks = listTasks(db, { projectPath: projectFilter(ctx, flags.project, bools.has("all")), statuses: ["COMPLETED", "FAILED", "CANCELLED", "SKIPPED", "INTERRUPTED", "BLOCKED"], search: flags.search?.[0] ?? (r.done() ? undefined : r.rest()), limit: Number(flags.limit?.[0] ?? 30), order: "recent" });
      if (bools.has("json") || ctx.json) return ok(JSON.stringify(tasks, null, 2), tasks);
      return ok(tasks.length ? tasks.map((t) => `${line(t, true)}${t.summary ? `\n      ${t.summary.split("\n")[0].slice(0, 160)}` : ""}`).join("\n") : "No history.", tasks);
    }
    case "clear": {
      const { flags, bools } = readFlags(r, ["project"], ["all", "pending", "yes"]);
      const pp = projectFilter(ctx, flags.project, bools.has("all"));
      if (bools.has("pending")) {
        const pend = listTasks(db, { projectPath: pp, statuses: ["PENDING", "WAITING_FOR_DEPENDENCY", "PAUSED"] });
        if (!bools.has("yes")) return ok(`${pend.length} queued task(s) would be cancelled${pp ? ` in ${pp}` : " in all projects"}; add --yes`);
        for (const t of pend) removeTask(db, t.id);
        return ok(`cancelled ${pend.length} queued task(s)`);
      }
      const n = clearHistory(db, pp);
      return ok(`removed ${n} finished task(s) from history (queued tasks untouched; use --pending to cancel queued ones)`);
    }
    case "show": {
      const { bools } = readFlags(r, [], ["json"]);
      const id = parseId(r.next());
      const v = viewTask(db, mustGet(db, id));
      const ev = taskEvents(db, id);
      if (bools.has("json") || ctx.json) return ok(JSON.stringify({ ...v, events: ev }, null, 2), { ...v, events: ev });
      const rep = v.report_json ? JSON.parse(v.report_json) : null;
      const ver = v.verification_json ? JSON.parse(v.verification_json) : null;
      const out = [
        line(v, true),
        `project: ${v.project_path}`, `mode: ${v.mode} · scope: ${v.scope} · verify: ${v.verify_policy} · attempts: ${v.attempt} · retries: ${v.retry_count}/${v.max_retries}`,
        v.depends_on.length ? `depends on: #${v.depends_on.join(", #")}` : "",
        v.session_id ? `session: ${v.session_id}` : "",
        ...v.attachments.map((a) => `attachment: ${a.original_path} → ${a.stored_path}`),
        "", "prompt:", v.prompt, "",
        rep ? `report: ${rep.outcome}\n${rep.summary}${rep.remaining_issues?.length ? `\nremaining: ${rep.remaining_issues.join("; ")}` : ""}` : "",
        ver ? `verification: ${ver.checks.map((c: { name: string; status: string }) => `${c.name}=${c.status}`).join(", ") || "no checks ran"}${ver.notes.length ? `\nnotes: ${ver.notes.join("; ")}` : ""}` : "",
        v.changed_files_json ? `changed files: ${(JSON.parse(v.changed_files_json) as string[]).join(", ") || "none"}` : "",
        v.error ? `error (${v.error_kind}): ${v.error}` : "",
        "", "history:", ...ev.map((e) => `  ${new Date(e.at).toLocaleString()} ${e.kind}${e.from_status || e.to_status ? ` ${e.from_status ?? ""}→${e.to_status ?? ""}` : ""}${e.message ? ` ${e.message}` : ""}`),
      ].filter((x) => x !== "");
      return ok(out.join("\n"), v);
    }
    case "logs": {
      const { flags, bools } = readFlags(r, ["attempt"], ["raw"]);
      const id = parseId(r.next());
      const t = mustGet(db, id);
      const attempt = Number(flags.attempt?.[0] ?? t.attempt);
      const f = taskLogPath(id, attempt);
      if (!existsSync(f)) return bad(`no log for #${id} attempt ${attempt} (${f})`);
      const raw = readFileSync(f, "utf8");
      if (bools.has("raw")) return ok(raw);
      return ok(summarizeLog(raw) + `\n\nfull log: ${f}`);
    }
    case "projects": {
      const ps = listProjects(db);
      if (ctx.json) return ok(JSON.stringify(ps, null, 2), ps);
      return ok(ps.length ? ps.map((p) => `${p.name.padEnd(24)} queued ${p.queued ?? 0} · running ${p.running ?? 0} · attention ${p.attention ?? 0} · done ${p.completed ?? 0}\n  ${p.path}`).join("\n") : "No projects yet.", ps);
    }
    case "sessions": {
      if (r.peek() === "clear") {
        const n = db.prepare("UPDATE sessions SET state='ended', detail='cleared by user' WHERE state != 'ended' AND managed_task_id IS NULL").run();
        return ok(`marked ${Number(n.changes)} interactive session(s) as ended`);
      }
      const s = listSessions(db);
      return ok(s.length ? s.map((x) => `${x.session_id.slice(0, 8)} ${x.state.padEnd(11)} ${x.managed_task_id ? `queue #${x.managed_task_id}` : (x.client ?? "interactive")} ${x.project_path ?? x.cwd ?? ""} (${ago(x.last_event_at)} ago, ${x.last_event})`).join("\n") : "No sessions observed by hooks yet (install hooks: cq hooks install).", s);
    }
    case "away": {
      const { setAway, isAway } = await import("./remote.js");
      const v = r.next();
      if (v === undefined) return ok(`away mode ${isAway(db) ? "on" : "off"}`);
      if (v !== "on" && v !== "off") return bad("usage: away on|off");
      setAway(db, v === "on");
      return ok(v === "on" ? "away mode on: permission requests, questions and finished turns of your interactive sessions go to Telegram (worker must be running)" : "away mode off");
    }
    case "auto": return toggle("auto", r.next(), (c, v) => { c.auto = v; });
    case "verify": return toggle("verify", r.next(), (c, v) => { c.verify = v; });
    case "on-error": {
      const v = r.next();
      if (v !== "pause" && v !== "continue") return bad("usage: on-error pause|continue");
      updateConfig((c) => { c.onError = v; });
      return ok(`on-error ${v}`);
    }
    case "settings": {
      const key = r.next();
      if (!key) return ok(JSON.stringify(cfg, null, 2) + `\n\nfile: ${paths.config}`, cfg);
      const val = r.rest();
      if (!val) return ok(JSON.stringify((cfg as unknown as Record<string, unknown>)[key], null, 2));
      let parsed: unknown;
      try { parsed = JSON.parse(val); } catch { parsed = val; }
      const next = { ...cfg, [key]: parsed } as Config;
      if (!(key in cfg)) return bad(`unknown setting ${key}`);
      const errs = validateConfig(next);
      if (errs.length) return bad("error: " + errs.join("; "));
      updateConfig((c) => { (c as unknown as Record<string, unknown>)[key] = parsed; });
      return ok(`${key} = ${JSON.stringify(parsed)}`);
    }
    case "recover": {
      const ts = listTasks(db, { statuses: ["INTERRUPTED"] });
      return ok(ts.length ? ts.map((t) => line(t, true)).join("\n") + "\n\nInspect with cq show <id> / cq logs <id> and git diff, then: cq retry <id> (continues the same Claude session, which first checks what was already done), cq accept <id> (it was done), or cq skip <id>." : "No interrupted tasks.", ts);
    }
    case "worker": {
      const sub = r.next() ?? "status";
      if (sub === "run" && ctx.source !== "cli") return bad("error: `worker run` only works from a terminal; use `start`");
      return workerCmd(sub, db);
    }
    case "dashboard": {
      const { bools } = readFlags(r, [], ["no-open"]);
      return ok(await ensureDashboard(cfg, !bools.has("no-open")));
    }
    case "backup": {
      ensureHome();
      const dest = join(paths.backups, `queue-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
      db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
      return ok(`backup written: ${dest}`);
    }
    case "doctor": { const { doctor } = await import("./doctor.js"); return doctor(db, ctx); }
    case "hooks": { const m = await import("./hooks-install.js"); return m.hooksCmd(r.next() ?? "status"); }
    case "launchd": { const m = await import("./launchd.js"); return m.launchdCmd(r.next() ?? "status"); }
    case "telegram": {
      if (ctx.source !== "cli") return bad("error: Telegram settings can only be changed from a terminal on the Mac");
      const m = await import("./telegram-cli.js"); return m.telegramCmd(r, workerStatus(db).online);
    }
    case "help": default: return help();
  }
}

function toggle(name: string, v: string | undefined, set: (c: Config, v: boolean) => void): Out {
  if (v !== "on" && v !== "off") return bad(`usage: ${name} on|off`);
  updateConfig((c) => set(c, v === "on"));
  return ok(`${name} ${v}`);
}

export function parsePriority(v: string | undefined): number {
  if (v === undefined) return 0;
  const named: Record<string, number> = { low: -1, normal: 0, high: 1, urgent: 2 };
  if (v in named) return named[v];
  const n = Number(v);
  if (!Number.isInteger(n) || n < -100 || n > 100) throw new Error("priority must be low|normal|high|urgent or an integer -100..100");
  return n;
}

function statusLine(db: DB, cfg: Config): string {
  const w = workerStatus(db);
  return `Claude Queue · worker ${w.online ? "online" : "OFFLINE"} · ${isPaused(db) ? `PAUSED (${pausedReason(db)})` : "active"} · auto ${cfg.auto ? "on" : "off"} · verify ${cfg.verify ? "on" : "off"} · on-error ${cfg.onError}`;
}

function summarizeLog(raw: string): string {
  const out: string[] = [];
  for (const l of raw.split("\n")) {
    if (!l.trim()) continue;
    let e: Record<string, unknown>;
    try { e = JSON.parse(l); } catch { out.push(l.slice(0, 200)); continue; }
    if (e.cq) { out.push(`[queue] ${String(e.cq)} ${e.reason ? String(e.reason) : ""}${e.errorKind ? ` ${String(e.errorKind)}` : ""}${e.text ? String(e.text).slice(0, 200) : ""}`.trim()); continue; }
    if (e.type === "assistant") {
      for (const c of (((e.message as Record<string, unknown>)?.content ?? []) as Record<string, unknown>[])) {
        if (c.type === "text") out.push(`claude: ${String(c.text).slice(0, 400)}`);
        if (c.type === "tool_use") out.push(`tool ${String(c.name)}: ${JSON.stringify(c.input).slice(0, 200)}`);
      }
    } else if (e.type === "result") out.push(`[result] ${String(e.subtype)} turns=${String(e.num_turns ?? "?")} cost=${String(e.total_cost_usd ?? "?")}`);
    else if (e.type === "system" && e.subtype === "init") out.push(`[session] ${String(e.session_id)} model=${String(e.model ?? "?")}`);
  }
  return out.join("\n");
}

function nodeArgs(): string[] { return ["--disable-warning=ExperimentalWarning"]; }
const cliJs = () => join(installRoot(), "dist", "src", "cli.js");

export async function ensureWorker(db: DB): Promise<string> {
  const w = workerStatus(db);
  if (w.online) return `worker already running (${w.live[0]})`;
  ensureHome();
  const out = openSync(join(paths.logs, "worker.log"), "a", 0o600);
  const child = spawn(process.execPath, [...nodeArgs(), cliJs(), "worker", "run"], { detached: true, stdio: ["ignore", out, out], env: { ...process.env, CQ_TASK_ID: "", CQ_WORKER: "" } });
  child.unref();
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 150));
    if (workerStatus(db).online) return `worker started (pid ${child.pid}); log: ${join(paths.logs, "worker.log")}`;
  }
  return `worker launch requested (pid ${child.pid}); check: cq worker status / ${join(paths.logs, "worker.log")}`;
}

async function workerCmd(sub: string, db: DB): Promise<Out> {
  switch (sub) {
    case "run": {
      const { Worker } = await import("./worker.js");
      const w = new Worker(db);
      const stop = () => w.requestStop("signal");
      process.on("SIGTERM", stop); process.on("SIGINT", stop); process.on("SIGHUP", stop);
      await w.run();
      return ok("worker exited");
    }
    case "start": return ok(await ensureWorker(db));
    case "stop": {
      const s = workerStatus(db);
      const rows = s.recent.filter((x) => s.live.includes(x.id));
      if (!rows.length) return ok("worker is not running");
      for (const w of rows) if (pidAlive(w.pid)) process.kill(w.pid, "SIGTERM");
      return ok(`sent stop to worker pid ${rows.map((x) => x.pid).join(", ")}; a running task is marked INTERRUPTED (not restarted automatically)`);
    }
    default: {
      const s = workerStatus(db);
      return ok(s.online ? `worker online: ${s.live.join(", ")}` : "worker offline (start: cq start)", s);
    }
  }
}

async function ensureDashboard(cfg: Config, open: boolean): Promise<string> {
  const { dashboardUrl, isDashboardUp } = await import("./dashboard/server.js");
  if (!(await isDashboardUp(cfg.dashboardPort))) {
    ensureHome();
    const out = openSync(join(paths.logs, "dashboard.log"), "a", 0o600);
    spawn(process.execPath, [...nodeArgs(), join(installRoot(), "dist", "src", "dashboard", "server.js")], { detached: true, stdio: ["ignore", out, out] }).unref();
    for (let i = 0; i < 30 && !(await isDashboardUp(cfg.dashboardPort)); i++) await new Promise((r) => setTimeout(r, 150));
  }
  const url = dashboardUrl(cfg.dashboardPort);
  if (open && process.platform === "darwin") spawn("open", [url], { stdio: "ignore", detached: true }).unref();
  return `dashboard: ${url}`;
}

export function help(): Out {
  return ok(`Claude Queue — persistent task queue for Claude Code

  cq "<prompt>"                    add a task for the current project (same as cq add)
  cq add [opts] <prompt>           --after ID[,ID]  --file PATH (repeatable)  --priority low|high|urgent|N
                                   --manual (approve before run)  --read-only  --docs-only  --verify on|off
                                   --mode managed|manual|same-session  --title T  --project DIR  --stdin
  cq list [--all|--project DIR]    queued / running / attention-needed tasks
  cq status | cq history [query] | cq show ID | cq logs ID [--raw] | cq projects | cq sessions [clear]
  cq start | pause | resume | stop [--yes] | next      worker + queue control
  cq remove|retry|skip|hold|release ID                 task control
  cq approve ID [answer] | cq accept ID                answer a question / accept after review
  cq priority ID [low|normal|high|urgent|N] | cq move ID POS | cq edit ID <prompt> | cq deps ID 3,4|none
  cq auto on|off | verify on|off | on-error pause|continue | away on|off | settings [KEY [JSON]]
  cq clear [--pending --yes] | cq recover | cq backup | cq doctor | cq dashboard
  cq worker run|start|stop|status | cq hooks install|uninstall|status | cq launchd install|uninstall|status
  cq telegram setup|status|test|enable|disable|default NAME|alias NAME PATH   remote control from your phone

In Claude Code: /queue <prompt>, /queue list, /queue add --after 12 <prompt>, … (same commands).`);
}
