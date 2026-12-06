/**
 * T-576: `land --close`, which lands a reviewed range and closes its ticket in
 * the same push. Internal: no CLI flag or MCP field reaches it yet.
 *
 * Part 2a holds the close's preconditions and the first half of its locked
 * phase: the reviewed head's ledger is read outside the lock, then, under the
 * close lock, the live board must equal it and the ticket's record must be
 * exactly head's. Then, still under the lock: the completion is decided and
 * the closing record prepared (landing appended) without writing it, the
 * closing commit C is built on head with a private index, C's own change is
 * scanned, a final gate rechecks the decision's inputs, and C is pushed with
 * the lease on the base. Nothing is written to the board or the real index.
 */
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { assertPreparedWritesCurrent, readBoardConfig, sortKeysDeep, withProjectLockForReceipt } from "./project-loader.js";
import { MAX_SUPPORTED_SCHEMA_VERSION } from "./errors.js";
import { assertTeamWriteCapabilities } from "./team-capabilities.js";
import type { Config } from "../models/config.js";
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
  /** Test seam: runs after C is built and scanned, before the final gate. */
  readonly afterBuild?: (closingCommit: string) => Promise<void> | void;
  /** Test seam: runs after the final gate's input checks, before its deadline check. */
  readonly beforeFinalDeadline?: () => Promise<void> | void;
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
  readonly displayId: string;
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
  readonly item: { readonly kind: "ticket" | "issue"; readonly id: string; readonly displayId: string; readonly path: string; readonly status: string } | null;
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

  const branchRef = await assertBranchAtHead(git, head);
  return {
    top,
    boardRoot: board,
    boardPath: posix(relative(top, board)),
    recordPath: posix(relative(top, recordAbs)),
    recordAbs,
    ticketId: item.id,
    displayId: item.displayId,
    branchRef,
  };
}

/** HEAD is a branch, checked out here, at `head`; returns `refs/heads/<name>`. */
export async function assertBranchAtHead(git: GitText, head: string, expectedRef?: string): Promise<string> {
  const symbolic = await git(["symbolic-ref", "-q", "HEAD"]);
  const branchRef = symbolic.stdout.trim();
  if (symbolic.code !== 0 || !branchRef.startsWith("refs/heads/")) {
    throw new CloseRefusal("HEAD is detached; check out the branch whose tip is the reviewed head");
  }
  if (expectedRef !== undefined && branchRef !== expectedRef) {
    throw new CloseRefusal(`the checked-out branch changed to ${branchRef.slice("refs/heads/".length)} during the close`);
  }
  const at = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (at.code !== 0 || at.stdout.trim() !== head) {
    throw new CloseRefusal(`${branchRef.slice("refs/heads/".length)} is not at the reviewed head ${head.slice(0, 8)}; check out the branch whose tip it is`);
  }
  return branchRef;
}

/** A git call for the close: exit code and stdout, with a per-call timeout and extra environment. */
export type CloseGit = (args: readonly string[], timeoutMs: number, extraEnv?: Readonly<Record<string, string>>) => Promise<{ code: number; stdout: string }>;

/** What land lends the close's locked phase. Errors from these pass through the close unchanged. */
export interface CloseIo {
  /** The remote branch tip now, read with at most `timeoutMs`. */
  readonly tipNow: (timeoutMs: number) => Promise<string | null>;
  /** Network calls' own timeout, before the budget cuts it. */
  readonly networkTimeoutMs: number;
  readonly git: CloseGit;
  /**
   * Land's trailer, hygiene and ledger-file checks plus gitleaks on
   * `parent..commit`. `timeoutFor(own)` is called before every subprocess and
   * returns its timeout, cut to the remaining budget, or refuses.
   */
  readonly scan: (parent: string, commit: string, timeoutFor: (own: number) => number) => Promise<void>;
  /** Land's beforePush hook; for a close it runs before the final gate. */
  readonly beforePush: () => Promise<void>;
  /**
   * Pushes `commit` with the lease on the base, then verifies. It must spawn
   * the push before its first await. `afterSend` runs as soon as the push returns.
   */
  readonly publish: (commit: string, afterSend: () => void) => Promise<void>;
  /** Records C on the result as soon as it exists. */
  readonly onBuilt: (commit: string) => void;
}

export interface CloseContext {
  readonly plan: ClosePlan;
  readonly head: string;
  readonly env: NodeJS.ProcessEnv;
  readonly snapshotTimeoutMs: number;
  readonly options: LandCloseOptions;
  /** The landing entry the closing record carries. */
  readonly landing: Record<string, unknown>;
  /** The remote tip the range lands on. */
  readonly base: string;
  /** "<destination> <branch>", for refusal text. */
  readonly where: string;
  readonly io: CloseIo;
  readonly localTimeoutMs: number;
}

const canonical = (v: unknown): string => JSON.stringify(sortKeysDeep(v));

/** The board's config as the loader would gate a write on it now. */
async function assertCloseInputsFresh(ctx: CloseContext, decided: Config): Promise<void> {
  let config: Config;
  try {
    config = await readBoardConfig(ctx.plan.boardRoot);
  } catch (err) {
    throw new CloseRefusal(`the board's config could not be read again: ${(err as Error).message}`);
  }
  if (config.schemaVersion !== undefined && config.schemaVersion > MAX_SUPPORTED_SCHEMA_VERSION) {
    throw new CloseRefusal(`Config schemaVersion ${config.schemaVersion} exceeds max supported ${MAX_SUPPORTED_SCHEMA_VERSION}. Run: npm update -g @storybloq/storybloq`);
  }
  try {
    assertTeamWriteCapabilities(config);
  } catch (err) {
    throw new CloseRefusal((err as Error).message);
  }
  if (canonical(config) !== canonical(decided)) throw new CloseRefusal("the board's config changed since the close decided; retry");
}

