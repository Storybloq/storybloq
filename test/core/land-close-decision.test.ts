/**
 * T-576 part 2b: the close decides and prepares the completion with the
 * update handler's own helpers, without refactoring the handler.
 *
 * P rows (parity): each case runs on two copies of one repository. Copy A
 * completes the ticket through `handleTicketUpdate --status complete`; copy B
 * prepares the close's completion (no landing) under the close lock. The
 * persisted bytes must equal the prepared bytes, or both must refuse with the
 * same text, and the ownership lookup count must match.
 *
 * G and V rows: the closing record through `land` with `close`.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createSession, writeSessionSync } from "../../src/autonomous/session.js";
import type { FullSessionState } from "../../src/autonomous/session-types.js";
import { join } from "node:path";
import { cleanupTempDirs, isolateGit, tempDir } from "../mcp/board-git-fixtures.js";
import { completionGuardSeams, handleTicketUpdate, prepareCloseCompletion } from "../../src/cli/commands/ticket.js";
import { handleCheckpointCreate, handleCheckpointEnable } from "../../src/cli/commands/checkpoint.js";
import { resolveCheckpoint } from "../../src/core/checkpoint-lifecycle.js";
import { withProjectLockForReceipt } from "../../src/core/project-loader.js";
import { writeLandingReceipt } from "../../src/cli/commands/land.js";
import { commit, fixture, g, pushes, runLand, storySnapshot, type Fx } from "./land-fixtures.js";

let restoreGit: () => void;
const seam = { ...completionGuardSeams };
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { Object.assign(completionGuardSeams, seam); restoreGit(); cleanupTempDirs(); });

const EMAIL = "me@example.test";
const idOf = (output: string): string => (JSON.parse(output) as { data: { id: string } }).data.id;

function commitAll(fx: Fx, message: string): void {
  g(fx.repo, "add", "-A");
  g(fx.repo, "commit", "-q", "--allow-empty", "-m", message);
}

function editTicket(path: string, edit: (raw: Record<string, unknown>) => void): void {
  const raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  edit(raw);
  writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`);
}

type Outcome = { bytes: string } | { error: string };

interface Parity {
  readonly handler: Outcome;
  readonly close: Outcome;
  readonly handlerLookups: number;
  readonly closeLookups: number;
}

/** Runs both paths on two copies of the fixture's repository (board inside it). */
async function parity(fx: Fx, plant?: (board: string) => void): Promise<Parity> {
  const copy = join(tempDir("close-parity"), "repo");
  cpSync(fx.repo, copy, { recursive: true });
  plant?.(fx.board);
  plant?.(copy);
  const rel = fx.ticket.path.slice(fx.repo.length + 1);
  let lookups = 0;
  completionGuardSeams.onLookup = () => { lookups++; };

  let handler: Outcome;
  try {
    await handleTicketUpdate(fx.ticket.id, { status: "complete" }, "json", fx.board);
    handler = { bytes: readFileSync(fx.ticket.path, "utf-8") };
  } catch (err) {
    handler = { error: (err as Error).message };
  }
  const handlerLookups = lookups;
  lookups = 0;

  let close: Outcome = { error: "not run" };
  try {
    await withProjectLockForReceipt(copy, async ({ state }) => {
      const r = await prepareCloseCompletion(copy, state, state.ticketByID(fx.ticket.id)!, null);
      close = r.kind === "prepared" ? { bytes: r.op.content } : { error: r.reason };
    });
  } catch (err) {
    close = { error: (err as Error).message };
  }
  // The copy's record is never written.
  expect(readFileSync(join(copy, rel), "utf-8")).toBe(g(copy, "show", `HEAD:${rel}`));
  return { handler, close, handlerLookups, closeLookups: lookups };
}

/** The default branch is known: origin/HEAD names main, and origin has the local tip. */
function publishDefault(fx: Fx): void {
  g(fx.repo, "push", "-q", "origin", "HEAD:refs/heads/main");
  g(fx.repo, "fetch", "-q", "origin");
  g(fx.repo, "remote", "set-head", "origin", "main");
}

async function base(): Promise<Fx> {
  const fx = await fixture();
  g(fx.repo, "config", "user.email", EMAIL);
  return fx;
}

