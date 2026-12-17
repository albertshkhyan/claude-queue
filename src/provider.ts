import { spawn } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import { createInterface } from "node:readline";

export interface RunRequest {
  taskId: number;
  cwd: string;
  prompt: string;
  /** New session id (fresh run) — passed as --session-id. */
  sessionId?: string;
  /** Existing session to continue — passed as --resume. */
  resumeSessionId?: string;
  systemAppend: string;
  permissionMode: string;
  allowedTools: string[];
  addDirs: string[];
  maxBudgetUsd: number | null;
  extraArgs: string[];
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  logFile: string;
  onActivity?: (activity: string) => void;
  onSession?: (sessionId: string) => void;
}

export type ErrorKind =
  | "usage_limit" | "auth" | "network" | "server" | "context" | "budget" | "max_turns"
  | "crash" | "timeout" | "cancelled" | "spawn" | "claude_error";

export interface RunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  sessionId: string | null;
  resultText: string | null;
  subtype: string | null;
  isError: boolean;
  permissionDenials: unknown[];
  usage: Record<string, unknown> | null;
  costUsd: number | null;
  numTurns: number | null;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  stderrTail: string;
  errorKind: ErrorKind | null;
  errorMessage: string | null;
}

export interface RunHandle { result: Promise<RunResult>; cancel: (reason: string) => void }

export interface ExecutionProvider { name: string; run(req: RunRequest): RunHandle }

/** Classify a failure from the CLI's result text / stderr. Patterns are heuristics; unknown errors stay "claude_error". */
export function classifyError(text: string): ErrorKind | null {
  const t = text.toLowerCase();
  if (!t.trim()) return null;
  if (/usage limit|rate limit|limit reached|quota|too many requests|\b429\b/.test(t)) return "usage_limit";
  if (/\/login|oauth|unauthori[sz]ed|invalid api key|authentication|\b401\b|\b403\b|token (has )?expired/.test(t)) return "auth";
  if (/prompt is too long|context (window|length)|maximum context|too many tokens/.test(t)) return "context";
  if (/econnreset|enotfound|etimedout|econnrefused|network|fetch failed|connection error|socket hang up|eai_again/.test(t)) return "network";
  if (/overloaded|\b5\d\d\b|internal server error|service unavailable|api error/.test(t)) return "server";
  return null;
}

export function buildArgs(req: RunRequest): string[] {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", req.permissionMode, "--append-system-prompt", req.systemAppend];
  if (req.resumeSessionId) args.push("--resume", req.resumeSessionId);
  else if (req.sessionId) args.push("--session-id", req.sessionId);
  if (req.allowedTools.length) args.push("--allowedTools", ...req.allowedTools);
  for (const d of req.addDirs) args.push("--add-dir", d);
  if (req.maxBudgetUsd != null) args.push("--max-budget-usd", String(req.maxBudgetUsd));
  args.push(...req.extraArgs);
  for (const a of args) {
    if (a === "--dangerously-skip-permissions" || a === "--allow-dangerously-skip-permissions" || a === "bypassPermissions")
      throw new Error("refusing to run Claude with permission bypass");
  }
  return args;
}

/** Runs the official Claude Code CLI headlessly (`claude -p --output-format stream-json`). Prompt goes on stdin, never through a shell. */
export class ClaudeCliProvider implements ExecutionProvider {
  name = "claude-cli";
  constructor(private bin: string) {}

