/**
 * ISS-1431 (plan A, commit 2): `storybloq issue search` and the `match` mode
 * of storybloq_issue_list. Read-only: the possible duplicates of a finding,
 * with the evidence for each. Advisory; it never decides whether to file.
 */
import { CliValidationError } from "../../core/cli-validation-error.js";
import { matchIssues, matchQueryUsable, type IssueMatch } from "../../core/issue-match.js";
import { todayUtc } from "../../core/ruling-lifecycle.js";
import { successEnvelope } from "../../core/output-formatter.js";
import type { CommandContext, CommandResult } from "../types.js";

export interface IssueSearchInput {
  readonly title?: string;
  readonly finding?: string;
  readonly location?: readonly string[];
  readonly components?: readonly string[];
}

/** The ordinary issue_list filters; `match` is refused with any of them. */
export const ISSUE_LIST_FILTERS = [
  "status", "severity", "component", "phase", "disposition", "actionable", "resolutionKind", "priority", "waitingOn",
] as const;

export const SEARCH_NEEDS = "search needs a title or finding with words, and a location or component";

export function refuseMatchWithFilters(args: Readonly<Record<string, unknown>>): void {
  const used = ISSUE_LIST_FILTERS.filter((f) => args[f] !== undefined);
  if (used.length > 0) {
    throw new CliValidationError("invalid_input", `match cannot be combined with list filters: ${used.join(", ")}`);
  }
}

export function formatMatchLine(m: IssueMatch): string {
  const shared = [...m.sharedLocations, ...m.sharedComponents.map((c) => `component ${c}`)].join(", ");
  return `${m.displayId} (${m.status}) score ${m.score}: shared ${shared}; title ${m.titleOverlap}, body ${m.bodyOverlap}: ${m.title}`;
}

export function handleIssueSearch(input: IssueSearchInput, ctx: CommandContext, opDate: string = todayUtc()): CommandResult {
  const query = { title: input.title, finding: input.finding, locations: input.location, components: input.components };
  if (!matchQueryUsable(query)) throw new CliValidationError("invalid_input", SEARCH_NEEDS);
  const matches = matchIssues(ctx.state.activeIssues, query, opDate);
  if (ctx.format === "json") return { output: JSON.stringify(successEnvelope(matches), null, 2) };
  if (matches.length === 0) return { output: "No possible duplicates." };
  return { output: ["Possible duplicates:", ...matches.map((m) => `- ${formatMatchLine(m)}`)].join("\n") };
}
