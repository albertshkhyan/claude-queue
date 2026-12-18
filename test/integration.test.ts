import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { request } from "node:http";
import { setup } from "./helpers.js";
import { installRoot } from "../src/paths.js";
import { listTasks, addTask, claimNext, mustGet } from "../src/store.js";
import { busyProjects, listSessions } from "../src/sessions.js";
import { installHooks, uninstallHooks, hooksStatus, settingsPath } from "../src/hooks-install.js";
import { createDashboard, getToken } from "../src/dashboard/server.js";
import { openDb } from "../src/db.js";

const HOOK = join(installRoot(), "dist", "src", "hook.js");
const CLI = join(installRoot(), "dist", "src", "cli.js");

function runHook(input: Record<string, unknown>, env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", HOOK], { input: JSON.stringify(input), encoding: "utf8", env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("13a. hooks track interactive sessions; queue-run sessions are excluded (no self-blocking)", () => {
  const e = setup();
  const p = e.project("app");
  runHook({ hook_event_name: "UserPromptSubmit", session_id: "s-int", cwd: p, prompt: "implement task A" });
  let busy = busyProjects(e.db, 60_000, 0);
  assert.ok(busy.has(mustGet(e.db, addTask(e.db, { cwd: p, prompt: "x" }).id).project_path), "interactive busy session blocks its project");
  assert.equal(claimNext(e.db, { workerId: "w", leaseMs: 1000, busyProjects: new Set(busy.keys()) }).task, undefined);
  runHook({ hook_event_name: "Stop", session_id: "s-int", cwd: p, stop_hook_active: false, last_assistant_message: "done", background_tasks: [] });
  assert.equal(busyProjects(e.db, 60_000, 0).size, 0, "idle after Stop");
  runHook({ hook_event_name: "Stop", session_id: "s-int", cwd: p, background_tasks: [{ id: "b1" }] });
  assert.equal(busyProjects(e.db, 60_000, 0).size, 1, "Stop with background work is still busy");
  runHook({ hook_event_name: "SessionEnd", session_id: "s-int", cwd: p, reason: "prompt_input_exit" });
  assert.equal(busyProjects(e.db, 60_000, 0).size, 0);
  // A session started by the worker (CQ_TASK_ID set) never blocks the queue.
  runHook({ hook_event_name: "UserPromptSubmit", session_id: "s-managed", cwd: p, prompt: "queued" }, { CQ_TASK_ID: "1" });
  busy = busyProjects(e.db, 60_000, 0);
  assert.equal(busy.size, 0);
  assert.equal(listSessions(e.db).find((s) => s.session_id === "s-managed")!.managed_task_id, 1);
});

test("13b. /queue is intercepted by UserPromptSubmit; nested enqueue from a queued task is refused; re-entrancy guard", () => {
  const e = setup();
  const p = e.project("app");
  const r = runHook({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: p, prompt: "/queue add --after 99 Improve the keyboard" });
  const out = JSON.parse(r.out);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /Dependency #99 does not exist/);
  const r2 = JSON.parse(runHook({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: p, prompt: "/queue Improve the math keyboard animations" }).out);
  assert.match(r2.reason, /Queued #1/);
  assert.equal(r2.hookSpecificOutput.suppressOriginalPrompt, true);
  const r3 = JSON.parse(runHook({ hook_event_name: "UserPromptSubmit", session_id: "s2", cwd: p, prompt: "/queue sneaky follow-up" }, { CQ_TASK_ID: "1" }).out);
  assert.match(r3.reason, /disabled/);
  const r4 = runHook({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: p, prompt: "/queue x" }, { CQ_HOOK_ACTIVE: "1" });
  assert.equal(r4.out, "");
  const normal = runHook({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: p, prompt: "just a normal prompt about /queue" });
  assert.equal(normal.out, "", "non-/queue prompts pass through untouched");
  assert.equal(listTasks(e.db).length, 1);
  const bad = runHook({ garbage: true } as never);
  assert.equal(bad.code, 0, "hook never fails Claude Code");
});

test("settings merge: preserves existing hooks, idempotent, reversible, backed up", () => {
  const e = setup();
  mkdirSync(join(e.home, "claude"), { recursive: true });
  const original = { model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }], PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }] }, mcpServers: { x: { command: "y" } } };
  writeFileSync(settingsPath(), JSON.stringify(original));
  const r1 = installHooks();
  installHooks();
  const s = JSON.parse(readFileSync(settingsPath(), "utf8"));
  assert.ok(r1.backup);
  assert.equal(s.model, "opus");
  assert.deepEqual(s.mcpServers, original.mcpServers);
  assert.equal(s.hooks.Stop.length, 2, "user's Stop hook kept, ours added once");
  assert.equal(s.hooks.Stop[0].hooks[0].command, "say done");
  assert.deepEqual(s.hooks.PreToolUse[0], original.hooks.PreToolUse[0], "user's PreToolUse hook untouched");
  assert.equal(s.hooks.PreToolUse[1].matcher, "AskUserQuestion");
  assert.equal(hooksStatus().missing.length, 0);
  uninstallHooks();
  assert.deepEqual(JSON.parse(readFileSync(settingsPath(), "utf8")), original);
  writeFileSync(settingsPath(), "{ not json");
  assert.throws(() => installHooks(), /not valid JSON/);
});

