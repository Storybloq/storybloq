/**
 * T-577 B: a structural pin. A test that spawns the BUILT CLI must do it
 * through the isolated E2ECliFixture (runE2ECli, or a spawn passing
 * `env: fixture.env(...)`), so the subprocess runs under a scratch HOME,
 * CODEX_HOME, STORYBLOQ_GLOBAL_DIR and XDG config with git escape variables
 * removed. A real-CLI subprocess with the inherited environment can write
 * machine-wide records outside its temp board (T-577 A's first commit-scope row
 * rewrote the real skill refresh-ownership record this way, 2026-12-07).
 *
 * The verdict is test/helpers/cli-spawn-scan.ts `isUnisolatedCliSpawner`: each
 * spawn of the built CLI is judged on its own (comments removed; a fixture name
 * in a comment, an unused import, or an isolated call beside a bare one exempts
 * nothing), plus a file-level rule for a CLI path that reaches a spawn through
 * function parameters. Its residual is stated there.
 *
 * WHAT THIS PREVENTS AND WHAT IT DOES NOT. The files below did this before the
 * pin existed. A new offending file that is not listed fails. A listed file that
 * no longer offends fails until its entry is removed: the list may only shrink.
 * Adding a file AND its entry is NOT prevented here (there is no automated run
 * against a base revision); it is made visible: the list is pinned a second time
 * by its count and the sha256 of the sorted list, so growing it takes two more
 * deliberate edits that a reviewer sees. Additions are detected by review, not
 * prevented.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isUnisolatedCliSpawner } from "../helpers/cli-spawn-scan.js";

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
  "test/core/team-capabilities-e2e.test.ts",
  "test/e2e/handover-lines-compat.e2e.test.ts",
  "test/federation/cross-node-e2e.test.ts",
  "test/tooling/continuity-run.test.ts",
  "test/tooling/continuity-signed-in.test.ts",
  "test/tooling/iss1486-continuity-launch.test.ts",
  "test/tooling/t538-host-faults.test.ts",
  "test/tooling/t538-s5a-fault-entry.test.ts",
];
/** The second pin (Y4): the count and the sha256 of the sorted list joined by newlines. */
const FROZEN_COUNT = 36;
const FROZEN_DIGEST = "b6457c935d98593e5acdbd67954e92d081409057978274edb22e923a4844afec";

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

function offenders(): string[] {
  return testFiles(join(PKG, "test"))
    .filter((f) => isUnisolatedCliSpawner(readFileSync(f, "utf-8")))
    .map((f) => relative(PKG, f).split("\\").join("/"))
    .sort();
}

export function listDigest(list: readonly string[]): string {
  return createHash("sha256").update([...list].sort().join("\n")).digest("hex");
}

describe("CLI spawn isolation (T-577 B)", () => {
  const found = offenders();

  it("no test file outside the frozen list spawns the built CLI without the isolated fixture", () => {
    expect(found.filter((f) => !FROZEN_UNISOLATED.includes(f)), "spawn the built CLI through E2ECliFixture (test/helpers/e2e-cli.ts)").toEqual([]);
  });

  it("the frozen list only shrinks: every listed file still offends", () => {
    expect(FROZEN_UNISOLATED.filter((f) => !found.includes(f)), "remove these entries, and update FROZEN_COUNT and FROZEN_DIGEST").toEqual([]);
  });

  it("the list matches its second pin (count and digest)", () => {
    expect(FROZEN_UNISOLATED.length).toBe(FROZEN_COUNT);
    expect(listDigest(FROZEN_UNISOLATED)).toBe(FROZEN_DIGEST);
  });

  it("an added file with a matching entry fails the count and the digest", () => {
    const grown = [...FROZEN_UNISOLATED, "test/cli/new-bare.test.ts"];
    expect(grown.length).not.toBe(FROZEN_COUNT);
    expect(listDigest(grown)).not.toBe(FROZEN_DIGEST);
  });
});

describe("the verdict judges each spawn (Y3)", () => {
  const bare = 'const CLI = join(PKG, "dist", "cli.js");\nconst r = spawnSync(process.execPath, [CLI, "status"]);\n';
  const isolated = 'const f = await E2ECliFixture.create();\nconst ok = spawnSync(process.execPath, [CLI, "status"], { env: f.env() });\n';
  const header = 'const CLI = join(PKG, "dist", "cli.js");\n';

  it("a bare spawn offends", () => expect(isUnisolatedCliSpawner(bare)).toBe(true));
  it("a fixture name in a comment exempts nothing", () => expect(isUnisolatedCliSpawner("// uses E2ECliFixture and runE2ECli(fixture)\n" + bare)).toBe(true));
  it("a commented-out isolated call exempts nothing (the CLI reaches the spawn inside an object)", () =>
    expect(isUnisolatedCliSpawner(header + "/* runE2ECli(f, [\"x\"]) */\n// spawnSync(process.execPath, [CLI], { env: f.env() })\nconst opts = { bin: CLI };\nspawn(process.execPath, [opts.bin]);\n")).toBe(true));
  it("an unused import of the fixture exempts nothing", () => expect(isUnisolatedCliSpawner('import { E2ECliFixture, runE2ECli } from "../helpers/e2e-cli.js";\n' + bare)).toBe(true));
  it("an isolated call beside a bare one does not cover it", () => expect(isUnisolatedCliSpawner(header + isolated + 'const r = spawnSync(process.execPath, [CLI, "x"]);\n')).toBe(true));
  it("an unrelated object's .env() returning process.env isolates nothing (Y5)", () =>
    expect(isUnisolatedCliSpawner('const host = { env: () => process.env };\nspawnSync(process.execPath, ["dist/cli.js"], { env: host.env() });\n')).toBe(true));
  it("a parameter typed E2ECliFixture isolates", () =>
    expect(isUnisolatedCliSpawner(header + 'function go(fx: E2ECliFixture) { return spawnSync(process.execPath, [CLI, "x"], { env: fx.env() }); }\n')).toBe(false));
  it("only isolated calls pass", () => expect(isUnisolatedCliSpawner(header + isolated)).toBe(false));
  it("the release gate's runInScenario passes (T-570 gate change 2)", () => {
    // Built from fragments so the scanner reading THIS file sees no call in the sample.
    const q = JSON.stringify;
    const sample = ["const CLI = join(PKG, ", q("di" + "st"), ", ", q("cli" + ".js"), ");\n", "runIn", "Scenario(s, CLI, []);\n", "spa", "wnSync(", q("git"), ");\n"].join("");
    expect(isUnisolatedCliSpawner(sample)).toBe(false);
    expect(isUnisolatedCliSpawner(sample.replace("runIn" + "Scenario", "other"))).toBe(true);
  });
  it("runE2ECli passes", () => expect(isUnisolatedCliSpawner('import { runE2ECli, CLI_PATH } from "../helpers/e2e-cli.js";\nrunE2ECli(f, ["status"]);\n')).toBe(false));
  it("a wrapper spawning a CLI passed to it offends", () => expect(isUnisolatedCliSpawner('const run = (...a) => spawnSync(a[0], a.slice(1), { env });\nrun(process.execPath, CLI_PATH, "x");\n')).toBe(true));
  it("a CLI path reaching a spawn only through parameters offends when nothing is isolated", () => expect(isUnisolatedCliSpawner(header + "function go(bin) { return spawn(process.execPath, [bin]); }\ngo(CLI);\n")).toBe(true));
});
