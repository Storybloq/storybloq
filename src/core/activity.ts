/**
 * ISS-1434: the watch view's collector. This first part is the window and the
 * time adapters (plan v2.1 section 3.1):
 *
 * - The window is `[since, until)`. `since` is ISO 8601 with an explicit
 *   offset, or a duration (`90m`, `2h`, `3d`) resolved against the tool clock;
 *   `until` defaults to that clock. An offset-less or date-only bound is
 *   refused by name. The clock is used for nothing else.
 * - Each kind has one creation adapter and one update adapter. A durable
 *   timestamp with an offset is an `instant`. A date-only field is a `day`: the
 *   ledger writes dates in the writer's local time and does not store the
 *   offset, so day D is read as the widest interval any offset allows,
 *   `[D 00:00 at UTC+14, D+1 00:00 at UTC-12)`, included when it overlaps the
 *   window and flagged `dayPrecision`. Anything else is `unknown` and never
 *   activity.
 * - A file's mtime is an observation (checkout time, not write time): an
 *   `unknown` record whose mtime falls in the window is listed apart, never
 *   counted as activity and never used to decide silence.
 */

export class ActivityWindowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActivityWindowError";
  }
}

export interface ActivityWindow {
  /** Inclusive, epoch milliseconds. */
  readonly since: number;
  /** Exclusive, epoch milliseconds. */
  readonly until: number;
}

const OFFSET_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const LOCAL_ISO = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)?$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DURATION = /^([1-9]\d{0,5})(m|h|d)$/;
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** Whether y-m-d (and h:mi:s, and an offset of oh:om) name real calendar values; Date.parse would roll 02-30 into March. */
function realCalendar(y: number, mo: number, d: number, h = 0, mi = 0, sec = 0, oh = 0, om = 0): boolean {
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return mo >= 1 && mo <= 12 && d >= 1 && d <= days && h <= 23 && mi <= 59 && sec <= 59 && oh <= 14 && om <= 59;
}

/** Epoch milliseconds of an ISO 8601 instant with an explicit offset and real calendar values, or undefined. */
export function parseInstant(value: unknown): number | undefined {
  if (typeof value !== "string" || !OFFSET_ISO.test(value)) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?[^Z+-]*(?:Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!m) return undefined;
  const n = (i: number) => (m[i] === undefined ? 0 : Number(m[i]));
  if (!realCalendar(n(1), n(2), n(3), n(4), n(5), n(6), n(7), n(8))) return undefined;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : undefined;
}

function bound(name: "--since" | "--until", value: string): number {
  const t = parseInstant(value);
  if (t !== undefined) return t;
  if (LOCAL_ISO.test(value)) {
    throw new ActivityWindowError(
      `${name} ${JSON.stringify(value)} has no offset; give one (for example 2026-12-06T09:00:00+05:30 or ...Z)` +
      `${name === "--since" ? " or a duration (90m, 2h, 3d)" : ""}.`,
    );
  }
  throw new ActivityWindowError(
    `${name} ${JSON.stringify(value)} is not an ISO 8601 time with an offset${name === "--since" ? " or a duration (90m, 2h, 3d)" : ""}.`,
  );
}

export function parseActivityWindow(since: string, until: string | undefined, now: Date): ActivityWindow {
  const nowMs = now.getTime();
  const d = DURATION.exec(since);
  const start = d ? nowMs - Number(d[1]) * UNIT_MS[d[2] as keyof typeof UNIT_MS] : bound("--since", since);
  const end = until === undefined ? nowMs : bound("--until", until);
  if (!(start < end)) throw new ActivityWindowError("--since must be before --until (or before now).");
  return { since: start, until: end };
}

export type TimePoint =
  | { readonly precision: "instant"; readonly field: string; readonly at: number }
  | { readonly precision: "day"; readonly field: string; readonly day: string; readonly start: number; readonly end: number }
  | { readonly precision: "unknown" };

const UNKNOWN: TimePoint = { precision: "unknown" };
const DAY_LEAD_MS = 14 * 3_600_000;
const DAY_LAG_MS = 12 * 3_600_000;

