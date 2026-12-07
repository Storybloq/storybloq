/**
 * T-572 commit D: coverage. Which counted tickets belong to no active release
 * journey, with exact totals, per scope. Read-only and bounded like the other
 * journey reads.
 *
 * Only ACTIVE journeys with scope "release" count toward coverage; active
 * "after" and "not-in" journeys are reported per scope (and which uncovered
 * tickets they reach), never as coverage. Anything that could hide a member
 * (an unreadable or conflicted journey file, a stopped scan, an unreadable
 * ticket file, an incomplete or uncertain projection of a counted journey)
 * makes the result PARTIAL: its counts are what was read, never a full count,
 * and zero is never presented as full coverage.
 */
import type { Journey, JourneyScope } from "../models/journey.js";
import { JOURNEY_SCOPES } from "../models/journey.js";
import type { Ticket } from "../models/ticket.js";
import type { LoadWarning } from "./errors.js";
import type { ProjectState } from "./project-state.js";
import { isActiveJourney, projectJourney, type JourneyLoad } from "./journeys.js";

export interface CoverageScope {
  readonly scope: JourneyScope;
  /** Active journeys of this scope. */
  readonly journeys: number;
  /** Distinct eligible tickets reached by them. */
  readonly tickets: number;
}

export interface JourneyCoverage {
  /** Eligible tickets: counted leaves (in the phase, when given). */
  readonly eligible: number;
  /** Eligible tickets in no active release journey, in board order. */
  readonly uncovered: readonly Ticket[];
  /** Of the uncovered: reached by an active "after" journey, by an active "not-in" journey. */
  readonly uncoveredInAfter: number;
  readonly uncoveredInNotIn: number;
  readonly byScope: readonly CoverageScope[];
  /** Counted (active release) journeys with no current tickets. */
  readonly emptyJourneys: readonly Journey[];
  /** Journeys that do not count: active after / not-in, and archived or deleted. */
  readonly notCounted: readonly Journey[];
  /** Why the result is partial; empty means complete. */
  readonly partial: {
    readonly scanIncomplete: string | null;
    readonly unreadableJourneys: number;
    readonly conflictedJourneys: number;
    readonly unreadableTickets: number;
    readonly incompleteJourneys: number;
    readonly uncertainJourneys: number;
  };
}

export function isPartial(c: JourneyCoverage): boolean {
  const p = c.partial;
  return p.scanIncomplete !== null || p.unreadableJourneys + p.conflictedJourneys + p.unreadableTickets + p.incompleteJourneys + p.uncertainJourneys > 0;
}

/** No I/O: the caller loads state and journeys once. */
export function computeCoverage(state: ProjectState, load: JourneyLoad, ticketWarnings: readonly LoadWarning[], phase?: string): JourneyCoverage {
  const active = load.journeys.filter(isActiveJourney);
  const reach = new Map<JourneyScope, Set<string>>(JOURNEY_SCOPES.map((s) => [s, new Set<string>()]));
  const emptyJourneys: Journey[] = [];
  let incompleteJourneys = 0;
  let uncertainJourneys = 0;
  for (const j of active) {
    const p = projectJourney(state, j);
    for (const t of p.leaves) reach.get(j.scope)!.add(t.id);
    if (j.scope !== "release") continue;
    if (p.leaves.length === 0) emptyJourneys.push(j);
    if (!p.complete) incompleteJourneys++;
    if (p.uncertainFiles.length > 0) uncertainJourneys++;
  }
  const eligible = state.countedLeafTickets.filter((t) => phase === undefined || t.phase === phase);
  const eligibleIds = new Set(eligible.map((t) => t.id));
  const uncovered = eligible.filter((t) => !reach.get("release")!.has(t.id));
  const conflicted = load.warnings.filter((w) => w.reason === "conflict").length;
  return {
    eligible: eligible.length,
    uncovered,
    uncoveredInAfter: uncovered.filter((t) => reach.get("after")!.has(t.id)).length,
    uncoveredInNotIn: uncovered.filter((t) => reach.get("not-in")!.has(t.id)).length,
    byScope: JOURNEY_SCOPES.map((scope) => ({
      scope,
      journeys: active.filter((j) => j.scope === scope).length,
      tickets: [...reach.get(scope)!].filter((id) => eligibleIds.has(id)).length,
    })),
    emptyJourneys,
    notCounted: load.journeys.filter((j) => !isActiveJourney(j) || j.scope !== "release"),
    partial: {
      scanIncomplete: load.incomplete,
      unreadableJourneys: load.warnings.length - conflicted,
      conflictedJourneys: conflicted,
      unreadableTickets: ticketWarnings.filter((w) => /(^|[\\/])tickets[\\/]/.test(w.file)).length,
      incompleteJourneys,
      uncertainJourneys,
    },
  };
}
