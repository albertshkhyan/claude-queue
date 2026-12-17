import { copyFileSync, statSync, readFileSync, chmodSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, basename, resolve } from "node:path";
import { homedir } from "node:os";
import { paths, ensurePrivateDir } from "./paths.js";
import { QueueError } from "./store.js";

const MAX_BYTES = 50 * 1024 * 1024;

export function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

export function sha256File(p: string): string {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

/** Validate all files up front so a task is never created with a missing attachment. */
export function validateAttachmentInputs(files: string[], cwd: string): string[] {
  return files.map((f) => {
    const abs = resolve(cwd, expandHome(f));
    let st;
    try { st = statSync(abs); } catch { throw new QueueError(`Attachment not found: ${abs}`, "ATTACHMENT_MISSING"); }
    if (!st.isFile()) throw new QueueError(`Attachment is not a file: ${abs}`, "ATTACHMENT_INVALID");
    if (st.size > MAX_BYTES) throw new QueueError(`Attachment too large (>50MB): ${abs}`, "ATTACHMENT_INVALID");
    return abs;
  });
}

/** Copy attachments into the private queue store so later edits/deletes of the originals don't lose them. */
export function storeAttachments(taskId: number, absFiles: string[]) {
  const dir = join(paths.attachments, String(taskId));
  ensurePrivateDir(dir);
  return absFiles.map((src, i) => {
    const stored = join(dir, `${i + 1}-${basename(src).replace(/[^\w.\-]+/g, "_")}`);
    copyFileSync(src, stored);
    chmodSync(stored, 0o600);
    return { original: src, stored, sha256: sha256File(stored), size: statSync(stored).size };
  });
}

export function attachmentDir(taskId: number) { return join(paths.attachments, String(taskId)); }

/** Check stored copies before execution. Returns problems (empty = OK). */
export function checkStoredAttachments(list: { stored_path: string; sha256: string; original_path: string }[]): string[] {
  const problems: string[] = [];
  for (const a of list) {
    if (!existsSync(a.stored_path)) { problems.push(`missing stored copy of ${a.original_path}`); continue; }
    if (sha256File(a.stored_path) !== a.sha256) problems.push(`checksum mismatch for ${a.original_path}`);
  }
  return problems;
}
