/**
 * ISS-1489 (H4): the Codex config.toml approval editor. It parses before it
 * edits, edits only plain `[mcp_servers.storybloq.tools.<name>]` tables as
 * text (so comments and layout survive), and validates the candidate by
 * parsing it and comparing it with the original plus exactly the intended
 * change before anything is written. Every representation it does not edit
 * exactly (a quoted or dotted key, an inline table, header text inside a
 * string, malformed input) is a refusal naming the line, never a write.
 *
 * It never overwrites an existing `approval_mode`, whatever its value: the
 * user's setting wins and is reported as kept. Revoke only ever removes.
 */
import { parse, TomlError } from "smol-toml";

export type ApprovalEditMode = "approve" | "revoke";

export type ApprovalEditResult =
  | {
      readonly ok: true;
      readonly next: string;
      readonly changed: boolean;
      /** Tools whose existing approval_mode was left as the user set it. */
      readonly kept: readonly { tool: string; value: string }[];
      /** Revoke only: the server default still approves, so these stay effectively approved. */
      readonly stillApprovedByDefault: readonly string[];
    }
  | { readonly ok: false; readonly line: number | null; readonly message: string };

type Table = Record<string, unknown>;
const isTable = (v: unknown): v is Table => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);

function headerOf(tool: string): string {
  return `[mcp_servers.storybloq.tools.${tool}]`;
}

/** Splits into lines that keep their newline, as the textual editor sees them. */
function linesOf(raw: string): string[] {
  return (raw.match(/[^\n]*(?:\n|$)/g) ?? []).filter((l) => l.length > 0);
}

/** The exact plain-header block of a table, by text: [start, end) offsets. */
function findBlock(raw: string, header: string): { start: number; end: number } | null {
  let offset = 0;
  let start: number | null = null;
  for (const line of linesOf(raw)) {
    const candidate = (line.trim().split("#", 1)[0] ?? "").trim();
    if (candidate.startsWith("[") && candidate.endsWith("]")) {
      if (start !== null) return { start, end: offset };
      if (candidate === header) start = offset;
    }
    offset += line.length;
  }
  return start === null ? null : { start, end: raw.length };
}

function lineAt(raw: string, offset: number): number {
  return raw.slice(0, offset).split("\n").length;
}

/** First line mentioning the tool (or, failing that, storybloq tools), for a refusal message. */
function lineMentioning(raw: string, tool: string): number | null {
  const lines = raw.split("\n");
  const exact = lines.findIndex((l) => l.includes(tool));
  if (exact >= 0) return exact + 1;
  const any = lines.findIndex((l) => /storybloq/.test(l) && /tools/.test(l));
  return any >= 0 ? any + 1 : null;
}

function prune(value: unknown): unknown {
  if (!isTable(value)) return value;
  const out: Table = {};
  for (const [k, v] of Object.entries(value)) {
    const p = prune(v);
    if (isTable(p) && Object.keys(p).length === 0) continue;
    out[k] = p;
  }
  return out;
}

