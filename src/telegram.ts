/**
 * Telegram remote control for Claude Queue.
 *
 * - Long polling (getUpdates): no open ports, no webhook, no server.
 * - Exactly one paired Telegram user, in a private chat. Everyone else is ignored.
 * - Projects are chosen by name from projects already used on this Mac (or explicit aliases);
 *   Telegram can never name a filesystem path, attach a local file, or change settings/hooks.
 * - Notifications are derived from the persisted events table (restart-safe, no duplicates).
 */
import { readFileSync, writeFileSync, existsSync, renameSync, mkdtempSync, rmSync } from "node:fs";
import { randomInt } from "node:crypto";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { type DB, kvGet, kvSet, tx } from "./db.js";
import { paths, ensureHome, taskLogPath } from "./paths.js";
import { lineReader, readFlags, parseIdList } from "./args.js";
import { execute, parsePriority } from "./commands.js";
import { loadConfig } from "./config.js";
import {
  addTask, listProjects, mustGet, getTask, approveTask, acceptTask, retryTask, skipTask, removeTask,
  transition, setPaused, QueueError,
} from "./store.js";
import { storeAttachments } from "./attachments.js";
import { pendingRequests, answerRequest, getRequest, closedUnnoted, isAway, setAway, describeToolCall, type RemoteRequest } from "./remote.js";

export interface TgConfig {
  token: string;
  enabled: boolean;
  allowedUserId: number | null;
  defaultProject: string | null;
  /** Extra project names → absolute paths (set on the Mac with `cq telegram alias`). */
  aliases: Record<string, string>;
  notify: { completed: boolean; failed: boolean; attention: boolean; started: boolean; queueEmpty: boolean };
  pairCode?: string | null;
  pairExpires?: number | null;
}

const DEFAULT_TG: TgConfig = {
  token: "", enabled: false, allowedUserId: null, defaultProject: null, aliases: {},
  notify: { completed: true, failed: true, attention: true, started: false, queueEmpty: true },
};

export const tgPath = () => join(paths.home, "telegram.json");

export function loadTg(): TgConfig {
  if (!existsSync(tgPath())) return structuredClone(DEFAULT_TG);
  const raw = JSON.parse(readFileSync(tgPath(), "utf8"));
  return { ...structuredClone(DEFAULT_TG), ...raw, notify: { ...DEFAULT_TG.notify, ...(raw.notify ?? {}) }, aliases: raw.aliases ?? {} };
}

export function saveTg(c: TgConfig): void {
  ensureHome();
  const tmp = tgPath() + ".tmp";
  writeFileSync(tmp, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, tgPath());
}

export function apiBase(): string { return process.env.CQ_TELEGRAM_API ?? "https://api.telegram.org"; }

// ------------------------------------------------------------------ API client

export class TgApi {
  constructor(private token: string, private base = apiBase()) {}

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 40_000, signal?: AbortSignal): Promise<T> {
    const ctl = AbortSignal.timeout(timeoutMs);
    const res = await fetch(`${this.base}/bot${this.token}/${method}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(params),
      signal: signal ? AbortSignal.any([ctl, signal]) : ctl,
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } };
    if (!body.ok) {
      const err = new Error(`Telegram ${method}: ${body.description ?? res.status}`) as Error & { retryAfter?: number; status?: number };
      err.retryAfter = body.parameters?.retry_after; err.status = res.status;
      throw err;
    }
    return body.result as T;
  }

  async download(fileId: string, dest: string): Promise<number> {
    const f = await this.call<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
    if (!f.file_path) throw new Error("Telegram did not return a file path");
    if ((f.file_size ?? 0) > 20 * 1024 * 1024) throw new Error("file larger than 20 MB");
    const res = await fetch(`${this.base}/file/bot${this.token}/${f.file_path}`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`download failed: ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    writeFileSync(dest, buf, { mode: 0o600 });
    return buf.length;
  }
}

type Btn = { text: string; callback_data: string };
interface TgMessage {
  message_id: number;
  from?: { id: number; username?: string };
  chat: { id: number; type: string };
  date: number;
  text?: string;
  caption?: string;
  photo?: { file_id: string; file_size?: number }[];
  document?: { file_id: string; file_name?: string; file_size?: number };
  reply_to_message?: { message_id: number };
}
interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; from: { id: number }; data?: string; message?: { message_id: number; chat: { id: number } } };
}

const MAX_LEN = 3900;
const clip = (s: string, n = MAX_LEN) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Commands that only take ids or nothing; safe to pass through to the shared command handler. */
const PASSTHROUGH = new Set(["list", "status", "history", "show", "hold", "release", "priority", "move", "next", "pause", "resume", "projects", "help"]);