/** A field's value as a time point: an instant with an offset, a real calendar day, or unknown. */
export function timePointOf(value: unknown, field: string): TimePoint {
  const at = parseInstant(value);
  if (at !== undefined) return { precision: "instant", field, at };
  if (typeof value !== "string") return UNKNOWN;
  const m = DAY.exec(value);
  if (!m) return UNKNOWN;
  const [y, mo, da] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const midnight = Date.UTC(y, mo - 1, da);
  const check = new Date(midnight);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== da) return UNKNOWN;
  return { precision: "day", field, day: value, start: midnight - DAY_LEAD_MS, end: Date.UTC(y, mo - 1, da + 1) + DAY_LAG_MS };
}

export function inWindow(p: TimePoint, w: ActivityWindow): boolean {
  if (p.precision === "instant") return w.since <= p.at && p.at < w.until;
  if (p.precision === "day") return p.start < w.until && p.end > w.since;
  return false;
}

/** The first field, in order, that gives a known time point. */
function firstKnown(rec: Record<string, unknown>, fields: readonly string[]): TimePoint {
  for (const f of fields) {
    const p = timePointOf(rec[f], f);
    if (p.precision !== "unknown") return p;
  }
  return UNKNOWN;
}

/** The latest instant among the named values; unknown when none is an instant. */
function latestInstant(entries: readonly [string, unknown][]): TimePoint {
  let best: TimePoint = UNKNOWN;
  for (const [field, value] of entries) {
    const at = parseInstant(value);
    if (at !== undefined && (best.precision !== "instant" || at > best.at)) best = { precision: "instant", field, at };
  }
  return best;
}

export type ActivityKind = "ticket" | "issue" | "note" | "lesson" | "ruling" | "checkpoint" | "arrangement" | "handover";

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const historyOf = (rec: Record<string, unknown>): Record<string, unknown>[] => {
  const cp = rec.ownerCheckpoint;
  const h = isRecord(cp) ? cp.history : undefined;
  return Array.isArray(h) ? h.filter(isRecord) : [];
};

/** A handover's time from its filename: team names carry the UTC time, others only the local day. */
export function handoverTime(filename: string): TimePoint {
  const team = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})-[0-9a-f]{8}-/.exec(filename);
  if (team) {
    const [y, mo, d, h, mi, s] = team.slice(1).map(Number) as [number, number, number, number, number, number];
    const at = Date.UTC(y, mo - 1, d, h, mi, s);
    const check = new Date(at);
    if (check.getUTCFullYear() === y && check.getUTCMonth() === mo - 1 && check.getUTCDate() === d && check.getUTCHours() === h && check.getUTCMinutes() === mi && check.getUTCSeconds() === s) {
      return { precision: "instant", field: "filename", at };
    }
    return UNKNOWN;
  }
  const day = /^(\d{4}-\d{2}-\d{2})-/.exec(filename);
  return day ? timePointOf(day[1], "filename") : UNKNOWN;
}

/** When a record was created, by its kind's adapter (plan v2.1 section 2). A handover passes `{ filename }`. */
export function creationTime(kind: ActivityKind, rec: Record<string, unknown>): TimePoint {
  switch (kind) {
    case "ticket":
    case "note":
    case "lesson":
      return firstKnown(rec, ["createdAt", "createdDate"]);
    case "issue":
      return firstKnown(rec, ["createdAt", "discoveredDate"]);
    case "ruling":
      return firstKnown(rec, ["createdAt", "date"]);
    case "checkpoint": {
      const h = historyOf(rec);
      return h.length > 0 ? timePointOf(h[0]!.at, "history[0].at") : UNKNOWN;
    }
    case "arrangement":
      return firstKnown(rec, ["createdDate"]);
    case "handover":
      return typeof rec.filename === "string" ? handoverTime(rec.filename) : UNKNOWN;
  }
}

