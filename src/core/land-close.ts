/**
 * T-576: `land --close`, which lands a reviewed range and closes its ticket in
 * the same push. Internal: no CLI flag or MCP field reaches it yet.
 *
 * Part 2a holds the close's preconditions and the first half of its locked
 * phase: the reviewed head's ledger is read outside the lock, then, under the
 * close lock, the live board must equal it and the ticket's record must be
 * exactly head's. Part 2b decides the completion and prepares the closing
 * record (with the landing appended) without writing it. Building the closing
 * commit and the final gate follow in parts 2c and 2d; until then a close
 * that passes every check here holds, naming what is not built.
 */
import { readFile, realpath } from "node:fs/promises";
import { relative, sep } from "node:path";
import { withProjectLockForReceipt } from "./project-loader.js";
import {
  assertRecordCleanAtHead,
  compareLedgers,
  describeLedgerDifference,
  withHeadLedger,
  type HeadLedgerSource,
} from "./close-snapshot.js";
import type { LoadResult } from "./project-loader.js";

/** The longest a close may take, from requesting the lock, before its push starts. */
export const CLOSE_PREPUSH_DEADLINE_MS = 20_000;

export interface LandCloseHooks {
  /** Test seam: runs just before the clock starts and the close lock is requested. */
  readonly beforeLock?: () => Promise<void> | void;
  /** Test seam: sees the prepared closing record, after its validation. */
  readonly afterPrepare?: (op: { readonly target: string; readonly content: string }) => Promise<void> | void;
}

export interface LandCloseOptions {
  /** A monotonic millisecond source; `performance.now` by default. */
  readonly now?: () => number;
  /** The pre-push budget; CLOSE_PREPUSH_DEADLINE_MS by default. */
  readonly prepushDeadlineMs?: number;
  readonly hooks?: LandCloseHooks;
  /** Caller policy on the closing record's exact bytes, as a persisting write would run it. */
  readonly validatePreparedContent?: (content: string) => void | Promise<void>;
}

/** A close refusal; land reports it as a hold at step `close`. */
export class CloseRefusal extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "CloseRefusal";
  }
}

/** What the close's preconditions establish, for its later steps. */
export interface ClosePlan {
  readonly top: string;
  readonly boardRoot: string;
  /** The board below `top`, posix separators; "" at the root. */
  readonly boardPath: string;
  /** The ticket record below `top`, posix separators. */
  readonly recordPath: string;
  readonly recordAbs: string;
  /** The ticket's canonical id. */
  readonly ticketId: string;
  /** `refs/heads/<name>`, checked out in this worktree at the reviewed head. */
  readonly branchRef: string;
}

type GitText = (args: readonly string[]) => Promise<{ code: number; stdout: string }>;

const posix = (p: string): string => p.split(sep).join("/");

/**
 * The slice's preconditions, all before any network call. `item` is the
 * resolved target; `status` is its status on the board.
 */
export async function closePreconditions(input: {
  readonly top: string;
  readonly boardRoot: string | null;
  readonly item: { readonly kind: "ticket" | "issue"; readonly id: string; readonly path: string; readonly status: string } | null;
  readonly head: string;
  readonly git: GitText;
}): Promise<ClosePlan> {
  const { top, item, head, git } = input;
  if (item === null) throw new CloseRefusal("close needs an item");
  if (item.kind !== "ticket") throw new CloseRefusal("close supports tickets only");
  if (item.status === "complete") throw new CloseRefusal("the ticket is already complete");
  if (input.boardRoot === null) throw new CloseRefusal("close needs a board");
  const board = await realpath(input.boardRoot);
  if (board !== top && !board.startsWith(top + sep)) throw new CloseRefusal(`board ${board} is outside the repository ${top}`);
  const recordAbs = await realpath(item.path).catch(() => item.path);
  if (!recordAbs.startsWith(board + sep)) throw new CloseRefusal("the ticket's record is outside the board");

  const symbolic = await git(["symbolic-ref", "-q", "HEAD"]);
  const branchRef = symbolic.stdout.trim();
  if (symbolic.code !== 0 || !branchRef.startsWith("refs/heads/")) {
    throw new CloseRefusal("HEAD is detached; check out the branch whose tip is the reviewed head");
  }
  const at = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (at.code !== 0 || at.stdout.trim() !== head) {
    throw new CloseRefusal(`${branchRef.slice("refs/heads/".length)} is not at the reviewed head ${head.slice(0, 8)}; check out the branch whose tip it is`);
  }
  return {
    top,
    boardRoot: board,
    boardPath: posix(relative(top, board)),
    recordPath: posix(relative(top, recordAbs)),
    recordAbs,
    ticketId: item.id,
    branchRef,
  };
}

export interface CloseContext {
  readonly plan: ClosePlan;
  readonly head: string;
  readonly env: NodeJS.ProcessEnv;
  readonly snapshotTimeoutMs: number;
  readonly options: LandCloseOptions;
  /** The landing entry the closing record carries. */
  readonly landing: Record<string, unknown>;
}

/**
 * Reads head's ledger outside the lock, then takes the close lock (which
 * refuses a pending transaction rather than recovering it) and checks the
 * live board against it. The pre-push clock starts before the lock is
 * requested, so the wait for the lock and the live load both count.
 */
export async function closeUnderLock(ctx: CloseContext): Promise<never> {
  const source: HeadLedgerSource = {
    repoTop: ctx.plan.top,
    boardPath: ctx.plan.boardPath,
    head: ctx.head,
    env: ctx.env,
    timeoutMs: ctx.snapshotTimeoutMs,
  };
  let headLedger: LoadResult;
  try {
    headLedger = await withHeadLedger(source, (h) => h);
  } catch (err) {
    throw new CloseRefusal(`head's ledger could not be read: ${(err as Error).message}`);
  }

  await ctx.options.hooks?.beforeLock?.();
  const now = ctx.options.now ?? (() => performance.now());
  const budget = ctx.options.prepushDeadlineMs ?? CLOSE_PREPUSH_DEADLINE_MS;
  const started = now();
  const checkDeadline = () => {
    if (now() - started > budget) throw new CloseRefusal("close deadline passed before push");
  };

  try {
    await withProjectLockForReceipt(ctx.plan.boardRoot, async ({ state }) => {
      checkDeadline();
      const diff = compareLedgers(headLedger.state, state);
      if (diff !== null) throw new CloseRefusal(describeLedgerDifference(diff, ctx.head));
      checkDeadline();
      try {
        await assertRecordCleanAtHead(source, ctx.plan.recordPath, await readFile(ctx.plan.recordAbs));
      } catch (err) {
        throw new CloseRefusal((err as Error).message);
      }
      checkDeadline();
      const existing = state.ticketByID(ctx.plan.ticketId);
      if (!existing) throw new CloseRefusal("the ticket is not on the board");
      const { prepareCloseCompletion } = await import("../cli/commands/ticket.js");
      const prepared = await prepareCloseCompletion(ctx.plan.boardRoot, state, existing, ctx.landing, {
        ...(ctx.options.validatePreparedContent ? { validatePreparedContent: ctx.options.validatePreparedContent } : {}),
      });
      if (prepared.kind === "refused") throw new CloseRefusal(prepared.reason);
      await ctx.options.hooks?.afterPrepare?.(prepared.op);
      checkDeadline();
      throw new CloseRefusal(NOT_BUILT);
    });
  } catch (err) {
    if (err instanceof CloseRefusal) throw err;
    throw new CloseRefusal((err as Error).message);
  }
  throw new CloseRefusal(NOT_BUILT);
}

const NOT_BUILT = "the closing commit is not built in this build (T-576 part 2b)";