/**
 * C: head's tree with the record replaced by `content`, built with a private
 * index in a scratch directory; the real index, worktree and refs are not touched.
 */
async function buildClosingCommit(ctx: CloseContext, content: string, timeoutMs: () => number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "storybloq-close-"));
  try {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    const ok = async (args: readonly string[]): Promise<string> => {
      const r = await ctx.io.git(args, timeoutMs(), env);
      if (r.code !== 0) throw new CloseRefusal(`building the closing commit failed at git ${args[0]}`);
      return r.stdout.trim();
    };
    const entry = await ok(["--literal-pathspecs", "ls-tree", "-z", ctx.head, "--", ctx.plan.recordPath]);
    const m = /^(100644|100755) blob [0-9a-f]+\t/.exec(entry);
    if (!m) throw new CloseRefusal(`${ctx.plan.recordPath} is not a regular file in ${ctx.head.slice(0, 8)}`);
    const file = join(dir, "record");
    await writeFile(file, content);
    await ok(["read-tree", ctx.head]);
    const blob = await ok(["hash-object", "-w", "--no-filters", "--", file]);
    await ok(["update-index", "--cacheinfo", `${m[1]},${blob},${ctx.plan.recordPath}`]);
    const tree = await ok(["write-tree"]);
    const message = `chore(story): close ${ctx.plan.displayId}, landed ${ctx.base.slice(0, 8)}..${ctx.head.slice(0, 8)}`;
    return await ok(["commit-tree", tree, "-p", ctx.head, "-m", message]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Reads head's ledger outside the lock, then takes the close lock (which
 * refuses a pending transaction rather than recovering it) and, under it,
 * checks, decides, prepares, builds C, scans it, runs the final gate and
 * publishes. The pre-push clock starts before the lock is requested, so the
 * wait for the lock and the live load both count; no push starts after the
 * deadline. Refusals throw CloseRefusal; errors from `io` pass through.
 */
export async function closeUnderLock(ctx: CloseContext): Promise<void> {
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
  const remaining = (): number => budget - (now() - started);
  const checkDeadline = () => {
    if (remaining() < 0) throw new CloseRefusal(DEADLINE);
  };
  /** A subprocess timeout: its own, cut to what is left of the budget. */
  const cut = (own: number): number => {
    const left = remaining();
    if (left <= 0) throw new CloseRefusal(DEADLINE);
    return Math.max(1, Math.min(own, Math.ceil(left)));
  };
  const local = (): number => cut(ctx.localTimeoutMs);
  let passthrough: unknown;
  const io = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (err) {
      if (!(err instanceof CloseRefusal)) passthrough = err;
      throw err;
    }
  };
  const branchGit: GitText = async (args) => io(() => ctx.io.git(args, local()));

  try {
    await withProjectLockForReceipt(ctx.plan.boardRoot, async ({ state }) => {
      checkDeadline();
      const tipNow = await io(() => ctx.io.tipNow(cut(ctx.io.networkTimeoutMs)));
      if (tipNow !== ctx.base) {
        throw new CloseRefusal(`${ctx.where} moved from ${ctx.base.slice(0, 8)} to ${tipNow === null ? "nothing" : tipNow.slice(0, 8)} since step 1; fetch and retry`);
      }
      await assertBranchAtHead(branchGit, ctx.head, ctx.plan.branchRef);
      checkDeadline();
      const diff = compareLedgers(headLedger.state, state);
      if (diff !== null) throw new CloseRefusal(describeLedgerDifference(diff, ctx.head));
      checkDeadline();
      const recordClean = async () => {
        try {
          await assertRecordCleanAtHead(source, ctx.plan.recordPath, await readFile(ctx.plan.recordAbs), local);
        } catch (err) {
          throw new CloseRefusal((err as Error).message);
        }
      };
      await recordClean();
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

      const closing = await buildClosingCommit(ctx, prepared.op.content, local);
      ctx.io.onBuilt(closing);
      checkDeadline();
      await io(() => ctx.io.scan(ctx.head, closing, cut));
      checkDeadline();
      await ctx.options.hooks?.afterBuild?.(closing);
      await io(() => ctx.io.beforePush());

      // The final gate.
      await assertCloseInputsFresh(ctx, state.config);
      await recordClean();
      const current = () => {
        try {
          assertPreparedWritesCurrent(ctx.plan.boardRoot, [prepared.op]);
        } catch (err) {
          throw new CloseRefusal((err as Error).message);
        }
      };
      await assertBranchAtHead(branchGit, ctx.head, ctx.plan.branchRef);
      await ctx.options.hooks?.beforeFinalDeadline?.();
      // INVARIANT: no await from here to the spawn of git push. The ownership
      // and deadline checks below are the last word; publish spawns the push
      // before its first await, so nothing can change between them.
      current();
      checkDeadline();
      await io(() => ctx.io.publish(closing, () => {
        // Ownership lost while the push was in flight: io.publish reports it.
        current();
      }));
    });
  } catch (err) {
    if (err === passthrough && passthrough !== undefined) throw err;
    if (err instanceof CloseRefusal) throw err;
    throw new CloseRefusal((err as Error).message);
  }
}

const DEADLINE = "close deadline passed before push";
