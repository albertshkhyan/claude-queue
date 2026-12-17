import { execFile } from "node:child_process";
import { platform } from "node:os";

/**
 * Native macOS notification via osascript. Text is passed as argv to an AppleScript `on run argv`
 * handler, so it is never interpolated into script source (no injection).
 */
export function notify(title: string, message: string, enabled = true): void {
  if (!enabled || process.env.CQ_NO_NOTIFY === "1") return;
  if (platform() !== "darwin") return;
  const clean = (s: string) => s.replace(/[\u0000-\u001f]+/g, " ").slice(0, 240);
  execFile("osascript", [
    "-e", "on run argv",
    "-e", "display notification (item 2 of argv) with title (item 1 of argv)",
    "-e", "end run",
    clean(title), clean(message),
  ], { timeout: 10_000 }, () => { /* best effort */ });
}
