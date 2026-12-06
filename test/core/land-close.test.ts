/**
 * T-576 part 2a: `land` with `close` holds at step `close` on every slice
 * precondition (before any network call) and on every difference between the
 * live board and the reviewed head's ledger (under the close lock, before any
 * push). A close that passes every check holds naming the part not built yet.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDirs, isolateGit } from "../mcp/board-git-fixtures.js";
import { handleTicketCreate, handleTicketUpdate } from "../../src/cli/commands/ticket.js";
import { handleCheckpointCreate, handleCheckpointEnable } from "../../src/cli/commands/checkpoint.js";
import { withProjectLock, PENDING_JOURNAL_MESSAGE } from "../../src/core/project-loader.js";
import { commit, fixture, g, network, pushes, runLand, sha256, writePendingJournal, type Fx, type LandRun } from "./land-fixtures.js";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });

const NOT_BUILT = "the closing commit is not built in this build (T-576 part 2a)";

function expectCloseHold(run: LandRun, reason: string): void {
  expect(run.result.status).toBe("held");
  expect(run.result.held?.step).toBe("close");
  expect(run.result.held?.reason).toBe(reason);
  expect(pushes(run.calls)).toHaveLength(0);
}

/** A reviewed commit on top of the remote tip, checked out on main. */
function reviewed(fx: Fx): string {
  return commit(fx, { "c1.txt": "1\n" }, "c1");
}

function commitBoard(fx: Fx, message: string): string {
  g(fx.repo, "add", "-A");
  g(fx.repo, "commit", "-q", "-m", message);
  return g(fx.repo, "rev-parse", "HEAD").trim();
}

function storyHashes(fx: Fx): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name), `${rel}${e.name}/`);
      else out[`${rel}${e.name}`] = sha256(join(dir, e.name));
    }
  };
  walk(join(fx.board, ".story"), "");
  return out;
}

const idOf = (output: string): string => (JSON.parse(output) as { data: { id: string } }).data.id;

describe("close preconditions (T-576 part 2a), before any network call", () => {
  it("A1: close without an item holds", async () => {
    const fx = await fixture();
    const run = await runLand(fx, { sha: reviewed(fx), close: {} });
    expectCloseHold(run, "close needs an item");
    expect(network(run.calls)).toHaveLength(0);
  });

  it("A2: an issue holds: close supports tickets only", async () => {
    const fx = await fixture();
    const run = await runLand(fx, { sha: reviewed(fx), item: fx.issue.display, close: {} });
    expectCloseHold(run, "close supports tickets only");
    expect(network(run.calls)).toHaveLength(0);
  });

  it("A3: a complete ticket holds", async () => {
    const fx = await fixture();
    await handleTicketUpdate(fx.ticket.id, { status: "complete" }, "json", fx.board, true);
    commitBoard(fx, "done");
    const run = await runLand(fx, { sha: reviewed(fx), item: fx.ticket.display, close: {} });
    expectCloseHold(run, "the ticket is already complete");
    expect(network(run.calls)).toHaveLength(0);
  });

  it("R4: a board outside the landed repository holds", async () => {
    const fx = await fixture({ board: "separate" });
    const run = await runLand(fx, { sha: reviewed(fx), item: fx.ticket.display, close: {} });
    expect(run.result.held?.step).toBe("close");
    expect(run.result.held?.reason).toMatch(/^board \S+ is outside the repository \S+$/);
    expect(network(run.calls)).toHaveLength(0);
  });

  it("A4: a detached HEAD holds", async () => {
    const fx = await fixture();
    const c1 = reviewed(fx);
    g(fx.repo, "checkout", "-q", "--detach", c1);
    const run = await runLand(fx, { sha: c1, item: fx.ticket.display, close: {} });
    expectCloseHold(run, "HEAD is detached; check out the branch whose tip is the reviewed head");
    expect(network(run.calls)).toHaveLength(0);
  });

  it("A5: a checked-out branch not at the reviewed head holds", async () => {
    const fx = await fixture();
    const c1 = reviewed(fx);
    g(fx.repo, "checkout", "-q", "-b", "side", fx.T);
    const run = await runLand(fx, { sha: c1, item: fx.ticket.display, close: {} });
    expectCloseHold(run, `side is not at the reviewed head ${c1.slice(0, 8)}; check out the branch whose tip it is`);
    expect(network(run.calls)).toHaveLength(0);
  });
});

