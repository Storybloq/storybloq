/**
 * ISS-1488 commit 3 (plan A v4): `land <base>..<head>` lands a linear range
 * with the push still leased on the observed tip. Each row names the mutant
 * it kills in the plan. Attempts are counted with the fixture's own
 * `pushes(calls)`; server-side receives with a pre-receive log whose length is
 * read after any competitor action, so a row asserts the delta from there.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDirs, isolateGit } from "../mcp/board-git-fixtures.js";
import { CLOCK, GIT_BIN_DIR, commit, fixture, g, landingsOf, otherClone, pushes, remoteTip, runLand, sub, type Fx } from "./land-fixtures.js";
import { runLand as runLandCore } from "../../src/core/land-run.js";
import { landEnv } from "../../src/core/land.js";
import { writeLandingReceipt } from "../../src/cli/commands/land.js";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });

const rev = (cwd: string, ref: string) => g(cwd, "rev-parse", ref).trim();

/** One line per receive on the bare origin, logged outside it; the hook accepts. */
function receiveLog(fx: Fx): () => number {
  const log = join(fx.base, "receives.log");
  writeFileSync(join(fx.origin, "hooks", "pre-receive"), `#!/bin/sh\necho receive >> "${log}"\nexit 0\n`);
  chmodSync(join(fx.origin, "hooks", "pre-receive"), 0o755);
  return () => (existsSync(log) ? readFileSync(log, "utf-8").split("\n").filter(Boolean).length : 0);
}

/** Three linear commits on the fixture's tip T. */
function three(fx: Fx, files: [Record<string, string | null>, Record<string, string | null>, Record<string, string | null>] = [{ "c1.txt": "1\n" }, { "c2.txt": "2\n" }, { "c3.txt": "3\n" }], messages = ["c1", "c2", "c3"]): [string, string, string] {
  return [commit(fx, files[0], messages[0]), commit(fx, files[1], messages[1]), commit(fx, files[2], messages[2])];
}

