/**
 * ISS-1509 (B1): addenda, the dated findings appended to an existing issue.
 * Reading only: the issue schema does not constrain `addenda`, so a value of
 * any shape is tolerated here and reported, never a reason to exclude the
 * issue. Each array element is parsed on its own; a malformed one is skipped
 * by readers and kept by every writer.
 */
import { z } from "zod";
import { canonicalJson } from "./canonical-json.js";

/** The newest entries the matcher reads per issue. */
export const ADDENDA_WINDOW = 10;
/** The entries an issue may hold; an append past it refuses, validate warns. */
export const ADDENDA_LIMIT = 50;
/** The characters of an entry's text the matcher reads. */
export const ADDENDUM_TEXT_CHARS = 1000;

function isCalendarDate(value: string): boolean {
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

export const AddendumSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isCalendarDate),
    text: z.string(),
    location: z.array(z.string()).optional(),
    createdBy: z.string().optional(),
  })
  .passthrough();

export type Addendum = z.infer<typeof AddendumSchema>;

export interface AddendaView {
  /** "array" only for a JSON array; null, a string, an object or a number is "malformed". */
  readonly container: "absent" | "array" | "malformed";
  /** Parsable elements, in array order. */
  readonly entries: readonly Addendum[];
  /** Indexes of elements that failed AddendumSchema. */
  readonly malformed: readonly number[];
  /** The array length, malformed elements included. */
  readonly total: number;
}

/** The addenda of an issue record, whatever shape the stored value has. `parsed` counts element parses. */
export function readAddenda(issue: unknown, parsed?: { addendaParsed?: number }): AddendaView {
  const raw = issue !== null && typeof issue === "object" ? (issue as Record<string, unknown>).addenda : undefined;
  if (raw === undefined) return { container: "absent", entries: [], malformed: [], total: 0 };
  if (!Array.isArray(raw)) return { container: "malformed", entries: [], malformed: [], total: 0 };
  const entries: Addendum[] = [];
  const malformed: number[] = [];
  raw.forEach((element, index) => {
    if (parsed) parsed.addendaParsed = (parsed.addendaParsed ?? 0) + 1;
    const r = AddendumSchema.safeParse(element);
    if (r.success) entries.push(r.data);
    else malformed.push(index);
  });
  return { container: "array", entries, malformed, total: raw.length };
}

/**
 * The newest ADDENDA_WINDOW parsable entries: date descending, then id
 * descending by code unit, then canonical content descending, so two
 * entries that share a date and an id are still ordered by what they hold.
 * Array position never decides, so a merge that reorders the array leaves
 * the window unchanged.
 */
export function addendaWindow(entries: readonly Addendum[]): Addendum[] {
  return addendaNewestFirst(entries).slice(0, ADDENDA_WINDOW);
}

/** Every entry in the window's order: date, id, then canonical content, all descending. */
export function addendaNewestFirst(entries: readonly Addendum[]): Addendum[] {
  const desc = (a: string, b: string) => (a === b ? 0 : a < b ? 1 : -1);
  return entries
    .map((e) => ({ e, c: canonicalJson(e) }))
    .sort((a, b) => desc(a.e.date, b.e.date) || desc(a.e.id, b.e.id) || desc(a.c, b.c))
    .map((x) => x.e);
}
