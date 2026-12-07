/**
 * T-572 first slice, commit A: journey records, lookup, the diagnostic
 * projection, the derived state, the read commands and validate's warnings.
 */
import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { loadProject } from "../../src/core/project-loader.js";
import { handleCheckpointCreate, handleCheckpointEnable } from "../../src/cli/commands/checkpoint.js";
import { deriveJourneyState, journeyFindings, loadJourneys, lookupJourney, projectJourney } from "../../src/core/journeys.js";
import { handleJourneyCoverage, handleJourneyRead, JOURNEY_COVERAGE_LIMITS, JOURNEY_READ_LIMITS } from "../../src/cli/commands/journey.js";
import { LANDING_TEXT } from "../../src/core/owner-landing.js";
import { findRefs } from "../../src/core/owner-fields.js";
import { scanLedgerIntegrity } from "../../src/core/ledger-integrity.js";

const roots: string[] = [];
afterEach(async () => { for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true }); });

const DONE = "2026-02-01";
type Raw = Record<string, unknown>;
const ticket = (id: string, extra: Raw = {}): Raw => ({
  id, title: `Ticket ${id}`, description: "", type: "task", status: "open", phase: null,
  order: 10, createdDate: "2026-01-01", completedDate: null, blockedBy: [], parentTicket: null, ...extra,
});
const delivered = (id: string, extra: Raw = {}) => ticket(id, { status: "complete", completedDate: DONE, ...extra });
const withdrawn = (id: string, extra: Raw = {}) => delivered(id, { resolutionKind: { kind: "withdrawn", closedOn: DONE, reason: "Superseded." }, ...extra });

const J = (n: number) => `j-${String(n).padStart(16, "0")}`;
const journey = (n: number, children: string[], extra: Raw = {}): Raw => ({ id: J(n), title: `Journey ${n}`, scope: "release", children, createdDate: "2026-12-07", ...extra });

async function board(tickets: Raw[], journeys: Raw[] = [], raw: [string, string][] = []): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "t572-"));
  roots.push(root);
  await initProject(root, { name: "t" } as never);
  await mkdir(join(root, ".story", "journeys"), { recursive: true });
  for (const t of tickets) await writeFile(join(root, ".story", "tickets", `${t.id}.json`), JSON.stringify(t, null, 2));
  for (const j of journeys) await writeFile(join(root, ".story", "journeys", `${j.id}.json`), JSON.stringify(j, null, 2));
  for (const [f, body] of raw) await writeFile(join(root, ".story", f), body);
  return root;
}
async function stateOf(root: string, n = 1) {
  const { state } = await loadProject(root);
  const j = loadJourneys(root).journeys.find((x) => x.id === J(n))!;
  const p = projectJourney(state, j);
  return { p, s: deriveJourneyState(j, p) };
}

describe("T-572 A: records and lookup", () => {
  it("a bad file is a warning and the rest loads: invalid JSON, schema, a file name that is not its id", async () => {
    const root = await board([], [journey(1, []), journey(2, [])], [
      ["journeys/j-0000000000000003.json", "{not json"],
      ["journeys/j-0000000000000004.json", JSON.stringify({ id: J(4), title: "x" })],
      ["journeys/j-0000000000000009.json", JSON.stringify(journey(5, []))],
      ["journeys/j-000000000000000a.json", JSON.stringify(journey(2, []))],
    ]);
    const load = loadJourneys(root);
    expect(load.journeys.map((j) => j.id)).toEqual([J(1), J(2)]);
    expect(load.warnings.map((w) => w.reason).sort()).toEqual(["filename", "filename", "parse", "schema"]);
  });
  it("lookup by hash or by one active title (trimmed, case-folded); an ambiguous title is refused; an archived title does not match", async () => {
    const root = await board([], [journey(1, [], { title: "Book a visit" }), journey(2, [], { title: "book a VISIT " }), journey(3, [], { title: "Pay", lifecycle: "archived" })]);
    const js = loadJourneys(root).journeys;
    expect(lookupJourney(js, J(3))).toMatchObject({ kind: "ok" });
    expect(lookupJourney(js, "  BOOK A VISIT")).toMatchObject({ kind: "ambiguous" });
    expect(lookupJourney(js, "pay")).toEqual({ kind: "not-found" });
    const r = await handleJourneyRead(root, { ref: "book a visit" }, "md");
    expect(r.exitCode).not.toBe(0);
    expect(r.output).toContain(J(1));
    expect(r.output).toContain(J(2));
  });
  it("a j- hash is an item reference on the owner page; the integrity scan schema-checks journeys", async () => {
    expect(findRefs(`see ${J(7)}`)).toEqual(["hash id"]);
    const root = await board([], [], [["journeys/j-0000000000000001.json", JSON.stringify({ id: J(1), title: 3 })]]);
    const scan = await scanLedgerIntegrity(root);
    expect(scan.findings.some((f) => f.file.endsWith("j-0000000000000001.json"))).toBe(true);
  });
});

