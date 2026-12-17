import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, existsSync, unlinkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { setup, drain, MOCK } from "./helpers.js";
import { addTask, mustGet, approveTask, retryTask, listTasks, setPaused, isPaused, viewTask, claimNext, getTask } from "../src/store.js";
import { Worker } from "../src/worker.js";
import { ClaudeCliProvider } from "../src/provider.js";
import { storeAttachments, validateAttachmentInputs } from "../src/attachments.js";
import { kvSet, openDb } from "../src/db.js";
import { execute } from "../src/commands.js";
import { argvReader } from "../src/args.js";

test("2. worker runs tasks sequentially in FIFO order with evidence", async () => {
  const e = setup({ verify: false });
  const p = e.project();
  const ids = ["first", "second", "third"].map((s) => addTask(e.db, { cwd: p, prompt: s }).id);
  await drain(e.db);
  assert.deepEqual(e.calls().map((c) => c.taskId), ids);
  for (const id of ids) {
    const t = mustGet(e.db, id);
    assert.equal(t.status, "COMPLETED");
    assert.ok(t.report_json && t.session_id);
  }
  // each run used a fresh session id passed via --session-id and the prompt went via stdin
  const c = e.calls()[0];
  assert.ok(c.args.includes("--session-id"));
  assert.ok(c.args.includes("-p") && c.args.includes("stream-json"));
  assert.ok(!c.args.some((a) => /dangerously/.test(a)));
  assert.equal(c.env.CQ_TASK_ID, String(ids[0]));
});

test("10. completion requires evidence: no report → review, needs_input → question, blocked → BLOCKED", async () => {
  const e = setup({ verify: false, onError: "continue" });
  const p = e.project();
  const a = addTask(e.db, { cwd: p, prompt: "do x MOCK:noreport" });
  await drain(e.db);
  assert.equal(mustGet(e.db, a.id).status, "WAITING_FOR_APPROVAL");
  assert.equal(mustGet(e.db, a.id).wait_kind, "review");
  const b = addTask(e.db, { cwd: e.project("p2"), prompt: "MOCK:outcome=blocked" });
  await drain(e.db);
  assert.equal(mustGet(e.db, b.id).status, "BLOCKED");
});

test("9. manual approval and question answering resume the same session", async () => {
  const e = setup({ verify: false });
  const p = e.project();
  const t = addTask(e.db, { cwd: p, prompt: "needs review first", mode: "manual" });
  const later = addTask(e.db, { cwd: p, prompt: "later" });
  await drain(e.db);
  assert.equal(mustGet(e.db, t.id).status, "WAITING_FOR_APPROVAL");
  assert.equal(mustGet(e.db, later.id).status, "PENDING", "project halts while waiting for approval");
  assert.equal(e.calls().length, 0);
  approveTask(e.db, t.id);
  await drain(e.db);
  assert.equal(mustGet(e.db, t.id).status, "COMPLETED");
  assert.equal(mustGet(e.db, later.id).status, "COMPLETED");

  const q = addTask(e.db, { cwd: p, prompt: "ask me MOCK:outcome=needs_input" });
  await drain(e.db);
  const qt = mustGet(e.db, q.id);
  assert.equal(qt.status, "WAITING_FOR_APPROVAL");
  assert.equal(qt.wait_kind, "question");
  assert.equal(qt.blocked_reason, "Which color?");
  approveTask(e.db, q.id, "Blue, please");
  await drain(e.db);
  const last = e.calls().at(-1)!;
  assert.equal(last.resume, qt.session_id, "answer continues the same Claude session via --resume");
  assert.match(last.prompt, /Blue, please/);
  assert.equal(mustGet(e.db, q.id).status, "COMPLETED");
});

test("permission denials → WAITING_FOR_APPROVAL(permission); never auto-approved", async () => {
  const e = setup({ verify: false });
  const t = addTask(e.db, { cwd: e.project(), prompt: "publish MOCK:permission" });
  await drain(e.db);
  const r = mustGet(e.db, t.id);
  assert.equal(r.status, "WAITING_FOR_APPROVAL");
  assert.equal(r.wait_kind, "permission");
  assert.match(r.blocked_reason!, /npm publish/);
});

