/**
 * ISS-1429 commit 3: `ruling create --cites` across the boards of a federation.
 *
 * Ruling T1: create NEVER writes to a node board. A node-qualified ref
 * (`health:T-002`) is validated here, read-only, and the reply then carries the
 * exact command that cites the new ruling from that item (the union write of
 * commit 2, run on the node). Only the root ruling, and its local and `.:`
 * citations, are written by create itself.
 *
 * The bare-ref rule (R3): on an orchestrator with registered nodes, a bare ref
 * that also resolves on a node is refused, listing every match qualified; a
 * bare ref is UNVERIFIABLE (refused) when any registered node cannot be read.
 * `.:<ref>` names the root's own item and reads no node.
 */
import { realpathSync } from "node:fs";
import { CliValidationError } from "../cli/helpers.js";
import { readOrchestratorConfig, resolveNodeRoot, ORCHESTRATOR_NODE_SENTINEL } from "../mcp/node-resolution.js";
import { resolveOrchestratorRoot } from "../federation/resolver.js";
import { loadProjectNoRecover } from "./project-loader.js";
import type { ProjectState } from "./project-state.js";
import { excludedRecordFor, invalidRecordMessage, unidentifiedSuffix } from "./record-diagnostics.js";
import { isIssueShapedRef, isTicketShapedRef } from "./review-coverage.js";
import { shellArg } from "./shell-arg.js";

export interface NodeCiteTarget {
  readonly node: string;
  readonly nodeRoot: string;
  readonly kind: "ticket" | "issue";
  /** The resolved canonical id: the printed commands name the record, never the typed ref. */
  readonly id: string;
  readonly displayId: string;
  /** Whether this node's own pointer resolves to this root; if not, its reads will not show the ruling. */
  readonly linked: boolean;
}

export interface CrossBoardCites {
  /** Refs create cites itself, on the root, in its own transaction. */
  readonly local: string[];
  readonly nodes: NodeCiteTarget[];
}

const QUALIFIED = /^([^:\s]+):(.+)$/;

function split(ref: string): { qualifier: string | null; ref: string } {
  const m = QUALIFIED.exec(ref.trim());
  return m ? { qualifier: m[1]!, ref: m[2]!.trim() } : { qualifier: null, ref: ref.trim() };
}

type Board = { ok: true; root: string; state: ProjectState } | { ok: false; reason: string };

function resolveOn(state: ProjectState, ref: string) {
  return isIssueShapedRef(ref) ? state.resolveIssueRef(ref) : state.resolveTicketRef(ref);
}

const kindOf = (ref: string): "ticket" | "issue" => (isIssueShapedRef(ref) ? "issue" : "ticket");

/**
 * Codex Z1: the load is lenient, so a record file that could not be read,
 * parsed or accepted is excluded rather than thrown. A board with any
 * excluded record of the ref's kind cannot prove that a bare ref is absent
 * there: this names why, or returns null when that kind loaded completely.
 */
function incompleteFor(state: ProjectState, ref: string): string | null {
  const kind = kindOf(ref);
  const excluded = kind === "issue" ? state.excludedIssues : state.excludedTickets;
  return excluded.length > 0 ? `${excluded.length} ${kind} record file(s) there could not be loaded; run storybloq validate in it` : null;
}

/**
 * Validates every cite, read-only, before anything is written. Throws a
 * CliValidationError naming the reason on any refusal; nothing is written then.
 */
