/**
 * ISS-1565: the ledger step. A reconciliation reads the transcript from the
 * record's boundary cursor on and leaves what it found as open work
 * (`reconcileUnderLock`); this puts it into the boundary ledger and then moves
 * the cursor past it.
 *
 * It is the last thing an entry point does, behind its own deliverable: it is
 * the least urgent work and the only part that waits for another process.
 * Whatever goes wrong leaves the cursor in front of the boundary, and the next
 * caller reads the same stretch again. That is the whole retry.
 */

import { MAX_BOUNDARY_ATTEMPTS } from "../../presence/session-intel-fields.js";
import { LEDGER_GLOBAL_CAP, LEDGER_LOCK_BUDGET_MS, ingestWithReport, ledgerKeyOf, withNames, type IngestOutcome, type LedgerEntry } from "./boundary-ledger.js";
import { readEra } from "./era-store.js";
import { boundaryInsideEra, revalidateCandidateIdentity, settleBoundaryCursor, type BoundaryRefusal, type OpenBoundaryWork, type ReconcileOutcome } from "./presence-bridge.js";
import { placesStillHold, type ForwardScan } from "./transcript-scan.js";
import type { ScanResult } from "./types.js";

/** Stamp boundaries seen by a BOUND scan with the caller's live era where they fall inside its proven interval. */
export function stampBoundaries(root: string, sessionId: string, era: string, scan: Pick<ScanResult, "boundaries">, now: number): LedgerEntry[] {
  const entry = readEra(root, era);
  return scan.boundaries.map((b) => {
    const inside = boundaryInsideEra(entry, b.timestamp, now);
    return withNames({
      sessionId,
      era: inside ? era : null,
      captureKind: inside && entry ? entry.captureKind : null,
      timestamp: b.timestamp,
      trigger: b.trigger,
      preTokens: b.preTokens,
      postTokens: b.postTokens,
      autoCompactWindowAtStart: inside && entry ? entry.autoCompactWindowAtStart : null,
    }, b.model, b.clientVersion);
  });
}

/** The one deadline of an entry point, counted from its own start. */
export interface BoundaryStepTime {
  readonly startedAt: number;
  readonly softMs: number;
  readonly clock?: () => number;
  /** The longest wait for the ledger's lock; 0 is one try. Never past the deadline. */
  readonly ledgerWaitMs?: number;
}

export interface BoundaryReport {
  readonly status: IngestOutcome | "none" | "deferred" | "transcript changed during the call" | BoundaryRefusal;
  /** Boundaries of the stretch the ledger gained, and those its limits left out. */
  readonly written: number;
  readonly notKept: number;
  /** Which attempt this was, 0 without a boundary in the stretch. */
  readonly attempt: number;
  readonly givenUp: { readonly timestamp: string; readonly reason: string } | null;
  /** What happened to the cursor after the ledger had the stretch; null when it was not asked to move. */
  readonly cursor: "settled" | "moved" | "not written" | null;
  readonly restarted: string | null;
  readonly readBytes: number;
  readonly leftBytes: number;
  readonly passedOverBytes: number;
  readonly newestDistance: number | null;
}

function reportOf(look: ForwardScan | null, status: BoundaryReport["status"], more: Partial<BoundaryReport> = {}): BoundaryReport {
  return {
    status,
    written: 0,
    notKept: 0,
    attempt: 0,
    givenUp: null,
    cursor: null,
    restarted: look?.restarted ?? null,
    readBytes: look?.readBytes ?? 0,
    leftBytes: look?.leftBytes ?? 0,
    passedOverBytes: look?.passedOverBytes ?? 0,
    newestDistance: look?.newestDistance ?? null,
    ...more,
  };
}

/**
 * Collects the open work of one entry point until its deliverable is out.
 * `add` is called as soon as the first write has left the work, so an entry
 * point that returns early, or whose sample is refused, still runs the step.
 */
export class BoundaryWork {
  private rec: ReconcileOutcome | null = null;
  private time: BoundaryStepTime | undefined;

  add(rec: ReconcileOutcome, time?: BoundaryStepTime): void {
    this.rec = rec;
    this.time = time;
  }

  /** Runs once. Null when nothing was reconciled. Never throws. */
  run(): BoundaryReport | null {
    const { rec, time } = this;
    this.rec = null;
    if (rec === null) return null;
    if (rec.open === null) return reportOf(rec.look, rec.refusal ?? "none");
    try {
      return runStep(rec.open, time);
    } catch {
      return failedStep(rec.open, "failed");
    }
  }
}

/** The cursor stays where the first write left it: in front of the boundary, or behind the one whose last attempt this was. */
function failedStep(work: OpenBoundaryWork, status: BoundaryReport["status"]): BoundaryReport {
  return reportOf(work.look, status, {
    attempt: work.attempt,
    givenUp: work.lastChanceFor === null ? null : { timestamp: work.lastChanceFor, reason: status },
  });
}