function canonical(value: unknown): string {
  return JSON.stringify(prune(value), (_k, v) => (isTable(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));
}

function parseOrRefuse(raw: string, what: string): { ok: true; doc: Table } | { ok: false; line: number | null; message: string } {
  if (raw.trim() === "") return { ok: true, doc: {} };
  try {
    return { ok: true, doc: parse(raw) as Table };
  } catch (err) {
    const line = err instanceof TomlError ? err.line : null;
    return { ok: false, line, message: `${what} is not valid TOML${line ? ` (line ${line})` : ""}; nothing was changed` };
  }
}

function toolsTable(doc: Table): Table | undefined {
  const servers = doc.mcp_servers;
  if (!isTable(servers) || !isTable(servers.storybloq)) return undefined;
  const tools = servers.storybloq.tools;
  return isTable(tools) ? tools : undefined;
}

export function serverDefaultApproval(doc: Table): unknown {
  const servers = doc.mcp_servers;
  return isTable(servers) && isTable(servers.storybloq) ? servers.storybloq.default_tools_approval_mode : undefined;
}

function manualEdit(tool: string, value: string): string {
  return `${headerOf(tool)} with approval_mode = "${value}"`;
}

/**
 * Plans the edit of `raw` for `tools`. Pure: the caller writes `next` only
 * when the result is ok and changed.
 */
export function planApprovalEdit(raw: string, tools: readonly string[], mode: ApprovalEditMode): ApprovalEditResult {
  const original = parseOrRefuse(raw, "config.toml");
  if (!original.ok) return original;
  const doc = original.doc;
  const parsedTools = toolsTable(doc) ?? {};
  const expected = structuredClone(doc) as Table;
  const setExpected = (tool: string, value: string | undefined, dropTable: boolean) => {
    const servers = (expected.mcp_servers ??= {}) as Table;
    const sb = (servers.storybloq ??= {}) as Table;
    const t = (sb.tools ??= {}) as Table;
    if (dropTable) { delete t[tool]; return; }
    const entry = (t[tool] ??= {}) as Table;
    if (value === undefined) delete entry.approval_mode;
    else entry.approval_mode = value;
  };

  let next = raw;
  const kept: { tool: string; value: string }[] = [];
  const additions: string[] = [];
  const stillApprovedByDefault: string[] = [];

  for (const tool of tools) {
    const parsedEntry = parsedTools[tool];
    const block = findBlock(next, headerOf(tool));
    const parsedHas = parsedEntry !== undefined;
    if (parsedHas !== (block !== null) || (parsedHas && !isTable(parsedEntry))) {
      const line = block ? lineAt(next, block.start) : lineMentioning(raw, tool);
      return {
        ok: false,
        line,
        message: `${tool} is written in a form Storybloq does not edit (a quoted or dotted key, an inline table, or text inside a string)${line ? ` at line ${line}` : ""}; nothing was changed. Edit it by hand: ${manualEdit(tool, mode === "approve" ? "approve" : "prompt")}.`,
      };
    }
    const current = parsedHas ? (parsedEntry as Table).approval_mode : undefined;

    if (mode === "approve") {
      if (current !== undefined) {
        if (current !== "approve") kept.push({ tool, value: String(current) });
        continue;
      }
      setExpected(tool, "approve", false);
      if (block) {
        const body = next.slice(block.start, block.end);
        const firstNl = body.indexOf("\n");
        const insertAt = block.start + (firstNl === -1 ? body.length : firstNl + 1);
        const prefix = firstNl === -1 ? "\n" : "";
        next = `${next.slice(0, insertAt)}${prefix}approval_mode = "approve"\n${next.slice(insertAt)}`;
      } else {
        additions.push(`${headerOf(tool)}\napproval_mode = "approve"\n`);
      }
      continue;
    }

    // revoke: remove only an exact "approve".
    if (current !== "approve") {
      if (current !== undefined) kept.push({ tool, value: String(current) });
      else if (serverDefaultApproval(doc) === "approve") stillApprovedByDefault.push(tool);
      continue;
    }
    const body = next.slice(block!.start, block!.end);
    const bodyLines = linesOf(body);
    const approvalRe = /^(\s*)approval_mode\s*=\s*"approve"\s*(#.*)?(\n?)$/;
    const approvalIdx = bodyLines.findIndex((l, i) => i > 0 && approvalRe.test(l));
    if (approvalIdx < 0) {
      const line = lineAt(next, block!.start);
      return { ok: false, line, message: `${tool}'s approval_mode at line ${line} is not on its own plain line; nothing was changed. Remove it by hand.` };
    }
    // A2: comments are the user's. A header comment or any comment line keeps
    // the table; an inline comment on the removed line stays as its own line.
    const [, indent = "", inlineComment, nl = ""] = bodyLines[approvalIdx]!.match(approvalRe)!;
    const headerCommented = bodyLines[0]!.includes("#");
    const rest = bodyLines.filter((_, i) => i !== 0 && i !== approvalIdx);
    const onlyOurs = !headerCommented && inlineComment === undefined && rest.every((l) => l.trim() === "");
    const keptLines = bodyLines.map((l, i) => (i === approvalIdx ? (inlineComment === undefined ? "" : `${indent}${inlineComment}${nl}`) : l));
    const replacement = onlyOurs ? "" : keptLines.join("");
    next = next.slice(0, block!.start) + replacement + next.slice(block!.end);
    setExpected(tool, undefined, onlyOurs);
    if (serverDefaultApproval(doc) === "approve") stillApprovedByDefault.push(tool);
  }

  if (additions.length > 0) {
    if (next.length > 0 && !next.endsWith("\n")) next += "\n";
    if (next.length > 0 && !next.endsWith("\n\n")) next += "\n";
    next += additions.join("\n");
  }

  if (next === raw) return { ok: true, next, changed: false, kept, stillApprovedByDefault };
  const candidate = parseOrRefuse(next, "The edited config.toml");
  if (!candidate.ok) return { ok: false, line: candidate.line, message: `${candidate.message}. Storybloq refused its own edit; edit the approvals by hand.` };
  if (canonical(candidate.doc) !== canonical(expected)) {
    return { ok: false, line: null, message: "Storybloq's edit of config.toml would change more than the intended approvals, so nothing was changed. Edit the approvals by hand." };
  }
  return { ok: true, next, changed: true, kept, stillApprovedByDefault };
}
