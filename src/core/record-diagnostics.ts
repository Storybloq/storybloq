/**
 * ISS-1430: a ticket or issue file the loader excluded, described in a
 * bounded, sanitised shape. Nothing a record holds is echoed unless it is a
 * validated id or a member of a small safe vocabulary; raw JSON.parse, file
 * system and zod messages never appear.
 */
import { win32 } from "node:path";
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

/** The filename stem, only when it is a display or canonical id of the kind. */
export function fileIdentityOf(kind: ExcludedKind, file: string): string | undefined {
  // path.win32.basename accepts both separators; relative() gives backslashes on Windows.
  const stem = win32.basename(file).replace(/\.json$/, "");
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
  if (r.reason === "read") return `${r.file} could not be read${r.errno ? ` (${r.errno})` : ""}`;
  if (r.reason === "parse") return `${r.file} is not valid JSON`;
  const parts = [`${r.file} fails the ${r.kind} schema`];
  if (r.field) parts.push(`at ${r.field}`);
  if (r.expected) parts.push(`expected one of ${r.expected.join(", ")}`);
  if (r.received) parts.push(`received ${r.received}`);
  return parts.join(", ");
}
