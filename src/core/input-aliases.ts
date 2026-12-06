/**
 * ISS-1482: applies the input alias table (src/models/input-aliases.ts) and
 * words every enum refusal the same way on the CLI and over MCP:
 *
 *     Unknown <entity> <field> "<value>": must be one of a, b, c
 *
 * An accepted alias comes back as a note (`status "wip" read as "inprogress"`):
 * JSON gains a top-level `notes` list, Markdown one `Note:` line per note.
 */
import { CliValidationError } from "../cli/helpers.js";
import { ENUM_FIELDS, FIELD_ALIASES, type AliasEntity } from "../models/input-aliases.js";

const FOLDING_ENTITIES: ReadonlySet<AliasEntity> = new Set(["ticket", "issue"]);

export interface Normalised {
  readonly value: unknown;
  readonly note?: string;
}

function fieldOf(entity: AliasEntity, field: string) {
  const spec = ENUM_FIELDS[entity][field];
  if (!spec) throw new Error(`input-aliases: no enum field ${entity}.${field}`);
  return spec;
}

/**
 * The canonical value for a supplied string, with a note when it differed.
 * Anything that is not a string, and any string the table does not know, is
 * returned unchanged for the caller's own check.
 */
export function normaliseEnum(entity: AliasEntity, field: string, raw: unknown): Normalised {
  if (typeof raw !== "string") return { value: raw };
  const spec = fieldOf(entity, field);
  // Notes and lessons take the shared refusal text only: no aliases, and no
  // case or whitespace folding (their replies carry no notes channel).
  if (spec.values.includes(raw) || !FOLDING_ENTITIES.has(entity)) return { value: raw };
  const key = raw.trim().toLowerCase();
  // Own keys only: "constructor" or "__proto__" must never read as an alias.
  const canonical = spec.values.includes(key)
    ? key
    : Object.prototype.hasOwnProperty.call(spec.aliases, key) ? spec.aliases[key] : undefined;
  if (canonical === undefined) return { value: raw };
  return { value: canonical, note: `${field} "${raw}" read as "${canonical}"` };
}

export function enumError(entity: AliasEntity, field: string, value: unknown): string {
  return `Unknown ${entity} ${field} "${String(value)}": must be one of ${fieldOf(entity, field).values.join(", ")}`;
}

/** Normalises, then refuses a value outside the field's list with the shared text. */
export function checkEnum(entity: AliasEntity, field: string, raw: unknown): Normalised {
  const out = normaliseEnum(entity, field, raw);
  if (!fieldOf(entity, field).values.includes(out.value as string)) {
    throw new CliValidationError("invalid_input", enumError(entity, field, raw));
  }
  return out;
}

export function bothFieldsMessage(entity: "ticket" | "issue"): string {
  const { alias, canonical } = FIELD_ALIASES[entity];
  return `Both ${canonical} and ${alias} were given; ${entity === "issue" ? "issues" : "tickets"} store the text in ${canonical}, so send only ${canonical}.`;
}

/**
 * Moves a supplied string alias field (issue `description`, ticket `impact`)
 * to its canonical field, with a note. Both present is refused naming both.
 * A non-string alias value is left where it is, for the caller's own check.
 */
export function applyFieldAliases<T extends Record<string, unknown>>(entity: "ticket" | "issue", args: T): { args: T; notes: string[] } {
  const { alias, canonical } = FIELD_ALIASES[entity];
  if (!Object.prototype.hasOwnProperty.call(args, alias) || typeof args[alias] !== "string") return { args, notes: [] };
  if (args[canonical] !== undefined) throw new CliValidationError("invalid_input", bothFieldsMessage(entity));
  const { [alias]: text, ...rest } = args;
  return { args: { ...rest, [canonical]: text } as T, notes: [`${alias} read as ${canonical}`] };
}

/**
 * Adds notes to a reply. JSON (an object envelope) gains them in a top-level
 * `notes` list, appended after any notes already there, with every other field
 * kept; a `notes` value that is not a list becomes the first entry, so nothing
 * is discarded. Markdown gains one `Note:` line per note. Unchanged when there
 * are none, and for JSON text that is not an object (callers pass envelopes).
 */
export function withNotes(output: string, format: string, notes: readonly string[]): string {
  if (notes.length === 0) return output;
  if (format === "json") {
    const merged = mergeNotesIntoJson(output, notes);
    return merged.kind === "merged" ? merged.text : output;
  }
  return markdownWithNotes(output, notes);
}

export function markdownWithNotes(output: string, notes: readonly string[]): string {
  return `${output}\n${notes.map((n) => `Note: ${n}`).join("\n")}`;
}

/** Merges into a JSON object, or says why not: the text is not JSON, or is JSON that is not an object. */
export function mergeNotesIntoJson(text: string, notes: readonly string[]): { kind: "merged"; text: string } | { kind: "not-json" } | { kind: "not-object" } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "not-json" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "not-object" };
  const env = parsed as Record<string, unknown>;
  const existing = env.notes === undefined ? [] : Array.isArray(env.notes) ? env.notes : [env.notes];
  return { kind: "merged", text: JSON.stringify({ ...env, notes: [...existing, ...notes] }, null, 2) };
}
