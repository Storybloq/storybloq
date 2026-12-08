#!/usr/bin/env node
// T-570: the release gate's entry. Runs run.ts under the INSTALLED tsx with
// this node (never npx) and passes the gate's exit status through; a gate
// that did not exit cleanly is 3 (INCOMPLETE). See run.ts for the contract.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const pkgDir = fileURLToPath(new URL("../..", import.meta.url));
const tsx = join(pkgDir, "node_modules", "tsx", "dist", "cli.mjs");
if (!existsSync(tsx)) {
  process.stderr.write(`release-gate: NOT STARTED: missing prerequisite ${tsx} (npm ci)\n`);
  process.exit(3);
}
const entry = join(pkgDir, "scripts", "release-gate", "run-main.ts");
const r = spawnSync(process.execPath, [tsx, entry, ...process.argv.slice(2)], { cwd: pkgDir, stdio: "inherit" });
process.exit(r.status === null || r.error ? 3 : r.status);
