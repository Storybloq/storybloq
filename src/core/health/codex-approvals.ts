/**
 * ISS-1489: a Codex run with approval policy "never" refuses every MCP tool
 * call that needs approval, so Storybloq's write tools fail with "MCP tool
 * call requires approval, but approval policy is never". This check reads
 * the Codex config.toml at the same path setup writes (CODEX_HOME, else
 * ~/.codex) and reports, per scope (the top level and each profile whose
 * approval_policy is "never"), the reviewed write tools such a run would
 * refuse.
 *
 * Precedence per tool, per Codex's configuration reference: the per-tool
 * `approval_mode`, then the server's `default_tools_approval_mode`, then the
 * policy. A tool excluded by `disabled_tools`, or absent from a present
 * `enabled_tools`, is not counted. Missing approvals (fixed by
 * `--approve-writes`) are told apart from explicit non-approve values
 * (setup keeps them; only a deliberate manual change alters them).
 *
 * It never describes the running session: project-level Codex config, a
 * profile chosen at invocation and -a / -c flags are not read, and every
 * verdict says so. An unreadable or unparsable config is `error` with the
 * reason "unknown", never ok. It writes nothing.
 */
import { join } from "node:path";
import { parse } from "smol-toml";
import { CODEX_APPROVABLE_WRITE_TOOLS } from "../codex-approval-classes.js";
import { okCheck, adviseCheck, skipCheck, type HealthCheck, type HealthContext, type HealthDeps } from "./types.js";

const ID = "codex-approvals" as const;
export const CODEX_CONFIG_MAX_BYTES = 1024 * 1024;
export const NOT_CHECKED = "Not checked: project-level Codex config, a profile chosen at invocation, and -a or -c flags.";

type Table = Record<string, unknown>;
const isTable = (v: unknown): v is Table => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);

export interface ScopeVerdict {
  readonly scope: string;
  readonly missing: readonly string[];
  readonly explicit: readonly { tool: string; value: string }[];
}

/** Pure: the class-2 tools a never-policy run would refuse, per scope. */
export function codexApprovalScopes(doc: Table, tools: readonly string[] = CODEX_APPROVABLE_WRITE_TOOLS): ScopeVerdict[] {
  const servers = isTable(doc.mcp_servers) ? doc.mcp_servers : {};
  const server = isTable(servers.storybloq) ? servers.storybloq : {};
  const perTool = isTable(server.tools) ? server.tools : {};
  const serverDefault = server.default_tools_approval_mode;
  const disabled = Array.isArray(server.disabled_tools) ? new Set(server.disabled_tools.map(String)) : new Set<string>();
  const enabled = Array.isArray(server.enabled_tools) ? new Set(server.enabled_tools.map(String)) : null;

  const scopes: string[] = [];
  if (doc.approval_policy === "never") scopes.push("top level");
  if (isTable(doc.profiles)) {
    for (const [name, profile] of Object.entries(doc.profiles)) {
      if (isTable(profile) && profile.approval_policy === "never") scopes.push(`profile ${name}`);
    }
  }

  return scopes.map((scope) => {
    const missing: string[] = [];
    const explicit: { tool: string; value: string }[] = [];
    for (const tool of tools) {
      if (disabled.has(tool) || (enabled !== null && !enabled.has(tool))) continue;
      const entry = perTool[tool];
      const own = isTable(entry) ? entry.approval_mode : undefined;
      if (own !== undefined) {
        if (own !== "approve") explicit.push({ tool, value: String(own) });
        continue;
      }
      if (serverDefault === "approve") continue;
      if (serverDefault !== undefined) explicit.push({ tool, value: `${String(serverDefault)} (server default)` });
      else missing.push(tool);
    }
    return { scope, missing, explicit };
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

export async function checkCodexApprovals(ctx: HealthContext, deps: HealthDeps): Promise<HealthCheck> {
  const path = join(deps.env.CODEX_HOME ?? join(deps.homeDir, ".codex"), "config.toml");
  const read = deps.readFile(path, CODEX_CONFIG_MAX_BYTES);
  if (read.kind === "absent") {
    if (ctx.client !== "codex") return skipCheck(ID, `No Codex config at ${path}, and this is not a Codex session.`, "no Codex config", { path });
    return okCheck(ID, `No Codex config at ${path}, so it sets no approval policy of never. ${NOT_CHECKED}`, { path, scopes: 0 });
  }
  if (read.kind === "indeterminate") return unknown(path, read.reason);
  let doc: Table;
  try {
    doc = read.text.trim() === "" ? {} : (parse(read.text) as Table);
  } catch {
    return unknown(path, "not valid TOML");
  }

  const verdicts = codexApprovalScopes(doc);
  const refusing = verdicts.filter((v) => v.missing.length + v.explicit.length > 0);
  const detail = { path, scopes: verdicts.length, missing: Math.max(0, ...verdicts.map((v) => v.missing.length)), explicit: Math.max(0, ...verdicts.map((v) => v.explicit.length)) };
  if (refusing.length === 0) {
    const why = verdicts.length === 0 ? "it sets no approval policy of never" : "every Storybloq write tool is approved or excluded in each scope with approval policy never";
    return okCheck(ID, `The Codex config at ${path} lets Storybloq writes through: ${why}. ${NOT_CHECKED}`, detail);
  }
  const parts = refusing.map((v) => {
    const n = v.missing.length + v.explicit.length;
    const fixes: string[] = [];
    if (v.missing.length > 0) fixes.push(`${v.missing.length} have no approval; run \`storybloq setup --client codex --approve-writes\``);
    if (v.explicit.length > 0) fixes.push(`${v.explicit.length} carry an approval_mode you set (${v.explicit.slice(0, 3).map((e) => `${e.tool} = ${e.value}`).join(", ")}${v.explicit.length > 3 ? ", ..." : ""}); setup keeps those, so change them by hand to "approve" if you want unattended writes`);
    return `A Codex run using ${v.scope} will refuse Storybloq writes: approval policy is never and ${n} write tools need approval (${fixes.join("; ")}).`;
  });
  return adviseCheck(ID, `${parts.join(" ")} ${NOT_CHECKED}`, detail);
}
