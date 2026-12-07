/**
 * ISS-1434 commit B (plan v2.1 sections 3.2, 3.5, 3.7): attribution, event
 * rows, ordering, grouping, scan bounds and output truncation.
 */
import { describe, expect, it } from "vitest";
import {
  matchSeat, mergeActivity, parseActivityWindow, recordRows, scanNode, writerString,
  type ActivityRow, type RecordInput,
} from "../../src/core/activity.js";

const NOW = new Date("2026-12-07T12:00:00.000Z");
const W = parseActivityWindow("2026-12-06T00:00:00Z", undefined, NOW);
const A = "claude:task-a";
const B = "claude:task-b";
const C = "codex:task-c";
let n = 0;
const input = (kind: RecordInput["kind"], rec: Record<string, unknown>, ref?: string, node = "this"): RecordInput => {
  const r = ref ?? `b1:t-${String(++n).padStart(4, "0")}`;
  return { kind, rec, ref: r, displayId: rec.displayId as string ?? r, node };
};
const rows = (i: RecordInput) => recordRows(i, W);

describe("attribution (3.2)", () => {
  it("R1: created by A and updated by B in the window gives an updated row credited to B, with A kept in alsoInWindow", () => {
    const [r, ...rest] = rows(input("ticket", { createdAt: "2026-12-06T10:00:00Z", createdBy: A, updatedAt: "2026-12-06T11:00:00Z", lastModifiedBy: B }));
    expect(rest).toEqual([]);
    expect(r).toMatchObject({
      change: "updated", writer: B, provenance: { timeSource: "updatedAt", precision: "instant", writerSource: "lastModifiedBy" },
      alsoInWindow: { change: "created", by: A, time: { precision: "instant", field: "createdAt" } },
    });
  });

  it("R2: a creation newer than the update (an update time outside the window) is the creation row; a creation and modifier never swap actors", () => {
    const [r] = rows(input("ticket", { createdAt: "2026-12-06T10:00:00Z", createdBy: A, updatedAt: "2026-12-01T00:00:00Z", lastModifiedBy: B }));
    expect(r).toMatchObject({ change: "created", writer: A, provenance: { writerSource: "createdBy" } });
    expect(r!.alsoInWindow).toBeUndefined();
  });

  it("R3: overlapping day intervals choose the modification, even where the creation day sorts later", () => {
    const [r] = rows(input("issue", { discoveredDate: "2026-12-07", createdBy: A, updatedDate: "2026-12-06", lastModifiedBy: B }));
    expect(r).toMatchObject({ change: "updated", writer: B, provenance: { precision: "day" }, alsoInWindow: { change: "created", by: A } });
  });

  it("R4: a note or lesson update is unattributed (no modifier field), never credited to its creator; a handover is unattributed (no author field)", () => {
    for (const kind of ["note", "lesson"] as const) {
      const [r] = rows(input(kind, { createdDate: "2026-01-01", createdBy: A, updatedAt: "2026-12-06T10:00:00Z" }));
      expect(r).toMatchObject({ change: "updated", writer: null, unattributed: "no modifier field", provenance: { writerSource: "none" } });
    }
    const [h] = rows(input("handover", { filename: "2026-12-06-101500-0a1b2c3d-x.md" }));
    expect(h).toMatchObject({ change: "created", writer: null, unattributed: "no author field" });
    const [e] = rows(input("ticket", { createdAt: "2026-12-06T10:00:00Z" }));
    expect(e).toMatchObject({ writer: null, unattributed: "no createdBy recorded" });
  });

  it("R5: event logs give one row per in-window event with its stored actor", () => {
    const ruling = rows(input("ruling", {
      createdAt: "2026-12-06T09:00:00Z", recordedBy: { client: "claude", id: "task-a" },
      acceptance: { createdAt: "2026-12-06T10:00:00Z", recordedBy: { client: "codex", id: "task-c" } },
      withdrawal: { createdAt: "2026-12-01T10:00:00Z", recordedBy: { client: "codex", id: "task-c" } },
    }));
    expect(ruling.map((r) => [r.change, r.writer, r.eventIndex])).toEqual([["created", A, 0], ["acceptance", C, 1]]);
    const cp = rows(input("checkpoint", { ownerCheckpoint: { history: [
      { event: "created", at: "2026-12-05T10:00:00Z", by: A }, { event: "resolved", at: "2026-12-06T10:00:00Z", by: "owner@example.test" },
    ] } }));
    expect(cp.map((r) => [r.change, r.writer, r.eventIndex])).toEqual([["checkpoint resolved", "owner@example.test", 1]]);
  });

  it("R6: duet events are pen rows; progress, question and report relay worker activity; review, status-demand, cursor and obligations credit no worker", () => {
    const pen = { client: "claude", id: "pen-1" };
    const worker = { client: "claude", id: "worker-1" };
    const ev = (kind: string, at: string) => ({ input: { id: `e-${kind}`, kind }, recordedAt: at });
    const out = rows(input("arrangement", {
      createdDate: "2026-11-01", createdBy: "claude:pen-1",
      communicationReceipts: [{ observedAt: "2026-12-06T08:00:00Z", source: worker, recorder: pen }],
      coordinationCheckpoint: { pen, worker, assignments: [{
        assignee: worker, createdAt: "2026-12-06T08:30:00Z",
        events: ["progress", "question", "report", "review", "cursor", "status-demand", "obligations"].map((k, i) => ev(k, `2026-12-06T09:0${i}:00Z`)),
      }] },
    }));
    for (const r of out) expect(r.writer).toBe("claude:pen-1");
    const relayed = Object.fromEntries(out.map((r) => [r.change, r.relayedWorker ?? null]));
    expect(relayed).toEqual({
      "communication receipt": "claude:worker-1", "assignment created": null,
      "duet progress": "claude:worker-1", "duet question": "claude:worker-1", "duet report": "claude:worker-1",
      "duet review": null, "duet cursor": null, "duet status-demand": null, "duet obligations": null,
    });
  });

  it("R7: a seat matches only on client plus identity anchor; a display name or a bare anchor never does", () => {
    const parties = [{ role: "pen", client: "claude", identityAnchor: "pen-1" }, { role: "worker", client: "codex", identityAnchor: "w-2" }];
    expect(matchSeat("claude:pen-1", parties)?.role).toBe("pen");
    expect(matchSeat("codex:w-2", parties)?.role).toBe("worker");
    for (const bad of ["pen-1", "cpm-1f", "claude:w-2", "Pen One", null]) expect(matchSeat(bad, parties)).toBeUndefined();
    expect(writerString({ client: "codex", id: "w-2" })).toBe("codex:w-2");
    expect(writerString("Free text writer")).toBe("Free text writer");
  });
});