/** When a record was last changed, by its kind's adapter; unknown when the kind records no change. */
export function updateTime(kind: ActivityKind, rec: Record<string, unknown>): TimePoint {
  switch (kind) {
    case "ticket":
    case "issue":
    case "note":
    case "lesson":
      return firstKnown(rec, ["updatedAt", "updatedDate"]);
    case "ruling":
      return latestInstant(
        (["acceptance", "withdrawal", "narrative", "ending"] as const).map((k): [string, unknown] => [`${k}.createdAt`, isRecord(rec[k]) ? (rec[k] as Record<string, unknown>).createdAt : undefined]),
      );
    case "checkpoint": {
      const h = historyOf(rec);
      return h.length > 0 ? timePointOf(h[h.length - 1]!.at, `history[${h.length - 1}].at`) : UNKNOWN;
    }
    case "arrangement":
      return firstKnown(rec, ["updatedAt"]);
    case "handover":
      return UNKNOWN;
  }
}

export type RecordTime =
  | { readonly kind: "activity"; readonly creation?: TimePoint; readonly update?: TimePoint; readonly dayPrecision: boolean }
  | { readonly kind: "observation"; readonly mtime: number; readonly label: "changed on disk (checkout time, not write time)" }
  | { readonly kind: "none" };

/**
 * Whether a record is activity in the window. Only a known creation or update
 * time counts. A record with neither, whose file changed on disk in the
 * window, is an observation: checkout time is not write time.
 */
export function classifyRecordTime(kind: ActivityKind, rec: Record<string, unknown>, w: ActivityWindow, mtimeMs?: number): RecordTime {
  const c = creationTime(kind, rec);
  const u = updateTime(kind, rec);
  const inC = inWindow(c, w);
  const inU = inWindow(u, w);
  if (inC || inU) {
    return {
      kind: "activity",
      ...(inC ? { creation: c } : {}),
      ...(inU ? { update: u } : {}),
      dayPrecision: (inC && c.precision === "day") || (inU && u.precision === "day"),
    };
  }
  if (c.precision === "unknown" && u.precision === "unknown" && mtimeMs !== undefined && w.since <= mtimeMs && mtimeMs < w.until) {
    return { kind: "observation", mtime: mtimeMs, label: "changed on disk (checkout time, not write time)" };
  }
  return { kind: "none" };
}

// ---------------------------------------------------------------------------
// ISS-1434 commit B: attribution (3.2), scan bounds and truncation (3.5),
// ordering and the federation merge (3.7).
// ---------------------------------------------------------------------------

export type RowTime = Extract<TimePoint, { precision: "instant" | "day" }>;

export interface ActivityRow {
  /** The board-qualified immutable ref; the identity and every tie-break. */
  readonly ref: string;
  /** Shown, never used for identity. */
  readonly displayId: string;
  readonly node: string;
  readonly kind: ActivityKind;
  readonly change: string;
  readonly time: RowTime;
  /** The credited writer in the ledger's `client:id` form or as stored; null when unattributed. */
  readonly writer: string | null;
  readonly provenance: { readonly timeSource: string; readonly precision: "instant" | "day"; readonly writerSource: string };
  readonly unattributed?: string;
  readonly alsoInWindow?: { readonly change: string; readonly by: string | null; readonly time: RowTime };
  /** Event-log rows: the event's index in its log. */
  readonly eventIndex?: number;
  /** A worker whose activity this pen-recorded event relays (progress, question, report, or a receipt's source). */
  readonly relayedWorker?: string;
  /** Why a relayed worker cannot be named (the seat was rebound after the event). */
  readonly relayedWorkerUnattributed?: string;
}

/** A stored identity as the ledger's `client:id` string; a plain string as stored. */
export function writerString(v: unknown): string | null {
  if (typeof v === "string") return v.length > 0 ? v : null;
  if (isRecord(v) && typeof v.client === "string") {
    const id = typeof v.id === "string" ? v.id : typeof v.identityAnchor === "string" ? v.identityAnchor : undefined;
    if (id) return `${v.client}:${id}`;
  }
  return null;
}

export interface SeatParty { readonly role: string; readonly client: string; readonly identityAnchor: string }

