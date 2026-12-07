/**
 * ISS-1434 commit C3a: silent seats (plan v2.1 section 3.3, under the pen's
 * option (a) ruling and its silence ruling). The classifier reads evidence
 * only; it emits no rows.
 *
 * For each party of an active arrangement, matched only as
 * `client:identityAnchor` through one identity map:
 * - active: positive evidence in the window, on any record: an attributed
 *   watch row, a communication receipt (its source and its recorder), a
 *   rebind (its recorder), a duet event (the checkpoint's pen; a progress,
 *   question or report event also its assignment's assignee), an assignment
 *   created (the checkpoint's pen). On a successor, an event or assignment
 *   before the rebind time, or any when that time is absent or unreadable,
 *   credits no one.
 * - silent: a positive finding, decided in one place (`silentReason`). Only a
 *   worker seat, and only when ALL hold: (a) the record is not a successor;
 *   (b) an uncompacted assignment overlapping the window whose stored
 *   assignee is the current worker; (c) every assignment overlapping the
 *   window, of any assignee, has a readable events array whose inspected
 *   entries are well formed with a readable time, and every receipt is
 *   readable; (d) the scan complete and the evidence read not cut; (e) no
 *   positive evidence.
 * - unknown: anything else, with the reason.
 * Every party, receipt, assignment, event, archived entry and the rebind is
 * charged to the event budget; a cut read leaves every seat unknown.
 */
import { inWindow, takeEvent, parseInstant, writerString, type ActivityWindow, type EventBudget, type RecordInput } from "./activity.js";

export type SeatState = "active" | "silent" | "unknown";

export const SEAT_REASONS = {
  partial: "scan partial",
  compacted: "assignment events compacted",
  noLog: "no message log (provenanceLogRef reserved, logging deferred)",
  overwritten: "a write may have been overwritten: latest-record snapshots cannot prove no earlier write",
  rebound: "events from before the rebind cannot be attributed to the current holders",
  writers: "writer fields absent",
  unreadable: "evidence unreadable: a log entry or its time could not be read",
  successor: "a successor's seats are active on evidence or unknown, never silent",
} as const;

/** The role named on the entry that stands for parties a cut read never reached. */
export const UNREAD_PARTIES = "parties not read";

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

interface Flags { cut: boolean; compacted: boolean; unreadable: boolean; doubt: boolean; successor: boolean; covered: boolean }

