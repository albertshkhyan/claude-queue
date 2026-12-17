import { spawnSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Scope } from "./store.js";

// ------------------------------------------------------------ git evidence

export interface GitSnapshot { isRepo: boolean; head: string | null; files: Record<string, string> }

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  return { ok: r.status === 0, out: r.stdout ?? "" };
}

/** Record dirty/untracked files with content hashes. Never modifies the repository. */
export function gitSnapshot(cwd: string): GitSnapshot {
  if (!git(cwd, ["rev-parse", "--is-inside-work-tree"]).ok) return { isRepo: false, head: null, files: {} };
  const head = git(cwd, ["rev-parse", "HEAD"]);
  const st = git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const files: Record<string, string> = {};
  const entries = st.out.split("\0").filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const code = e.slice(0, 2);
    const file = e.slice(3);
    if (code[0] === "R" || code[0] === "C") i++; // rename source follows
    files[file] = hashFile(join(cwd, file));
  }
  return { isRepo: true, head: head.ok ? head.out.trim() : null, files };
}

function hashFile(p: string): string {
  try {
    const s = statSync(p);
    if (!s.isFile()) return "dir";
    if (s.size > 20 * 1024 * 1024) return `size:${s.size}:${s.mtimeMs}`;
    return createHash("sha1").update(readFileSync(p)).digest("hex");
  } catch { return "deleted"; }
}

/** Files that changed between two snapshots (new commits + working tree differences). */
export function changedFiles(cwd: string, before: GitSnapshot, after: GitSnapshot): string[] {
  if (!before.isRepo || !after.isRepo) return [];
  const out = new Set<string>();
  if (before.head && after.head && before.head !== after.head) {
    for (const f of git(cwd, ["diff", "--name-only", before.head, after.head]).out.split("\n")) if (f.trim()) out.add(f.trim());
  }
  const keys = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  for (const k of keys) {
    const b = before.files[k];
    const a = after.files[k];
    if (b === a) continue;
    // A pre-existing dirty file that is now clean and HEAD didn't move = someone else (e.g. user) committed/reverted; still report.
    out.add(k);
  }
  return [...out].sort();
}

// ------------------------------------------------------------ scope

const DOC_RE = /(^|\/)(docs?|documentation)\/|\.(md|mdx|markdown|txt|rst|adoc)$|(^|\/)(README|CHANGELOG|CONTRIBUTING|LICENSE|NOTICE)[^/]*$/i;

export function scopeViolations(scope: Scope, changed: string[]): string[] {
  if (scope === "read-only") return changed;
  if (scope === "docs-only") return changed.filter((f) => !DOC_RE.test(f));
  return [];
}

// ------------------------------------------------------------ checks

export interface Check { name: string; argv: string[] }
export interface CheckResult { name: string; command: string; status: "pass" | "fail" | "timeout" | "error"; durationMs: number; outputTail: string }

function pkgManager(cwd: string): string {
  if (existsSync(join(cwd, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(cwd, "yarn.lock"))) return "yarn";
  if (existsSync(join(cwd, "bun.lockb")) || existsSync(join(cwd, "bun.lock"))) return "bun";
  return "npm";
}

export interface Detection { checks: Check[]; notes: string[]; projectTypes: string[] }

/** Detect verification commands from project files. Never invents a check that isn't defined by the project. */
export function detectChecks(cwd: string): Detection {
  const checks: Check[] = [];
  const notes: string[] = [];
  const types: string[] = [];
  const pj = join(cwd, "package.json");
  if (existsSync(pj)) {
    types.push("node");
    try {
      const scripts = (JSON.parse(readFileSync(pj, "utf8")).scripts ?? {}) as Record<string, string>;
      const pm = pkgManager(cwd);
      const run = (s: string) => (pm === "npm" ? ["npm", "run", "--silent", s] : [pm, "run", s]);
      const pick = (names: string[]) => names.find((n) => typeof scripts[n] === "string");
      const tc = pick(["typecheck", "type-check", "check-types", "tsc"]);
      if (tc) checks.push({ name: "typecheck", argv: run(tc) });
      else if (existsSync(join(cwd, "tsconfig.json"))) notes.push("tsconfig.json found but no typecheck script; add verifyCommands to run tsc");
      const lint = pick(["lint"]);
      if (lint) checks.push({ name: "lint", argv: run(lint) });
      const test = pick(["test"]);
      if (test && !/no test specified/.test(scripts[test])) checks.push({ name: "test", argv: pm === "npm" ? ["npm", "test", "--silent"] : [pm, "test"] });
    } catch { notes.push("package.json is not valid JSON"); }
  }
  if (existsSync(join(cwd, "Package.swift"))) { types.push("swiftpm"); checks.push({ name: "swift build", argv: ["swift", "build"] }); }
  let entries: string[] = [];
  try { entries = readdirSync(cwd); } catch { /* ignore */ }
  if (entries.some((e) => e.endsWith(".xcodeproj") || e.endsWith(".xcworkspace"))) {
    types.push("xcode");
    notes.push("Xcode project detected: xcodebuild needs a scheme and destination; configure verifyCommands (e.g. [\"xcodebuild\",\"-scheme\",\"App\",\"-destination\",\"generic/platform=iOS Simulator\",\"build\"])");
  }
  if (existsSync(join(cwd, "Cargo.toml"))) { types.push("rust"); checks.push({ name: "cargo check", argv: ["cargo", "check", "--quiet"] }); }
  if (existsSync(join(cwd, "go.mod"))) { types.push("go"); checks.push({ name: "go build", argv: ["go", "build", "./..."] }); }
  return { checks, notes, projectTypes: types };
}

export function runCheck(cwd: string, c: Check, timeoutMs: number, signal?: AbortSignal): Promise<CheckResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    let out = "";
    let timedOut = false;
    const child = spawn(c.argv[0], c.argv.slice(1), { cwd, env: { ...process.env, CI: "1", FORCE_COLOR: "0" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const kill = () => { try { if (child.pid) process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    signal?.addEventListener("abort", kill, { once: true });
    const add = (d: Buffer) => { out = (out + d.toString()).slice(-6000); };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    child.on("error", (e) => { out += `\n${e.message}`; });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ name: c.name, command: c.argv.join(" "), status: timedOut ? "timeout" : code === 0 ? "pass" : code === null ? "error" : "fail", durationMs: Date.now() - started, outputTail: out.slice(-3000) });
    });
  });
}
