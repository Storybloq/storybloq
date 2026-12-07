/**
 * ISS-1434 commit C3a: silent seats (plan v2.1 section 3.3, under the pen's
 * option (a) ruling). The classifier reads evidence only; it emits no rows.
 *
 * For each party of an active arrangement, matched only as
 * `client:identityAnchor`:
 * - active: an attributed watch row by that identity, or evidence in the
 *   window from the arrangement's own logs:
 *   - a communication receipt names its parties (source = worker, recorder =
 *     pen), so it is evidence for the identity it names when that identity
 *     is a current holder. A receipt copied by a rotation names the same
 *     parties, who did not change, so it stays honest evidence;
 *   - a rebind names its recorder (recordedBy) the same way;
 *   - a duet event stores no actor of its own: the checkpoint's pen recorded
 *     it, and a progress, question or report event is the activity of the
 *     assignment's assignee. Both identities are matched against the
 *     current holders like any writer. On a successor (a record with a
 *     rebind, or one another record's continuedBy names) an event before the
 *     rebind time, or any event when that time is absent or unreadable, is
 *     not evidence for anyone; it leaves the seat unknown, never active for
 *     the wrong party.
 * - silent: no evidence, the scan complete, the logs read in full, nothing in
 *   doubt, and the logs cover the window: the arrangement has an assignment
 *   overlapping the window whose events were not compacted. Only the worker
 *   can be silent: worker activity is what those logs record, while a pen's
 *   other writes are latest-record snapshots that cannot prove no earlier
 *   write.
 * - unknown: anything else, with the reason.
 * The read is charged to the event budget; a cut read leaves the seat unknown.
 */
import { inWindow, matchSeat, takeEvent, parseInstant, writerString, type ActivityWindow, type EventBudget, type RecordInput } from "./activity.js";

export type SeatState = "active" | "silent" | "unknown";

export const SEAT_REASONS = {
  partial: "scan partial",
  compacted: "assignment events compacted",
  noLog: "no message log (provenanceLogRef reserved, logging deferred)",
  overwritten: "a write may have been overwritten: latest-record snapshots cannot prove no earlier write",
  rebound: "events from before the rebind cannot be attributed to the current holders",
  writers: "writer fields absent",
} as const;

