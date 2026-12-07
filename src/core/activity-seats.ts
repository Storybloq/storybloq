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
 *   window, of any assignee, and every inspected receipt, event, archived
 *   entry, rebind and checkpoint pen parses under its stored schema; (d) the scan complete and the evidence read not cut; (e) no
 *   positive evidence.
 * - unknown: anything else, with the reason.
 * Every party, receipt, assignment, event, archived entry and the rebind is
 * charged to the event budget; a cut read leaves every seat unknown.
 */
import { ArchivedAssignmentSchema, CheckpointAssignmentSchema, CommunicationReceiptSchema, CompactedAssignmentSchema, DuetAssignmentSchema, DuetIdentitySchema } from "../models/duet.js";
import { ArrangementRebindSchema } from "../models/arrangement.js";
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
/**
 * "Readable" means the entry parses under the schema its writer stores it
 * with. The event entry schema is taken from the assignment schema itself,
 * so a field added there is enforced here with no second copy. An
 * assignment is parsed with its events replaced by none (each event is then
 * parsed one at a time under the budget), which both assignment shapes
 * accept.
 */
const EventEntrySchema = DuetAssignmentSchema.shape.events.element;

/**
 * H1: the constraints the shell parse drops, restored from the schemas
 * themselves. The events array's length limits are read from each shape's
 * own events schema (CompactedAssignmentSchema allows at most one entry; the
 * full shape has none). The checkpoint's own refinement (models/duet.ts) bars
 * harness cursors from tracked assignments and requires assignment ids to be
 * unique across assignments and compactedAssignments.
 */
type Limits = { min: number; max: number };
const limitsOf = (events: { _def: { minLength: { value: number } | null; maxLength: { value: number } | null } }): Limits =>
  ({ min: events._def.minLength?.value ?? 0, max: events._def.maxLength?.value ?? Infinity });
export const EVENT_LIMITS = { full: limitsOf(DuetAssignmentSchema.shape.events), compacted: limitsOf(CompactedAssignmentSchema.shape.events) };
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
        const parsed = ArrangementRebindSchema.safeParse(rb);
        if (!parsed.success) f.unreadable = true;
        else {
          rbAt = parseInstant(parsed.data.at);
          if (inW(rbAt)) note(writerString(parsed.data.recordedBy), "a rebind it recorded");
        }
      }
    }
    const own = (t: number): boolean => !f.successor || (rbAt !== undefined && t >= rbAt);
    const receipts = Array.isArray(rec.communicationReceipts) ? rec.communicationReceipts : rec.communicationReceipts === undefined ? [] : null;
    if (receipts === null) f.unreadable = true;
    for (let i = 0; !f.cut && receipts && i < receipts.length; i++) {
      if (!takeEvent(budget)) { f.cut = true; break; }
      const parsed = CommunicationReceiptSchema.safeParse(receipts[i]);
      const t = parsed.success ? parseInstant(parsed.data.observedAt) : undefined;
      if (!parsed.success || t === undefined) { f.unreadable = true; continue; }
      if (!inW(t)) continue;
      note(writerString(parsed.data.source), "a communication receipt it sent");
      note(writerString(parsed.data.recorder), "a communication receipt it recorded");
    }
    const cp = isRecord(rec.coordinationCheckpoint) ? rec.coordinationCheckpoint : undefined;
    const penParsed = cp ? DuetIdentitySchema.safeParse(cp.pen) : undefined;
    if (penParsed && !penParsed.success) f.unreadable = true;
    const penId = penParsed?.success ? writerString(penParsed.data) : null;
    // Assignment-derived evidence and coverage are all or nothing per
    // arrangement: buffered while the live and archived assignments are read,
    // applied only if no assignment- or checkpoint-level violation was found
    // anywhere in the checkpoint (an unparseable shell, event or archived entry,
    // a length limit, a cursor, a duplicate id, a list that is not an array).
    const ids = new Set<string>();
    const pending: [string | null, string][] = [];
    let violation = penParsed !== undefined && !penParsed.success;
    let covered = false;
    const assignments = cp === undefined ? [] : Array.isArray(cp.assignments) ? cp.assignments : null;
    if (assignments === null) violation = true;
    for (let i = 0; !f.cut && !violation && assignments && i < assignments.length; i++) {
      if (!takeEvent(budget)) { f.cut = true; break; }
      const raw = assignments[i];
      const shell = isRecord(raw) ? CheckpointAssignmentSchema.safeParse({ ...raw, events: [] }) : undefined;
      const created = shell?.success ? parseInstant(shell.data.createdAt) : undefined;
      if (!shell?.success || created === undefined) { violation = true; break; }
      const as = shell.data;
      const compactedShape = "compacted" in as && as.compacted === true;
      const id = "input" in as ? as.input.id : as.id;
      if (ids.has(id)) { violation = true; break; }
      ids.add(id);
      const assignee = writerString(as.assignee);
      const events = Array.isArray((raw as Record<string, unknown>).events) ? (raw as Record<string, unknown>).events as unknown[] : null;
      const limits = compactedShape ? EVENT_LIMITS.compacted : EVENT_LIMITS.full;
      if (events === null || events.length < limits.min || events.length > limits.max || ("cursor" in as && as.cursor !== undefined)) { violation = true; break; }
      let lastEvent: number | undefined;
      for (let j = 0; j < events.length; j++) {
        if (!takeEvent(budget)) { f.cut = true; break; }
        const e = EventEntrySchema.safeParse(events[j]);
        const t = e.success ? parseInstant(e.data.recordedAt) : undefined;
        if (!e.success || t === undefined || e.data.input.kind === "cursor" || e.data.input.cursor !== undefined) { violation = true; break; }
        if (lastEvent === undefined || t > lastEvent) lastEvent = t;
        if (!inW(t)) continue;
        if (!own(t)) { f.doubt = true; continue; }
        const kind = e.data.input.kind;
        pending.push([penId, "a duet event it recorded"]);
        if (WORKER_KINDS.has(kind)) pending.push([assignee, `a duet ${kind} event`]);
      }
      if (f.cut || violation) break;
      if (inW(created)) { if (own(created)) pending.push([penId, "an assignment it created"]); else f.doubt = true; }
      const lastWorker = parseInstant(as.lastWorkerActivityAt);
      const ended = Math.max(lastEvent ?? -Infinity, lastWorker ?? -Infinity);
      const overlaps = created < w.until && (as.status !== "resolved" || ended >= w.since);
      if (!overlaps) continue;
      if (compactedShape) f.compacted = true;
      else if (assignee !== null && workerIds.has(assignee)) covered = true;
    }
    const archived = cp && cp.compactedAssignments !== undefined ? (Array.isArray(cp.compactedAssignments) ? cp.compactedAssignments : null) : [];
    if (archived === null) violation = true;
    for (let i = 0; !f.cut && !violation && archived && i < archived.length; i++) {
      if (!takeEvent(budget)) { f.cut = true; break; }
      const x = ArchivedAssignmentSchema.safeParse(archived[i]);
      const t = x.success ? parseInstant(x.data.resolvedAt) : undefined;
      if (!x.success || t === undefined || ids.has(x.data.id)) { violation = true; break; }
      ids.add(x.data.id);
      if (t >= w.since) f.compacted = true;
    }
    if (violation) f.unreadable = true;
    else if (!f.cut) {
      for (const [who, what] of pending) note(who, what);
      f.covered = covered;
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
