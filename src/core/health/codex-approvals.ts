/**
 * ISS-1489: a Codex run with approval policy "never" refuses every MCP tool
 * call that needs approval, so Storybloq's write tools fail with "MCP tool
 * call requires approval, but approval policy is never". This check reads
 * the Codex config.toml at the same path setup writes (CODEX_HOME, else
 * ~/.codex) and reports, per scope (the top level and each profile whose
 * approval_policy is "never"), the reviewed write tools such a run would
 * refuse.
 *
 * Availability comes first: a storybloq server that is not registered, or is
 * registered with `enabled = false`, gets no approval advice, because
 * approving tools does not make a missing or deliberately disabled server
 * run.
 *
 * Precedence per tool, per Codex's configuration reference: the per-tool
 * `approval_mode`, then the server's `default_tools_approval_mode`, then the
 * policy. A tool excluded by `disabled_tools`, or absent from a present
 * `enabled_tools`, is not counted. Missing approvals (fixed by
 * `--approve-writes`) are told apart from explicit restrictions (setup keeps
 * them; only a deliberate manual change alters them) and from values
 * Storybloq does not recognise.
 *
 * Nothing read from the config is echoed raw: approval values are never
 * printed (tools are named with the source of their setting), and profile
 * names and the path are passed through sanitizeDisplayText.
 *
 * It never describes the running session: project-level Codex config, a
 * profile chosen at invocation and -a / -c flags are not read, and every
 * verdict says so. An unreadable or unparsable config is `error` with the
 * reason "unknown", never ok. It writes nothing.
 */
import { join } from "node:path";
import { parse } from "smol-toml";
import { CODEX_APPROVABLE_WRITE_TOOLS, CODEX_WRITE_TOOL_TRAITS } from "../codex-approval-classes.js";
import { sanitizeDisplayText } from "../display-text.js";
import { okCheck, adviseCheck, skipCheck, type HealthCheck, type HealthContext, type HealthDeps } from "./types.js";

const ID = "codex-approvals" as const;
export const CODEX_CONFIG_MAX_BYTES = 1024 * 1024;
export const NOT_CHECKED = "Not checked: project-level Codex config, a profile chosen at invocation, and -a or -c flags.";
const NAME_MAX = 64;
/** Approval values Storybloq recognises as a deliberate restriction. Anything else is unknown. */
const RESTRICTING_MODES: ReadonlySet<string> = new Set(["prompt"]);

type Table = Record<string, unknown>;
const isTable = (v: unknown): v is Table => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);

export type Source = "tool" | "server default";
export interface ScopeVerdict {
  readonly scope: string;
  readonly missing: readonly string[];
  readonly explicit: readonly { tool: string; source: Source }[];
  readonly unrecognised: readonly { tool: string; source: Source }[];
  /** Enabled tools whose effective approval mode is approve. */
  readonly approved: readonly string[];
}

export type ServerState = "absent" | "disabled" | "registered" | "malformed";

export function storybloqServerState(doc: Table): ServerState {
  const servers = doc.mcp_servers;
  if (servers === undefined) return "absent";
  if (!isTable(servers)) return "malformed";
  const server = servers.storybloq;
  if (server === undefined) return "absent";
  if (!isTable(server)) return "malformed";
  return server.enabled === false ? "disabled" : "registered";
}

function neverScopes(doc: Table): string[] {
  const scopes: string[] = [];
  if (doc.approval_policy === "never") scopes.push("top level");
  if (isTable(doc.profiles)) {
    for (const [name, profile] of Object.entries(doc.profiles)) {
      if (isTable(profile) && profile.approval_policy === "never") scopes.push(`profile ${sanitizeDisplayText(name, NAME_MAX)}`);
    }
  }
  return scopes;
}