/** The one place silence is decided: undefined means silent; otherwise the reason it cannot be claimed. */
function silentReason(role: string, f: Flags, scanComplete: boolean): string | undefined {
  if (!scanComplete || f.cut) return SEAT_REASONS.partial;
  if (f.compacted) return SEAT_REASONS.compacted;
  if (f.unreadable) return SEAT_REASONS.unreadable;
  if (f.doubt) return SEAT_REASONS.rebound;
  if (f.successor) return SEAT_REASONS.successor;
  if (role !== "worker") return SEAT_REASONS.overwritten;
  if (!f.covered) return SEAT_REASONS.noLog;
  return undefined;
}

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
  const inW = (t: number | undefined): boolean => t !== undefined && inWindow({ precision: "instant", field: "", at: t }, w);
  for (const a of arrangements) {
    const rec = a.rec;
    if (rec.lifecycle !== "active" || !Array.isArray(rec.parties)) continue;
    const rb = isRecord(rec.rebind) ? rec.rebind : undefined;
    const f: Flags = { cut: false, compacted: false, unreadable: false, doubt: false, successor: rec.rebind !== undefined || (typeof rec.id === "string" && named.has(rec.id)), covered: false };
    // Parties, read one at a time under the budget, malformed entries included; one identity map.
    const parties: { role: string; identity: string }[] = [];
    const byIdentity = new Map<string, number>();
    const raw = rec.parties;
    let skippedParties = 0;
    for (let i = 0; i < raw.length; i++) {
      if (!takeEvent(budget)) { f.cut = true; break; }
      const p = raw[i];
      if (!isRecord(p) || typeof p.role !== "string" || typeof p.client !== "string" || typeof p.identityAnchor !== "string") { skippedParties++; continue; }
      const identity = `${p.client}:${p.identityAnchor}`;
      if (!byIdentity.has(identity)) byIdentity.set(identity, parties.length);
      parties.push({ role: p.role, identity });
    }
    const evidence = new Map<number, string>();
    const note = (who: string | null, what: string) => {
      const k = who === null ? undefined : byIdentity.get(who);
      if (k !== undefined && !evidence.has(k)) evidence.set(k, what);
    };
    parties.forEach((p, k) => { if (rowWriters.has(p.identity)) evidence.set(k, "an attributed row in the window"); });
    const workerIds = new Set(parties.filter((p) => p.role === "worker").map((p) => p.identity));
    let rbAt: number | undefined;
    if (!f.cut && rb) {
      if (!takeEvent(budget)) f.cut = true;
      else {
        rbAt = parseInstant(rb.at);
        if (inW(rbAt)) note(writerString(rb.recordedBy), "a rebind it recorded");
      }
    }
    const own = (t: number): boolean => !f.successor || (rbAt !== undefined && t >= rbAt);
    const receipts = Array.isArray(rec.communicationReceipts) ? rec.communicationReceipts : rec.communicationReceipts === undefined ? [] : null;
    if (receipts === null) f.unreadable = true;
    for (let i = 0; !f.cut && receipts && i < receipts.length; i++) {
      if (!takeEvent(budget)) { f.cut = true; break; }
      const r = receipts[i];
      const t = isRecord(r) ? parseInstant(r.observedAt) : undefined;
      if (t === undefined) { f.unreadable = true; continue; }
      if (!inW(t)) continue;
      note(writerString((r as Record<string, unknown>).source), "a communication receipt it sent");
      note(writerString((r as Record<string, unknown>).recorder), "a communication receipt it recorded");
    }
    const cp = isRecord(rec.coordinationCheckpoint) ? rec.coordinationCheckpoint : undefined;
    const penId = cp ? writerString(cp.pen) : null;
    const assignments = cp === undefined ? [] : Array.isArray(cp.assignments) ? cp.assignments : null;
    if (assignments === null) f.unreadable = true;
    for (let i = 0; !f.cut && assignments && i < assignments.length; i++) {
      if (!takeEvent(budget)) { f.cut = true; break; }
      const as = assignments[i];
      const created = isRecord(as) ? parseInstant(as.createdAt) : undefined;
      if (!isRecord(as) || created === undefined) { f.unreadable = true; continue; }
      const assignee = writerString(as.assignee);
      const events = Array.isArray(as.events) ? as.events : null;
      let readable = events !== null;
      let lastEvent: number | undefined;
      for (let j = 0; events && j < events.length; j++) {
        if (!takeEvent(budget)) { f.cut = true; break; }
        const e = events[j];
        const t = isRecord(e) ? parseInstant(e.recordedAt) : undefined;
        if (t === undefined || !isRecord((e as Record<string, unknown>).input)) { readable = false; continue; }
        if (lastEvent === undefined || t > lastEvent) lastEvent = t;
        if (!inW(t)) continue;
        if (!own(t)) { f.doubt = true; continue; }
        const input = (e as Record<string, unknown>).input as Record<string, unknown>;
        const kind = typeof input.kind === "string" ? input.kind : "";
        note(penId, "a duet event it recorded");
        if (WORKER_KINDS.has(kind)) note(assignee, `a duet ${kind} event`);
      }
      if (f.cut) break;
      if (inW(created)) { if (own(created)) note(penId, "an assignment it created"); else f.doubt = true; }
      const lastWorker = parseInstant(as.lastWorkerActivityAt);
      const ended = Math.max(lastEvent ?? -Infinity, lastWorker ?? -Infinity);
      const overlaps = created < w.until && (as.status !== "resolved" || ended >= w.since || !readable);
      if (!overlaps) continue;
      if (!readable) f.unreadable = true;
      else if (as.compacted === true) f.compacted = true;
      else if (assignee !== null && workerIds.has(assignee)) f.covered = true;
    }
    const archived = cp && cp.compactedAssignments !== undefined ? (Array.isArray(cp.compactedAssignments) ? cp.compactedAssignments : null) : [];
    if (archived === null) f.unreadable = true;
    for (let i = 0; !f.cut && archived && i < archived.length; i++) {
      if (!takeEvent(budget)) { f.cut = true; break; }
      const x = archived[i];
      const t = isRecord(x) ? parseInstant(x.resolvedAt) : undefined;
      if (t === undefined || t >= w.since) f.compacted = true;
    }
    // A cut inside the parties list: the parties not read are named as one unknown entry, never dropped.
    if (parties.length + skippedParties < raw.length) out.push({ arrangementRef: a.ref, node: a.node, role: UNREAD_PARTIES, identity: "", state: "unknown", reason: SEAT_REASONS.partial });
    parties.forEach((p, k) => {
      const base = { arrangementRef: a.ref, node: a.node, role: p.role, identity: p.identity };
      const ev = f.cut ? undefined : evidence.get(byIdentity.get(p.identity)!);
      if (ev !== undefined) { out.push({ ...base, state: "active", evidence: ev }); return; }
      const reason = silentReason(p.role, f, scanComplete);
      out.push(reason === undefined ? { ...base, state: "silent" } : { ...base, state: "unknown", reason });
    });
  }
  return out;
}
