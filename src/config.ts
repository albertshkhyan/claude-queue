import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { paths, ensureHome } from "./paths.js";

export type OnError = "pause" | "continue";
export type PermissionMode = "default" | "acceptEdits" | "plan" | "dontAsk" | "manual" | "auto";

export interface Config {
  /** Worker starts eligible tasks automatically. `cq auto off` → tasks wait for `cq start`. */
  auto: boolean;
  /** Run verification checks after each task. */
  verify: boolean;
  /** What to do when a task fails: pause the queue (default) or continue with unrelated tasks. */
  onError: OnError;
  /** Path/name of the Claude Code CLI. */
  claudeBin: string;
  /** Extra args appended to every claude invocation (validated: never bypass flags). */
  claudeExtraArgs: string[];
  /** Permission mode for managed tasks. bypassPermissions is refused. */
  permissionMode: PermissionMode;
  /** Optional --allowedTools passed to managed tasks (e.g. "Bash(npm test:*)"). */
  allowedTools: string[];
  /** Optional per-task cost ceiling passed as --max-budget-usd (only meaningful for API billing). */
  maxBudgetUsd: number | null;
  /** Default max automatic retries for transient failures. */
  maxRetries: number;
  /** Hard wall-clock limit per task in minutes. */
  taskTimeoutMinutes: number;
  /** Worker poll interval in ms. */
  pollMs: number;
  /** Lease length in seconds; renewed by heartbeat. */
  leaseSeconds: number;
  /** An interactive session with no hook event for this long is treated as stale. */
  sessionStaleMinutes: number;
  /** After an interactive session goes idle, wait this long before the worker starts in that project. */
  idleGraceSeconds: number;
  /** Strip ANTHROPIC_API_KEY from the worker's child env so the CLI uses your logged-in plan. */
  stripApiKey: boolean;
  /** macOS notifications. */
  notifications: boolean;
  /** Dashboard port (bound to 127.0.0.1 only). */
  dashboardPort: number;
  /** macOS sleep prevention via caffeinate: "tasks" while a task runs, "always" while the worker runs (needed to receive Telegram messages), "off". */
  keepAwake: "off" | "tasks" | "always";
  /** How long a hook waits for your answer from Telegram (permission, question, away-mode reply). Max 25. */
  remoteWaitMinutes: number;
  /** In away mode, forward "Claude finished a turn" from interactive sessions so you can reply from Telegram. */
  remoteAwayStop: boolean;
  /** Handle `/queue …` prompts in the UserPromptSubmit hook (no model tokens used). */
  interceptQueueCommand: boolean;
  /** Allow a managed task to enqueue further tasks (default false: prevents runaway self-enqueueing). */
  allowNestedEnqueue: boolean;
  /** Per-project overrides keyed by absolute project path. */
  projects: Record<string, ProjectConfig>;
}

export interface ProjectConfig {
  /** Verification commands as argv arrays, e.g. [["npm","run","typecheck"],["npm","test"]]. Replaces auto-detection. */
  verifyCommands?: string[][];
  /** Disable auto-detected checks for this project. */
  verifyAutodetect?: boolean;
  /** Opt-in: hand queued tasks to an idle interactive session via the Stop hook (same-session mode). */
  sameSession?: boolean;
  permissionMode?: PermissionMode;
  allowedTools?: string[];
}

export const DEFAULT_CONFIG: Config = {
  auto: true,
  verify: true,
  onError: "pause",
  claudeBin: "claude",
  claudeExtraArgs: [],
  permissionMode: "acceptEdits",
  allowedTools: [],
  maxBudgetUsd: null,
  maxRetries: 2,
  taskTimeoutMinutes: 90,
  pollMs: 2000,
  leaseSeconds: 60,
  sessionStaleMinutes: 20,
  idleGraceSeconds: 20,
  stripApiKey: true,
  notifications: true,
  dashboardPort: 7377,
  allowNestedEnqueue: false,
  interceptQueueCommand: true,
  keepAwake: "tasks",
  remoteWaitMinutes: 15,
  remoteAwayStop: true,
  projects: {},
};

const FORBIDDEN_ARGS = [
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
];

export function validateConfig(c: Config): string[] {
  const errs: string[] = [];
  for (const a of c.claudeExtraArgs) {
    if (FORBIDDEN_ARGS.some((f) => a.startsWith(f))) errs.push(`claudeExtraArgs contains forbidden flag ${a}`);
    if (a === "bypassPermissions") errs.push("claudeExtraArgs may not set bypassPermissions");
  }
  const modes = [c.permissionMode, ...Object.values(c.projects).map((p) => p.permissionMode)];
  if (modes.some((m) => (m as string) === "bypassPermissions")) errs.push("permissionMode bypassPermissions is not allowed");
  if (!["pause", "continue"].includes(c.onError)) errs.push("onError must be pause|continue");
  if (!["off", "tasks", "always"].includes(c.keepAwake)) errs.push("keepAwake must be off|tasks|always");
  if (!(c.remoteWaitMinutes >= 1 && c.remoteWaitMinutes <= 25)) errs.push("remoteWaitMinutes must be 1..25");
  if (c.maxRetries < 0 || c.maxRetries > 10) errs.push("maxRetries must be 0..10");
  return errs;
}

export function loadConfig(): Config {
  ensureHome();
  if (!existsSync(paths.config)) return structuredClone(DEFAULT_CONFIG);
  try {
    const raw = JSON.parse(readFileSync(paths.config, "utf8"));
    return { ...structuredClone(DEFAULT_CONFIG), ...raw, projects: raw.projects ?? {} };
  } catch (e) {
    throw new Error(`config.json is not valid JSON (${paths.config}): ${(e as Error).message}`);
  }
}

export function saveConfig(c: Config): void {
  const errs = validateConfig(c);
  if (errs.length) throw new Error("Invalid config: " + errs.join("; "));
  ensureHome();
  const tmp = paths.config + ".tmp";
  writeFileSync(tmp, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, paths.config);
}

export function updateConfig(patch: (c: Config) => void): Config {
  const c = loadConfig();
  patch(c);
  saveConfig(c);
  return c;
}

export function projectConfig(c: Config, projectPath: string): ProjectConfig {
  return c.projects[projectPath] ?? {};
}
