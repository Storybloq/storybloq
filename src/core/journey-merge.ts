/**
 * T-572 C: the three-way merge for one journey file. It works only on the
 * three inputs it is given and never loads tickets: `children` is merged as a
 * set of stable ids (validated, deduplicated, sorted), every other key by the
 * usual three-way rule, a two-sided disagreement recorded in `_conflicts`.
 * Aliases (display ids) are resolved under the board lock BEFORE a journey is
 * written, never here.
 */
import { TICKET_CANONICAL_ID_REGEX, TICKET_ID_REGEX } from "../models/types.js";
import { deepEqual, type ConflictEntry, type MergeResult } from "./merge-driver.js";

/** A stable ticket id: the canonical hash, or a legacy id where that is canonical. */
export const isStableTicketId = (v: unknown): v is string => typeof v === "string" && (TICKET_CANONICAL_ID_REGEX.test(v) || TICKET_ID_REGEX.test(v));

export interface JourneyMergeOutcome {
  readonly result: MergeResult;
  /** Children that are not stable ids: preserved, and named here for the driver to report. */
  readonly invalidChildren: readonly string[];
}

/** Null when a side's `children` is not an array of strings: the caller reports a conflict instead of merging. */
export function mergeJourney(base: Record<string, unknown>, ours: Record<string, unknown>, theirs: Record<string, unknown>): JourneyMergeOutcome | null {
  const kids = (o: Record<string, unknown>): string[] | null => {
    const c = o.children;
    if (c === undefined) return [];
    return Array.isArray(c) && c.every((x) => typeof x === "string") ? (c as string[]) : null;
  };
  const b = kids(base);
  const o = kids(ours);
  const t = kids(theirs);
  if (b === null || o === null || t === null) return null;
  const B = new Set(b);
  const O = new Set(o);
  const T = new Set(t);
  // Kept by both, or added by one side; a removal by either side against the base wins.
  const children = [...new Set([...O, ...T])].filter((x) => (O.has(x) && T.has(x)) || (O.has(x) && !B.has(x)) || (T.has(x) && !B.has(x))).sort();
  const invalidChildren = children.filter((x) => !isStableTicketId(x));

  const conflicts: ConflictEntry[] = [];
  const merged: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)]);
  keys.delete("children");
  keys.delete("_conflicts");
  for (const k of [...keys].sort()) {
    const bv = base[k];
    const ov = ours[k];
    const tv = theirs[k];
    let v: unknown;
    if (deepEqual(ov, tv)) v = ov;
    else if (deepEqual(ov, bv)) v = tv;
    else if (deepEqual(tv, bv)) v = ov;
    else {
      v = ov;
      conflicts.push({ fieldPath: k, field: k, kind: "field", base: bv, ours: ov, theirs: tv } as ConflictEntry);
    }
    if (v !== undefined) merged[k] = v;
  }
  merged.children = children;
  if (conflicts.length > 0) merged._conflicts = conflicts;
  return { result: { merged, conflicts, clean: conflicts.length === 0 }, invalidChildren };
}
