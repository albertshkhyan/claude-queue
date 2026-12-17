import type { Task, TaskView } from "./store.js";

export type Outcome = "completed" | "partial" | "needs_input" | "blocked" | "failed";

export interface CompletionReport {
  task_id: number;
  outcome: Outcome;
  summary: string;
  changed_files: string[];
  verification: { name: string; command?: string; result: "pass" | "fail" | "not_run"; details?: string }[];
  remaining_issues: string[];
  blockers: string[];
  next_actions: string[];
  question?: string;
}

const OUTCOMES: Outcome[] = ["completed", "partial", "needs_input", "blocked", "failed"];

export const REPORT_FENCE = "cq-report";

/** Appended to Claude's system prompt for every managed task. Our own constant text; never contains user input. */
export function systemAppend(): string {
  return [
    "You are running as an unattended task from Claude Queue (a local task queue). Nobody is watching this session live.",
    "Rules:",
    "- Do exactly the task in the user message; stay within its scope. If the task is audit/review-only, do not modify files. If it is documentation-only, change documentation only.",
    "- Never push to git, deploy, publish, purchase, change billing, or run destructive git commands (reset --hard, clean, stash, checkout -- ., branch -D, force push). Never discard or revert changes you did not make; the working tree may contain the user's uncommitted work.",
    "- If a required permission is denied or a decision genuinely needs the user, stop and report outcome needs_input with a precise question instead of guessing.",
    "- Do not claim tests or builds passed unless you ran them and saw them pass in this session.",
    `- End your final message with a fenced code block whose info string is \`${REPORT_FENCE}\` containing ONLY a JSON object:`,
    '  {"task_id": <number>, "outcome": "completed"|"partial"|"needs_input"|"blocked"|"failed", "summary": "<2-6 sentences>",',
    '   "changed_files": ["relative/path"], "verification": [{"name": "...", "command": "...", "result": "pass"|"fail"|"not_run", "details": "..."}],',
    '   "remaining_issues": [], "blockers": [], "next_actions": [], "question": "<only for needs_input>"}',
    "  Use outcome completed only when the requested work is fully done.",
  ].join("\n");
}

/** Extract the LAST cq-report block from Claude's final text. Returns null when absent or malformed. */
export function parseReport(text: string | null | undefined, taskId: number): { report: CompletionReport | null; problem?: string } {
  if (!text) return { report: null, problem: "no final message" };
  const re = new RegExp("```" + REPORT_FENCE + "[^\\n]*\\n([\\s\\S]*?)```", "g");
  let m: RegExpExecArray | null;
  let last: string | null = null;
  while ((m = re.exec(text))) last = m[1];
  if (last === null) return { report: null, problem: "no cq-report block in final message" };
  let raw: unknown;
  try { raw = JSON.parse(last); } catch (e) { return { report: null, problem: `cq-report is not valid JSON: ${(e as Error).message}` }; }
  if (!raw || typeof raw !== "object") return { report: null, problem: "cq-report is not an object" };
  const r = raw as Record<string, unknown>;
  const outcome = String(r.outcome ?? "");
  if (!OUTCOMES.includes(outcome as Outcome)) return { report: null, problem: `cq-report has invalid outcome "${outcome}"` };
  if (r.task_id !== undefined && Number(r.task_id) !== taskId) return { report: null, problem: `cq-report task_id ${String(r.task_id)} does not match #${taskId}` };
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").map(String) : []);
  const verification = Array.isArray(r.verification)
    ? r.verification.filter((v): v is Record<string, unknown> => !!v && typeof v === "object").map((v) => ({
        name: String(v.name ?? "check"),
        command: v.command === undefined ? undefined : String(v.command),
        result: (["pass", "fail", "not_run"].includes(String(v.result)) ? String(v.result) : "not_run") as "pass" | "fail" | "not_run",
        details: v.details === undefined ? undefined : String(v.details).slice(0, 2000),
      }))
    : [];
  return {
    report: {
      task_id: taskId,
      outcome: outcome as Outcome,
      summary: String(r.summary ?? "").slice(0, 5000),
      changed_files: strs(r.changed_files),
      verification,
      remaining_issues: strs(r.remaining_issues),
      blockers: strs(r.blockers),
      next_actions: strs(r.next_actions),
      question: r.question ? String(r.question).slice(0, 4000) : undefined,
    },
  };
}

/** Build the user prompt sent on stdin. The user's prompt is included verbatim as data. */
export function buildPrompt(task: TaskView, depSummaries: { id: number; title: string; summary: string | null; changed: string[] }[]): string {
  const parts: string[] = [];
  parts.push(`[Claude Queue task #${task.id}]`);
  parts.push("");
  parts.push(task.prompt);
  if (depSummaries.length) {
    parts.push("", "---", "Results of the tasks this one depends on:");
    for (const d of depSummaries) {
      parts.push(`#${d.id} ${d.title}: ${d.summary ?? "(no summary)"}${d.changed.length ? ` Changed: ${d.changed.slice(0, 30).join(", ")}` : ""}`);
    }
  }
  if (task.attachments.length) {
    parts.push("", "---", "Attached files (open them with the Read tool; images are supported):");
    for (const a of task.attachments) parts.push(`- ${a.stored_path}  (originally ${a.original_path})`);
  }
  if (task.scope === "read-only") parts.push("", "---", "Scope: READ-ONLY. Do not create, modify or delete any files.");
  if (task.scope === "docs-only") parts.push("", "---", "Scope: DOCUMENTATION ONLY. Only change documentation files (Markdown/text/docs).");
  parts.push("", `Remember to end with the \`${REPORT_FENCE}\` JSON block (task_id ${task.id}).`);
  return parts.join("\n");
}

export function resumePrompt(task: Task, text: string): string {
  return `[Claude Queue task #${task.id} — continuing]\n\n${text}\n\nWhen done, end with the \`${REPORT_FENCE}\` JSON block (task_id ${task.id}).`;
}
