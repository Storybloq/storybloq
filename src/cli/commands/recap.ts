import { formatRecap } from "../../core/output-formatter.js";
import { loadLatestSnapshot, buildRecap } from "../../core/snapshot.js";
import type { CommandContext, CommandResult } from "../types.js";
import { withBoardUncommitted } from "./status.js";
import { loadArrangementsSafe } from "../../core/arrangement-loader.js";
import { hasActivePair, WATCH_CUE_DEFAULT_SINCE } from "../../core/output-formatter.js";
import { parseActivityWindow } from "../../core/activity.js";

/**
 * ISS-1427 C2: the since for the watch cue, or undefined when no pair is
 * active. The snapshot's time when the parser takes it (what recap covers),
 * else the default duration. Never throws: a cue never fails a recap.
 */
export function recapWatchSince(root: string, snapshotAt: string | undefined, now: Date): string | undefined {
  try {
    if (!hasActivePair(loadArrangementsSafe(root).arrangements)) return undefined;
  } catch {
    return undefined;
  }
  if (snapshotAt !== undefined) {
    try {
      parseActivityWindow(snapshotAt, undefined, now);
      return snapshotAt;
    } catch {
      // A future or malformed time falls back to the default.
    }
  }
  return WATCH_CUE_DEFAULT_SINCE;
}

export async function handleRecap(ctx: CommandContext): Promise<CommandResult> {
  const snapshotInfo = await loadLatestSnapshot(ctx.root);
  const recap = await buildRecap(ctx.state, snapshotInfo, ctx.root);
  // ISS-1107: the same uncommitted-board section as status, in both snapshot branches.
  const watchSince = ctx.format === "json" ? undefined : recapWatchSince(ctx.root, recap.snapshot?.createdAt, new Date());
  return { output: await withBoardUncommitted(formatRecap(recap, ctx.state, ctx.format, watchSince), ctx.format, false, ctx.root) };
}
