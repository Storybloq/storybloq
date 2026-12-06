/**
 * T-576 part 2d: what a close tells the user after C exists, run verbatim.
 * H rows: the landed text. O rows: the unknown outcome, the fetch refspec, a
 * distinct push URL (refused by land's preflight) and a branch switched before
 * the push.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDirs, isolateGit } from "../mcp/board-git-fixtures.js";
import { defaultRunner, formatLandText, shellWord } from "../../src/core/land.js";
import { commit, fixture, g, network, pushes, remoteTip, runLand, type Fx, type LandRun } from "./land-fixtures.js";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });

const rel = (fx: Fx, abs: string): string => abs.slice(fx.repo.length + 1);

/** The printed command lines, in order. */
function commands(text: string): string[] {
  return text.split("\n").filter((l) => l.startsWith("  git ")).map((l) => l.trim());
}

/** Runs one printed line as a shell would. */
function sh(cwd: string, line: string): { status: number; out: string; stdout: string } {
  const r = spawnSync("/bin/sh", ["-c", line], { cwd, encoding: "utf-8", env: process.env });
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}

function line(text: string, prefix: string): string {
  const found = commands(text).find((l) => l.startsWith(prefix));
  if (!found) throw new Error(`no printed line starts with "${prefix}" in:\n${text}`);
  return found;
}

async function landedClose(fx: Fx): Promise<{ run: LandRun; c1: string; closing: string; text: string }> {
  const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
  const run = await runLand(fx, { sha: `${fx.T}..${c1}`, item: fx.ticket.display, close: {} });
  expect(run.result.status).toBe("landed");
  const closing = run.result.closingCommit!;
  return { run, c1, closing, text: run.result.recovery! };
}

const head = (fx: Fx): string => g(fx.repo, "rev-parse", "HEAD").trim();

describe("the landed text, run verbatim (T-576 H rows)", () => {
  it("H4a: no local change and no new commit: fetch and fast-forward put the branch at C", async () => {
    const fx = await fixture();
    const { c1, closing, text } = await landedClose(fx);
    expect(text.split("\n")[0]).toBe(`Landed and closed ${fx.ticket.display} at ${closing}. Your main is still at ${c1.slice(0, 8)}.`);
    expect(text).toContain(`git fetch ${fx.origin} refs/heads/main`);
    expect(head(fx)).toBe(c1);
    expect(sh(fx.repo, line(text, "git fetch")).status).toBe(0);
    expect(sh(fx.repo, line(text, "git merge --ff-only")).status).toBe(0);
    expect(head(fx)).toBe(closing);
    expect(JSON.parse(readFileSync(fx.ticket.path, "utf-8")).status).toBe("complete");
  });

  it("H4b: an uncommitted record edit is set aside, the branch reaches C, and the edit is not lost", async () => {
    const fx = await fixture();
    const { closing, text } = await landedClose(fx);
    writeFileSync(fx.ticket.path, readFileSync(fx.ticket.path, "utf-8").replace("Land me", "Local edit"));
    expect(sh(fx.repo, line(text, "git stash push --")).status).toBe(0);
    expect(sh(fx.repo, line(text, "git fetch")).status).toBe(0);
    expect(sh(fx.repo, line(text, "git merge --ff-only")).status).toBe(0);
    expect(head(fx)).toBe(closing);
    const pop = sh(fx.repo, line(text, "git stash pop"));
    const inTree = readFileSync(fx.ticket.path, "utf-8").includes("Local edit");
    const inStash = g(fx.repo, "stash", "list").trim() !== "";
    // Either applied (status 0, edit in the worktree) or in conflict (the stash is kept).
    expect(pop.status === 0 ? inTree : inStash || inTree).toBe(true);
    expect(inTree || inStash).toBe(true);
  });

  it("H4c: a new unrelated local commit is rebased onto C, linear", async () => {
    const fx = await fixture();
    const { closing, text } = await landedClose(fx);
    const mine = commit(fx, { "mine.txt": "m\n" }, "mine");
    expect(sh(fx.repo, line(text, "git fetch")).status).toBe(0);
    // The fast-forward refuses here, which is why the text offers the rebase.
    expect(sh(fx.repo, line(text, "git merge --ff-only")).status).not.toBe(0);
    expect(sh(fx.repo, line(text, "git rebase")).status).toBe(0);
    const parents = g(fx.repo, "rev-list", "--parents", "-n", "1", "HEAD").trim().split(" ");
    expect(parents).toHaveLength(2);
    expect(parents[1]).toBe(closing);
    expect(g(fx.repo, "log", "-1", "--format=%s").trim()).toBe("mine");
    expect(mine).not.toBe(head(fx));
  });

  it("H4d: a new local commit editing the record stops the rebase in conflict, and abort restores it", async () => {
    const fx = await fixture();
    const { text } = await landedClose(fx);
    writeFileSync(fx.ticket.path, readFileSync(fx.ticket.path, "utf-8").replace(/"status": "open"/, `"status": "inprogress"`));
    const mine = commit(fx, {}, "edit the record");
    expect(sh(fx.repo, line(text, "git fetch")).status).toBe(0);
    const rebase = sh(fx.repo, line(text, "git rebase"));
    expect(rebase.status).not.toBe(0);
    expect(rebase.out).toMatch(/CONFLICT/);
    expect(sh(fx.repo, "git rebase --abort").status).toBe(0);
    expect(head(fx)).toBe(mine);
  });
});

