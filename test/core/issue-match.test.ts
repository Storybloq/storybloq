/**
 * ISS-1431 (plan A, commit 1): the possible-duplicate matcher. Pure rows; the
 * candidate issues are plain records, no board.
 */
import { describe, expect, it } from "vitest";
import type { Issue } from "../../src/models/issue.js";
import { matchIssues, normalizeLocation, sameFile, tokens, matchQueryUsable } from "../../src/core/issue-match.js";

const OP = "2026-12-06";

function issue(n: number, over: Partial<Issue> & Record<string, unknown> = {}): Issue {
  return {
    id: `ISS-${String(n).padStart(3, "0")}`,
    title: "placeholder",
    status: "open",
    severity: "medium",
    components: [],
    impact: "",
    resolution: null,
    location: [],
    discoveredDate: "2026-11-01",
    resolvedDate: null,
    relatedTickets: [],
    ...over,
  } as Issue;
}

const CACHE = issue(1, {
  title: "Ledger cache drops records after a partial write",
  location: ["storybloq/src/core/cache.ts:40-52"],
  components: ["core"],
  impact: "A partial write leaves the cache holding stale records.",
});

describe("ISS-1431 matcher: normalisation", () => {
  it.each([
    ["src/x.ts", "src/x.ts"],
    ["  src/x.ts  ", "src/x.ts"],
    ["`src/x.ts`", "src/x.ts"],
    ["./src/x.ts", "src/x.ts"],
    ["src\\x.ts", "src/x.ts"],
    ["src/x.ts:12", "src/x.ts"],
    ["src/x.ts:12-40", "src/x.ts"],
    ["src/x.ts:12,30-31", "src/x.ts"],
    ["src/x.ts#L12", "src/x.ts"],
    ["src/x.ts (the loader)", "src/x.ts"],
    ["src/dir/", "src/dir"],
    ["   ", ""],
  ])("%j normalises to %j", (raw, want) => {
    expect(normalizeLocation(raw)).toBe(want);
  });

  it("the same file is equal segments or a suffix of two or more segments; a bare basename is not", () => {
    expect(sameFile("storybloq/src/core/cache.ts", "src/core/cache.ts")).toBe(true);
    expect(sameFile("core/cache.ts", "storybloq/src/core/cache.ts")).toBe(true);
    expect(sameFile("cache.ts", "src/core/cache.ts")).toBe(false);
    expect(sameFile("cache.ts", "cache.ts")).toBe(true);
    expect(sameFile("src/core", "src/core/cache.ts")).toBe(false);
  });

  it("tokens drop stop words, short and numeric tokens; an empty side overlaps 0", () => {
    expect([...tokens("The cache, and 42 of its records: a b")]).toEqual(["cache", "records"]);
    expect(matchIssues([CACHE], { title: "the and of", locations: ["src/core/cache.ts"] }, OP)).toEqual([]);
  });
});

