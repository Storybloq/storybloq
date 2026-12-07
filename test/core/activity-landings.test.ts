/**
 * ISS-1434 commit C2: the watch view's landings, receipts first (delta
 * section 3, rows L1 to L4; the pen's rulings Y1 to Y3).
 */
import { describe, expect, it } from "vitest";
import { parseActivityWindow } from "../../src/core/activity.js";
import { collectLandings, repoIdentity, type GraphLandingSource, type ReceiptInput } from "../../src/core/activity-landings.js";

const W = parseActivityWindow("2026-12-06T00:00:00Z", "2026-12-07T00:00:00Z", new Date("2026-12-07T12:00:00Z"));
const URL_A = "git@github.com:Storybloq/workspace.git";
const URL_B = "https://github.com/Other/repo.git";
const sha = (c: string) => c.repeat(40);
const PUSHED = [{ step: "push", outcome: "passed" }, { step: "verify", outcome: "passed" }];
const CLOSE = [{ step: "preflight", outcome: "passed" }, { step: "secrets", outcome: "passed" }];
const receipt = (item: string, s: string, landedAt: string, o: { url?: string; steps?: unknown[] } = {}): ReceiptInput => ({
  itemRef: `b1:${item}`, displayId: item.toUpperCase(), node: "this",
  entry: { sha: s, remote: "origin", remoteUrl: o.url ?? URL_A, branch: "main", priorTip: sha("0"), landedAt, steps: o.steps ?? PUSHED },
});
const graph = (commits: { sha: string; committedAt?: number; subject?: string }[], url = URL_A): GraphLandingSource =>
  ({ status: "ok", remote: "origin", branch: "main", remoteUrl: url, commits, itemsFor: (s) => (s.startsWith("T-9") ? [{ ref: "b1:t-9", displayId: "T-9" }] : []) });
const ct = (iso: string) => Date.parse(iso) / 1000;

describe("repository identity", () => {
  it("I1: the scp, ssh and https forms of one remote are one identity; a different repository is not", () => {
    const forms = ["git@github.com:Storybloq/workspace.git", "ssh://git@GitHub.com/Storybloq/workspace.git", "https://user:tok@github.com/Storybloq/workspace", "https://github.com:443/Storybloq/workspace.git/"];
    expect(new Set(forms.map(repoIdentity))).toEqual(new Set(["github.com/Storybloq/workspace"]));
    expect(repoIdentity(URL_B)).toBe("github.com/Other/repo");
    expect(repoIdentity("/srv/git/local.git")).toBe("/srv/git/local");
  });
});