describe("the unknown outcome, run verbatim (T-576 O1 rows)", () => {
  /** The real push runs; its response is lost. */
  async function lostResponse(fx: Fx): Promise<{ run: LandRun; c1: string; closing: string; text: string }> {
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const run = await runLand(fx, {
      sha: `${fx.T}..${c1}`, item: fx.ticket.display, close: {},
      intercept: async (req) => {
        if (!req.args.includes("push")) return undefined;
        await defaultRunner(req);
        return { kind: "failed", reason: "timeout", detail: "response lost" };
      },
    });
    expect(run.result.status).toBe("held");
    expect(run.result.held?.outcomeUnknown).toBe(true);
    const closing = run.result.closingCommit!;
    expect(run.result.reviewedHead).toBe(c1);
    expect(run.result.remoteUrl).toBe(fx.origin);
    return { run, c1, closing, text: run.result.recovery! };
  }

  const check = (text: string, closing: string) => line(text, `git merge-base --is-ancestor ${closing}`);

  it("O1: an accepted push with a lost response: the check says 0, and a retry holds at fast-forward with no push", async () => {
    const fx = await fixture();
    const { c1, closing, text } = await lostResponse(fx);
    expect(text.split("\n")[0]).toBe(`The push of ${closing} to ${fx.origin} main may have gone through.`);
    expect(remoteTip(fx)).toBe(closing);
    // Branches and files unchanged: main is still at the reviewed head, nothing modified.
    // (A push to the remote's own URL may update its tracking ref; that is not a branch.)
    expect(g(fx.repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads").trim()).toBe(`refs/heads/main ${c1}`);
    expect(g(fx.repo, "status", "--porcelain")).toBe("");
    expect(sh(fx.repo, line(text, "git fetch")).status).toBe(0);
    expect(sh(fx.repo, check(text, closing)).stdout.trim()).toBe("0");
    const retry = await runLand(fx, { sha: `${fx.T}..${c1}`, item: fx.ticket.display, close: {} });
    expect(retry.result.held?.step).toBe("fast-forward");
    expect(pushes(retry.calls)).toHaveLength(0);
  });

  it("U4: a close's unknown outcome prints its own recovery text, not the plain land's verify line (ISS-1504)", async () => {
    const fx = await fixture();
    const { run, text } = await lostResponse(fx);
    const out = formatLandText(run.result);
    expect(out.endsWith(text)).toBe(true);
    expect(out).not.toContain("The push may have landed");
  });

  it("O1b: a competitor's descendant of C: the check still says 0", async () => {
    const fx = await fixture();
    const { closing, text } = await lostResponse(fx);
    const other = join(fx.base, "racer");
    g(fx.base, "clone", "-q", fx.origin, other);
    writeFileSync(join(other, "later.txt"), "l\n");
    g(other, "add", "-A");
    g(other, "-c", "user.email=r@example.test", "-c", "user.name=r", "commit", "-q", "-m", "later");
    g(other, "push", "-q", "origin", "HEAD:refs/heads/main");
    expect(remoteTip(fx)).not.toBe(closing);
    expect(sh(fx.repo, line(text, "git fetch")).status).toBe(0);
    expect(sh(fx.repo, check(text, closing)).stdout.trim()).toBe("0");
  });

  it("O1c: the remote rewound to the base: the check says 1, and a retry close lands a new C", async () => {
    const fx = await fixture();
    const { c1, closing, text } = await lostResponse(fx);
    g(fx.origin, "update-ref", "refs/heads/main", fx.T);
    expect(sh(fx.repo, line(text, "git fetch")).status).toBe(0);
    expect(sh(fx.repo, check(text, closing)).stdout.trim()).toBe("1");
    const retry = await runLand(fx, { sha: `${fx.T}..${c1}`, item: fx.ticket.display, close: {} });
    expect(retry.result.status).toBe("landed");
    const again = retry.result.closingCommit!;
    expect(remoteTip(fx)).toBe(again);
    // The closing commit is deterministic (same parent, tree, message, identity and
    // second-resolution time), so a retry within the same second rebuilds C byte for
    // byte. What holds either way: the new C sits directly on the reviewed head.
    expect(g(fx.origin, "rev-parse", "refs/heads/main^").trim()).toBe(c1);
    expect(g(fx.origin, "rev-list", "--count", `${c1}..refs/heads/main`).trim()).toBe("1");
  });

  it("O1d: a checking clone that lacks C: merge-base exits 128, which the text leaves unknown", async () => {
    const fx = await fixture();
    const { closing, text } = await lostResponse(fx);
    g(fx.origin, "update-ref", "refs/heads/main", fx.T);
    g(fx.origin, "reflog", "expire", "--expire=now", "--all");
    g(fx.origin, "gc", "-q", "--prune=now");
    const fresh = join(fx.base, "fresh");
    g(fx.base, "clone", "-q", fx.origin, fresh);
    expect(sh(fresh, line(text, "git fetch")).status).toBe(0);
    const status = Number(sh(fresh, check(text, closing)).stdout.trim());
    expect(status).toBe(128);
    expect(text).toContain(`Anything else: this checkout cannot tell (for example it lacks ${closing}); the outcome is still unknown.`);
    expect(text).toContain("1: the closing commit is not on the branch now");
  });

  it("O1e: a fetch that fails: the stop line applies", async () => {
    const fx = await fixture();
    const { text } = await lostResponse(fx);
    renameSync(fx.origin, `${fx.origin}.gone`);
    expect(existsSync(fx.origin)).toBe(false);
    expect(sh(fx.repo, line(text, "git fetch")).status).not.toBe(0);
    expect(text).toContain("If that fails, stop: the outcome is still unknown.");
  });
});

describe("the local branch and the push's own outcome (T-576 2d fixup)", () => {
  it("H5: a feature branch landed onto main: the guidance names the feature branch, and running it puts that branch at C", async () => {
    const fx = await fixture();
    g(fx.repo, "checkout", "-q", "-b", "feature");
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const run = await runLand(fx, { sha: `${fx.T}..${c1}`, item: fx.ticket.display, close: {} });
    expect(run.result.status).toBe("landed");
    const closing = run.result.closingCommit!;
    const text = run.result.recovery!;
    expect(text.split("\n")[0]).toBe(`Landed and closed ${fx.ticket.display} at ${closing}. Your feature is still at ${c1.slice(0, 8)}.`);
    expect(text).toContain("in the worktree where feature is checked out:");
    expect(text).toContain(`git fetch ${fx.origin} refs/heads/main`);
    expect(sh(fx.repo, line(text, "git fetch")).status).toBe(0);
    expect(sh(fx.repo, line(text, "git merge --ff-only")).status).toBe(0);
    expect(g(fx.repo, "rev-parse", "refs/heads/feature").trim()).toBe(closing);
    expect(g(fx.repo, "rev-parse", "refs/heads/main").trim()).toBe(fx.T);
  });

  it("O6: C published by another process before this close's push: the text says C is already there", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const run = await runLand(fx, {
      sha: `${fx.T}..${c1}`, item: fx.ticket.display,
      close: { hooks: { afterBuild: (c) => { g(fx.repo, "push", "-q", fx.origin, `${c}:refs/heads/main`); } } },
    });
    const closing = run.result.closingCommit!;
    expect(run.result.held?.step).toBe("push");
    expect(run.result.held?.outcomeUnknown).toBe(false);
    expect(remoteTip(fx)).toBe(closing);
    const text = run.result.recovery!;
    expect(text.split("\n")[0]).toBe(`${closing} is already on ${fx.origin} main: it was published before this close's push. Your main is still at ${c1.slice(0, 8)}.`);
    expect(text).not.toMatch(/not pushed|references it|did not publish/);
    expect(sh(fx.repo, line(text, "git fetch")).status).toBe(0);
    expect(sh(fx.repo, line(text, "git merge --ff-only")).status).toBe(0);
    expect(head(fx)).toBe(closing);
  });

  it("O7: the remote moved between the reread and the push: the lease refuses, and the text says only that this close did not publish C", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const other = join(fx.base, "racer");
    g(fx.base, "clone", "-q", fx.origin, other);
    const run = await runLand(fx, {
      sha: `${fx.T}..${c1}`, item: fx.ticket.display,
      close: { hooks: { afterBuild: () => {
        writeFileSync(join(other, "race.txt"), "r\n");
        g(other, "add", "-A");
        g(other, "-c", "user.email=r@example.test", "-c", "user.name=r", "commit", "-q", "-m", "race");
        g(other, "push", "-q", "origin", "HEAD:refs/heads/main");
      } } },
    });
    const closing = run.result.closingCommit!;
    expect(run.result.held?.step).toBe("push");
    expect(run.result.held?.outcomeUnknown).toBe(false);
    expect(run.result.held?.reason).toMatch(/moved since step 1/);
    expect(pushes(run.calls)).toHaveLength(1);
    expect(remoteTip(fx)).not.toBe(closing);
    expect(run.result.recovery).toBe(`The push of ${closing} to ${fx.origin} main was refused, so this close did not publish it. Your local files and branches are unchanged.`);
  });
});

