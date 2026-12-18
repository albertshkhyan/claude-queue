/**
 * Telegram formatting (parse_mode "HTML"). HTML is used instead of MarkdownV2 because it only needs
 * &, < and > escaped, so arbitrary text from Claude can never break a message.
 */

export const esc = (s: unknown): string => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const b = (s: unknown) => `<b>${esc(s)}</b>`;
export const i = (s: unknown) => `<i>${esc(s)}</i>`;
export const code = (s: unknown) => `<code>${esc(s)}</code>`;
export const pre = (s: unknown, lang?: string) => (lang && /^[\w+#.-]{1,20}$/.test(lang) ? `<pre><code class="language-${lang}">${esc(s)}</code></pre>` : `<pre>${esc(s)}</pre>`);
export const quote = (html: string, expandable = false) => `<blockquote${expandable ? " expandable" : ""}>${html}</blockquote>`;

/** Inline Markdown on one already-split line: `code`, **bold**, *italic* / _italic_, ~~strike~~, [text](url). */
function inline(line: string): string {
  const out: string[] = [];
  let rest = line;
  // Split out inline code first so nothing inside it is formatted.
  const parts = rest.split(/(`[^`\n]+`)/g);
  for (const part of parts) {
    if (/^`[^`\n]+`$/.test(part)) { out.push(code(part.slice(1, -1))); continue; }
    let s = esc(part);
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, t: string, u: string) => `<a href="${u.replace(/"/g, "&quot;")}">${t}</a>`);
    s = s.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>").replace(/__([^_\n]+)__/g, "<b>$1</b>");
    s = s.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1<i>$2</i>").replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, "$1<i>$2</i>");
    s = s.replace(/~~([^~\n]+)~~/g, "<s>$1</s>");
    out.push(s);
  }
  rest = out.join("");
  return rest;
}

/**
 * Convert Claude's Markdown to Telegram HTML: headings → bold, fenced code → <pre>, lists → bullets,
 * "> quote" → blockquote, tables kept monospace. Input is clipped *before* conversion so tags are never cut.
 */
export function mdToHtml(md: string, maxChars = 3000): string {
  let src = md.length > maxChars ? md.slice(0, maxChars) + "\n…" : md;
  // Close an unterminated fence introduced by clipping.
  if ((src.match(/^```/gm) ?? []).length % 2 === 1) src += "\n```";
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceLang = "";
  let fence: string[] = [];
  let quoteBuf: string[] = [];
  let table: string[] = [];
  const flushQuote = () => { if (quoteBuf.length) { out.push(quote(quoteBuf.map(inline).join("\n"))); quoteBuf = []; } };
  const flushTable = () => { if (table.length) { out.push(pre(table.filter((l) => !/^\s*\|?\s*:?-{2,}/.test(l)).join("\n"))); table = []; } };
  for (const line of lines) {
    const f = line.match(/^\s*```\s*([\w+#.-]*)\s*$/);
    if (f) {
      if (!inFence) { flushQuote(); flushTable(); inFence = true; fenceLang = f[1]; fence = []; }
      else { out.push(pre(fence.join("\n"), fenceLang)); inFence = false; }
      continue;
    }
    if (inFence) { fence.push(line); continue; }
    if (/^\s*>\s?/.test(line)) { flushTable(); quoteBuf.push(line.replace(/^\s*>\s?/, "")); continue; }
    flushQuote();
    if (/^\s*\|.*\|\s*$/.test(line)) { table.push(line.trim()); continue; }
    flushTable();
    const h = line.match(/^\s{0,3}#{1,6}\s+(.*)$/);
    if (h) { out.push(`<b>${inline(h[1].replace(/\s*#+\s*$/, ""))}</b>`); continue; }
    const li = line.match(/^(\s*)[-*+]\s+(.*)$/);
    if (li) { out.push(`${"  ".repeat(Math.min(3, Math.floor(li[1].length / 2)))}• ${inline(li[2])}`); continue; }
    const ol = line.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
    if (ol) { out.push(`${"  ".repeat(Math.min(3, Math.floor(ol[1].length / 2)))}${ol[2]}. ${inline(ol[3])}`); continue; }
    if (/^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/.test(line)) { out.push("──────────"); continue; }
    out.push(inline(line));
  }
  if (inFence) out.push(pre(fence.join("\n"), fenceLang));
  flushQuote(); flushTable();
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Plain-text fallback for an HTML message (used if Telegram rejects the formatting). */
export function htmlToPlain(html: string): string {
  return html
    .replace(/<br\s*\/?>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
