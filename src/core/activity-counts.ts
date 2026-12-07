/**
 * ISS-1434 commit C3b: counts, owner-owed and the federation merge (plan
 * v2.1 section 3.6). Watch adds no count of its own for ticket status:
 * - status totals are computeTicketCounts (contract 2: leaves only,
 *   checkpoint-derived completion, delivered apart from withdrawn);
 * - activity counts are a separate measure, rows per kind, umbrellas
 *   included, named `activity.rows` and never `tickets`;
 * - owner-owed is the pending checkpoints (checkpointSummary per ticket, as
 *   waitingSummaries reads them, with the ISS-1436 fields), keyed by the
 *   ticket's immutable id and checkpointCounts: current inventory, not window
 *   activity, so complete on every scan;
 * - federation totals are aggregateTotals; a legacy node is listed with its
 *   reason and counted nowhere, an unreachable one is listed with its reason
 *   and never counted as zero, a partial one names its excluded tickets;
 * - a cross-node dependency reads "released" only when it releases with no
 *   reason; withdrawn, withheld, unresolved and any status this reader does
 *   not know read "not released".
 */
import type { Ticket } from "../models/ticket.js";
import { computeTicketCounts, type TicketCounts } from "./ticket-counts.js";
import { checkpointCounts, checkpointSummary, type CheckpointCounts, type CheckpointSummary } from "./checkpoint-display.js";
import { aggregateTotals, type FederationNodeEntry, type FederationTotals } from "../federation/state.js";
import type { ActivityKind } from "./activity.js";

export interface BoardCounts {
  readonly node: string;
  readonly tickets: TicketCounts;
  readonly checkpoints: CheckpointCounts;
  /** Pending checkpoints, oldest first by when first asked, then board-qualified ref. */
  readonly ownerOwed: readonly OwnerOwedEntry[];
}

/**
 * One pending checkpoint. `ref` is board-qualified on the ticket's immutable
 * id (the stored `id`, which reconcile never changes); the display id rides
 * in `summary.id` for presentation. Summaries are paired with their tickets
 * here, so the shared waitingSummaries output is unchanged.
 */
export interface OwnerOwedEntry { readonly node: string; readonly ref: string; readonly displayId: string; readonly summary: CheckpointSummary }

const byAskedThenRef = (a: OwnerOwedEntry, b: OwnerOwedEntry): number =>
  (a.summary.askedAt ?? "").localeCompare(b.summary.askedAt ?? "") || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);

export function boardCounts(node: string, tickets: readonly Ticket[], now: Date): BoardCounts {
  const ownerOwed: OwnerOwedEntry[] = [];
  for (const t of tickets) {
    const summary = checkpointSummary(t, undefined, now);
    if (summary !== null && summary.state === "pending") ownerOwed.push({ node, ref: `${node}:${t.id}`, displayId: summary.id, summary });
  }
  return { node, tickets: computeTicketCounts(tickets), checkpoints: checkpointCounts(tickets, now), ownerOwed: ownerOwed.sort(byAskedThenRef) };
}

const KINDS: readonly ActivityKind[] = ["ticket", "issue", "note", "lesson", "ruling", "checkpoint", "arrangement", "handover"];

/** Rows per kind in the window; every kind present, zero included. A checkpoint and its ticket are two rows of two kinds. */
export function activityRowCounts(rows: readonly { readonly kind: ActivityKind }[]): { readonly rows: Readonly<Record<ActivityKind, number>> } {
  const out = Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<ActivityKind, number>;
  for (const r of rows) out[r.kind]++;
  return { rows: out };
}

/** Every board's pending checkpoints in one list, oldest first by when first asked, ties by board-qualified ref. */
export function mergeOwnerOwed(boards: readonly BoardCounts[]): OwnerOwedEntry[] {
  return boards.flatMap((b) => b.ownerOwed).sort(byAskedThenRef);
}

export interface FederationCounts {
  readonly totals: FederationTotals;
  readonly nodesLegacy: readonly { readonly node: string; readonly reason: string }[];
  readonly nodesUnavailable: readonly { readonly node: string; readonly reason: string }[];
  readonly nodesPartial: readonly { readonly node: string; readonly partial: true; readonly excludedTickets: number }[];
}

export function federationCounts(entries: readonly FederationNodeEntry[]): FederationCounts {
  const nodesLegacy: { node: string; reason: string }[] = [];
  const nodesUnavailable: { node: string; reason: string }[] = [];
  const nodesPartial: { node: string; partial: true; excludedTickets: number }[] = [];
  for (const e of entries) {
    if (e.legacy) { nodesLegacy.push({ node: e.name, reason: e.legacy.reason }); continue; }
    if (!e.reachable || !e.scanSummary) { nodesUnavailable.push({ node: e.name, reason: e.unreachableReason ?? "no scan summary" }); continue; }
    if (e.scanSummary.partial) nodesPartial.push({ node: e.name, partial: true, excludedTickets: e.scanSummary.excludedTickets });
  }
  return { totals: aggregateTotals(entries), nodesLegacy, nodesUnavailable, nodesPartial };
}

/** A cross-node dependency's release as the watch view says it. */
export function crossNodeRelease(release: unknown): "released" | "not released" {
  if (release === null || typeof release !== "object") return "not released";
  const r = release as { releases?: unknown; reason?: unknown };
  return r.releases === true && r.reason === null ? "released" : "not released";
}