describe("a hold before the push claims nothing about the remote (T-576 2d fixup Z1)", () => {
  it("O8: C published by another process after it is built, then a final-gate refusal: the text says only that this close did not attempt the push", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const config = join(fx.board, ".story", "config.json");
    const run = await runLand(fx, {
      sha: `${fx.T}..${c1}`, item: fx.ticket.display,
      close: { hooks: { afterBuild: (c) => {
        g(fx.repo, "push", "-q", fx.origin, `${c}:refs/heads/main`);
        const cfg = JSON.parse(readFileSync(config, "utf-8")) as Record<string, unknown>;
        writeFileSync(config, `${JSON.stringify({ ...cfg, recipeOverrides: { ...(cfg.recipeOverrides as object), maxTicketsPerSession: 7 } }, null, 2)}\n`);
      } } },
    });
    const closing = run.result.closingCommit!;
    expect(run.result.held?.step).toBe("close");
    expect(run.result.held?.reason).toBe("the board's config changed since the close decided; retry");
    expect(pushes(run.calls)).toHaveLength(0);
    expect(remoteTip(fx)).toBe(closing);
    const text = run.result.recovery!;
    expect(text).toBe(`The closing commit ${closing} was built, but this close stopped before attempting its push. Your local files and branches are unchanged.`);
    expect(text).not.toMatch(/references|not pushed/);
  });
});

