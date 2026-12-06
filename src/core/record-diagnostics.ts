/**
 * ISS-1430: a ticket or issue file the loader excluded, described in a
 * bounded, sanitised shape. Nothing a record holds is echoed unless it is a
 * validated id or a member of a small safe vocabulary; raw JSON.parse, file
 * system and zod messages never appear.
 */
import type { ZodIssue } from "zod";
import {
  ISSUE_CANONICAL_ID_REGEX,
  ISSUE_ID_REGEX,
  TICKET_CANONICAL_ID_REGEX,
  TICKET_ID_REGEX,
} from "../models/types.js";

export type ExcludedKind = "ticket" | "issue";

export interface ExcludedRecord {
  readonly kind: ExcludedKind;
  /** Board-relative, e.g. ".story/tickets/T-003.json"; never absolute. */
  readonly file: string;
  readonly reason: "read" | "parse" | "schema";
  readonly id?: string;
  readonly displayId?: string;
  readonly fileIdentity?: string;
  readonly field?: string;
  readonly expected?: readonly string[];
  readonly received?: string;
  /** Read failures only: the errno code, such as EACCES. */
  readonly errno?: string;
}

const STATUS_ALIASES = ["in_progress", "in-progress", "in progress"];
const SAFE_LITERALS = new Set(["", "true", "false", "null"]);
const FIELD_SEGMENT = /^[A-Za-z0-9_]{1,64}$/;
const MAX_FIELD_SEGMENTS = 5;

function displayRegex(kind: ExcludedKind): RegExp {
  return kind === "ticket" ? TICKET_ID_REGEX : ISSUE_ID_REGEX;
}

function canonicalRegex(kind: ExcludedKind): RegExp {
  return kind === "ticket" ? TICKET_CANONICAL_ID_REGEX : ISSUE_CANONICAL_ID_REGEX;
}

/**
 * The stem of a directory entry's own filename (as readdir returned it, never
 * a path), only when it is a display or canonical id of the kind.
 */
export function fileIdentityOf(kind: ExcludedKind, entryName: string): string | undefined {
  const stem = entryName.replace(/\.json$/, "");
  return displayRegex(kind).test(stem) || canonicalRegex(kind).test(stem) ? stem : undefined;
}

/** The validated id and displayId a refused record exposes, if any. */
export function identityOf(kind: ExcludedKind, parsed: unknown): { id?: string; displayId?: string } {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const raw = parsed as Record<string, unknown>;
  const out: { id?: string; displayId?: string } = {};
  if (typeof raw.id === "string" && (displayRegex(kind).test(raw.id) || canonicalRegex(kind).test(raw.id))) out.id = raw.id;
  if (typeof raw.displayId === "string" && displayRegex(kind).test(raw.displayId)) out.displayId = raw.displayId;
  return out;
}

/** A zod path, bounded: safe segments kept, any other shown as <key>, at most five. */
export function boundedField(path: readonly (string | number)[]): string {
  return path
    .slice(0, MAX_FIELD_SEGMENTS)
    .map((s) => (typeof s === "number" ? String(s) : FIELD_SEGMENT.test(s) ? s : "<key>"))
    .join(".");
}

/** The received value: verbatim only inside the safe vocabulary, otherwise its type. */
export function receivedSummary(value: unknown, expected: readonly string[] = []): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return String(value);
  if (typeof value === "string") {
    if (expected.includes(value) || SAFE_LITERALS.has(value) || STATUS_ALIASES.includes(value.toLowerCase())) return value;
    return `string (${value.length} chars)`;
  }
  if (Array.isArray(value)) return `array (${value.length})`;
  if (typeof value === "number") return "number";
  return typeof value === "object" ? "object" : typeof value;
}

function valueAt(parsed: unknown, path: readonly (string | number)[]): unknown {
  let cur: unknown = parsed;
  for (const seg of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string | number, unknown>)[seg];
  }
  return cur;
}

/** The first schema issue, described only by field, expected values and the received policy. */
export function schemaDetail(parsed: unknown, issues: readonly ZodIssue[]): Pick<ExcludedRecord, "field" | "expected" | "received"> {
  const issue = issues[0];
  if (!issue) return {};
  const expected = issue.code === "invalid_enum_value" ? issue.options.map(String) : undefined;
  const value = valueAt(parsed, issue.path);
  return {
    field: boundedField(issue.path),
    ...(expected ? { expected } : {}),
    received: value === undefined ? "missing" : receivedSummary(value, expected),
  };
}

/** The errno code of a read failure, only when it looks like one. */
export function errnoOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z]{2,16}$/.test(code) ? code : undefined;
}

/** One sanitised sentence for an excluded record; LoadWarning messages and refusals use it. */
export function describeExcluded(r: ExcludedRecord): string {
  return `${r.file} ${excludedReason(r)}`;
}

/** The sanitised reason alone, without the file: "is not valid JSON", "fails the ticket schema, at ...". */
export function excludedReason(r: ExcludedRecord): string {
  if (r.reason === "read") return `could not be read${r.errno ? ` (${r.errno})` : ""}`;
  if (r.reason === "parse") return "is not valid JSON";
  const parts = [`fails the ${r.kind} schema`];
  if (r.field) parts.push(`at ${r.field}`);
  if (r.expected) parts.push(`expected one of ${r.expected.join(", ")}`);
  if (r.received) parts.push(`received ${r.received}`);
  return parts.join(", ");
}

/** The shape excludedRecordFor reads; ProjectState satisfies it. */
export interface ExcludedSource {
  readonly excludedTickets: readonly ExcludedRecord[];
  readonly excludedIssues: readonly ExcludedRecord[];
}

interface ExcludedIndex {
  readonly byKey: ReadonlyMap<string, readonly ExcludedRecord[]>;
  readonly unidentified: readonly ExcludedRecord[];
}