describe("ordering, grouping and bounds (3.5, 3.7)", () => {
  /** The acceptance fixture: three writers on one board. */
  function acceptance(): RecordInput[] {
    return [
      input("ticket", { createdAt: "2026-12-06T10:00:00Z", createdBy: A }, "b1:t-a1"),
      input("ticket", { createdAt: "2026-12-06T11:00:00Z", createdBy: A }, "b1:t-a2"),
      input("issue", { createdAt: "2026-12-06T12:00:00Z", createdBy: A }, "b1:i-a3"),
      input("ticket", { createdAt: "2026-12-06T09:00:00Z", createdBy: B }, "b1:t-b1"),
      input("ticket", { createdAt: "2026-12-06T13:00:00Z", createdBy: B }, "b1:t-b2"),
      input("issue", { createdAt: "2026-12-06T08:00:00Z", createdBy: C }, "b1:i-c1"),
      input("note", { createdDate: "2026-01-01", updatedAt: "2026-12-06T07:00:00Z" }, "b1:n-u1"),
    ];
  }

  it("G1: groups by row count then writer, rows newest first; the unattributed group sorts last among equals", () => {
    const m = mergeActivity([scanNode("this", acceptance(), W, 20_000)]);
    expect(m.writers.items.map((g) => [g.writer, g.count])).toEqual([[A, 3], [B, 2], [C, 1], [null, 1]]);
    expect(m.writers.items[0]!.rows.items.map((r) => r.ref)).toEqual(["b1:i-a3", "b1:t-a2", "b1:t-a1"]);
    expect(m.rowCount).toBe(7);
    expect(m.scans).toEqual([{ node: "this", state: "complete", visited: 7, eventsTruncated: false }]);
  });

  it("G2: ties break by instant before day, then by the board-qualified ref, never by display id", () => {
    const same = "2026-12-06T10:00:00Z";
    const m = mergeActivity([scanNode("this", [
      input("ticket", { createdAt: same, createdBy: A, displayId: "T-001" }, "b1:t-zz"),
      input("ticket", { createdAt: same, createdBy: A, displayId: "T-999" }, "b1:t-aa"),
      input("ticket", { createdDate: "2026-12-06", createdBy: A, displayId: "T-000" }, "b1:t-00"),
    ], W, 20_000)]);
    expect(m.writers.items[0]!.rows.items.map((r) => r.ref)).toEqual(["b1:t-aa", "b1:t-zz", "b1:t-00"]);
    // A true tie: an instant at the day's sort point outranks the day even when the day's ref sorts first.
    const tie = mergeActivity([scanNode("this", [
      input("ticket", { createdDate: "2026-12-06", createdBy: A }, "b1:t-00"),
      input("ticket", { createdAt: "2026-12-06T00:00:00Z", createdBy: A }, "b1:t-zz"),
    ], W, 20_000)]);
    expect(tie.writers.items[0]!.rows.items.map((r) => r.ref)).toEqual(["b1:t-zz", "b1:t-00"]);
  });

  it("G3: a scan at its limit is partial: counts read atLeast, groups are incomplete; 0 is refused", () => {
    const s = scanNode("this", acceptance(), W, 4);
    expect(s).toMatchObject({ state: "partial", visited: 4 });
    const m = mergeActivity([s]);
    expect(m.rowCount).toEqual({ atLeast: 4 });
    for (const g of m.writers.items) {
      expect(g.incomplete).toBe(true);
      expect(typeof g.count === "object").toBe(true);
    }
    expect(scanNode("this", acceptance(), W, 7).state).toBe("complete");
    expect(() => scanNode("this", [], W, 0)).toThrow("maxScan must be a positive whole number.");
  });

  it("G4: truncation is applied once after counting; every list says shown, total and truncated, and totals stay exact", () => {
    const m = mergeActivity([scanNode("this", acceptance(), W, 20_000)], { rows: 4, observations: 100 });
    expect(m.rowCount).toBe(7);
    expect(m.writers.items.map((g) => [g.writer, g.count, g.rows.shown, g.rows.total, g.rows.truncated])).toEqual([[A, 3, 3, 3, false], [B, 2, 1, 2, true]]);
    expect(m.writers).toMatchObject({ shown: 2, total: 4, truncated: true });
    expect(m.observations).toEqual({ items: [], shown: 0, total: 0, truncated: false });
  });

  it("G5: the federation merge keeps rows node-qualified and never merges one writer's groups across nodes", () => {
    const a = scanNode("alpha", [input("ticket", { createdAt: "2026-12-06T10:00:00Z", createdBy: A }, "x:t-1", "alpha")], W, 20_000);
    const b = scanNode("beta", [input("ticket", { createdAt: "2026-12-06T11:00:00Z", createdBy: A }, "y:t-1", "beta")], W, 20_000);
    const m = mergeActivity([a, b]);
    expect(m.writers.items.map((g) => [g.node, g.writer, g.count])).toEqual([["alpha", A, 1], ["beta", A, 1]]);
  });

  it("G6: 1,000 records collect (the plan's target is one second; the measured value is printed, not asserted)", () => {
    const many: RecordInput[] = [];
    for (let i = 0; i < 1000; i++) {
      many.push(input("ticket", { createdAt: `2026-12-06T${String(i % 24).padStart(2, "0")}:00:00Z`, createdBy: [A, B, C][i % 3], updatedAt: "2026-12-06T23:00:00Z", lastModifiedBy: [B, C, A][i % 3] }, `b1:t-${String(i).padStart(5, "0")}`));
    }
    const t0 = performance.now();
    const m = mergeActivity([scanNode("this", many, W, 20_000)]);
    const took = performance.now() - t0;
    console.log(`ISS-1434 G6: 1,000 records in ${took.toFixed(1)} ms`);
    expect(m.rowCount).toBe(1000);
  });
});

