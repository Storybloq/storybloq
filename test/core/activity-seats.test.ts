/**
 * ISS-1434 commit C3a: silent seats (plan v2.1 section 3.3, the pen's option
 * (a) ruling). Arrangements are built through the real coordination, rebind
 * and rotation paths unless a row says otherwise.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { initProject } from "../../src/core/init.js";
import { writeArrangementUnlocked, loadArrangementsSafe } from "../../src/core/arrangement-loader.js";
import { coordinateDuet, rebindArrangement, rotateArrangement } from "../../src/core/duet-coordination.js";
import type { DuetOperation } from "../../src/models/duet.js";
import { parseActivityWindow, type EventBudget, type RecordInput } from "../../src/core/activity.js";
import { classifySeats, EVENT_LIMITS, SEAT_REASONS } from "../../src/core/activity-seats.js";

vi.setConfig({ testTimeout: 30_000 });

const id = "a-0123456789abcdef";
const pen = { client: "codex" as const, id: "pen-task" };
const worker = { client: "codex" as const, id: "worker-task" };
const newPen = { client: "codex" as const, id: "new-pen" };
let root: string;

beforeEach(async () => {
  vi.stubEnv("STORYBLOQ_CLIENT", "codex");
  vi.stubEnv("CODEX_THREAD_ID", "");
  root = await mkdtemp(join(tmpdir(), "activity-seats-"));
  await initProject(root, { name: "seats" });
  await writeArrangementUnlocked({
    id, lifecycle: "active", bounds: ["ISS-1434"],
    parties: [{ role: "pen", client: pen.client, identityAnchor: pen.id }, { role: "worker", client: worker.client, identityAnchor: worker.id }],
    gates: [{ name: "plan-review", ackRole: "pen" }],
    unreachability: { onIrreversibleWork: "hold", onReversibleWork: "proceed" },
    createdDate: "2026-09-10", updatedAt: "2026-09-10T00:00:00.000Z",
  } as any, root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function op(arrangementId: string, caller: string, body: Record<string, unknown>, state: { session: string; revision: number }) {
  const r = await coordinateDuet(root, { id: arrangementId, clientTaskId: caller, expectedSessionId: state.session, expectedRevision: state.revision, ...body } as DuetOperation) as any;
  state.revision = r.state.revision;
  return r;
}
const receipt = (rid: string, nonce: string, destination: typeof pen) =>
  ({ action: "receipt", receipt: { id: rid, nonce, direction: "worker-to-manager", source: worker, destination, mode: "native-return", senderTool: "sender", collectionTool: null, observedAt: new Date().toISOString() } });
const assign = (aid: string) => ({ action: "assign", assignment: { id: aid, scope: "Scope", allowedActions: ["read"], acceptance: ["A1"], nextGate: "pen review" } });
async function started() {
  const s = { session: randomUUID(), revision: 0 };
  const r = await op(id, pen.id, { action: "start", expectedSessionId: null, newSessionId: s.session, mode: "native-return" }, s);
  return { s, nonce: r.state.nonce as string };
}
/** Start, the worker's receipt (the return route assign requires), and one assignment; returns the first instant after it all. */
async function dispatched() {
  const { s, nonce } = await started();
  await op(id, pen.id, receipt("hello", nonce, pen), s);
  await op(id, pen.id, assign("work-1"), s);
  await new Promise((r) => setTimeout(r, 5));
  return { s, after: new Date().toISOString() };
}
const from = (since: string) => parseActivityWindow(since, undefined, new Date(Date.now() + 60_000));
const records = (): RecordInput[] => loadArrangementsSafe(root).arrangements
  .map((a) => ({ kind: "arrangement" as const, rec: a as unknown as Record<string, unknown>, ref: `this:${a.id}`, displayId: a.id, node: "this" }));
const window = () => parseActivityWindow("2026-01-01T00:00:00Z", undefined, new Date(Date.now() + 60_000));
const budget = (left = 200_000): EventBudget => ({ left, exhausted: false });
const seat = (out: ReturnType<typeof classifySeats>, role: string, ref = `this:${id}`) => out.find((x) => x.role === role && x.arrangementRef === ref)!;