function runStep(work: OpenBoundaryWork, time: BoundaryStepTime | undefined): BoundaryReport {
  const clock = time?.clock ?? Date.now;
  // Never more than the whole budget, in case the system set its clock back.
  const left = time ? Math.min(time.softMs, time.startedAt + time.softMs - clock()) : Infinity;
  if (left < 0) return failedStep(work, "deferred");
  const rootHolds = () => work.rootIdentity === null || revalidateCandidateIdentity(work.root, work.rootIdentity);
  if (!rootHolds()) return failedStep(work, "failed");
  // Each read answers for its own boundaries. Without the stretch the step fails; the tail alone is left out, as a later call reads up to there.
  const [lookHolds, tailHolds] = placesStillHold(work.transcriptPath, [work.look.end, work.tail?.place]);
  if (!lookHolds) return failedStep(work, "transcript changed during the call");
  const boundaries = [...work.look.boundaries, ...(tailHolds ? work.tail!.boundaries : [])];
  if (boundaries.length === 0) return reportOf(work.look, "none");

  const ingest = ingestWithReport(work.root, stampBoundaries(work.root, work.sessionId, work.era, { boundaries }, work.now), work.perSession, LEDGER_GLOBAL_CAP, {
    ...(time ? { deadline: time.startedAt + time.softMs, clock } : {}),
    lockBudgetMs: Math.min(time?.ledgerWaitMs ?? (time ? 0 : LEDGER_LOCK_BUDGET_MS), left),
  });
  if (ingest.outcome !== "written" && ingest.outcome !== "unchanged") return failedStep(work, ingest.outcome);
  const stretch = new Set(work.look.boundaries.map((b) => ledgerKeyOf({ sessionId: work.sessionId, timestamp: b.timestamp })));
  const count = (keys: ReadonlySet<string>) => [...stretch].filter((key) => keys.has(key)).length;
  return reportOf(work.look, ingest.outcome, {
    written: count(ingest.added),
    notKept: count(ingest.notKept),
    attempt: work.attempt,
    cursor: settle(work, rootHolds),
  });
}

/** The ledger has the stretch. Whatever goes wrong from here on is the cursor's alone. */
function settle(work: OpenBoundaryWork, rootHolds: () => boolean): BoundaryReport["cursor"] {
  if (work.settled === null) return null;
  try {
    return rootHolds() ? settleBoundaryCursor(work, work.settled) : "not written";
  } catch {
    return "not written";
  }
}

const LEDGER_OUTCOMES: ReadonlySet<string> = new Set(["written", "unchanged", "lock-busy", "failed"]);

/** The ledger's own outcome in a report, null when it was not asked. */
export function ingestOutcomeOf(report: BoundaryReport | null): IngestOutcome | null {
  return report !== null && LEDGER_OUTCOMES.has(report.status) ? (report.status as IngestOutcome) : null;
}

const bytes = (n: number) => `${n.toLocaleString("en-US")} bytes`;

/** What the step did, in words, for a reply that reports it. */
export function describeBoundaryReport(r: BoundaryReport): string {
  const attempt = r.attempt > 0 && r.givenUp === null && (r.status === "lock-busy" || r.status === "failed" || r.status === "deferred" || r.status === "transcript changed during the call");
  const parts: string[] = [];
  if (r.status === "none") parts.push(`no compaction in the ${bytes(r.readBytes)} read`);
  else if (r.status === "written" && r.attempt > 0) parts.push(`${r.written} written${r.notKept > 0 ? `, ${r.notKept} not kept by its limits` : ""}`);
  else if (r.status === "unchanged" && r.notKept > 0) parts.push(`unchanged, ${r.notKept} not kept by its limits`);
  else parts.push(r.status);
  if (attempt) parts.push(`attempt ${r.attempt} of ${MAX_BOUNDARY_ATTEMPTS}`);
  if (r.givenUp) parts.push(`the compaction of ${r.givenUp.timestamp} is given up after ${MAX_BOUNDARY_ATTEMPTS} attempts`);
  if (r.newestDistance !== null) parts.push(`the newest begins ${bytes(r.newestDistance)} before the end of what was read`);
  if (r.cursor === "moved") parts.push("moved by another caller");
  if (r.cursor === "not written") {
    // The last attempt's first write has the cursor behind its boundary already.
    parts.push(`the cursor could not be moved, so the next call reads ${r.attempt >= MAX_BOUNDARY_ATTEMPTS ? "what stands behind the first compaction" : "this stretch"} again`);
  }
  if (r.restarted !== null) parts.push(`the cursor was not usable (${r.restarted}), so nothing further back than ${bytes(r.readBytes)} is seen`);
  if (r.passedOverBytes > 0) parts.push(`${bytes(r.passedOverBytes)} of a long line passed over`);
  if (r.leftBytes > 0) parts.push(`${bytes(r.leftBytes)} left for the next call`);
  return parts.join("; ");
}
