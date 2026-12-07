/**
 * ISS-1448 (U1): an all-open checkpoint near the cap cannot take the report
 * that must precede a review, because an open assignment keeps that report in
 * full. The `resolve` event records the report and its acknowledging review in
 * ONE compare-and-swap write, measured after compaction has reduced the now
 * resolved record, so it succeeds exactly where report-then-review cannot.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { initProject } from "../../src/core/init.js";
import { writeArrangementUnlocked, loadArrangementsSafe, ARRANGEMENT_MAX_BYTES } from "../../src/core/arrangement-loader.js";
import { compactArrangementCheckpoint } from "../../src/core/duet-coordination.js";
import { handleDuetCoordinate } from "../../src/cli/commands/duet.js";

vi.setConfig({ testTimeout: 60_000 });

const id = "a-0123456789abcdef";
const pen = { client: "codex" as const, id: "pen-task" };
const worker = { client: "codex" as const, id: "worker-task" };
let root: string;
let session: string;
let revision: number;
let nonce: string;

async function call(op: Record<string, unknown>, caller = pen.id, rev?: number) {
  const r = await handleDuetCoordinate({ id, clientTaskId: caller, expectedSessionId: session, expectedRevision: rev ?? revision, ...op }, "json", root);
  const data = JSON.parse(r.output).data;
  revision = data.state.revision;
  nonce = data.state.nonce;
  return data;
}
async function refused(op: Record<string, unknown>, caller = pen.id, rev?: number): Promise<string> {
  try {
    await call(op, caller, rev);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected a refusal");
}
async function ready() {
  await call({ action: "start", expectedSessionId: null, newSessionId: session, mode: "native-return" });
  await call({
    action: "receipt",
    receipt: { id: "hello", nonce, direction: "worker-to-manager", source: worker, destination: pen, mode: "native-return", senderTool: "sender", collectionTool: null, observedAt: new Date().toISOString() },
  });
}
function assignment(n: number) {
  return { id: `w-a${n}`, scope: `Scope ${n} `.padEnd(1200, "s"), allowedActions: ["read"], acceptance: [`Acceptance ${n} `.padEnd(400, "a")], nextGate: "pen review" };
}
const result = (n: number, kind: string, extra: Record<string, unknown> = {}) =>
  ({ id: `e-${n}-${kind}`, kind, reportId: `r-${n}`, content: `Result ${n} `.padEnd(1400, "e"), ...extra });
const aPath = () => join(root, ".story", "arrangements", `${id}.json`);
const sPath = () => join(root, ".story", "duet-sessions", id, "state.json");
const bytes = async () => (await stat(aPath())).size;
const arrangement = () => loadArrangementsSafe(root).arrangements.find((a) => a.id === id)! as any;
const statuses = () => Object.fromEntries(arrangement().coordinationCheckpoint.assignments.map((a: any) => [a.input?.id ?? a.id, a.status]));

/** Pads a field outside the checkpoint so the file sits `room` bytes under the cap. */
async function padTo(room: number) {
  for (let i = 0; i < 4; i++) {
    const a = arrangement();
    const cur = (a.treeProtocol?.pathScopes?.[0] ?? "").length;
    const next = Math.max(0, cur + (ARRANGEMENT_MAX_BYTES - room) - (await bytes()));
    await writeArrangementUnlocked({ ...a, treeProtocol: { pathScopes: ["x".repeat(next)] } }, root);
    if (Math.abs(ARRANGEMENT_MAX_BYTES - room - (await bytes())) <= 2) return;
  }
}