describe("the close's completion matches the update handler (T-576 P rows)", () => {
  it("P1: a plain open ticket gives the same bytes, with no ownership lookup on either side", async () => {
    const fx = await base();
    const p = await parity(fx);
    expect("bytes" in p.close).toBe(true);
    expect(p.close).toEqual(p.handler);
    expect([p.handlerLookups, p.closeLookups]).toEqual([0, 0]);
  });

  it("P2: a claim by this caller is cleared the same way, with one lookup on each side", async () => {
    const fx = await base();
    editTicket(fx.ticket.path, (r) => { r.claim = { user: EMAIL, branch: "main", since: "2026-12-01T00:00:00.000Z" }; });
    commitAll(fx, "claim");
    const p = await parity(fx);
    expect(p.close).toEqual(p.handler);
    expect("bytes" in p.close && !("claim" in JSON.parse(p.close.bytes))).toBe(true);
    expect([p.handlerLookups, p.closeLookups]).toEqual([1, 1]);
  });

  it("P3: a foreign claim refuses with the same text on both sides", async () => {
    const fx = await base();
    editTicket(fx.ticket.path, (r) => { r.claim = { user: "other@example.test", branch: "main", since: "2026-12-01T00:00:00.000Z" }; });
    commitAll(fx, "claim");
    const p = await parity(fx);
    expect("error" in p.close).toBe(true);
    expect(p.close).toEqual(p.handler);
    expect((p.close as { error: string }).error).toMatch(/^Cannot complete \S+: it is claimed by other@example\.test/);
  });

  it("P4: a session claim proven by a live session clears the same-session earmark the same way", async () => {
    const fx = await base();
    const since = "2026-12-01T00:00:00.000Z";
    const session = createSession(fx.board, "coding", "test-workspace").sessionId;
    rmSync(join(fx.board, ".story", "sessions"), { recursive: true, force: true });
    editTicket(fx.ticket.path, (r) => {
      r.claim = { user: EMAIL, branch: "main", since };
      r.claimedBySession = session;
      r.earmark = { stage: "assigned", reservedBy: { client: "claude", id: "task-1" }, arrangementId: "a-0123456789abcdef", since, holderRole: "worker", holderSession: session };
    });
    commitAll(fx, "earmark");
    const plant = (board: string) => {
      const s = createSession(board, "coding", "test-workspace");
      const dir = join(board, ".story", "sessions", s.sessionId);
      writeSessionSync(dir, {
        ...s, sessionId: session, status: "active", state: "IMPLEMENT",
        lease: { ...(s as { lease?: object }).lease, workspaceId: undefined },
        claimEpoch: { ticketId: fx.ticket.id, sessionId: session, user: EMAIL, branch: "main", since, establishedAt: since },
      } as unknown as FullSessionState);
    };
    const p = await parity(fx, plant);
    expect("bytes" in p.close).toBe(true);
    expect(p.close).toEqual(p.handler);
    const rec = JSON.parse((p.close as { bytes: string }).bytes) as Record<string, unknown>;
    expect(rec.earmark).toBeNull();
    expect("claim" in rec || "claimedBySession" in rec).toBe(false);
    expect([p.handlerLookups, p.closeLookups]).toEqual([1, 1]);
  });

  it("P5: a released checkpoint writes the same checkpoint evidence", async () => {
    const fx = await base();
    await handleCheckpointEnable("json", fx.board);
    const cp = idOf((await handleCheckpointCreate({ title: "Pick", owner: "owner", kind: "decision", question: "a or b?", phase: null }, "json", fx.board)).output);
    await handleTicketUpdate(fx.ticket.id, { blockedBy: [cp] }, "json", fx.board);
    const dir = join(fx.board, ".story", "tickets");
    const rec = readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), "utf-8")) as { id: string; ownerCheckpoint?: { generation: number; revision: number; digest: string } }).find((r) => r.id === cp)!;
    const oc = rec.ownerCheckpoint!;
    await resolveCheckpoint(fx.board, cp, { generation: oc.generation, revision: oc.revision, digest: oc.digest }, { response: "a", actor: EMAIL });
    commitAll(fx, "checkpoint");
    const p = await parity(fx);
    expect(p.close).toEqual(p.handler);
    expect("bytes" in p.close && Array.isArray(JSON.parse(p.close.bytes).checkpointEvidence)).toBe(true);
  });

  it("P6: a pending checkpoint refuses with the same text on both sides", async () => {
    const fx = await base();
    await handleCheckpointEnable("json", fx.board);
    const cp = idOf((await handleCheckpointCreate({ title: "Pick", owner: "owner", kind: "decision", question: "a or b?", phase: null }, "json", fx.board)).output);
    await handleTicketUpdate(fx.ticket.id, { blockedBy: [cp] }, "json", fx.board);
    commitAll(fx, "checkpoint");
    const p = await parity(fx);
    expect("error" in p.close).toBe(true);
    expect(p.close).toEqual(p.handler);
  });

  it("P7: a stored resolution kind on an open ticket is handled the same way on both sides", async () => {
    const fx = await base();
    editTicket(fx.ticket.path, (r) => { r.resolutionKind = { kind: "withdrawn", closedOn: "2026-12-01", reason: "x" }; });
    commitAll(fx, "kind");
    const p = await parity(fx);
    expect(p.close).toEqual(p.handler);
  });

  it("P8: the completion gate on, with a commit naming the ticket: same bytes", async () => {
    const fx = await base();
    editTicket(join(fx.board, ".story", "config.json"), (c) => { c.gitState = { requireCommitOnComplete: true }; });
    commit(fx, { "work.txt": "w\n" }, `feat: work for ${fx.ticket.display}`);
    commitAll(fx, "gate");
    publishDefault(fx);
    const p = await parity(fx);
    expect("bytes" in p.close).toBe(true);
    expect(p.close).toEqual(p.handler);
  });

  it("P9: the completion gate on, with no commit naming the ticket: the same refusal", async () => {
    const fx = await base();
    editTicket(join(fx.board, ".story", "config.json"), (c) => { c.gitState = { requireCommitOnComplete: true }; });
    commitAll(fx, "gate");
    publishDefault(fx);
    const p = await parity(fx);
    expect("error" in p.close).toBe(true);
    expect((p.close as { error: string }).error).not.toMatch(/missing default/);
    expect(p.close).toEqual(p.handler);
  });

  it("P10: the close admits only the completion: its builder takes no field updates", () => {
    // The builder's signature is (root, state, existing, landing, hooks): there is no
    // update input to carry a title or any other field, so a combined edit cannot
    // reach it. An already complete ticket is refused by name.
    expect(prepareCloseCompletion.length).toBe(5);
  });
});

