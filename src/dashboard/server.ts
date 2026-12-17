import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { openDb, type DB, now, kvGet } from "../db.js";
import { loadConfig, updateConfig } from "../config.js";
import { paths, installRoot, ensureHome, taskLogPath } from "../paths.js";
import {
  listTasks, mustGet, viewTask, taskEvents, addTask, retryTask, skipTask, removeTask, approveTask, acceptTask, holdTask,
  releaseTask, editTask, setPriority, moveTask, setDeps, setPaused, isPaused, pausedReason, listProjects, changeCounter,
  transition, QueueError, type Mode, type Scope,
} from "../store.js";
import { tx } from "../db.js";
import { workerStatus } from "../worker.js";
import { listSessions, busyProjects } from "../sessions.js";
import { storeAttachments, validateAttachmentInputs } from "../attachments.js";
import { ensureWorker, parsePriority } from "../commands.js";
import { isStatus } from "../state.js";

const MAX_BODY = 30 * 1024 * 1024;

export function getToken(): string {
  ensureHome();
  if (existsSync(paths.dashboardToken)) { const t = readFileSync(paths.dashboardToken, "utf8").trim(); if (t.length >= 32) return t; }
  const t = randomBytes(32).toString("hex");
  writeFileSync(paths.dashboardToken, t, { mode: 0o600 });
  return t;
}

export function dashboardUrl(port: number): string { return `http://127.0.0.1:${port}/#token=${getToken()}`; }

export async function isDashboardUp(port: number): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(800) });
    return r.ok && (await r.json()).app === "claude-queue";
  } catch { return false; }
}

function send(res: ServerResponse, code: number, body: unknown, type = "application/json") {
  const data = type === "application/json" ? JSON.stringify(body) : String(body);
  res.writeHead(code, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(data);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) { n += (c as Buffer).length; if (n > MAX_BODY) throw new QueueError("request too large", "BAD_INPUT"); chunks.push(c as Buffer); }
  if (!n) return {};
  const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new QueueError("JSON object expected", "BAD_INPUT");
  return v as Record<string, unknown>;
}

