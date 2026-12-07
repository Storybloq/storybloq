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
import { resolveLandBoard } from "../core/land-board.js";

export interface LandToolArgs {
  readonly sha: string;
  readonly remote?: string;
  readonly branch?: string;
  readonly repo?: string;
  readonly item?: string;
  /** T-576: with item, complete it in a closing commit pushed with the range. */
  readonly close?: boolean;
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
      boardRoot = await resolveLandBoard(repo, landEnv(baseEnv), deps.runner ?? defaultRunner, deps.discoveryTimeoutMs ?? LOCAL_TIMEOUT_MS);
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
    ...(args.close === true ? { close: {} } : {}),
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
