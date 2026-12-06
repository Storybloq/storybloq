/**
 * T-576 part 2c: the closing commit C, the final gate and the push, all under
 * the close lock. Every refusal row asserts zero push attempts, an unchanged
 * remote tip and unchanged local state; every landing row asserts exactly one
 * push and the remote at C.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDirs, isolateGit } from "../mcp/board-git-fixtures.js";
import { handleIssueUpdate } from "../../src/cli/commands/issue.js";
import { handleSessionCompactPrepare } from "../../src/cli/commands/session-compact.js";
import { CLOSE_PREPUSH_DEADLINE_MS } from "../../src/core/land-close.js";
import { closeSnapshotSeams } from "../../src/core/close-snapshot.js";
import { commit, fixture, g, gitleaksCalls, isLockTransient, pushes, remoteTip, runLand, sha256, storySnapshot, type Fx, type LandRun } from "./land-fixtures.js";

let restoreGit: () => void;
const snapshotSeams = { ...closeSnapshotSeams };
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { Object.assign(closeSnapshotSeams, snapshotSeams); restoreGit(); cleanupTempDirs(); });

/** The git subcommand and its arguments of a runner call or a spawned child. */
const gitArgs = (args: readonly string[]): string[] => {
  const i = args.findIndex((a, k) => !a.startsWith("--") && args[k - 1] !== "--git-dir" && args[k - 1] !== "--work-tree");
  return i < 0 ? [] : args.slice(i);
};

const rel = (fx: Fx, abs: string): string => abs.slice(fx.repo.length + 1);

/** Everything local a close must leave alone: the board, the index, the refs and the worktree's status. */
function localState(fx: Fx): unknown {
  return {
    story: storySnapshot(fx),
    index: sha256(join(fx.repo, ".git", "index")),
    refs: g(fx.repo, "for-each-ref"),
    status: g(fx.repo, "status", "--porcelain=v1", "-z", "--untracked-files=all").split("\0").filter((e) => !(e.startsWith("?? .story/") && isLockTransient(e.slice("?? .story/".length)))),
  };
}

function expectRefused(fx: Fx, run: LandRun, before: unknown, reason: string | RegExp): void {
  expect(run.result.status).toBe("held");
  expect(run.result.held?.step).toBe("close");
  if (typeof reason === "string") expect(run.result.held?.reason).toBe(reason);
  else expect(run.result.held?.reason).toMatch(reason);
  expect(pushes(run.calls)).toHaveLength(0);
  expect(remoteTip(fx)).toBe(fx.T);
  expect(localState(fx)).toEqual(before);
}

function expectLanded(fx: Fx, run: LandRun, head: string): string {
  expect(run.result.held?.reason ?? "landed").toBe("landed");
  expect(run.result.status).toBe("landed");
  // The landing is carried by C; the live board was not written.
  expect(run.result.receipt.status).toBe("in-closing-commit");
  expect(pushes(run.calls)).toHaveLength(1);
  const closing = run.result.closingCommit!;
  expect(remoteTip(fx)).toBe(closing);
  expect(g(fx.repo, "rev-list", "--parents", "-n", "1", closing).trim()).toBe(`${closing} ${head}`);
  return closing;
}

/** A legacy ticket (display-id filename) committed on the board. */
function legacyTicket(fx: Fx): { id: string; path: string } {
  const path = join(fx.board, ".story", "tickets", "T-901.json");
  writeFileSync(path, `${JSON.stringify({
    id: "T-901", title: "Legacy", description: "", type: "task", status: "open", phase: null, order: 10,
    createdDate: "2026-12-01", completedDate: null, blockedBy: [],
  }, null, 2)}\n`);
  g(fx.repo, "add", "--", rel(fx, path));
  g(fx.repo, "commit", "-q", "-m", "legacy ticket");
  return { id: "T-901", path };
}

/** A foreign staged file, a dirty tracked file and untracked files, all outside .story. */
function clutter(fx: Fx): void {
  writeFileSync(join(fx.repo, "staged.txt"), "staged\n");
  g(fx.repo, "add", "--", "staged.txt");
  writeFileSync(join(fx.repo, "a.txt"), "dirty\n");
  mkdirSync(join(fx.repo, "scratch"), { recursive: true });
  writeFileSync(join(fx.repo, "scratch", "u1.txt"), "u\n");
  writeFileSync(join(fx.repo, "u2.txt"), "u\n");
}

