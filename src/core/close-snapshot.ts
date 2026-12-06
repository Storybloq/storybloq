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
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, open, rm, stat, type FileHandle } from "node:fs/promises";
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

/**
 * Limits on what reading a head's ledger may cost. This repository's own
 * ledger is about 35 MB in some 2,200 files, so the defaults leave room for
 * several times that while refusing an attachment-sized object.
 */
export interface LedgerReadLimits {
  /** The `ls-tree` listing, held in memory to be parsed. */
  readonly maxListingBytes: number;
  /** Any one blob, streamed to its file. */
  readonly maxObjectBytes: number;
  /** All blobs together. */
  readonly maxTotalBytes: number;
}

export const DEFAULT_LEDGER_READ_LIMITS: LedgerReadLimits = {
  maxListingBytes: 16 * 1024 * 1024,
  maxObjectBytes: 16 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
};

/** Test seams: where the temp directory is made, and how a board is loaded. */
export const closeSnapshotSeams: {
  onTempDir: (dir: string) => void;
  load: (root: string) => Promise<LoadResult>;
  limits: LedgerReadLimits;
  onSpawn: (proc: ChildProcess) => void;
  beforeCleanup: () => void;
  write: (file: FileHandle, buffer: Buffer, offset: number, length: number) => Promise<{ bytesWritten: number; buffer: Buffer }>;
} = {
  onTempDir: () => {},
  load: (root) => loadProjectNoRecover(root),
  limits: DEFAULT_LEDGER_READ_LIMITS,
  onSpawn: () => {},
  beforeCleanup: () => {},
  write: (file, buffer, offset, length) => file.write(buffer, offset, length),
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

interface Child {
  /** The outcome: resolves on exit 0, rejects with a named refusal otherwise. Settles only after the process has closed. */
  readonly done: Promise<void>;
  /** Resolves once the process has exited and its pipes have closed. */
  readonly closed: Promise<void>;
  readonly stdout: NodeJS.ReadableStream;
  /** Kills git and waits until it has closed. */
  stop(): Promise<void>;
}

/**
 * Starts git with a timeout. Every way out, a timeout included, settles only
 * after the child has closed, so no caller returns while git or its pipes are
 * still alive. Output is consumed by the caller.
 */
function startGit(src: HeadLedgerSource, args: readonly string[], stdin?: Buffer): Child {
  const child = spawn("git", ["--literal-pathspecs", ...args], { cwd: src.repoTop, env: src.env, stdio: ["pipe", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (b: Buffer) => { if (err.length < 4096) err += b.toString("utf-8"); });
  child.stdin.on("error", () => {});
  let spawnError: Error | null = null;
  const closed = new Promise<number | null>((resolveClosed) => {
    child.on("close", (code) => resolveClosed(code));
    child.on("error", (e) => {
      spawnError = e;
      // A child that never started emits no close.
      if (child.pid === undefined) resolveClosed(null);
    });
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, src.timeoutMs);
  // The callback runs only once every lifecycle handler is installed. If it
  // throws, git is killed and the outcome is that error, after closure.
  let seamError: unknown = null;
  try {
    closeSnapshotSeams.onSpawn(child);
  } catch (e) {
    seamError = e;
    child.kill("SIGKILL");
  }
  child.stdin.end(seamError === null ? (stdin ?? Buffer.alloc(0)) : Buffer.alloc(0));
  const done = closed.then((code) => {
    clearTimeout(timer);
    if (seamError !== null) throw seamError;
    if (timedOut) throw new CloseSnapshotRefusal(`git ${args[0]} timed out after ${src.timeoutMs} ms reading the head ledger`);
    if (spawnError !== null && child.pid === undefined) throw new CloseSnapshotRefusal(`git ${args[0]} could not run: ${(spawnError as Error).message}`);
    if (code !== 0) throw new CloseSnapshotRefusal(`git ${args[0]} failed reading the head ledger: ${err.trim() || `exit ${code}`}`);
  });
  done.catch(() => {});
  return {
    done,
    closed: closed.then(() => {}),
    stdout: child.stdout,
    stop: async () => {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    },
  };
}

/** Runs git and returns its whole output, refusing past `maxBytes`. */
async function gitOnce(src: HeadLedgerSource, args: readonly string[], maxBytes: number): Promise<Buffer> {
  const child = startGit(src, args);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) throw new CloseSnapshotRefusal(`git ${args[0]} output is over the ${maxBytes}-byte limit reading the head ledger`);
      chunks.push(chunk);
    }
    await child.done;
  } catch (e) {
    await child.stop();
    throw e;
  }
  return Buffer.concat(chunks, size);
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

async function listLedger(src: HeadLedgerSource, ledgerPath: string): Promise<TreeEntry[]> {
  const raw = await gitOnce(src, ["ls-tree", "-r", "-z", "--full-tree", src.head, "--", ledgerPath], closeSnapshotSeams.limits.maxListingBytes);
  const entries: TreeEntry[] = [];
  // Split at the byte level: a path is decoded strictly on its own, so an
  // invalid name refuses instead of turning into a different one.
  let at = 0;
  while (at < raw.length) {
    let end = raw.indexOf(0, at);
    if (end < 0) end = raw.length;
    const record = raw.subarray(at, end);
    at = end + 1;
    if (record.length === 0) continue;
    const tab = record.indexOf(0x09);
    const header = tab < 0 ? null : /^(\d{6}) (\w+) ([0-9a-f]+)$/.exec(record.subarray(0, tab).toString("latin1"));
    if (!header) throw new CloseSnapshotRefusal(`unreadable tree entry in the head ledger: ${JSON.stringify(record.subarray(0, 80).toString("latin1"))}`);
    let path: string;
    try {
      path = strictUtf8.decode(record.subarray(tab + 1));
    } catch {
      throw new CloseSnapshotRefusal(`head's ledger holds a filename that is not valid UTF-8 under ${ledgerPath}; close needs UTF-8 names`);
    }
    entries.push({ mode: header[1]!, type: header[2]!, oid: header[3]!, path });
  }
  return entries;
}

/**
 * Streams blobs from one `cat-file --batch` into their files, in request
 * order. Only a header line is ever buffered; content goes to disk as it
 * arrives, with stdout paused while each write completes. A blob over the
 * per-object limit, or a running total over the aggregate limit, kills git
 * and refuses by name.
 */
async function streamBlobs(src: HeadLedgerSource, items: readonly { oid: string; path: string; target: string; mode: number }[]): Promise<void> {
  if (items.length === 0) return;
  const { maxObjectBytes, maxTotalBytes } = closeSnapshotSeams.limits;
  const child = startGit(src, ["cat-file", "--batch"], Buffer.from(items.map((i) => `${i.oid}\n`).join(""), "utf-8"));
  let index = 0;
  let header: Buffer = Buffer.alloc(0);
  let remaining = -1; // content bytes left in the current object; -1 while reading a header
  let trailer = false; // the newline after content
  let total = 0;
  let file: FileHandle | null = null;
  const sizes: number[] = [];
  const openNext = async (size: number) => {
    const item = items[index]!;
    if (size > maxObjectBytes) throw new CloseSnapshotRefusal(`head's ledger object ${item.path} is ${size} bytes, over the ${maxObjectBytes}-byte limit`);
    total += size;
    if (total > maxTotalBytes) throw new CloseSnapshotRefusal(`head's ledger is over the ${maxTotalBytes}-byte limit (at ${item.path})`);
    await mkdir(dirname(item.target), { recursive: true });
    file = await open(item.target, "wx", item.mode);
  };
  const closeCurrent = async () => {
    const item = items[index]!;
    await file!.close();
    file = null;
    await chmod(item.target, item.mode);
    index++;
  };
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      let at = 0;
      while (at < chunk.length) {
        if (trailer) {
          if (chunk[at] !== 0x0a) throw new CloseSnapshotRefusal("malformed blob stream reading the head ledger");
          trailer = false;
          at++;
          continue;
        }
        if (remaining < 0) {
          if (index >= items.length) throw new CloseSnapshotRefusal("unexpected extra output reading the head ledger");
          const nl = chunk.indexOf(0x0a, at);
          const part = chunk.subarray(at, nl < 0 ? chunk.length : nl);
          if (header.length + part.length > 256) throw new CloseSnapshotRefusal("malformed blob header reading the head ledger");
          header = Buffer.concat([header, part]);
          if (nl < 0) { at = chunk.length; continue; }
          at = nl + 1;
          const text = header.toString("latin1");
          header = Buffer.alloc(0);
          const m = /^([0-9a-f]+) blob (\d+)$/.exec(text);
          if (!m || m[1] !== items[index]!.oid) throw new CloseSnapshotRefusal(`unexpected object reading the head ledger: ${text.slice(0, 120)}`);
          remaining = Number(m[2]);
          sizes[index] = remaining;
          await openNext(remaining);
          if (remaining === 0) { remaining = -1; trailer = true; await closeCurrent(); }
          continue;
        }
        const take = Math.min(remaining, chunk.length - at);
        await writeFully(file!, chunk, at, take, items[index]!.path);
        at += take;
        remaining -= take;
        if (remaining === 0) { remaining = -1; trailer = true; await closeCurrent(); }
      }
    }
    await child.done;
    if (index !== items.length || remaining >= 0 || trailer) throw new CloseSnapshotRefusal("truncated blob stream reading the head ledger");
  } catch (e) {
    await child.stop();
    throw e;
  } finally {
    if (file !== null) await (file as FileHandle).close().catch(() => {});
  }
  // Cheap, and catches any write that reported more than it wrote.
  for (let i = 0; i < items.length; i++) {
    const actual = (await stat(items[i]!.target)).size;
    if (actual !== sizes[i]) throw new CloseSnapshotRefusal(`materialised ${items[i]!.path} is ${actual} bytes, expected ${sizes[i]}`);
  }
}

