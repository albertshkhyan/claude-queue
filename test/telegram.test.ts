import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { writeFileSync } from "node:fs";
import { setup, drain } from "./helpers.js";
import { TelegramBridge, TgApi, saveTg, loadTg, waitForPairing, type TgConfig } from "../src/telegram.js";
import { addTask, listTasks, mustGet, viewTask, isPaused } from "../src/store.js";
import { kvGet } from "../src/db.js";

const OWNER = 4242;
const TOKEN = "123456:TEST_TOKEN_abcdefghijklmnopqrstuvwxyz";

interface Sent { method: string; params: Record<string, unknown> }
/** Telegram messages are HTML; compare against what the user actually reads. */
const plain = (t: unknown) => String(t ?? "").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

/** Minimal fake of the Telegram Bot API (getUpdates, sendMessage, answerCallbackQuery, getFile, file download). */
async function fakeTelegram() {
  const updates: Record<string, unknown>[] = [];
  const sent: Sent[] = [];
  let nextId = 1;
  let msgId = 1000;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const url = req.url ?? "";
    if (url.startsWith(`/file/bot${TOKEN}/`)) { res.end(Buffer.from([0xff, 0xd8, 0xff, 0x00])); return; }
    const m = url.match(/^\/bot([^/]+)\/(\w+)$/);
    const json = (o: unknown) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(o)); };
    if (!m || m[1] !== TOKEN) { res.statusCode = 401; return json({ ok: false, description: "Unauthorized" }); }
    const params = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const method = m[2];
    if (method === "getUpdates") {
      const off = Number(params.offset ?? 0);
      return json({ ok: true, result: updates.filter((u) => (u.update_id as number) >= off) });
    }
    sent.push({ method, params });
    if (method === "sendMessage") return json({ ok: true, result: { message_id: ++msgId } });
    if (method === "getFile") return json({ ok: true, result: { file_path: "photos/p.jpg", file_size: 4 } });
    if (method === "getMe") return json({ ok: true, result: { username: "test_bot" } });
    return json({ ok: true, result: true });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const msg = (text: string, extra: Record<string, unknown> = {}, from = OWNER, chatType = "private") =>
    updates.push({ update_id: nextId++, message: { message_id: nextId * 10, from: { id: from }, chat: { id: from, type: chatType }, date: 0, text, ...extra } });
  const button = (data: string, from = OWNER) =>
    updates.push({ update_id: nextId++, callback_query: { id: `cb${nextId}`, from: { id: from }, data, message: { message_id: 1, chat: { id: from } } } });
  return { server, base: `http://127.0.0.1:${port}`, updates, sent, msg, button, lastText: () => plain([...sent].reverse().find((s) => s.method === "sendMessage")?.params.text ?? "") };
}

function bridgeFor(e: ReturnType<typeof setup>, base: string) {
  return new TelegramBridge(e.db, { api: new TgApi(TOKEN, base), pollTimeoutSec: 0 });
}

function pair(defaultProject: string | null, aliases: Record<string, string> = {}) {
  const c: TgConfig = { ...loadTg(), token: TOKEN, enabled: true, allowedUserId: OWNER, defaultProject, aliases };
  saveTg(c);
  return c;
}

test("telegram: only the paired user in a private chat is obeyed", async () => {
  const e = setup();
  const p = e.project("rapid-math-game");
  addTask(e.db, { cwd: p, prompt: "seed project" });
  const tg = await fakeTelegram();
  try {
    const cfg = pair("rapid-math-game");
    const b = bridgeFor(e, tg.base);
    tg.msg("Improve the keyboard", {}, 999);                  // stranger
    tg.msg("Improve the keyboard", {}, OWNER, "group");       // owner, but in a group
    tg.button("skip:1", 999);                                 // stranger pressing a button
    await b.pollOnce(cfg);
    assert.equal(listTasks(e.db).length, 1, "nothing queued");
    assert.equal(mustGet(e.db, 1).status, "PENDING", "stranger's button did nothing");
    assert.equal(tg.sent.filter((s) => s.method === "sendMessage").length, 0);
  } finally { tg.server.close(); }
});

