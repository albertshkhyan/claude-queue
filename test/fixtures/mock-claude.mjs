#!/usr/bin/env node
// Mock of `claude -p --output-format stream-json`. Behaviour is driven by MOCK:* markers in the prompt.
// Never consumes Claude usage. Logs every invocation to $MOCK_LOG.
import { appendFileSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("0.0.0 (mock)"); process.exit(0); }
const argVal = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const prompt = readFileSync(0, "utf8");
const sessionId = argVal("--resume") ?? argVal("--session-id") ?? randomUUID();
const taskId = Number((prompt.match(/\[Claude Queue task #(\d+)/) || [])[1] || 0);
const mark = (k) => { const m = prompt.match(new RegExp(`MOCK:${k}(?:=([^\\n]*))?`)); return m ? (m[1] ?? true) : undefined; };

if (process.env.MOCK_LOG) appendFileSync(process.env.MOCK_LOG, JSON.stringify({
  taskId, args, cwd: process.cwd(), prompt, resume: argVal("--resume") ?? null, sessionId,
  env: { CQ_TASK_ID: process.env.CQ_TASK_ID, hasApiKey: !!process.env.ANTHROPIC_API_KEY }, at: Date.now(),
}) + "\n");

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
out({ type: "system", subtype: "init", session_id: sessionId, model: "mock" });

const sleep = Number(mark("sleep") || 0);
const finish = () => {
  const err = mark("error");
  if (err === "crash") { process.stderr.write("segfault-ish\n"); process.exit(3); }
  if (err) {
    const text = { usage: "Claude AI usage limit reached", auth: "Invalid API key · Please run /login", network: "API Error: Connection error (ECONNRESET)", context: "Prompt is too long" }[err] ?? err;
    out({ type: "result", subtype: "success", is_error: true, result: text, session_id: sessionId, num_turns: 1 });
    process.exit(1);
  }
  const w = mark("write");
  if (w && !argVal("--resume")) { const [file, ...rest] = String(w).split(" "); mkdirSync(dirname(join(process.cwd(), file)), { recursive: true }); writeFileSync(join(process.cwd(), file), rest.join(" ") || "x"); }
  out({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "echo working" } }] }, session_id: sessionId });
  let outcome = argVal("--resume") ? "completed" : (mark("outcome") || "completed");
  const denials = mark("permission") && !argVal("--resume") ? [{ tool_name: "Bash", tool_input: { command: "npm publish" } }] : [];
  if (denials.length) outcome = "partial";
  const report = { task_id: taskId, outcome, summary: `mock did task ${taskId}`, changed_files: w ? [String(w).split(" ")[0]] : [], verification: [], remaining_issues: [], blockers: outcome === "blocked" ? ["mock blocker"] : [], next_actions: [], question: outcome === "needs_input" ? "Which color?" : undefined };
  const text = mark("noreport") && !argVal("--resume") ? "All done!" : "Done.\n```cq-report\n" + JSON.stringify(report) + "\n```";
  out({ type: "assistant", message: { content: [{ type: "text", text }] }, session_id: sessionId });
  out({ type: "result", subtype: "success", is_error: false, result: text, session_id: sessionId, num_turns: 2, total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 20 }, permission_denials: denials });
  process.exit(0);
};
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));
if (sleep) setTimeout(finish, sleep); else finish();