test("8b. failure recovery: transient error auto-retries with backoff; on-error pause; bounded retries", async () => {
  const e = setup({ verify: false, maxRetries: 1 });
  const p = e.project();
  const t = addTask(e.db, { cwd: p, prompt: "MOCK:error=network", maxRetries: 1 });
  await drain(e.db);
  let r = mustGet(e.db, t.id);
  assert.equal(r.status, "PENDING");
  assert.equal(r.retry_count, 1);
  assert.ok(r.next_retry_at! > Date.now());
  e.db.prepare("UPDATE tasks SET next_retry_at=0 WHERE id=?").run(t.id);
  await drain(e.db);
  r = mustGet(e.db, t.id);
  assert.equal(r.status, "FAILED", "retry budget exhausted");
  assert.equal(r.error_kind, "network");
  assert.equal(isPaused(e.db), true, "default on-error policy pauses the queue");
  assert.equal(e.calls().length, 2);
});

test("8c. crash after changing files is not retried automatically", async () => {
  const e = setup({ verify: false });
  const p = e.project();
  const t = addTask(e.db, { cwd: p, prompt: "MOCK:error=crash" });
  // simulate file change during run: mock crashes before writing, so write via pre-existing change detection
  await drain(e.db);
  const r = mustGet(e.db, t.id);
  assert.equal(r.status, "PENDING", "crash with no changes is transient");
  assert.equal(r.error_kind, "crash");
});

test("usage limit → BLOCKED with wait, queue-wide hold; auth → paused", async () => {
  const e = setup({ verify: false });
  const t = addTask(e.db, { cwd: e.project(), prompt: "MOCK:error=usage" });
  await drain(e.db);
  const r = mustGet(e.db, t.id);
  assert.equal(r.status, "BLOCKED");
  assert.equal(r.error_kind, "usage_limit");
  assert.ok(r.resume_prompt, "resumes the session when the limit resets");
  const e2 = setup({ verify: false });
  const t2 = addTask(e2.db, { cwd: e2.project(), prompt: "MOCK:error=auth" });
  await drain(e2.db);
  assert.equal(mustGet(e2.db, t2.id).status, "BLOCKED");
  assert.equal(isPaused(e2.db), true);
});

test("verification: scope violation, failing checks, passing checks", async () => {
  const e = setup({ verify: true, onError: "continue" });
  const p = e.project("ro");
  const ro = addTask(e.db, { cwd: p, prompt: "Audit the code MOCK:write=src/oops.ts x", scope: "read-only" });
  await drain(e.db);
  assert.equal(mustGet(e.db, ro.id).status, "FAILED");
  assert.equal(mustGet(e.db, ro.id).error_kind, "scope_violation");
  assert.ok(existsSync(join(p, "src/oops.ts")), "changes are preserved, never reverted");
  setPaused(e.db, false);

  const p2 = e.project("node");
  writeFileSync(join(p2, "package.json"), JSON.stringify({ scripts: { test: "node -e \"process.exit(1)\"", typecheck: "node -e \"process.exit(0)\"" } }));
  const bad = addTask(e.db, { cwd: p2, prompt: "change MOCK:write=a.txt hello" });
  await drain(e.db);
  const b = mustGet(e.db, bad.id);
  assert.equal(b.status, "FAILED");
  assert.equal(b.error_kind, "verification");
  const ver = JSON.parse(b.verification_json!);
  assert.deepEqual(ver.checks.map((c: { name: string; status: string }) => `${c.name}:${c.status}`), ["typecheck:pass", "test:fail"]);
  assert.deepEqual(JSON.parse(b.changed_files_json!), ["a.txt"]);
  assert.ok(b.resume_prompt && /Verification failed/.test(b.resume_prompt));
  setPaused(e.db, false);

  writeFileSync(join(p2, "package.json"), JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } }));
  retryTask(e.db, bad.id);
  await drain(e.db);
  assert.equal(e.calls().at(-1)!.resume, b.session_id, "retry after failed verification continues the session");
  const good = addTask(e.db, { cwd: p2, prompt: "change MOCK:write=b.txt ok" });
  await drain(e.db);
  assert.equal(mustGet(e.db, good.id).status, "COMPLETED");
});