export const TG_HELP = `Claude Queue remote control

Add a task
  just send a message → queued in your default project
  /add [--after 3] [--priority high] [--read-only|--docs-only] [--manual] text
  /in <project> text → a specific project
  a photo or file with a caption → task with that attachment
  /use <project> → set the default project · /projects

Check
  /status · /list · /show 5 · /log 5 · /history

Decide (or use the buttons under notifications)
  reply to a question notification → your answer continues the same Claude session
  /approve 5 [answer] · /accept 5 · /retry 5 · /skip 5 · /cancel 5

Away mode (approve permissions and answer Claude in your own VS Code/Cursor/terminal sessions)
  /away → forward permission requests, questions and finished turns here · /back → stop forwarding
  Queue tasks always forward permission requests and questions here.

Queue
  /pause · /resume · /next · /stop (asks to confirm)

Settings, hooks and file paths can only be changed on the Mac.`;

/** Commands shown in Telegram's "/" menu. Project shortcuts are added per paired chat. */
export const BOT_COMMANDS: { command: string; description: string }[] = [
  { command: "add", description: "Queue a task in the default project" },
  { command: "in", description: "Queue a task in a project: /in <project> <text>" },
  { command: "use", description: "Choose the default project" },
  { command: "status", description: "What is running now" },
  { command: "list", description: "Queued and attention-needed tasks" },
  { command: "show", description: "Task details: /show <id>" },
  { command: "log", description: "Claude's last steps: /log <id>" },
  { command: "away", description: "Forward approvals from my own sessions" },
  { command: "back", description: "Stop forwarding (I'm at the Mac)" },
  { command: "requests", description: "Open approval requests" },
  { command: "approve", description: "Approve / answer: /approve <id> [answer]" },
  { command: "retry", description: "Retry a task: /retry <id>" },
  { command: "accept", description: "Mark done after review: /accept <id>" },
  { command: "skip", description: "Skip a task: /skip <id>" },
  { command: "cancel", description: "Cancel a task: /cancel <id>" },
  { command: "pause", description: "Pause the queue" },
  { command: "resume", description: "Resume the queue" },
  { command: "history", description: "Finished tasks" },
  { command: "projects", description: "Projects and their shortcuts" },
  { command: "help", description: "All commands" },
];
const RESERVED = new Set([...BOT_COMMANDS.map((c) => c.command), "start", "pair", "next", "stop", "answer", "remove", "logs", "hold", "release", "priority", "move"]);

/** Telegram command names: a-z, 0-9, _ ; max 32 chars. Returns null if unusable or reserved. */
export function projectSlug(name: string): string | null {
  const s = name.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);
  if (!s || RESERVED.has(s) || /^\d/.test(s)) return null;
  return s;
}

// ------------------------------------------------------------------ bridge

export interface BridgeOpts { log?: (m: string) => void; api?: TgApi; pollTimeoutSec?: number }

export class TelegramBridge {
  private api: TgApi | null = null;
  private token = "";
  private log: (m: string) => void;
  private stopped = false;
  private abort = new AbortController();

  constructor(private db: DB, private opts: BridgeOpts = {}) {
    this.log = opts.log ?? (() => {});
  }

  stop() { this.stopped = true; this.abort.abort(); }

  private client(cfg: TgConfig): TgApi {
    if (this.opts.api) return this.opts.api;
    if (!this.api || this.token !== cfg.token) { this.api = new TgApi(cfg.token); this.token = cfg.token; }
    return this.api;
  }

  /** Main loop: poll updates, then flush notifications. Survives network errors with backoff. */
  async run(): Promise<void> {
    void this.fastLoop();
    let backoff = 1000;
    while (!this.stopped) {
      let cfg: TgConfig;
      try { cfg = loadTg(); } catch (e) { this.log(`telegram config error: ${(e as Error).message}`); await this.sleep(10_000); continue; }
      if (!cfg.enabled || !cfg.token || !cfg.allowedUserId) { await this.sleep(5000); continue; }
      try {
        await this.pollOnce(cfg);
        backoff = 1000;
      } catch (e) {
        if (this.stopped) break;
        const err = e as Error & { retryAfter?: number; status?: number };
        this.log(`telegram: ${err.message}`);
        if (err.status === 401) { this.log("telegram token rejected; disable with `cq telegram disable` or run setup again"); await this.sleep(60_000); continue; }
        await this.sleep(err.retryAfter ? err.retryAfter * 1000 : backoff);
        backoff = Math.min(60_000, backoff * 2);
      }
    }
  }

  /** Sends notifications and approval requests within ~1 s, independent of the long poll. */
  private async fastLoop() {
    while (!this.stopped) {
      try {
        const cfg = loadTg();
        if (cfg.enabled && cfg.token && cfg.allowedUserId) {
          await this.syncCommands(cfg);
          await this.flushRequests(cfg);
          await this.flushNotifications(cfg);
        }
      } catch (e) { this.log(`telegram send: ${(e as Error).message}`); await this.sleep(3000); }
      await this.sleep(1000);
    }
  }

