/**
 * ISS-1488 commit 1: the land orchestration the CLI and the MCP tool share.
 *
 * `runLand` runs the gates in core/land.ts under a board write recorder,
 * adds the advisory readiness line, and reports the git state of the board
 * files the landing wrote. It never commits them (commit policy is false),
 * and it never chooses a board: `boardRoot` and `repo` are separate inputs
 * that the caller decides (the CLI from its cwd, the MCP tool from the
 * selected repository). `landReport` and `landText` render one outcome the
 * same way for every client.
 */
import { formatLandText, land, landExitCode, type LandOptions, type LandResult, type ReceiptWriter } from "./land.js";
import { landReadiness, type LandReadiness } from "./landing-ready.js";
import { runWithBoardWriteContext } from "./board-write-recorder.js";
import { reportBoardWrite, type BoardWriteReport } from "./board-git-state.js";

/** The board git report of a landing: none, the report, or why it could not be made. */
export type LandReportOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "report"; readonly report: BoardWriteReport }
  | { readonly kind: "failed"; readonly note: string };

export interface LandRunOutcome {
  readonly result: LandResult;
  readonly readiness: LandReadiness;
  readonly report: LandReportOutcome;
  readonly exitCode: number;
}

export interface LandRunContext {
  /** The recorder's tool name (the CLI's argv, or the MCP tool name). */
  readonly tool: string;
  /** Environment for every report git call (the land environment). */
  readonly gitEnv: NodeJS.ProcessEnv;
  /** Writes the landing receipt; an explicit `opts.writeReceipt` wins. */
  readonly writeReceipt: ReceiptWriter;
}

export async function runLand(opts: LandOptions, ctx: LandRunContext): Promise<LandRunOutcome> {
  const { value, context } = await runWithBoardWriteContext(ctx.tool, false, async () => {
    const result = await land({ writeReceipt: ctx.writeReceipt, ...opts });
    // C-v4.1 commit 6 (pen ruling Q3): the advisory readiness line, never omitted, never changing the exit code.
    let readiness: LandReadiness;
    try {
      readiness = await landReadiness(result.boardRoot, result.priorTip, result.sha);
    } catch (err) {
      readiness = { line: `Readiness (advisory pending ISS-1081): not computed (${err instanceof Error ? err.message : String(err)})`, items: [] };
    }
    return { result, readiness };
  }, { gitEnv: ctx.gitEnv });
  const exitCode = landExitCode(value.result);
  // Only a landing that ended with exit 0 is reported, as for every board write.
  if (exitCode !== 0) return { ...value, report: { kind: "none" }, exitCode };
  let report: BoardWriteReport;
  try {
    report = await reportBoardWrite(context);
  } catch (err) {
    // A failed report never changes the outcome: the landing already happened.
    return { ...value, report: { kind: "failed", note: `git report unavailable: ${err instanceof Error ? err.message : String(err)}` }, exitCode };
  }
  if (report.git.length === 0 && !report.gitCommit) return { ...value, report: { kind: "none" }, exitCode };
  return { ...value, report: { kind: "report", report }, exitCode };
}

/** The JSON `data` of a landing: the result, the readiness line, then the git report fields. */
export function landReport(run: LandRunOutcome): Record<string, unknown> {
  const data: Record<string, unknown> = { ...run.result, readiness: run.readiness };
  if (run.report.kind === "failed") return { ...data, gitReport: run.report.note };
  if (run.report.kind === "none") return data;
  const { report } = run.report;
  return {
    ...data,
    git: report.git,
    ...(report.gitCommit ? { gitCommit: report.gitCommit } : {}),
    ...(report.gitUnavailable ? { gitUnavailable: report.gitUnavailable } : {}),
  };
}

/** The text form: the landing, the readiness line, then the git report lines or the failure note. */
export function landText(run: LandRunOutcome): string {
  const out = `${formatLandText(run.result)}\n${run.readiness.line}`;
  if (run.report.kind === "failed") return `${out}\n${run.report.note}`;
  if (run.report.kind === "none" || run.report.report.lines.length === 0) return out;
  return `${out}\n\n${run.report.report.lines.join("\n")}`;
}