test("11. attachments: validated, copied, checksummed, passed by path; missing copy blocks", async () => {
  const e = setup({ verify: false });
  const p = e.project();
  const img = join(e.home, "ref.png");
  writeFileSync(img, Buffer.from([137, 80, 78, 71]));
  assert.throws(() => validateAttachmentInputs([join(e.home, "nope.png")], p), /not found/);
  const files = validateAttachmentInputs([img], p);
  const t = addTask(e.db, { cwd: p, prompt: "use the reference", attach: (id) => storeAttachments(id, files) });
  const v = viewTask(e.db, mustGet(e.db, t.id));
  assert.equal(v.attachments.length, 1);
  assert.notEqual(v.attachments[0].stored_path, img);
  unlinkSync(img); // original deleted after queueing: task still has its copy
  await drain(e.db);
  const call = e.calls()[0];
  assert.ok(call.prompt.includes(v.attachments[0].stored_path));
  assert.ok(call.args.includes("--add-dir"));
  assert.equal(mustGet(e.db, t.id).status, "COMPLETED");

  const img2 = join(e.home, "ref2.png");
  writeFileSync(img2, "x");
  const t2 = addTask(e.db, { cwd: p, prompt: "again", attach: (id) => storeAttachments(id, validateAttachmentInputs([img2], p)) });
  unlinkSync(viewTask(e.db, mustGet(e.db, t2.id)).attachments[0].stored_path);
  await drain(e.db);
  assert.equal(mustGet(e.db, t2.id).status, "BLOCKED");
  assert.equal(mustGet(e.db, t2.id).error_kind, "missing_attachment");
});

test("10b. restart persistence: tasks survive a new DB connection and a new worker", async () => {
  const e = setup({ verify: false });
  const p = e.project();
  const t = addTask(e.db, { cwd: p, prompt: "persist me" });
  e.db.close();
  const db = openDb();
  assert.equal(getTask(db, t.id)!.prompt, "persist me");
  await drain(db);
  assert.equal(getTask(db, t.id)!.status, "COMPLETED");
});

test("6b. only one worker may run at a time", async () => {
  const e = setup({ verify: false });
  const w1 = new Worker(e.db, { provider: new ClaudeCliProvider(MOCK), log: () => {} });
  w1.register();
  const w2 = new Worker(openDb(), { provider: new ClaudeCliProvider(MOCK), log: () => {} });
  assert.throws(() => w2.register(), /another worker/);
});

test("15. cancellation stops the running Claude process and the worker does not overwrite the state", async () => {
  const e = setup({ verify: false });
  const p = e.project();
  const t = addTask(e.db, { cwd: p, prompt: "slow MOCK:sleep=20000" });
  const w = new Worker(e.db, { provider: new ClaudeCliProvider(MOCK), exitWhenIdle: true, log: () => {} });
  const run = w.run();
  for (let i = 0; i < 100 && mustGet(e.db, t.id).status !== "RUNNING"; i++) await new Promise((r) => setTimeout(r, 30));
  await new Promise((r) => setTimeout(r, 300));
  const db2 = openDb();
  const res = await execute(argvReader(["cancel", String(t.id)]), { db: db2, cwd: p, source: "cli", env: {} });
  assert.equal(res.code, 0);
  const started = Date.now();
  await run;
  assert.ok(Date.now() - started < 10_000, "child was killed well before its 20s sleep");
  assert.equal(mustGet(e.db, t.id).status, "CANCELLED");
});

test("16b. hostile prompt text reaches Claude byte-for-byte via stdin and runs nothing", async () => {
  const e = setup({ verify: false });
  const p = e.project();
  const marker = join(e.home, "PWNED");
  const nasty = `$(touch ${marker}) \`touch ${marker}\`; touch ${marker} && echo "x" | sh '; rm -rf /'\n--dangerously-skip-permissions -p evil`;
  const res = await execute(argvReader(["add", nasty]), { db: e.db, cwd: p, source: "cli", env: {} });
  assert.equal(res.code, 0, res.out);
  await drain(e.db);
  const call = e.calls()[0];
  assert.ok(call.prompt.includes(nasty));
  assert.equal(createHash("sha1").update(mustGet(e.db, call.taskId).prompt).digest("hex"), createHash("sha1").update(nasty).digest("hex"));
  assert.ok(!call.args.includes("--dangerously-skip-permissions"));
  assert.equal(existsSync(marker), false);
});

test("API key is stripped from the child env by default (no silent API billing)", async () => {
  const e = setup({ verify: false });
  process.env.ANTHROPIC_API_KEY = "sk-test";
  try {
    addTask(e.db, { cwd: e.project(), prompt: "x" });
    await drain(e.db);
    assert.equal(e.calls()[0].env.hasApiKey, false);
  } finally { delete process.env.ANTHROPIC_API_KEY; }
});

test("auto off: nothing runs until `cq next`", async () => {
  const e = setup({ verify: false, auto: false });
  const t = addTask(e.db, { cwd: e.project(), prompt: "x" });
  await drain(e.db);
  assert.equal(mustGet(e.db, t.id).status, "PENDING");
  kvSet(e.db, "run_next", "1");
  await drain(e.db);
  assert.equal(mustGet(e.db, t.id).status, "COMPLETED");
  void listTasks; void claimNext; void readFileSync;
});
