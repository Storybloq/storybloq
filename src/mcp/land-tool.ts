/**
 * ISS-1488 commit 2: `storybloq_land`, the MCP side of `storybloq land`. The
 * gates, the receipt and the git report all run through core runLand, the
 * same code the CLI runs; registerLandTool calls it with the options built here.
 *
 * Board selection is an explicit caller policy (pen ruling, plan A v4). The
 * repository is `repo` when given, else the server's project root, never the
 * server's cwd (ISS-1088). The receipt board is discovered from that
 * repository with the environment ignored, so STORYBLOQ_PROJECT_ROOT cannot
 * send a receipt to the server's own board. As on the CLI, a board is only
 * looked for when an item is named.
 */
import { LOCAL_TIMEOUT_MS, defaultRunner, landEnv, type LandOptions, type Runner } from "../core/land.js";
import { realpath } from "node:fs/promises";
import { sep } from "node:path";
import { discoverProjectRoot } from "../core/project-root-discovery.js";

export interface LandToolArgs {
  readonly sha: string;
  readonly remote?: string;
  readonly branch?: string;
  readonly repo?: string;
  readonly item?: string;
  readonly trailerPatterns?: readonly string[];
  readonly hygienePatterns?: readonly string[];
  readonly noSecretsScan?: boolean;
}

/** Test seams only; the registered tool passes none. */
export interface LandToolDeps {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly gitleaksPath?: string;
  readonly clock?: () => Date;
  /** The board check's git call; land's own bounded runner by default. */
  readonly runner?: Runner;
  readonly discoveryTimeoutMs?: number;
}

/** The core options and git environment for one storybloq_land call. */
export interface LandToolCall {
  readonly opts: LandOptions;
  readonly gitEnv: NodeJS.ProcessEnv;
}

export async function landToolCall(projectRoot: string, args: LandToolArgs, deps: LandToolDeps = {}): Promise<LandToolCall> {
  const repo = args.repo ?? projectRoot;
  const baseEnv = deps.baseEnv ?? process.env;
  let boardRoot: string | null = null;
  let boardError: string | undefined;
  if (args.item !== undefined) {
    try {
      boardRoot = await boardInsideRepo(
        discoverProjectRoot(repo, { ignoreEnv: true }), repo, landEnv(baseEnv),
        deps.runner ?? defaultRunner, deps.discoveryTimeoutMs ?? LOCAL_TIMEOUT_MS,
      );
    } catch (err) {
      boardError = err instanceof Error ? err.message : String(err);
    }
  }
  const opts: LandOptions = {
    sha: args.sha,
    repo,
    remote: args.remote ?? "origin",
    branch: args.branch ?? "main",
    boardRoot,
    ...(boardError !== undefined ? { boardError } : {}),
    ...(args.item !== undefined ? { item: args.item } : {}),
    secretsScan: args.noSecretsScan !== true,
    // Unfiltered: core refuses an empty pattern by name (ISS-1432 X8).
    trailerPatterns: [...(args.trailerPatterns ?? [])],
    hygienePatterns: [...(args.hygienePatterns ?? [])],
    baseEnv,
    ...(deps.gitleaksPath !== undefined ? { gitleaksPath: deps.gitleaksPath } : {}),
    ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
  };
  return { opts, gitEnv: landEnv(baseEnv) };
}

/**
 * Discovery walks upward past the repository, so a nested repository with no
 * board of its own would find an enclosing project's board, and a receipt
 * for a commit in one repository would land on an unrelated item. The board
 * must sit inside the selected repository's git root; otherwise the landing
 * holds at preflight (land turns a board error into its own hold) before any
 * push. The git call goes through land's asynchronous runner with its local
 * timeout and the sanitised land environment, so a stalled git never blocks
 * the server's event loop; a failure or timeout is a board error too.
 */
async function boardInsideRepo(
  board: string | null, repo: string, env: NodeJS.ProcessEnv, runner: Runner, timeoutMs: number,
): Promise<string | null> {
  // No board found is land's own case (it holds with its no-board reason).
  if (board === null) return null;
  const top = await runner({ cmd: "git", args: ["rev-parse", "--show-toplevel"], cwd: repo, env, timeoutMs });
  if (top.kind === "failed") {
    throw new Error(top.reason === "timeout"
      ? `board check: repository discovery timed out after ${timeoutMs} ms`
      : `board check: repository discovery failed (${top.reason})`);
  }
  if (top.code !== 0) throw new Error(`board check: repository root unknown for ${repo}`);
  const root = await realpath(top.stdout.toString("utf-8").trim());
  const real = await realpath(board);
  if (real !== root && !real.startsWith(root + sep)) {
    throw new Error(`board ${real} is outside the repository ${root}`);
  }
  return board;
}