describe("silent seats (section 3.3, option (a))", () => {
  it("S1: lists the silent party: dispatched before the window, its assignment still open through it, logs uncompacted and read in full, and nothing from the worker since", async () => {
    const { after } = await dispatched();
    const out = classifySeats(records(), from(after), budget(), new Set(), true);
    expect(seat(out, "worker")).toEqual({ arrangementRef: `this:${id}`, node: "this", role: "worker", identity: "codex:worker-task", state: "silent" });
    expect(seat(out, "pen")).toMatchObject({ state: "unknown", reason: SEAT_REASONS.overwritten });
    // Over a window that includes the dispatch, the receipt shows the worker and the assignment the pen.
    const all = classifySeats(records(), window(), budget(), new Set(), true);
    expect(seat(all, "worker")).toMatchObject({ state: "active", evidence: "a communication receipt it sent" });
    expect(seat(all, "pen")).toMatchObject({ state: "active" });
  });

  it("S2: a progress event recorded for the assignee makes the worker active; a pen-only event kind does not", async () => {
    const { s, after } = await dispatched();
    await op(id, pen.id, { action: "update", assignmentId: "work-1", event: { id: "ob-1", kind: "obligations", penOwes: ["x"] } }, s);
    const one = classifySeats(records(), from(after), budget(), new Set(), true);
    expect(seat(one, "worker").state).toBe("silent");
    expect(seat(one, "pen")).toMatchObject({ state: "active", evidence: "a duet event it recorded" });
    await op(id, pen.id, { action: "update", assignmentId: "work-1", event: { id: "p-1", kind: "progress", content: "half way" } }, s);
    expect(seat(classifySeats(records(), from(after), budget(), new Set(), true), "worker")).toMatchObject({ state: "active", evidence: "a duet progress event" });
  });

  it("S3: a communication receipt in the window names its source, so the worker is active", async () => {
    const { s, nonce } = await started();
    await op(id, pen.id, receipt("hello", nonce, pen), s);
    expect(seat(classifySeats(records(), window(), budget(), new Set(), true), "worker")).toMatchObject({ state: "active", evidence: "a communication receipt it sent" });
  });

  it("S4: no assignment overlapping the window means the logs cannot show silence; the pen is never silent", async () => {
    await started();
    const out = classifySeats(records(), window(), budget(), new Set(), true);
    expect(seat(out, "worker")).toMatchObject({ state: "unknown", reason: SEAT_REASONS.noLog });
    expect(seat(out, "pen")).toMatchObject({ state: "unknown", reason: SEAT_REASONS.overwritten });
  });

  it("S5: a partial record scan or a cut evidence read leaves the seat unknown, and the cut is charged", async () => {
    const { after } = await dispatched();
    expect(seat(classifySeats(records(), from(after), budget(), new Set(), false), "worker")).toMatchObject({ state: "unknown", reason: SEAT_REASONS.partial });
    // Cut after both parties: every seat unknown, evidence found before the cut included.
    const b = budget(3);
    const cut = classifySeats(records(), from(after), b, new Set(["codex:pen-task"]), true);
    expect(cut.map((x) => [x.role, x.state, x.reason])).toEqual([["pen", "unknown", SEAT_REASONS.partial], ["worker", "unknown", SEAT_REASONS.partial]]);
    expect(b.exhausted).toBe(true);
    // Cut inside the parties list: the unread ones are one named unknown entry.
    const one = classifySeats(records(), from(after), budget(1), new Set(), true);
    expect(one.map((x) => [x.role, x.state, x.reason])).toEqual([["parties not read", "unknown", SEAT_REASONS.partial], ["pen", "unknown", SEAT_REASONS.partial]]);
  });

  it("S6: an attributed row matches by client and anchor only", async () => {
    const { after } = await dispatched();
    expect(seat(classifySeats(records(), from(after), budget(), new Set(["claude:worker-task", "worker-task"]), true), "worker").state).toBe("silent");
    expect(seat(classifySeats(records(), from(after), budget(), new Set(["codex:worker-task"]), true), "worker")).toMatchObject({ state: "active", evidence: "an attributed row in the window" });
  });

  it("S7: compacted assignment events overlapping the window read unknown, as does an archived assignment resolved in it", () => {
    const base = { id, lifecycle: "active", parties: [{ role: "pen", client: "codex", identityAnchor: "pen-task" }, { role: "worker", client: "codex", identityAnchor: "worker-task" }] };
    const at = new Date().toISOString();
    const compacted = { ...base, coordinationCheckpoint: { pen, worker, assignments: [{ id: "w", compacted: true, status: "resolved", dispatchSessionId: randomUUID(), assignee: worker, createdAt: at, lastWorkerActivityAt: at, events: [] }] } };
    const archived = { ...base, coordinationCheckpoint: { pen, worker, assignments: [], compactedAssignments: [{ id: "w", resolvedAt: at }] } };
    for (const rec of [compacted, archived]) {
      const out = classifySeats([{ kind: "arrangement", rec, ref: `this:${id}`, displayId: id, node: "this" }], window(), budget(), new Set(), true);
      expect(seat(out, "worker")).toMatchObject({ state: "unknown", reason: SEAT_REASONS.compacted });
    }
  });

  it("S8: on a rebound successor, events from before the rebind are evidence for no one; only the new pen's own rebind shows it active", async () => {
    const { s } = await dispatched();
    await op(id, pen.id, { action: "update", assignmentId: "work-1", event: { id: "p-1", kind: "progress", content: "before" } }, s);
    await rm(join(root, ".story", "duet-sessions", id), { recursive: true, force: true });
    const rebound = await rebindArrangement(root, id, { role: "pen", to: newPen.id, evidence: "owner ruled the pen gone", clientTaskId: newPen.id } as any, Date.now()) as any;
    const b = rebound.successorId as string;
    const recs = records();
    const succRec = recs.find((x) => x.ref === `this:${b}`)!;
    // The premise: the successor carries the pre-rebind assignment and its progress event.
    const carried = ((succRec.rec.coordinationCheckpoint as any)?.assignments ?? []) as any[];
    expect(carried.some((a) => a.events?.some((e: any) => e.input.kind === "progress"))).toBe(true);
    const succ = (out: ReturnType<typeof classifySeats>) => out.filter((x) => x.arrangementRef === `this:${b}`);
    const one = succ(classifySeats(recs, window(), budget(), new Set(), true));
    expect(one.find((x) => x.role === "pen")).toMatchObject({ identity: "codex:new-pen", state: "active", evidence: "a rebind it recorded" });
    for (const x of one) expect(["a duet progress event", "a duet event it recorded", "an assignment it created"]).not.toContain(x.evidence);
    // Without its own rebind record, the new pen has only carried events, which leave it unknown.
    const other = { ...succRec, rec: { ...succRec.rec, rebind: { ...(succRec.rec.rebind as object), recordedBy: { client: "claude", id: "owner-task" } } } };
    const two = succ(classifySeats(recs.map((x) => (x === succRec ? other : x)), window(), budget(), new Set(), true));
    expect(two.find((x) => x.role === "pen")).toMatchObject({ identity: "codex:new-pen", state: "unknown", reason: SEAT_REASONS.rebound });
    // The worker is unchanged across a pen rebind; only a copied receipt naming it may show it active, never the carried progress event.
    const w = two.find((x) => x.role === "worker")!;
    // A rebind copies no receipts (checked), so the worker's only in-window entry on the successor is the carried event.
    expect(((succRec.rec.communicationReceipts ?? []) as any[])).toEqual([]);
    expect(w).toMatchObject({ state: "unknown", reason: SEAT_REASONS.rebound });
  });

  it("S9: a successor named by continuedBy with no rebind treats every carried event as unattributable, while a copied receipt stays honest evidence for the same party", async () => {
    const { s } = await dispatched();
    await op(id, pen.id, { action: "update", assignmentId: "work-1", event: { id: "p-1", kind: "progress", content: "carried" } }, s);
    const rotated = await rotateArrangement(root, id, pen.id);
    const c = rotated.successorId;
    const all = loadArrangementsSafe(root).arrangements;
    const rc = all.find((a) => a.id === c)!;
    expect(rc.rebind).toBeUndefined();
    expect(all.some((a) => a.continuedBy === c)).toBe(true);
    // The premise: the rotation copied the receipt and the assignment with its progress event.
    expect((rc.communicationReceipts ?? []).map((x) => x.id)).toContain("hello");
    expect((rc.coordinationCheckpoint?.assignments ?? []).some((a: any) => a.events?.some((e: any) => e.input.kind === "progress"))).toBe(true);
    const recs = records();
    const mine = (r: RecordInput[]) => classifySeats(r, window(), budget(), new Set(), true).filter((x) => x.arrangementRef === `this:${c}`);
    // Holders are unchanged on rotation, so the copied receipt is honest evidence for the parties it names.
    expect(mine(recs)).toEqual([
      expect.objectContaining({ role: "pen", state: "active", evidence: "a communication receipt it recorded" }),
      expect.objectContaining({ role: "worker", state: "active", evidence: "a communication receipt it sent" }),
    ]);
    // Without the receipts, the carried events alone credit no one: both seats read unknown.
    const stripped = recs.map((x) => (x.ref === `this:${c}` ? { ...x, rec: { ...x.rec, communicationReceipts: [] } } : x));
    for (const x of mine(stripped)) expect(x).toMatchObject({ state: "unknown", reason: SEAT_REASONS.rebound });
  });

  it("S11: a worker event before the window is not evidence in it", async () => {
    const { s } = await dispatched();
    await op(id, pen.id, { action: "update", assignmentId: "work-1", event: { id: "p-1", kind: "progress", content: "earlier" } }, s);
    await new Promise((r) => setTimeout(r, 5));
    const later = new Date().toISOString();
    expect(seat(classifySeats(records(), from(later), budget(), new Set(), true), "worker")).toMatchObject({ state: "silent" });
  });

  it("E1a: a successor is never silent: an empty carried assignment, no events in the window, and the rebind time absent or the record named by a continuedBy", async () => {
    const { after } = await dispatched();
    const base = records().find((x) => x.ref === `this:${id}`)!;
    // Premise: the same record, not a successor, reads silent.
    expect(seat(classifySeats([base], from(after), budget(), new Set(), true), "worker").state).toBe("silent");
    const pred = { kind: "arrangement" as const, rec: { id: "a-pred000000000000", lifecycle: "closed", continuedBy: id }, ref: "this:a-pred000000000000", displayId: "a-pred000000000000", node: "this" };
    const named = classifySeats([pred, base], from(after), budget(), new Set(), true);
    expect(seat(named, "worker")).toMatchObject({ state: "unknown", reason: SEAT_REASONS.successor });
    // A rebind without its time does not parse: never silent, and the reason says the evidence is unreadable.
    const noTime = { ...base, rec: { ...base.rec, rebind: { role: "pen", recordedBy: { client: "claude", id: "owner-task" } } } };
    expect(seat(classifySeats([noTime], from(after), budget(), new Set(), true), "worker")).toMatchObject({ state: "unknown", reason: SEAT_REASONS.unreadable });
  });

  it("E1b: coverage needs an assignment of the current worker: a retained assignment of a former worker covers nothing", async () => {
    const { after } = await dispatched();
    const base = records().find((x) => x.ref === `this:${id}`)!;
    const parties = (base.rec.parties as any[]).map((p) => (p.role === "worker" ? { ...p, identityAnchor: "new-worker" } : p));
    const out = classifySeats([{ ...base, rec: { ...base.rec, parties } }], from(after), budget(), new Set(), true);
    expect(seat(out, "worker")).toMatchObject({ identity: "codex:new-worker", state: "unknown", reason: SEAT_REASONS.noLog });
  });

  it("E2: an unreadable log is never read as an empty one: events not an array, an entry not a record, an unreadable event time, a malformed receipt", async () => {
    const { after } = await dispatched();
    const base = records().find((x) => x.ref === `this:${id}`)!;
    const cp = base.rec.coordinationCheckpoint as any;
    const withEvents = (events: unknown) => ({ ...base, rec: { ...base.rec, coordinationCheckpoint: { ...cp, assignments: cp.assignments.map((x: any) => ({ ...x, events })) } } });
    const ok = { input: { id: "p", kind: "obligations" }, recordedAt: "2026-01-02T00:00:00.000Z" };
    for (const r of [
      withEvents("x"),
      withEvents([ok, "x"]),
      withEvents([{ ...ok, recordedAt: "2026-01-02T00:00:00" }]),
      { ...base, rec: { ...base.rec, communicationReceipts: [...(base.rec.communicationReceipts as any[]), { observedAt: "never" }] } },
      { ...base, rec: { ...base.rec, coordinationCheckpoint: { ...cp, assignments: "x" } } },
      // An assignment whose stored shape does not parse (a malformed assignee), and an archived entry with a field its schema forbids.
      { ...base, rec: { ...base.rec, coordinationCheckpoint: { ...cp, assignments: cp.assignments.map((x: any) => ({ ...x, assignee: { client: "codex" } })) } } },
      { ...base, rec: { ...base.rec, coordinationCheckpoint: { ...cp, compactedAssignments: [{ id: "old", resolvedAt: "2026-01-02T00:00:00.000Z", note: "x" }] } } },
    ]) {
      expect(seat(classifySeats([r], from(after), budget(), new Set(), true), "worker")).toMatchObject({ state: "unknown", reason: SEAT_REASONS.unreadable });
    }
    // Premise: well-formed events from before the window keep the seat silent.
    expect(seat(classifySeats([withEvents([ok])], from(after), budget(), new Set(), true), "worker").state).toBe("silent");
  });

  it("E3: a small budget cannot traverse a large parties array", () => {
    let reads = 0;
    const big = new Proxy(new Array(1_000_000).fill({ role: "worker", client: "codex", identityAnchor: "w" }), {
      get(t, k, r) { if (typeof k === "string" && /^\d+$/.test(k)) reads++; return Reflect.get(t, k, r); },
    });
    const rec = { id, lifecycle: "active", parties: big };
    const b = budget(10);
    const out = classifySeats([{ kind: "arrangement", rec, ref: `this:${id}`, displayId: id, node: "this" }], window(), b, new Set(), true);
    expect(reads).toBeLessThanOrEqual(10);
    expect(b.exhausted).toBe(true);
    expect(out[0]).toMatchObject({ role: "parties not read", state: "unknown", reason: SEAT_REASONS.partial });
    expect(out.every((x) => x.state === "unknown")).toBe(true);
    // The rebind read is charged too: a budget that covers only the parties cuts before it.
    const rebound = { id, lifecycle: "active", parties: [{ role: "pen", client: "codex", identityAnchor: "pen-task" }, { role: "worker", client: "codex", identityAnchor: "worker-task" }],
      rebind: { role: "pen", from: { client: "codex", identityAnchor: "old-pen" }, to: { client: "codex", identityAnchor: "pen-task" }, evidence: "owner ruled", recordedBy: { client: "codex", id: "pen-task" }, penLiveness: "not-observed-locally", at: new Date().toISOString() } };
    const r2 = classifySeats([{ kind: "arrangement", rec: rebound, ref: `this:${id}`, displayId: id, node: "this" }], window(), budget(2), new Set(), true);
    expect(r2.map((x) => [x.role, x.state, x.reason])).toEqual([["pen", "unknown", SEAT_REASONS.partial], ["worker", "unknown", SEAT_REASONS.partial]]);
    expect(seat(classifySeats([{ kind: "arrangement", rec: rebound, ref: `this:${id}`, displayId: id, node: "this" }], window(), budget(3), new Set(), true), "pen")).toMatchObject({ state: "active", evidence: "a rebind it recorded" });
  });

  it("F1/F2: an entry that does not parse under its stored schema makes the evidence unreadable; valid evidence elsewhere still shows a seat active", async () => {
    const { after } = await dispatched();
    const base = records().find((x) => x.ref === `this:${id}`)!;
    const cp = base.rec.coordinationCheckpoint as any;
    const now = new Date(Date.now() + 1000).toISOString();
    const withEvent = (input: unknown) => ({ ...base, rec: { ...base.rec, coordinationCheckpoint: { ...cp, assignments: cp.assignments.map((x: any) => ({ ...x, events: [{ input, recordedAt: now }] })) } } });
    const good = (base.rec.communicationReceipts as any[])[0];
    const withReceipt = (r: Record<string, unknown>) => ({ ...base, rec: { ...base.rec, communicationReceipts: [{ ...good, observedAt: now, ...r }] } });
    const { recorder: _r, ...noRecorder } = good;
    const { source: _s, ...noSource } = good;
    const cases: [string, RecordInput][] = [
      ["event input without kind", withEvent({ id: "e1" })],
      ["event with a non-string kind", withEvent({ id: "e1", kind: 7 })],
      ["receipt without source", { ...base, rec: { ...base.rec, communicationReceipts: [{ ...noSource, observedAt: now }] } }],
      ["receipt with a malformed source", withReceipt({ source: { client: "codex" } })],
      ["receipt without recorder", { ...base, rec: { ...base.rec, communicationReceipts: [{ ...noRecorder, observedAt: now }] } }],
    ];
    for (const [name, r] of cases) {
      const out = classifySeats([r], from(after), budget(), new Set(), true);
      expect(seat(out, "worker"), name).toMatchObject({ state: "unknown", reason: SEAT_REASONS.unreadable });
      expect(seat(out, "pen"), name).toMatchObject({ state: "unknown", reason: SEAT_REASONS.unreadable });
    }
    // Premise: the same shapes made valid show the parties active.
    expect(seat(classifySeats([withEvent({ id: "e1", kind: "progress" })], from(after), budget(), new Set(), true), "worker")).toMatchObject({ state: "active", evidence: "a duet progress event" });
    expect(seat(classifySeats([withReceipt({})], from(after), budget(), new Set(), true), "worker")).toMatchObject({ state: "active", evidence: "a communication receipt it sent" });
    // Valid positive evidence from another entry still counts beside an unreadable one.
    const mixed = { ...withEvent({ id: "e1" }), rec: { ...withEvent({ id: "e1" }).rec, communicationReceipts: [{ ...good, observedAt: now }] } };
    const m = classifySeats([mixed], from(after), budget(), new Set(), true);
    expect(seat(m, "worker")).toMatchObject({ state: "active", evidence: "a communication receipt it sent" });
  });

  it("H1: the constraints the shell parse drops are restored: a compacted assignment with two valid events, a cursor event, a duplicate id", async () => {
    // The limits come from the schemas: compacted holds at most one event, the full shape is unbounded.
    expect(EVENT_LIMITS).toEqual({ full: { min: 0, max: Infinity }, compacted: { min: 0, max: 1 } });
    const { after } = await dispatched();
    const base = records().find((x) => x.ref === `this:${id}`)!;
    const cp = base.rec.coordinationCheckpoint as any;
    const now = new Date(Date.now() + 1000).toISOString();
    const progress = (eid: string) => ({ input: { id: eid, kind: "progress" }, recordedAt: now });
    const compacted = (events: unknown[]) => ({ id: "old-work", compacted: true, status: "resolved", dispatchSessionId: randomUUID(), assignee: worker, createdAt: now, lastWorkerActivityAt: now, events });
    // The open assignment stays; a compacted one is added beside it.
    const withCompacted = (events: unknown[]) => ({ ...base, rec: { ...base.rec, coordinationCheckpoint: { ...cp, assignments: [...cp.assignments, compacted(events)] } } });
    const two = classifySeats([withCompacted([progress("e1"), progress("e2")])], from(after), budget(), new Set(), true);
    expect(seat(two, "worker")).toMatchObject({ state: "unknown", reason: SEAT_REASONS.unreadable });
    expect(seat(two, "pen")).toMatchObject({ state: "unknown", reason: SEAT_REASONS.unreadable });
    // Premise: one event is within the limit and is evidence.
    expect(seat(classifySeats([withCompacted([progress("e1")])], from(after), budget(), new Set(), true), "worker")).toMatchObject({ state: "active", evidence: "a duet progress event" });
    // A cursor event in a tracked assignment: the whole assignment is unreadable, its progress event included.
    const cursor = { ...base, rec: { ...base.rec, coordinationCheckpoint: { ...cp, assignments: cp.assignments.map((x: any) => ({ ...x, events: [progress("e1"), { input: { id: "c", kind: "cursor", cursor: "x" }, recordedAt: now }] })) } } };
    expect(seat(classifySeats([cursor], from(after), budget(), new Set(), true), "worker")).toMatchObject({ state: "unknown", reason: SEAT_REASONS.unreadable });
    // An id both live and archived.
    const dup = { ...base, rec: { ...base.rec, coordinationCheckpoint: { ...cp, compactedAssignments: [{ id: "work-1", resolvedAt: "2026-01-02T00:00:00.000Z" }] } } };
    expect(seat(classifySeats([dup], from(after), budget(), new Set(), true), "worker")).toMatchObject({ state: "unknown", reason: SEAT_REASONS.unreadable });
  });

  it("I1: assignment evidence is all or nothing per arrangement: duplicates in either order, and a violation in one assignment, discard every assignment's evidence; independent evidence stays", async () => {
    const { after } = await dispatched();
    const base = records().find((x) => x.ref === `this:${id}`)!;
    const cp = base.rec.coordinationCheckpoint as any;
    const now = new Date(Date.now() + 1000).toISOString();
    const progress = (eid: string) => ({ input: { id: eid, kind: "progress" }, recordedAt: now });
    const live = cp.assignments[0];
    const other = { ...live, assignee: { client: "codex", id: "someone-else" }, events: [progress("o1")] };
    const mine = { ...live, events: [progress("m1")] };
    const at = (assignments: unknown[], compactedAssignments?: unknown[]) => ({ ...base, rec: { ...base.rec, coordinationCheckpoint: { ...cp, assignments, ...(compactedAssignments ? { compactedAssignments } : {}) } } });
    const read = (r: RecordInput) => seat(classifySeats([r], from(after), budget(), new Set(), true), "worker");
    // Conflicting assignees under one id, in-window progress on both, both orders.
    expect(read(at([other, mine]))).toMatchObject({ state: "unknown", reason: SEAT_REASONS.unreadable });
    expect(read(at([mine, other]))).toMatchObject({ state: "unknown", reason: SEAT_REASONS.unreadable });
    // A live assignment and an archived tombstone with one id, both orders of discovery (the archive alone, then with a second live one first).
    expect(read(at([mine], [{ id: "work-1", resolvedAt: "2026-01-02T00:00:00.000Z" }]))).toMatchObject({ state: "unknown", reason: SEAT_REASONS.unreadable });
    const tomb = { ...mine, input: { ...mine.input, id: "work-0" } };
    expect(read(at([tomb, mine], [{ id: "work-0", resolvedAt: "2026-01-02T00:00:00.000Z" }]))).toMatchObject({ state: "unknown", reason: SEAT_REASONS.unreadable });
    // Premise: the valid assignment alone is evidence.
    expect(read(at([mine]))).toMatchObject({ state: "active", evidence: "a duet progress event" });
    // A violation in a different assignment discards the valid one's progress, in either position.
    const broken = { ...live, input: { ...live.input, id: "work-2" }, events: [{ input: { id: "b" }, recordedAt: now }] };
    expect(read(at([mine, broken]))).toMatchObject({ state: "unknown", reason: SEAT_REASONS.unreadable });
    expect(read(at([broken, mine]))).toMatchObject({ state: "unknown", reason: SEAT_REASONS.unreadable });
    // A valid receipt is independent evidence and still shows the worker active.
    const good = (base.rec.communicationReceipts as any[])[0];
    const withReceipt = { ...at([mine, broken]), rec: { ...at([mine, broken]).rec, communicationReceipts: [{ ...good, observedAt: now }] } };
    expect(read(withReceipt)).toMatchObject({ state: "active", evidence: "a communication receipt it sent" });
  });

  it("S10: a closed arrangement has no seats", () => {
    const rec = { id, lifecycle: "closed", parties: [{ role: "worker", client: "codex", identityAnchor: "worker-task" }] };
    expect(classifySeats([{ kind: "arrangement", rec, ref: `this:${id}`, displayId: id, node: "this" }], window(), budget(), new Set(), true)).toEqual([]);
  });
});