describe("the live board against the reviewed head, under the close lock (T-576 part 2a)", () => {
  it("I6: a clean board passes every check and holds at the part not built yet", async () => {
    const fx = await fixture();
    const run = await runLand(fx, { sha: reviewed(fx), item: fx.ticket.display, close: {} });
    expectCloseHold(run, NOT_BUILT);
  });

  it("J1: a pending journal is refused by the close lock, never recovered", async () => {
    const fx = await fixture();
    const c1 = reviewed(fx);
    let before: Record<string, string> = {};
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: { hooks: { beforeLock: () => { writePendingJournal(fx.board, fx.issue.path); before = storyHashes(fx); } } },
    });
    expectCloseHold(run, PENDING_JOURNAL_MESSAGE);
    expect(storyHashes(fx)).toEqual(before);
  });

  it("I1: a prerequisite checkpoint deleted on the board holds, naming it", async () => {
    const fx = await fixture();
    await handleCheckpointEnable("json", fx.board);
    const cp = idOf((await handleCheckpointCreate({ title: "Pick", owner: "owner", kind: "decision", question: "a or b?", phase: null }, "json", fx.board)).output);
    await handleTicketUpdate(fx.ticket.id, { blockedBy: [cp] }, "json", fx.board);
    commitBoard(fx, "checkpoint");
    const c1 = reviewed(fx);
    const dir = join(fx.board, ".story", "tickets");
    unlinkSync(join(dir, readdirSync(dir).find((f) => JSON.parse(readFileSync(join(dir, f), "utf-8")).id === cp)!));
    const run = await runLand(fx, { sha: `${fx.T}..${c1}`, item: fx.ticket.display, close: {} });
    expectCloseHold(run, `board differs from ${c1.slice(0, 8)} at tickets/${cp}: present in ${c1.slice(0, 8)}, absent on the board; commit or discard the change, then retry`);
  });

  it("I4: an untracked ticket on the board holds", async () => {
    const fx = await fixture();
    const c1 = reviewed(fx);
    const extra = idOf((await handleTicketCreate({ title: "Untracked", type: "task", phase: null, description: "", blockedBy: [], parentTicket: null }, "json", fx.board)).output);
    const run = await runLand(fx, { sha: c1, item: fx.ticket.display, close: {} });
    expectCloseHold(run, `board differs from ${c1.slice(0, 8)} at tickets/${extra}: on the board, absent in ${c1.slice(0, 8)}; commit or discard the change, then retry`);
  });

  it("I5: the record with head's bytes but a staged change holds", async () => {
    const fx = await fixture();
    const c1 = reviewed(fx);
    const original = readFileSync(fx.ticket.path);
    writeFileSync(fx.ticket.path, original.toString("utf-8").replace("Land me", "Staged"));
    const rel = fx.ticket.path.slice(fx.repo.length + 1);
    g(fx.repo, "add", "--", rel);
    writeFileSync(fx.ticket.path, original);
    const run = await runLand(fx, { sha: c1, item: fx.ticket.display, close: {} });
    expectCloseHold(run, `${rel} has a staged change; commit or unstage it, then retry`);
  });

  it("I5b: the record reformatted (same content, different bytes) holds", async () => {
    const fx = await fixture();
    const c1 = reviewed(fx);
    writeFileSync(fx.ticket.path, `${JSON.stringify(JSON.parse(readFileSync(fx.ticket.path, "utf-8")))}\n`);
    const rel = fx.ticket.path.slice(fx.repo.length + 1);
    const run = await runLand(fx, { sha: c1, item: fx.ticket.display, close: {} });
    expectCloseHold(run, `${rel} has uncommitted changes; commit or discard them, then retry`);
  });

  it("K3a: the clock starts before the lock is requested, so a long wait for the lock spends the budget", async () => {
    const fx = await fixture();
    const c1 = reviewed(fx);
    let competitor: Promise<void> = Promise.resolve();
    const run = await runLand(fx, {
      sha: c1, item: fx.ticket.display,
      close: {
        prepushDeadlineMs: 1_000,
        hooks: {
          beforeLock: async () => {
            let entered!: () => void;
            const inside = new Promise<void>((r) => { entered = r; });
            competitor = withProjectLock(fx.board, { strict: false }, async () => {
              entered();
              await new Promise((r) => setTimeout(r, 1_500));
            });
            await inside;
          },
        },
      },
    });
    await competitor;
    expectCloseHold(run, "close deadline passed before push");
  }, 30_000);
});