/** Pure: the class-2 tools a never-policy run would refuse, per scope. Assumes a registered server. */
export function codexApprovalScopes(doc: Table, tools: readonly string[] = CODEX_APPROVABLE_WRITE_TOOLS): ScopeVerdict[] {
  const servers = isTable(doc.mcp_servers) ? doc.mcp_servers : {};
  const server = isTable(servers.storybloq) ? servers.storybloq : {};
  const perTool = isTable(server.tools) ? server.tools : {};
  const serverDefault = server.default_tools_approval_mode;
  const disabled = Array.isArray(server.disabled_tools) ? new Set(server.disabled_tools.map(String)) : new Set<string>();
  const enabled = Array.isArray(server.enabled_tools) ? new Set(server.enabled_tools.map(String)) : null;

  return neverScopes(doc).map((scope) => {
    const missing: string[] = [];
    const explicit: { tool: string; source: Source }[] = [];
    const unrecognised: { tool: string; source: Source }[] = [];
    const approved: string[] = [];
    for (const tool of tools) {
      if (disabled.has(tool) || (enabled !== null && !enabled.has(tool))) continue;
      const entry = perTool[tool];
      const own = isTable(entry) ? entry.approval_mode : undefined;
      const [value, source]: [unknown, Source] = own !== undefined ? [own, "tool"] : [serverDefault, "server default"];
      if (value === undefined) missing.push(tool);
      else if (value === "approve") approved.push(tool);
      else if (typeof value === "string" && RESTRICTING_MODES.has(value)) explicit.push({ tool, source });
      else unrecognised.push({ tool, source });
    }
    return { scope, missing, explicit, unrecognised, approved };
  });
}

function unknown(path: string, why: string): HealthCheck {
  return {
    id: ID,
    status: "error",
    message: `Storybloq could not read the Codex config at ${path} (${why}), so whether a Codex run will refuse Storybloq writes is unknown.`,
    advice: null,
    detail: { reason: "unknown", path },
  };
}

/** True when THIS board reserves ids by pushing git refs (team mode, git-refs allocator). Unreadable reads as false. */
function boardPushesIdRefs(ctx: HealthContext, deps: HealthDeps): boolean {
  if (ctx.ledgerRoot === null) return false;
  const read = deps.readFile(join(ctx.ledgerRoot, ".story", "config.json"), CODEX_CONFIG_MAX_BYTES);
  if (read.kind !== "ok") return false;
  try {
    const team = (JSON.parse(read.text) as { team?: { enabled?: unknown; idAllocator?: unknown } } | null)?.team;
    return team?.enabled === true && team.idAllocator === "git-refs";
  } catch {
    return false;
  }
}

/**
 * B1: the residual lines, per behaviour. A scope counts for a residual when
 * at least one ENABLED tool it approves can trigger it (partial approval
 * included): commit hooks for any approved tool that accepts `commit`, the
 * id-ref push for any approved id-creating tool, and the push only on a
 * git-refs team board. Whether the repository has hooks is not checked.
 */
export function residualLine(verdicts: readonly ScopeVerdict[], pushesIdRefs: boolean): string {
  const scopesWhere = (trait: "commit" | "createsId") =>
    verdicts.filter((v) => v.approved.some((t) => CODEX_WRITE_TOOL_TRAITS[t]?.[trait] === true)).map((v) => v.scope);
  const commit = scopesWhere("commit");
  const push = pushesIdRefs ? scopesWhere("createsId") : [];
  const lines: string[] = [];
  if (commit.length > 0) lines.push(`Pre-approved Storybloq writes in ${commit.join(", ")} run this repository's git commit hooks when a write asks to commit (whether hooks exist is not checked).`);
  if (push.length > 0) lines.push(`Pre-approved creates in ${push.join(", ")} push an id ref to the configured remote, which runs its pre-push hook (this board uses git-refs ids).`);
  return lines.join(" ");
}

const named = (list: readonly { tool: string; source: Source }[]): string =>
  `${list.slice(0, 3).map((e) => `${e.tool} (${e.source})`).join(", ")}${list.length > 3 ? ", ..." : ""}`;

