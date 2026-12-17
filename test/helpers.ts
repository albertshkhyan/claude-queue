import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { installRoot } from "../src/paths.js";
import { openDb, type DB } from "../src/db.js";
import { DEFAULT_CONFIG, type Config } from "../src/config.js";
import { Worker } from "../src/worker.js";
import { ClaudeCliProvider } from "../src/provider.js";

export const MOCK = join(installRoot(), "test", "fixtures", "mock-claude.mjs");

export interface Env { home: string; db: DB; mockLog: string; project: (name?: string, git?: boolean) => string; config: (patch: Partial<Config>) => void; calls: () => MockCall[] }
export interface MockCall { taskId: number; args: string[]; cwd: string; prompt: string; resume: string | null; sessionId: string; env: { CQ_TASK_ID?: string; hasApiKey: boolean } }

export function setup(patch: Partial<Config> = {}): Env {
  const home = mkdtempSync(join(tmpdir(), "cq-test-"));
  process.env.CQ_HOME = join(home, "data");
  process.env.CQ_TEST = "1";
  process.env.CQ_NO_NOTIFY = "1";
  process.env.CQ_CLAUDE_DIR = join(home, "claude");
  const mockLog = join(home, "mock.jsonl");
  process.env.MOCK_LOG = mockLog;
  const db = openDb();
  const config = (p: Partial<Config>) => {
    const cur = existsSync(join(process.env.CQ_HOME!, "config.json")) ? JSON.parse(readFileSync(join(process.env.CQ_HOME!, "config.json"), "utf8")) : {};
    writeFileSync(join(process.env.CQ_HOME!, "config.json"), JSON.stringify({ ...DEFAULT_CONFIG, claudeBin: MOCK, pollMs: 20, leaseSeconds: 3, idleGraceSeconds: 0, notifications: false, ...cur, ...p }, null, 2));
  };
  config(patch);
  return {
    home, db, mockLog, config,
    project: (name = "proj", git = true) => {
      const dir = join(home, name);
      mkdirSync(dir, { recursive: true });
      if (git && !existsSync(join(dir, ".git"))) {
        spawnSync("git", ["init", "-q"], { cwd: dir });
        spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: dir });
      }
      return dir;
    },
    calls: () => (existsSync(mockLog) ? readFileSync(mockLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as MockCall) : []),
  };
}

export async function drain(db: DB) {
  const w = new Worker(db, { provider: new ClaudeCliProvider(MOCK), exitWhenIdle: true, log: () => {} });
  await w.run();
  return w;
}
