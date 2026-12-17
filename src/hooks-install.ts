import { readFileSync, writeFileSync, existsSync, copyFileSync, renameSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { installRoot, paths, ensureHome } from "./paths.js";

export const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Notification", "Stop", "StopFailure", "Interrupt", "SessionEnd"] as const;
/** Hooks that may wait for your answer from Telegram need a long timeout (they return immediately otherwise). */
const LONG_WAIT = new Set(["PermissionRequest", "PreToolUse", "Stop"]);
const MARKER = "claude-queue-hook";

export function claudeDir(): string { return process.env.CQ_CLAUDE_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"); }
export function settingsPath(): string { return join(claudeDir(), "settings.json"); }

export function hookCommand(): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  // Absolute node path: GUI apps (Cursor/VS Code launched from the Dock) may not have nvm/homebrew on PATH.
  return `${q(process.execPath)} --disable-warning=ExperimentalWarning ${q(join(installRoot(), "dist", "src", "hook.js"))} # ${MARKER}`;
}

type HookEntry = { matcher?: string; hooks: { type: string; command?: string; timeout?: number }[] };
type Settings = { hooks?: Record<string, HookEntry[]>; [k: string]: unknown };

function isOurs(h: { command?: string }) { return typeof h.command === "string" && h.command.includes(MARKER); }

function readSettings(): Settings {
  const p = settingsPath();
  if (!existsSync(p)) return {};
  const raw = readFileSync(p, "utf8");
  if (!raw.trim()) return {};
  try { return JSON.parse(raw) as Settings; }
  catch (e) { throw new Error(`${p} is not valid JSON (${(e as Error).message}); not modifying it`); }
}

function backup(): string | null {
  const p = settingsPath();
  if (!existsSync(p)) return null;
  ensureHome();
  const dest = join(paths.backups, `claude-settings-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  copyFileSync(p, dest);
  return dest;
}

function write(s: Settings) {
  const p = settingsPath();
  mkdirSync(claudeDir(), { recursive: true });
  const tmp = p + ".cq-tmp";
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  renameSync(tmp, p);
}

/** Remove our entries from every event, leaving all other hooks untouched. Returns the number removed. */
function strip(s: Settings): number {
  let n = 0;
  if (!s.hooks) return 0;
  for (const ev of Object.keys(s.hooks)) {
    const groups = s.hooks[ev];
    if (!Array.isArray(groups)) continue;
    const kept: HookEntry[] = [];
    for (const g of groups) {
      const hooks = Array.isArray(g?.hooks) ? g.hooks : [];
      const others = hooks.filter((h) => !isOurs(h));
      n += hooks.length - others.length;
      if (others.length) kept.push({ ...g, hooks: others });
      else if (!hooks.length) kept.push(g);
    }
    if (kept.length) s.hooks[ev] = kept; else delete s.hooks[ev];
  }
  if (s.hooks && Object.keys(s.hooks).length === 0) delete s.hooks;
  return n;
}

export function installHooks(): { backup: string | null; events: string[] } {
  const s = readSettings();
  const b = backup();
  strip(s);
  s.hooks ??= {};
  const cmd = hookCommand();
  for (const ev of HOOK_EVENTS) {
    const entry: HookEntry = { hooks: [{ type: "command", command: cmd, timeout: LONG_WAIT.has(ev) ? 1560 : ev === "UserPromptSubmit" ? 30 : 10 }] };
    if (ev === "PostToolUse" || ev === "PermissionRequest") entry.matcher = "*";
    if (ev === "PreToolUse") entry.matcher = "AskUserQuestion";
    (s.hooks[ev] ??= []).push(entry);
  }
  write(s);
  return { backup: b, events: [...HOOK_EVENTS] };
}

export function uninstallHooks(): { backup: string | null; removed: number } {
  if (!existsSync(settingsPath())) return { backup: null, removed: 0 };
  const s = readSettings();
  const b = backup();
  const removed = strip(s);
  write(s);
  return { backup: b, removed };
}

export function hooksStatus(): { installed: string[]; missing: string[]; stale: boolean; path: string } {
  const s = readSettings();
  const installed: string[] = [];
  let stale = false;
  for (const ev of HOOK_EVENTS) {
    const found = (s.hooks?.[ev] ?? []).flatMap((g) => g.hooks ?? []).filter(isOurs);
    if (found.length) installed.push(ev);
    if (found.some((h) => h.command !== hookCommand())) stale = true;
  }
  return { installed, missing: HOOK_EVENTS.filter((e) => !installed.includes(e)), stale, path: settingsPath() };
}

export function hooksCmd(sub: string) {
  if (sub === "install") {
    const r = installHooks();
    return { code: 0, out: `hooks registered for ${r.events.join(", ")} in ${settingsPath()}${r.backup ? `\nbackup: ${r.backup}` : ""}\nRestart open Claude Code sessions (CLI, VS Code, Cursor) so they load the hooks.` };
  }
  if (sub === "uninstall") {
    const r = uninstallHooks();
    return { code: 0, out: `removed ${r.removed} claude-queue hook(s) from ${settingsPath()}${r.backup ? `\nbackup: ${r.backup}` : ""}` };
  }
  const st = hooksStatus();
  return { code: 0, out: `settings: ${st.path}\ninstalled: ${st.installed.join(", ") || "none"}${st.missing.length ? `\nmissing: ${st.missing.join(", ")}` : ""}${st.stale ? "\n⚠ hook command points to an old path/node; run: cq hooks install" : ""}` };
}
