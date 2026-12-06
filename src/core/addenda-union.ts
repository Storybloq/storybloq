/**
 * ISS-1509 (B1, commit 2 part B): the advice `conflicts show` gives for a
 * field conflict on an issue's addenda. Reading only: nothing here writes.
 * The union is offered only when it loses nothing and picks nothing: every
 * id across base, ours and theirs (same-side duplicates included) must carry
 * exactly one distinct body. Otherwise every distinct body is shown and the
 * choice is left to the person resolving.
 */
import { stableKey } from "./addenda.js";
import { shellQuote } from "./project-loader.js";

/** The largest inline `--value` command printed; past it, a two-step through a file. */
export const INLINE_VALUE_LIMIT = 8000;

export type AddendaUnion =
  | { readonly kind: "union"; readonly value: unknown[] }
  | { readonly kind: "differing"; readonly ids: ReadonlyArray<{ readonly id: string; readonly bodies: unknown[] }> }
  | { readonly kind: "not-array"; readonly shapes: readonly string[] };

const shape = (v: unknown) => (v === undefined ? "absent" : Array.isArray(v) ? "array" : v === null ? "null" : typeof v);

/** The union by id of base, ours and theirs, in first-seen order, or why there is none. */
export function addendaUnion(base: unknown, ours: unknown, theirs: unknown): AddendaUnion {
  const sides = [base, ours, theirs];
  if (sides.some((s) => s !== undefined && !Array.isArray(s))) return { kind: "not-array", shapes: sides.map(shape) };
  // Group EVERY occurrence: an element with a string id is keyed by it; any
  // other element is keyed by its own canonical form, so equal ones collapse.
  const groups = new Map<string, { id?: string; bodies: Map<string, unknown> }>();
  for (const side of sides as Array<unknown[] | undefined>) {
    for (const el of side ?? []) {
      const c = stableKey(el);
      const id = el !== null && typeof el === "object" && typeof (el as { id?: unknown }).id === "string" ? (el as { id: string }).id : undefined;
      const key = id === undefined ? `body:${c}` : `id:${id}`;
      const g = groups.get(key) ?? { id, bodies: new Map<string, unknown>() };
      if (!g.bodies.has(c)) g.bodies.set(c, el);
      groups.set(key, g);
    }
  }
  const differing = [...groups.values()].filter((g) => g.bodies.size > 1)
    .map((g) => ({ id: g.id!, bodies: [...g.bodies.values()] }));
  if (differing.length > 0) return { kind: "differing", ids: differing };
  return { kind: "union", value: [...groups.values()].map((g) => [...g.bodies.values()][0]) };
}

/** JSON with every non-ASCII character escaped, so terminal sanitising never alters it. */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-￿]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** The lines `conflicts show` prints after an addenda conflict's three sides. */
export function addendaAdviceLines(displayId: string, conflict: { base?: unknown; ours?: unknown; theirs?: unknown }): string[] {
  const u = addendaUnion(conflict.base, conflict.ours, conflict.theirs);
  const id = shellQuote(displayId);
  if (u.kind === "not-array") {
    return [`A side is not an array (base ${u.shapes[0]}, ours ${u.shapes[1]}, theirs ${u.shapes[2]}); resolve with: storybloq resolve ${id} --field addenda --use ours|theirs`];
  }
  if (u.kind === "differing") {
    const out = ["Entries with one id and different bodies; choose per entry and resolve with --value or --value-file. Nothing is picked automatically."];
    for (const d of u.ids) {
      out.push(`- ${asciiJson(d.id)}:`);
      for (const b of d.bodies) out.push(`  - ${asciiJson(b)}`);
    }
    return out;
  }
  const inline = `storybloq resolve ${id} --field addenda --value ${shellQuote(asciiJson(u.value))}`;
  if (Buffer.byteLength(inline, "utf-8") <= INLINE_VALUE_LIMIT) {
    return [`Union of every entry (${u.value.length}), nothing dropped. Resolve with: ${inline}`];
  }
  return [
    `Union of every entry (${u.value.length}), nothing dropped; too long to print inline. Resolve in two steps:`,
    `storybloq conflicts show ${id} --addenda-union > addenda-union.json`,
    `storybloq resolve ${id} --field addenda --value-file addenda-union.json`,
  ];
}
