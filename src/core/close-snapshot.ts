/**
 * T-576 commit 1: the ledger of a commit, read exactly, and compared with a
 * live board.
 *
 * `land --close` decides a ticket's completion on the live board, then
 * publishes a closing commit built on the reviewed head. That is only sound
 * when the board the decision read is the ledger the head carries, so the
 * close compares the two before deciding.
 *
 * The head side is materialised from tree entries and blobs (`git ls-tree`
 * and one `git cat-file --batch`), never `git archive` or a checkout:
 * export-ignore, export-subst, filters and eol conversion would change what
 * is read. Only regular files are written; a symlink or a submodule under the
 * ledger refuses, so nothing written can point outside the temp directory.
 * The directory lives under the OS temp directory, never the worktree, and is
 * removed whatever happens. Both sides are held to the same strict load rule.
 *
 * Nothing here is exposed yet; the close itself is commit 2.
 */
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { ProjectLoaderError, INTEGRITY_WARNING_TYPES } from "./errors.js";
import { loadProjectNoRecover, sortKeysDeep, type LoadResult } from "./project-loader.js";

/** A refusal the close reports by name; nothing was changed. */
export class CloseSnapshotRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloseSnapshotRefusal";
  }
}

export interface HeadLedgerSource {
  /** The repository's top level (`git rev-parse --show-toplevel`). */
  readonly repoTop: string;
  /** The board's path below `repoTop`, posix separators; "" for a board at the root. */
  readonly boardPath: string;
  /** The full sha of the commit whose ledger is read. */
  readonly head: string;
  readonly env: NodeJS.ProcessEnv;
  /** Bounds each git process. */
  readonly timeoutMs: number;
}

/** Test seams: where the temp directory is made, and how a board is loaded. */
export const closeSnapshotSeams: {
  onTempDir: (dir: string) => void;
  load: (root: string) => Promise<LoadResult>;
} = {
  onTempDir: () => {},
  load: (root) => loadProjectNoRecover(root),
};

/** `<boardPath>/.story`, the ledger path inside the repository. */
export function ledgerPathOf(boardPath: string): string {
  const trimmed = boardPath.replace(/^\/+|\/+$/g, "");
  return trimmed === "" ? ".story" : `${trimmed}/.story`;
}

interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly oid: string;
  readonly path: string;
}

function gitOnce(src: HeadLedgerSource, args: readonly string[], stdin?: Buffer): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", ["--literal-pathspecs", ...args], { cwd: src.repoTop, env: src.env, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill("SIGKILL");
      reject(new CloseSnapshotRefusal(`git ${args[0]} timed out after ${src.timeoutMs} ms reading the head ledger`));
    }, src.timeoutMs);
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => { if (err.length < 4096) err += b.toString("utf-8"); });
    child.on("error", (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new CloseSnapshotRefusal(`git ${args[0]} could not run: ${e.message}`));
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) resolvePromise(Buffer.concat(out));
      else reject(new CloseSnapshotRefusal(`git ${args[0]} failed reading the head ledger: ${err.trim() || `exit ${code}`}`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdin ?? Buffer.alloc(0));
  });
}

async function listLedger(src: HeadLedgerSource, ledgerPath: string): Promise<TreeEntry[]> {
  const raw = await gitOnce(src, ["ls-tree", "-r", "-z", "--full-tree", src.head, "--", ledgerPath]);
  const entries: TreeEntry[] = [];
  for (const record of raw.toString("utf-8").split("\0")) {
    if (record === "") continue;
    const m = /^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(record);
    if (!m) throw new CloseSnapshotRefusal(`unreadable tree entry in the head ledger: ${JSON.stringify(record.slice(0, 80))}`);
    entries.push({ mode: m[1]!, type: m[2]!, oid: m[3]!, path: m[4]! });
  }
  return entries;
}

