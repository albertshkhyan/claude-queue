/**
 * Argument reader shared by the terminal CLI (argv array) and the /queue line form (one raw string).
 * Flags and ids are read token by token; the prompt is always taken as the literal remainder,
 * so prompt text is never re-split, glob-expanded or passed through a shell.
 */
export interface Reader {
  peek(): string | undefined;
  next(): string | undefined;
  /** Literal remainder (prompt text). */
  rest(): string;
  done(): boolean;
}

export function argvReader(argv: string[]): Reader {
  let i = 0;
  return {
    peek: () => argv[i],
    next: () => argv[i++],
    rest: () => { const r = argv.slice(i).join(" "); i = argv.length; return r; },
    done: () => i >= argv.length,
  };
}

/** Reader over a raw line. Tokens may be quoted ('…' or "…"); rest() returns the untouched remainder. */
export function lineReader(line: string): Reader {
  let pos = 0;
  const skipWs = () => { while (pos < line.length && /\s/.test(line[pos])) pos++; };
  const readToken = (advance: boolean): string | undefined => {
    skipWs();
    if (pos >= line.length) return undefined;
    let p = pos;
    let out = "";
    const q = line[p];
    if (q === '"' || q === "'") {
      const end = line.indexOf(q, p + 1);
      if (end === -1) { out = line.slice(p + 1); p = line.length; }
      else { out = line.slice(p + 1, end); p = end + 1; }
    } else {
      while (p < line.length && !/\s/.test(line[p])) p++;
      out = line.slice(pos, p);
    }
    if (advance) pos = p;
    return out;
  };
  return {
    peek: () => { const save = pos; const t = readToken(false); pos = save; return t; },
    next: () => readToken(true),
    rest: () => {
      skipWs();
      let r = line.slice(pos).replace(/\s+$/, "");
      pos = line.length;
      // Strip one pair of matching outer quotes if the whole remainder is quoted.
      if (r.length >= 2 && (r[0] === '"' || r[0] === "'") && r[r.length - 1] === r[0] && !r.slice(1, -1).includes(r[0])) r = r.slice(1, -1);
      return r;
    },
    done: () => { skipWs(); return pos >= line.length; },
  };
}

export interface ParsedFlags { flags: Record<string, string[]>; bools: Set<string> }

/**
 * Consume leading --flags. `valued` flags take one value; others are booleans.
 * Stops at the first non-flag token or at "--".
 */
export function readFlags(r: Reader, valued: string[], booleans: string[]): ParsedFlags {
  const flags: Record<string, string[]> = {};
  const bools = new Set<string>();
  for (;;) {
    const t = r.peek();
    if (t === undefined) break;
    if (t === "--") { r.next(); break; }
    if (!t.startsWith("--") && !(t.startsWith("-") && t.length === 2 && /[a-z]/i.test(t[1]))) break;
    const name = normalizeFlag(t);
    if (!valued.includes(name) && !booleans.includes(name)) break; // unknown → treat as prompt text
    r.next();
    if (booleans.includes(name)) { bools.add(name); continue; }
    const eq = t.startsWith("--") ? t.indexOf("=") : -1;
    const v = eq > 0 ? t.slice(eq + 1) : r.next();
    if (v === undefined) throw new Error(`--${name} needs a value`);
    (flags[name] ??= []).push(v);
  }
  return { flags, bools };
}

const SHORT: Record<string, string> = { f: "file", a: "after", p: "priority", y: "yes", j: "json", t: "title" };
function normalizeFlag(t: string): string {
  if (t.startsWith("--")) return t.slice(2).split("=")[0];
  return SHORT[t[1]] ?? t.slice(1);
}

export function parseIdList(s: string): number[] {
  return s.split(/[,\s]+/).filter(Boolean).map((x) => {
    const n = Number(x.replace(/^#/, ""));
    if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid task id: ${x}`);
    return n;
  });
}

export function parseId(s: string | undefined): number {
  if (s === undefined) throw new Error("task id required");
  const [n] = parseIdList(s);
  return n;
}
