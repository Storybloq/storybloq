#!/usr/bin/env node
// T-570: the release gate's entry. Runs run.ts under the INSTALLED tsx with
// this node (never npx) and passes the gate's exit status through; a gate
// that did not exit cleanly is 3 (INCOMPLETE). See run.ts for the contract.
//
// T-570 slice 3 (1b): the inherited TMPDIR is ignored here too. The tsx child
// gets TMPDIR = the system per-user temporary directory, resolved the way the
// gate resolves it (getconf DARWIN_USER_TEMP_DIR with a fixed PATH on macOS,
// /tmp elsewhere; TMPDIR is never read). tsx's compile cache (tsx-<uid>) in
// that directory is the ONE thing the gate writes outside its own root, and it
// is not removed: it is tsx's shared cache. The gate's root is still created by
// the gate itself, inside that same directory.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const pkgDir = fileURLToPath(new URL("../..", import.meta.url));
const tsx = join(pkgDir, "node_modules", "tsx", "dist", "cli.mjs");
if (!existsSync(tsx)) {
  process.stderr.write(`release-gate: NOT STARTED: missing prerequisite ${tsx} (npm ci)\n`);
  process.exit(3);
}
const entry = join(pkgDir, "scripts", "release-gate", "run-main.ts");
function systemTemp() {
  if (process.platform === "darwin") {
    const g = spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf-8", env: { PATH: "/usr/bin:/bin" }, timeout: 10_000 });
    const out = String(g.stdout ?? "").trim();
    return g.status === 0 && out !== "" && existsSync(out) ? realpathSync(out) : null;
  }
  return existsSync("/tmp") ? realpathSync("/tmp") : null;
}
const sysTemp = systemTemp();
if (sysTemp === null) {
  process.stderr.write("release-gate: NOT STARTED: the system temporary directory could not be resolved (getconf DARWIN_USER_TEMP_DIR or /tmp)\n");
  process.exit(3);
}
// The gate reports an inherited TMPDIR as ignored; it reads the original from this variable.
const childEnv = { ...process.env, TMPDIR: sysTemp, ...(process.env.TMPDIR ? { RELEASE_GATE_INHERITED_TMPDIR: process.env.TMPDIR } : {}) };
const r = spawnSync(process.execPath, [tsx, entry, ...process.argv.slice(2)], { cwd: pkgDir, stdio: "inherit", env: childEnv });
process.exit(r.status === null || r.error ? 3 : r.status);