/** Reads every blob in one `cat-file --batch`, in request order. */
async function readBlobs(src: HeadLedgerSource, oids: readonly string[]): Promise<Buffer[]> {
  if (oids.length === 0) return [];
  const out = await gitOnce(src, ["cat-file", "--batch"], Buffer.from(oids.map((o) => `${o}\n`).join(""), "utf-8"));
  const blobs: Buffer[] = [];
  let at = 0;
  for (const oid of oids) {
    const nl = out.indexOf(0x0a, at);
    if (nl < 0) throw new CloseSnapshotRefusal(`truncated blob stream reading ${oid}`);
    const header = out.subarray(at, nl).toString("utf-8");
    const m = /^([0-9a-f]+) blob (\d+)$/.exec(header);
    if (!m || m[1] !== oid) throw new CloseSnapshotRefusal(`unexpected object reading the head ledger: ${header}`);
    const size = Number(m[2]);
    const start = nl + 1;
    if (start + size + 1 > out.length) throw new CloseSnapshotRefusal(`truncated blob stream reading ${oid}`);
    blobs.push(out.subarray(start, start + size));
    at = start + size + 1;
  }
  return blobs;
}

/**
 * Writes the head's ledger into `<dir>/.story`, names and modes kept.
 * Refuses a symlink, a submodule or anything that is not a regular file, and
 * a head with no ledger at the board's path.
 */
export async function materializeHeadLedger(src: HeadLedgerSource, dir: string): Promise<void> {
  const ledgerPath = ledgerPathOf(src.boardPath);
  const entries = await listLedger(src, ledgerPath);
  if (entries.length === 0) throw new CloseSnapshotRefusal(`${src.head.slice(0, 8)} has no ledger at ${ledgerPath}`);
  for (const e of entries) {
    if (e.mode === "120000") throw new CloseSnapshotRefusal(`head's ledger holds a symlink at ${e.path}; close needs regular files`);
    if (e.type === "commit") throw new CloseSnapshotRefusal(`head's ledger holds a submodule at ${e.path}; close needs regular files`);
    if (e.type !== "blob" || (e.mode !== "100644" && e.mode !== "100755")) {
      throw new CloseSnapshotRefusal(`head's ledger holds a ${e.type} (mode ${e.mode}) at ${e.path}; close needs regular files`);
    }
  }
  const storyDir = resolve(dir, ".story");
  const blobs = await readBlobs(src, entries.map((e) => e.oid));
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const below = e.path.slice(ledgerPath.length + 1);
    const target = resolve(storyDir, below);
    if (below === "" || !target.startsWith(storyDir + sep)) {
      throw new CloseSnapshotRefusal(`head's ledger entry ${e.path} leaves the ledger directory`);
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, blobs[i]!, { flag: "wx" });
    await chmod(target, e.mode === "100755" ? 0o755 : 0o644);
  }
}

/**
 * The strict rule `withProjectLock` applies to a loaded board: an integrity
 * warning refuses, and so does a merge conflict. Applied to both sides.
 */
export async function assertStrictLoad(result: LoadResult): Promise<void> {
  const integrityWarning = result.warnings.find((w) => (INTEGRITY_WARNING_TYPES as readonly string[]).includes(w.type));
  if (integrityWarning) {
    throw new ProjectLoaderError("project_corrupt", `Strict mode: ${integrityWarning.file}: ${integrityWarning.message}`);
  }
  const { assertNoConflicts } = await import("./conflicts.js");
  assertNoConflicts(result.state);
}

/**
 * Materialises the head's ledger into a fresh OS temp directory, loads it
 * strictly, and hands the load to `use`. The directory is removed whatever
 * happens, a refusal or a loader error included.
 */
