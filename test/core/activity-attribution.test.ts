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
    expect(m.scans).toEqual([{ node: "this", state: "complete", visited: 7, eventsTruncated: false, carriedUnverified: 0 }]);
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
  const ev = (kind: unknown, at: string, id = "e") => ({ input: { id, kind }, recordedAt: at });
  type Ev = [id: string, kind: string, at: string];
  /** An arrangement with one assignment "as1"; a rebind when `rebind` is given. */
  const arr = (id: string, o: { pen: object; worker: object; assignee?: object; status?: string; events: Ev[]; continuedBy?: string; rebind?: { role: "pen" | "worker"; at: unknown } }) => input("arrangement", {
    id, createdDate: "2026-11-01",
    ...(o.continuedBy ? { continuedBy: o.continuedBy } : {}),
    ...(o.rebind ? { rebind: { role: o.rebind.role, from: { client: "claude", identityAnchor: "x" }, to: { client: "claude", identityAnchor: "y" }, recordedBy: penA, at: o.rebind.at, evidence: "x", penLiveness: "live" } } : {}),
    coordinationCheckpoint: { pen: o.pen, worker: o.worker, assignments: [{
      input: { id: "as1" }, assignee: o.assignee ?? o.worker, status: o.status ?? "assigned", createdAt: "2026-12-06T09:00:00Z",
      events: o.events.map(([eid, k, at]) => ev(k, at, eid)),
    }] },
  }, `b1:${id}`);
  const E1: Ev = ["e1", "progress", "2026-12-06T10:00:00Z"];
  const E2: Ev = ["e2", "report", "2026-12-06T13:00:00Z"];
  const AT = "2026-12-06T12:00:00Z";
  const view = (rs: readonly ActivityRow[]) => rs.filter((r) => r.change.startsWith("duet") || r.change === "assignment created")
    .map((r) => [r.ref, r.change, r.writer, r.unattributed ?? null, r.relayedWorker ?? r.relayedWorkerUnattributed ?? null]).sort((x, y) => String(x[0]).localeCompare(String(y[0])) || String(x[1]).localeCompare(String(y[1])));
  const scan = (recs: RecordInput[], maxEvents?: number) => scanNode("this", recs, W, 20_000, maxEvents);
  const UNREAD = "carried from a predecessor arrangement that could not be read";

  it("B1a: a pen rebind with its predecessor read: carried events appear once, on the predecessor, credited to its own pen", () => {
    const s1 = scan([
      arr("a-p", { pen: penA, worker: wA, events: [E1], continuedBy: "a-s" }),
      arr("a-s", { pen: penB, worker: wA, events: [E1, E2], rebind: { role: "pen", at: AT } }),
    ]);
    expect(view(s1.rows)).toEqual([
      ["b1:a-p", "assignment created", "claude:pen-a", null, null],
      ["b1:a-p", "duet progress", "claude:pen-a", null, "claude:w-a"],
      ["b1:a-s", "duet report", "claude:pen-b", null, "claude:w-a"],
    ]);
    expect(s1.carriedUnverified).toBe(0);
  });

  it("B1b: a worker rebind with its predecessor read: the carried progress relays the predecessor's worker; the new event the new worker", () => {
    const s1 = scan([
      arr("a-p", { pen: penA, worker: wA, events: [E1], continuedBy: "a-s" }),
      arr("a-s", { pen: penA, worker: wB, events: [E1, E2], rebind: { role: "worker", at: AT } }),
    ]);
    expect(view(s1.rows).map((r) => [r[0], r[1], r[4]])).toEqual([
      ["b1:a-p", "assignment created", null], ["b1:a-p", "duet progress", "claude:w-a"], ["b1:a-s", "duet report", "codex:w-b"],
    ]);
  });

  it("B1c (Codex R1): an assignment carried to a new worker and resolved afterwards still never credits its carried events to the new worker", () => {
    const pred = arr("a-p", { pen: penA, worker: wA, events: [E1], continuedBy: "a-s" });
    const succ = arr("a-s", { pen: penA, worker: wB, assignee: wB, status: "resolved", events: [E1, E2], rebind: { role: "worker", at: AT } });
    expect(view(scan([pred, succ]).rows).filter((r) => r[1] === "duet progress")).toEqual([["b1:a-p", "duet progress", "claude:pen-a", null, "claude:w-a"]]);
    // Without the predecessor the carried progress is unattributed, never the resolved assignee.
    expect(view(scan([succ]).rows).filter((r) => r[1] === "duet progress")).toEqual([["b1:a-s", "duet progress", null, UNREAD, UNREAD]]);
  });

  it("B1d: a three-record chain credits each event to the holder of the record it was first logged on", () => {
    const E15: Ev = ["e15", "question", "2026-12-06T11:30:00Z"];
    const s1 = scan([
      arr("a-0", { pen: { client: "claude", id: "pen-0" }, worker: wA, events: [E1], continuedBy: "a-1" }),
      arr("a-1", { pen: penA, worker: wA, events: [E1, E15], continuedBy: "a-2", rebind: { role: "pen", at: "2026-12-06T11:00:00Z" } }),
      arr("a-2", { pen: penB, worker: wA, events: [E1, E15, E2], rebind: { role: "pen", at: AT } }),
    ]);
    expect(view(s1.rows).map((r) => [r[0], r[1], r[2]])).toEqual([
      ["b1:a-0", "assignment created", "claude:pen-0"], ["b1:a-0", "duet progress", "claude:pen-0"],
      ["b1:a-1", "duet question", "claude:pen-a"],
      ["b1:a-2", "duet report", "claude:pen-b"],
    ]);
    expect(s1.carriedUnverified).toBe(0);
  });

  it("B1e: predecessor absent: events before the rebind read unattributed and are counted; later events are the successor's", () => {
    const s1 = scan([arr("a-s", { pen: penB, worker: wA, events: [E1, E2], rebind: { role: "pen", at: AT } })]);
    expect(view(s1.rows)).toEqual([
      ["b1:a-s", "assignment created", null, UNREAD, null],
      ["b1:a-s", "duet progress", null, UNREAD, UNREAD],
      ["b1:a-s", "duet report", "claude:pen-b", null, "claude:w-a"],
    ]);
    expect(s1.carriedUnverified).toBe(2);
    expect(mergeActivity([s1]).scans[0]).toMatchObject({ carriedUnverified: 2 });
    // An unreadable rebind time places nothing: every candidate is unattributed.
    const s2 = scan([arr("a-s", { pen: penB, worker: wA, events: [E1, E2], rebind: { role: "pen", at: "garbage" } })]);
    expect(view(s2.rows).map((r) => r[3])).toEqual([UNREAD, UNREAD, UNREAD]);
  });

  it("B1f: predecessor cut by the event budget: what it reported is shown once there; what it never reached reads unattributed here; the scan is partial", () => {
    const many: Ev[] = Array.from({ length: 10 }, (_, i) => [`p${i}`, "progress", "2026-12-06T08:00:00Z"]);
    const succ = arr("a-s", { pen: penB, worker: wA, events: [E1, E2], rebind: { role: "pen", at: AT } });
    const pred = arr("a-p", { pen: penA, worker: wA, events: [...many, E1], continuedBy: "a-s" });
    // The successor costs 4 (rebind, assignment, two events); the predecessor is cut after its assignment and two events, before e1.
    const s1 = scan([succ, pred], 7);
    expect(s1).toMatchObject({ state: "partial", eventsTruncated: true });
    expect(view(s1.rows).filter((r) => r[1] !== "duet progress" || r[0] === "b1:a-s")).toEqual([
      ["b1:a-p", "assignment created", "claude:pen-a", null, null],
      ["b1:a-s", "duet progress", null, UNREAD, UNREAD],
      ["b1:a-s", "duet report", "claude:pen-b", null, "claude:w-a"],
    ]);
    expect(s1.carriedUnverified).toBe(1);
  });

  it("K1a: a predecessor event with an unreadable time is seen, not reported: it appears exactly once, on the successor, unattributed", () => {
    const pred = input("arrangement", { id: "a-p", continuedBy: "a-s", createdDate: "2026-11-01", coordinationCheckpoint: { pen: penA, worker: wA, assignments: [{
      input: { id: "as1" }, assignee: wA, status: "assigned", createdAt: "2026-12-06T09:00:00Z", events: [{ input: { id: "e1", kind: "progress" }, recordedAt: "garbage" }] }] } }, "b1:a-p");
    const succ = arr("a-s", { pen: penB, worker: wA, events: [E1, E2], rebind: { role: "pen", at: AT } });
    const s1 = scan([pred, succ]);
    expect(view(s1.rows).filter((r) => r[1] === "duet progress")).toEqual([["b1:a-s", "duet progress", null, UNREAD, UNREAD]]);
    expect(view(s1.rows).filter((r) => r[1] === "assignment created")).toEqual([["b1:a-p", "assignment created", "claude:pen-a", null, null]]);
    expect(s1.carriedUnverified).toBe(1);
  });

  it("K1b: a malformed predecessor checkpoint establishes no coverage: the successor's historical events read unattributed, not the current pen", () => {
    for (const bad of ["not an object", [1, 2], { pen: penA, worker: wA, assignments: "nope" }]) {
      const pred = input("arrangement", { id: "a-p", continuedBy: "a-s", createdDate: "2026-11-01", coordinationCheckpoint: bad }, "b1:a-p");
      const succ = arr("a-s", { pen: penB, worker: wA, events: [E1, E2], rebind: { role: "pen", at: AT } });
      expect(view(scan([pred, succ]).rows), JSON.stringify(bad)).toEqual([
        ["b1:a-s", "assignment created", null, UNREAD, null],
        ["b1:a-s", "duet progress", null, UNREAD, UNREAD],
        ["b1:a-s", "duet report", "claude:pen-b", null, "claude:w-a"],
      ]);
    }
  });

  it("K2a: a rotation reports each carried event once, on the predecessor; the successor's new events keep the unchanged holders", () => {
    const s1 = scan([
      arr("a-p", { pen: penA, worker: wA, events: [E1], continuedBy: "a-s" }),
      arr("a-s", { pen: penA, worker: wA, events: [E1, E2] }),
    ]);
    expect(view(s1.rows)).toEqual([
      ["b1:a-p", "assignment created", "claude:pen-a", null, null],
      ["b1:a-p", "duet progress", "claude:pen-a", null, "claude:w-a"],
      ["b1:a-s", "duet report", "claude:pen-a", null, "claude:w-a"],
    ]);
    expect(s1.carriedUnverified).toBe(0);
    // Seen but not reported on the predecessor: still once, here, with the unchanged holders.
    const pred = input("arrangement", { id: "a-p", continuedBy: "a-s", createdDate: "2026-11-01", coordinationCheckpoint: { pen: penA, worker: wA, assignments: [{
      input: { id: "as1" }, assignee: wA, status: "assigned", createdAt: "garbage", events: [{ input: { id: "e1", kind: "progress" }, recordedAt: "garbage" }] }] } }, "b1:a-p");
    expect(view(scan([pred, arr("a-s", { pen: penA, worker: wA, events: [E1] })]).rows)).toEqual([
      ["b1:a-s", "assignment created", "claude:pen-a", null, null],
      ["b1:a-s", "duet progress", "claude:pen-a", null, "claude:w-a"],
    ]);
  });

  it("K2b: a mixed rotation and rebind chain counts each carried event once, credited where it was first reported", () => {
    const E15: Ev = ["e15", "question", "2026-12-06T11:30:00Z"];
    const s1 = scan([
      arr("a-2", { pen: penB, worker: wA, events: [E1, E15, E2], rebind: { role: "pen", at: AT } }),
      arr("a-1", { pen: penA, worker: wA, events: [E1, E15], continuedBy: "a-2" }),
      arr("a-0", { pen: penA, worker: wA, events: [E1], continuedBy: "a-1" }),
    ]);
    expect(view(s1.rows).map((r) => [r[0], r[1], r[2]])).toEqual([
      ["b1:a-0", "assignment created", "claude:pen-a"], ["b1:a-0", "duet progress", "claude:pen-a"],
      ["b1:a-1", "duet question", "claude:pen-a"],
      ["b1:a-2", "duet report", "claude:pen-b"],
    ]);
    expect(mergeActivity([s1]).rowCount).toBe(s1.rows.length);
    expect(s1.carriedUnverified).toBe(0);
  });

  it("K3: linking 5,000 arrangements costs a constant number of probes per record, not one per pair", () => {
    const many = Array.from({ length: 5_000 }, (_, i) => input("arrangement", { id: `a-${i}`, createdDate: "2026-11-01", ...(i > 0 ? { continuedBy: `a-${i - 1}` } : {}) }, `b1:a-${i}`));
    const s1 = scan(many);
    expect(s1.predecessorProbes).toBeLessThanOrEqual(2 * 5_000);
    expect(s1.state).toBe("complete");
  });

  it("B1g: an event exactly at the rebind time on both records is the predecessor's, decided by identity", () => {
    const EAT: Ev = ["e-at", "report", AT];
    const s1 = scan([
      arr("a-p", { pen: penA, worker: wA, events: [EAT], continuedBy: "a-s" }),
      arr("a-s", { pen: penB, worker: wA, events: [EAT], rebind: { role: "pen", at: AT } }),
    ]);
    expect(view(s1.rows).filter((r) => r[1] === "duet report")).toEqual([["b1:a-p", "duet report", "claude:pen-a", null, "claude:w-a"]]);
  });

  it("B2b (Codex R2): malformed entries are charged to the budget, and a long log is never read past it", () => {
    let gets = 0;
    const counted = <T extends object>(arr: T) => new Proxy(arr, { get(t, k, r) { if (typeof k === "string" && /^\d+$/.test(k)) gets++; return Reflect.get(t, k, r); } });
    const junk = counted(Array.from({ length: 1_000_000 }, (_, i) => i));
    const cpScan = scan([input("checkpoint", { ownerCheckpoint: { history: junk } }, "b1:c-junk")], 50);
    expect(cpScan).toMatchObject({ state: "partial", eventsTruncated: true });
    expect(gets).toBeLessThanOrEqual(60);
    gets = 0;
    const junkA = counted(Array.from({ length: 1_000_000 }, (_, i) => i));
    const arrScan = scan([input("arrangement", { id: "a-j", createdDate: "2026-11-01", coordinationCheckpoint: { pen: penA, worker: wA, assignments: junkA } }, "b1:a-j")], 50);
    expect(arrScan).toMatchObject({ state: "partial", eventsTruncated: true });
    expect(gets).toBeLessThanOrEqual(60);
    gets = 0;
    const junkE = counted(Array.from({ length: 1_000_000 }, (_, i) => i));
    const evScan = scan([input("arrangement", { id: "a-e", createdDate: "2026-11-01", coordinationCheckpoint: { pen: penA, worker: wA, assignments: [{ input: { id: "as1" }, createdAt: "2026-12-06T09:00:00Z", events: junkE }] } }, "b1:a-e")], 50);
    expect(evScan).toMatchObject({ state: "partial", eventsTruncated: true });
    expect(gets).toBeLessThanOrEqual(60);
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
