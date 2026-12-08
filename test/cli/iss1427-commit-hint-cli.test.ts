/**
 * ISS-1427 C1 on the CLI: one process per command, so every uncommitted write
 * names the commit option, and a --commit write never does. Runs the built
 * binary (dist/cli.js) with a scratch HOME, like board-git-cli.test.ts.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupTempDirs, git, gitLines, isolateGit, makeProjectRepo, tempDir } from "../mcp/board-git-fixtures.js";
import { BOARD_GIT_TEXT } from "../../src/core/board-git-state.js";
import { E2ECliFixture } from "../helpers/e2e-cli.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "cli.js");
const HINT = BOARD_GIT_TEXT.commitHint;

let restoreGit: () => void;
beforeAll(() => { if (!existsSync(CLI)) throw new Error(`build first: ${CLI} is missing`); });
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });

// T-577 B: each row's CLI children run under that row's own E2ECliFixture through minimalEnv(): the fixture's
// HOME, CODEX_HOME, STORYBLOQ_GLOBAL_DIR and XDG config plus this file's named variables, nothing inherited.
let e2e: E2ECliFixture;
beforeEach(async () => { e2e = await E2ECliFixture.create(); });
afterEach(async () => { await e2e.cleanup(); });

function cli(cwd: string, ...args: string[]): { status: number | null; stdout: string } {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8", TZ: "UTC", CI: "1",
  };
  for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env: e2e.minimalEnv(env), encoding: "utf-8", timeout: 60_000 });
  return { status: r.status, stdout: r.stdout };
}
const ISSUE = ["--title", "Board state", "--severity", "low", "--impact", "none"];

describe("ISS-1427 C1 on the CLI", () => {
  it("every uncommitted write names the option; a --commit write does not", async () => {
    const { root } = await makeProjectRepo();
    const first = cli(root, "issue", "create", ...ISSUE);
    expect(first.status).toBe(0);
    expect(gitLines(first.stdout)).toEqual(["Git: .story/issues/ISS-001.json untracked", HINT]);
    const second = cli(root, "issue", "create", ...ISSUE);
    expect(gitLines(second.stdout)).toContain(HINT);
    const committed = cli(root, "issue", "create", ...ISSUE, "--commit");
    expect(committed.status).toBe(0);
    expect(gitLines(committed.stdout)).not.toContain(HINT);
  });

  it("C4: every --commit write on a branch ahead of its upstream names land, with the count", async () => {
    const { root } = await makeProjectRepo();
    const remote = tempDir("remote");
    git(remote, "init", "-q", "--bare");
    git(root, "remote", "add", "origin", remote);
    git(root, "push", "-q", "-u", "origin", "HEAD");
    expect(gitLines(cli(root, "issue", "create", ...ISSUE, "--commit").stdout).at(-1)).toBe(BOARD_GIT_TEXT.landHint(1));
    expect(gitLines(cli(root, "issue", "create", ...ISSUE, "--commit").stdout).at(-1)).toBe(BOARD_GIT_TEXT.landHint(2));
  });
});