export async function withHeadLedger<T>(src: HeadLedgerSource, use: (head: LoadResult) => Promise<T> | T): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "storybloq-close-"));
  closeSnapshotSeams.onTempDir(dir);
  try {
    await materializeHeadLedger(src, dir);
    const loaded = await closeSnapshotSeams.load(dir);
    await assertStrictLoad(loaded);
    return await use(loaded);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** What the close's decision reads from a board, by collection. */
export interface LedgerStateView {
  readonly tickets: readonly object[];
  readonly issues: readonly object[];
  readonly notes: readonly object[];
  readonly omittedTickets: readonly { readonly file: string }[];
  readonly roadmap: object;
  readonly config: object;
  readonly handoverFilenames: readonly string[];
}

const canonical = (v: unknown): string => JSON.stringify(sortKeysDeep(v));

/**
 * One canonical string per key. Entities are keyed by kind and id; two
 * records claiming one id keep both, sorted, so a duplicate on one side only
 * is a difference. Omitted records have no reliable id and are keyed by
 * their source path below the board.
 */
export function canonicalLedger(state: LedgerStateView): Map<string, string> {
  const map = new Map<string, string>();
  const byId = (kind: string, list: readonly object[]) => {
    const groups = new Map<string, string[]>();
    for (const e of list) {
      const id = String((e as { id?: unknown }).id);
      const key = `${kind}/${id}`;
      const group = groups.get(key) ?? [];
      group.push(canonical(e));
      groups.set(key, group);
    }
    for (const [key, group] of groups) map.set(key, group.length === 1 ? group[0]! : `[${group.sort().join(",")}]`);
  };
  byId("tickets", state.tickets);
  byId("issues", state.issues);
  byId("notes", state.notes);
  for (const o of state.omittedTickets) map.set(`omitted/${o.file}`, canonical(o));
  map.set("roadmap", canonical(state.roadmap));
  map.set("config", canonical(state.config));
  map.set("handovers", canonical([...state.handoverFilenames].sort()));
  return map;
}

export interface LedgerDifference {
  readonly key: string;
  readonly kind: "absent-on-board" | "absent-at-head" | "differs";
}

/** The first difference in key order, or null when the two ledgers agree. */
export function compareLedgers(head: LedgerStateView, live: LedgerStateView): LedgerDifference | null {
  const a = canonicalLedger(head);
  const b = canonicalLedger(live);
  const keys = [...new Set([...a.keys(), ...b.keys()])].sort();
  for (const key of keys) {
    const x = a.get(key);
    const y = b.get(key);
    if (x === y) continue;
    return { key, kind: x === undefined ? "absent-at-head" : y === undefined ? "absent-on-board" : "differs" };
  }
  return null;
}

/** The close's refusal text for a difference. */
export function describeLedgerDifference(diff: LedgerDifference, head: string): string {
  const h = head.slice(0, 8);
  const what = diff.kind === "absent-on-board"
    ? `present in ${h}, absent on the board`
    : diff.kind === "absent-at-head"
      ? `on the board, absent in ${h}`
      : `the board's copy differs from ${h}`;
  return `board differs from ${h} at ${diff.key}: ${what}; commit or discard the change, then retry`;
}

/**
 * The record the close rewrites must be exactly head's: its worktree bytes
 * equal head's blob and nothing is staged for it. `recordPath` is relative to
 * `repoTop`, posix separators.
 */
export async function assertRecordCleanAtHead(src: HeadLedgerSource, recordPath: string, worktreeBytes: Buffer): Promise<void> {
  const entries = (await gitOnce(src, ["ls-tree", "-z", "--full-tree", src.head, "--", recordPath])).toString("utf-8").split("\0").filter(Boolean);
  const m = entries.length === 1 ? /^(\d{6}) blob ([0-9a-f]+)\t/.exec(entries[0]!) : null;
  if (!m) throw new CloseSnapshotRefusal(`${recordPath} is not a file in ${src.head.slice(0, 8)}`);
  const [blob] = await readBlobs(src, [m[2]!]);
  if (!blob!.equals(worktreeBytes)) throw new CloseSnapshotRefusal(`${recordPath} has uncommitted changes; commit or discard them, then retry`);
  const staged = (await gitOnce(src, ["diff", "--cached", "--no-renames", "--name-only", "-z", src.head, "--", recordPath])).toString("utf-8");
  if (staged !== "") throw new CloseSnapshotRefusal(`${recordPath} has a staged change; commit or unstage it, then retry`);
}
