import { describe, it, expect } from "vitest";
import { RulingSchema, type Ruling } from "../../src/models/ruling.js";
import {
  classifyLifecycle,
  displayStateOf,
  endingEvidenceProblems,
  endingOf,
  isBinding,
  makeAcceptance,
  payloadDigest,
  todayUtc,
} from "../../src/core/ruling-lifecycle.js";
import { getMergeRules } from "../../src/core/field-classification.js";
import { threeWayMerge } from "../../src/core/merge-driver.js";
import { endingMapFor, extendedByFor, lifecycleMapFor, buildSuccessorIndex } from "../../src/core/ruling.js";
import { validateProject } from "../../src/core/validation.js";
import { makeRuling, makeState } from "./test-factories.js";

/**
 * T-567 commit 1: the additive ending model.
 *
 * An ending is recorded evidence (`ending`) or derived from `expiresOn`; it is
 * outside the payload digest, merged as one unit, and shown only through a
 * CLI/MCP display state. RulingLifecycle itself never gains a value.
 */
const BY = { client: "claude" as const, id: "aaa3eb21" };

function acceptedRuling(over: Record<string, unknown> = {}): Ruling {
  const payload = {
    id: "r-1111111111111111",
    text: "Every background job carries the request id of the call that enqueued it",
    attribution: "owner-direct" as const,
    recordedBy: BY,
    date: "2026-09-21",
    scopeTags: ["logging"],
    supersedes: null,
    proposesToSupersede: null,
    createdAt: "2026-09-21T10:00:00.000Z",
  };
  return RulingSchema.parse({
    ...payload,
    status: "accepted",
    acceptance: makeAcceptance(payload, { attribution: "owner-direct", recordedBy: BY, date: "2026-09-21" }, "2026-09-21T10:00:00.000Z"),
    ...over,
  });
}

const SPENT = { kind: "spent", reason: "the migration shipped", date: "2026-10-01", recordedBy: BY, createdAt: "2026-10-01T09:00:00.000Z" };

describe("T-567 S1/S2: the ending schema", () => {
  it.each([
    ["spent", BY],
    ["expired", BY],
    ["spent", { client: "codex", id: "019a-thread.1" }],
  ] as const)("S1: a full %s ending recorded by %o round-trips byte-equal", (kind, recordedBy) => {
    const raw = { ...acceptedRuling(), ending: { ...SPENT, kind, recordedBy } };
    const parsed = RulingSchema.parse(raw);
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(raw));
    expect(parsed.ending).toEqual({ ...SPENT, kind, recordedBy });
  });

  it.each([
    ["a recorder outside OwnerTaskLike", { ending: { ...SPENT, recordedBy: { client: "cursor", id: "x" } } }],
    ["a malformed ending date", { ending: { ...SPENT, date: "2026-13-40" } }],
    ["an empty reason", { ending: { ...SPENT, reason: "" } }],
    ["an unknown ending kind", { ending: { ...SPENT, kind: "done" } }],
    ["a non-ruling id in extends", { extends: ["T-001"] }],
    ["a non-ruling id in unrelatedTo", { unrelatedTo: ["ISS-1"] }],
    ["a non-ruling id in reviewedCandidates", { reviewedCandidates: ["n-1111111111111111"] }],
    ["a malformed expiresOn", { expiresOn: "next week" }],
    ["an empty expiresWhen", { expiresWhen: "" }],
  ])("S2: the schema rejects %s", (_label, over) => {
    expect(RulingSchema.safeParse({ ...acceptedRuling(), ...over }).success).toBe(false);
  });
});

describe("T-567 D1-D6: no new field enters the payload digest", () => {
  const base = acceptedRuling();
  it.each([
    ["extends", { extends: ["r-2222222222222222"] }],
    ["unrelatedTo", { unrelatedTo: ["r-3333333333333333"] }],
    ["reviewedCandidates", { reviewedCandidates: ["r-4444444444444444"] }],
    ["expiresOn", { expiresOn: "2027-01-01" }],
    ["expiresWhen", { expiresWhen: "T-567 ships" }],
    ["ending", { ending: SPENT }],
  ])("D: adding %s leaves the digest and the accepted lifecycle unchanged", (_field, over) => {
    const withField = RulingSchema.parse({ ...base, ...over });
    expect(payloadDigest(withField)).toBe(payloadDigest(base));
    expect(classifyLifecycle(withField).lifecycle).toBe("accepted");
  });
});