export async function checkCodexApprovals(ctx: HealthContext, deps: HealthDeps): Promise<HealthCheck> {
  const rawPath = join(deps.env.CODEX_HOME ?? join(deps.homeDir, ".codex"), "config.toml");
  const path = sanitizeDisplayText(rawPath, 512);
  const read = deps.readFile(rawPath, CODEX_CONFIG_MAX_BYTES);
  if (read.kind === "absent") {
    if (ctx.client !== "codex") return skipCheck(ID, `No Codex config at ${path}, and this is not a Codex session.`, "no Codex config", { path });
    return okCheck(ID, `No Codex config at ${path}, so it sets no approval policy of never. ${NOT_CHECKED}`, { path, scopes: 0 });
  }
  if (read.kind === "indeterminate") return unknown(path, sanitizeDisplayText(read.reason, NAME_MAX));
  let doc: Table;
  try {
    doc = read.text.trim() === "" ? {} : (parse(read.text) as Table);
  } catch {
    return unknown(path, "not valid TOML");
  }

  const server = storybloqServerState(doc);
  if (server === "malformed") return unknown(path, "mcp_servers.storybloq is not a table");
  const scopes = neverScopes(doc);
  if (server !== "registered") {
    const state = server === "absent" ? "does not register the storybloq MCP server" : "registers the storybloq MCP server with enabled = false";
    const scoped = scopes.length > 0 ? ` (approval policy never in ${scopes.join(", ")})` : "";
    return skipCheck(ID, `The Codex config at ${path} ${state}${scoped}, so Codex runs have no Storybloq tools to approve. ${NOT_CHECKED}`, server === "absent" ? "storybloq not registered" : "storybloq disabled", { path, server });
  }

  const verdicts = codexApprovalScopes(doc);
  const count = (pick: (v: ScopeVerdict) => number) => Math.max(0, ...verdicts.map(pick));
  const detail = { path, scopes: verdicts.length, missing: count((v) => v.missing.length), explicit: count((v) => v.explicit.length), unrecognised: count((v) => v.unrecognised.length) };
  const refusing = verdicts.filter((v) => v.missing.length + v.explicit.length > 0);
  const residualText = residualLine(verdicts, boardPushesIdRefs(ctx, deps));
  const residual = residualText === "" ? "" : ` ${residualText}`;
  const unknownOnly = verdicts.filter((v) => v.unrecognised.length > 0);

  // B2: the result text is composed in ONE place from two independent parts,
  // (1) the approval finding below and (2) the residual lines computed from
  // the approved set, so no outcome with an available server can omit (2).
  let finding: { readonly status: "ok" | "advise" | "error"; readonly text: string };
  if (refusing.length === 0 && unknownOnly.length === 0) {
    const why = verdicts.length === 0
      ? "it sets no approval policy of never"
      : verdicts.every((v) => v.approved.length === 0)
        ? "no Storybloq write tool is enabled in any scope with approval policy never"
        : "every enabled Storybloq write tool is approved in each scope with approval policy never";
    finding = { status: "ok", text: `The Codex config at ${path} lets Storybloq writes through: ${why}.` };
  } else if (refusing.length === 0) {
    finding = {
      status: "error",
      text: `The Codex config at ${path} sets an approval value Storybloq does not recognise for ${named(unknownOnly[0]!.unrecognised)}, so whether a Codex run with approval policy never will refuse Storybloq writes is unknown.`,
    };
  } else {
    const parts = refusing.map((v) => {
      const n = v.missing.length + v.explicit.length;
      const fixes: string[] = [];
      if (v.missing.length > 0) fixes.push(`${v.missing.length} have no approval; run \`storybloq setup --client codex --approve-writes\``);
      if (v.explicit.length > 0) fixes.push(`${v.explicit.length} are set to require approval in your config (${named(v.explicit)}); setup keeps those, so change them by hand if you want unattended writes`);
      if (v.unrecognised.length > 0) fixes.push(`${v.unrecognised.length} carry a value Storybloq does not recognise (${named(v.unrecognised)})`);
      return `A Codex run using ${v.scope} will refuse Storybloq writes: approval policy is never and ${n} write tools need approval (${fixes.join("; ")}).`;
    });
    finding = { status: "advise", text: parts.join(" ") };
  }

  const text = `${finding.text}${residual} ${NOT_CHECKED}`;
  if (finding.status === "ok") return okCheck(ID, text, detail);
  if (finding.status === "advise") return adviseCheck(ID, text, detail);
  return { id: ID, status: "error", message: text, advice: null, detail: { ...detail, reason: "unknown" } };
}
