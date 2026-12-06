/**
 * ISS-1436 commit 2, rows I2 and I5 through land's close (G1: the internal
 * runLand path with close enabled, never prepareCloseCompletion directly).
 * The close decides on the reviewed range: a default applied on the live
 * board but not committed holds; committed into the range, the close
 * publishes C with the dependent complete, its checkpoint evidence and the
 * landing entry, and the local board is not written. A default refused as
 * not_due leaves the close holding. I4 (commit 3): the same shape for a
 * ruling that answers the checkpoint through a typed checkpoint-answer cite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDirs, isolateGit } from "../mcp/board-git-fixtures.js";
import { handleTicketUpdate } from "../../src/cli/commands/ticket.js";
import { handleCheckpointEnable } from "../../src/cli/commands/checkpoint.js";
import { createCheckpoint, resolveCheckpoint, type CheckpointContentInput } from "../../src/core/checkpoint-lifecycle.js";
import { parseOwnerCheckpoint } from "../../src/core/owner-checkpoint.js";
import { handleRulingCreate } from "../../src/cli/commands/ruling.js";
import { commit, fixture, g, pushes, remoteTip, runLand, storySnapshot, type Fx } from "./land-fixtures.js";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { vi.useRealTimers(); restoreGit(); cleanupTempDirs(); });

const EMAIL = "me@example.test";
const rel = (fx: Fx, abs: string): string => abs.slice(fx.repo.length + 1);

function commitAll(fx: Fx, message: string): string {
  g(fx.repo, "add", "-A");
  g(fx.repo, "commit", "-q", "--allow-empty", "-m", message);
  return g(fx.repo, "rev-parse", "HEAD").trim();
}

const CONTENT: CheckpointContentInput = { kind: "decision", question: "Ship it?", evidenceRefs: [], defaultOnSilence: "Ship", dueAt: "2026-06-01T00:00:00.000Z" };

/** A checkpoint created before its due date (passed on the real clock) blocking the fixture's ticket, all committed. */
async function blocked(content: CheckpointContentInput = CONTENT): Promise<{ fx: Fx; cp: string; expected: { generation: number; revision: number; digest: string } }> {
  const fx = await fixture();
  g(fx.repo, "config", "user.email", EMAIL);
  await handleCheckpointEnable("json", fx.board);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  const t = await createCheckpoint(fx.board, { title: "Pick", description: "", phase: null, owner: "owner", content, actor: EMAIL });
  vi.useRealTimers();
  await handleTicketUpdate(fx.ticket.id, { blockedBy: [t.id] }, "json", fx.board);
  commitAll(fx, "checkpoint");
  const p = parseOwnerCheckpoint(t);
  if (p.kind !== "ok") throw new Error(p.kind);
  return { fx, cp: t.id, expected: { generation: p.checkpoint.generation, revision: p.checkpoint.revision, digest: p.checkpoint.digest } };
}

describe("close after a default (I2, I5)", () => {
  it("I2: an uncommitted default holds the close naming the checkpoint; committed into the range, C completes the dependent with its evidence and landing", async () => {
    const { fx, cp, expected } = await blocked();
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    await resolveCheckpoint(fx.board, cp, expected, { byDefault: true, actor: EMAIL });
    const live = storySnapshot(fx);
    const held = await runLand(fx, { sha: `${fx.T}..${c1}`, item: fx.ticket.display, close: {} });
    expect(held.result.status).toBe("held");
    expect(held.result.held?.reason).toContain(cp);
    expect(pushes(held.calls)).toHaveLength(0);
    expect(storySnapshot(fx)).toEqual(live);

    const c2 = commitAll(fx, "checkpoint resolved by default");
    const before = storySnapshot(fx);
    let prepared = "";
    const run = await runLand(fx, { sha: `${fx.T}..${c2}`, item: fx.ticket.display, close: { hooks: { afterPrepare: (op) => { prepared = op.content; } } } });
    expect(run.result.held?.reason ?? "landed").toBe("landed");
    expect(run.result.status).toBe("landed");
    expect(pushes(run.calls)).toHaveLength(1);
    const closing = run.result.closingCommit!;
    expect(remoteTip(fx)).toBe(closing);
    const inC = JSON.parse(g(fx.repo, "show", `${closing}:${rel(fx, fx.ticket.path)}`)) as Record<string, unknown>;
    expect(g(fx.repo, "show", `${closing}:${rel(fx, fx.ticket.path)}`)).toBe(prepared);
    expect(inC.status).toBe("complete");
    expect(JSON.stringify(inC.checkpointEvidence)).toContain(cp);
    expect(Array.isArray(inC.landings) && (inC.landings as unknown[]).length).toBe(1);
    expect(storySnapshot(fx)).toEqual(before);
    expect(JSON.parse(readFileSync(fx.ticket.path, "utf-8")).status).toBe("open");
  }, 60_000);

  it("I5: a default refused as not_due leaves the close holding, with no push", async () => {
    const { fx, cp, expected } = await blocked({ ...CONTENT, dueAt: "2099-01-01T00:00:00.000Z" });
    await expect(resolveCheckpoint(fx.board, cp, expected, { byDefault: true, actor: EMAIL })).rejects.toThrow(/^not_due: /);
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    const before = storySnapshot(fx);
    const run = await runLand(fx, { sha: `${fx.T}..${c1}`, item: fx.ticket.display, close: {} });
    expect(run.result.status).toBe("held");
    expect(run.result.held?.reason).toContain(cp);
    expect(pushes(run.calls)).toHaveLength(0);
    expect(remoteTip(fx)).toBe(fx.T);
    expect(storySnapshot(fx)).toEqual(before);
  }, 60_000);
});

describe("close after an answering ruling (I4)", () => {
  it("I4: an uncommitted typed-cite answer holds the close naming the checkpoint; committed into the range, C completes the dependent", async () => {
    const { fx, cp, expected } = await blocked({ kind: "decision", question: "Ship it?", evidenceRefs: [] });
    const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
    await handleRulingCreate(
      { text: "Ship it", attribution: "owner-direct", date: "2026-12-06", scopeTags: [], clientTaskId: "pen-i4", actor: EMAIL, citesAnswers: [{ id: cp, ...expected }] },
      "json",
      fx.board,
    );
    const live = storySnapshot(fx);
    const held = await runLand(fx, { sha: `${fx.T}..${c1}`, item: fx.ticket.display, close: {} });
    expect(held.result.status).toBe("held");
    expect(held.result.held?.reason).toContain(cp);
    expect(pushes(held.calls)).toHaveLength(0);
    expect(storySnapshot(fx)).toEqual(live);

    const c2 = commitAll(fx, "checkpoint answered by a ruling");
    const before = storySnapshot(fx);
    const run = await runLand(fx, { sha: `${fx.T}..${c2}`, item: fx.ticket.display, close: {} });
    expect(run.result.held?.reason ?? "landed").toBe("landed");
    expect(run.result.status).toBe("landed");
    expect(pushes(run.calls)).toHaveLength(1);
    const closing = run.result.closingCommit!;
    expect(remoteTip(fx)).toBe(closing);
    const inC = JSON.parse(g(fx.repo, "show", `${closing}:${rel(fx, fx.ticket.path)}`)) as Record<string, unknown>;
    expect(inC.status).toBe("complete");
    expect(JSON.stringify(inC.checkpointEvidence)).toContain(cp);
    expect(storySnapshot(fx)).toEqual(before);
  }, 60_000);
});