describe("T-572 A: projection (Y4, Z4)", () => {
  it("missing only: Incomplete, no completion claim", async () => {
    const { s } = await stateOf(await board([], [journey(1, ["T-404"])]));
    expect(s.state).toBe("Incomplete");
    expect(s.detail).toContain("1 missing");
  });
  it("archived only, deleted only and duplicate only: No current tickets, with the reasons", async () => {
    const a = await stateOf(await board([delivered("T-1", { lifecycle: "archived" })], [journey(1, ["T-1"])]));
    expect(a.s).toMatchObject({ state: "No current tickets", detail: "left out: 1 archived" });
    const d = await stateOf(await board([delivered("T-1", { lifecycle: "deleted" })], [journey(1, ["T-1"])]));
    expect(d.s.detail).toBe("left out: 1 deleted");
    const root = await board([delivered("T-1")], [journey(1, ["T-1"])], [["tickets/T-1-copy.json", JSON.stringify(delivered("T-1"))]]);
    expect((await stateOf(root)).s).toMatchObject({ state: "No current tickets", detail: "left out: 1 duplicate-id" });
  });
  it("complete plus missing: Incomplete in get and list, never Delivered", async () => {
    const root = await board([delivered("T-1")], [journey(1, ["T-1", "T-404"])]);
    expect((await stateOf(root)).s.state).toBe("Incomplete");
    for (const r of [await handleJourneyRead(root, { ref: J(1) }, "md"), await handleJourneyRead(root, {}, "md")]) {
      expect(r.output).toContain("Incomplete");
      expect(r.output).not.toContain("Delivered");
    }
    expect((await handleJourneyRead(root, { ref: J(1) }, "md")).output).toContain("Unresolved: T-404 (missing)");
  });
  it("a cycle (direct and nested) is unresolved and never hangs", async () => {
    const two = await board([ticket("T-1", { parentTicket: "T-2" }), ticket("T-2", { parentTicket: "T-1" })], [journey(1, ["T-1"])]);
    expect((await stateOf(two)).p.unresolved.map((u) => u.reason)).toContain("cycle");
    const loop = await board([ticket("T-1"), ticket("T-2", { parentTicket: "T-3" }), ticket("T-3", { parentTicket: "T-2" }), ticket("T-5", { parentTicket: "T-2" })], [journey(1, ["T-3"])]);
    const s = (await stateOf(loop)).s;
    expect(s.state).toBe("Incomplete");
    expect(s.detail).toContain("cycle");
  }, 20_000);
  it("overlap: a leaf reached directly and through its umbrella counts once and is not a cycle", async () => {
    const root = await board([ticket("T-1"), delivered("T-2", { parentTicket: "T-1" }), ticket("T-3", { parentTicket: "T-1", status: "inprogress" })], [journey(1, ["T-1", "T-2"])]);
    const { p, s } = await stateOf(root);
    expect(p.leaves.map((t) => t.id).sort()).toEqual(["T-2", "T-3"]);
    expect(p.overlaps).toBe(1);
    expect(p.unresolved).toEqual([]);
    expect(s.state).toBe("In progress");
  });
  it("an umbrella reached twice (directly and through its parent umbrella) is overlap, not a cycle", async () => {
    const root = await board([ticket("T-0"), ticket("T-1", { parentTicket: "T-0" }), delivered("T-2", { parentTicket: "T-1" })], [journey(1, ["T-0", "T-1"])]);
    const { p, s } = await stateOf(root);
    expect(p.unresolved).toEqual([]);
    expect(p.overlaps).toBe(1);
    expect(s.state).toBe("Delivered, not proven");
  });
  it("complete plus an unreadable ticket that could sit under a referenced umbrella: Uncertain, no Delivered", async () => {
    const root = await board([ticket("T-1"), delivered("T-2", { parentTicket: "T-1" })], [journey(1, ["T-1"])], [["tickets/T-9.json", "{broken"]]);
    const { s } = await stateOf(root);
    expect(s.state).toBe("Uncertain");
    expect((await handleJourneyRead(root, { ref: J(1) }, "md")).output).toContain("Unreadable, could belong here: .story/tickets/T-9.json");
    // B6: an unreadable file of UNKNOWN parentage could sit under any ticket, a direct leaf included.
    const direct = await board([delivered("T-2")], [journey(1, ["T-2"])], [["tickets/T-9.json", "{broken"]]);
    expect((await stateOf(direct)).s.state).toBe("Uncertain");
    // Contrast: a known, unrelated parent chain leaves delivery standing.
    const unrelated = await board([delivered("T-2"), ticket("T-50")], [journey(1, ["T-2"])], [["tickets/T-9.json", JSON.stringify({ id: "T-9", parentTicket: "T-50", title: 5 })]]);
    expect((await stateOf(unrelated)).s.state).toBe("Delivered, not proven");
  });
  it("a stored display id that resolves uniquely is walked, and validate names it as not stable", async () => {
    const root = await board([delivered("t-0000000000000001", { displayId: "T-5" })], [journey(1, ["T-5"])]);
    expect((await stateOf(root)).s.state).toBe("Delivered, not proven");
    const { state } = await loadProject(root);
    expect(journeyFindings(root, state).map((f) => f.code)).toContain("journey_noncanonical_child");
  });
  it("display-id reconciliation leaves membership and state unchanged (children store the stable id)", async () => {
    const before = await board([delivered("t-0000000000000001", { displayId: "T-5" })], [journey(1, ["t-0000000000000001"])]);
    const a = await stateOf(before);
    const after = await board([delivered("t-0000000000000001", { displayId: "T-6", previousDisplayIds: ["T-5"] })], [journey(1, ["t-0000000000000001"])]);
    const b = await stateOf(after);
    expect(b.p.leaves.map((t) => t.id)).toEqual(a.p.leaves.map((t) => t.id));
    expect(b.s).toEqual(a.s);
  });
});

