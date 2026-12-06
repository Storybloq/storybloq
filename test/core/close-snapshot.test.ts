/**
 * T-576 commit 1: the head ledger is read from tree entries and blobs, held
 * to the strict load rule, and compared with the live board.
 *
 * S rows: snapshot fidelity (nested board, export attributes, mixed
 * filenames, team fields, unparseable files, symlinks, temp cleanup).
 * I rows: differences the close must refuse on (unit level here; the close
 * itself is commit 2).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDirs, git, isolateGit, tempDir } from "../mcp/board-git-fixtures.js";
import { initProject } from "../../src/core/init.js";
import { handleTicketCreate, handleTicketUpdate } from "../../src/cli/commands/ticket.js";
import { handleNoteCreate } from "../../src/cli/commands/note.js";
import { handleCheckpointCreate, handleCheckpointEnable } from "../../src/cli/commands/checkpoint.js";
import { loadProjectNoRecover, type LoadResult } from "../../src/core/project-loader.js";
import {
  assertRecordCleanAtHead,
  assertStrictLoad,
  canonicalLedger,
  closeSnapshotSeams,
  compareLedgers,
  describeLedgerDifference,
  ledgerPathOf,
  withHeadLedger,
  type HeadLedgerSource,
  type LedgerStateView,
} from "../../src/core/close-snapshot.js";

let restoreGit: () => void;
const seams = { ...closeSnapshotSeams };
let made: string[] = [];
beforeEach(() => {
  restoreGit = isolateGit();
  made = [];
  closeSnapshotSeams.onTempDir = (dir) => { made.push(dir); };
});
afterEach(() => {
  Object.assign(closeSnapshotSeams, seams);
  restoreGit();
  cleanupTempDirs();
});

interface Board {
  repo: string;
  board: string;
  boardPath: string;
  ticketId: string;
}

function commitAll(repo: string, message = "c"): string {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--allow-empty", "-m", message);
  return git(repo, "rev-parse", "HEAD").trim();
}

function idOf(output: string): string {
  const parsed = JSON.parse(output) as { data: { id: string } };
  return parsed.data.id;
}

async function makeBoard(boardPath = ""): Promise<Board> {
  const repo = tempDir("close-snap");
  git(repo, "init", "-q", "-b", "main");
  const board = boardPath === "" ? repo : join(repo, ...boardPath.split("/"));
  mkdirSync(board, { recursive: true });
  await initProject(board, { name: "fixture" });
  const t = await handleTicketCreate({ title: "Close me", type: "task", phase: null, description: "", blockedBy: [], parentTicket: null }, "json", board);
  writeFileSync(join(repo, "code.txt"), "x\n");
  commitAll(repo, "init");
  return { repo, board, boardPath, ticketId: idOf(t.output) };
}

function head(b: Board): string {
  return git(b.repo, "rev-parse", "HEAD").trim();
}

function source(b: Board, sha = head(b)): HeadLedgerSource {
  return { repoTop: b.repo, boardPath: b.boardPath, head: sha, env: process.env, timeoutMs: 30_000 };
}

async function live(b: Board): Promise<LoadResult> {
  return loadProjectNoRecover(b.board);
}

async function compareWithHead(b: Board) {
  const l = await live(b);
  return withHeadLedger(source(b), (h) => compareLedgers(h.state, l.state));
}

function ticketFile(b: Board, id: string): string {
  const dir = join(b.board, ".story", "tickets");
  const name = readdirSync(dir).find((f) => JSON.parse(readFileSync(join(dir, f), "utf-8")).id === id);
  if (!name) throw new Error(`no file for ${id}`);
  return join(dir, name);
}

function allRemoved(): boolean {
  return made.length > 0 && made.every((d) => !existsSync(d));
}

describe("head ledger snapshot (T-576 S rows)", () => {
  it("S1: a board below the repository root is read at its own path and matches", async () => {
    const b = await makeBoard("sub/app");
    expect(ledgerPathOf(b.boardPath)).toBe("sub/app/.story");
    expect(await compareWithHead(b)).toBeNull();
    expect(allRemoved()).toBe(true);
  });

  it("S2: export-ignore and export-subst have no effect on the snapshot", async () => {
    const b = await makeBoard();
    await handleNoteCreate({ content: "kept" }, "json", b.board);
    const t = await handleTicketCreate({ title: "Subst $Format:%H$", type: "task", phase: null, description: "", blockedBy: [], parentTicket: null }, "json", b.board);
    const substFile = ticketFile(b, idOf(t.output)).slice(b.repo.length + 1);
    writeFileSync(join(b.repo, ".gitattributes"), `.story/notes/** export-ignore\n${substFile} export-subst\n`);
    commitAll(b.repo, "attrs");
    expect(await compareWithHead(b)).toBeNull();
  });

  it("S3: mixed legacy and hash filenames are read with their names", async () => {
    const b = await makeBoard();
    const hashFile = ticketFile(b, b.ticketId);
    const raw = JSON.parse(readFileSync(hashFile, "utf-8")) as Record<string, unknown>;
    const legacy = { ...raw, id: "T-900", title: "Legacy" };
    delete (legacy as Record<string, unknown>).displayId;
    writeFileSync(join(b.board, ".story", "tickets", "T-900.json"), `${JSON.stringify(legacy, null, 2)}\n`);
    commitAll(b.repo, "legacy");
    const l = await live(b);
    expect(l.state.tickets.map((t) => t.id)).toContain("T-900");
    expect(await withHeadLedger(source(b), (h) => {
      expect(h.state.tickets.map((t) => t.id).sort()).toEqual(l.state.tickets.map((t) => t.id).sort());
      return compareLedgers(h.state, l.state);
    })).toBeNull();
  });

  it("S4: team fields in the config are carried and compared", async () => {
    const b = await makeBoard();
    const cfgPath = join(b.board, ".story", "config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf-8")) as Record<string, unknown>;
    cfg.team = { enabled: true, minCliVersion: "1.0.0" };
    writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(b.repo, "team");
    expect(await withHeadLedger(source(b), (h) => (h.state.config as Record<string, unknown>).team)).toEqual({ enabled: true, minCliVersion: "1.0.0" });
    expect(await compareWithHead(b)).toBeNull();
  });

  it("S5: an unparseable ticket in head's ledger is refused by the strict rule, and the temp directory is removed", async () => {
    const b = await makeBoard();
    writeFileSync(join(b.board, ".story", "tickets", "T-901.json"), "{broken\n");
    commitAll(b.repo, "broken");
    await expect(withHeadLedger(source(b), () => "loaded")).rejects.toThrow(/Strict mode: .*T-901\.json/);
    expect(allRemoved()).toBe(true);
  });

  it("S5 comparator: omitted records are keyed by their path, not their absent id", () => {
    const base: LedgerStateView = { tickets: [], issues: [], notes: [], omittedTickets: [], roadmap: {}, config: {}, handoverFilenames: [] };
    const headView = { ...base, omittedTickets: [{ file: "tickets/a.json", reason: "parse" }, { file: "tickets/b.json", reason: "parse" }] };
    const liveView = { ...base, omittedTickets: [{ file: "tickets/c.json", reason: "parse" }, { file: "tickets/b.json", reason: "parse" }] };
    expect(compareLedgers(headView, liveView)).toEqual({ key: "omitted/tickets/a.json", kind: "absent-on-board" });
    expect(compareLedgers(headView, { ...base, omittedTickets: [...headView.omittedTickets] })).toBeNull();
    expect(canonicalLedger(headView).has("omitted/tickets/b.json")).toBe(true);
  });

  it("S6: a symlink under head's ledger refuses, and the temp directory is removed", async () => {
    const b = await makeBoard();
    symlinkSync("../../code.txt", join(b.board, ".story", "notes-link.json"));
    commitAll(b.repo, "link");
    await expect(withHeadLedger(source(b), () => "loaded")).rejects.toThrow("head's ledger holds a symlink at .story/notes-link.json; close needs regular files");
    expect(allRemoved()).toBe(true);
  });

  it("S7: an unparseable ticket on the live board only is refused by the same strict rule and differs from head", async () => {
    const b = await makeBoard();
    writeFileSync(join(b.board, ".story", "tickets", "T-902.json"), "{broken\n");
    const l = await live(b);
    await expect(assertStrictLoad(l)).rejects.toThrow(/Strict mode: .*T-902\.json/);
    expect(await withHeadLedger(source(b), (h) => compareLedgers(h.state, l.state))).toEqual({ key: "omitted/.story/tickets/T-902.json", kind: "absent-at-head" });
  });

  it("S8: the temp directory is removed when the loader throws", async () => {
    const b = await makeBoard();
    closeSnapshotSeams.load = async () => { throw new Error("loader failed"); };
    await expect(withHeadLedger(source(b), () => "loaded")).rejects.toThrow("loader failed");
    expect(allRemoved()).toBe(true);
  });

  it("S9: the snapshot is written outside the worktree, file for file with head's tree", async () => {
    const b = await makeBoard();
    const files = git(b.repo, "ls-tree", "-r", "--name-only", "HEAD", "--", ".story").trim().split("\n").map((p) => p.slice(".story/".length)).sort();
    const seen = await withHeadLedger(source(b), () => {
      const dir = made[0]!;
      expect(dir.startsWith(b.repo)).toBe(false);
      const walk = (d: string, prefix = ""): string[] => readdirSync(join(d, prefix), { withFileTypes: true })
        .flatMap((e) => (e.isDirectory() ? walk(d, join(prefix, e.name)) : [join(prefix, e.name)]));
      return walk(join(dir, ".story")).sort();
    });
    expect(seen).toEqual(files);
  });
});

describe("live board against head (T-576 I rows, unit level)", () => {
  async function checkpointBoard(): Promise<Board & { checkpointId: string }> {
    const b = await makeBoard();
    await handleCheckpointEnable("json", b.board);
    const c = await handleCheckpointCreate({ title: "Pick", owner: "owner", kind: "decision", question: "a or b?", phase: null }, "json", b.board);
    const checkpointId = idOf(c.output);
    await handleTicketUpdate(b.ticketId, { blockedBy: [checkpointId] }, "json", b.board);
    commitAll(b.repo, "checkpoint");
    return { ...b, checkpointId };
  }

  it("I1: a prerequisite checkpoint deleted on the board is a difference naming it", async () => {
    const b = await checkpointBoard();
    unlinkSync(ticketFile(b, b.checkpointId));
    const diff = await compareWithHead(b);
    expect(diff).toEqual({ key: `tickets/${b.checkpointId}`, kind: "absent-on-board" });
    expect(describeLedgerDifference(diff!, head(b))).toBe(
      `board differs from ${head(b).slice(0, 8)} at tickets/${b.checkpointId}: present in ${head(b).slice(0, 8)}, absent on the board; commit or discard the change, then retry`,
    );
  });

  it("I2: a checkpoint converted on the board (its owner-checkpoint marker removed) is a difference", async () => {
    const b = await checkpointBoard();
    const file = ticketFile(b, b.checkpointId);
    const raw = JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
    expect(raw.ownerCheckpoint).toBeDefined();
    delete raw.ownerCheckpoint;
    writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
    expect(await compareWithHead(b)).toEqual({ key: `tickets/${b.checkpointId}`, kind: "differs" });
  });

  it("I3: a changed graph dependency on another ticket is a difference", async () => {
    const b = await makeBoard();
    const other = idOf((await handleTicketCreate({ title: "Other", type: "task", phase: null, description: "", blockedBy: [], parentTicket: null }, "json", b.board)).output);
    commitAll(b.repo, "other");
    await handleTicketUpdate(other, { blockedBy: [b.ticketId] }, "json", b.board);
    expect(await compareWithHead(b)).toEqual({ key: `tickets/${other}`, kind: "differs" });
  });

  it("I4: an untracked new ticket on the board is a difference", async () => {
    const b = await makeBoard();
    const extra = idOf((await handleTicketCreate({ title: "Untracked", type: "task", phase: null, description: "", blockedBy: [], parentTicket: null }, "json", b.board)).output);
    expect(await compareWithHead(b)).toEqual({ key: `tickets/${extra}`, kind: "absent-at-head" });
  });

  it("I5: the record matching head's bytes but carrying a staged change is refused", async () => {
    const b = await makeBoard();
    const file = ticketFile(b, b.ticketId);
    const rel = file.slice(b.repo.length + 1);
    const original = readFileSync(file);
    await expect(assertRecordCleanAtHead(source(b), rel, original)).resolves.toBeUndefined();
    writeFileSync(file, original.toString("utf-8").replace("Close me", "Staged edit"));
    git(b.repo, "add", "--", rel);
    writeFileSync(file, original);
    await expect(assertRecordCleanAtHead(source(b), rel, readFileSync(file))).rejects.toThrow(`${rel} has a staged change; commit or unstage it, then retry`);
  });

  it("I5b: uncommitted bytes in the record are refused", async () => {
    const b = await makeBoard();
    const file = ticketFile(b, b.ticketId);
    const rel = file.slice(b.repo.length + 1);
    writeFileSync(file, readFileSync(file, "utf-8").replace("Close me", "Dirty"));
    await expect(assertRecordCleanAtHead(source(b), rel, readFileSync(file))).rejects.toThrow(`${rel} has uncommitted changes; commit or discard them, then retry`);
  });

  it("I6: a clean board equals its head (the positive control for every I row)", async () => {
    const b = await checkpointBoard();
    expect(await compareWithHead(b)).toBeNull();
  });
});