export interface SeatResult {
  readonly arrangementRef: string;
  readonly node: string;
  readonly role: string;
  readonly identity: string;
  readonly state: SeatState;
  readonly reason?: string;
  /** What showed the party active: the first piece of evidence found. */
  readonly evidence?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const WORKER_KINDS = new Set(["progress", "question", "report"]);

/**
 * Classifies every party of every active arrangement on one board.
 * `arrangements` are all the board's arrangement records (to see which are
 * successors); `rowWriters` are the identities with an attributed row in the
 * window; `scanComplete` is the record scan's own state.
 */
export function classifySeats(
  arrangements: readonly RecordInput[], w: ActivityWindow, budget: EventBudget, rowWriters: ReadonlySet<string>, scanComplete: boolean,
): SeatResult[] {
  const named = new Set<string>();
  for (const a of arrangements) if (typeof a.rec.continuedBy === "string") named.add(a.rec.continuedBy);
  const out: SeatResult[] = [];
  const inW = (v: unknown): boolean => { const t = parseInstant(v); return t !== undefined && inWindow({ precision: "instant", field: "", at: t }, w); };
  for (const a of arrangements) {
    const rec = a.rec;
    if (rec.lifecycle !== "active" || !Array.isArray(rec.parties)) continue;
    const parties = rec.parties.filter(isRecord)
      .filter((p) => typeof p.role === "string" && typeof p.client === "string" && typeof p.identityAnchor === "string")
      .map((p) => ({ role: p.role as string, client: p.client as string, identityAnchor: p.identityAnchor as string }));
    const evidence = new Map<string, string>();
    const note = (who: string | null, what: string) => {
      const p = matchSeat(who, parties);
      if (p && !evidence.has(p.role)) evidence.set(p.role, what);
    };
    for (const p of parties) {
      const id = `${p.client}:${p.identityAnchor}`;
      if (rowWriters.has(id)) evidence.set(p.role, "an attributed row in the window");
    }
    let cut = false;
    let compacted = false;
    let doubt = false;
    let covered = false;
    // A receipt and a rebind name their parties.
    const rb = isRecord(rec.rebind) ? rec.rebind : undefined;
    if (rb && inW(rb.at)) note(writerString(rb.recordedBy), "a rebind it recorded");
    const receipts = Array.isArray(rec.communicationReceipts) ? rec.communicationReceipts : [];
    for (let i = 0; i < receipts.length; i++) {
      if (!takeEvent(budget)) { cut = true; break; }
      const r = receipts[i];
      if (!isRecord(r) || !inW(r.observedAt)) continue;
      note(writerString(r.source), "a communication receipt it sent");
      note(writerString(r.recorder), "a communication receipt it recorded");
    }
    // Duet events: the actor is inferred from the current holders.
    const successor = rb !== undefined || (typeof rec.id === "string" && named.has(rec.id));
    const rbAt = rb ? parseInstant(rb.at) : undefined;
    const own = (at: unknown): boolean => {
      if (!successor) return true;
      const t = parseInstant(at);
      return rbAt !== undefined && t !== undefined && t >= rbAt;
    };
    const cp = isRecord(rec.coordinationCheckpoint) ? rec.coordinationCheckpoint : undefined;
    const penId = cp ? writerString(cp.pen) : null;
    const assignments = cp && Array.isArray(cp.assignments) ? cp.assignments : [];
    for (let i = 0; !cut && i < assignments.length; i++) {
      if (!takeEvent(budget)) { cut = true; break; }
      const as = assignments[i];
      if (!isRecord(as)) continue;
      const created = parseInstant(as.createdAt);
      const assignee = writerString(as.assignee);
      const events = Array.isArray(as.events) ? as.events : [];
      let lastEvent: number | undefined;
      for (let j = 0; j < events.length; j++) {
        if (!takeEvent(budget)) { cut = true; break; }
        const e = events[j];
        if (!isRecord(e)) continue;
        const t = parseInstant(e.recordedAt);
        if (t !== undefined && (lastEvent === undefined || t > lastEvent)) lastEvent = t;
        if (!inW(e.recordedAt)) continue;
        if (!own(e.recordedAt)) { doubt = true; continue; }
        const kind = isRecord(e.input) && typeof e.input.kind === "string" ? e.input.kind : "";
        note(penId, "a duet event it recorded");
        if (WORKER_KINDS.has(kind)) note(assignee, `a duet ${kind} event`);
      }
      if (inW(as.createdAt)) { if (own(as.createdAt)) note(penId, "an assignment it created"); else doubt = true; }
      const lastWorker = parseInstant(as.lastWorkerActivityAt);
      const ended = Math.max(lastEvent ?? -Infinity, lastWorker ?? -Infinity);
      const overlaps = created !== undefined && created < w.until && (as.status !== "resolved" || ended >= w.since);
      if (overlaps) { if (as.compacted === true) compacted = true; else covered = true; }
    }
    const archived = cp && Array.isArray(cp.compactedAssignments) ? cp.compactedAssignments : [];
    for (let i = 0; !cut && i < archived.length; i++) {
      if (!takeEvent(budget)) { cut = true; break; }
      const x = archived[i];
      const t = isRecord(x) ? parseInstant(x.resolvedAt) : undefined;
      if (t === undefined || t >= w.since) compacted = true;
    }
    for (const p of parties) {
      const base = { arrangementRef: a.ref, node: a.node, role: p.role, identity: `${p.client}:${p.identityAnchor}` };
      const ev = evidence.get(p.role);
      if (ev !== undefined) { out.push({ ...base, state: "active", evidence: ev }); continue; }
      const reason = !scanComplete || cut ? SEAT_REASONS.partial
        : compacted ? SEAT_REASONS.compacted
        : doubt ? SEAT_REASONS.rebound
        : p.role !== "worker" ? SEAT_REASONS.overwritten
        : !covered ? SEAT_REASONS.noLog
        : undefined;
      out.push(reason === undefined ? { ...base, state: "silent" } : { ...base, state: "unknown", reason });
    }
  }
  return out;
}