describe("T-572 A: derived state (Y3)", () => {
  it("all withdrawn; mixed delivered and withdrawn; all delivered; not started; no tickets", async () => {
    expect((await stateOf(await board([withdrawn("T-1"), withdrawn("T-2")], [journey(1, ["T-1", "T-2"])]))).s).toMatchObject({ state: "Withdrawn", detail: "all 2 parts were withdrawn" });
    expect((await stateOf(await board([delivered("T-1"), withdrawn("T-2")], [journey(1, ["T-1", "T-2"])]))).s).toMatchObject({ state: "Delivered with gaps", detail: "1 delivered, 1 withdrawn" });
    expect((await stateOf(await board([delivered("T-1")], [journey(1, ["T-1"])]))).s.state).toBe("Delivered, not proven");
    expect((await stateOf(await board([ticket("T-1")], [journey(1, ["T-1"])]))).s.state).toBe("Not started");
    expect((await stateOf(await board([], [journey(1, [])]))).s.state).toBe("No tickets");
  });
  it("a pending owner checkpoint is not terminal and is named", async () => {
    const root = await board([delivered("T-1")], []);
    await handleCheckpointEnable("md", root);
    await handleCheckpointCreate({ title: "Decide", owner: "owner", kind: "decision", question: "Ship?" } as never, "md", root);
    const { state } = await loadProject(root);
    const cp = state.tickets.find((t) => t.id !== "T-1")!;
    // Stored complete by hand, still pending: derivesComplete reads the checkpoint, not the status.
    const file = join(root, ".story", "tickets", `${cp.id}.json`);
    const { readFile } = await import("node:fs/promises");
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf-8")), status: "complete", completedDate: DONE }, null, 2));
    await writeFile(join(root, ".story", "journeys", `${J(1)}.json`), JSON.stringify(journey(1, ["T-1", cp.id])));
    const { s } = await stateOf(root);
    expect(s.state).toBe("In progress");
    expect(s.detail).toBe("1 delivered, 0 withdrawn, 0 in progress, 1 not started; waiting on the owner: 1");
  });
});

