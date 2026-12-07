/**
 * ISS-1433 S1: landing on the owner view, read from the existing git facts.
 * Every git row builds a real repository in a temp folder (no network).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { loadProject } from "../../src/core/project-loader.js";
import { clearAttributionCache } from "../../src/core/git-facts/attribution.js";
import { graphCache } from "../../src/core/git-facts/cache.js";
import { snapshotSeams } from "../../src/core/git-facts/snapshot.js";
import { handleStateRender } from "../../src/cli/commands/state.js";
import { gitBudget, runGitFacts, type GitBudget } from "../../src/core/git-facts/runner.js";
import { LANDING_TEXT, landingBasis, openLandedOrReleased, pathLanding, pathLandingLine, readLanding } from "../../src/core/owner-landing.js";
import { renderOwnerView } from "../../src/core/owner-view.js";
import { makeTicket } from "./test-factories.js";
import { git } from "../helpers/git-fixture.js";

const dirs: string[] = [];
afterEach(async () => {
  snapshotSeams.afterWalk = async () => {};
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

let n = 0;
function commit(cwd: string, subject: string): void {
  n += 1;
  writeFileSync(join(cwd, `src${n}.txt`), `content ${n}\n`);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-q", "-m", subject]);
}

/** A board with umbrella T-001 over T-002 and T-003, committed on main. */
async function board(withOrigin: boolean): Promise<{ root: string; bare?: string }> {
  clearAttributionCache();
  graphCache.clear?.();
  const top = await mkdtemp(join(tmpdir(), "owner-landing-"));
  dirs.push(top);
  const root = join(top, "work");
  mkdirSync(root);
  git(root, ["init", "-q", "-b", "main", "--object-format=sha1"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test"]);
  // With no origin/HEAD the default name comes from init.defaultBranch (or gitState.defaultBranch).
  git(root, ["config", "init.defaultBranch", "main"]);
  await initProject(root, { name: "landing" });
  for (const t of [
    makeTicket({ id: "T-001", title: "Umbrella", phase: null, order: 10 }),
    makeTicket({ id: "T-002", title: "Part a", parentTicket: "T-001", status: "open", phase: null, order: 20 }),
    makeTicket({ id: "T-003", title: "Part b", parentTicket: "T-001", status: "complete", phase: null, order: 30 }),
  ]) writeFileSync(join(root, ".story", "tickets", `${t.id}.json`), JSON.stringify(t, null, 2));
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "board"]);
  if (!withOrigin) return { root };
  const bare = join(top, "origin.git");
  git(top, ["init", "-q", "--bare", "-b", "main", bare]);
  git(root, ["remote", "add", "origin", bare]);
  git(root, ["push", "-q", "origin", "main"]);
  git(root, ["fetch", "-q", "origin"]);
  git(root, ["remote", "set-head", "origin", "main"]);
  return { root, bare };
}
const state = async (root: string) => (await loadProject(root)).state;

