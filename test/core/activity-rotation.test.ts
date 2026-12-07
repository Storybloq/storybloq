/**
 * ISS-1434 commit B review L1: rotateArrangement keeps a rebound
 * arrangement's rebind and copies the current session's communication
 * receipts into its successor. The watch view must therefore not emit rebind
 * or receipt rows from either record (pen ruling: an arrangement contributes
 * only its plain created or updated row). Built with the real rebind,
 * coordination and rotation paths, not hand-written records.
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
import { parseActivityWindow, scanNode, type RecordInput } from "../../src/core/activity.js";

vi.setConfig({ testTimeout: 30_000 });

const id = "a-0123456789abcdef";
const pen = { client: "codex" as const, id: "pen-task" };
const worker = { client: "codex" as const, id: "worker-task" };
const newPen = { client: "codex" as const, id: "new-pen" };
let root: string;

beforeEach(async () => {
  vi.stubEnv("STORYBLOQ_CLIENT", "codex");
  vi.stubEnv("CODEX_THREAD_ID", "");
  root = await mkdtemp(join(tmpdir(), "activity-rotation-"));
  await initProject(root, { name: "rotation" });
  await writeArrangementUnlocked({
    id,
    lifecycle: "active",
    bounds: ["ISS-1434"],
    parties: [
      { role: "pen", client: pen.client, identityAnchor: pen.id },
      { role: "worker", client: worker.client, identityAnchor: worker.id },
    ],
    gates: [{ name: "plan-review", ackRole: "pen" }],
    unreachability: { onIrreversibleWork: "hold", onReversibleWork: "proceed" },
    createdDate: "2026-09-10",
    updatedAt: "2026-09-10T00:00:00.000Z",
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

describe("a real rotation of a rebound arrangement (L1)", () => {
  it("L1: the successor carries the rebind and the current session's receipts, and neither record gives a rebind or receipt row", async () => {
    // The original pen starts, records a receipt and an assignment, then is gone.
    const s1 = { session: randomUUID(), revision: 0 };
    let r = await op(id, pen.id, { action: "start", expectedSessionId: null, newSessionId: s1.session, mode: "native-return" }, s1);
    r = await op(id, pen.id, receipt("hello", r.state.nonce, pen), s1);
    await op(id, pen.id, { action: "assign", assignment: { id: "work-1", scope: "Scope 1", allowedActions: ["read"], acceptance: ["A1"], nextGate: "pen review" } }, s1);
    await rm(join(root, ".story", "duet-sessions", id), { recursive: true, force: true });

    // The new pen rebinds, starts the successor's session and records its own receipt.
    const rebound = await rebindArrangement(root, id, { role: "pen", to: newPen.id, evidence: "owner ruled the pen gone", clientTaskId: newPen.id } as any, Date.now()) as any;
    const b = rebound.successorId as string;
    const cp = loadArrangementsSafe(root).arrangements.find((a) => a.id === b)!.coordinationCheckpoint!;
    const s2 = { session: randomUUID(), revision: cp.revision };
    r = await op(b, newPen.id, { action: "start", expectedSessionId: null, newSessionId: s2.session, mode: "native-return" }, s2);
    await op(b, newPen.id, receipt("hello-2", r.state.nonce, newPen), s2);

    // The new pen rotates the rebound arrangement.
    const rotated = await rotateArrangement(root, b, newPen.id);
    const c = rotated.successorId;
    const all = loadArrangementsSafe(root).arrangements;
    const rb = all.find((a) => a.id === b)!;
    const rc = all.find((a) => a.id === c)!;
    // The fixture proves the premise: both records hold the same rebind and the same receipt.
    expect(rc.rebind).toEqual(rb.rebind);
    expect(rb.rebind).toBeDefined();
    expect((rc.communicationReceipts ?? []).map((x) => x.id)).toContain("hello-2");
    expect((rb.communicationReceipts ?? []).map((x) => x.id)).toContain("hello-2");

    const w = parseActivityWindow("2026-01-01T00:00:00Z", undefined, new Date(Date.now() + 60_000));
    const records: RecordInput[] = all.map((a) => ({ kind: "arrangement", rec: a as unknown as Record<string, unknown>, ref: `this:${a.id}`, displayId: a.id, node: "this" }));
    const scan = scanNode("this", records, w, 20_000);
    expect(scan.state).toBe("complete");
    expect(scan.rows.filter((x) => x.change === "rebind" || x.change === "communication receipt")).toEqual([]);
    // Each arrangement gives at most its one plain row.
    for (const a of all) expect(scan.rows.filter((x) => x.ref === `this:${a.id}`).length).toBeLessThanOrEqual(1);
    expect(scan.rows.every((x) => x.change === "created" || x.change === "updated")).toBe(true);
  });

  it("N1: a rotation carries createdBy onto the successor, so no arrangement creation is credited, as the row's writer or in alsoInWindow", async () => {
    const all0 = loadArrangementsSafe(root).arrangements;
    await writeArrangementUnlocked({ ...all0.find((a) => a.id === id)!, createdBy: "codex:creator-x" } as any, root);
    const s1 = { session: randomUUID(), revision: 0 };
    const started = await op(id, pen.id, { action: "start", expectedSessionId: null, newSessionId: s1.session, mode: "native-return" }, s1);
    await op(id, pen.id, receipt("hello", started.state.nonce, pen), s1);
    const rotated = await rotateArrangement(root, id, pen.id);
    const all = loadArrangementsSafe(root).arrangements;
    const succ = all.find((a) => a.id === rotated.successorId)!;
    // The premise: the successor carries the earlier creator while its pen is someone else.
    expect(succ.createdBy).toBe("codex:creator-x");
    const w = parseActivityWindow("2026-01-01T00:00:00Z", undefined, new Date(Date.now() + 60_000));
    const records: RecordInput[] = all.map((a) => ({ kind: "arrangement", rec: a as unknown as Record<string, unknown>, ref: `this:${a.id}`, displayId: a.id, node: "this" }));
    const rows = scanNode("this", records, w, 20_000).rows;
    const mine = rows.find((x) => x.ref === `this:${succ.id}`)!;
    expect(mine).toBeDefined();
    for (const x of rows) {
      expect(JSON.stringify(x)).not.toContain("creator-x");
      if (x.change === "created") expect(x).toMatchObject({ writer: null, unattributed: "arrangement creator is carried across rotation" });
      if (x.alsoInWindow) expect(x.alsoInWindow.by).toBeNull();
    }
    // The fresh successor's creation is in the window, so it shows either as its row or in alsoInWindow.
    expect(mine.change === "created" || mine.alsoInWindow?.change === "created").toBe(true);
  });
});