/** A writer matches a seat only on client plus identity anchor, in `client:id` form; a display name never does. */
export function matchSeat(writer: string | null, parties: readonly SeatParty[]): SeatParty | undefined {
  if (writer === null) return undefined;
  return parties.find((p) => writer === `${p.client}:${p.identityAnchor}`);
}

const known = (p: TimePoint): p is RowTime => p.precision !== "unknown";
/** A day sorts at its UTC midnight; an instant at itself. */
export function sortKey(t: RowTime): number {
  return t.precision === "instant" ? t.at : t.start + DAY_LEAD_MS;
}

interface Candidate { change: "created" | "updated"; time: RowTime; writer: string | null; writerSource: string; unattributed?: string }

const CREATOR: Partial<Record<ActivityKind, string>> = { ticket: "createdBy", issue: "createdBy", note: "createdBy", lesson: "createdBy", arrangement: "createdBy" };
const MODIFIER: Partial<Record<ActivityKind, string>> = { ticket: "lastModifiedBy", issue: "lastModifiedBy" };

function candidate(change: "created" | "updated", time: RowTime, rec: Record<string, unknown>, field: string | undefined, missing: string): Candidate {
  if (field === undefined) return { change, time, writer: null, writerSource: "none", unattributed: missing };
  const writer = writerString(rec[field]);
  return writer === null
    ? { change, time, writer: null, writerSource: "none", unattributed: `no ${field} recorded` }
    : { change, time, writer, writerSource: field };
}

/**
 * Of a plain record's in-window candidates the newest is its row, credited to
 * its own actor; the other stays as alsoInWindow. When either is day-precise
 * and their intervals overlap, the modification is chosen: a change never
 * precedes its creation.
 */
function chooseCandidate(c: Candidate | undefined, u: Candidate | undefined): { row: Candidate; other?: Candidate } | undefined {
  if (!c) return u ? { row: u } : undefined;
  if (!u) return { row: c };
  const lo = (t: RowTime) => (t.precision === "instant" ? t.at : t.start);
  const hi = (t: RowTime) => (t.precision === "instant" ? t.at + 1 : t.end);
  const dayOverlap = (c.time.precision === "day" || u.time.precision === "day") && lo(c.time) < hi(u.time) && lo(u.time) < hi(c.time);
  if (dayOverlap || sortKey(u.time) >= sortKey(c.time)) return { row: u, other: c };
  return { row: c, other: u };
}

export interface RecordInput {
  readonly kind: ActivityKind;
  readonly rec: Record<string, unknown>;
  readonly ref: string;
  readonly displayId: string;
  readonly node: string;
  readonly mtimeMs?: number;
}

function plainRow(input: RecordInput, w: ActivityWindow): ActivityRow[] {
  const { kind, rec } = input;
  const ct = creationTime(kind, rec);
  const ut = updateTime(kind, rec);
  const noAuthor = kind === "handover" ? "no author field" : `no creator field`;
  const c = known(ct) && inWindow(ct, w) ? candidate("created", ct, rec, CREATOR[kind], noAuthor) : undefined;
  const u = known(ut) && inWindow(ut, w) ? candidate("updated", ut, rec, MODIFIER[kind], "no modifier field") : undefined;
  const chosen = chooseCandidate(c, u);
  if (!chosen) return [];
  const { row, other } = chosen;
  return [{
    ref: input.ref, displayId: input.displayId, node: input.node, kind, change: row.change, time: row.time, writer: row.writer,
    provenance: { timeSource: row.time.field, precision: row.time.precision, writerSource: row.writerSource },
    ...(row.unattributed ? { unattributed: row.unattributed } : {}),
    ...(other ? { alsoInWindow: { change: other.change, by: other.writer, time: other.time } } : {}),
  }];
}

interface Actor { readonly by: unknown; readonly source: string; readonly reason?: string }

function eventRow(input: RecordInput, kind: ActivityKind, change: string, at: unknown, timeSource: string, actor: Actor, index: number, w: ActivityWindow, extra: Partial<ActivityRow> = {}): ActivityRow | undefined {
  const time = timePointOf(at, timeSource);
  if (!known(time) || !inWindow(time, w)) return undefined;
  const writer = actor.reason === undefined ? writerString(actor.by) : null;
  return {
    ref: input.ref, displayId: input.displayId, node: input.node, kind, change, time, writer,
    provenance: { timeSource, precision: time.precision, writerSource: writer === null ? "none" : actor.source },
    ...(writer === null ? { unattributed: actor.reason ?? `no ${actor.source} recorded` } : {}),
    eventIndex: index,
    ...extra,
  };
}

