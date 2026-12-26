import { AsyncLocalStorage } from "node:async_hooks";
import { sep } from "node:path";

/**
 * ISS-1107: the board files one write call actually published or removed.
 *
 * A board write tool (MCP) or command (CLI) runs its handler inside a
 * context; the project-loader choke points record each logical target after
 * the operation succeeded. The reply then reads each recorded path's git
 * state, so the path is the file written, never one derived from a display id
 * (hash filenames and legacy display-id filenames both come out exact).
 *
 * Only logical targets are recorded: temp files, the transaction journal and
 * recovery never reach `recordBoardTarget`. With no context active the call is
 * a no-op, so every other caller is unaffected.
 */

export type BoardTargetKind = "write" | "delete";

export interface BoardWriteContext {
  /** The tool or command name, used for the commit verb. */
  readonly tool: string;
  /** Whether the caller asked for a path-scoped commit. */
  readonly commit: boolean;
  /** Absolute path to final kind, in first-recorded order. */
  readonly targets: Map<string, BoardTargetKind>;
  /**
   * T-538: targets outside `.story/` that a commit must include for the write
   * to be whole (a checkpoint's copied evidence file). Absent means none.
   */
  readonly required?: Set<string>;
  /**
   * ISS-1561: the required files are only right together, so a commit that
   * cannot hold every one of them holds none (config.json saying checkpoints
   * are on, without the attributes block that protects an older clone).
   */
  requiredTogether?: boolean;
  /**
   * ISS-1538: the one record this command acted on, named by a writer that
   * touches more than one file. The commit subject gives the command's verb to
   * this record and to no other. Absent: the call wrote a single record.
   */
  primary?: string;
  /**
   * ISS-1432: the environment the git report runs under. Absent means the
   * process environment, which every caller before ISS-1432 relies on.
   */
  readonly gitEnv?: NodeJS.ProcessEnv;
  /**
   * ISS-1427 C1: a surface that offers the commit option asks for the hint
   * naming it. `once` bounds it to one per repository for the set's lifetime
   * (the MCP server process); absent `once` means every such write (the CLI).
   * Absent entirely: no hint (land, setup, proof: no commit option to name).
   */
  readonly commitHint?: { readonly once?: Set<string> };
}

const boardWriteContext = new AsyncLocalStorage<BoardWriteContext>();

/** Runs `fn` with a fresh recorder; the returned context holds what it wrote. */
export async function runWithBoardWriteContext<T>(
  tool: string,
  commit: boolean,
  fn: () => Promise<T>,
  opts: { gitEnv?: NodeJS.ProcessEnv; commitHint?: BoardWriteContext["commitHint"] } = {},
): Promise<{ value: T; context: BoardWriteContext }> {
  const context: BoardWriteContext = { tool, commit, targets: new Map(), required: new Set(), ...(opts.gitEnv ? { gitEnv: opts.gitEnv } : {}), ...(opts.commitHint ? { commitHint: opts.commitHint } : {}) };
  const value = await boardWriteContext.run(context, fn);
  return { value, context };
}

/** The recorder for the current call, if any. */
export function activeBoardWriteContext(): BoardWriteContext | undefined {
  return boardWriteContext.getStore();
}

/** True for a path inside a `.story/` directory. */
export function isBoardPath(absPath: string): boolean {
  return absPath.includes(`${sep}.story${sep}`);
}

/**
 * Records one logical board target. Final-operation semantics: one entry per
 * path, and the last kind wins (a write then a delete reads as a delete).
 */
export function recordBoardTarget(absPath: string, kind: BoardTargetKind): void {
  const context = boardWriteContext.getStore();
  if (!context || !isBoardPath(absPath)) return;
  context.targets.set(absPath, kind);
}

/**
 * ISS-1538: names the record the command acts on, for a writer that writes
 * others with it (a ruling and the items it cites). It records no target of
 * its own: the file still has to be written to be reported or committed.
 */
export function recordPrimaryTarget(absPath: string): void {
  const context = boardWriteContext.getStore();
  if (context) context.primary = absPath;
}

/**
 * T-538: records a file outside `.story/` that this write made part of the
 * board's state, so `--commit` commits it with the ledger file that names it
 * and reports the commit incomplete if it could not.
 */
export function recordRequiredCommitTarget(absPath: string): void {
  const context = boardWriteContext.getStore();
  if (!context) return;
  context.targets.set(absPath, "write");
  context.required?.add(absPath);
}

/**
 * ISS-1561: records files that are only right together. With `--commit` they
 * go into one commit of one repository, or nothing is committed and the reply
 * names what kept them out. A file that HEAD already holds as it is on disk is
 * no obstacle. After the commit HEAD is seen to hold all of them.
 */
export function recordCommittedTogether(absPaths: readonly string[]): void {
  const context = boardWriteContext.getStore();
  if (!context) return;
  for (const path of absPaths) recordRequiredCommitTarget(path);
  context.requiredTogether = true;
}

/**
 * T-538 (review r1 #11): records a user-owned file outside `.story/` that the
 * setup engine created, so its write report names every file the call wrote.
 * Not required for a commit: setup-apply takes no `--commit`.
 */
export function recordUserFileTarget(absPath: string): void {
  boardWriteContext.getStore()?.targets.set(absPath, "write");
}

/**
 * T-577: runs `fn` with NO recorder active, so a write it makes is never
 * recorded into the caller's targets (and never reaches a `--commit`).
 * `node register` writes the node's pointer, a file in ANOTHER repository,
 * through this; the command reports that file itself, for its owner to commit.
 */
export function runOutsideBoardWriteContext<T>(fn: () => Promise<T>): Promise<T> {
  return boardWriteContext.exit(fn);
}
