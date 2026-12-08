/**
 * T-576 commit 4: the close is exposed. `storybloq land <range> --item <id>
 * --close` through the built binary publishes the range and a closing commit
 * in one push; --close without --item holds at the close step with no push.
 * The MCP tool maps `close: true` to the same core option, and nothing else.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupTempDirs, isolateGit } from "../mcp/board-git-fixtures.js";
import { commit, fixture, g, remoteTip, type Fx } from "../core/land-fixtures.js";
import { landToolCall } from "../../src/mcp/land-tool.js";
import { expectTyped, type Data } from "./land-e2e-shape.js";
import { E2ECliFixture } from "../helpers/e2e-cli.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "cli.js");

let restoreGit: () => void;
beforeAll(() => {
  if (!existsSync(CLI)) throw new Error(`build first: ${CLI} is missing`);
});
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });
// T-577 B: each row's CLI children run under that row's own E2ECliFixture through minimalEnv(): the fixture's
// HOME, CODEX_HOME, STORYBLOQ_GLOBAL_DIR and XDG config plus this file's named variables, nothing inherited.
let e2e: E2ECliFixture;
beforeEach(async () => { e2e = await E2ECliFixture.create(); });
afterEach(async () => { await e2e.cleanup(); });


function land(fx: Fx, args: string[]) {
  const env: Record<string, string> = {
    PATH: fx.env.PATH!,
    TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8", TZ: "UTC", CI: "1",
  };
  const r = spawnSync(process.execPath, [CLI, "land", ...args, "--format", "json"], { cwd: fx.repo, env: e2e.minimalEnv(env), encoding: "utf-8", timeout: 60_000 });
  return { status: r.status, out: r.stdout + r.stderr, data: (() => { try { return (JSON.parse(r.stdout) as { data: Record<string, any> }).data; } catch { return undefined; } })() };
}

describe("T-576: --close is exposed", () => {
  it("E1: land <range> --item <id> --close publishes the range and the closing commit in one push; the item is complete on the remote", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const r = land(fx, [`${fx.T}..${c1}`, "--item", fx.ticket.display, "--close"]);
    expect(r.status, r.out).toBe(0);
    expect(r.data?.status).toBe("landed");
    expect(r.data?.receipt?.status).toBe("in-closing-commit");
    expectTyped(r.data as Data);
    const tip = remoteTip(fx)!;
    expect(r.data?.closingCommit).toBe(tip);
    expect(g(fx.repo, "rev-parse", `${tip}^`).trim()).toBe(c1);
    const rel = fx.ticket.path.slice(fx.repo.length + 1);
    const closed = JSON.parse(g(fx.repo, "show", `${tip}:${rel}`)) as { status: string; landings: unknown[] };
    expect(closed.status).toBe("complete");
    expect(closed.landings).toHaveLength(1);
  }, 120_000);

  it("E2: --close without --item holds at the close step and pushes nothing", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const r = land(fx, [c1, "--close"]);
    expect(r.status, r.out).toBe(1);
    expect(r.data?.status).toBe("held");
    expect(r.data?.held).toMatchObject({ step: "close", reason: "close needs an item" });
    expectTyped(r.data as Data);
    expect(remoteTip(fx)).toBe(fx.T);
  }, 120_000);

  it("M1: the MCP tool maps close: true to the core close option, and only then", async () => {
    const fx = await fixture();
    const on = await landToolCall(fx.board, { sha: "HEAD", item: fx.ticket.display, close: true });
    expect(on.opts.close).toEqual({});
    for (const args of [{ sha: "HEAD", item: fx.ticket.display, close: false }, { sha: "HEAD", item: fx.ticket.display }]) {
      expect("close" in (await landToolCall(fx.board, args)).opts).toBe(false);
    }
  }, 120_000);
});
