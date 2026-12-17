import { mkdirSync, chmodSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** Data directory (DB, logs, attachments, tokens). Override with CQ_HOME (used by tests). */
export function cqHome(): string {
  return resolve(process.env.CQ_HOME ?? join(homedir(), ".claude-queue"));
}

/** Install root of the tool itself (…/claude-queue), derived from this compiled file's location. */
export function installRoot(): string {
  // dist/src/paths.js -> install root is two levels up from dist/src
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export const paths = {
  get home() { return cqHome(); },
  get db() { return join(cqHome(), "queue.db"); },
  get logs() { return join(cqHome(), "logs"); },
  get attachments() { return join(cqHome(), "attachments"); },
  get backups() { return join(cqHome(), "backups"); },
  get config() { return join(cqHome(), "config.json"); },
  get dashboardToken() { return join(cqHome(), "dashboard.token"); },
  get workerPid() { return join(cqHome(), "worker.pid"); },
  get dashboardInfo() { return join(cqHome(), "dashboard.json"); },
};

/** Create a private (0700) directory, tightening permissions if it already exists. */
export function ensurePrivateDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* not owner; ignore */ }
}

export function ensureHome(): void {
  ensurePrivateDir(paths.home);
  ensurePrivateDir(paths.logs);
  ensurePrivateDir(paths.attachments);
  ensurePrivateDir(paths.backups);
}

export function taskLogPath(taskId: number, attempt: number): string {
  return join(paths.logs, `task-${taskId}-attempt-${attempt}.jsonl`);
}