test("14. many simultaneous submissions from separate processes", async () => {
  const e = setup();
  const p = e.project("busy");
  const N = 16;
  const runs = Array.from({ length: N }, (_, i) => new Promise<number>((resolve) => {
    const c = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "add", `parallel task ${i} "quoted" $(nope)`], { cwd: p, env: process.env, stdio: "ignore" });
    c.on("close", (code) => resolve(code ?? 1));
  }));
  const codes = await Promise.all(runs);
  assert.deepEqual(codes, Array(N).fill(0));
  const db = openDb();
  const tasks = listTasks(db, { statuses: ["PENDING"] });
  assert.equal(tasks.length, N);
  assert.equal(new Set(tasks.map((t) => t.position)).size, N, "unique queue positions");
  assert.equal(new Set(tasks.map((t) => t.prompt)).size, N);
});

test("dashboard: localhost-only host check, token auth, origin check, no CORS", async () => {
  const e = setup();
  addTask(e.db, { cwd: e.project(), prompt: "x" });
  const port = 7400 + Math.floor(Math.random() * 400);
  const server = createDashboard(e.db, port);
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  const base = `http://127.0.0.1:${port}`;
  const token = getToken();
  try {
    assert.equal((await fetch(`${base}/api/ping`)).status, 200);
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    assert.equal((await fetch(`${base}/api/state`, { headers: { Authorization: "Bearer wrong" } })).status, 401);
    const okRes = await fetch(`${base}/api/state`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(okRes.status, 200);
    assert.equal((await okRes.json()).queued.length, 1);
    assert.equal(okRes.headers.get("access-control-allow-origin"), null);
    assert.equal((await fetch(`${base}/api/queue/pause`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: "https://evil.example" }, body: "{}" })).status, 403);
    assert.equal((await fetch(`${base}/api/queue/pause`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" }, body: "{}" })).status, 415);
    const rebindStatus = await new Promise<number>((resolve, reject) => {
      const rq = request({ host: "127.0.0.1", port, path: "/api/ping", headers: { Host: `evil.example:${port}` } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      rq.on("error", reject); rq.end();
    });
    assert.equal(rebindStatus, 403, "DNS-rebinding style Host header is rejected");
    const page = await fetch(`${base}/`);
    assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    assert.equal((await fetch(`${base}/../package.json`)).status, 404);
  } finally { server.closeAllConnections(); server.close(); }
});


test("/queue with dropped files: paths become attachments; files without an instruction are refused", async () => {
  const e = setup();
  const p = e.project("app");
  const dir = join(e.home, "Downloads", "refs");
  mkdirSync(dir, { recursive: true });
  const f1 = join(dir, "Quad’s Infinity Rise Keyframes.png");
  const f2 = join(dir, "Rapid Rush stopwatch.png");
  writeFileSync(f1, "a"); writeFileSync(f2, "b");
  const none = JSON.parse(runHook({ hook_event_name: "UserPromptSubmit", session_id: "s", cwd: p, prompt: `/queue\n'${f1}'\n'${f2}'` }).out);
  assert.match(none.reason, /no instruction/);
  assert.equal(listTasks(e.db).length, 0);
  const ok = JSON.parse(runHook({ hook_event_name: "UserPromptSubmit", session_id: "s", cwd: p, prompt: `/queue Implement these references\n'${f1}'\n'${f2}'` }).out);
  assert.match(ok.reason, /Queued #1/);
  assert.match(ok.reason, /2 attachment/);
  const t = listTasks(e.db)[0];
  assert.equal(t.prompt, "Implement these references");
});