test("telegram: plain text and /add queue into the default project; /in picks a known project; paths and Mac-only commands are refused", async () => {
  const e = setup();
  const p = e.project("rapid-math-game");
  const p2 = e.project("landing-site");
  addTask(e.db, { cwd: p, prompt: "seed" });
  addTask(e.db, { cwd: p2, prompt: "seed2" });
  const tg = await fakeTelegram();
  try {
    const cfg = pair("rapid-math-game");
    const b = bridgeFor(e, tg.base);
    tg.msg("Improve the math keyboard animations");
    await b.pollOnce(cfg);
    assert.match(tg.lastText(), /Queued #3 in rapid-math-game/);
    tg.msg("/add --after 3 --priority high Run the UI tests");
    await b.pollOnce(cfg);
    const t4 = viewTask(e.db, mustGet(e.db, 4));
    assert.deepEqual(t4.depends_on, [3]);
    assert.equal(t4.priority, 1);
    tg.msg("/in landing-site Fix hero spacing");
    await b.pollOnce(cfg);
    assert.equal(mustGet(e.db, 5).project_path, mustGet(e.db, 2).project_path);
    tg.msg("/in /etc rm everything");
    await b.pollOnce(cfg);
    assert.match(tg.lastText(), /Unknown project/);
    tg.msg("/add --project /etc --file /etc/passwd steal");
    await b.pollOnce(cfg);
    const t6 = mustGet(e.db, 6);
    assert.equal(t6.project_path, mustGet(e.db, 1).project_path, "flags that take paths are not honoured; text stays literal");
    assert.equal(viewTask(e.db, t6).attachments.length, 0);
    assert.equal(t6.prompt, "--project /etc --file /etc/passwd steal");
    for (const cmd of ["/settings permissionMode \"bypassPermissions\"", "/hooks uninstall", "/telegram unpair", "/worker run", "/clear --pending --yes"]) {
      tg.msg(cmd);
      await b.pollOnce(cfg);
      assert.match(tg.lastText(), /Mac-only|Unknown/);
    }
    tg.msg("/status");
    await b.pollOnce(cfg);
    assert.match(tg.lastText(), /Claude Queue · worker/);
    tg.msg("/pause");
    await b.pollOnce(cfg);
    assert.equal(isPaused(e.db), true);
    tg.msg("/stop");
    await b.pollOnce(cfg);
    assert.match(tg.lastText(), /stop yes/);
    // the same update is never handled twice (offset persisted)
    const before = listTasks(e.db).length;
    await b.pollOnce(cfg);
    assert.equal(listTasks(e.db).length, before);
    assert.ok(Number(kvGet(e.db, "tg_offset")) > 0);
  } finally { tg.server.close(); }
});

test("telegram: a photo with a caption becomes a task with the attachment", async () => {
  const e = setup();
  const p = e.project("app");
  addTask(e.db, { cwd: p, prompt: "seed" });
  const tg = await fakeTelegram();
  try {
    const cfg = pair("app");
    const b = bridgeFor(e, tg.base);
    tg.msg("", { text: undefined, caption: "Implement the missing visual details from this reference", photo: [{ file_id: "small" }, { file_id: "big" }] });
    await b.pollOnce(cfg);
    const t = viewTask(e.db, mustGet(e.db, 2));
    assert.equal(t.attachments.length, 1);
    assert.equal(t.attachments[0].size, 4);
    assert.equal(tg.sent.find((s) => s.method === "getFile")?.params.file_id, "big");
  } finally { tg.server.close(); }
});

test("telegram: notifications with buttons; replying to a question answers it in the same session; buttons retry/skip", async () => {
  const e = setup({ verify: false, onError: "continue" });
  const p = e.project("app");
  const tg = await fakeTelegram();
  try {
    const cfg = pair("app");
    const b = bridgeFor(e, tg.base);
    await b.flushNotifications(cfg); // initialise cursor (no history replay)
    const done = addTask(e.db, { cwd: p, prompt: "easy one" });
    const q = addTask(e.db, { cwd: p, prompt: "ask MOCK:outcome=needs_input" });
    await drain(e.db);
    await b.flushNotifications(cfg);
    const msgs = tg.sent.filter((s) => s.method === "sendMessage").map((s) => s.params);
    assert.ok(msgs.some((m) => /✅ Done #1/.test(plain(m.text))));
    const ask = msgs.find((m) => /❓ Claude asks/.test(plain(m.text)))!;
    assert.match(plain(ask.text), /Which color\?/);
    assert.equal(ask.chat_id, OWNER);
    // find the message id the fake assigned to the question notification
    const idx = tg.sent.findIndex((s) => s.params === ask);
    const askMsgId = 1000 + tg.sent.slice(0, idx + 1).filter((s) => s.method === "sendMessage").length;
    tg.msg("Blue, please", { reply_to_message: { message_id: askMsgId } });
    await b.pollOnce(cfg);
    assert.match(tg.lastText(), /answer sent/);
    const qt = mustGet(e.db, q.id);
    assert.equal(qt.status, "PENDING");
    assert.match(qt.resume_prompt ?? "", /Blue, please/);
    await drain(e.db);
    assert.equal(e.calls().at(-1)!.resume, qt.session_id);

    const f = addTask(e.db, { cwd: p, prompt: "MOCK:outcome=failed" });
    await drain(e.db);
    await b.flushNotifications(cfg);
    const failMsg = tg.sent.filter((s) => s.method === "sendMessage").map((s) => s.params).find((m) => /❌ Failed #3/.test(plain(m.text)))!;
    const kb = (failMsg.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard.flat().map((x) => x.callback_data);
    assert.ok(kb.includes(`retry:${f.id}`) && kb.includes(`skip:${f.id}`));
    tg.button(`skip:${f.id}`);
    await b.pollOnce(cfg);
    assert.equal(mustGet(e.db, f.id).status, "SKIPPED");
    assert.ok(tg.sent.some((s) => s.method === "answerCallbackQuery"));
    void done;
  } finally { tg.server.close(); }
});

test("telegram pairing accepts only the exact code in a private chat", async () => {
  setup();
  const tg = await fakeTelegram();
  try {
    tg.msg("/pair 123456", {}, OWNER); // sent before setup started: stale, must be ignored
    const pending = waitForPairing(new TgApi(TOKEN, tg.base), "123456", 3000, () => {});
    await new Promise((r) => setTimeout(r, 100));
    tg.msg("/pair 000000", {}, 777);
    tg.msg("/pair 123456", {}, 555, "group");
    tg.msg("/pair 123456", {}, OWNER);
    const who = await pending;
    assert.equal(who?.userId, OWNER);
  } finally { tg.server.close(); }
});

test("telegram e2e: the worker's built-in bot queues a phone message, runs it and reports back", async () => {
  const e = setup({ verify: false });
  const p = e.project("app");
  addTask(e.db, { cwd: p, prompt: "seed" });
  const tg = await fakeTelegram();
  process.env.CQ_TELEGRAM_API = tg.base;
  const { Worker } = await import("../src/worker.js");
  const { ClaudeCliProvider } = await import("../src/provider.js");
  const { MOCK } = await import("./helpers.js");
  const w = new Worker(e.db, { provider: new ClaudeCliProvider(MOCK), telegram: true, log: () => {} });
  try {
    pair("app");
    const run = w.run();
    tg.msg("Write the changelog");
    for (let i = 0; i < 150 && !tg.sent.some((s) => /✅ Done #2/.test(plain(s.params.text ?? ""))); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(tg.sent.some((s) => /Queued #2 in app/.test(plain(s.params.text ?? ""))), "acknowledged");
    assert.ok(tg.sent.some((s) => /✅ Done #2/.test(plain(s.params.text ?? ""))), "completion reported");
    w.requestStop();
    await run;
  } finally { delete process.env.CQ_TELEGRAM_API; tg.server.close(); }
});

// ------------------------------------------------------------------ remote approvals

import { spawn } from "node:child_process";
import { join as pjoin } from "node:path";
import { installRoot } from "../src/paths.js";
import { setAway } from "../src/remote.js";

function hookProc(input: Record<string, unknown>, env: Record<string, string> = {}) {
  const c = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", pjoin(installRoot(), "dist", "src", "hook.js")], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  c.stdout.on("data", (d) => { out += d; });
  c.stdin.end(JSON.stringify(input));
  return new Promise<string>((res) => c.on("close", () => res(out)));
}

async function remoteSetup() {
  const e = setup({ verify: false });
  const p = e.project("app");
  addTask(e.db, { cwd: p, prompt: "seed" });
  const tg = await fakeTelegram();
  const cfg = pair("app");
  const { Worker } = await import("../src/worker.js");
  new Worker(e.db, { log: () => {} }).register(); // worker "online" (the bot lives in the worker)
  const b = bridgeFor(e, tg.base);
  /** Flush requests until a sent message matches, then return its callback buttons. */
  const waitFor = async (re: RegExp) => {
    for (let i = 0; i < 100; i++) {
      await b.flushRequests(cfg);
      const m = tg.sent.find((s) => s.method === "sendMessage" && re.test(plain(s.params.text)));
      if (m) return m;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("no message matching " + re);
  };
  const msgIdOf = (m: Sent) => 1000 + tg.sent.filter((s) => s.method === "sendMessage").indexOf(m) + 1;
  return { e, p, tg, cfg, b, waitFor, msgIdOf };
}

test("remote: a queue task's permission request is approved from Telegram (allow once)", async () => {
  const { p, tg, cfg, b, waitFor } = await remoteSetup();
  try {
    const out = hookProc({ hook_event_name: "PermissionRequest", session_id: "q1", cwd: p, tool_name: "Bash", tool_input: { command: "npm test" } }, { CQ_TASK_ID: "1" });
    const m = await waitFor(/🔐 Claude asks for permission\napp · queue task #1/);
    assert.match(plain(m.params.text), /npm test/);
    const allow = (m.params.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0][0].callback_data;
    tg.button(allow);
    await b.pollOnce(cfg);
    const res = JSON.parse(await out);
    assert.deepEqual(res.hookSpecificOutput, { hookEventName: "PermissionRequest", decision: { behavior: "allow" } });
    tg.button(allow); // pressing again does nothing
    await b.pollOnce(cfg);
    assert.match(tg.lastText(), /already/);
  } finally { tg.server.close(); }
});

test("remote: interactive sessions are forwarded only in away mode; a text reply denies with instructions", async () => {
  const { e, p, tg, cfg, b, waitFor, msgIdOf } = await remoteSetup();
  try {
    const t0 = Date.now();
    const quick = await hookProc({ hook_event_name: "PermissionRequest", session_id: "i1", cwd: p, tool_name: "Bash", tool_input: { command: "rm -rf build" } });
    assert.equal(quick, "", "not away: no decision, the normal dialog shows");
    assert.ok(Date.now() - t0 < 5000);
    setAway(e.db, true);
    const out = hookProc({ hook_event_name: "PermissionRequest", session_id: "i1", cwd: p, tool_name: "Bash", tool_input: { command: "rm -rf build" } });
    const m = await waitFor(/🔐 Claude asks for permission\napp · your/);
    tg.msg("No, use npm run clean instead", { reply_to_message: { message_id: msgIdOf(m) } });
    await b.pollOnce(cfg);
    const res = JSON.parse(await out);
    assert.equal(res.hookSpecificOutput.decision.behavior, "deny");
    assert.match(res.hookSpecificOutput.decision.message, /npm run clean/);
  } finally { tg.server.close(); }
});

test("remote: AskUserQuestion is answered from Telegram (button + typed answer)", async () => {
  const { e, p, tg, cfg, b, waitFor, msgIdOf } = await remoteSetup();
  try {
    setAway(e.db, true);
    const questions = [
      { question: "Which palette?", header: "Colors", options: [{ label: "Blue" }, { label: "Orange" }], multiSelect: false },
      { question: "Animation speed?", header: "Speed", options: [{ label: "Fast" }, { label: "Slow" }], multiSelect: false },
    ];
    const transcript = pjoin(e.home, "transcript.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "I rebuilt the keyboard animations; two choices are left before I polish them." }] } }) + "\n");
    const out = hookProc({ hook_event_name: "PreToolUse", session_id: "i2", cwd: p, transcript_path: transcript, tool_name: "AskUserQuestion", tool_input: { questions } });
    const q1 = await waitFor(/Which palette\?/);
    assert.match(plain(q1.params.text), /question 1 of 2/);
    assert.match(plain(q1.params.text), /What Claude was doing[\s\S]*rebuilt the keyboard animations/);
    assert.match(plain(q1.params.text), /2️⃣ Orange/);
    await b.flushRequests(cfg);
    assert.ok(!tg.sent.some((s) => /Animation speed\?/.test(plain(s.params.text))), "question 2 waits until question 1 is answered");
    tg.button((q1.params.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[1][0].callback_data); // Orange
    await b.pollOnce(cfg);
    assert.match(tg.lastText(), /Question 1: Orange/);
    const q2 = await waitFor(/Animation speed\?/);
    assert.match(plain(q2.params.text), /question 2 of 2/);
    tg.msg("Medium, about 250ms", { reply_to_message: { message_id: msgIdOf(q2) } });
    await b.pollOnce(cfg);
    const res = JSON.parse(await out);
    assert.equal(res.hookSpecificOutput.permissionDecision, "allow");
    assert.deepEqual(res.hookSpecificOutput.updatedInput.answers, { "Which palette?": "Orange", "Animation speed?": "Medium, about 250ms" });
    assert.deepEqual(res.hookSpecificOutput.updatedInput.questions, questions);
  } finally { tg.server.close(); }
});

test("remote: away mode forwards a finished turn; replying continues the session (Stop block)", async () => {
  const { e, p, tg, cfg, b, waitFor, msgIdOf } = await remoteSetup();
  try {
    setAway(e.db, true);
    const out = hookProc({ hook_event_name: "Stop", session_id: "i3", cwd: p, stop_hook_active: false, background_tasks: [], last_assistant_message: "Should I also update the tests?" });
    const m = await waitFor(/💬 Claude finished and is waiting/);
    assert.match(plain(m.params.text), /update the tests\?/);
    tg.msg("Yes, update them", { reply_to_message: { message_id: msgIdOf(m) } });
    await b.pollOnce(cfg);
    const res = JSON.parse(await out);
    assert.equal(res.decision, "block");
    assert.match(res.reason, /Yes, update them/);
  } finally { tg.server.close(); }
});

test("remote: no answer in time → queue task is denied (never auto-approved), interactive gets no decision", async () => {
  const { e, p, tg, cfg, b } = await remoteSetup();
  try {
    const env = { CQ_REMOTE_TTL_MS: "800" };
    const managed = JSON.parse(await hookProc({ hook_event_name: "PermissionRequest", session_id: "q9", cwd: p, tool_name: "Bash", tool_input: { command: "npm publish" } }, { ...env, CQ_TASK_ID: "1" }));
    assert.equal(managed.hookSpecificOutput.decision.behavior, "deny");
    setAway(e.db, true);
    assert.equal(await hookProc({ hook_event_name: "PermissionRequest", session_id: "i9", cwd: p, tool_name: "Bash", tool_input: { command: "ls" } }, env), "");
    await b.flushRequests(cfg);
    assert.ok(tg.sent.some((s) => /expired/.test(plain(s.params.text))));
  } finally { tg.server.close(); }
});

test("remote: approving on the Mac retracts the Telegram request; parallel calls stay open", async () => {
  const { e, p, tg, cfg, b, waitFor } = await remoteSetup();
  try {
    setAway(e.db, true);
    const a = hookProc({ hook_event_name: "PermissionRequest", session_id: "i5", cwd: p, tool_name: "Bash", tool_input: { command: "npm run build" } });
    const bReq = hookProc({ hook_event_name: "PermissionRequest", session_id: "i5", cwd: p, tool_name: "WebFetch", tool_input: { url: "https://example.com" } });
    await waitFor(/npm run build/);
    await waitFor(/example\.com/);
    await hookProc({ hook_event_name: "PostToolUse", session_id: "i5", cwd: p, tool_name: "Bash", tool_input: { command: "npm run build" }, tool_response: {} });
    assert.equal(await a, "", "the Mac decided; the hook leaves no decision");
    await b.flushRequests(cfg);
    assert.ok(tg.sent.some((s) => /answered on the Mac/.test(plain(s.params.text))));
    const web = tg.sent.find((s) => /example\.com/.test(plain(s.params.text)))!;
    tg.button((web.params.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0][0].callback_data);
    await b.pollOnce(cfg);
    assert.equal(JSON.parse(await bReq).hookSpecificOutput.decision.behavior, "allow", "the parallel request was still answerable");
  } finally { tg.server.close(); }
});

test("telegram: '/' menu lists commands + per-project shortcuts; shortcuts queue there; /use shows project buttons", async () => {
  const e = setup();
  const a = e.project("rapid-math-game");
  const b2 = e.project("landing-site");
  addTask(e.db, { cwd: a, prompt: "seed" });
  addTask(e.db, { cwd: b2, prompt: "seed" });
  const tg = await fakeTelegram();
  try {
    const cfg = pair(null);
    const b = bridgeFor(e, tg.base);
    await b.syncCommands(cfg);
    await b.syncCommands(cfg); // unchanged → not sent again
    const sets = tg.sent.filter((s) => s.method === "setMyCommands");
    assert.equal(sets.length, 1);
    const cmds = (sets[0].params.commands as { command: string }[]).map((c) => c.command);
    assert.ok(cmds.includes("rapid_math_game") && cmds.includes("landing_site") && cmds.includes("status") && cmds.includes("away"));
    assert.deepEqual(sets[0].params.scope, { type: "chat", chat_id: OWNER }, "project names are shown only in your own chat");
    tg.msg("/landing_site Fix hero spacing on mobile");
    await b.pollOnce(cfg);
    assert.match(tg.lastText(), /Queued #3 in landing-site/);
    assert.equal(mustGet(e.db, 3).project_path, mustGet(e.db, 2).project_path);
    tg.msg("/use");
    await b.pollOnce(cfg);
    const pick = [...tg.sent].reverse().find((s) => s.method === "sendMessage")!;
    const btns = (pick.params.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard.flat().map((x) => x.callback_data);
    assert.deepEqual(btns, ["use:landing-site", "use:rapid-math-game"]);
    tg.button("use:rapid-math-game");
    await b.pollOnce(cfg);
    assert.equal(loadTg().defaultProject, "rapid-math-game");
    tg.msg("Improve the keyboard");
    await b.pollOnce(loadTg()); // the real loop reloads the config before every poll
    assert.equal(mustGet(e.db, 4).project_path, mustGet(e.db, 1).project_path);
  } finally { tg.server.close(); }
});


test("remote: replying with a number picks that option", async () => {
  const { e, p, tg, cfg, b, waitFor, msgIdOf } = await remoteSetup();
  try {
    setAway(e.db, true);
    const questions = [{ question: "Listen how?", header: "Listen", options: [{ label: "Sound Board on iPhone (Recommended)" }, { label: "Listening page on Mac" }, { label: "Both" }], multiSelect: false }];
    const out = hookProc({ hook_event_name: "PreToolUse", session_id: "i7", cwd: p, tool_name: "AskUserQuestion", tool_input: { questions } });
    const m = await waitFor(/Listen how\?/);
    tg.msg("3", { reply_to_message: { message_id: msgIdOf(m) } });
    await b.pollOnce(cfg);
    assert.deepEqual(JSON.parse(await out).hookSpecificOutput.updatedInput.answers, { "Listen how?": "Both" });
  } finally { tg.server.close(); }
});


test("permission messages say what Claude wants and how risky it looks", async () => {
  const { describeToolCall } = await import("../src/remote.js");
  const ro = describeToolCall("Bash", { command: 'grep -rn "struct DayStamp" Packages | head -40', description: "Check PIL, typography API, DayStamp" });
  assert.match(ro, /^Wants to: Check PIL, typography API, DayStamp/);
  assert.match(ro, /read-only/);
  assert.match(describeToolCall("Bash", { command: "rm -rf build" }), /delete/);
  assert.match(describeToolCall("Bash", { command: "npm install lodash" }), /change files/);
});


test("Claude's Markdown is shown formatted in Telegram (HTML), safely escaped", async () => {
  const { mdToHtml, htmlToPlain } = await import("../src/tgformat.js");
  const html = mdToHtml("## Plan\n**Bold** and `code` and *it*\n- one\n- two\n```swift\nlet a = b < c && d > e\n```\n> quoted <script>\n[link](https://example.com)");
  assert.match(html, /<b>Plan<\/b>/);
  assert.match(html, /<b>Bold<\/b>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<i>it<\/i>/);
  assert.match(html, /• one\n• two/);
  assert.match(html, /<pre><code class="language-swift">let a = b &lt; c &amp;&amp; d &gt; e<\/code><\/pre>/);
  assert.match(html, /<blockquote>quoted &lt;script&gt;<\/blockquote>/);
  assert.match(html, /<a href="https:\/\/example.com">link<\/a>/);
  assert.ok(!/<script>/.test(html));
  assert.match(mdToHtml("```\nunclosed fence", 9), /<pre>/, "clipping never leaves an open tag");
  assert.equal(htmlToPlain("<b>a &lt; b</b>"), "a < b");
});

test("formatted messages fall back to plain text if Telegram rejects the HTML", async () => {
  const { sendFormatted } = await import("../src/telegram.js");
  const sent: Record<string, unknown>[] = [];
  const api = { call: async (_m: string, p: Record<string, unknown>) => {
    sent.push(p);
    if (p.parse_mode) { const e = new Error("Bad Request: can't parse entities") as Error & { status: number }; e.status = 400; throw e; }
    return { message_id: 7 };
  } } as unknown as TgApi;
  const id = await sendFormatted(api, 1, "<b>Done</b> a &lt; b", undefined, true);
  assert.equal(id, 7);
  assert.equal(sent[1].text, "Done a < b");
  assert.equal(sent[1].parse_mode, undefined);
});
