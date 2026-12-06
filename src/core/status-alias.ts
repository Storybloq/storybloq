/**
 * ISS-1430 commit 5, kept as a shim by ISS-1482 commit 2 (deleted in commit 3,
 * which moves MCP onto src/core/input-aliases.ts). The MCP schemas still use
 * normalizeStatusAlias here, with today's behaviour: "in_progress",
 * "in-progress" and "in progress", in any case, are read as "inprogress".
 */
const ALIASES: ReadonlySet<string> = new Set(["in_progress", "in-progress", "in progress"]);

export function normalizeStatusAlias(value: unknown): unknown {
  return typeof value === "string" && ALIASES.has(value.toLowerCase()) ? "inprogress" : value;
}

export { withNotes } from "./input-aliases.js";