const WORKER_ACTIVITY = new Set(["progress", "question", "report"]);
const REBOUND = "seat rebound after this event";

/** A label from a stored value only when it is a string; a malformed value never reaches String(). */
const label = (v: unknown, fallback: string): string => (typeof v === "string" && v.length > 0 ? v : fallback);

/**
 * The per-scan event budget. Bounds event traversal separately from maxScan,
 * which bounds records: a single record's history can be very long.
 */
export interface EventBudget { left: number; exhausted: boolean }
const take = (b: EventBudget | undefined): boolean => {
  if (!b) return true;
  if (b.left <= 0) { b.exhausted = true; return false; }
  b.left--;
  return true;
};

/**
 * Every in-window row a record contributes: one plain row, or one row per
 * logged event, appended one at a time. With a budget, event traversal stops
 * when it runs out and the budget says so.
 */
export function recordRows(input: RecordInput, w: ActivityWindow, budget?: EventBudget): ActivityRow[] {
  const { kind, rec } = input;
  const out: ActivityRow[] = [];
  const push = (r: ActivityRow | undefined) => { if (r) out.push(r); };
  if (kind === "ruling") {
    if (!take(budget)) return out;
    push(eventRow(input, kind, "created", rec.createdAt, "createdAt", { by: rec.recordedBy, source: "recordedBy" }, 0, w));
    const lifecycle = ["acceptance", "withdrawal", "narrative", "ending"] as const;
    for (let i = 0; i < lifecycle.length; i++) {
      const k = lifecycle[i]!;
      const e = rec[k];
      if (!isRecord(e)) continue;
      if (!take(budget)) return out;
      push(eventRow(input, kind, k, e.createdAt, `${k}.createdAt`, { by: e.recordedBy, source: `${k}.recordedBy` }, i + 1, w));
    }
    return out;
  }
  if (kind === "checkpoint") {
    const h = historyOf(rec);
    for (let i = 0; i < h.length; i++) {
      if (!take(budget)) return out;
      const e = h[i]!;
      push(eventRow(input, kind, `checkpoint ${label(e.event, "event")}`, e.at, `history[${i}].at`, { by: e.by, source: `history[${i}].by` }, i, w));
    }
    return out;
  }
  for (const r of plainRow(input, w)) out.push(r);
  if (kind !== "arrangement") return out;
  // Arrangement logs. Only the pen records coordination state, so assignment
  // events are pen rows; progress, question and report relay worker activity.
  // A rebind successor carries its predecessor's assignments while replacing
  // the rebound seat (the pen, or an unresolved assignment's assignee), so an
  // event before the rebind belongs to the holder the rebind names as `from`;
  // when the record does not name one, the row says the seat was rebound.
  const rb = isRecord(rec.rebind) ? rec.rebind : undefined;
  const rbAt = rb ? parseInstant(rb.at) : undefined;
  const rbFrom = rb ? writerString(rb.from) : null;
  const rbRole = rb && (rb.role === "pen" || rb.role === "worker") ? rb.role : undefined;
  const beforeRebind = (at: unknown): boolean => {
    if (!rb) return false;
    const t = parseInstant(at);
    // A rebind whose own time cannot be read leaves every carried event unplaced.
    return rbAt === undefined || t === undefined || t < rbAt;
  };
  let index = 0;
  if (rb && take(budget)) push(eventRow(input, kind, "rebind", rb.at, "rebind.at", { by: rb.recordedBy, source: "rebind.recordedBy" }, index++, w));
  for (const r of Array.isArray(rec.communicationReceipts) ? rec.communicationReceipts : []) {
    if (!isRecord(r)) continue;
    if (!take(budget)) return out;
    const source = writerString(r.source);
    push(eventRow(input, kind, "communication receipt", r.observedAt, "communicationReceipts[].observedAt", { by: r.recorder, source: "communicationReceipts[].recorder" }, index++, w, source ? { relayedWorker: source } : {}));
  }
  const cp = isRecord(rec.coordinationCheckpoint) ? rec.coordinationCheckpoint : undefined;
  const penAt = (at: unknown): Actor => {
    if (rbRole === "pen" && beforeRebind(at)) {
      return rbFrom !== null && rbAt !== undefined ? { by: rbFrom, source: "rebind.from" } : { by: null, source: "rebind.from", reason: REBOUND };
    }
    return { by: cp?.pen, source: "coordinationCheckpoint.pen" };
  };
  for (const a of cp && Array.isArray(cp.assignments) ? cp.assignments : []) {
    if (!isRecord(a)) continue;
    // Only an unresolved, uncompacted assignment had its assignee replaced by a worker rebind.
    const replaced = rbRole === "worker" && a.compacted !== true && a.status !== "resolved";
    const current = writerString(a.assignee) ?? writerString(cp?.worker);
    const workerAt = (at: unknown): Partial<ActivityRow> => {
      if (replaced && beforeRebind(at)) {
        return rbFrom !== null && rbAt !== undefined ? { relayedWorker: rbFrom } : { relayedWorkerUnattributed: REBOUND };
      }
      return current ? { relayedWorker: current } : {};
    };
    if (!take(budget)) return out;
    push(eventRow(input, kind, "assignment created", a.createdAt, "assignments[].createdAt", penAt(a.createdAt), index++, w));
    for (const e of Array.isArray(a.events) ? a.events : []) {
      if (!isRecord(e)) continue;
      if (!take(budget)) return out;
      const ev = isRecord(e.input) ? e.input : {};
      const k = label(ev.kind, "event");
      push(eventRow(input, kind, `duet ${k}`, e.recordedAt, "assignments[].events[].recordedAt", penAt(e.recordedAt), index++, w,
        WORKER_ACTIVITY.has(k) ? workerAt(e.recordedAt) : {}));
    }
  }
  return out;
}