describe("building C (T-576 B rows)", () => {
  for (const kind of ["legacy", "hash"] as const) {
    it(`${kind === "legacy" ? "B1" : "B2"}: C changes only the ${kind} record, and the index, worktree and refs are untouched`, async () => {
      const fx = await fixture();
      const target = kind === "legacy" ? { display: "T-901", ...legacyTicket(fx) } : { display: fx.ticket.display, id: fx.ticket.id, path: fx.ticket.path };
      const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
      clutter(fx);
      const before = localState(fx);
      let prepared = "";
      const run = await runLand(fx, { sha: `${fx.T}..${c1}`, item: target.display, close: { hooks: { afterPrepare: (op) => { prepared = op.content; } } } });
      const closing = expectLanded(fx, run, c1);
      expect(g(fx.repo, "diff-tree", "--no-commit-id", "-r", "--name-status", c1, closing).trim()).toBe(`M\t${rel(fx, target.path)}`);
      expect(g(fx.repo, "show", `${closing}:${rel(fx, target.path)}`)).toBe(prepared);
      expect(JSON.parse(prepared).status).toBe("complete");
      expect(g(fx.repo, "log", "-1", "--format=%s", closing).trim()).toBe(`chore(story): close ${target.display}, landed ${fx.T.slice(0, 8)}..${c1.slice(0, 8)}`);
      expect(localState(fx)).toEqual(before);
    });
  }
});

describe("the final gate (T-576 V and K rows)", () => {
  it("V1: a config changed after C is built holds, with no push", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const config = join(fx.board, ".story", "config.json");
    let before: unknown;
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { hooks: { afterBuild: () => {
        const c = JSON.parse(readFileSync(config, "utf-8")) as Record<string, unknown>;
        writeFileSync(config, `${JSON.stringify({ ...c, recipeOverrides: { ...(c.recipeOverrides as object), maxTicketsPerSession: 7 } }, null, 2)}\n`);
        before = localState(fx);
      } } },
    });
    expectRefused(fx, run, before, "the board's config changed since the close decided; retry");
  });

  it("V1b: a team fence raised after C is built holds with the fence's message", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const config = join(fx.board, ".story", "config.json");
    let before: unknown;
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { hooks: { afterBuild: () => {
        const c = JSON.parse(readFileSync(config, "utf-8")) as Record<string, unknown>;
        writeFileSync(config, `${JSON.stringify({ ...c, team: { enabled: true, minCliVersion: "999.0.0" } }, null, 2)}\n`);
        before = localState(fx);
      } } },
    });
    expectRefused(fx, run, before, /requires storybloq CLI 999\.0\.0/);
  });

  it("V1c: the record edited after C is built holds", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    let before: unknown;
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { hooks: { afterBuild: () => {
        writeFileSync(fx.ticket.path, readFileSync(fx.ticket.path, "utf-8").replace("Land me", "Edited"));
        before = localState(fx);
      } } },
    });
    expectRefused(fx, run, before, `${rel(fx, fx.ticket.path)} has uncommitted changes; commit or discard them, then retry`);
  });

  it("K4: the lock taken from the close before the push holds, with no push", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const lock = join(fx.board, ".story", ".lock");
    const before = localState(fx);
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { hooks: { afterBuild: () => {
        // Another process breaks the lock and takes it.
        renameSync(lock, `${lock}.stolen`);
        mkdirSync(lock);
      } } },
    });
    rmSync(`${lock}.stolen`, { recursive: true, force: true });
    rmSync(lock, { recursive: true, force: true });
    expectRefused(fx, run, before, /^Refusing the write to \S+: the lock it was prepared under was released or no longer owns \.story\/\.lock; prepare it again$/);
  });

  it("K5: the lock lost while the push is in flight reports a possible publication, with no rollback", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const lock = join(fx.board, ".story", ".lock");
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display, close: {},
      intercept: (req) => {
        if (req.args.includes("push")) {
          // Taken just as the push is sent: the push itself still runs.
          renameSync(lock, `${lock}.stolen`);
          mkdirSync(lock);
        }
        return undefined;
      },
    });
    rmSync(`${lock}.stolen`, { recursive: true, force: true });
    rmSync(lock, { recursive: true, force: true });
    expect(run.result.status).toBe("held");
    expect(run.result.held?.step).toBe("push");
    expect(run.result.held?.outcomeUnknown).toBe(true);
    const closing = run.result.closingCommit!;
    expect(run.result.held?.reason).toMatch(new RegExp(`the push may have published ${closing}; verify \\S+ main before anything else$`));
    expect(pushes(run.calls)).toHaveLength(1);
    expect(remoteTip(fx)).toBe(closing);
  });

  it("K3b: the clock past the deadline at the final gate holds, with no push", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    let t = 0;
    const before = localState(fx);
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { now: () => t, hooks: { beforeFinalDeadline: () => { t = CLOSE_PREPUSH_DEADLINE_MS + 1; } } },
    });
    expectRefused(fx, run, before, "close deadline passed before push");
  });

  it("K3c: gitleaks on head..C gets at most the remaining budget, and its stall holds with no push", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const before = localState(fx);
    let closingScanTimeout = -1;
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { prepushDeadlineMs: 4_000 },
      intercept: async (req) => {
        if (req.cmd !== fx.gitleaks || !req.args.some((a) => a.startsWith(`--log-opts=${c1}..`))) return undefined;
        closingScanTimeout = req.timeoutMs;
        await new Promise((r) => setTimeout(r, Math.min(req.timeoutMs, 6_000)));
        return { kind: "failed", reason: "timeout", detail: "stalled" };
      },
    });
    expect(closingScanTimeout).toBeGreaterThan(0);
    expect(closingScanTimeout).toBeLessThanOrEqual(4_000);
    expectRefused(fx, run, before, /^closing commit [0-9a-f]{12}: gitleaks timed out$/);
    expect(gitleaksCalls(fx, run.calls).length).toBeGreaterThan(0);
  }, 30_000);

  it("T1: a remote that moved while the close waited for the lock holds, with no push", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const other = join(fx.base, "racer");
    g(fx.base, "clone", "-q", fx.origin, other);
    let before: unknown;
    let moved = "";
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { hooks: { beforeLock: () => {
        writeFileSync(join(other, "race.txt"), "r\n");
        g(other, "add", "-A");
        g(other, "-c", "user.email=r@example.test", "-c", "user.name=r", "commit", "-q", "-m", "race");
        g(other, "push", "-q", "origin", "HEAD:refs/heads/main");
        moved = g(other, "rev-parse", "HEAD").trim();
        before = localState(fx);
      } } },
    });
    expect(run.result.held?.reason).toMatch(new RegExp(` moved from ${fx.T.slice(0, 8)} to ${moved.slice(0, 8)} since step 1; fetch and retry$`));
    fx.T = moved;
    expectRefused(fx, run, before, /moved from/);
  });
});