describe("T-567 L1: endings derived on one operation date", () => {
  it("L1: a passed expiresOn derives an expired ending with no invented recorder or reason", () => {
    const r = acceptedRuling({ expiresOn: "2026-10-01" });
    expect(endingOf(r, "2026-10-02")).toEqual({ source: "date", kind: "expired", expiresOn: "2026-10-01" });
  });

  it("L1b: expiresOn equal to the operation date still binds", () => {
    const r = acceptedRuling({ expiresOn: "2026-10-01" });
    expect(endingOf(r, "2026-10-01")).toBeNull();
    expect(isBinding("accepted", endingOf(r, "2026-10-01"))).toBe(true);
  });

  it("L1c: the comparison uses the date it is handed, never the wall clock", () => {
    // Today is long past 2026-06-01, yet the captured date decides.
    const r = acceptedRuling({ expiresOn: "2026-06-01" });
    expect(endingOf(r, "2026-01-01")).toBeNull();
    expect(todayUtc(new Date("2026-03-04T23:59:59.999Z"))).toBe("2026-03-04");
  });

  it("a recorded ending wins over a derived one", () => {
    const r = acceptedRuling({ expiresOn: "2026-06-01", ending: SPENT });
    expect(endingOf(r, "2026-12-01")?.source).toBe("recorded");
  });

  it("display state: binding lifecycles show the ending; superseded and the rest show themselves", () => {
    const ending = endingOf(acceptedRuling({ ending: SPENT }), "2026-12-01");
    expect(displayStateOf("accepted", ending)).toBe("spent");
    expect(displayStateOf("accepted-legacy", ending)).toBe("spent");
    expect(displayStateOf("superseded", ending)).toBe("superseded");
    expect(displayStateOf("accepted", null)).toBe("accepted");
  });

  it("endingMapFor skips records that never bound", () => {
    const proposal = makeRuling({ id: "r-5555555555555555", status: "proposed", expiresOn: "2020-01-01" } as Partial<Ruling> & { id: string });
    const live = acceptedRuling({ expiresOn: "2020-01-01" });
    const rulings = [proposal, live];
    const map = endingMapFor(rulings, lifecycleMapFor(rulings, buildSuccessorIndex(rulings)), "2026-01-01");
    expect([...map.keys()]).toEqual([live.id]);
  });

  it("extendedBy is derived from the other records' extends", () => {
    const a = acceptedRuling();
    const b = makeRuling({ id: "r-6666666666666666", extends: [a.id] } as Partial<Ruling> & { id: string });
    expect(extendedByFor([a, b], a.id)).toEqual([b.id]);
  });
});

describe("T-567 G5: ending evidence is judged on its own", () => {
  it("an ending on an accepted record is valid, superseded later or not", () => {
    expect(endingEvidenceProblems(acceptedRuling({ ending: SPENT }))).toEqual([]);
  });

  it("an ending on a proposal is invalid", () => {
    const p = makeRuling({ id: "r-7777777777777777", status: "proposed", ending: SPENT } as Partial<Ruling> & { id: string });
    expect(endingEvidenceProblems(p)[0]).toMatch(/only an accepted ruling can end/);
  });

  it("an ending dated before the acceptance is invalid", () => {
    expect(endingEvidenceProblems(acceptedRuling({ ending: { ...SPENT, date: "2026-09-01" } }))[0]).toMatch(/before it was accepted/);
  });
});

