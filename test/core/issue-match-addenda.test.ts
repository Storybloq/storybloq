/**
 * ISS-1509 (B1, commit 1) and ISS-1511: the addendum reader, addendum-aware
 * matching, and the matcher's work counted on real helper calls. Pure rows;
 * no board, no write.
 */
import { describe, expect, it } from "vitest";
import type { Issue } from "../../src/models/issue.js";
import { matchIssues, type MatchProbe } from "../../src/core/issue-match.js";
import { ADDENDA_WINDOW, AddendumSchema, addendaWindow, readAddenda } from "../../src/core/addenda.js";

const OP = "2026-12-06";
const FP = "a".repeat(64);

function issue(n: number, over: Record<string, unknown> = {}): Issue {
  return {
    id: `ISS-${String(n).padStart(3, "0")}`, title: "placeholder", status: "open", severity: "medium",
    components: [], impact: "", resolution: null, location: [], discoveredDate: "2026-11-01",
    resolvedDate: null, relatedTickets: [], ...over,
  } as Issue;
}

const entry = (id: string, date: string, text: string, location?: string[]) => ({ id, fingerprint: FP, date, text, ...(location ? { location } : {}) });

const FINDING = "Ledger cache drops records after a partial write leaves stale entries";

describe("ISS-1509: AddendumSchema and readAddenda", () => {
  it("an absent value is absent; null, a string, an object and a number are a malformed container", () => {
    expect(readAddenda(issue(1))).toEqual({ container: "absent", entries: [], malformed: [], total: 0 });
    for (const v of [null, "x", { a: 1 }, 7]) {
      expect(readAddenda(issue(1, { addenda: v })), JSON.stringify(v)).toEqual({ container: "malformed", entries: [], malformed: [], total: 0 });
    }
  });

  it("malformed elements are listed by index, kept out of entries and counted in total", () => {
    const v = readAddenda(issue(1, { addenda: [
      entry("k1", "2026-12-01", "a"),
      "text",
      entry("k2", "2026-02-30", "not a calendar date"),
      { ...entry("k3", "2026-12-02", "b"), fingerprint: "short" },
      { ...entry("k 4", "2026-12-02", "bad id") },
      { ...entry("k5", "2026-12-03", "c"), extra: true },
    ] }));
    expect(v.container).toBe("array");
    expect(v.entries.map((e) => e.id)).toEqual(["k1", "k5"]);
    expect(v.malformed).toEqual([1, 2, 3, 4]);
    expect(v.total).toBe(6);
    expect((v.entries[1] as Record<string, unknown>).extra).toBe(true);
    expect(AddendumSchema.safeParse(entry("x".repeat(129), "2026-12-01", "t")).success).toBe(false);
  });

  it("the window: newest date first, then id descending; array order never decides; the eleventh is out", () => {
    const es = [
      entry("a", "2026-12-01", "t"), entry("c", "2026-12-03", "t"), entry("b", "2026-12-03", "t"),
      ...Array.from({ length: 9 }, (_, i) => entry(`z${i}`, "2026-11-0" + (i + 1), "t")),
    ];
    const ids = addendaWindow(es).map((e) => e.id);
    expect(ids.slice(0, 3)).toEqual(["c", "b", "a"]);
    expect(ids).toHaveLength(ADDENDA_WINDOW);
    expect(addendaWindow([...es].reverse()).map((e) => e.id)).toEqual(ids);
    expect(ids).not.toContain("z0");
  });
});