describe("ISS-1433 S1: what a path says", () => {
  it("L1/D2: landed and released are counted apart; a tag on an unmerged branch is released without being landed", async () => {
    const { root } = await board(true);
    // The side branch starts before part a, so its tag reaches part b only.
    git(root, ["checkout", "-q", "-b", "side"]);
    commit(root, "T-003 part b on a side branch");
    git(root, ["tag", "-a", "v9.0.0", "-m", "release from the side branch"]);
    git(root, ["checkout", "-q", "main"]);
    commit(root, "T-002 part a on main");
    git(root, ["push", "-q", "origin", "main"]);
    git(root, ["fetch", "-q", "origin"]);
    const read = await readLanding(root, await state(root));
    expect(read).toMatchObject({ state: "ok", basis: "origin/main" });
    const p = pathLanding(read, ["T-002", "T-003"]);
    expect(p).toEqual({ state: "ok", total: 2, landed: 1, released: 1, built: 0, none: 0 });
    expect(pathLandingLine(p, read)).toBe("Landing: 2 of 2 parts landed or released (1 landed on origin/main, 1 released by tag); 0 built on a branch, 0 with no matching commit");
  });

  it("L4/D6: with origin configured but origin/main not fetched, the basis is the local branch and origin is never said to be absent", async () => {
    const { root } = await board(true);
    git(root, ["update-ref", "-d", "refs/remotes/origin/main"]);
    git(root, ["remote", "set-head", "origin", "-d"]);
    commit(root, "T-002 part a");
    const read = await readLanding(root, await state(root));
    expect(read).toMatchObject({ state: "ok", basis: "the local main branch" });
    const line = pathLandingLine(pathLanding(read, ["T-002", "T-003"]), read);
    expect(line).toContain("landed on the local main branch");
    expect(line).not.toMatch(/no origin|without origin/);
  });

  it("D1: an unrelated commit naming an id counts (misattribution) and a generic squash subject does not (a miss); the page says so", async () => {
    const { root } = await board(false);
    commit(root, "docs: handover mentions T-003 in passing");
    commit(root, "Squash merge of the part a branch");
    const read = await readLanding(root, await state(root));
    expect(pathLanding(read, ["T-002", "T-003"])).toMatchObject({ landed: 1, none: 1 });
    const page = renderOwnerView({ state: await state(root), warnings: [], now: new Date(2026, 11, 7), landing: read });
    expect(page.markdown).toContain(LANDING_TEXT.qualification);
    expect(page.markdown).toContain("candidates to review before closing");
    expect(page.markdown).not.toMatch(/cheapest|proven|verified that/i);
  });

  it("L5/D5: one unknown child makes the path unknown, an empty path is its own state, and an unknown read is never 0", async () => {
    const { root } = await board(false);
    commit(root, "T-002 part a");
    const read = await readLanding(root, await state(root));
    expect(pathLanding(read, [])).toEqual({ state: "empty" });
    if (read.state !== "ok") throw new Error("read");
    const oneUnknown = { ...read, view: { ...read.view, stateOf: (id: string) => (id === "T-003" ? { state: "unknown" as const, reason: "git failed" as const } : read.view.stateOf(id)) } };
    expect(pathLanding(oneUnknown, ["T-002", "T-003"])).toEqual({ state: "unknown", reason: "git failed" });
    const unknown = { state: "unknown" as const, reason: "shallow repository", calls: 3 };
    expect(pathLanding(unknown, ["T-002"])).toEqual({ state: "unknown", reason: "shallow repository" });
    expect(openLandedOrReleased(unknown, await state(root))).toEqual({ unknown: "shallow repository" });
    expect(LANDING_TEXT.openCandidates({ unknown: "shallow repository" })).toContain("unknown (shallow repository)");
    // The count function's own guard: a view whose snapshot is unknown never yields a number, whoever built the read.
    const staleView = { ...read, view: { ...read.view, snapshot: { status: "unknown" as const, reason: "git timeout" as const } } };
    expect(openLandedOrReleased(staleView, await state(root))).toEqual({ unknown: "git timeout" });
  });

  it("L3: a shallow clone gives unknown (shallow repository) on every path and in the owner-wide count", async () => {
    const { root } = await board(false);
    commit(root, "T-002 part a");
    commit(root, "T-003 part b");
    const top = dirs[dirs.length - 1] as string;
    const shallow = join(top, "shallow");
    git(top, ["clone", "-q", "--depth", "1", `file://${root}`, shallow]);
    const s = await state(shallow);
    const read = await readLanding(shallow, s);
    expect(read).toMatchObject({ state: "unknown", reason: "shallow repository" });
    const page = renderOwnerView({ state: s, warnings: [], now: new Date(2026, 11, 7), landing: read });
    expect(page.markdown).toContain("Landing: unknown (shallow repository)");
    expect(page.markdown).toContain("candidates to review before closing): unknown (shallow repository)");
  });

  it("L6: no declared default branch gives unknown (missing default)", async () => {
    const { root } = await board(false);
    git(root, ["config", "--unset", "init.defaultBranch"]);
    commit(root, "T-002 part a");
    expect(await readLanding(root, await state(root))).toMatchObject({ state: "unknown", reason: "missing default" });
  });

  it("L7: with landing present the page still carries no item id (the ref-leak invariant holds)", async () => {
    const { root } = await board(false);
    commit(root, "T-002 part a");
    const s = await state(root);
    const page = renderOwnerView({ state: s, warnings: [], now: new Date(2026, 11, 7), landing: await readLanding(root, s) });
    expect(page.markdown).toContain("Landing: 1 of 2 parts landed or released (1 landed on the local main branch, 0 released by tag)");
    expect(page.markdown).not.toMatch(/\b(?:T|ISS)-\d+\b/);
    expect(JSON.stringify(page.json)).not.toMatch(/\b(?:T|ISS)-\d+\b/);
  });

  it("L10: the owner-wide count is the open items with a landed or released commit", async () => {
    const { root } = await board(false);
    commit(root, "T-002 part a");
    const s = await state(root);
    const read = await readLanding(root, s);
    expect(openLandedOrReleased(read, s)).toBe(1);
  });
});

