import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Reader } from "./args.js";
import type { Out } from "./commands.js";
import { TgApi, loadTg, saveTg, newPairCode, waitForPairing, tgPath, type TgConfig } from "./telegram.js";
import { detectProjectRoot } from "./projects.js";
import { expandHome } from "./attachments.js";

const ok = (out: string): Out => ({ code: 0, out });
const bad = (out: string): Out => ({ code: 1, out });

/** Read a secret from the terminal without echoing it. Falls back to CQ_TELEGRAM_TOKEN (non-interactive). */
async function readSecret(prompt: string): Promise<string> {
  if (process.env.CQ_TELEGRAM_TOKEN) return process.env.CQ_TELEGRAM_TOKEN;
  if (!process.stdin.isTTY) throw new Error("run this in a terminal (or set CQ_TELEGRAM_TOKEN)");
  process.stdout.write(prompt);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((res, rej) => {
    let buf = "";
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === "\r" || c === "\n") { done(); res(buf.trim()); return; }
        if (c === "\u0003") { done(); rej(new Error("cancelled")); return; }
        if (c === "\u007f") buf = buf.slice(0, -1); else buf += c;
      }
    };
    const done = () => { stdin.off("data", onData); stdin.setRawMode(false); stdin.pause(); process.stdout.write("\n"); };
    stdin.on("data", onData);
  });
}

function summary(c: TgConfig): string {
  return [
    `config: ${tgPath()}`,
    `enabled: ${c.enabled ? "yes" : "no"}`,
    `token: ${c.token ? "set (hidden)" : "not set"}`,
    `paired user id: ${c.allowedUserId ?? "not paired"}`,
    `default project: ${c.defaultProject ?? "(none)"}`,
    `aliases: ${Object.entries(c.aliases).map(([k, v]) => `${k} → ${v}`).join(", ") || "none"}`,
    `notifications: ${Object.entries(c.notify).map(([k, v]) => `${k} ${v ? "on" : "off"}`).join(", ")}`,
  ].join("\n");
}

export async function telegramCmd(r: Reader, workerOnline: boolean): Promise<Out> {
  const sub = r.next() ?? "status";
  const c = loadTg();
  switch (sub) {
    case "setup": {
      const token = await readSecret("Paste the bot token from @BotFather (input hidden): ");
      if (!/^\d+:[\w-]{30,}$/.test(token)) return bad("That doesn't look like a bot token (format 123456:ABC…).");
      const api = new TgApi(token);
      let me: { username?: string };
      try { me = await api.call<{ username?: string }>("getMe"); }
      catch (e) { return bad(`Telegram rejected the token or is unreachable: ${(e as Error).message}`); }
      const code = newPairCode();
      // Disable while pairing so a running worker doesn't consume the pairing message.
      saveTg({ ...c, token, enabled: false, allowedUserId: null });
      process.stdout.write(`\nBot @${me.username} is valid.\nOn your phone, open https://t.me/${me.username} and send:\n\n    /pair ${code}\n\nWaiting up to 5 minutes…\n`);
      const who = await waitForPairing(api, code, 5 * 60_000, () => {});
      if (!who) return bad("No pairing message received. Run `cq telegram setup` again.");
      saveTg({ ...loadTg(), token, enabled: true, allowedUserId: who.userId });
      return ok(`Paired with Telegram user ${who.username ? "@" + who.username + " " : ""}(id ${who.userId}). Only this account can control the queue.\n` +
        `Next:\n  cq telegram default <project-name>   (or /use <project> in Telegram)\n` +
        `  cq settings keepAwake '"always"'      so the Mac stays awake to receive messages (keep it on power)\n` +
        `  ${workerOnline ? "cq worker stop && cq start   (restart the worker to start the bot)" : "cq start"}`);
    }
    case "status": return ok(summary(c) + (c.enabled && !workerOnline ? "\n⚠ the bot runs inside the worker: cq start" : ""));
    case "enable":
      if (!c.token || !c.allowedUserId) return bad("Run `cq telegram setup` first.");
      saveTg({ ...c, enabled: true }); return ok("Telegram control enabled (takes effect within a few seconds in a running worker).");
    case "disable": saveTg({ ...c, enabled: false }); return ok("Telegram control disabled.");
    case "unpair": saveTg({ ...c, enabled: false, allowedUserId: null, token: "" }); return ok("Token and paired user removed. Also revoke the token in @BotFather (/revoke) if it may have leaked.");
    case "test": {
      if (!c.token || !c.allowedUserId) return bad("Run `cq telegram setup` first.");
      try { await new TgApi(c.token).call("sendMessage", { chat_id: c.allowedUserId, text: "👋 Test message from Claude Queue on your Mac." }); return ok("Sent."); }
      catch (e) { return bad((e as Error).message); }
    }
    case "default": {
      const name = r.next();
      if (!name) return bad("usage: cq telegram default <project-name>");
      saveTg({ ...c, defaultProject: name }); return ok(`default project: ${name}`);
    }
    case "alias": {
      const name = r.next();
      const path = r.rest();
      if (!name || !path) return bad("usage: cq telegram alias <name> <project-path>");
      if (!/^[\w.\-]+$/.test(name)) return bad("alias names may contain letters, digits, . _ - only");
      const abs = detectProjectRoot(resolve(expandHome(path)));
      if (!existsSync(abs) || !statSync(abs).isDirectory()) return bad(`not a directory: ${abs}`);
      saveTg({ ...c, aliases: { ...c.aliases, [name]: abs } }); return ok(`${name} → ${abs}`);
    }
    case "unalias": {
      const name = r.next() ?? "";
      const a = { ...c.aliases }; delete a[name]; saveTg({ ...c, aliases: a }); return ok(`removed ${name}`);
    }
    case "notify": {
      const key = r.next() as keyof TgConfig["notify"] | undefined;
      const v = r.next();
      if (!key || !(key in c.notify) || (v !== "on" && v !== "off")) return bad(`usage: cq telegram notify ${Object.keys(c.notify).join("|")} on|off`);
      saveTg({ ...c, notify: { ...c.notify, [key]: v === "on" } }); return ok(`notify ${key} ${v}`);
    }
    default:
      return ok("cq telegram setup | status | test | enable | disable | unpair | default <project> | alias <name> <path> | unalias <name> | notify <kind> on|off");
  }
}
