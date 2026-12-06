/**
 * ISS-1509 (B2): `possibleDuplicates`, the canonical ids an unattended filer
 * recorded on an issue it created beside likely duplicates (policy refuse).
 * Stored as an unknown so any value loads; this reader never throws: it keeps
 * the raw value for JSON, skips malformed elements with a count, and reports a
 * missing or deleted target instead of failing.
 */
import type { Issue } from "../models/issue.js";

/** The most ids one issue records. */
export const POSSIBLE_DUPLICATES_LIMIT = 5;

export interface PossibleDuplicateEntry {
  readonly raw: string;
  readonly target?: Issue;
  readonly state: "found" | "missing" | "deleted";
}

export interface PossibleDuplicatesView {
  readonly container: "absent" | "array" | "malformed";
  readonly entries: readonly PossibleDuplicateEntry[];
  /** Indexes of elements that are not non-empty strings. */
  readonly malformed: readonly number[];
}

export function readPossibleDuplicates(
  issue: unknown,
  issues: readonly Issue[],
): PossibleDuplicatesView {
  const raw = issue !== null && typeof issue === "object" ? (issue as Record<string, unknown>).possibleDuplicates : undefined;
  if (raw === undefined) return { container: "absent", entries: [], malformed: [] };
  if (!Array.isArray(raw)) return { container: "malformed", entries: [], malformed: [] };
  const entries: PossibleDuplicateEntry[] = [];
  const malformed: number[] = [];
  raw.forEach((element, index) => {
    if (typeof element !== "string" || element.trim().length === 0) {
      malformed.push(index);
      return;
    }
    const target = issues.find((i) => i.id === element) ?? issues.find((i) => i.displayId === element);
    if (!target) entries.push({ raw: element, state: "missing" });
    else if ((target as { deletedAt?: unknown }).deletedAt !== undefined) entries.push({ raw: element, target, state: "deleted" });
    else entries.push({ raw: element, target, state: "found" });
  });
  return { container: "array", entries, malformed };
}

/** Whether an issue lists at least one recorded id (an empty array reads as cleared). */
export function hasPossibleDuplicates(issue: unknown): boolean {
  const raw = issue !== null && typeof issue === "object" ? (issue as Record<string, unknown>).possibleDuplicates : undefined;
  return Array.isArray(raw) && raw.some((e) => typeof e === "string" && e.trim().length > 0);
}