describe("quoting (T-576 2d fixup, the pen's shellWord criteria)", () => {
  it("S1: a single quote, a leading dash and a newline survive the shell as one word each", () => {
    for (const w of ["it's", "-x", "a\nb", "with space", "'", "plain-word_1.2"]) {
      const r = spawnSync("/bin/sh", ["-c", `printf '%s\\0' ${shellWord(w)}`], { encoding: "utf-8" });
      expect(r.stdout, w).toBe(`${w}\0`);
    }
    expect(shellWord("plain-word_1.2")).toBe("plain-word_1.2");
  });

  it("S2: a destination path with a quote, a space and a dash, and a branch with a quote: the printed lines run verbatim", async () => {
    const fx = await fixture();
    const odd = join(fx.base, "it's a -dest.git");
    renameSync(fx.origin, odd);
    g(fx.repo, "config", "remote.origin.url", odd);
    g(odd, "branch", "it's", "main");
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const run = await runLand(fx, { sha: `${fx.T}..${c1}`, item: fx.ticket.display, close: {}, branch: "it's" });
    expect(run.result.status).toBe("landed");
    const closing = run.result.closingCommit!;
    const text = run.result.recovery!;
    expect(line(text, "git fetch")).toBe(`git fetch ${shellWord(odd)} 'refs/heads/it'\\''s'`);
    expect(sh(fx.repo, line(text, "git fetch")).status).toBe(0);
    expect(g(fx.repo, "rev-parse", "FETCH_HEAD").trim()).toBe(closing);
    expect(sh(fx.repo, line(text, "git merge --ff-only")).status).toBe(0);
    expect(head(fx)).toBe(closing);
  });
});