describe("T-572 A: read commands and validate", () => {
  it("list marks a partial load; JSON carries the diagnostics", async () => {
    const root = await board([delivered("T-1")], [journey(1, ["T-1", "T-404"])], [["journeys/j-0000000000000003.json", "{bad"]]);
    const md = (await handleJourneyRead(root, {}, "md")).output;
    expect(md).toMatch(/^Partial: 1 journey file\(s\) unreadable/);
    const json = JSON.parse((await handleJourneyRead(root, {}, "json")).output);
    expect(json).toMatchObject({ partial: true, total: 1 });
    expect(json.journeys[0]).toMatchObject({ state: "Incomplete", complete: false, unresolved: { shown: [{ ref: "T-404", reason: "missing" }], total: 1, omitted: 0 } });
  });
  it("list hides archived journeys unless --all, and filters by scope", async () => {
    const root = await board([], [journey(1, []), journey(2, [], { lifecycle: "archived" }), journey(3, [], { scope: "after" })]);
    expect(JSON.parse((await handleJourneyRead(root, {}, "json")).output).total).toBe(2);
    expect(JSON.parse((await handleJourneyRead(root, { all: true }, "json")).output).total).toBe(3);
    expect(JSON.parse((await handleJourneyRead(root, { scope: "after" }, "json")).output).total).toBe(1);
  });
  it("validate warns on unreadable files, unresolved and duplicate children, and an ambiguous title", async () => {
    const root = await board([ticket("T-1")], [journey(1, ["T-1", "T-1", "T-404"], { title: "Same" }), journey(2, [], { title: "same" })], [["journeys/j-0000000000000003.json", "{bad"]]);
    const { state } = await loadProject(root);
    const codes = journeyFindings(root, state).map((f) => f.code);
    for (const c of ["journey_unreadable", "journey_unresolved_child", "journey_duplicate_child", "journey_ambiguous_title"]) expect(codes).toContain(c);
    expect(journeyFindings(root, state).every((f) => f.level === "warning")).toBe(true);
  });
});

