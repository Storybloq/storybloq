/**
 * T-572 first slice, commit A: the read-only journey commands. `journey get`
 * and `journey list` show each journey with its derived state and every
 * diagnostic (unresolved, left out, unreadable) beside it, so an incomplete
 * projection never reads as a finished one.
 */
import { ExitCode } from "../../core/output-formatter.js";
import type { CommandResult } from "../types.js";
import type { Journey } from "../../models/journey.js";

const MAX_LIST = 500;

export async function handleJourneyRead(root: string, args: { ref?: string; all?: boolean; scope?: string }, format: "md" | "json"): Promise<CommandResult> {
  const { loadProjectNoRecover } = await import("../../core/project-loader.js");
  const { loadJourneys, lookupJourney, projectJourney, deriveJourneyState, isActiveJourney } = await import("../../core/journeys.js");
  const { mdFieldMax } = await import("./watch.js");
  const { state } = await loadProjectNoRecover(root);
  const load = loadJourneys(root);
  let chosen: readonly Journey[];
  if (args.ref !== undefined) {
    const found = lookupJourney(load.journeys, args.ref);
    if (found.kind === "not-found") return { output: `No journey matches "${mdFieldMax(args.ref, 200)}" (by hash, or by the title of one active journey).`, exitCode: ExitCode.USER_ERROR };
    if (found.kind === "ambiguous") {
      return { output: `Refused: the title matches ${found.matches.length} active journeys; use a hash:\n${found.matches.map((j) => `- ${j.id}: ${mdFieldMax(j.title, 200)}`).join("\n")}`, exitCode: ExitCode.USER_ERROR };
    }
    chosen = [found.journey];
  } else {
    chosen = load.journeys.filter((j) => (args.all || isActiveJourney(j)) && (args.scope === undefined || j.scope === args.scope));
  }
  const rows = chosen.map((j) => {
    const p = projectJourney(state, j);
    return { journey: j, projection: p, state: deriveJourneyState(j, p) };
  });
  const partial = load.warnings.length > 0;
  if (format === "json") {
    return {
      output: JSON.stringify({
        partial,
        journeyWarnings: load.warnings,
        journeys: rows.slice(0, MAX_LIST).map((r) => ({
          id: r.journey.id, title: r.journey.title, scope: r.journey.scope, lifecycle: r.journey.lifecycle ?? "active",
          state: r.state.state, detail: r.state.detail, counts: r.state.counts,
          leaves: r.projection.leaves.map((t) => t.id), excluded: r.projection.excluded, unresolved: r.projection.unresolved,
          uncertainFiles: r.projection.uncertainFiles, complete: r.projection.complete,
          ...(args.ref !== undefined ? { children: r.journey.children, notes: r.journey.notes ?? null } : {}),
        })),
        total: rows.length,
        truncated: rows.length > MAX_LIST,
      }, null, 2),
      exitCode: ExitCode.OK,
    };
  }
  const lines: string[] = [];
  if (partial) lines.push(`Partial: ${load.warnings.length} journey file(s) unreadable (${load.warnings.map((w) => `${w.file}: ${w.reason}`).join("; ")})`, "");
  if (rows.length === 0) lines.push(args.ref === undefined ? "No journeys." : "");
  for (const r of rows.slice(0, MAX_LIST)) {
    const j = r.journey;
    lines.push(`- ${j.id} [${j.scope}${j.lifecycle && j.lifecycle !== "active" ? `, ${j.lifecycle}` : ""}] ${mdFieldMax(j.title, 200)}`);
    lines.push(`  - ${r.state.state}: ${r.state.detail}`);
    if (args.ref !== undefined) {
      lines.push(`  - Tickets: ${r.projection.leaves.map((t) => t.id).join(", ") || "none"}`);
      for (const u of r.projection.unresolved) lines.push(`  - Unresolved: ${u.ref} (${u.reason})`);
      for (const e of r.projection.excluded) lines.push(`  - Left out: ${e.ref} (${e.reason})`);
      for (const f of r.projection.uncertainFiles) lines.push(`  - Unreadable, could belong here: ${f}`);
      if (j.notes) lines.push(`  - Notes: ${mdFieldMax(j.notes, 2000)}`);
    }
  }
  if (rows.length > MAX_LIST) lines.push(`- ${rows.length - MAX_LIST} more journeys not shown`);
  return { output: lines.join("\n").trimEnd(), exitCode: ExitCode.OK };
}
