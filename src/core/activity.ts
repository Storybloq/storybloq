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
