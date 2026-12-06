/**
 * ISS-1430 commit 5: status aliases. "in_progress", "in-progress" and
 * "in progress", in any case, are read as "inprogress"; nothing else is.
 * MCP normalises silently before validation; the CLI says so in a note.
 */
const ALIASES: ReadonlySet<string> = new Set(["in_progress", "in-progress", "in progress"]);

export function normalizeStatusAlias(value: unknown): unknown {
  return typeof value === "string" && ALIASES.has(value.toLowerCase()) ? "inprogress" : value;
}

/** The canonical status, and the note when an alias was read. */
export function readStatusAlias(value: string | undefined): { status: string | undefined; note?: string } {
  if (value === undefined) return { status: value };
  const canonical = normalizeStatusAlias(value) as string;
  return canonical === value ? { status: value } : { status: canonical, note: `status "${value}" read as "${canonical}"` };
}

/** JSON gains top-level `notes`; Markdown one line per note. Unchanged when there are none. */
export function withNotes(output: string, format: string, notes: readonly string[]): string {
  if (notes.length === 0) return output;
  if (format === "json") {
    try {
      const env = JSON.parse(output) as unknown;
      if (env !== null && typeof env === "object" && !Array.isArray(env)) return JSON.stringify({ ...env, notes }, null, 2);
    } catch { /* not an envelope */ }
    return output;
  }
  return `${output}\n${notes.map((n) => `Note: ${n}`).join("\n")}`;
}