/** Newest first; ties: instant before day, then ref, then event index. */
export function compareRows(a: ActivityRow, b: ActivityRow): number {
  const d = sortKey(b.time) - sortKey(a.time);
  if (d !== 0) return d;
  if (a.time.precision !== b.time.precision) return a.time.precision === "instant" ? -1 : 1;
  if (a.ref !== b.ref) return a.ref < b.ref ? -1 : 1;
  return (a.eventIndex ?? -1) - (b.eventIndex ?? -1);
}

export interface Bounded<T> { readonly items: readonly T[]; readonly shown: number; readonly total: number; readonly truncated: boolean }
export function bounded<T>(all: readonly T[], limit: number): Bounded<T> {
  const items = all.slice(0, limit);
  return { items, shown: items.length, total: all.length, truncated: items.length < all.length };
}

export type Count = number | { readonly atLeast: number };

export interface ActivityLimits { readonly maxScan: number; readonly maxEvents: number; readonly rows: number; readonly observations: number }
export const DEFAULT_ACTIVITY_LIMITS: ActivityLimits = { maxScan: 20_000, maxEvents: 200_000, rows: 500, observations: 100 };

export interface NodeScan {
  readonly node: string;
  readonly state: "complete" | "partial";
  readonly visited: number;
  /** The event budget ran out: some logged events were not read, so the scan is partial. */
  readonly eventsTruncated: boolean;
  readonly rows: readonly ActivityRow[];
  readonly observations: readonly (RecordInput & { readonly mtime: number })[];
}

/**
 * One board's scan: every record up to maxScan, every logged event up to
 * maxEvents (each under 1 is refused). Either limit reached makes the scan
 * partial; running out of events also sets eventsTruncated.
 */
