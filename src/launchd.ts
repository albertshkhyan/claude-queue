import { writeFileSync, existsSync, unlinkSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { installRoot, paths } from "./paths.js";

const LABEL = "com.claude-queue.worker";
export const plistPath = () => join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function plist(): string {
  const args = [process.execPath, "--disable-warning=ExperimentalWarning", join(installRoot(), "dist", "src", "cli.js"), "worker", "run"];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${esc(a)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${esc(process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin")}</string>
  </dict>
  <key>StandardOutPath</key><string>${esc(join(paths.logs, "worker.log"))}</string>
  <key>StandardErrorPath</key><string>${esc(join(paths.logs, "worker.log"))}</string>
</dict>
</plist>
`;
}

/** Only ever called by an explicit `cq launchd install`. The installer never enables login startup. */
export function launchdCmd(sub: string) {
  if (process.platform !== "darwin") return { code: 1, out: "launchd is only available on macOS" };
  const p = plistPath();
  if (sub === "install") {
    mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(p, plist(), { mode: 0o644 });
    const r = spawnSync("launchctl", ["bootstrap", `gui/${process.getuid?.()}`, p], { encoding: "utf8" });
    return { code: 0, out: `login item installed: ${p}${r.status === 0 ? "\nworker loaded (starts automatically after login)" : `\nlaunchctl: ${r.stderr.trim() || "load manually: launchctl bootstrap gui/$(id -u) " + p}`}` };
  }
  if (sub === "uninstall") {
    spawnSync("launchctl", ["bootout", `gui/${process.getuid?.()}/${LABEL}`], { encoding: "utf8" });
    if (existsSync(p)) unlinkSync(p);
    return { code: 0, out: `login item removed (${p})` };
  }
  return { code: 0, out: existsSync(p) ? `installed: ${p}` : "not installed (enable with: cq launchd install)" };
}
