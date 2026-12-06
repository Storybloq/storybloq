/**
 * ISS-1488 commit 1 (plan A v4, F2-report-failure): the shared land runner
 * keeps a verified landing landed when the board git report cannot be made.
 * The receipt is written, the exit code stays 0, and both renderings carry
 * the existing "git report unavailable" fallback (run.ts, ISS-1432 X2).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/core/board-git-state.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/board-git-state.js")>();
  return { ...actual, reportBoardWrite: vi.fn(actual.reportBoardWrite) };
});

import { reportBoardWrite } from "../../src/core/board-git-state.js";
import { landReport, landText, runLand } from "../../src/core/land-run.js";
import { landEnv } from "../../src/core/land.js";
import { writeLandingReceipt } from "../../src/cli/commands/land.js";
import { cleanupTempDirs, isolateGit } from "../mcp/board-git-fixtures.js";
import { CLOCK, commit, fixture, landingsOf, remoteTip, type Fx } from "./land-fixtures.js";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); vi.mocked(reportBoardWrite).mockClear(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });

const opts = (fx: Fx) => ({
  sha: "HEAD", repo: fx.repo, remote: "origin", branch: "main", boardRoot: fx.board, item: fx.ticket.display,
  secretsScan: true, gitleaksPath: fx.gitleaks, baseEnv: fx.env, clock: () => CLOCK,
});

describe("runLand (ISS-1488 F2-report-failure)", () => {
  it("a report failure after a verified landing keeps it landed, with the receipt and the fallback note", async () => {
    const fx = await fixture();
    const sha = commit(fx, { "b.txt": "b\n" });
    vi.mocked(reportBoardWrite).mockRejectedValueOnce(new Error("report broke"));
    const run = await runLand(opts(fx), { tool: "land", gitEnv: landEnv(fx.env), writeReceipt: writeLandingReceipt });
    expect(remoteTip(fx)).toBe(sha);
    expect(run.exitCode).toBe(0);
    expect(run.result.status).toBe("landed");
    expect(run.result.receipt.status).toBe("written");
    expect(landingsOf(fx.ticket.path)).toHaveLength(1);
    expect(run.report).toEqual({ kind: "failed", note: "git report unavailable: report broke" });
    const data = landReport(run);
    expect(data.status).toBe("landed");
    expect(data.gitReport).toBe("git report unavailable: report broke");
    expect(data).not.toHaveProperty("git");
    expect(landText(run).split("\n").at(-1)).toBe("git report unavailable: report broke");
  });

  it("a successful report adds the git fields and never gitCommit (commit policy is false)", async () => {
    const fx = await fixture();
    commit(fx, { "b.txt": "b\n" });
    const run = await runLand(opts(fx), { tool: "land", gitEnv: landEnv(fx.env), writeReceipt: writeLandingReceipt });
    const data = landReport(run);
    expect(Array.isArray(data.git)).toBe(true);
    expect((data.git as unknown[]).length).toBeGreaterThan(0);
    expect(data).not.toHaveProperty("gitCommit");
    expect(data).not.toHaveProperty("gitReport");
  });
});