describe("ISS-1431 matcher: the rule", () => {
  it("a shared file and overlapping words match, with the evidence", () => {
    const [m] = matchIssues([CACHE], { title: "Cache drops records after partial write", locations: ["src/core/cache.ts:44"] }, OP);
    expect(m).toMatchObject({ id: "ISS-001", displayId: "ISS-001", status: "open", sharedLocations: ["storybloq/src/core/cache.ts:40-52"], sharedComponents: [] });
    expect(m!.titleOverlap).toBeGreaterThanOrEqual(0.25);
  });

  it("the same file with a different defect is not a match (Codex R1)", () => {
    const other = { title: "Release notes link points at the old domain", locations: ["storybloq/src/core/cache.ts"], components: ["core"] };
    expect(matchIssues([CACHE], other, OP)).toEqual([]);
  });

  it("word overlap alone, with no shared location or component, is not a match", () => {
    expect(matchIssues([CACHE], { title: "Ledger cache drops records after a partial write", locations: ["web/src/page.tsx"], components: ["web"] }, OP)).toEqual([]);
  });

  it("eligibility: inprogress in; resolved on day 30 in, day 31 out; a null resolvedDate out; a tombstone out", () => {
    const base = { title: CACHE.title, location: CACHE.location, components: ["core"], impact: CACHE.impact };
    const pool = [
      issue(2, { ...base, status: "inprogress" }),
      issue(3, { ...base, status: "resolved", resolvedDate: "2026-11-06" }),
      issue(4, { ...base, status: "resolved", resolvedDate: "2026-11-05" }),
      issue(5, { ...base, status: "resolved", resolvedDate: null }),
      issue(6, { ...base, deletedAt: "2026-11-20T00:00:00Z" }),
    ];
    const ids = matchIssues(pool, { title: CACHE.title, locations: ["src/core/cache.ts"] }, OP).map((m) => m.id);
    expect(ids).toEqual(["ISS-002", "ISS-003"]);
  });

  it("self-exclusion: a candidate set holding the query's own canonical id leaves it out", () => {
    const self = issue(7, { id: "i-selfcanonical0001", displayId: "ISS-007", title: CACHE.title, location: CACHE.location, components: ["core"] });
    const q = { title: CACHE.title, locations: ["src/core/cache.ts"], selfId: "i-selfcanonical0001" };
    expect(matchIssues([self, CACHE], q, OP).map((m) => m.id)).toEqual(["ISS-001"]);
  });

  it("mixed filenames: a hash-named issue is reported by its displayId", () => {
    const hashed = issue(8, { id: "i-hashnamed00000001", displayId: "ISS-008", title: CACHE.title, location: CACHE.location });
    expect(matchIssues([hashed], { title: CACHE.title, locations: ["src/core/cache.ts"] }, OP)[0]).toMatchObject({ id: "i-hashnamed00000001", displayId: "ISS-008" });
  });

  it("a duplicated display id lists both records, canonical id breaking the tie", () => {
    const a = issue(9, { id: "i-bbbbbbbbbbbbbbbb", displayId: "ISS-009", title: CACHE.title, location: CACHE.location });
    const b = issue(9, { id: "i-aaaaaaaaaaaaaaaa", displayId: "ISS-009", title: CACHE.title, location: CACHE.location });
    expect(matchIssues([a, b], { title: CACHE.title, locations: ["src/core/cache.ts"] }, OP).map((m) => m.id)).toEqual(["i-aaaaaaaaaaaaaaaa", "i-bbbbbbbbbbbbbbbb"]);
  });

  it("ties on score order by display number", () => {
    const pool = [12, 10, 11].map((n) => issue(n, { title: CACHE.title, location: CACHE.location }));
    expect(matchIssues(pool, { title: CACHE.title, locations: ["src/core/cache.ts"] }, OP).map((m) => m.id)).toEqual(["ISS-010", "ISS-011", "ISS-012"]);
  });

  it("duplicate query locations count once: the location fraction is unchanged", () => {
    const one = matchIssues([CACHE], { title: CACHE.title, locations: ["src/core/cache.ts", "web/a.ts"] }, OP)[0]!.score;
    const dup = matchIssues([CACHE], { title: CACHE.title, locations: ["src/core/cache.ts", "./src/core/cache.ts:3", "web/a.ts"] }, OP)[0]!.score;
    expect(dup).toBe(one);
  });

  it("S1: component-only and location-only queries give finite scores in order", () => {
    const compOnly = matchIssues([CACHE, issue(13, { title: CACHE.title, impact: CACHE.impact, components: ["core", "cli"] })], { title: CACHE.title, components: ["core"] }, OP);
    expect(compOnly.map((m) => m.id)).toEqual(["ISS-001", "ISS-013"]);
    const noComps = issue(14, { title: CACHE.title, location: CACHE.location });
    const locOnly = matchIssues([noComps, issue(15, { title: "Ledger cache records", location: CACHE.location })], { title: CACHE.title, locations: ["src/core/cache.ts"] }, OP);
    expect(locOnly.map((m) => m.id)).toEqual(["ISS-014", "ISS-015"]);
    for (const m of [...compOnly, ...locOnly]) expect(Number.isFinite(m.score)).toBe(true);
  });

  it("at most five matches", () => {
    const pool = Array.from({ length: 8 }, (_, i) => issue(20 + i, { title: CACHE.title, location: CACHE.location }));
    expect(matchIssues(pool, { title: CACHE.title, locations: ["src/core/cache.ts"] }, OP)).toHaveLength(5);
  });

  it("a usable query needs a location or component and words", () => {
    expect(matchQueryUsable({ title: "cache drops", locations: ["src/x.ts"] })).toBe(true);
    expect(matchQueryUsable({ locations: ["src/x.ts"] })).toBe(false);
    expect(matchQueryUsable({ title: "the and of", components: ["core"] })).toBe(false);
    expect(matchQueryUsable({ title: "cache drops" })).toBe(false);
  });

  it("1,500 issues: each anchored candidate is tokenised once, the rest never", () => {
    const pool = Array.from({ length: 1500 }, (_, i) => issue(100 + i, {
      title: `Unrelated defect number ${i}`,
      location: i % 10 === 0 ? ["src/core/cache.ts"] : [`src/other/f${i}.ts`],
      impact: "x".repeat(50_000),
    }));
    const probe = { tokenised: 0 };
    matchIssues(pool, { title: CACHE.title, locations: ["src/core/cache.ts"] }, OP, probe);
    expect(probe.tokenised).toBe(150);
  });
});

describe("ISS-1431 matcher: exact thresholds and the impact cap (Codex minor on commit 1)", () => {
  const AT = ["src/core/cache.ts"];
  const ids = (pool: Issue[], q: { title: string; finding?: string }) => matchIssues(pool, { ...q, locations: AT }, OP).map((m) => m.id);

  it("title overlap exactly 0.25 matches; 0.20 does not (body below its gate in both)", () => {
    expect(ids([issue(30, { title: "walrus otter", location: AT })], { title: "walrus badger ferret" })).toEqual(["ISS-030"]);
    expect(ids([issue(31, { title: "walrus otter heron", location: AT })], { title: "walrus badger ferret" })).toEqual([]);
  });

  it("body alone: title overlap 0 and body overlap exactly 0.30 matches; 3/11 does not", () => {
    const words = "badger ferret heron";
    const at = issue(32, { title: "yankee", impact: `${words} lemur moose narwhal okapi panda`, location: AT });
    const below = issue(33, { title: "yankee", impact: `${words} lemur moose narwhal okapi panda quokka`, location: AT });
    expect(ids([at], { title: "zulu", finding: words })).toEqual(["ISS-032"]);
    expect(ids([below], { title: "zulu", finding: words })).toEqual([]);
  });

  it("words of the impact beyond character 2,000 do not count", () => {
    const words = "badger ferret heron";
    const within = issue(34, { title: "yankee", impact: `${words} ${"x".repeat(1990)}`, location: AT });
    const beyond = issue(35, { title: "yankee", impact: `${"x".repeat(2001)} ${words}`, location: AT });
    expect(ids([within], { title: "zulu", finding: words })).toEqual(["ISS-034"]);
    expect(ids([beyond], { title: "zulu", finding: words })).toEqual([]);
  });
});
