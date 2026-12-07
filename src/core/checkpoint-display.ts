/**
 * T-537 S5: what every surface shows for an owner checkpoint. `ticket get`,
 * `ticket list`, `status` and `checkpoint list` read the same summary, so the
 * state a caller acts on (and the expected state a change must name) cannot
 * differ between them.
 */
import type { Ticket } from "../models/ticket.js";
import { checkpointReady, checkpointState, guidanceNotice, parseEvidenceMode, parseOwnerCheckpoint, type CheckpointDisplayState } from "./owner-checkpoint.js";
import type { ExpectedCheckpoint } from "./checkpoint-lifecycle.js";
import { displayIdOf } from "./resolver.js";

export interface CheckpointSummary {
  readonly id: string;
  readonly title: string;
  readonly state: CheckpointDisplayState;
  readonly kind?: string;
  readonly owner?: string;
  readonly question?: string;
  readonly criteria?: string;
  readonly expected?: ExpectedCheckpoint;
  readonly reason?: string;
  /** T-538: how a resolve accepts evidence; "unsupported" for a value this CLI does not know. */
  readonly evidenceMode?: "legacy" | "immutable" | "unsupported";
  /** ISS-1436: the evidence mode is stamped guided (the checkpoint carries guidance). */
  readonly guided?: true;
  /** ISS-1436: why a guided checkpoint cannot be approved as stored (stripped by an older CLI, or its stamp out of step). */
  readonly notice?: string;
  /** T-538: pending with every prerequisite released; present only when the caller passed the project. */
  readonly ready?: boolean;
  /** ISS-1436: the owner-facing guidance, each only when set. */
  readonly recommendation?: string;
  readonly defaultOnSilence?: string;
  readonly dueAt?: string;
  /** ISS-1436: pending, with a due date the clock has reached. */
  readonly pastDue?: true;
  /** ISS-1436: when the checkpoint was first asked (its first history entry), for oldest-first order. */
  readonly askedAt?: string;
}

export function checkpointSummary(ticket: Ticket, project?: { isBlocked(ticket: Ticket): boolean }, now: Date = new Date()): CheckpointSummary | null {
  const state = checkpointState(ticket);
  if (state === null) return null;
  const id = displayIdOf(ticket);
  const p = parseOwnerCheckpoint(ticket);
  if (p.kind !== "ok") return { id, title: ticket.title, state, reason: p.kind === "unrecognized" ? p.reason : undefined };
  const cp = p.checkpoint;
  const mode = parseEvidenceMode(ticket);
  const notice = guidanceNotice(ticket);
  return {
    id,
    title: ticket.title,
    state,
    kind: cp.kind,
    owner: cp.owner,
    ...(cp.question !== undefined ? { question: cp.question } : {}),
    ...(cp.criteria !== undefined ? { criteria: cp.criteria } : {}),
    expected: { generation: cp.generation, revision: cp.revision, digest: cp.digest },
    evidenceMode: mode.kind,
    ...(mode.kind !== "unsupported" && mode.guided ? { guided: true as const } : {}),
    ...(notice !== undefined ? { notice } : {}),
    ...(project !== undefined ? { ready: checkpointReady(project, ticket) } : {}),
    ...(cp.recommendation !== undefined ? { recommendation: cp.recommendation } : {}),
    ...(cp.defaultOnSilence !== undefined ? { defaultOnSilence: cp.defaultOnSilence } : {}),
    ...(cp.dueAt !== undefined ? { dueAt: cp.dueAt } : {}),
    ...(state === "pending" && cp.dueAt !== undefined && now.getTime() >= Date.parse(cp.dueAt) ? { pastDue: true as const } : {}),
    ...(cp.history[0] !== undefined ? { askedAt: cp.history[0].at } : {}),
  };
}

/** ISS-1436: every state's count, plus the pending checkpoints past due that name a default. */
export type CheckpointCounts = Record<CheckpointDisplayState, number> & { pastDueWithDefault: number };

export function checkpointCounts(tickets: readonly Ticket[], now: Date = new Date()): CheckpointCounts {
  const counts: CheckpointCounts = { pending: 0, approved: 0, retired: 0, unrecognized: 0, pastDueWithDefault: 0 };
  for (const t of tickets) {
    const s = checkpointState(t);
    if (s !== null) counts[s]++;
    if (s === "pending") {
      const sum = checkpointSummary(t, undefined, now);
      if (sum?.pastDue && sum.defaultOnSilence !== undefined) counts.pastDueWithDefault++;
    }
  }
  return counts;
}

/** ISS-1436: the pending checkpoints, oldest first (by when first asked, then id). */
export function waitingSummaries(tickets: readonly Ticket[], project?: { isBlocked(ticket: Ticket): boolean }, now: Date = new Date()): CheckpointSummary[] {
  const out: CheckpointSummary[] = [];
  for (const t of tickets) {
    const sum = checkpointSummary(t, project, now);
    if (sum !== null && sum.state === "pending") out.push(sum);
  }
  return out.sort((a, b) => (a.askedAt ?? "").localeCompare(b.askedAt ?? "") || a.id.localeCompare(b.id));
}