describe("ISS-1433 S1: failure isolation and budget (D3, D4)", () => {
  it.each([
    ["a rejected read", async () => { throw new Error("boom"); }, "git facts failed"],
    ["an invalid configured pattern", async () => { throw new Error("gitState.subjectPattern: the pattern does not compile (x)."); }, "configured pattern rejected"],
  ])("%s gives unknown with a safe reason, never the error text", async (_n, read, reason) => {
    const { root } = await board(false);
    const r = await readLanding(root, await state(root), { read: read as never });
    expect(r).toEqual({ state: "unknown", reason, calls: 0 });
  });

  it("not a repository and a missing git executable give unknown, and state render still writes both forms", async () => {
    const top = await mkdtemp(join(tmpdir(), "owner-landing-nogit-"));
    dirs.push(top);
    await initProject(top, { name: "nogit" });
    const md = await handleStateRender(top, "owner", "md", new Date(2026, 11, 7));
    expect(md.exitCode).toBe(0);
    expect(md.output).toContain("Open items with a landed or released commit (candidates to review before closing): unknown (not a git repository)");
    const json = JSON.parse((await handleStateRender(top, "owner", "json", new Date(2026, 11, 7))).output);
    expect(json.landing).toMatchObject({ basis: null, unknown: "not a git repository" });
    const saved = process.env.PATH;
    process.env.PATH = "/nonexistent";
    try {
      const r = await readLanding(top, (await loadProject(top)).state);
      expect(r.state).toBe("unknown");
    } finally {
      process.env.PATH = saved;
    }
  });

  it("a budget spent before the walk gives unknown \"time budget\" and spawns nothing further; the page renders", async () => {
    const { root } = await board(false);
    commit(root, "T-002 part a");
    const r = await readLanding(root, await state(root), { budgetMs: 0 });
    expect(r).toEqual({ state: "unknown", reason: "time budget", calls: 0 });
    const page = renderOwnerView({ state: await state(root), warnings: [], now: new Date(2026, 11, 7), landing: r });
    expect(page.markdown).toContain("Landing: unknown (time budget)");
  });

  it("a budget that runs out during the read reports time budget, not the reason the snapshot inferred", async () => {
    const { root } = await board(false);
    commit(root, "T-002 part a");
    snapshotSeams.afterWalk = () => new Promise((r) => setTimeout(r, 400));
    const r = await readLanding(root, await state(root), { budgetMs: 200 });
    expect(r).toMatchObject({ state: "unknown", reason: "time budget" });
  });

  it("measured git invocations: origin present, local fallback, and a refs retry; never per path", async () => {
    const withOrigin = await board(true);
    commit(withOrigin.root, "T-002 part a");
    const a = await readLanding(withOrigin.root, await state(withOrigin.root));
    const local = await board(false);
    commit(local.root, "T-002 part a");
    const b = await readLanding(local.root, await state(local.root));
    const retry = await board(false);
    commit(retry.root, "T-002 part a");
    let moved = false;
    snapshotSeams.afterWalk = async () => { if (!moved) { moved = true; commit(retry.root, "T-003 moves main mid-read"); } };
    const c = await readLanding(retry.root, await state(retry.root));
    const counts = { origin: a.calls, local: b.calls, retry: c.calls };
    // Recorded in the commit-word; pinned so a change in the call pattern is seen.
    expect(counts).toEqual({ origin: 12, local: 16, retry: 32 });
    expect(c.calls).toBeGreaterThan(b.calls);
    // No per-path I/O: pathLanding over many paths spends no git.
    if (b.state === "ok") {
      for (let i = 0; i < 50; i++) pathLanding(b, ["T-002", "T-003"]);
    }
    const again = await readLanding(local.root, await state(local.root));
    expect(again.calls).toBe(b.calls);
  });
});