beforeEach(async () => {
  vi.stubEnv("STORYBLOQ_CLIENT", "codex");
  root = await mkdtemp(join(tmpdir(), "arrangement-resolve-"));
  await initProject(root, { name: "resolve" });
  await writeArrangementUnlocked({
    id, lifecycle: "active", bounds: ["ISS-1448"],
    parties: [{ role: "pen", client: pen.client, identityAnchor: pen.id }, { role: "worker", client: worker.client, identityAnchor: worker.id }],
    gates: [], unreachability: { onIrreversibleWork: "hold" }, createdDate: "2026-12-06", updatedAt: "2026-12-06T00:00:00.000Z",
  } as any, root);
  session = randomUUID();
  revision = 0;
  await ready();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("ISS-1448: the one-call resolve escapes the all-open capacity trap", () => {
  it("all open above 80%: compaction frees nothing, a report is refused with both files unchanged, and resolve succeeds for the named assignment only", async () => {
    for (let n = 1; n <= 4; n++) await call({ action: "assign", assignment: assignment(n) });
    await padTo(1000);
    expect(await bytes()).toBeGreaterThan(ARRANGEMENT_MAX_BYTES * 0.8);
    expect(Object.values(statuses())).toEqual(["assigned", "assigned", "assigned", "assigned"]);
    const compact = await compactArrangementCheckpoint(root, id, pen.id);
    expect(compact.changed).toBe(false);
    revision = compact.view.state!.revision;

    const [a0, s0] = [await readFile(aPath(), "utf-8"), await readFile(sPath(), "utf-8")];
    expect(await refused({ action: "update", assignmentId: "w-a2", event: result(2, "report") })).toMatch(/capacity reached/);
    expect(await readFile(aPath(), "utf-8")).toBe(a0);
    expect(await readFile(sPath(), "utf-8")).toBe(s0);

    const before = revision;
    await call({ action: "update", assignmentId: "w-a2", event: result(2, "resolve", { evidence: ["54dc8f31"] }) });
    expect(revision).toBe(before + 1);
    expect(statuses()).toEqual({ "w-a1": "assigned", "w-a2": "resolved", "w-a3": "assigned", "w-a4": "assigned" });
    expect(await bytes()).toBeLessThanOrEqual(ARRANGEMENT_MAX_BYTES);
    const reduced = arrangement().coordinationCheckpoint.assignments.find((a: any) => a.id === "w-a2");
    expect(reduced.compacted).toBe(true);
    expect(reduced.events.map((e: any) => e.input.kind)).toEqual(["resolve"]);
    // A retry of the same event is a no-op, never a second write.
    await call({ action: "update", assignmentId: "w-a2", event: result(2, "resolve", { evidence: ["54dc8f31"] }) });
    expect(revision).toBe(before + 1);
  });

  it("an existing needs-review item is resolved by a direct review; resolve may not re-report it", async () => {
    await call({ action: "assign", assignment: assignment(1) });
    await call({ action: "update", assignmentId: "w-a1", event: result(1, "report") });
    expect(statuses()["w-a1"]).toBe("needs-review");
    expect(await refused({ action: "update", assignmentId: "w-a1", event: result(1, "resolve", { id: "e-1-r2", evidence: ["sha"] }) })).toMatch(/already recorded; acknowledge it with a review/);
    await call({ action: "update", assignmentId: "w-a1", event: { id: "e-1-review", kind: "review", reportId: "r-1" } });
    expect(statuses()["w-a1"]).toBe("resolved");
  });

  it("resolve works from assigned and from needs-attention", async () => {
    await call({ action: "assign", assignment: assignment(1) });
    await call({ action: "assign", assignment: assignment(2) });
    await call({ action: "update", assignmentId: "w-a2", event: { id: "q", kind: "question", content: "which?" } });
    expect(statuses()["w-a2"]).toBe("needs-attention");
    await call({ action: "update", assignmentId: "w-a1", event: result(1, "resolve", { evidence: ["sha1"] }) });
    await call({ action: "update", assignmentId: "w-a2", event: result(2, "resolve", { evidence: ["verdict 01a249dc"] }) });
    expect(statuses()).toEqual({ "w-a1": "resolved", "w-a2": "resolved" });
  });

  it("resolve is refused without evidence, for a non-pen caller, on a stale revision, and once resolved", async () => {
    await call({ action: "assign", assignment: assignment(1) });
    const [a0, s0] = [await readFile(aPath(), "utf-8"), await readFile(sPath(), "utf-8")];
    expect(await refused({ action: "update", assignmentId: "w-a1", event: result(1, "resolve") })).toMatch(/require evidence/);
    expect(await refused({ action: "update", assignmentId: "w-a1", event: result(1, "resolve", { evidence: ["  "] }) })).toMatch(/require evidence/);
    const { reportId: _r, ...noReport } = result(1, "resolve", { evidence: ["sha"] }) as Record<string, unknown>;
    expect(await refused({ action: "update", assignmentId: "w-a1", event: noReport })).toMatch(/require reportId/);
    expect(await refused({ action: "update", assignmentId: "w-a1", event: result(1, "resolve", { evidence: ["sha"] }) }, worker.id)).toMatch(/pen/i);
    expect(await refused({ action: "update", assignmentId: "w-a1", event: result(1, "resolve", { evidence: ["sha"] }) }, pen.id, revision - 1)).toMatch(/revision|stale|changed/i);
    expect(await readFile(aPath(), "utf-8")).toBe(a0);
    expect(await readFile(sPath(), "utf-8")).toBe(s0);
    await call({ action: "update", assignmentId: "w-a1", event: result(1, "resolve", { evidence: ["sha"] }) });
    expect(await refused({ action: "update", assignmentId: "w-a1", event: result(1, "resolve", { id: "again", reportId: "r-9", evidence: ["sha"] }) })).toMatch(/cannot be reopened/);
  });
});