describe("review fixes (B1 to B3)", () => {
  const penA = { client: "claude", id: "pen-a" };
  const penB = { client: "claude", id: "pen-b" };
  const wA = { client: "claude", id: "w-a" };
  const wB = { client: "codex", id: "w-b" };
  const REBIND_AT = "2026-12-06T12:00:00Z";
  const ev = (kind: unknown, at: string) => ({ input: { id: "e", kind }, recordedAt: at });
  /** A successor the rebind created: pen and assignee already replaced, pre-rebind events carried. */
  const successor = (role: "pen" | "worker", from: unknown, status = "assigned", at: unknown = REBIND_AT) => input("arrangement", {
    createdDate: "2026-12-06",
    rebind: { role, from, to: role === "pen" ? { client: "claude", identityAnchor: "pen-b" } : { client: "codex", identityAnchor: "w-b" }, recordedBy: penA, at, evidence: "x", penLiveness: "live" },
    coordinationCheckpoint: {
      pen: role === "pen" ? penB : penA, worker: role === "worker" ? wB : wA,
      assignments: [{ assignee: role === "worker" && status !== "resolved" ? wB : wA, status, createdAt: "2026-12-06T09:00:00Z",
        events: [ev("progress", "2026-12-06T10:00:00Z"), ev("report", "2026-12-06T13:00:00Z")] }],
    },
  });
  const duet = (out: ActivityRow[]) => out.filter((r) => r.change !== "rebind" && r.change !== "created").map((r) => [r.change, r.writer, r.unattributed ?? null, r.relayedWorker ?? null, r.relayedWorkerUnattributed ?? null]);

  it("B1a: a pen rebind credits retained pre-rebind events to the pen it names as from, and a post-rebind event to the new pen", () => {
    expect(duet(rows(successor("pen", { client: "claude", identityAnchor: "pen-a" })))).toEqual([
      ["assignment created", "claude:pen-a", null, null, null],
      ["duet progress", "claude:pen-a", null, "claude:w-a", null],
      ["duet report", "claude:pen-b", null, "claude:w-a", null],
    ]);
  });

  it("B1b: a worker rebind relays pre-rebind activity of a carried assignment to the worker it names as from; a resolved assignment keeps its own assignee", () => {
    expect(duet(rows(successor("worker", { client: "claude", identityAnchor: "w-a" })))).toEqual([
      ["assignment created", "claude:pen-a", null, null, null],
      ["duet progress", "claude:pen-a", null, "claude:w-a", null],
      ["duet report", "claude:pen-a", null, "codex:w-b", null],
    ]);
    // The resolved assignment was not carried with a replaced assignee, so its own assignee stands, not the rebind's from.
    expect(duet(rows(successor("worker", { client: "claude", identityAnchor: "w-old" }, "resolved"))).map((r) => r[3])).toEqual([null, "claude:w-a", "claude:w-a"]);
  });

  it("B1c: when the record cannot name the earlier holder, the row reads unattributed: seat rebound after this event", () => {
    expect(duet(rows(successor("pen", { bad: true })))).toEqual([
      ["assignment created", null, "seat rebound after this event", null, null],
      ["duet progress", null, "seat rebound after this event", "claude:w-a", null],
      ["duet report", "claude:pen-b", null, "claude:w-a", null],
    ]);
    expect(duet(rows(successor("worker", { bad: true }))).map((r) => [r[3], r[4]])).toEqual([[null, null], [null, "seat rebound after this event"], ["codex:w-b", null]]);
    // A rebind whose time cannot be read places no carried event.
    expect(duet(rows(successor("pen", { client: "claude", identityAnchor: "pen-a" }, "assigned", "garbage"))).map((r) => r[2])).toEqual(["seat rebound after this event", "seat rebound after this event", "seat rebound after this event"]);
  });

  it("B2: a long event history is appended without overflowing, and the event budget marks the scan partial with events truncated", () => {
    const history = Array.from({ length: 300_000 }, (_, i) => ({ event: "changed", at: "2026-12-06T10:00:00Z", by: `claude:x-${i % 7}` }));
    const big = input("checkpoint", { ownerCheckpoint: { history } }, "b1:c-big");
    const full = scanNode("this", [big], W, 20_000, 1_000_000);
    expect(full).toMatchObject({ state: "complete", eventsTruncated: false });
    expect(full.rows.length).toBe(300_000);
    const cut = scanNode("this", [big, input("ticket", { createdAt: "2026-12-06T10:00:00Z", createdBy: A }, "b1:t-after")], W, 20_000, 1_000);
    expect(cut).toMatchObject({ state: "partial", eventsTruncated: true, visited: 1 });
    expect(cut.rows.length).toBe(1_000);
    const m = mergeActivity([cut]);
    expect(m.rowCount).toEqual({ atLeast: 1_000 });
    expect(m.scans[0]).toMatchObject({ eventsTruncated: true });
    // Exactly the budget is not truncation.
    expect(scanNode("this", [input("checkpoint", { ownerCheckpoint: { history: history.slice(0, 5) } })], W, 20_000, 5)).toMatchObject({ state: "complete", eventsTruncated: false });
    expect(() => scanNode("this", [], W, 1, 0)).toThrow("maxEvents must be a positive whole number.");
  });

  it("B3: a malformed event label falls back instead of throwing, for arrangement and checkpoint events", () => {
    const bad = { toString: null };
    const cp = rows(input("checkpoint", { ownerCheckpoint: { history: [{ event: bad, at: "2026-12-06T10:00:00Z", by: A }] } }));
    expect(cp.map((r) => r.change)).toEqual(["checkpoint event"]);
    const arr = rows(input("arrangement", { createdDate: "2026-11-01", coordinationCheckpoint: { pen: penA, worker: wA, assignments: [
      { assignee: wA, status: "assigned", createdAt: "2026-11-01T00:00:00Z", events: [ev(bad, "2026-12-06T10:00:00Z"), ev(7, "2026-12-06T11:00:00Z")] },
    ] } }));
    expect(arr.map((r) => [r.change, r.relayedWorker ?? null])).toEqual([["duet event", null], ["duet event", null]]);
  });
});

/** Keeps the row type honest for readers of this file. */
export type _Row = ActivityRow;