describe("ISS-1509: matching addenda", () => {
  it("an issue with no location or component of its own is found through an addendum's location and words", () => {
    const target = issue(2, { title: "Unrelated title", addenda: [entry("k1", "2026-12-01", FINDING, ["src/core/cache.ts:40"])] });
    const [m] = matchIssues([target], { title: FINDING, locations: ["src/core/cache.ts"] }, OP);
    expect(m).toMatchObject({ id: "ISS-002", matchedBy: "addendum", addendumId: "k1", sharedLocations: [], titleOverlap: 0, bodyOverlap: 0 });
    expect(m!.addendumOverlap).toBeGreaterThanOrEqual(0.3);
  });

  it("the issue takes the higher of its own score and an addendum's; a weaker addendum never lowers it", () => {
    const base = { title: "Ledger cache drops records", location: ["src/core/cache.ts"], components: ["core"], impact: "" };
    const q = { title: FINDING, locations: ["src/core/cache.ts"], components: ["core"] };
    const own = matchIssues([issue(3, base)], q, OP)[0]!;
    expect(own.matchedBy).toBe("issue");
    const weak = matchIssues([issue(3, { ...base, addenda: [entry("w", "2026-12-01", "unrelated words entirely here")] })], q, OP)[0]!;
    expect(weak).toMatchObject({ matchedBy: "issue", score: own.score });
    const strong = matchIssues([issue(3, { ...base, addenda: [entry("s", "2026-12-01", FINDING)] })], q, OP)[0]!;
    expect(strong.matchedBy).toBe("addendum");
    expect(strong.score).toBeGreaterThan(own.score);
    // 3 x location fraction 1 + 2 x component fraction 1 + 4 x addendum overlap 1.
    expect(strong.score).toBe(9);
    const stronger = matchIssues([issue(3, { ...base, title: FINDING, addenda: [entry("t", "2026-12-01", FINDING)] })], q, OP)[0]!;
    expect(stronger.matchedBy).toBe("issue");
  });

  it("only the newest ten are read: a matching eleventh entry is not scored", () => {
    const newer = Array.from({ length: 10 }, (_, i) => entry(`n${i}`, "2026-12-0" + ((i % 9) + 1), "nothing relevant at all"));
    const target = issue(4, { location: ["src/core/cache.ts"], addenda: [entry("old", "2026-10-01", FINDING), ...newer] });
    expect(matchIssues([target], { title: FINDING, locations: ["src/core/cache.ts"] }, OP)).toEqual([]);
    // The same entries with the oldest stored last: still out, because array position never decides.
    const reordered = issue(4, { location: ["src/core/cache.ts"], addenda: [...newer, entry("old", "2026-10-01", FINDING)] });
    expect(matchIssues([reordered], { title: FINDING, locations: ["src/core/cache.ts"] }, OP)).toEqual([]);
  });

  it("same date and id but different bodies at the window boundary: a reorder gives identical matches", () => {
    // Nine newer entries fill the window to nine; two "dup" entries on the same older day compete for the tenth slot.
    const newer = Array.from({ length: 9 }, (_, i) => entry(`n${i}`, "2026-12-0" + (i + 1), "nothing relevant at all"));
    const hit = entry("dup", "2026-11-01", FINDING);
    const miss = entry("dup", "2026-11-01", "other words only");
    const q = { title: FINDING, locations: ["src/core/cache.ts"] };
    const a = matchIssues([issue(9, { location: ["src/core/cache.ts"], addenda: [...newer, hit, miss] })], q, OP);
    const b = matchIssues([issue(9, { location: ["src/core/cache.ts"], addenda: [miss, hit, ...newer] })], q, OP);
    expect(b).toEqual(a);
    expect(addendaWindow([...newer, hit, miss]).map((e) => e.text)).toEqual(addendaWindow([miss, hit, ...newer]).map((e) => e.text));
  });

  it("a date and id tie where one body holds a lone surrogate still orders, deterministically", () => {
    const x = entry("dup", "2026-11-01", "lone \ud800 here");
    const y = entry("dup", "2026-11-01", "plain");
    expect(() => addendaWindow([x, y])).not.toThrow();
    expect(addendaWindow([x, y]).map((e) => e.text)).toEqual(addendaWindow([y, x]).map((e) => e.text));
  });

  it("an exact tie between the issue's own score and an addendum's keeps the issue", () => {
    // Own: 3 + 0 + 4 x 0.5 + 4 x 0.5 = 7; addendum: 3 + 0 + 4 x 1 = 7.
    const target = issue(8, { title: "alpha beta", location: ["src/x.ts"], addenda: [entry("t", "2026-12-01", "alpha beta gamma delta")] });
    const [m] = matchIssues([target], { title: "alpha beta gamma delta", locations: ["src/x.ts"] }, OP);
    expect(m).toMatchObject({ score: 7, matchedBy: "issue" });
  });
});

describe("ISS-1511 and ISS-1509: work counted on real calls", () => {
  it("50 issues with 1,001 locations: normalisations are linear in the stored locations, comparisons bounded", () => {
    const pool = Array.from({ length: 1500 }, (_, i) => issue(100 + i, {
      title: `Unrelated defect number ${i}`,
      location: i < 50 ? [...Array.from({ length: 1000 }, (_, j) => `src/f${j}.ts:${j}`), "src/core/cache.ts"] : [`src/other/f${i}.ts`],
    }));
    const stored = pool.reduce((n, p) => n + p.location.length, 0);
    const probe: MatchProbe = { tokenised: 0 };
    matchIssues(pool, { title: FINDING, locations: ["src/core/cache.ts"] }, OP, probe);
    expect(probe.normalizations).toBeLessThanOrEqual(stored);
    expect(probe.locationComparisons).toBeLessThanOrEqual(4 * (stored + 1 * pool.length));
    expect(probe.queryTokenCalls).toBe(2);
  });

  it("an anchored issue with 200 entries, 30 malformed: each element parsed once, at most 12 tokenise calls", () => {
    const addenda = Array.from({ length: 200 }, (_, i) => (i % 7 === 0 && i < 210 && i / 7 < 30 ? "broken" : entry(`k${i}`, "2026-11-15", `entry number ${i}`)));
    const target = issue(5, { title: "Ledger cache", location: ["src/core/cache.ts"], addenda });
    const probe: MatchProbe = { tokenised: 0 };
    matchIssues([target], { title: FINDING, locations: ["src/core/cache.ts"] }, OP, probe);
    expect(probe.addendaParsed).toBe(200);
    expect(probe.tokenCalls).toBeLessThanOrEqual(12);
    expect(probe.tokenised).toBe(1);
  });

  it("an unanchored issue with eligible entries: at most 10 calls; a candidate with no anchor anywhere: none", () => {
    const viaEntries = issue(6, { addenda: Array.from({ length: 12 }, (_, i) => entry(`e${i}`, "2026-12-01", "words", ["src/core/cache.ts"])) });
    const p1: MatchProbe = { tokenised: 0 };
    matchIssues([viaEntries], { title: FINDING, locations: ["src/core/cache.ts"] }, OP, p1);
    expect(p1.tokenCalls).toBeLessThanOrEqual(10);
    const nowhere = issue(7, { location: ["web/page.tsx"], addenda: [entry("x", "2026-12-01", FINDING, ["web/other.tsx"])] });
    const p2: MatchProbe = { tokenised: 0 };
    matchIssues([nowhere], { title: FINDING, locations: ["src/core/cache.ts"] }, OP, p2);
    expect(p2.tokenCalls ?? 0).toBe(0);
    expect(p2.tokenised).toBe(0);
  });
});
