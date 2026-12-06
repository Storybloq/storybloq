/**
 * ISS-1482: the input alias table over MCP.
 *
 * A wrapper around the SDK's own tools/call handler (installed through the same
 * method wrap as the tools/list trim in lean-schemas.ts) reads aliases BEFORE the
 * SDK validates the arguments, so the advertised schemas stay exactly as they
 * are and every handler, guard and dedupe check sees canonical values only.
 *
 * It acts on a call only when the tool is one of the table's tools AND is
 * registered and enabled on this server at call time (a degraded server before
 * storybloq_init passes the call through to the SDK's unknown-tool result), and
 * only when `arguments` is a plain object. Within that, it touches a field only
 * when the key is present with a string value; everything else is left for the
 * SDK to type-check with its own text. `node` is never read or changed.
 *
 * An accepted alias comes back as a note in the result: merged into a JSON
 * object reply's `notes`, as a separate text item beside JSON that is not an
 * object, or as `Note:` lines after Markdown. A string outside a field's list is
 * refused with the shared text, in the handler-error format.
 */
import type { AliasEntity } from "../models/input-aliases.js";
import { ENUM_FIELDS } from "../models/input-aliases.js";
import { bothFieldsMessage, enumError, markdownWithNotes, mergeNotesIntoJson, normaliseEnum } from "../core/input-aliases.js";
import { FIELD_ALIASES } from "../models/input-aliases.js";

interface ToolSpec {
  readonly entity: AliasEntity;
  readonly fields: readonly string[];
  readonly fieldAlias?: boolean;
}

/** The table's tools: each one's enum fields, and whether it takes the field alias. */
export const ALIAS_TOOLS: Readonly<Record<string, ToolSpec>> = {
  storybloq_ticket_list: { entity: "ticket", fields: ["status", "type"] },
  storybloq_ticket_create: { entity: "ticket", fields: ["type"], fieldAlias: true },
  storybloq_ticket_update: { entity: "ticket", fields: ["status", "type"], fieldAlias: true },
  storybloq_issue_list: { entity: "issue", fields: ["status", "severity"] },
  storybloq_issue_create: { entity: "issue", fields: ["severity"], fieldAlias: true },
  storybloq_issue_update: { entity: "issue", fields: ["status", "severity"], fieldAlias: true },
  storybloq_note_list: { entity: "note", fields: ["status"] },
  storybloq_note_update: { entity: "note", fields: ["status"] },
  storybloq_lesson_list: { entity: "lesson", fields: ["status", "source"] },
  storybloq_lesson_create: { entity: "lesson", fields: ["source"] },
  storybloq_lesson_update: { entity: "lesson", fields: ["status"] },
};

type Args = Record<string, unknown>;
type Outcome = { kind: "pass" } | { kind: "rewrite"; args: Args; notes: string[] } | { kind: "refuse"; text: string };

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

function isPlainObject(v: unknown): v is Args {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function refusal(message: string, format: unknown): string {
  if (format === "json") return JSON.stringify({ version: 1, error: { code: "invalid_input", message } }, null, 2);
  return `[invalid_input] ${message}`;
}

/** Reads one call's arguments against the table. Exported for rows. */
export function readCallArguments(toolName: string, args: unknown): Outcome {
  const spec = own(ALIAS_TOOLS, toolName) ? ALIAS_TOOLS[toolName] : undefined;
  if (!spec || !isPlainObject(args)) return { kind: "pass" };
  let next: Args = args;
  const notes: string[] = [];
  if (spec.fieldAlias && (spec.entity === "ticket" || spec.entity === "issue")) {
    const { alias, canonical } = FIELD_ALIASES[spec.entity];
    if (own(next, alias) && typeof next[alias] === "string") {
      if (next[canonical] !== undefined) return { kind: "refuse", text: refusal(bothFieldsMessage(spec.entity), next.format) };
      const { [alias]: text, ...rest } = next;
      next = { ...rest, [canonical]: text };
      notes.push(`${alias} read as ${canonical}`);
    }
  }
  for (const field of spec.fields) {
    if (!own(next, field) || typeof next[field] !== "string") continue;
    const raw = next[field] as string;
    const read = normaliseEnum(spec.entity, field, raw);
    if (!(ENUM_FIELDS[spec.entity][field]?.values ?? []).includes(read.value as string)) {
      return { kind: "refuse", text: refusal(enumError(spec.entity, field, raw), next.format) };
    }
    if (read.note) {
      next = { ...next, [field]: read.value };
      notes.push(read.note);
    }
  }
  return next === args ? { kind: "pass" } : { kind: "rewrite", args: next, notes };
}

interface TextItem { type: "text"; text: string }

/** Adds notes to a successful result by its own shape (exported for rows). */
export function attachNotes(result: unknown, notes: readonly string[]): unknown {
  if (notes.length === 0 || !result || typeof result !== "object") return result;
  const r = result as { content?: unknown; isError?: unknown };
  if (r.isError === true || !Array.isArray(r.content)) return result;
  const content = [...r.content] as unknown[];
  let last = -1;
  for (let i = content.length - 1; i >= 0; i--) {
    const item = content[i] as Partial<TextItem> | null;
    if (item && item.type === "text" && typeof item.text === "string") { last = i; break; }
  }
  const noteLines = notes.map((n) => `Note: ${n}`).join("\n");
  if (last < 0) {
    content.push({ type: "text", text: noteLines });
    return { ...r, content };
  }
  const item = content[last] as TextItem;
  const merged = mergeNotesIntoJson(item.text, notes);
  if (merged.kind === "merged") content[last] = { ...item, text: merged.text };
  else if (merged.kind === "not-object") content.splice(last + 1, 0, { type: "text", text: noteLines });
  else content[last] = { ...item, text: markdownWithNotes(item.text, notes) };
  return { ...r, content };
}

interface Registry { _registeredTools?: Record<string, { enabled?: boolean } | undefined> }

/**
 * Decorates the SDK's tools/call handler. `server` is the McpServer whose
 * registry decides, at call time, whether a tool is registered and enabled.
 */
export function aliasCallHandler(
  server: unknown,
  handler: (req: unknown, extra: unknown) => unknown,
): (req: unknown, extra: unknown) => Promise<unknown> {
  return async (req, extra) => {
    const params = (req as { params?: { name?: unknown; arguments?: unknown } } | null)?.params;
    const name = params?.name;
    if (typeof name !== "string") return handler(req, extra);
    const registry = (server as Registry)._registeredTools;
    if (!registry || !own(registry, name) || registry[name]?.enabled !== true) return handler(req, extra);
    const outcome = readCallArguments(name, params?.arguments);
    if (outcome.kind === "pass") return handler(req, extra);
    if (outcome.kind === "refuse") return { content: [{ type: "text", text: outcome.text }], isError: true };
    const result = await handler({ ...(req as object), params: { ...params, arguments: outcome.args } }, extra);
    return attachNotes(result, outcome.notes);
  };
}
