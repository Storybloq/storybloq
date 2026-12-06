/**
 * ISS-1509 B2: the reply when a create is refused because the project refuses
 * possible duplicates. It names each open candidate and, for each, the append
 * that would succeed (checked with the same helpers `issue append` runs) or
 * why none would, then the force-new route. Nothing is truncated: the routes
 * must run as printed.
 */
import type { Issue } from "../models/issue.js";
import type { IssueMatch } from "./issue-match.js";
import { readAddenda } from "./addenda.js";
import { appendContainerRefusal, appendFindingRefusal, appendLocations, appendNewEntryRefusal } from "./append-eligibility.js";
import { displayIdOf } from "./resolver.js";
import { shellQuote } from "./project-loader.js";
import { shellArg } from "./shell-arg.js";

/** The append a refusal offers for one candidate, or why none would succeed. */
export type AppendRoute =
  | { readonly ok: true; readonly id: string; readonly displayId: string; readonly locations: readonly string[] }
  | { readonly ok: false; readonly reason: string };

/**
 * Whether `issue append` would write this create's impact and locations onto
 * the candidate as a new entry: the pre-replay checks, then the new-entry
 * checks. The constructed entry is not checked: its key is generated and
 * always valid.
 */
export function appendRouteFor(candidate: Issue, impact: string, rawLocations: readonly string[]): AppendRoute {
  const shown = displayIdOf(candidate);
  const view = readAddenda(candidate);
  const locations = appendLocations(rawLocations);
  const refusal = appendFindingRefusal(impact)
    ?? appendContainerRefusal(view, shown)
    ?? appendNewEntryRefusal(candidate, view, shown, impact, locations);
  return refusal ? { ok: false, reason: refusal.message } : { ok: true, id: candidate.id, displayId: shown, locations };
}

/** One line of text: control characters flattened, so a stored title cannot break the reply. */
function flat(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ");
}

export function duplicateRefusalMessage(
  matches: readonly IssueMatch[],
  candidates: ReadonlyMap<string, Issue>,
  impact: string,
  rawLocations: readonly string[],
): string {
  const lines = [
    `Possible duplicates are open, so nothing was written (this project refuses likely duplicates, recipeOverrides.duplicatePolicy "refuse").`,
  ];
  for (const m of matches) {
    const shared = [...m.sharedLocations.map(flat), ...m.sharedComponents.map((c) => `component ${flat(c)}`)].join(", ");
    lines.push(`- ${flat(m.displayId)} (${m.status}) "${flat(m.title)}", score ${m.score.toFixed(2)}${shared ? `, shared: ${shared}` : ""}`);
    const candidate = candidates.get(m.id);
    const route = candidate ? appendRouteFor(candidate, impact, rawLocations) : { ok: false as const, reason: "the issue was not found" };
    if (route.ok) {
      const flags = route.locations.map((l) => ` --location ${shellQuote(l)}`).join("");
      lines.push(`  Add this finding to it instead. CLI (the finding on stdin): storybloq issue append ${shellArg(route.id)} --stdin${flags}`);
      lines.push(`  MCP: storybloq_issue_append ${JSON.stringify({ id: route.id, finding: impact, location: route.locations })}`);
    } else {
      lines.push(`  append not available: ${route.reason}`);
    }
  }
  lines.push(`If this is a different defect, file it anyway: the same create with --force-new (MCP: forceNew: true).`);
  return lines.join("\n");
}