describe("no await between the last gate check and the push (T-576 2c fixup)", () => {
  it("F1: the lock taken during the final branch check holds, with no push", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const lock = join(fx.board, ".story", ".lock");
    const before = localState(fx);
    let built = false;
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { hooks: { afterBuild: () => { built = true; } } },
      intercept: (req) => {
        // The final gate's branch check: the second symbolic-ref of the locked phase, after C.
        if (built && gitArgs(req.args)[0] === "symbolic-ref" && existsSync(lock) && !existsSync(`${lock}.stolen`)) {
          renameSync(lock, `${lock}.stolen`);
          mkdirSync(lock);
        }
        return undefined;
      },
    });
    rmSync(`${lock}.stolen`, { recursive: true, force: true });
    rmSync(lock, { recursive: true, force: true });
    expectRefused(fx, run, before, /no longer owns \.story\/\.lock; prepare it again$/);
  });

  it("F2: a beforePush hook that spends the budget holds, with no push", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    let t = 0;
    const before = localState(fx);
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { now: () => t },
      hooks: { beforePush: () => { t = CLOSE_PREPUSH_DEADLINE_MS + 1; } },
    });
    expectRefused(fx, run, before, "close deadline passed before push");
  });

  it("F3: the budget gone between the record check's git calls holds before its next call", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    let t = 0;
    let locked = false;
    let expired = false;
    const after: string[][] = [];
    closeSnapshotSeams.onSpawn = (proc: ChildProcess) => {
      const args = gitArgs(proc.spawnargs.slice(1));
      if (expired) after.push(args);
      if (locked && !expired && args[0] === "ls-tree" && args.includes(rel(fx, fx.ticket.path))) {
        t = CLOSE_PREPUSH_DEADLINE_MS + 1;
        expired = true;
      }
    };
    const before = localState(fx);
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { now: () => t, hooks: { beforeLock: () => { locked = true; } } },
    });
    expectRefused(fx, run, before, "close deadline passed before push");
    expect(expired).toBe(true);
    expect(after).toEqual([]);
  });

  it("F4: the budget gone between the closing scan's git calls holds before its next call", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    let t = 0;
    let closing = "";
    let expired = false;
    const after: string[] = [];
    const before = localState(fx);
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { now: () => t, hooks: { afterPrepare: () => { closing = "pending"; } } },
      intercept: (req) => {
        const args = gitArgs(req.args);
        if (expired) after.push(req.cmd === "git" ? args[0]! : req.cmd);
        // The closing scan's first call: the trailer read of C.
        if (closing !== "" && args[0] === "log" && args.includes("--format=%B") && args.at(-1) !== c1) {
          t = CLOSE_PREPUSH_DEADLINE_MS + 1;
          expired = true;
        }
        return undefined;
      },
    });
    expectRefused(fx, run, before, "close deadline passed before push");
    expect(expired).toBe(true);
    expect(after).toEqual([]);
  });

  it("F5: the remote-tip reread gets at most the remaining budget", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    let locked = false;
    const timeouts: number[] = [];
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { prepushDeadlineMs: 3_000, hooks: { beforeLock: () => { locked = true; } } },
      intercept: (req) => {
        if (locked && gitArgs(req.args)[0] === "ls-remote" && timeouts.length === 0) timeouts.push(req.timeoutMs);
        return undefined;
      },
    });
    expectLanded(fx, run, c1);
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toBeLessThanOrEqual(3_000);
  });
});