describe("range landing (ISS-1488 commit 3)", () => {
  it("G1: a linear three-commit range lands; the receipt records sha = head and priorTip = base", async () => {
    const fx = await fixture();
    const receives = receiveLog(fx);
    const [, , c3] = three(fx);
    const run = await runLand(fx, { sha: `${fx.T}..${c3}`, item: fx.ticket.display });
    expect(run.result.status).toBe("landed");
    expect(run.exit).toBe(0);
    expect(remoteTip(fx)).toBe(c3);
    expect(pushes(run.calls)).toHaveLength(1);
    expect(receives()).toBe(1);
    const landings = landingsOf(fx.ticket.path) as { sha: string; priorTip: string; remote: string; branch: string }[];
    expect(landings).toHaveLength(1);
    expect(landings[0]).toMatchObject({ sha: c3, priorTip: fx.T, remote: "origin", branch: "main" });
  }, 30_000);

  it("G2: a merge in the range is held at fast-forward, naming the merge, with zero attempts", async () => {
    const fx = await fixture();
    commit(fx, { "c1.txt": "1\n" }, "c1");
    g(fx.repo, "checkout", "-q", "-b", "side", fx.T);
    commit(fx, { "s.txt": "s\n" }, "side");
    g(fx.repo, "checkout", "-q", "main");
    g(fx.repo, "merge", "-q", "--no-ff", "-m", "merge", "side");
    const merge = rev(fx.repo, "HEAD");
    const c3 = commit(fx, { "c3.txt": "3\n" }, "c3");
    const run = await runLand(fx, { sha: `${fx.T}..${c3}` });
    expect(run.result.held?.step).toBe("fast-forward");
    expect(run.result.held?.reason).toBe(`${merge} in range ${fx.T}..${c3} has 2 parents; land a linear range`);
    expect(pushes(run.calls)).toHaveLength(0);
    expect(remoteTip(fx)).toBe(fx.T);
  }, 30_000);

  it("G3: a base that is not the remote tip is held at fast-forward with zero attempts", async () => {
    const fx = await fixture();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    g(fx.repo, "push", "-q", "origin", "HEAD:main");
    const c2 = commit(fx, { "c2.txt": "2\n" }, "c2");
    const run = await runLand(fx, { sha: `${fx.T}..${c2}` });
    expect(run.result.held?.step).toBe("fast-forward");
    expect(run.result.held?.reason).toContain(`range base ${fx.T} is not`);
    expect(pushes(run.calls)).toHaveLength(0);
    expect(remoteTip(fx)).toBe(c1);
  }, 30_000);

  it("G3b: a base at the remote tip that is not an ancestor of head is held with zero attempts", async () => {
    const fx = await fixture();
    const x = commit(fx, { "x.txt": "x\n" }, "x");
    g(fx.repo, "push", "-q", "origin", "HEAD:main");
    g(fx.repo, "checkout", "-q", "-b", "side", fx.T);
    const y = commit(fx, { "y.txt": "y\n" }, "y");
    const run = await runLand(fx, { sha: `${x}..${y}` });
    expect(run.result.held?.step).toBe("fast-forward");
    expect(run.result.held?.reason).toBe(`range base ${x} is not an ancestor of ${y}`);
    expect(pushes(run.calls)).toHaveLength(0);
    expect(remoteTip(fx)).toBe(x);
  }, 30_000);

  it("G3c: an empty range is refused at preflight by name with zero attempts", async () => {
    const fx = await fixture();
    const run = await runLand(fx, { sha: `${fx.T}..${fx.T}` });
    expect(run.result.held?.step).toBe("preflight");
    expect(run.result.held?.reason).toBe(`empty range ${fx.T}..${fx.T}: base and head are the same commit`);
    expect(pushes(run.calls)).toHaveLength(0);
  }, 30_000);

  it("G4: a bad trailer on the middle commit only is held at trailers, naming that commit", async () => {
    const fx = await fixture();
    const [, c2, c3] = three(fx, undefined, ["c1", "c2\n\nSigned-by: robot", "c3"]);
    const run = await runLand(fx, { sha: `${fx.T}..${c3}`, trailerPatterns: ["^Signed-by:"] });
    expect(run.result.held?.step).toBe("trailers");
    expect(run.result.held?.reason).toBe(`${c2.slice(0, 12)} carries "Signed-by: robot"`);
    expect(pushes(run.calls)).toHaveLength(0);
  }, 30_000);

  it("G5: a hygiene hit added in commit 2 and removed in commit 3 is held at hygiene, naming commit 2", async () => {
    const fx = await fixture();
    const [, c2, c3] = three(fx, [{ "c1.txt": "1\n" }, { "leak.txt": "HYGMARK here\n" }, { "leak.txt": null }]);
    // The net range diff is clean: only a per-commit scan sees the line.
    expect(g(fx.repo, "diff", fx.T, c3).includes("HYGMARK")).toBe(false);
    const run = await runLand(fx, { sha: `${fx.T}..${c3}`, hygienePatterns: ["mark=HYGMARK"] });
    expect(run.result.held?.step).toBe("hygiene");
    expect(run.result.held?.reason.startsWith(`${c2.slice(0, 12)}: `)).toBe(true);
    expect(pushes(run.calls)).toHaveLength(0);
  }, 30_000);

  it("G6: a secret added in commit 1 and removed in commit 2 is held at secrets", async () => {
    const fx = await fixture();
    // A scanner that reads each commit's own patch in the --log-opts range, like gitleaks git mode.
    const scanner = join(fx.fake, "gitleaks-scan");
    writeFileSync(scanner, [
      "#!/bin/sh",
      'if [ "$1" = git ] && [ "$2" = --help ]; then exit 0; fi',
      'for a in "$@"; do case "$a" in --log-opts=*) range="${a#--log-opts=}";; esac; done',
      'eval "repo=\\${$#}"',
      `if "${GIT_BIN_DIR}/git" -C "$repo" log -p $range | grep -q '^+.*SECRETMARK'; then echo "RuleID: test-secret"; exit 1; fi`,
      "exit 0",
      "",
    ].join("\n"));
    chmodSync(scanner, 0o755);
    const [, , c3] = three(fx, [{ "k.txt": "SECRETMARK\n" }, { "k.txt": null }, { "c3.txt": "3\n" }]);
    const run = await runLand(fx, { sha: `${fx.T}..${c3}`, gitleaksPath: scanner });
    expect(run.result.held?.step).toBe("secrets");
    expect(run.result.held?.reason).toBe("secrets found (rules: test-secret)");
    expect(pushes(run.calls)).toHaveLength(0);
  }, 30_000);

  it("R1: a competitor pushing our intermediate commit fails the lease; the hold names the new tip", async () => {
    const fx = await fixture();
    const receives = receiveLog(fx);
    const [, c2, c3] = three(fx);
    let after = -1;
    const run = await runLand(fx, {
      sha: `${fx.T}..${c3}`,
      item: fx.ticket.display,
      hooks: { beforePush: () => { g(fx.repo, "push", "-q", "origin", `${c2}:refs/heads/main`); after = receives(); } },
    });
    expect(run.result.held?.step).toBe("push");
    expect(run.result.held?.reason).toBe(`${fx.origin} main moved since step 1; the remote moved from ${fx.T} to ${c2}; fetch and retry`);
    expect(run.result.held?.outcomeUnknown).toBe(false);
    expect(pushes(run.calls)).toHaveLength(1);
    expect(receives() - after).toBe(0);
    expect(remoteTip(fx)).toBe(c2);
    expect(landingsOf(fx.ticket.path)).toBeUndefined();
  }, 30_000);

  it("R1 (read failing): the hold says the new tip could not be read and never guesses one", async () => {
    const fx = await fixture();
    const [, c2, c3] = three(fx);
    const run = await runLand(fx, {
      sha: `${fx.T}..${c3}`,
      hooks: { beforePush: () => { g(fx.repo, "push", "-q", "origin", `${c2}:refs/heads/main`); } },
      intercept: (req, calls) =>
        req.args.includes("ls-remote") && pushes(calls).length === 1 ? { kind: "failed", reason: "spawn", detail: "read refused" } : undefined,
    });
    expect(run.result.held?.reason).toBe(`${fx.origin} main moved since step 1; the remote moved from ${fx.T}; its new tip could not be read`);
    expect(run.result.held?.reason).not.toContain(c2);
    expect(run.calls.filter((c) => sub(c) === "ls-remote")).toHaveLength(2);
  }, 30_000);

  it("R2: a competitor's divergent commit on base fails the push; its tip stays", async () => {
    const fx = await fixture();
    const [, , c3] = three(fx);
    const other = otherClone(fx);
    let divergent = "";
    const run = await runLand(fx, {
      sha: `${fx.T}..${c3}`,
      hooks: {
        beforePush: () => {
          writeFileSync(join(other, "d.txt"), "d\n");
          g(other, "add", "-A");
          g(other, "-c", "user.email=o@o", "-c", "user.name=o", "commit", "-q", "-m", "divergent");
          g(other, "push", "-q", "origin", "HEAD:main");
          divergent = rev(other, "HEAD");
        },
      },
    });
    expect(run.result.held?.step).toBe("push");
    expect(run.result.held?.reason).toBe(`${fx.origin} main moved since step 1; the remote moved from ${fx.T} to ${divergent}; fetch and retry`);
    expect(pushes(run.calls)).toHaveLength(1);
    expect(remoteTip(fx)).toBe(divergent);
  }, 30_000);

  it("R3: a competitor pushing our head is up to date at push: one attempt, held as H5b, no receipt", async () => {
    const fx = await fixture();
    const receives = receiveLog(fx);
    const [, , c3] = three(fx);
    let after = -1;
    const run = await runLand(fx, {
      sha: `${fx.T}..${c3}`,
      item: fx.ticket.display,
      hooks: { beforePush: () => { g(fx.repo, "push", "-q", "origin", `${c3}:refs/heads/main`); after = receives(); } },
    });
    expect(run.result.held?.step).toBe("push");
    expect(run.result.held?.reason).toBe(`already on ${fx.origin} main when pushed`);
    expect(pushes(run.calls)).toHaveLength(1);
    expect(receives() - after).toBe(0);
    expect(landingsOf(fx.ticket.path)).toBeUndefined();
  }, 30_000);

  it("G8: readiness is judged on base..head, the reviewed head, not head^", async () => {
    const fx = await fixture();
    // Git facts need the default branch; only the head commit names the item.
    commit(fx, { "c1.txt": "1\n" }, "c1");
    commit(fx, { "c2.txt": "2\n" }, "c2");
    const c3 = commit(fx, { "c3.txt": "3\n" }, `${fx.ticket.display} the code`);
    g(fx.repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const run = await runLandCore({
      sha: `${fx.T}..${c3}`, repo: fx.repo, remote: "origin", branch: "main", boardRoot: fx.board,
      secretsScan: true, gitleaksPath: fx.gitleaks, baseEnv: fx.env, clock: () => CLOCK,
    }, { tool: "land", gitEnv: landEnv(fx.env), writeReceipt: writeLandingReceipt });
    expect(run.result.status).toBe("landed");
    expect(run.readiness.line).toContain(fx.ticket.display);
    expect(run.readiness.line).not.toContain("no items attributed");
  }, 30_000);

  it("G9: a team fence that refuses the receipt after a verified push: landed, receipt failed with its reason, record unchanged", async () => {
    const fx = await fixture();
    const [, , c3] = three(fx);
    const ticket = readFileSync(fx.ticket.path, "utf-8");
    const configPath = join(fx.board, ".story", "config.json");
    const run = await runLand(fx, {
      sha: `${fx.T}..${c3}`,
      item: fx.ticket.display,
      hooks: {
        afterVerify: () => {
          const config = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>;
          writeFileSync(configPath, JSON.stringify({ ...config, team: { enabled: true, minCliVersion: "999.0.0" } }, null, 2));
        },
      },
    });
    expect(run.result.status).toBe("landed");
    expect(run.exit).toBe(3);
    expect(run.result.receipt.status).toBe("failed");
    expect((run.result.receipt as { error: string }).error).toContain("requires storybloq CLI 999.0.0");
    expect(readFileSync(fx.ticket.path, "utf-8")).toBe(ticket);
    expect(remoteTip(fx)).toBe(c3);
  }, 30_000);

  it("F1: ledger JSON broken in commit 2 and repaired in commit 3 is held at hygiene, naming commit 2", async () => {
    const fx = await fixture();
    const [, c2, c3] = three(fx, [{ "c1.txt": "1\n" }, { ".story/extra.json": "{bad\n" }, { ".story/extra.json": "{}\n" }]);
    const run = await runLand(fx, { sha: `${fx.T}..${c3}`, item: fx.ticket.display });
    expect(run.result.held?.step).toBe("hygiene");
    expect(run.result.held?.reason.startsWith(`${c2.slice(0, 12)}: .story/extra.json is not valid JSON`)).toBe(true);
    expect(pushes(run.calls)).toHaveLength(0);
    expect(landingsOf(fx.ticket.path)).toBeUndefined();
    expect(remoteTip(fx)).toBe(fx.T);
  }, 30_000);

  it("F1: a ledger symlink added in commit 2 and removed in commit 3 is held at hygiene, naming commit 2", async () => {
    const fx = await fixture();
    commit(fx, { "c1.txt": "1\n" }, "c1");
    const link = join(fx.repo, ".story", "link.json");
    symlinkSync("../c1.txt", link);
    const c2 = commit(fx, {}, "c2");
    unlinkSync(link);
    const c3 = commit(fx, { "c3.txt": "3\n" }, "c3");
    const run = await runLand(fx, { sha: `${fx.T}..${c3}`, item: fx.ticket.display });
    expect(run.result.held?.step).toBe("hygiene");
    expect(run.result.held?.reason).toBe(`${c2.slice(0, 12)}: .story/link.json is not a regular file`);
    expect(pushes(run.calls)).toHaveLength(0);
    expect(landingsOf(fx.ticket.path)).toBeUndefined();
    expect(remoteTip(fx)).toBe(fx.T);
  }, 30_000);
});