describe("ISS-1433 S1 E1: the budget lives in the async context of the shared runner", () => {
  const sh = (script: string) => runGitFacts({ cwd: tmpdir(), args: ["-c", script], command: "/bin/sh" });
  const budget = (ms: number): GitBudget => ({ deadlineAt: Date.now() + ms, calls: 0, exceeded: false });

  it("two overlapping contexts and an unbudgeted caller run concurrently with independent counts and outcomes", async () => {
    const a = budget(10_000);
    const spent = budget(0);
    const runA = gitBudget.run(a, async () => {
      const out: string[] = [];
      for (let i = 0; i < 3; i++) {
        const r = await sh("sleep 0.05; echo a");
        out.push(r.kind === "ok" ? r.stdout.toString().trim() : r.reason);
      }
      return out;
    });
    const runSpent = gitBudget.run(spent, async () => {
      const out: string[] = [];
      for (let i = 0; i < 2; i++) {
        await new Promise((r) => setTimeout(r, 30));
        const r = await sh("echo spent");
        out.push(r.kind === "ok" ? "ok" : r.detail);
      }
      return out;
    });
    const runFree = (async () => {
      const out: string[] = [];
      for (let i = 0; i < 3; i++) {
        await new Promise((r) => setTimeout(r, 20));
        const r = await sh("echo free");
        out.push(r.kind === "ok" ? r.stdout.toString().trim() : r.reason);
      }
      return out;
    })();
    const [outA, outSpent, outFree] = await Promise.all([runA, runSpent, runFree]);
    expect(outA).toEqual(["a", "a", "a"]);
    expect(a).toMatchObject({ calls: 3, exceeded: false });
    expect(outSpent).toEqual(["time budget", "time budget"]);
    expect(spent).toMatchObject({ calls: 0, exceeded: true });
    // No budget leaks to the unbudgeted caller: every call ran and none was counted anywhere.
    expect(outFree).toEqual(["free", "free", "free"]);
    expect(gitBudget.getStore()).toBeUndefined();
  });

  it("a subprocess that outlives the remaining budget is cut to the time left, and no later command is spawned", async () => {
    const b = budget(300);
    const started = Date.now();
    const [first, second] = await gitBudget.run(b, async () => {
      const r1 = await sh("exec sleep 5");
      const r2 = await sh("echo never");
      return [r1, r2] as const;
    });
    const elapsed = Date.now() - started;
    expect(first).toMatchObject({ kind: "failed", reason: "timeout" });
    expect(elapsed).toBeLessThan(2_500);
    expect(second).toEqual({ kind: "failed", reason: "timeout", detail: "time budget" });
    expect(b).toMatchObject({ calls: 1, exceeded: true });
  });
});

describe("basis wording (D6)", () => {
  it("names the ref used", () => {
    expect(landingBasis("refs/remotes/origin/main")).toBe("origin/main");
    expect(landingBasis("refs/heads/trunk")).toBe("the local trunk branch");
  });
});