describe("destinations and the branch (T-576 O2, O3, O5)", () => {
  it("O2: a custom fetch refspec: the printed commands still put the branch at C", async () => {
    const fx = await fixture();
    g(fx.repo, "config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/remotes/elsewhere/*");
    const { closing, text } = await landedClose(fx);
    expect(sh(fx.repo, line(text, "git fetch")).status).toBe(0);
    expect(sh(fx.repo, line(text, "git merge --ff-only")).status).toBe(0);
    expect(head(fx)).toBe(closing);
  });

  it("O3: a push URL that differs from the fetch URL is refused at preflight, before any network call", async () => {
    const fx = await fixture();
    const elsewhere = join(fx.base, "elsewhere.git");
    g(fx.base, "init", "-q", "--bare", "-b", "main", elsewhere);
    g(fx.repo, "config", "remote.origin.pushurl", elsewhere);
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const run = await runLand(fx, { sha: `${fx.T}..${c1}`, item: fx.ticket.display, close: {} });
    expect(run.result.held?.step).toBe("preflight");
    expect(run.result.held?.reason).toMatch(/push URL differs from fetch URL/);
    expect(network(run.calls)).toHaveLength(0);
    expect(run.result.closingCommit).toBeUndefined();
  });

  it("O5: the branch switched by another process before the push holds at close, with no push", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const run = await runLand(fx, {
      sha: `${fx.T}..${c1}`, item: fx.ticket.display, close: {},
      // After C is built and scanned, before the final gate.
      hooks: { beforePush: () => { g(fx.repo, "checkout", "-q", "-b", "elsewhere"); } },
    });
    expect(run.result.held?.step).toBe("close");
    expect(run.result.held?.reason).toBe("the checked-out branch changed to elsewhere during the close");
    expect(pushes(run.calls)).toHaveLength(0);
    expect(remoteTip(fx)).toBe(fx.T);
    expect(run.result.recovery).toBe(`The closing commit ${run.result.closingCommit} was built, but this close stopped before attempting its push. Your local files and branches are unchanged.`);
  });
});