export function createDashboard(db: DB, port: number) {
  const token = getToken();
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const staticDir = join(installRoot(), "static");

  const authed = (req: IncomingMessage) => {
    const h = req.headers.authorization ?? "";
    const got = Buffer.from(h.startsWith("Bearer ") ? h.slice(7) : "");
    const want = Buffer.from(token);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  const state = (project?: string) => {
    const cfg = loadConfig();
    const pp = project || undefined;
    const active = listTasks(db, { projectPath: pp, statuses: ["RUNNING", "VERIFYING"] });
    const queued = listTasks(db, { projectPath: pp, statuses: ["PENDING", "WAITING_FOR_DEPENDENCY", "PAUSED"] });
    const attention = listTasks(db, { projectPath: pp, statuses: ["WAITING_FOR_APPROVAL", "BLOCKED", "FAILED", "INTERRUPTED"], order: "recent" });
    const done = listTasks(db, { projectPath: pp, statuses: ["COMPLETED", "CANCELLED", "SKIPPED"], order: "recent", limit: 25 });
    const withDeps = (ts: ReturnType<typeof listTasks>) => ts.map((t) => ({ ...t, depends_on: viewTask(db, t).depends_on, prompt: t.prompt.length > 600 ? t.prompt.slice(0, 600) + "…" : t.prompt }));
    return {
      now: now(), worker: workerStatus(db), paused: isPaused(db), pausedReason: pausedReason(db),
      usageLimitedUntil: Number(kvGet(db, "usage_limited_until") ?? 0) || null,
      settings: { auto: cfg.auto, verify: cfg.verify, onError: cfg.onError },
      projects: listProjects(db), sessions: listSessions(db).slice(0, 10),
      interactiveBusy: [...busyProjects(db, cfg.sessionStaleMinutes * 60_000, cfg.idleGraceSeconds * 1000).keys()],
      active: withDeps(active), queued: withDeps(queued), attention: withDeps(attention), done: withDeps(done),
    };
  };

  async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
    const p = url.pathname;
    const m = p.match(/^\/api\/task\/(\d+)(?:\/([a-z-]+))?$/);
    if (req.method === "GET") {
      if (p === "/api/state") return send(res, 200, state(url.searchParams.get("project") ?? undefined));
      if (p === "/api/history") return send(res, 200, listTasks(db, { search: url.searchParams.get("q") ?? undefined, projectPath: url.searchParams.get("project") || undefined, statuses: ["COMPLETED", "FAILED", "CANCELLED", "SKIPPED", "INTERRUPTED", "BLOCKED"], order: "recent", limit: 100 }));
      if (m && !m[2]) { const v = viewTask(db, mustGet(db, Number(m[1]))); return send(res, 200, { ...v, events: taskEvents(db, v.id) }); }
      if (m && m[2] === "log") {
        const t = mustGet(db, Number(m[1]));
        const f = taskLogPath(t.id, Number(url.searchParams.get("attempt") ?? t.attempt));
        const raw = existsSync(f) ? readFileSync(f, "utf8") : "";
        return send(res, 200, { file: f, text: raw.slice(-300_000) });
      }
      if (p === "/api/events") return events(req, res, url);
      return send(res, 404, { error: "not found" });
    }
    if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
    const b = await readBody(req);
    const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : undefined);
    if (p === "/api/tasks") {
      const prompt = str("prompt") ?? "";
      const project = str("project") ?? "";
      if (!project) throw new QueueError("project path required", "BAD_INPUT");
      const files = Array.isArray(b.files) ? (b.files as { name?: unknown; data?: unknown }[]) : [];
      let staging: string | null = null;
      try {
        const paths_: string[] = [];
        if (files.length) {
          staging = mkdtempSync(join(tmpdir(), "cq-upload-"));
          for (const f of files) {
            if (typeof f.name !== "string" || typeof f.data !== "string") throw new QueueError("invalid file upload", "BAD_INPUT");
            const fp = join(staging, basename(f.name).replace(/[^\w.\-]+/g, "_") || "file");
            writeFileSync(fp, Buffer.from(f.data, "base64"), { mode: 0o600 });
            paths_.push(fp);
          }
        }
        const localFiles = Array.isArray(b.paths) ? (b.paths as unknown[]).filter((x): x is string => typeof x === "string") : [];
        const all = [...paths_, ...validateAttachmentInputs(localFiles, project)];
        const cfg = loadConfig();
        const t = addTask(db, {
          cwd: project, prompt, title: str("title"), priority: parsePriority(str("priority") || undefined),
          dependsOn: Array.isArray(b.after) ? (b.after as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n > 0) : [],
          mode: (["managed", "manual", "same-session"].includes(str("mode") ?? "") ? str("mode") : "managed") as Mode,
          scope: (["normal", "read-only", "docs-only"].includes(str("scope") ?? "") ? str("scope") : undefined) as Scope | undefined,
          source: "dashboard", attach: all.length ? (id) => storeAttachments(id, all) : undefined,
        }, cfg.maxRetries);
        return send(res, 200, t);
      } finally { if (staging) rmSync(staging, { recursive: true, force: true }); }
    }
    if (m && m[2]) {
      const id = Number(m[1]);
      switch (m[2]) {
        case "retry": return send(res, 200, retryTask(db, id));
        case "skip": return send(res, 200, skipTask(db, id));
        case "remove": return send(res, 200, removeTask(db, id));
        case "approve": return send(res, 200, approveTask(db, id, str("answer")));
        case "accept": return send(res, 200, acceptTask(db, id));
        case "hold": return send(res, 200, holdTask(db, id));
        case "release": return send(res, 200, releaseTask(db, id));
        case "edit": return send(res, 200, editTask(db, id, str("prompt") ?? ""));
        case "priority": return send(res, 200, setPriority(db, id, parsePriority(String(b.priority ?? "0"))));
        case "move": return send(res, 200, moveTask(db, id, Number(b.position)));
        case "deps": setDeps(db, id, Array.isArray(b.after) ? (b.after as unknown[]).map(Number) : []); return send(res, 200, { ok: true });
        case "cancel": {
          const t = mustGet(db, id);
          if (t.status === "RUNNING" || t.status === "VERIFYING") { tx(db, () => transition(db, id, "CANCELLED", { from: [t.status], fields: { error: "cancelled from dashboard", error_kind: "cancelled", activity: null }, message: "cancelled from dashboard" })); return send(res, 200, { ok: true }); }
          return send(res, 200, removeTask(db, id));
        }
      }
    }
    switch (p) {
      case "/api/queue/pause": setPaused(db, true, "paused from dashboard"); return send(res, 200, { ok: true });
      case "/api/queue/resume": setPaused(db, false); return send(res, 200, { ok: true });
      case "/api/queue/start": setPaused(db, false); return send(res, 200, { message: await ensureWorker(db) });
      case "/api/settings": {
        const c = updateConfig((c) => {
          if (typeof b.auto === "boolean") c.auto = b.auto;
          if (typeof b.verify === "boolean") c.verify = b.verify;
          if (b.onError === "pause" || b.onError === "continue") c.onError = b.onError;
        });
        return send(res, 200, { auto: c.auto, verify: c.verify, onError: c.onError });
      }
    }
    return send(res, 404, { error: "not found" });
  }

  function events(req: IncomingMessage, res: ServerResponse, _url: URL) {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    let last = "";
    const tick = () => {
      try {
        const r = db.prepare("SELECT COALESCE(MAX(updated_at),0) u, COUNT(*) n FROM tasks").get() as { u: number; n: number };
        const w = db.prepare("SELECT COALESCE(MAX(heartbeat_at),0) h FROM workers").get() as { h: number };
        const s = db.prepare("SELECT COALESCE(MAX(last_event_at),0) s FROM sessions").get() as { s: number };
        const sig = `${changeCounter(db)}:${r.u}:${r.n}:${Math.floor(w.h / 15000)}:${s.s}:${kvGet(db, "paused")}`;
        if (sig !== last) { last = sig; res.write(`event: change\ndata: ${JSON.stringify({ sig })}\n\n`); }
        else res.write(`: keepalive\n\n`);
      } catch { /* db busy; next tick */ }
    };
    tick();
    const iv = setInterval(tick, 1000);
    req.on("close", () => clearInterval(iv));
  }

  const server = createServer(async (req, res) => {
    try {
      // DNS-rebinding protection: only our exact host names.
      if (!allowedHosts.has(req.headers.host ?? "")) return send(res, 403, { error: "bad host" });
      const origin = req.headers.origin;
      if (origin && !allowedOrigins.has(origin)) return send(res, 403, { error: "bad origin" });
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      if (url.pathname === "/favicon.ico") { res.writeHead(204); return res.end(); }
      if (url.pathname === "/api/ping") return send(res, 200, { app: "claude-queue" });
      if (url.pathname.startsWith("/api/")) {
        if (!authed(req)) return send(res, 401, { error: "unauthorized: open the dashboard with `cq dashboard`" });
        if (req.method === "POST" && !(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 415, { error: "JSON required" });
        return await api(req, res, url);
      }
      const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      if (!["index.html", "app.js", "style.css"].includes(file)) return send(res, 404, "not found", "text/plain");
      const type = file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "text/html";
      res.writeHead(200, {
        "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        "X-Frame-Options": "DENY",
      });
      res.end(readFileSync(join(staticDir, file)));
    } catch (e) {
      const err = e as Error & { code?: string };
      const code = err instanceof QueueError ? (err.code === "NOT_FOUND" ? 404 : 400) : err instanceof SyntaxError ? 400 : 500;
      if (!res.headersSent) send(res, code, { error: err.message, code: err.code });
    }
  });
  return server;
}

// Standalone entry: node dist/src/dashboard/server.js
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.umask(0o077);
  const cfg = loadConfig();
  const db = openDb();
  const port = Number(process.env.CQ_DASHBOARD_PORT ?? cfg.dashboardPort);
  createDashboard(db, port).listen(port, "127.0.0.1", () => {
    writeFileSync(paths.dashboardInfo, JSON.stringify({ pid: process.pid, port }), { mode: 0o600 });
    process.stdout.write(`dashboard listening on http://127.0.0.1:${port}\n`);
  });
  void isStatus;
}
