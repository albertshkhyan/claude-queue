import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DB } from "./db.js";
import type { Ctx, Out } from "./commands.js";
import { loadConfig, validateConfig } from "./config.js";
import { paths } from "./paths.js";
import { hooksStatus, claudeDir } from "./hooks-install.js";
import { workerStatus } from "./worker.js";
import { STATUSES } from "./state.js";
import { plistPath } from "./launchd.js";

export async function doctor(db: DB, ctx: Ctx): Promise<Out> {
  const lines: string[] = [];
  let problems = 0;
  const okL = (m: string) => lines.push(`✓ ${m}`);
  const warn = (m: string) => lines.push(`⚠ ${m}`);
  const fail = (m: string) => { problems++; lines.push(`✗ ${m}`); };

  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj > 22 || (maj === 22 && min >= 5)) okL(`node ${process.versions.node} (${process.execPath})`); else fail(`node ${process.versions.node}: need >= 22.5 for node:sqlite`);

  let cfg;
  try { cfg = loadConfig(); const e = validateConfig(cfg); if (e.length) fail(`config: ${e.join("; ")}`); else okL(`config ${existsSync(paths.config) ? paths.config : "(defaults)"}`); }
  catch (e) { fail((e as Error).message); return { code: 1, out: lines.join("\n") }; }

  const v = spawnSync(cfg.claudeBin, ["--version"], { encoding: "utf8", timeout: 15_000 });
  if (v.status === 0) okL(`claude CLI: ${v.stdout.trim()} (${cfg.claudeBin})`);
  else fail(`claude CLI not runnable as "${cfg.claudeBin}" — set: cq settings claudeBin '"/full/path/to/claude"'`);

  if (ctx.env.ANTHROPIC_API_KEY) {
    if (cfg.stripApiKey) warn("ANTHROPIC_API_KEY is set in your shell; the worker removes it so tasks use your logged-in Claude plan (stripApiKey=true)");
    else warn("ANTHROPIC_API_KEY is set and stripApiKey=false: queued tasks may be billed to the API key");
  } else okL("no ANTHROPIC_API_KEY in environment (tasks use the CLI's logged-in account)");

  try {
    const ic = db.prepare("PRAGMA integrity_check").get() as Record<string, string>;
    const res = Object.values(ic)[0];
    if (res === "ok") okL(`database ${paths.db}`); else fail(`database integrity: ${res}`);
  } catch (e) { fail(`database: ${(e as Error).message}`); }
  const bad = db.prepare(`SELECT id, status FROM tasks WHERE status NOT IN (${STATUSES.map(() => "?").join(",")})`).all(...STATUSES) as { id: number; status: string }[];
  if (bad.length) fail(`corrupt task records: ${bad.map((b) => `#${b.id}(${b.status})`).join(", ")} — fix with: cq skip <id> after inspection, or restore a backup`);

  try { const m = statSync(paths.home).mode & 0o777; if (m & 0o077) warn(`${paths.home} permissions ${m.toString(8)}; expected 700`); else okL(`data dir ${paths.home} (700)`); } catch { /* created on demand */ }

  const w = workerStatus(db);
  if (w.online) okL(`worker online (${w.live.join(", ")})`); else warn("worker offline — start: cq start (or login item: cq launchd install)");

  try {
    const h = hooksStatus();
    if (h.missing.length === 0 && !h.stale) okL(`hooks installed in ${h.path}`);
    else if (h.installed.length === 0) warn(`hooks not installed (${h.path}) — interactive-session detection and /queue interception are off: cq hooks install`);
    else warn(`hooks incomplete/stale (${h.missing.join(", ") || "old command path"}) — run: cq hooks install`);
  } catch (e) { fail((e as Error).message); }

  const skill = join(claudeDir(), "skills", "queue", "SKILL.md");
  if (existsSync(skill)) okL(`skill ${skill}`); else warn(`skill missing: ${skill} — run install.sh`);

  if (process.platform === "darwin") lines.push(existsSync(plistPath()) ? `• login item installed (${plistPath()})` : "• login item not installed (optional: cq launchd install)");

  try {
    const { loadTg } = await import("./telegram.js");
    const tg = loadTg();
    if (tg.enabled && tg.allowedUserId) {
      okL(`telegram remote control enabled (user ${tg.allowedUserId}, default project ${tg.defaultProject ?? "none"})`);
      if (cfg.keepAwake !== "always") warn("telegram is on but keepAwake is not \"always\": the Mac may sleep and stop receiving messages (cq settings keepAwake '\"always\"')");
      if (!w.online) warn("telegram runs inside the worker, which is offline");
    } else lines.push("• telegram remote control off (optional: cq telegram setup)");
  } catch (e) { warn(`telegram config unreadable: ${(e as Error).message}`); }

  const interrupted = db.prepare("SELECT COUNT(*) n FROM tasks WHERE status='INTERRUPTED'").get() as { n: number };
  if (interrupted.n) warn(`${interrupted.n} interrupted task(s): cq recover`);
  const git = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (git.status === 0) okL(git.stdout.trim()); else warn("git not found: changed-file evidence unavailable");

  lines.push("", problems ? `${problems} problem(s) found` : "no blocking problems");
  return { code: problems ? 1 : 0, out: lines.join("\n") };
}