const indexes = new WeakMap<ExcludedSource, Record<ExcludedKind, ExcludedIndex>>();

function buildIndex(records: readonly ExcludedRecord[]): ExcludedIndex {
  const byKey = new Map<string, ExcludedRecord[]>();
  const unidentified: ExcludedRecord[] = [];
  for (const r of records) {
    const keys = [...new Set([r.displayId, r.id, r.fileIdentity].filter((k): k is string => k !== undefined))];
    if (keys.length === 0) unidentified.push(r);
    for (const k of keys) {
      const list = byKey.get(k);
      if (list) list.push(r);
      else byKey.set(k, [r]);
    }
  }
  return { byKey, unidentified };
}

/**
 * ISS-1430: the excluded records a ref names, by displayId, id or filename
 * identity, and the excluded records with no recoverable identity. The
 * index is built once per state, on first use. Callers consult it only
 * after the loaded records missed, so a loaded record always wins.
 */
export function excludedRecordFor(state: ExcludedSource, kind: ExcludedKind, ref: string): { matches: readonly ExcludedRecord[]; unidentified: readonly ExcludedRecord[] } {
  let idx = indexes.get(state);
  if (!idx) {
    idx = { ticket: buildIndex(state.excludedTickets), issue: buildIndex(state.excludedIssues) };
    indexes.set(state, idx);
  }
  const k = idx[kind];
  return { matches: k.byKey.get(ref) ?? [], unidentified: k.unidentified };
}

/** ISS-1430 (A1): replies name at most this many files, then a count of the rest. */
export const EXCLUDED_SAMPLE = 3;
/** ISS-1430 (A1): the listed part of a reply never exceeds this many characters. */
export const EXCLUDED_DETAIL_CHARS = 1200;

/** A bounded list: the first EXCLUDED_SAMPLE items, "and N more", cut at EXCLUDED_DETAIL_CHARS. */
export function boundedList(items: readonly string[], separator: string): string {
  const shown = items.slice(0, EXCLUDED_SAMPLE).join(separator);
  const more = items.length > EXCLUDED_SAMPLE ? `${separator}and ${items.length - EXCLUDED_SAMPLE} more` : "";
  const text = shown + more;
  if (text.length <= EXCLUDED_DETAIL_CHARS) return text;
  let cut = EXCLUDED_DETAIL_CHARS - 3;
  // Never split a surrogate pair: back up when the cut would keep only its high half.
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut--;
  return `${text.slice(0, cut)}...`;
}

/** The message for a ref that names excluded records. */
export function invalidRecordMessage(kind: ExcludedKind, ref: string, matches: readonly ExcludedRecord[]): string {
  const noun = kind === "ticket" ? "Ticket" : "Issue";
  const count = matches.length > 1 ? `${matches.length} files claim it: ` : "";
  return `${noun} ${ref} exists but could not be loaded: ${count}${boundedList(matches.map(describeExcluded), "; ")}; run storybloq validate`;
}

/** The suffix a not_found message gains when unidentifiable excluded files exist. */
export function unidentifiedSuffix(unidentified: readonly ExcludedRecord[]): string {
  if (unidentified.length === 0) return "";
  return `. ${unidentified.length} record file(s) on this board could not be identified: ${boundedList(unidentified.map((r) => r.file), ", ")}; run storybloq validate`;
}

/**
 * ISS-1430 commit 3: a list reply's report of excluded records, present only
 * when there are any. JSON gains top-level `diagnostics` (at most
 * EXCLUDED_SAMPLE records) and `diagnosticsTotal`; Markdown gains one line.
 * Neither changes `data` or any other key.
 */
export function withListDiagnostics(output: string, format: "json" | "md", kind: ExcludedKind, records: readonly ExcludedRecord[]): string {
  if (records.length === 0) return output;
  if (format === "json") {
    try {
      const env = JSON.parse(output) as unknown;
      if (env !== null && typeof env === "object" && !Array.isArray(env)) {
        return JSON.stringify({ ...env, diagnostics: records.slice(0, EXCLUDED_SAMPLE), diagnosticsTotal: records.length }, null, 2);
      }
    } catch { /* not an envelope: leave it */ }
    return output;
  }
  return `${output}\n\n${excludedLine(kind, records)}`;
}

/** One Markdown line naming the excluded files of a kind, bounded. */
export function excludedLine(kind: ExcludedKind, records: readonly ExcludedRecord[]): string {
  return `Excluded ${kind} files (${records.length}): ${boundedList(records.map((r) => r.file), ", ")}; run storybloq validate`;
}

/** The status count, only when something was excluded. */
export function excludedCounts(state: ExcludedSource): { tickets: number; issues: number } | undefined {
  // A counts-only partial state (ISS-1112 S4) may carry neither list.
  const tickets = state.excludedTickets?.length ?? 0;
  const issues = state.excludedIssues?.length ?? 0;
  return tickets + issues > 0 ? { tickets, issues } : undefined;
}

/**
 * ISS-1430 commit 6: the strict-mode refusal. A ticket or issue file the
 * load excluded keeps the "Strict mode: <file>: " prefix, then the sanitised
 * reason (the file named once) and the guidance; any other integrity
 * warning keeps today's form.
 */
export function strictCorruptMessage(warning: { file: string; message: string }, state: ExcludedSource): string {
  const record = [...(state.excludedTickets ?? []), ...(state.excludedIssues ?? [])].find((r) => r.file === warning.file);
  // The "Strict mode: <file>: " prefix is kept: Mac parity rows match on it.
  if (record) return `Strict mode: ${record.file}: ${excludedReason(record).replace(/^is /, "")}; run storybloq validate`;
  return `Strict mode: ${warning.file}: ${warning.message}`;
}
