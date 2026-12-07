/**
 * T-577 B: a structural pin. A test that spawns the BUILT CLI must do it
 * through the isolated E2ECliFixture (fixture.env() or runE2ECli), so the
 * subprocess runs under a scratch HOME, CODEX_HOME, STORYBLOQ_GLOBAL_DIR and
 * XDG config with git escape variables removed. A real-CLI subprocess with the
 * inherited environment can write machine-wide records outside its temp board
 * (T-577 A's first commit-scope row rewrote the real skill refresh-ownership
 * record this way, 2026-12-07).
 *
 * The files below did this before the pin existed. The list is FROZEN: it may
 * only shrink. A new file that spawns the built CLI without the fixture fails;
 * a listed file that no longer does fails until its entry is removed.
 *
 * Detection is lexical and deliberately broad: a file that names the built CLI
 * (dist/cli.js or CLI_PATH) and calls a child-process spawn, and never names
 * the fixture. A file that isolates by other means still has to move to the
 * fixture or be listed here by a reviewed change.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = fileURLToPath(new URL("../..", import.meta.url));

const FROZEN_UNISOLATED: readonly string[] = [
  "test/autonomous/ruling-upward-autonomous.test.ts",
  "test/cli/board-git-cli.test.ts",
  "test/cli/commands/add-cites-ruling.test.ts",
  "test/cli/commands/addenda-conflict-advice.test.ts",
  "test/cli/commands/compact-pointer-owner.test.ts",
  "test/cli/commands/duet-spawn-line.test.ts",
  "test/cli/commands/handover-lines-pointer.test.ts",
  "test/cli/commands/handover-lines-readers.test.ts",
  "test/cli/commands/input-aliases.test.ts",
  "test/cli/commands/issue-append.test.ts",
  "test/cli/commands/prose-hygiene.test.ts",
  "test/cli/commands/ruling-cross-board-create.test.ts",
  "test/cli/commands/ruling-upward.test.ts",
  "test/cli/commands/triage-replay.e2e.test.ts",
  "test/cli/commands/triage.test.ts",
  "test/cli/iss1427-commit-hint-cli.test.ts",
  "test/cli/land-board.e2e.test.ts",
  "test/cli/land-golden.e2e.test.ts",
  "test/cli/land.e2e.test.ts",
  "test/cli/setup-review-real-codex.test.ts",
  "test/cli/t576-close-exposed.e2e.test.ts",
  "test/compat/t538-setup-old-client.test.ts",
  "test/compat/upgrade-doctor.test.ts",
  "test/core/duplicate-policy-b2.test.ts",
  "test/core/duplicate-refusal-b2.test.ts",
  "test/core/iss1492-update-cache-dir.test.ts",
  "test/core/process-identity-env.test.ts",
  "test/core/skill-version-marker.test.ts",
  "test/e2e/handover-lines-compat.e2e.test.ts",
  "test/federation/cross-node-e2e.test.ts",
  "test/tooling/continuity-run.test.ts",
  "test/tooling/continuity-signed-in.test.ts",
  "test/tooling/iss1486-continuity-launch.test.ts",
  "test/tooling/t538-host-faults.test.ts",
  "test/tooling/t538-s5a-fault-entry.test.ts",
];

const NAMES_CLI = /dist\/cli\.js|"dist", "cli\.js"|CLI_PATH/;
const SPAWNS = /spawnSync|spawn\(|execFileSync|execFile\(|execa/;
const USES_FIXTURE = /E2ECliFixture|runE2ECli|fixture\.env\(/;

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && e.name !== "fixtures") out.push(...testFiles(full));
    } else if (e.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

export function unisolatedCliSpawners(root: string = PKG): string[] {
  return testFiles(join(root, "test"))
    .filter((f) => {
      const text = readFileSync(f, "utf-8");
      return NAMES_CLI.test(text) && SPAWNS.test(text) && !USES_FIXTURE.test(text);
    })
    .map((f) => relative(root, f).split("\\").join("/"))
    .sort();
}

describe("CLI spawn isolation (T-577 B)", () => {
  const found = unisolatedCliSpawners();
  const self = "test/tooling/cli-spawn-isolation.test.ts";

  it("no test file outside the frozen list spawns the built CLI without the isolated fixture", () => {
    const fresh = found.filter((f) => f !== self && !FROZEN_UNISOLATED.includes(f));
    expect(fresh, "spawn the built CLI through E2ECliFixture (test/helpers/e2e-cli.ts)").toEqual([]);
  });

  it("the frozen list only shrinks: every listed file still matches", () => {
    const stale = FROZEN_UNISOLATED.filter((f) => !found.includes(f));
    expect(stale, "remove these entries: the file no longer spawns the built CLI without the fixture").toEqual([]);
  });

  it("the detector sees the case it exists for and accepts the fixture", () => {
    const bare = 'const CLI = "dist/cli.js"; spawnSync(process.execPath, [CLI]);';
    const fixtured = bare + " const f = await E2ECliFixture.create(); runE2ECli(f, []);";
    expect([NAMES_CLI.test(bare) && SPAWNS.test(bare) && !USES_FIXTURE.test(bare), USES_FIXTURE.test(fixtured)]).toEqual([true, true]);
  });
});