describe("other writers during the push (T-576 K1, K2, K6)", () => {
  it("K1: a ticket write during the push fails on the lock and leaves its target byte-identical", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const issueBefore = readFileSync(fx.issue.path, "utf-8");
    let error = "";
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display, close: {},
      hooks: { beforePush: async () => {
        try {
          await handleIssueUpdate(fx.issue.id, { title: "Raced" }, "json", fx.board);
        } catch (err) {
          error = (err as Error).message;
        }
      } },
    });
    expectLanded(fx, run, c1);
    expect(error).toMatch(/lock/i);
    expect(readFileSync(fx.issue.path, "utf-8")).toBe(issueBefore);
  }, 30_000);

  it("K2: the PreCompact hook command during the push: records whether it contends", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const ticketBefore = readFileSync(fx.ticket.path, "utf-8");
    let outcome = "";
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display, close: {},
      hooks: { beforePush: async () => {
        try {
          await handleSessionCompactPrepare({ cwd: fx.board });
          outcome = "succeeded";
        } catch (err) {
          outcome = `failed: ${(err as Error).message}`;
        }
      } },
    });
    expectLanded(fx, run, c1);
    expect(outcome).toBe("succeeded");
    expect(readFileSync(fx.ticket.path, "utf-8")).toBe(ticketBefore);
  }, 30_000);

  it("K6: a 1,500-issue board closes; the pre-push time under the lock is measured", async () => {
    const fx = await fixture();
    const dir = join(fx.board, ".story", "issues");
    for (let i = 0; i < 1_500; i++) {
      const id = `ISS-${String(5000 + i)}`;
      writeFileSync(join(dir, `${id}.json`), `${JSON.stringify({
        id, title: `Generated ${i}`, status: "open", severity: "low", components: [], impact: "x".repeat(200),
        resolution: null, location: [], discoveredDate: "2026-12-01", resolvedDate: null, relatedTickets: [],
      }, null, 2)}\n`);
    }
    g(fx.repo, "add", "-A");
    g(fx.repo, "commit", "-q", "-m", "generated issues");
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    let lockAt = 0;
    let pushAt = 0;
    const run = await runLand(fx, {
      sha: `${fx.T}..${c1}`, item: fx.ticket.display,
      close: { hooks: { beforeLock: () => { lockAt = performance.now(); } } },
      hooks: { beforePush: () => { pushAt = performance.now(); } },
    });
    expectLanded(fx, run, c1);
    console.log(`K6 pre-push time from the lock request to the push: ${Math.round(pushAt - lockAt)} ms`);
    expect(pushAt - lockAt).toBeLessThan(CLOSE_PREPUSH_DEADLINE_MS);
  }, 120_000);
});