describe("receipts first (delta 3, Y1 to Y3)", () => {
  it("L1: a receipt in the window is listed with its landedAt, and the same sha in the graph is not listed again", () => {
    const r = collectLandings("this", [receipt("t-1", sha("a"), "2026-12-06T10:00:00Z")], graph([{ sha: sha("a"), committedAt: ct("2026-12-06T09:00:00Z") }]), W);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ source: "receipt", at: Date.parse("2026-12-06T10:00:00Z"), timeSource: "landedAt", label: "landed 2026-12-06T10:00:00.000Z via land", items: [{ ref: "b1:t-1" }] });
  });

  it("L2 (Y1): a receipt outside the window is not listed, and neither source lists its commit even though the committer time is inside", () => {
    const r = collectLandings("this", [receipt("t-1", sha("a"), "2026-12-08T10:00:00Z")], graph([{ sha: sha("a"), committedAt: ct("2026-12-06T09:00:00Z") }]), W);
    expect(r.rows).toEqual([]);
  });

  it("L3 (Y2): a close's receipt, recorded before its push, is listed with that provenance; its recorded time controls inclusion, across the window edge", () => {
    const inside = collectLandings("this", [receipt("t-2", sha("b"), "2026-12-06T23:59:59.999Z", { steps: CLOSE })], { status: "unknown", reason: "no remote default" }, W);
    expect(inside.rows[0]).toMatchObject({
      source: "receipt", landedAtMeaning: "recorded before the push (close)", timeSource: "landedAt",
      label: "closed via land; landedAt 2026-12-06T23:59:59.999Z was recorded before the push",
    });
    // Recorded one millisecond later (the push itself after the window) it falls outside: the recorded time decides.
    expect(collectLandings("this", [receipt("t-2", sha("b"), "2026-12-07T00:00:00.000Z", { steps: CLOSE })], { status: "unknown", reason: "x" }, W).rows).toEqual([]);
  });

  it("L4: two repositories with one sha are two landings", () => {
    const s = sha("c");
    const r = collectLandings("this", [receipt("t-3", s, "2026-12-06T10:00:00Z", { url: URL_B })], graph([{ sha: s, committedAt: ct("2026-12-06T11:00:00Z") }]), W);
    expect(r.rows.map((x) => [x.source, x.key.repoIdentity])).toEqual([["graph", "github.com/Storybloq/workspace"], ["receipt", "github.com/Other/repo"]]);
  });

  it("Y3a (D2): duplicate receipts across items are one row; the earliest keeps its own time and meaning, a later verified push is kept apart, and input order never matters", () => {
    const close = receipt("t-5", sha("d"), "2026-12-06T12:00:00Z", { steps: CLOSE });
    const pushed = receipt("i-4", sha("d"), "2026-12-06T12:00:05Z");
    const one = collectLandings("this", [close, pushed], graph([]), W);
    const two = collectLandings("this", [pushed, close], graph([]), W);
    expect(one).toEqual(two);
    expect(one.rows).toHaveLength(1);
    expect(one.rows[0]).toMatchObject({
      at: Date.parse("2026-12-06T12:00:00Z"), landedAtMeaning: "recorded before the push (close)",
      label: "closed via land; landedAt 2026-12-06T12:00:00.000Z was recorded before the push",
      verifiedAt: Date.parse("2026-12-06T12:00:05Z"), items: [{ ref: "b1:i-4" }, { ref: "b1:t-5" }],
    });
    // When the earliest is itself the verified one, no separate verifiedAt is added.
    const early = collectLandings("this", [receipt("i-4", sha("d"), "2026-12-06T11:00:00Z"), close], graph([]), W);
    expect(early.rows[0]).toMatchObject({ at: Date.parse("2026-12-06T11:00:00Z"), landedAtMeaning: "after the push was verified" });
    expect(early.rows[0]!.verifiedAt).toBeUndefined();
  });

  it("D1: a non-default port is part of the identity: a receipt on :8443 never suppresses the graph row for :9443", () => {
    expect(repoIdentity("https://host.example:8443/team/repo.git")).toBe("host.example:8443/team/repo");
    expect(repoIdentity("ssh://git@host.example:22/team/repo.git")).toBe("host.example/team/repo");
    expect(repoIdentity("git://host.example:9418/team/repo")).toBe("host.example/team/repo");
    expect(repoIdentity("http://host.example:80/team/repo")).toBe("host.example/team/repo");
    const r = collectLandings("this",
      [receipt("t-1", sha("a"), "2026-12-01T10:00:00Z", { url: "https://host.example:8443/team/repo.git" })],
      graph([{ sha: sha("a"), committedAt: ct("2026-12-06T09:00:00Z") }], "https://host.example:9443/team/repo.git"), W);
    expect(r.rows.map((x) => [x.source, x.key.repoIdentity])).toEqual([["graph", "host.example:9443/team/repo"]]);
  });

  it("D3: a receipt whose steps do not establish a push or a close reads unknown, with the neutral label", () => {
    const legacy = (steps: unknown): ReceiptInput => ({ itemRef: "b1:t-7", displayId: "T-7", node: "this",
      entry: { sha: sha("7"), remote: "origin", remoteUrl: URL_A, branch: "main", priorTip: sha("0"), landedAt: "2026-12-06T10:00:00Z", ...(steps === undefined ? {} : { steps }) } });
    for (const steps of [undefined, "garbage", [], [{ step: "secrets", outcome: "held" }], [{ step: "preflight", outcome: "passed" }], [{ step: "secrets", outcome: "passed" }, { step: "push", outcome: "held" }]]) {
      const r = collectLandings("this", [legacy(steps)], { status: "unknown", reason: "x" }, W);
      expect(r.rows[0], JSON.stringify(steps)).toMatchObject({ landedAtMeaning: "unknown", label: "recorded landedAt 2026-12-06T10:00:00.000Z" });
    }
  });

  it("Y3b: receipt rows stand when the graph is unknown, and the graph's state is reported apart", () => {
    const r = collectLandings("this", [receipt("t-1", sha("a"), "2026-12-06T10:00:00Z")], { status: "unknown", reason: "graph over limit" }, W);
    expect(r.rows.map((x) => x.source)).toEqual(["receipt"]);
    expect(r.graph).toEqual({ status: "unknown", reason: "graph over limit" });
  });

  it("Y3c: a receipt whose commit is missing from the graph (force-pushed away) is still listed, and claims nothing about reachability", () => {
    const r = collectLandings("this", [receipt("t-1", sha("e"), "2026-12-06T10:00:00Z")], graph([{ sha: sha("f"), committedAt: ct("2026-12-06T11:00:00Z"), subject: "T-9 fix" }]), W);
    expect(r.rows.map((x) => [x.source, x.key.sha])).toEqual([["graph", sha("f")], ["receipt", sha("e")]]);
    expect(Object.keys(r.rows[1]!)).not.toContain("reachable");
    expect(r.graph).toEqual({ status: "complete", label: "commits reachable from origin/main committed in the window" });
  });

  it("Y3d: mixed sources order newest first by the time that decided inclusion, then by repository and sha; graph rows carry their subject's items", () => {
    const r = collectLandings("this", [
      receipt("t-1", sha("1"), "2026-12-06T10:00:00Z"),
      receipt("t-2", sha("2"), "2026-12-06T12:00:00Z", { url: URL_B }),
    ], graph([
      { sha: sha("3"), committedAt: ct("2026-12-06T11:00:00Z"), subject: "T-9 one" },
      { sha: sha("4"), committedAt: ct("2026-12-06T12:00:00Z"), subject: "chore" },
      { sha: sha("5") },
    ]), W);
    expect(r.rows.map((x) => [x.key.sha[0], x.source])).toEqual([["2", "receipt"], ["4", "graph"], ["3", "graph"], ["1", "receipt"]]);
    expect(r.rows[2]).toMatchObject({ items: [{ ref: "b1:t-9" }], subject: "T-9 one", timeSource: "committer time" });
  });

  it("Y3e: an unreadable receipt is counted, never listed and never indexed", () => {
    const bad = (entry: unknown): ReceiptInput => ({ itemRef: "b1:t-x", displayId: "T-X", node: "this", entry });
    const r = collectLandings("this", [
      bad({ sha: "nothex", remoteUrl: URL_A, landedAt: "2026-12-06T10:00:00Z" }),
      bad({ sha: sha("a"), remoteUrl: URL_A, landedAt: "2026-12-06T10:00:00" }),
      bad({ sha: sha("a"), remoteUrl: "", landedAt: "2026-12-06T10:00:00Z" }),
      bad("string"),
    ], graph([{ sha: sha("a"), committedAt: ct("2026-12-06T09:00:00Z") }]), W);
    expect(r.invalidReceipts).toBe(4);
    expect(r.rows.map((x) => x.source)).toEqual(["graph"]);
  });
});
