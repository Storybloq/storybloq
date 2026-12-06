/**
 * ISS-1430 (commit 2): the reply for a ticket or issue ref that matched no
 * loaded record. An excluded record that claims the ref gives invalid_record
 * naming every such file; otherwise not_found, with the unidentifiable
 * excluded files named when there are any.
 */
import { ExitCode, formatError } from "../../core/output-formatter.js";
import { excludedRecordFor, invalidRecordMessage, unidentifiedSuffix, type ExcludedKind, type ExcludedSource } from "../../core/record-diagnostics.js";
import type { OutputFormat } from "../../models/types.js";
import type { CommandResult } from "../types.js";

export function missingRefResult(state: ExcludedSource, kind: ExcludedKind, ref: string, format: OutputFormat): CommandResult {
  const { matches, unidentified } = excludedRecordFor(state, kind, ref);
  if (matches.length > 0) {
    return { output: formatError("invalid_record", invalidRecordMessage(kind, ref, matches), format), exitCode: ExitCode.USER_ERROR, errorCode: "invalid_record" };
  }
  const noun = kind === "ticket" ? "Ticket" : "Issue";
  return { output: formatError("not_found", `${noun} ${ref} not found${unidentifiedSuffix(unidentified)}`, format), exitCode: ExitCode.USER_ERROR, errorCode: "not_found" };
}