describe("T-567 MG1-MG3: merge classes", () => {
  it("the new fields stay outside the reviewed-payload group", () => {
    const rules = getMergeRules("ruling");
    expect(rules.ending).toEqual({ kind: "hard-conflict" });
    for (const k of ["extends", "unrelatedTo", "reviewedCandidates"]) expect(rules[k]).toEqual({ kind: "commutative" });
    for (const k of ["expiresOn", "expiresWhen"]) expect(rules[k]).toEqual({ kind: "hard-conflict" });
  });

  it("MG1: two different endings conflict as one unit and the record reads as conflicted", () => {
    const base = acceptedRuling() as unknown as Record<string, unknown>;
    const ours = { ...base, ending: SPENT };
    const theirs = { ...base, ending: { ...SPENT, kind: "expired", reason: "deadline passed" } };
    const result = threeWayMerge(base, ours, theirs, "ruling");
    expect(result.conflicts.map((c) => c.field)).toEqual(["ending"]);
    const merged = RulingSchema.parse({ ...(result.merged as Record<string, unknown>), _conflicts: result.conflicts });
    expect(classifyLifecycle(merged).lifecycle).toBe("conflicted");
    // Whole side kept: never a mix of the two endings' members.
    expect([SPENT, theirs.ending]).toContainEqual((result.merged as Record<string, unknown>).ending);
  });

  it("MG2: an ending on one branch and an acceptance on the other merge cleanly", () => {
    const proposalPayload = {
      id: "r-8888888888888888",
      text: "Every background job carries the request id of the call that enqueued it",
      attribution: "owner-direct",
      recordedBy: BY,
      date: "2026-09-21",
      scopeTags: ["logging"],
      supersedes: null,
      proposesToSupersede: null,
      createdAt: "2026-09-21T10:00:00.000Z",
    };
    // Ours accepts; theirs adds an ending to the base (a hand edit on a
    // legacy-shaped base). Different units, so no conflict.
    const base = { ...proposalPayload } as Record<string, unknown>;
    const ours = acceptedRuling({ id: "r-8888888888888888" }) as unknown as Record<string, unknown>;
    const theirs = { ...base, ending: SPENT };
    const result = threeWayMerge(base, ours, theirs, "ruling");
    expect(result.conflicts).toEqual([]);
    const merged = RulingSchema.parse(result.merged);
    expect(classifyLifecycle(merged).lifecycle).toBe("accepted");
    expect(merged.ending).toEqual(SPENT);
  });

  it("MG3: relation lists union", () => {
    const base = acceptedRuling() as unknown as Record<string, unknown>;
    const result = threeWayMerge(base, { ...base, extends: ["r-2222222222222222"] }, { ...base, extends: ["r-3333333333333333"] }, "ruling");
    expect(result.conflicts).toEqual([]);
    expect((result.merged as { extends: string[] }).extends.sort()).toEqual(["r-2222222222222222", "r-3333333333333333"]);
  });
});

describe("T-567: validate", () => {
  function findings(rulings: Ruling[]) {
    return validateProject(makeState(), undefined, { rulings, unavailableRulingIds: new Set(), rulingScanCompleteness: "complete" }).findings;
  }

  it("an invalid ending is an error; a valid one is info", () => {
    const bad = makeRuling({ id: "r-7777777777777777", status: "proposed", ending: SPENT } as Partial<Ruling> & { id: string });
    const good = acceptedRuling({ ending: SPENT });
    const f = findings([bad, good]);
    expect(f.filter((x) => x.code === "ruling_ending_invalid").map((x) => x.entity)).toEqual([bad.id]);
    expect(f.find((x) => x.code === "ruling_ended")?.entity).toBe(good.id);
  });

  it("L4: 1.15 records are counted as info", () => {
    const legacy = makeRuling({ id: "r-9999999999999999" });
    const f = findings([legacy]);
    expect(f.find((x) => x.code === "ruling_legacy_records")).toMatchObject({ level: "info", message: expect.stringMatching(/^1 ruling has no status/) });
  });

  it("an ended ruling is not reported as current and uncited", () => {
    const f = findings([acceptedRuling({ ending: SPENT })]);
    expect(f.some((x) => x.code === "unreachable_ruling")).toBe(false);
  });
});