  run(req: RunRequest): RunHandle {
    const started = Date.now();
    let cancelReason: string | null = null;
    let timedOut = false;
    let log: WriteStream | null = null;
    const args = buildArgs(req);
    const child = spawn(this.bin, args, { cwd: req.cwd, env: req.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    log = createWriteStream(req.logFile, { flags: "a", mode: 0o600 });
    log.write(JSON.stringify({ cq: "start", at: new Date().toISOString(), bin: this.bin, args: args.map((a) => (a === req.systemAppend ? "<system-append>" : a)) }) + "\n");

    const killTree = (sig: NodeJS.Signals) => {
      try { if (child.pid) process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
    };
    const cancel = (reason: string) => {
      if (cancelReason || child.exitCode !== null) return;
      cancelReason = reason;
      log?.write(JSON.stringify({ cq: "cancel", reason, at: new Date().toISOString() }) + "\n");
      killTree("SIGINT");
      setTimeout(() => killTree("SIGTERM"), 5000).unref();
      setTimeout(() => killTree("SIGKILL"), 15000).unref();
    };
    const timer = setTimeout(() => { timedOut = true; cancel("timeout"); }, req.timeoutMs);
    timer.unref();

    const result = new Promise<RunResult>((resolve) => {
      let sessionId: string | null = req.resumeSessionId ?? req.sessionId ?? null;
      let resultEvent: Record<string, unknown> | null = null;
      let lastAssistantText: string | null = null;
      let stderr = "";
      let spawnError: Error | null = null;

      child.on("error", (e) => { spawnError = e; });
      child.stdin.on("error", () => { /* child exited early */ });
      child.stdin.end(req.prompt);

      child.stderr.on("data", (d: Buffer) => {
        stderr = (stderr + d.toString()).slice(-8000);
        log?.write(JSON.stringify({ cq: "stderr", text: d.toString().slice(0, 4000) }) + "\n");
      });

      const rl = createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        log?.write(line + "\n");
        let ev: Record<string, unknown>;
        try { ev = JSON.parse(line); } catch { return; }
        if (typeof ev.session_id === "string" && ev.session_id !== sessionId) { sessionId = ev.session_id; req.onSession?.(sessionId); }
        if (ev.type === "assistant") {
          const content = ((ev.message as Record<string, unknown> | undefined)?.content ?? []) as Record<string, unknown>[];
          for (const c of content) {
            if (c.type === "tool_use") req.onActivity?.(describeTool(String(c.name), c.input as Record<string, unknown>));
            if (c.type === "text" && typeof c.text === "string") { lastAssistantText = c.text; req.onActivity?.("writing response"); }
          }
        }
        if (ev.type === "result") resultEvent = ev;
      });

      child.on("close", (code, signal) => {
        clearTimeout(timer);
        const r = resultEvent as Record<string, unknown> | null;
        const resultText = r && typeof r.result === "string" ? r.result : lastAssistantText;
        const isError = spawnError !== null || !r || r.is_error === true || (r.subtype !== undefined && r.subtype !== "success") || (code !== 0 && code !== null);
        let errorKind: ErrorKind | null = null;
        let errorMessage: string | null = null;
        if (spawnError) { errorKind = "spawn"; errorMessage = `could not start ${this.bin}: ${(spawnError as Error).message}`; }
        else if (cancelReason) { errorKind = timedOut ? "timeout" : "cancelled"; errorMessage = timedOut ? `timed out after ${Math.round(req.timeoutMs / 60000)} min` : `cancelled: ${cancelReason}`; }
        else if (isError) {
          const subtype = r ? String(r.subtype ?? "") : "";
          const text = `${r && typeof r.result === "string" ? r.result : ""}\n${stderr}`;
          if (subtype === "error_max_turns") errorKind = "max_turns";
          else if (subtype === "error_max_budget_usd") errorKind = "budget";
          else errorKind = classifyError(text) ?? (r ? "claude_error" : "crash");
          errorMessage = (text.trim() || `claude exited with code ${code} signal ${signal}`).slice(0, 2000);
        }
        log?.write(JSON.stringify({ cq: "exit", code, signal, errorKind, at: new Date().toISOString() }) + "\n");
        log?.end();
        resolve({
          exitCode: code, signal, sessionId, resultText, subtype: r ? String(r.subtype ?? "") : null, isError,
          permissionDenials: r && Array.isArray(r.permission_denials) ? r.permission_denials : [],
          usage: r && r.usage && typeof r.usage === "object" ? (r.usage as Record<string, unknown>) : null,
          costUsd: r && typeof r.total_cost_usd === "number" ? r.total_cost_usd : null,
          numTurns: r && typeof r.num_turns === "number" ? r.num_turns : null,
          durationMs: Date.now() - started, timedOut, cancelled: !!cancelReason && !timedOut,
          stderrTail: stderr.slice(-2000), errorKind, errorMessage,
        });
      });
    });
    return { result, cancel };
  }
}

function describeTool(name: string, input: Record<string, unknown> | undefined): string {
  const i = input ?? {};
  const short = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").slice(0, 80);
  switch (name) {
    case "Bash": return `running: ${short(i.command)}`;
    case "Edit": case "Write": case "MultiEdit": return `editing ${short(i.file_path)}`;
    case "Read": return `reading ${short(i.file_path)}`;
    case "Grep": case "Glob": return `searching ${short(i.pattern)}`;
    case "Task": case "Agent": return `subagent: ${short(i.description)}`;
    default: return `tool: ${name}`;
  }
}
