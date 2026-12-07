/**
 * T-568 S1: the two owner-facing fields and the ONE set of validators shared by
 * the write path (ticket update --owner-line, phase rename --goal-date), the
 * read path (ticket get, the owner view) and validate.
 *
 * Both fields are stored as `unknown` (the schemas are passthrough, and a
 * malformed stored value must never block a load). A stored value is
 * classified on every read: absent, ok, or unrecognized with a reason, and an
 * unrecognized value is never shown raw.
 */

/** Most UTF-8 bytes an owner line may hold. */
export const OWNER_LINE_MAX_BYTES = 200;

/**
 * Item references an owner-facing text must not carry, as an exact tested list:
 * display ids (T-, ISS-, N-, L- with digits), hash ids (t-, i-, n-, l-, a-, r-
 * with sixteen Crockford characters), UUIDs (session and task ids) and socket
 * addresses (uds: or a path ending in .sock).
 */
const REF_PATTERNS: readonly { readonly name: string; readonly re: RegExp }[] = [
  { name: "display id", re: /\b(?:T|ISS|N|L)-\d+\b/g },
  { name: "hash id", re: /\b[tinlar]-[0-9a-hjkmnp-tv-z]{16}\b/g },
  { name: "uuid", re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi },
  { name: "socket", re: /\buds:\S+|(?:^|\s)\S*\.sock\b/g },
];

/** The placeholder an item reference becomes in owner-facing output. */
export const REF_PLACEHOLDER = "[an item]";

/** The reference kinds found in `text`, by name. */
export function findRefs(text: string): string[] {
  return REF_PATTERNS.filter((p) => new RegExp(p.re.source, p.re.flags.replace("g", "")).test(text)).map((p) => p.name);
}

/** Every item reference replaced by the placeholder (leading whitespace of a socket match kept). */
export function redactRefs(text: string): string {
  return REF_PATTERNS.reduce(
    (t, p) => t.replace(p.re, (m) => (p.name === "socket" && /^\s/.test(m) ? `${m[0]}${REF_PLACEHOLDER}` : REF_PLACEHOLDER)),
    text,
  );
}

export type FieldClass<T> =
  | { readonly kind: "absent" }
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "unrecognized"; readonly reason: string };

/** Why `v` is not a valid owner line, or null. Shared by write and read. */
export function ownerLineProblem(v: unknown): string | null {
  if (typeof v !== "string") return "not text";
  if (v.trim() === "") return "empty";
  if (/[\r\n\u2028\u2029]/.test(v)) return "more than one line";
  if (Buffer.byteLength(v, "utf-8") > OWNER_LINE_MAX_BYTES) return `over ${OWNER_LINE_MAX_BYTES} bytes`;
  if (v.includes("\u2014")) return "contains an em dash";
  const refs = findRefs(v);
  if (refs.length > 0) return `contains an item reference (${refs.join(", ")})`;
  return null;
}

export function classifyOwnerLine(stored: unknown): FieldClass<string> {
  if (stored === undefined) return { kind: "absent" };
  const problem = ownerLineProblem(stored);
  return problem ? { kind: "unrecognized", reason: problem } : { kind: "ok", value: stored as string };
}

/** Why `v` is not a real calendar date YYYY-MM-DD, or null. 2027-02-29 is refused. */
export function goalDateProblem(v: unknown): string | null {
  if (typeof v !== "string") return "not text";
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return "not YYYY-MM-DD";
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return "not a calendar date";
  return null;
}

export function classifyGoalDate(stored: unknown): FieldClass<string> {
  if (stored === undefined) return { kind: "absent" };
  const problem = goalDateProblem(stored);
  return problem ? { kind: "unrecognized", reason: problem } : { kind: "ok", value: stored as string };
}

export const OWNER_FIELD_TEXT = {
  ownerLineUnreadable: "(owner line unreadable)",
  goalDateUnreadable: "goal date unreadable",
};