/**
 * Writes the whole slice, advancing by what each write reports. A write that
 * makes no progress refuses rather than looping.
 */
async function writeFully(file: FileHandle, buffer: Buffer, offset: number, length: number, path: string): Promise<void> {
  let done = 0;
  while (done < length) {
    const { bytesWritten } = await closeSnapshotSeams.write(file, buffer, offset + done, length - done);
    if (bytesWritten <= 0) throw new CloseSnapshotRefusal(`writing ${path} made no progress`);
    done += bytesWritten;
  }
}

/** One blob, bounded by the per-object limit. */
async function readBlob(src: HeadLedgerSource, oid: string): Promise<Buffer> {
  const out = await gitOnce(src, ["cat-file", "blob", oid], closeSnapshotSeams.limits.maxObjectBytes);
  return out;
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
  const items = entries.map((e) => {
    const below = e.path.slice(ledgerPath.length + 1);
    const target = resolve(storyDir, below);
    if (below === "" || !target.startsWith(storyDir + sep)) {
      throw new CloseSnapshotRefusal(`head's ledger entry ${e.path} leaves the ledger directory`);
    }
    return { oid: e.oid, path: e.path, target, mode: e.mode === "100755" ? 0o755 : 0o644 };
  });
  await streamBlobs(src, items);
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
  try {
    closeSnapshotSeams.onTempDir(dir);
    await materializeHeadLedger(src, dir);
    const loaded = await closeSnapshotSeams.load(dir);
    await assertStrictLoad(loaded);
    return await use(loaded);
  } finally {
    try {
      closeSnapshotSeams.beforeCleanup();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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
export async function assertRecordCleanAtHead(src: HeadLedgerSource, recordPath: string, worktreeBytes: Buffer, timeoutFor?: () => number): Promise<void> {
  /** Each git process gets a fresh timeout; `timeoutFor` may refuse instead. */
  const at = (): HeadLedgerSource => (timeoutFor ? { ...src, timeoutMs: timeoutFor() } : src);
  const entries = (await gitOnce(at(), ["ls-tree", "-z", "--full-tree", src.head, "--", recordPath], closeSnapshotSeams.limits.maxListingBytes)).toString("utf-8").split("\0").filter(Boolean);
  const m = entries.length === 1 ? /^(\d{6}) blob ([0-9a-f]+)\t/.exec(entries[0]!) : null;
  if (!m) throw new CloseSnapshotRefusal(`${recordPath} is not a file in ${src.head.slice(0, 8)}`);
  const blob = await readBlob(at(), m[2]!);
  if (!blob.equals(worktreeBytes)) throw new CloseSnapshotRefusal(`${recordPath} has uncommitted changes; commit or discard them, then retry`);
  const staged = (await gitOnce(at(), ["diff", "--cached", "--no-renames", "--name-only", "-z", src.head, "--", recordPath], closeSnapshotSeams.limits.maxListingBytes)).toString("utf-8");
  if (staged !== "") throw new CloseSnapshotRefusal(`${recordPath} has a staged change; commit or unstage it, then retry`);
}
