import { existsSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, basename, resolve } from "node:path";

/** Resolve the project root for a directory: nearest ancestor with .git, else the directory itself. */
export function detectProjectRoot(cwd: string): string {
  let dir = safeRealpath(resolve(cwd));
  const start = dir;
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

export function safeRealpath(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

export function projectId(path: string): string {
  return createHash("sha256").update(path).digest("hex").slice(0, 12);
}

export function projectName(path: string): string {
  return basename(path) || path;
}

export function isValidProjectDir(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}