  private sleep(ms: number) {
    return new Promise<void>((r) => { const t = setTimeout(r, ms); this.abort.signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true }); });
  }

  async pollOnce(cfg: TgConfig): Promise<void> {
    const api = this.client(cfg);
    const offset = Number(kvGet(this.db, "tg_offset") ?? 0);
    const timeout = this.opts.pollTimeoutSec ?? 25;
    const updates = await api.call<TgUpdate[]>("getUpdates", { offset, timeout, allowed_updates: ["message", "callback_query"] }, (timeout + 15) * 1000, this.abort.signal);
    for (const u of updates) {
      // Persist the offset first: a crash while handling never replays (and never double-adds) a message.
      kvSet(this.db, "tg_offset", String(u.update_id + 1));
      try { await this.handle(cfg, api, u); }
      catch (e) { this.log(`telegram handler error: ${(e as Error).message}`); }
    }
  }

  private authorized(cfg: TgConfig, userId: number | undefined, chatType: string | undefined) {
    return userId !== undefined && userId === cfg.allowedUserId && chatType === "private";
  }

  async handle(cfg: TgConfig, api: TgApi, u: TgUpdate): Promise<void> {
    if (u.callback_query) {
      const q = u.callback_query;
      if (!this.authorized(cfg, q.from.id, "private")) { await api.call("answerCallbackQuery", { callback_query_id: q.id, text: "Not allowed" }); return; }
      const reply = await this.onButton(q.data ?? "");
      await api.call("answerCallbackQuery", { callback_query_id: q.id, text: clip(reply.split("\n")[0], 190) });
      const quiet = /^(perm|ask|stopdone|use):/.test(q.data ?? "");
      if (quiet && q.message) {
        // Remove the buttons so a decision can't be made twice; show what was decided.
        await api.call("editMessageReplyMarkup", { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
        await this.send(api, q.message.chat.id, reply);
      } else if (q.message) await this.send(api, q.message.chat.id, reply);
      return;
    }
    const m = u.message;
    if (!m) return;
    if (!this.authorized(cfg, m.from?.id, m.chat.type)) {
      this.log(`telegram: ignored message from unauthorized user ${m.from?.id ?? "?"} (${m.chat.type})`);
      return;
    }
    const out = await this.onMessage(cfg, api, m);
    if (out) await this.send(api, m.chat.id, out.text, out.buttons, out.taskId);
  }

  async send(api: TgApi, chatId: number, text: string, buttons?: Btn[][], taskId?: number) {
    const r = await api.call<{ message_id: number }>("sendMessage", {
      chat_id: chatId, text: clip(text), disable_web_page_preview: true,
      ...(buttons?.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
    });
    if (taskId) kvSet(this.db, `tgmsg:${r.message_id}`, String(taskId));
  }

  // ---------------------------------------------------------------- messages

  async onMessage(cfg: TgConfig, api: TgApi, m: TgMessage): Promise<{ text: string; buttons?: Btn[][]; taskId?: number } | null> {
    const text = (m.text ?? m.caption ?? "").trim();
    const hasFile = !!(m.photo?.length || m.document);

    // Reply to an approval/question/away message → answer that request.
    if (m.reply_to_message && text && !text.startsWith("/")) {
      const ref = kvGet(this.db, `tgreq:${m.reply_to_message.message_id}`);
      if (ref) return { text: this.replyToRequest(ref, text) };
    }
    // Reply to a notification about a task → answer it.
    if (m.reply_to_message && text && !text.startsWith("/")) {
      const tid = Number(kvGet(this.db, `tgmsg:${m.reply_to_message.message_id}`) ?? 0);
      if (tid) return { text: this.answer(tid, text) };
    }

    if (!text.startsWith("/")) {
      if (!text) return hasFile ? { text: "Add a caption describing the task to the photo/file." } : null;
      return this.add(cfg, api, m, cfg.defaultProject, text);
    }

    const [head, ...restParts] = text.split(/\s+/);
    const cmd = head.slice(1).split("@")[0].toLowerCase();
    const rest = text.slice(head.length).trim();
    const ctxCwd = this.projectPath(cfg, cfg.defaultProject) ?? paths.home;

    switch (cmd) {
      case "start": case "help": return { text: TG_HELP };
      case "pair": return { text: "This bot is already paired." };
      case "add": return this.add(cfg, api, m, cfg.defaultProject, rest);
      case "in": {
        const name = restParts[0];
        if (!name) return { text: "Usage: /in <project> <task text>" };
        return this.add(cfg, api, m, name, rest.slice(name.length).trim());
      }
      case "use": {
        if (!rest) {
          const names = this.projectNames(cfg);
          if (!names.length) return { text: this.projectList(cfg) };
          return { text: `Default project: ${cfg.defaultProject ?? "(none)"}\nChoose one:`, buttons: names.map((n) => [{ text: n === cfg.defaultProject ? `• ${n}` : n, callback_data: `use:${n}`.slice(0, 64) }]) };
        }
        if (!this.projectPath(cfg, rest)) return { text: `Unknown project "${rest}".\n${this.projectList(cfg)}` };
        const c = loadTg(); c.defaultProject = rest; saveTg(c);
        return { text: `Default project is now ${rest}` };
      }
      case "projects": return { text: this.projectList(cfg) };
      case "away": setAway(this.db, true); return { text: "🛫 Away mode ON. Permission requests, questions and finished turns from your interactive Claude sessions on the Mac come here (only while the worker runs). /back to stop." };
      case "back": setAway(this.db, false); return { text: "🏠 Away mode OFF. Interactive sessions use the normal dialogs on the Mac again. Queue tasks still ask here." };
      case "requests": {
        const p = pendingRequests(this.db);
        return { text: p.length ? p.map((r) => `#r${r.id} ${r.kind} · ${basename(r.project_path ?? "")} · expires ${new Date(r.expires_at).toLocaleTimeString()}`).join("\n") : "No pending requests." };
      }
      case "log": case "logs": {
        const id = Number(restParts[0]?.replace("#", ""));
        if (!Number.isInteger(id) || id <= 0) return { text: "Usage: /log <id>" };
        return { text: this.logTail(id) };
      }
      case "approve": case "answer": {
        const id = Number(restParts[0]?.replace("#", ""));
        if (!Number.isInteger(id) || id <= 0) return { text: "Usage: /approve <id> [answer]" };
        return { text: this.answer(id, rest.slice(restParts[0].length).trim() || undefined) };
      }
      case "accept": case "retry": case "skip": case "cancel": case "remove": {
        const id = Number(restParts[0]?.replace("#", ""));
        if (!Number.isInteger(id) || id <= 0) return { text: `Usage: /${cmd} <id>` };
        return { text: this.act(cmd === "remove" ? "cancel" : cmd, id) };
      }
      case "stop": {
        if (rest !== "yes") return { text: "This pauses the queue and interrupts the running task (its changes are kept). Send /stop yes to confirm." };
        const r = await execute(lineReader("stop --yes"), { db: this.db, cwd: ctxCwd, source: "telegram", env: {} });
        return { text: r.out };
      }
      default: {
        const shortcut = this.projectNames(cfg).find((n) => projectSlug(n) === cmd);
        if (shortcut) {
          if (!rest) { const c = loadTg(); c.defaultProject = shortcut; saveTg(c); return { text: `Default project is now ${shortcut}. Send a message to queue a task there, or /${cmd} <task>.` }; }
          return this.add(cfg, api, m, shortcut, rest);
        }
        if (!PASSTHROUGH.has(cmd)) return { text: `Unknown or Mac-only command /${cmd}. Send /help.` };
        const r = await execute(lineReader(`${cmd} ${cmd === "list" || cmd === "history" ? "--all " : ""}${rest}`), { db: this.db, cwd: ctxCwd, source: "telegram", env: {} });
        const extra = cmd === "status" ? `\naway mode: ${isAway(this.db) ? "ON (/back to stop)" : "off (/away to forward approvals from your own sessions)"}` : "";
        return { text: (r.out || "(no output)") + extra };
      }
    }
  }

  projectNames(cfg: TgConfig): string[] {
    return [...new Set([...Object.keys(cfg.aliases), ...listProjects(this.db).map((p) => p.name)])].sort();
  }

  /** Keep the "/" menu in Telegram up to date: built-in commands + one shortcut per project (only in your chat). */
  async syncCommands(cfg: TgConfig): Promise<void> {
    const shortcuts = this.projectNames(cfg).map((n) => ({ n, slug: projectSlug(n) })).filter((x): x is { n: string; slug: string } => !!x.slug)
      .slice(0, 100 - BOT_COMMANDS.length).map((x) => ({ command: x.slug, description: `Queue a task in ${x.n}`.slice(0, 256) }));
    const commands = [...shortcuts, ...BOT_COMMANDS];
    const sig = JSON.stringify([cfg.allowedUserId, commands]);
    if (kvGet(this.db, "tg_commands_sig") === sig) return;
    const api = this.client(cfg);
    await api.call("setMyCommands", { commands, scope: { type: "chat", chat_id: cfg.allowedUserId } });
    kvSet(this.db, "tg_commands_sig", sig);
  }

  private projectPath(cfg: TgConfig, name: string | null): string | null {
    if (!name) return null;
    if (cfg.aliases[name]) return cfg.aliases[name];
    const matches = listProjects(this.db).filter((p) => p.name === name);
    return matches.length === 1 ? matches[0].path : null;
  }

  private projectList(cfg: TgConfig): string {
    const names = new Set([...Object.keys(cfg.aliases), ...listProjects(this.db).map((p) => p.name)]);
    if (!names.size) return "No projects yet. Queue one task from the Mac inside a project folder (cq \"…\"), or add an alias there: cq telegram alias <name> <path>";
    return "Projects (tap a shortcut to make it the default, or /shortcut <task> to queue there):\n" +
      [...names].sort().map((n) => `${projectSlug(n) ? "/" + projectSlug(n) : "/in " + n} — ${n}${n === cfg.defaultProject ? " (default)" : ""}`).join("\n");
  }

  private async add(cfg: TgConfig, api: TgApi, m: TgMessage, projectName: string | null, text: string) {
    const projectPath = this.projectPath(cfg, projectName);
    if (!projectPath) return { text: projectName ? `Unknown project "${projectName}".\n${this.projectList(cfg)}` : `No default project. Set one with /use <project>.\n${this.projectList(cfg)}` };
    const r = lineReader(text);
    let f;
    try { f = readFlags(r, ["after", "priority"], ["manual", "read-only", "docs-only"]); }
    catch (e) { return { text: (e as Error).message }; }
    const prompt = r.rest();
    if (!prompt.trim()) return { text: "The task text is empty." };
    let staging: string | null = null;
    try {
      const files: string[] = [];
      const fileId = m.photo?.length ? m.photo[m.photo.length - 1].file_id : m.document?.file_id;
      if (fileId) {
        staging = mkdtempSync(join(tmpdir(), "cq-tg-"));
        const name = m.document?.file_name ? basename(m.document.file_name).replace(/[^\w.\-]+/g, "_") : `photo-${m.message_id}.jpg`;
        const dest = join(staging, name || "file");
        await api.download(fileId, dest);
        files.push(dest);
      }
      const cfgQ = loadConfig();
      const t = addTask(this.db, {
        cwd: projectPath, prompt, source: "telegram",
        priority: parsePriority(f.flags.priority?.[0]),
        dependsOn: (f.flags.after ?? []).flatMap(parseIdList),
        mode: f.bools.has("manual") ? "manual" : "managed",
        scope: f.bools.has("read-only") ? "read-only" : f.bools.has("docs-only") ? "docs-only" : undefined,
        attach: files.length ? (id) => storeAttachments(id, files) : undefined,
      }, cfgQ.maxRetries);
      const notes = [t.depends_on.length ? `after #${t.depends_on.join(", #")}` : "", t.attachments.length ? `${t.attachments.length} attachment` : "", t.scope !== "normal" ? t.scope : "", t.mode === "manual" ? "waits for approval" : ""].filter(Boolean).join(" · ");
      return { text: `Queued #${t.id} in ${projectName ?? basename(projectPath)}: ${t.title}${notes ? `\n${notes}` : ""}`, buttons: [[{ text: "Cancel", callback_data: `cancel:${t.id}` }, { text: "Status", callback_data: "status:0" }]], taskId: t.id };
    } catch (e) {
      return { text: `Not queued: ${(e as Error).message}` };
    } finally { if (staging) rmSync(staging, { recursive: true, force: true }); }
  }

  private answer(id: number, text?: string): string {
    try {
      const t = mustGet(this.db, id);
      if (t.status !== "WAITING_FOR_APPROVAL") return `#${id} is ${t.status}, not waiting for you.`;
      approveTask(this.db, id, text);
      return text && (t.wait_kind === "question" || t.wait_kind === "permission")
        ? `#${id}: answer sent; Claude continues the same session when its turn comes.`
        : `#${id} approved.`;
    } catch (e) { return `#${id}: ${(e as Error).message}`; }
  }

  private act(verb: string, id: number): string {
    try {
      const t = mustGet(this.db, id);
      switch (verb) {
        case "accept": acceptTask(this.db, id); return `#${id} marked completed.`;
        case "retry": { const r = retryTask(this.db, id); return `#${id} queued again${r.resume_prompt && r.session_id ? " (continues its session)" : ""}.`; }
        case "skip": skipTask(this.db, id); return `#${id} skipped.`;
        case "approve": return this.answer(id);
        case "cancel":
          if (t.status === "RUNNING" || t.status === "VERIFYING") {
            tx(this.db, () => transition(this.db, id, "CANCELLED", { from: [t.status], fields: { error: "cancelled from Telegram", error_kind: "cancelled", activity: null }, message: "cancelled from Telegram" }));
            return `#${id} cancelled; Claude is being stopped (changes so far are kept).`;
          }
          removeTask(this.db, id); return `#${id} removed.`;
      }
      return "Unknown action";
    } catch (e) { return `#${id}: ${(e as QueueError).message}`; }
  }

  async onButton(data: string): Promise<string> {
    const [verb, idStr] = data.split(":");
    const id = Number(idStr);
    if (verb === "status") return (await execute(lineReader("status"), { db: this.db, cwd: paths.home, source: "telegram", env: {} })).out;
    if (verb === "show") return Number.isInteger(id) && id > 0 ? (await execute(lineReader(`show ${id}`), { db: this.db, cwd: paths.home, source: "telegram", env: {} })).out : "bad id";
    if (verb === "log") return this.logTail(id);
    if (verb === "resume") { setPaused(this.db, false); return "Queue resumed."; }
    if (verb === "use") {
      const name = data.slice(4);
      const cfg = loadTg();
      if (!this.projectPath(cfg, name)) return "Unknown project";
      cfg.defaultProject = name; saveTg(cfg);
      return `Default project is now ${name}`;
    }
    if (verb === "perm") {
      const [, rid, choice] = data.split(":");
      const r = getRequest(this.db, Number(rid));
      if (!r || r.kind !== "permission") return "Unknown request";
      if (choice !== "allow" && choice !== "deny") return "Unknown choice";
      return answerRequest(this.db, r.id, { decision: choice }) ? (choice === "allow" ? "✅ Allowed (this one time)." : "❌ Denied.") : "This request already expired or was answered.";
    }
    if (verb === "ask") {
      const [, rid, qi, oi] = data.split(":");
      return this.answerQuestion(Number(rid), Number(qi), { option: Number(oi) });
    }
    if (verb === "stopdone") {
      return answerRequest(this.db, Number(data.split(":")[1]), { done: true }) ? "OK, Claude stays stopped." : "Already handled.";
    }
    if (!["accept", "retry", "skip", "approve", "cancel"].includes(verb) || !Number.isInteger(id) || id <= 0) return "Unknown button";
    return this.act(verb, id);
  }

  private logTail(id: number): string {
    const t = getTask(this.db, id);
    if (!t) return `#${id} not found`;
    const f = taskLogPath(id, t.attempt);
    if (!existsSync(f)) return `#${id} has no log yet.`;
    const lines: string[] = [];
    for (const l of readFileSync(f, "utf8").split("\n")) {
      try {
        const e = JSON.parse(l);
        if (e.type === "assistant") for (const c of e.message?.content ?? []) {
          if (c.type === "text") lines.push(`💬 ${String(c.text).slice(0, 500)}`);
          if (c.type === "tool_use") lines.push(`🔧 ${c.name} ${JSON.stringify(c.input).slice(0, 120)}`);
        } else if (e.cq === "exit") lines.push(`⏹ exit ${e.code ?? ""} ${e.errorKind ?? ""}`);
      } catch { /* skip */ }
    }
    return clip(`#${id} ${t.title} — last activity:\n` + lines.slice(-25).join("\n"));
  }

  // ---------------------------------------------------------------- approval requests

  async flushRequests(cfg: TgConfig): Promise<void> {
    const api = this.client(cfg);
    for (const r of closedUnnoted(this.db)) {
      if (!r.tg_message_ids && r.status === "cancelled") continue; // never shown, nothing to retract
      await this.send(api, cfg.allowedUserId!, r.status === "cancelled"
        ? `☑️ Request r${r.id} (${r.kind}) was handled on the Mac.`
        : `⌛ Request r${r.id} (${r.kind}) expired without an answer${r.task_id ? ` — queue task #${r.task_id} treats it as denied` : " — the dialog is still open on the Mac"}.`);
    }
    for (const r of pendingRequests(this.db)) {
      if (r.tg_message_ids) continue;
      const ids: Record<string, number> = {};
      for (const m of this.renderRequest(r)) {
        const res = await api.call<{ message_id: number }>("sendMessage", { chat_id: cfg.allowedUserId, text: clip(m.text), disable_web_page_preview: true, ...(m.buttons ? { reply_markup: { inline_keyboard: m.buttons } } : {}) });
        ids[String(res.message_id)] = m.q ?? -1;
        kvSet(this.db, `tgreq:${res.message_id}`, `${r.id}:${m.q ?? -1}`);
      }
      this.db.prepare("UPDATE remote_requests SET tg_message_ids=? WHERE id=?").run(JSON.stringify(ids), r.id);
    }
  }

  private where(r: RemoteRequest, client?: string | null): string {
    const proj = r.project_path ? basename(r.project_path) : "?";
    return r.task_id ? `queue task #${r.task_id} · ${proj}` : `your ${client && /vscode/i.test(client) ? "VS Code/Cursor" : client ?? "Claude"} session · ${proj}`;
  }

  renderRequest(r: RemoteRequest): { text: string; buttons?: Btn[][]; q?: number }[] {
    const p = JSON.parse(r.payload) as Record<string, unknown>;
    const mins = Math.max(1, Math.round((r.expires_at - Date.now()) / 60_000));
    if (r.kind === "permission") {
      return [{ text: `🔐 Permission request — ${this.where(r, p.client as string)}\n\n${describeToolCall(String(p.tool_name), (p.tool_input ?? {}) as Record<string, unknown>)}\n\nAllow applies to this one call only. Reply with text to deny and tell Claude what to do instead. Expires in ${mins} min.`,
        buttons: [[{ text: "✅ Allow once", callback_data: `perm:${r.id}:allow` }, { text: "❌ Deny", callback_data: `perm:${r.id}:deny` }]] }];
    }
    if (r.kind === "question") {
      const qs = (p.questions ?? []) as { question?: string; header?: string; options?: { label?: string; description?: string }[] }[];
      return qs.map((q, qi) => ({
        q: qi,
        text: `❓ Claude asks (${this.where(r, p.client as string)})${qs.length > 1 ? ` ${qi + 1}/${qs.length}` : ""}\n\n${q.header ? q.header + ": " : ""}${q.question ?? ""}\n${(q.options ?? []).map((o, oi) => `${oi + 1}. ${o.label ?? ""}${o.description ? ` — ${o.description}` : ""}`).join("\n")}\n\nTap an option or reply with your own answer. Expires in ${mins} min.`,
        buttons: (q.options ?? []).map((o, oi) => [{ text: clip(String(o.label ?? `Option ${oi + 1}`), 60), callback_data: `ask:${r.id}:${qi}:${oi}` }]),
      }));
    }
    return [{ text: `💬 Claude finished a turn (${this.where(r, p.client as string)}):\n\n${clip(String(p.message ?? ""), 3000)}\n\nReply to this message to continue the conversation from here. Expires in ${mins} min.`,
      buttons: [[{ text: "Done — let it stop", callback_data: `stopdone:${r.id}` }]] }];
  }

  private replyToRequest(ref: string, text: string): string {
    const [rid, qi] = ref.split(":").map(Number);
    const r = getRequest(this.db, rid);
    if (!r || r.status !== "pending") return "This request already expired or was answered.";
    if (r.kind === "permission") return answerRequest(this.db, rid, { decision: "deny", message: text }) ? "❌ Denied; your message was passed to Claude." : "Already handled.";
    if (r.kind === "stop") return answerRequest(this.db, rid, { reply: text }) ? "➡️ Sent. Claude continues in your session on the Mac." : "Already handled.";
    return this.answerQuestion(rid, qi, { text });
  }

  /** Collect answers per question; the request completes when every question has one. */
  private answerQuestion(rid: number, qi: number, a: { option?: number; text?: string }): string {
    const r = getRequest(this.db, rid);
    if (!r || r.kind !== "question" || r.status !== "pending") return "This question already expired or was answered.";
    const qs = (JSON.parse(r.payload).questions ?? []) as { question?: string; options?: { label?: string }[] }[];
    const q = qs[qi];
    if (!q) return "Unknown question";
    const value = a.text ?? q.options?.[a.option ?? -1]?.label;
    if (!value) return "Unknown option";
    const key = `reqpart:${rid}`;
    const parts = JSON.parse(kvGet(this.db, key) ?? "{}") as Record<string, string>;
    parts[String(q.question ?? qi)] = value;
    kvSet(this.db, key, JSON.stringify(parts));
    if (Object.keys(parts).length < qs.length) return `Noted "${value}". ${qs.length - Object.keys(parts).length} question(s) left.`;
    return answerRequest(this.db, rid, { answers: parts }) ? `✅ Answered: ${Object.values(parts).join(" · ")}` : "Already handled.";
  }

  // ---------------------------------------------------------------- notifications

  async flushNotifications(cfg: TgConfig): Promise<void> {
    const api = this.client(cfg);
    const cursorRaw = kvGet(this.db, "tg_event_cursor");
    const max = (this.db.prepare("SELECT COALESCE(MAX(id),0) m FROM events").get() as { m: number }).m;
    if (cursorRaw === undefined) { kvSet(this.db, "tg_event_cursor", String(max)); return; } // don't replay history
    const rows = this.db.prepare("SELECT * FROM events WHERE id > ? ORDER BY id LIMIT 50").all(Number(cursorRaw)) as { id: number; task_id: number | null; kind: string; to_status: string | null; message: string | null }[];
    for (const ev of rows) {
      const n = this.describe(cfg, ev);
      if (n) await this.send(api, cfg.allowedUserId!, n.text, n.buttons, ev.task_id ?? undefined);
      kvSet(this.db, "tg_event_cursor", String(ev.id));
    }
  }

  describe(cfg: TgConfig, ev: { task_id: number | null; kind: string; to_status: string | null; message: string | null }): { text: string; buttons?: Btn[][] } | null {
    if (ev.kind === "queue_empty") return cfg.notify.queueEmpty ? { text: "📭 Queue is empty." } : null;
    if (ev.kind === "paused" && ev.message && ev.message !== "paused by user" && cfg.notify.failed) return { text: `⏸ Queue paused: ${ev.message}`, buttons: [[{ text: "Resume", callback_data: "resume:0" }, { text: "Status", callback_data: "status:0" }]] };
    if (ev.kind !== "transition" || !ev.task_id || !ev.to_status) return null;
    const t = getTask(this.db, ev.task_id);
    if (!t) return null;
    const head = `#${t.id} [${basename(t.project_path)}] ${t.title}`;
    const showBtn = { text: "Details", callback_data: `show:${t.id}` };
    switch (ev.to_status) {
      case "RUNNING":
        return cfg.notify.started ? { text: `▶️ Started ${head}` } : null;
      case "COMPLETED": {
        if (!cfg.notify.completed) return null;
        const ver = t.verification_json ? JSON.parse(t.verification_json) as { checks: { name: string; status: string }[] } : null;
        const changed = t.changed_files_json ? (JSON.parse(t.changed_files_json) as string[]).length : 0;
        const checks = ver?.checks.length ? ver.checks.map((c) => `${c.name} ${c.status}`).join(", ") : "no automated checks";
        return { text: `✅ Done ${head}\n${t.summary ? clip(t.summary, 600) + "\n" : ""}${changed} file(s) changed · ${checks}`, buttons: [[showBtn]] };
      }
      case "FAILED":
        return cfg.notify.failed ? { text: `❌ Failed ${head}\n${clip(t.error ?? "", 700)}`, buttons: [[{ text: "Retry", callback_data: `retry:${t.id}` }, { text: "Skip", callback_data: `skip:${t.id}` }, showBtn], [{ text: "Accept anyway", callback_data: `accept:${t.id}` }, { text: "Log", callback_data: `log:${t.id}` }]] } : null;
      case "INTERRUPTED":
        return cfg.notify.failed ? { text: `⚠️ Interrupted ${head}\n${t.error ?? ""}\nRetry continues the same session after it checks what was already done.`, buttons: [[{ text: "Retry", callback_data: `retry:${t.id}` }, { text: "Accept", callback_data: `accept:${t.id}` }, { text: "Skip", callback_data: `skip:${t.id}` }]] } : null;
      case "BLOCKED":
        return cfg.notify.attention ? { text: `⛔ Blocked ${head}\n${t.blocked_reason ?? ""}`, buttons: t.error_kind === "usage_limit" ? [[showBtn]] : [[{ text: "Retry", callback_data: `retry:${t.id}` }, { text: "Skip", callback_data: `skip:${t.id}` }, showBtn]] } : null;
      case "WAITING_FOR_APPROVAL": {
        if (!cfg.notify.attention) return null;
        if (t.wait_kind === "manual") return { text: `🟡 Ready to run (manual review) ${head}`, buttons: [[{ text: "Approve & run", callback_data: `approve:${t.id}` }, { text: "Skip", callback_data: `skip:${t.id}` }, showBtn]] };
        if (t.wait_kind === "question") return { text: `❓ Claude asks about ${head}:\n${t.blocked_reason ?? ""}\n\nReply to this message with your answer.`, buttons: [[{ text: "Use your judgement", callback_data: `approve:${t.id}` }, { text: "Skip", callback_data: `skip:${t.id}` }]] };
        if (t.wait_kind === "permission") return { text: `🔐 Permission needed ${head}:\n${t.blocked_reason ?? ""}\n\nPermissions can only be granted on the Mac (allowedTools / settings.json). After that, tap Continue.`, buttons: [[{ text: "Continue", callback_data: `approve:${t.id}` }, { text: "Skip", callback_data: `skip:${t.id}` }]] };
        return { text: `👀 Review needed ${head}\n${t.blocked_reason ?? ""}`, buttons: [[{ text: "Accept", callback_data: `accept:${t.id}` }, { text: "Retry", callback_data: `retry:${t.id}` }, showBtn]] };
      }
      default: return null;
    }
  }
}

// ------------------------------------------------------------------ pairing (run on the Mac)

export function newPairCode(): string { return String(randomInt(100000, 999999)); }

/**
 * Wait for "/pair CODE" from Telegram and bind that user. Used by `cq telegram setup`.
 * Only messages in a private chat with the correct, unexpired code are accepted.
 */
export async function waitForPairing(api: TgApi, code: string, timeoutMs: number, log: (m: string) => void): Promise<{ userId: number; username?: string } | null> {
  const until = Date.now() + timeoutMs;
  let offset = 0;
  try { const old = await api.call<TgUpdate[]>("getUpdates", { timeout: 0 }); if (old.length) offset = old[old.length - 1].update_id + 1; } catch { /* ignore */ }
  while (Date.now() < until) {
    const ups = await api.call<TgUpdate[]>("getUpdates", { offset, timeout: Math.min(20, Math.max(1, Math.floor((until - Date.now()) / 1000))) }, 35_000);
    for (const u of ups) {
      offset = u.update_id + 1;
      const m = u.message;
      if (!m || m.chat.type !== "private" || !m.from) continue;
      const text = (m.text ?? "").trim();
      if (text === `/pair ${code}` || text === code) {
        await api.call("getUpdates", { offset, timeout: 0 }); // acknowledge
        await api.call("sendMessage", { chat_id: m.chat.id, text: "✅ Paired with Claude Queue on your Mac. Send /help." });
        return { userId: m.from.id, username: m.from.username };
      }
      if (text.startsWith("/pair") || text === "/start") {
        await api.call("sendMessage", { chat_id: m.chat.id, text: "Send /pair followed by the 6-digit code shown on your Mac." });
      }
      log(`ignored message from ${m.from.id}`);
    }
  }
  return null;
}
