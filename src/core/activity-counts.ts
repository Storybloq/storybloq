/**
 * ISS-1434 commit C3b: counts, owner-owed and the federation merge (plan
 * v2.1 section 3.6). Watch adds no count of its own for ticket status:
 * - status totals are computeTicketCounts (contract 2: leaves only,
 *   checkpoint-derived completion, delivered apart from withdrawn);
 * - activity counts are a separate measure, rows per kind, umbrellas
 *   included, named `activity.rows` and never `tickets`;
 * - owner-owed is the pending checkpoints (waitingSummaries, with the
 *   ISS-1436 fields) and checkpointCounts: current inventory, not window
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
import { checkpointCounts, waitingSummaries, type CheckpointCounts, type CheckpointSummary } from "./checkpoint-display.js";
import { aggregateTotals, type FederationNodeEntry, type FederationTotals } from "../federation/state.js";
import type { ActivityKind } from "./activity.js";

export interface BoardCounts {
  readonly node: string;
  readonly tickets: TicketCounts;
  readonly checkpoints: CheckpointCounts;
  /** Pending checkpoints, oldest first by when first asked, then id. */
  readonly ownerOwed: readonly CheckpointSummary[];
}

export function boardCounts(node: string, tickets: readonly Ticket[], now: Date): BoardCounts {
  return { node, tickets: computeTicketCounts(tickets), checkpoints: checkpointCounts(tickets, now), ownerOwed: waitingSummaries(tickets, undefined, now) };
}

const KINDS: readonly ActivityKind[] = ["ticket", "issue", "note", "lesson", "ruling", "checkpoint", "arrangement", "handover"];

/** Rows per kind in the window; every kind present, zero included. A checkpoint and its ticket are two rows of two kinds. */
export function activityRowCounts(rows: readonly { readonly kind: ActivityKind }[]): { readonly rows: Readonly<Record<ActivityKind, number>> } {
  const out = Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<ActivityKind, number>;
  for (const r of rows) out[r.kind]++;
  return { rows: out };
}

export interface OwnerOwedEntry { readonly node: string; readonly ref: string; readonly summary: CheckpointSummary }

/** Every board's pending checkpoints in one list, oldest first by when first asked, ties by board-qualified ref. */
export function mergeOwnerOwed(boards: readonly BoardCounts[]): OwnerOwedEntry[] {
  const out: OwnerOwedEntry[] = [];
  for (const b of boards) for (const s of b.ownerOwed) out.push({ node: b.node, ref: `${b.node}:${s.id}`, summary: s });
  return out.sort((a, b) => (a.summary.askedAt ?? "").localeCompare(b.summary.askedAt ?? "") || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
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