export async function preflightCrossBoardCites(root: string, rootState: ProjectState, cites: readonly string[]): Promise<CrossBoardCites> {
  const parsed = cites.map((c) => ({ raw: c, ...split(c) }));
  // `.:<ref>` names this board's own item on any board; only a node name needs an orchestrator.
  const anyQualified = parsed.some((p) => p.qualifier !== null && p.qualifier !== ORCHESTRATOR_NODE_SENTINEL);
  const config = readOrchestratorConfig(root);
  const isOrchestrator = config?.type === "orchestrator";
  const nodeNames = isOrchestrator && config?.nodes && typeof config.nodes === "object" && !Array.isArray(config.nodes)
    ? Object.keys(config.nodes as Record<string, unknown>)
    : [];

  if (anyQualified && !isOrchestrator) {
    const first = parsed.find((p) => p.qualifier !== null)!;
    throw new CliValidationError("invalid_input", `Cannot cite "${first.raw}": a node-qualified ref needs an orchestrator; this board is not one, so cite its items by bare ref`);
  }
  // No nodes registered and nothing qualified: exactly today's path.
  if (nodeNames.length === 0 && !anyQualified) return { local: parsed.map((p) => (p.qualifier === ORCHESTRATOR_NODE_SENTINEL ? p.ref : p.raw)), nodes: [] };

  // Each board is read at most once, read-only and with no lock.
  const boards = new Map<string, Board>();
  const board = async (name: string): Promise<Board> => {
    const cached = boards.get(name);
    if (cached) return cached;
    let b: Board;
    const r = resolveNodeRoot(root, name, config ?? undefined);
    if (!r.ok) b = { ok: false, reason: r.error };
    else {
      try {
        b = { ok: true, root: r.root, state: (await loadProjectNoRecover(r.root)).state };
      } catch (err) {
        b = { ok: false, reason: `its board could not be read (${err instanceof Error ? err.message : String(err)})` };
      }
    }
    boards.set(name, b);
    return b;
  };

  let rootReal = root;
  try { rootReal = realpathSync(root); } catch { /* compared as given */ }

  const local: string[] = [];
  const nodes: NodeCiteTarget[] = [];
  const seen = new Set<string>();
  for (const p of parsed) {
    if (p.qualifier === ORCHESTRATOR_NODE_SENTINEL) {
      local.push(p.ref);
      continue;
    }
    if (p.qualifier === null) {
      const matches: string[] = [];
      const unreadable: string[] = [];
      // The root's state comes from create's own strict load, which refuses a board with any excluded record.
      if (resolveOn(rootState, p.ref).kind !== "missing") matches.push(`.:${p.ref}`);
      for (const name of nodeNames) {
        const b = await board(name);
        if (!b.ok) unreadable.push(`${name} (${b.reason})`);
        else if (resolveOn(b.state, p.ref).kind !== "missing") matches.push(`${name}:${p.ref}`);
        else {
          const why = incompleteFor(b.state, p.ref);
          if (why) unreadable.push(`${name} (${why})`);
        }
      }
      if (matches.length > 1 || (matches.length === 1 && !matches[0]!.startsWith(".:"))) {
        throw new CliValidationError("conflict", `Cannot cite "${p.ref}": it names an item on more than one board here; qualify it as one of ${matches.join(", ")}`);
      }
      if (unreadable.length > 0) {
        throw new CliValidationError("conflict", `Cannot cite "${p.ref}": unverifiable, because ${unreadable.join(", ")} could not be read to rule out a same-named item there; cite .:${p.ref} for the root's own item`);
      }
      local.push(p.ref);
      continue;
    }
    if (!nodeNames.includes(p.qualifier)) {
      throw new CliValidationError("not_found", `Cannot cite "${p.raw}": no node "${p.qualifier}" is registered here (registered: ${nodeNames.length > 0 ? nodeNames.join(", ") : "none"})`);
    }
    const b = await board(p.qualifier);
    if (!b.ok) throw new CliValidationError("io_error", `Cannot cite "${p.raw}": node ${p.qualifier} could not be read: ${b.reason}`);
    if (!isTicketShapedRef(p.ref) && !isIssueShapedRef(p.ref)) {
      throw new CliValidationError("invalid_input", `Cannot cite "${p.raw}": rulings are cited by tickets and issues only (T- or ISS- form, or a canonical t-/i- id)`);
    }
    const r = resolveOn(b.state, p.ref);
    if (r.kind === "missing") {
      // A loaded item always wins; only a miss consults the excluded records (Codex Z1).
      const ex = excludedRecordFor(b.state, kindOf(p.ref), p.ref);
      if (ex.matches.length > 0) {
        throw new CliValidationError("invalid_record", `Cannot cite "${p.raw}" on node ${p.qualifier}: ${invalidRecordMessage(kindOf(p.ref), p.ref, ex.matches)}`);
      }
      if (ex.unidentified.length > 0) {
        throw new CliValidationError("conflict", `Cannot cite "${p.raw}": not among node ${p.qualifier}'s loaded items, and it cannot be told apart from a record there that could not be identified${unidentifiedSuffix(ex.unidentified)}`);
      }
      throw new CliValidationError("not_found", `Cannot cite "${p.raw}": no such item on node ${p.qualifier}`);
    }
    if (r.kind === "ambiguous") {
      throw new CliValidationError("conflict", `Cannot cite "${p.raw}": ambiguous on node ${p.qualifier}, matches ${r.matches.map((m) => m.id).join(", ")}`);
    }
    const kind = kindOf(p.ref);
    const key = `${p.qualifier}:${kind}:${r.item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const pointer = resolveOrchestratorRoot(b.root);
    nodes.push({
      node: p.qualifier,
      nodeRoot: b.root,
      kind,
      id: r.item.id,
      displayId: (r.item as { displayId?: string }).displayId ?? r.item.id,
      linked: pointer.ok && pointer.root === rootReal,
    });
  }
  return { local, nodes };
}

/** The two exact forms that cite `rulingId` from one node item; each is safe to run more than once. */
export function nodeCiteCommands(t: NodeCiteTarget, rulingId: string): { mcp: string; cli: string } {
  const tool = t.kind === "issue" ? "storybloq_issue_update" : "storybloq_ticket_update";
  return {
    mcp: `${tool} ${JSON.stringify({ node: t.node, id: t.id, addCitesRuling: [rulingId] })}`,
    cli: `cd ${shellArg(t.nodeRoot)} && storybloq ${t.kind} update ${shellArg(t.id)} --add-cites-ruling ${shellArg(rulingId)}`,
  };
}