export function scanNode(node: string, records: Iterable<RecordInput>, w: ActivityWindow, maxScan: number, maxEvents: number = DEFAULT_ACTIVITY_LIMITS.maxEvents): NodeScan {
  if (!Number.isInteger(maxScan) || maxScan < 1) throw new ActivityWindowError("maxScan must be a positive whole number.");
  if (!Number.isInteger(maxEvents) || maxEvents < 1) throw new ActivityWindowError("maxEvents must be a positive whole number.");
  const budget: EventBudget = { left: maxEvents, exhausted: false };
  const rows: ActivityRow[] = [];
  const observations: (RecordInput & { mtime: number })[] = [];
  let visited = 0;
  let state: "complete" | "partial" = "complete";
  for (const input of records) {
    if (visited === maxScan) { state = "partial"; break; }
    visited++;
    const t = classifyRecordTime(input.kind, input.rec, w, input.mtimeMs);
    if (t.kind === "observation") observations.push({ ...input, mtime: t.mtime });
    else if (t.kind === "activity" || input.kind === "ruling" || input.kind === "checkpoint" || input.kind === "arrangement") {
      for (const r of recordRows(input, w, budget)) rows.push(r);
    }
    if (budget.exhausted) { state = "partial"; break; }
  }
  return { node, state, visited, eventsTruncated: budget.exhausted, rows, observations };
}

export interface WriterGroup {
  readonly node: string;
  /** Null for the unattributed group. */
  readonly writer: string | null;
  /** On a partial board a group may be missing rows. */
  readonly incomplete: boolean;
  readonly count: Count;
  readonly rows: Bounded<ActivityRow>;
}

export interface MergedActivity {
  readonly scans: readonly { readonly node: string; readonly state: "complete" | "partial"; readonly visited: number; readonly eventsTruncated: boolean }[];
  readonly writers: Bounded<WriterGroup>;
  readonly rowCount: Count;
  readonly observations: Bounded<RecordInput & { readonly mtime: number }>;
}

/**
 * Merges per-node scans: rows stay node-qualified and writer groups are never
 * merged across nodes. Groups by row count (descending), then node and
 * writer; rows newest first. The row limit is applied once, after the merge,
 * across the groups in order; totals stay exact on complete scans.
 */
export function mergeActivity(scans: readonly NodeScan[], limits: Pick<ActivityLimits, "rows" | "observations"> = DEFAULT_ACTIVITY_LIMITS): MergedActivity {
  const partial = new Set(scans.filter((s) => s.state === "partial").map((s) => s.node));
  const groups = new Map<string, { node: string; writer: string | null; rows: ActivityRow[] }>();
  for (const s of scans) {
    for (const r of s.rows) {
      const key = JSON.stringify([r.node, r.writer]);
      const g = groups.get(key) ?? { node: r.node, writer: r.writer, rows: [] };
      g.rows.push(r);
      groups.set(key, g);
    }
  }
  const ordered = [...groups.values()].sort((a, b) =>
    b.rows.length - a.rows.length || (a.node < b.node ? -1 : a.node > b.node ? 1 : 0) || ((a.writer ?? "￿") < (b.writer ?? "￿") ? -1 : (a.writer ?? "￿") > (b.writer ?? "￿") ? 1 : 0));
  let room = limits.rows;
  const out: WriterGroup[] = [];
  for (const g of ordered) {
    const rows = [...g.rows].sort(compareRows);
    const b = bounded(rows, Math.max(room, 0));
    room -= b.shown;
    const incomplete = partial.has(g.node);
    out.push({ node: g.node, writer: g.writer, incomplete, count: incomplete ? { atLeast: rows.length } : rows.length, rows: b });
  }
  const total = scans.reduce((n, s) => n + s.rows.length, 0);
  const shownGroups = out.filter((g) => g.rows.shown > 0);
  const obs = scans.flatMap((s) => s.observations).sort((a, b) => b.mtime - a.mtime || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  return {
    scans: scans.map((s) => ({ node: s.node, state: s.state, visited: s.visited, eventsTruncated: s.eventsTruncated })),
    writers: { items: shownGroups, shown: shownGroups.length, total: out.length, truncated: shownGroups.length < out.length },
    rowCount: partial.size > 0 ? { atLeast: total } : total,
    observations: bounded(obs, limits.observations),
  };
}