describe("T-572 A review: B1 to B6", () => {
  it("B3: a delivered ticket whose only child became unreadable is Uncertain; so is unknown ancestry through a missing parent", async () => {
    const lostChild = await board([delivered("T-1")], [journey(1, ["T-1"])], [["tickets/T-9.json", JSON.stringify({ id: "T-9", parentTicket: "T-1", title: 5 })]]);
    expect((await stateOf(lostChild)).s.state).toBe("Uncertain");
    const missingParent = await board([delivered("T-1")], [journey(1, ["T-1"])], [["tickets/T-9.json", JSON.stringify({ id: "T-9", parentTicket: "T-77", title: 5 })]]);
    expect((await stateOf(missingParent)).s.state).toBe("Uncertain");
  });
  it("B4: a symlinked journey file and a symlinked journeys directory are refused, never read", async () => {
    const outside = await mkdtemp(join(tmpdir(), "t572-out-"));
    roots.push(outside);
    await writeFile(join(outside, `${J(8)}.json`), JSON.stringify(journey(8, [])));
    const root = await board([], [journey(1, [])]);
    await symlink(join(outside, `${J(8)}.json`), join(root, ".story", "journeys", `${J(8)}.json`));
    const load = loadJourneys(root);
    expect(load.journeys.map((j) => j.id)).toEqual([J(1)]);
    expect(load.warnings).toEqual([expect.objectContaining({ reason: "containment" })]);
    const root2 = await board([]);
    await rm(join(root2, ".story", "journeys"), { recursive: true });
    await symlink(outside, join(root2, ".story", "journeys"));
    const load2 = loadJourneys(root2);
    expect(load2).toMatchObject({ journeys: [], incomplete: "directory" });
    expect((await handleJourneyRead(root2, {}, "md")).output).toMatch(/^Partial: /);
  });
  it("B5: a large directory stops at the entry budget; lookup by title is refused, list and validate say incomplete", async () => {
    const root = await board([], [journey(1, [], { title: "Only" })]);
    expect(loadJourneys(root, { entries: 3, journeys: 10, bytes: 1 << 20 }).incomplete).toBe(null);
    for (let i = 0; i < 5; i++) await writeFile(join(root, ".story", "journeys", `junk-${i}.txt`), "");
    const small = loadJourneys(root, { entries: 3, journeys: 10, bytes: 1 << 20 });
    expect(small.incomplete).toBe("entries");
    expect(lookupJourney(small.journeys, "Only", false)).toEqual({ kind: "unknown" });
    expect(loadJourneys(root, { entries: 100, journeys: 0, bytes: 1 << 20 }).incomplete).toBe("journeys");
    expect(loadJourneys(root, { entries: 100, journeys: 10, bytes: 10 }).incomplete).toBe("bytes");
    for (let i = 0; i < 5000; i++) await writeFile(join(root, ".story", "journeys", `pad-${i}.txt`), "");
    const r = await handleJourneyRead(root, { ref: "Only" }, "md");
    expect(r.exitCode).not.toBe(0);
    expect(r.output).toContain("stopped early (entries limit)");
    expect((await handleJourneyRead(root, {}, "md")).output).toContain("Partial: the journey scan stopped early");
    const { state } = await loadProject(root);
    expect(journeyFindings(root, state).map((f) => f.code)).toContain("journey_scan_incomplete");
  }, 60_000);
  it("B1: many journeys over one large umbrella stay inside the byte budget in both formats, with exact counts", async () => {
    const kids = Array.from({ length: 200 }, (_, i) => delivered(`T-${100 + i}`, { parentTicket: "T-1" }));
    const js = Array.from({ length: 150 }, (_, i) => journey(i + 1, ["T-1"], { title: `Journey number ${i + 1} ${"w".repeat(150)}` }));
    const root = await board([ticket("T-1"), ...kids], js);
    const md = (await handleJourneyRead(root, {}, "md")).output;
    expect(Buffer.byteLength(md)).toBeLessThanOrEqual(JOURNEY_READ_LIMITS.bytes);
    expect(md).toMatch(/- \d+ more journeys not shown \(of 150; output limit\)/);
    const tight = (await handleJourneyRead(root, {}, "md", { ...JOURNEY_READ_LIMITS, bytes: 4096 })).output;
    expect(Buffer.byteLength(tight)).toBeLessThanOrEqual(4096);
    expect(tight).toMatch(/- \d+ more journeys not shown \(of 150; output limit\)/);
    const one = (await handleJourneyRead(root, { ref: J(1) }, "md")).output;
    expect(one).toContain("Tickets (200): ");
    expect(one).toContain("150 more not shown");
    const json = (await handleJourneyRead(root, {}, "json")).output;
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(JOURNEY_READ_LIMITS.bytes);
    const parsed = JSON.parse(json);
    expect(parsed.total).toBe(150);
    expect(parsed.omitted).toBe(150 - parsed.journeys.length);
    expect(parsed.journeys[0].leaves).toMatchObject({ total: 200, omitted: 150 });
    const same = await board([], Array.from({ length: 30 }, (_, i) => journey(i + 1, [], { title: "Same" })));
    const amb = (await handleJourneyRead(same, { ref: "same" }, "md")).output;
    expect(amb).toContain("matches 30 active journeys");
    expect(amb).toContain("- 10 more not shown");
  }, 60_000);
  it("B2: file names in warnings are one escaped line", async () => {
    const root = await board([], [], [["journeys/bad\nline\u001b.json", "{"]]);
    const md = (await handleJourneyRead(root, {}, "md")).output;
    expect(md).not.toContain("\u001b");
    const line = md.split("\n").find((l) => l.startsWith("- .story/journeys/bad"))!;
    expect(line).toBeDefined();
    expect(line).toContain("line");
  });
  it("C-pre-1: a dangling journeys symlink is a containment warning and Partial, never an empty complete result", async () => {
    const root = await board([]);
    await rm(join(root, ".story", "journeys"), { recursive: true });
    await symlink(join(root, "nowhere"), join(root, ".story", "journeys"));
    const load = loadJourneys(root);
    expect(load).toMatchObject({ journeys: [], incomplete: "directory" });
    expect(load.warnings[0]).toMatchObject({ reason: "containment" });
    expect((await handleJourneyRead(root, {}, "md")).output).toMatch(/^Partial: /);
  });
  it("C-pre-2: stored child references in validate messages are one escaped line", async () => {
    const bad = "T-9\n\u001b[31mX";
    const root = await board([], [journey(1, [bad, bad])]);
    const { state } = await loadProject(root);
    const msgs = journeyFindings(root, state).filter((f) => f.entity === J(1)).map((f) => f.message);
    expect(msgs.length).toBeGreaterThanOrEqual(2);
    for (const m of msgs) {
      expect(m).not.toContain("\n");
      expect(m).not.toContain("\u001b");
    }
  });
  it("C-pre-1: an unlistable .story (lstat fails, not ENOENT) is Partial, never an empty complete result", async () => {
    const root = await board([], [journey(1, [])]);
    const story = join(root, ".story");
    await chmod(story, 0o600);
    try {
      expect(loadJourneys(root)).toMatchObject({ journeys: [], incomplete: "directory" });
    } finally {
      await chmod(story, 0o755);
    }
  });
});

