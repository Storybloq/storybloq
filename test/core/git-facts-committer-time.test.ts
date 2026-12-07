/**
 * ISS-1434 (delta section 2, Y4): the graph read carries each commit's
 * committer time. Real repositories in temp folders; committer times are set
 * through GIT_COMMITTER_DATE so the expected epoch seconds are known.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

import { takeGitSnapshot, type GitSnapshot } from "../../src/core/git-facts/snapshot.js";
import { GraphCache, graphKey, type GraphKeyParts } from "../../src/core/git-facts/cache.js";
import { GraphIndex } from "../../src/core/git-facts/graph-index.js";
import { git } from "../helpers/git-fixture.js";

let n = 0;
function commit(cwd: string, subject: string, epoch: number, extra: string[] = []): string {
  n += 1;
  writeFileSync(join(cwd, `f${n}.txt`), `content ${n}\n`);
  git(cwd, ["add", "-A"]);
  const date = `@${epoch} +0530`;
  git(cwd, ["commit", "-q", "--allow-empty-message", "-m", subject, ...extra], { env: { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: "@1000000000 +0000" } });
  return git(cwd, ["rev-parse", "HEAD"]);
}
function ok(s: GitSnapshot): Extract<GitSnapshot, { status: "ok" }> {
  if (s.status !== "ok") throw new Error(`snapshot not ok: ${s.reason}`);
  return s;
}

describe("committer time in the graph (ISS-1434, Y4)", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "gitfacts-ct-"));
    git(root, ["init", "-q", "-b", "main", "--object-format=sha1"]);
    git(root, ["config", "user.email", "test@example.com"]);
    git(root, ["config", "user.name", "Test"]);
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("Y4a: several records parse at a four-field stride: parents, committer time and subject stay aligned, a merge and an empty subject included", async () => {
    const a = commit(root, "T-001 first", 1_700_000_000);
    git(root, ["checkout", "-q", "-b", "side"]);
    const b = commit(root, "", 1_700_000_100);
    git(root, ["checkout", "-q", "main"]);
    const c = commit(root, "T-003 main", 1_700_000_200);
    git(root, ["merge", "-q", "--no-ff", "-m", "T-004 merge", "side"], { env: { GIT_COMMITTER_DATE: "@1700000300 -0800", GIT_AUTHOR_DATE: "@1000000000 +0000" } });
    const m = git(root, ["rev-parse", "HEAD"]);
    const graph = ok(await takeGitSnapshot(root, { defaultBranch: "main", noCache: true })).graph;
    expect([a, b, c, m].map((s) => graph.committedAt(s))).toEqual([1_700_000_000, 1_700_000_100, 1_700_000_200, 1_700_000_300]);
    expect([a, b, c, m].map((s) => graph.subjects.get(s))).toEqual(["T-001 first", "", "T-003 main", "T-004 merge"]);
    expect(graph.parentNums[graph.num.get(m)!]!.length).toBe(2);
    expect(graph.parentNums[graph.num.get(a)!]!.length).toBe(0);
  });

  it("Y4b: the committer time is epoch seconds whatever the committer's offset, and matches git's own %ct", async () => {
    const a = commit(root, "x", 1_765_000_000);
    git(root, ["checkout", "-q", "-b", "feature"]);
    const off = commit(root, "not landed", 1_765_000_500);
    git(root, ["checkout", "-q", "main"]);
    const graph = ok(await takeGitSnapshot(root, { defaultBranch: "main", noCache: true })).graph;
    expect(graph.committedAt(a)).toBe(1_765_000_000);
    expect(graph.committedAt(a)).toBe(Number(git(root, ["log", "-1", "--format=%ct", a])));
    expect(graph.committedAt("0".repeat(40))).toBeUndefined();
    // Only commits reachable from the default target are landed; a branch commit is not.
    expect(graph.committedAt(off)).toBe(1_765_000_500);
    expect(graph.landedCommits()).toEqual([{ sha: a, committedAt: 1_765_000_000 }]);
  });

  it("Y4c: maxGraph commits read ok with every time; maxGraph + 1 is over the limit", async () => {
    const shas = [0, 1, 2].map((i) => commit(root, `c${i}`, 1_700_000_000 + i));
    const graph = ok(await takeGitSnapshot(root, { defaultBranch: "main", maxGraphCommits: 3, noCache: true })).graph;
    expect(shas.map((s) => graph.committedAt(s))).toEqual([1_700_000_000, 1_700_000_001, 1_700_000_002]);
    commit(root, "c3", 1_700_000_003);
    expect(await takeGitSnapshot(root, { defaultBranch: "main", maxGraphCommits: 3, noCache: true })).toMatchObject({ status: "unknown", reason: "graph over limit" });
  });

  it("Y4d: the cache key carries the schema, so a key built the old way never finds a new entry", () => {
    const parts: GraphKeyParts = { repo: "r", shallow: "0", head: "h", refs: ["refs/heads/main=abc"], peeled: [], defaultTarget: "origin/main", config: "c" };
    const oldKey = (() => {
      const h = createHash("sha256");
      for (const part of [parts.repo, parts.shallow, parts.head, ...parts.refs, "\u0001", ...parts.peeled, "\u0001", parts.defaultTarget, parts.config]) { h.update(part); h.update("\0"); }
      return h.digest("hex");
    })();
    expect(graphKey(parts)).not.toBe(oldKey);
    const cache = new GraphCache();
    cache.set({ key: graphKey(parts), graph: new GraphIndex(new Map(), new Map(), new Set(), { fromDefault: [], fromRelease: [], fromBranch: [] }) });
    expect(cache.get(oldKey)).toBeUndefined();
    expect(cache.get(graphKey(parts))).toBeDefined();
  });

  it("Y4e: the byte estimate counts the timestamp table, so the cache evicts on it", () => {
    const parents = new Map<string, string[]>();
    const committed = new Map<string, number>();
    for (let i = 0; i < 1000; i++) { parents.set(`s${i}`, []); committed.set(`s${i}`, 1_700_000_000 + i); }
    const tips = { fromDefault: [], fromRelease: [], fromBranch: [] };
    const g = new GraphIndex(parents, new Map(), new Set(), tips, committed);
    // Per commit: 71 bytes of id tables, a 16-byte empty parent list, and the 8-byte timestamp slot.
    expect(g.byteEstimate()).toBe(1000 * (71 + 16 + 8));
    const tight = new GraphCache(10, 1000 * (71 + 16 + 8) - 1);
    tight.set({ key: "k", graph: g });
    expect(tight.has("k")).toBe(false);
    const fits = new GraphCache(10, 1000 * (71 + 16 + 8));
    fits.set({ key: "k", graph: g });
    expect(fits.has("k")).toBe(true);
  });
});