describe("the closing record through land (T-576 G and V rows)", () => {
  it("G1a: an earlier landing is kept, byte for byte and first, beside the new one; the record is complete", async () => {
    const fx = await base();
    await writeLandingReceipt(fx.board, { kind: "ticket", id: fx.ticket.id, displayId: fx.ticket.display, path: fx.ticket.path }, {
      sha: fx.T, remote: "origin", remoteUrl: fx.origin, branch: "main", priorTip: fx.T, landedAt: "2026-11-01T00:00:00.000Z", steps: [],
    });
    commitAll(fx, "earlier landing");
    const earlier = (JSON.parse(readFileSync(fx.ticket.path, "utf-8")) as { landings: unknown[] }).landings[0];
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    let content = "";
    const run = await runLand(fx, { sha: `${fx.T}..${c1}`, item: fx.ticket.display, close: { hooks: { afterPrepare: (op) => { content = op.content; } } } });
    expect(run.result.status).toBe("landed");
    const rel = fx.ticket.path.slice(fx.repo.length + 1);
    expect(g(fx.repo, "show", `${run.result.closingCommit}:${rel}`)).toBe(content);
    const rec = JSON.parse(content) as { status: string; landings: { sha: string; priorTip: string }[] };
    expect(rec.status).toBe("complete");
    expect(rec.landings).toHaveLength(2);
    expect(rec.landings[0]).toEqual(earlier);
    expect(rec.landings[1]).toMatchObject({ sha: c1, priorTip: fx.T, remote: "origin", branch: "main" });
    expect(pushes(run.calls)).toHaveLength(1);
  });

  it("G1c and V3: on a landed close nothing under .story changes, and the validator saw exactly C's record bytes, once", async () => {
    const fx = await base();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const before = storySnapshot(fx);
    const seen: string[] = [];
    let prepared = "";
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { validatePreparedContent: (c) => { seen.push(c); }, hooks: { afterPrepare: (op) => { prepared = op.content; } } },
    });
    expect(run.result.status).toBe("landed");
    expect(seen).toEqual([prepared]);
    expect(g(fx.repo, "show", `${run.result.closingCommit}:${fx.ticket.path.slice(fx.repo.length + 1)}`)).toBe(prepared);
    expect(storySnapshot(fx)).toEqual(before);
  });

  it("V2: a rejecting validator holds at close with its message, with no push and no change", async () => {
    const fx = await base();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const before = storySnapshot(fx);
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { validatePreparedContent: () => { throw new Error("policy says no"); } },
    });
    expect(run.result.held?.step).toBe("close");
    expect(run.result.held?.reason).toBe("policy says no");
    expect(pushes(run.calls)).toHaveLength(0);
    expect(storySnapshot(fx)).toEqual(before);
  });
});