describe("T-572 D: coverage", () => {
  const cov = async (root: string, args: { phase?: string; limit?: number } = {}, limits = JOURNEY_COVERAGE_LIMITS) => {
    const md = (await handleJourneyCoverage(root, args, "md", limits)).output;
    const json = JSON.parse((await handleJourneyCoverage(root, args, "json", limits)).output);
    return { md, json };
  };

  it("counts tickets in no active release journey; umbrella and direct overlap counts once; after and not-in journeys do not cover", async () => {
    const root = await board(
      [ticket("T-1", { type: "feature" }), ticket("T-2", { parentTicket: "T-1" }), ticket("T-3", { parentTicket: "T-1" }), ticket("T-4"), ticket("T-5"), ticket("T-6"), ticket("T-7")],
      [journey(1, ["T-1", "T-2"]), journey(2, ["T-4"], { scope: "after" }), journey(3, ["T-5"], { scope: "not-in" }), journey(4, ["T-6"], { lifecycle: "archived" }), journey(5, [])],
    );
    const { md, json } = await cov(root);
    expect(json.partial).toBe(false);
    expect(json.eligible).toBe(6);
    expect(json.uncoveredTotal).toBe(4);
    expect(json.uncovered.map((t: { id: string }) => t.id)).toEqual(["T-4", "T-5", "T-6", "T-7"]);
    expect(json.uncoveredInAfter).toBe(1);
    expect(json.uncoveredInNotIn).toBe(1);
    expect(json.byScope).toEqual([{ scope: "release", journeys: 2, tickets: 2 }, { scope: "after", journeys: 1, tickets: 1 }, { scope: "not-in", journeys: 1, tickets: 1 }]);
    expect(json.emptyJourneys.total).toBe(1);
    expect(json.notCounted.total).toBe(3);
    expect(md).toContain("- Tickets in no release journey: 4\n");
    expect(md).toContain(`- ${J(5)}: Journey 5`);
    expect(md).toMatch(/### Not counted[\s\S]*\[after\][\s\S]*\[not-in\][\s\S]*\[release, archived\]/);
  });

  it("every ticket covered and nothing partial says so; the 33-gap shape gives exactly 33", async () => {
    const all = await board([ticket("T-1"), ticket("T-2")], [journey(1, ["T-1", "T-2"])]);
    expect((await cov(all)).md).toContain("Every counted ticket is in a release journey.");
    const ts = Array.from({ length: 40 }, (_, i) => ticket(`T-${i + 1}`));
    const gap = await board(ts, [journey(1, ts.slice(0, 7).map((t) => t.id as string))]);
    expect((await cov(gap)).json.uncoveredTotal).toBe(33);
  });

  it("partial: an unreadable journey, a conflicted journey, an unreadable ticket, an incomplete counted journey each mark it, and zero never reads as full coverage", async () => {
    const cases: [string, Raw[], Raw[], [string, string][], RegExp][] = [
      ["unreadable journey", [ticket("T-1")], [journey(1, ["T-1"])], [["journeys/j-0000000000000009.json", "{"]], /1 journey file\(s\) unreadable/],
      ["conflicted journey", [ticket("T-1")], [journey(1, ["T-1"]), journey(2, [], { _conflicts: [{ fieldPath: "/notes", field: "notes", kind: "field", base: "a", ours: "b", theirs: "c" }] })], [], /1 journey\(s\) with unresolved merge conflicts/],
      ["unreadable ticket", [ticket("T-1")], [journey(1, ["T-1"])], [["tickets/T-9.json", "{"]], /1 ticket file\(s\) unreadable/],
      ["incomplete journey", [ticket("T-1")], [journey(1, ["T-1", "T-404"])], [], /1 counted journey\(s\) incomplete/],
    ];
    for (const [name, ts, js, raw, reason] of cases) {
      const root = await board(ts, js, raw);
      const { md, json } = await cov(root);
      expect(json.partial, name).toBe(true);
      expect(md, name).toMatch(/^## Journey coverage \| partial/);
      expect(md, name).toMatch(reason);
      expect(md, name).toContain("found in what was read (partial, not a full count)");
      expect(md, name).not.toContain("Every counted ticket is in a release journey.");
    }
  });

  it("partial: a counted journey whose umbrella could hold an unreadable ticket is named as uncertain", async () => {
    const root = await board([ticket("T-1"), delivered("T-2", { parentTicket: "T-1" }), ticket("T-3")], [journey(1, ["T-1"])], [["tickets/T-9.json", "{broken"]]);
    const { md, json } = await cov(root);
    expect(json.partial).toBe(true);
    expect(md).toContain("1 counted journey(s) uncertain (an unreadable ticket could belong)");
    expect(json.partialReasons).toContain("1 counted journey(s) uncertain (an unreadable ticket could belong)");
  });

  it("J1: one byte budget over all three lists: full journey lists with multibyte titles and zero uncovered tickets still fit, naming each omission", async () => {
    const cjk = "\u65c5".repeat(200);
    const js = [
      ...Array.from({ length: 50 }, (_, i) => journey(i + 1, [], { title: `${cjk} ${i}` })),
      ...Array.from({ length: 50 }, (_, i) => journey(i + 51, [], { title: `${cjk} a${i}`, scope: "after" })),
    ];
    const root = await board([], js);
    const json = (await handleJourneyCoverage(root, {}, "json")).output;
    expect(Buffer.byteLength(json, "utf-8")).toBeLessThanOrEqual(JOURNEY_COVERAGE_LIMITS.bytes);
    const parsed = JSON.parse(json);
    expect(parsed.uncoveredTotal).toBe(0);
    expect(parsed.truncated).toBe(true);
    expect(parsed.emptyJourneys.total).toBe(50);
    expect(parsed.notCounted.total).toBe(50);
    expect(parsed.notCounted.omitted).toBeGreaterThan(0);
    expect(parsed.notCounted.shown.length + parsed.notCounted.omitted).toBe(50);
    expect(parsed.emptyJourneys.shown.length + parsed.emptyJourneys.omitted).toBe(50);
    const md = (await handleJourneyCoverage(root, {}, "md")).output;
    expect(Buffer.byteLength(md, "utf-8")).toBeLessThanOrEqual(JOURNEY_COVERAGE_LIMITS.bytes);
    expect(md).toContain("- Release journeys with no current tickets: 50");
    expect(md).toContain("- Not counted (after, not-in, archived or deleted): 50");
    // A tight budget cuts every list, each with its own notice; the totals stay.
    const tight = (await handleJourneyCoverage(root, {}, "md", { ...JOURNEY_COVERAGE_LIMITS, bytes: 4096 })).output;
    expect(Buffer.byteLength(tight, "utf-8")).toBeLessThanOrEqual(4096);
    expect(tight.match(/more not shown \(output limit\)/g)?.length).toBe(2);
    const tj = JSON.parse((await handleJourneyCoverage(root, {}, "json", { ...JOURNEY_COVERAGE_LIMITS, bytes: 8192 })).output);
    expect(tj.emptyJourneys).toMatchObject({ total: 50 });
    expect(tj.emptyJourneys.omitted).toBe(50 - tj.emptyJourneys.shown.length);
    expect(tj.emptyJourneys.omitted).toBeGreaterThan(0);
    expect(tj.notCounted).toMatchObject({ total: 50, omitted: 50, shown: [] });
  });

  it("partial: a stopped scan is carried through", async () => {
    const root = await board([ticket("T-1")], [journey(1, ["T-1"])]);
    for (let i = 0; i < 5005; i++) await writeFile(join(root, ".story", "journeys", `pad-${i}.txt`), "");
    const { md, json } = await cov(root);
    expect(json.partial).toBe(true);
    expect(md).toContain("the journey scan stopped early (entries limit)");
  }, 60_000);

  it("bounded: exact totals first, --limit omission notice, whole-item byte cap, --phase filter and refusals", async () => {
    const ts = Array.from({ length: 600 }, (_, i) => ticket(`T-${i + 1}`, { title: `Ticket ${i + 1} ${"x".repeat(150)}`, phase: i < 100 ? "p1" : null }));
    const js = Array.from({ length: 40 }, (_, i) => journey(i + 1, [`T-${i + 1}`]));
    const root = await board(ts, js, [["roadmap.json", JSON.stringify({ title: "t", date: "2026-01-01", phases: [{ id: "p1", label: "P1", name: "One", description: "" }], blockers: [] })]]);
    const { md, json } = await cov(root);
    expect(json.uncoveredTotal).toBe(560);
    expect(json.uncovered).toHaveLength(50);
    expect(md).toContain("- Tickets in no release journey: 560");
    expect(md).toContain("- ... and 510 more not shown (--limit)");
    const big = (await handleJourneyCoverage(root, { limit: 500 }, "md", { ...JOURNEY_COVERAGE_LIMITS, bytes: 8 * 1024 })).output;
    expect(Buffer.byteLength(big, "utf-8")).toBeLessThanOrEqual(8 * 1024);
    expect(big).toMatch(/- \.\.\. and \d+ more not shown \(output limit\)/);
    expect(big).not.toMatch(/x{150}[^\n]*\n- T-[^\n]*\.\.\.$/);
    const bigJson = JSON.parse((await handleJourneyCoverage(root, { limit: 500 }, "json", { ...JOURNEY_COVERAGE_LIMITS, bytes: 8 * 1024 })).output);
    expect(bigJson.truncated).toBe(true);
    expect(bigJson.uncoveredTotal).toBe(560);
    expect((await cov(root, { phase: "p1" })).json.uncoveredTotal).toBe(60);
    expect((await handleJourneyCoverage(root, { phase: "nope" }, "md")).exitCode).not.toBe(0);
    for (const limit of [0, 501, 1.5]) expect((await handleJourneyCoverage(root, { limit }, "md")).exitCode).not.toBe(0);
  }, 60_000);
});

describe("T-572 D: landing on journey get and list", () => {
  const view = (states: Record<string, string>) => ({
    snapshot: { status: "ok", defaultRef: "refs/heads/main" },
    items: new Map(), commits: new Map(),
    stateOf: (id: string) => (states[id] === "unknown" ? { state: "unknown", reason: "git failed" } : { state: states[id] ?? "none" }),
  });

  it("shows the owner view's landing line per journey with the qualification, from ONE read per render", async () => {
    const root = await board([ticket("T-1"), ticket("T-2"), ticket("T-3")], [journey(1, ["T-1", "T-2"]), journey(2, ["T-3"]), journey(3, [])]);
    let reads = 0;
    const deps = { read: async () => { reads++; return view({ "T-1": "landed", "T-2": "released", "T-3": "built" }) as never; } };
    const md = (await handleJourneyRead(root, {}, "md", JOURNEY_READ_LIMITS, deps)).output;
    expect(reads).toBe(1);
    expect(md).toContain(LANDING_TEXT.qualification);
    expect(md).toContain("Landing: 2 of 2 parts landed or released (1 landed on the local main branch, 1 released by tag); 0 built on a branch, 0 with no matching commit");
    expect(md).toContain("Landing: 0 of 1 parts landed or released");
    expect(md).toContain("Landing: no parts");
    expect(md).not.toMatch(/proven/i);
    const json = JSON.parse((await handleJourneyRead(root, { ref: J(1) }, "json", JOURNEY_READ_LIMITS, deps)).output);
    expect(reads).toBe(2);
    expect(json.landing).toEqual({ basis: "the local main branch", unknown: null, qualification: LANDING_TEXT.qualification });
    expect(json.journeys[0].landing).toEqual({ state: "ok", total: 2, landed: 1, released: 1, built: 0, none: 0 });
  });

  it("an umbrella child lands as its leaves, as the owner view's path does, never as the umbrella itself", async () => {
    const root = await board([ticket("T-1"), ticket("T-2", { parentTicket: "T-1" }), ticket("T-3", { parentTicket: "T-1" })], [journey(1, ["T-1"])]);
    const md = (await handleJourneyRead(root, {}, "md", JOURNEY_READ_LIMITS, { read: async () => view({ "T-1": "landed", "T-2": "landed", "T-3": "none" }) as never })).output;
    expect(md).toContain("Landing: 1 of 2 parts landed or released");
  });

  it("unknown handling matches the owner view: a failed read and one unknown child give unknown with the reason, never zero", async () => {
    const root = await board([ticket("T-1"), ticket("T-2")], [journey(1, ["T-1", "T-2"])]);
    const failed = (await handleJourneyRead(root, {}, "md", JOURNEY_READ_LIMITS, { read: async () => { throw new Error("boom"); } })).output;
    expect(failed).toContain("Landing: unknown (git facts failed)");
    const oneUnknown = (await handleJourneyRead(root, {}, "md", JOURNEY_READ_LIMITS, { read: async () => view({ "T-1": "landed", "T-2": "unknown" }) as never })).output;
    expect(oneUnknown).toContain("Landing: unknown (git failed)");
    const json = JSON.parse((await handleJourneyRead(root, {}, "json", JOURNEY_READ_LIMITS, { read: async () => { throw new Error("boom"); } })).output);
    expect(json.landing).toMatchObject({ basis: null, unknown: "git facts failed" });
    expect(json.journeys[0].landing).toEqual({ state: "unknown", reason: "git facts failed" });
  });

  it("no journeys shown: no git read at all", async () => {
    const root = await board([ticket("T-1")], []);
    let reads = 0;
    await handleJourneyRead(root, {}, "md", JOURNEY_READ_LIMITS, { read: async () => { reads++; return view({}) as never; } });
    expect(reads).toBe(0);
  });
});
