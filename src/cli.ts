#!/usr/bin/env node
import { openDb } from "./db.js";
import { argvReader } from "./args.js";
import { execute } from "./commands.js";

process.umask(0o077);

async function main() {
  const argv = process.argv.slice(2);
  const db = openDb();
  const res = await execute(argvReader(argv), { db, cwd: process.cwd(), source: process.env.CQ_SOURCE ?? "cli", env: process.env });
  if (res.out) (res.code === 0 ? process.stdout : process.stderr).write(res.out.endsWith("\n") ? res.out : res.out + "\n");
  db.close();
  process.exitCode = res.code;
}

main().catch((e) => {
  process.stderr.write(`cq: ${(e as Error).message}\n`);
  process.exitCode = 1;
});
