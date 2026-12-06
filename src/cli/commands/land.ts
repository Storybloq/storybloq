/**
 * ISS-1432: `storybloq land <sha>`, the CLI side. The gates live in
 * core/land.ts; this file wires the receipt writers and renders the result.
 */
import type { LandOptions, LandResult, ReceiptWriter } from "../../core/land.js";
import { landReport, landText, runLand } from "../../core/land-run.js";
import type { BoardWriteReport } from "../../core/board-git-state.js";
import { successEnvelope } from "../../core/output-formatter.js";
import type { OutputFormat } from "../../models/types.js";
import { appendIssueLanding } from "./issue.js";
import { appendTicketLanding } from "./ticket.js";

/** The CLI JSON envelope's data: the core result plus the board git report. */
export interface LandCliResult extends LandResult {
  git?: BoardWriteReport["git"];
  gitCommit?: BoardWriteReport["gitCommit"];
  gitUnavailable?: BoardWriteReport["gitUnavailable"];
}

/** The default receipt writer: a typed append on the ticket or issue. */
export const writeLandingReceipt: ReceiptWriter = async (boardRoot, target, entry) => {
  const record = { ...entry, steps: entry.steps.map((s) => ({ ...s })) } as Record<string, unknown>;
  const ref = { id: target.id, displayId: target.displayId, path: target.path };
  if (target.kind === "ticket") await appendTicketLanding(boardRoot, ref, record);
  else await appendIssueLanding(boardRoot, ref, record);
};

export interface LandCliOutput {
  readonly output: string;
  readonly exitCode: number;
  readonly result: LandResult;
}

/** `storybloq land`: the shared core run, rendered for the CLI. */
export async function runLandCli(opts: LandOptions, format: OutputFormat, gitEnv: NodeJS.ProcessEnv, tool = "land"): Promise<LandCliOutput> {
  const run = await runLand(opts, { tool, gitEnv, writeReceipt: writeLandingReceipt });
  const output = format === "json" ? JSON.stringify(successEnvelope(landReport(run)), null, 2) : landText(run);
  return { output, exitCode: run.exitCode, result: run.result };
}
