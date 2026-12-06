/**
 * T-567 (F3): ruling_current, what binds now.
 *
 * Built from the verified citation-resolution contexts (local, and the root
 * board through the recorded orchestrator pointer), never from a fresh walk
 * of its own: a ruling is a head only when `resolveCitation` says its chain
 * ends at it and it has not ended. Every uncertainty (an incomplete scan, an
 * uncertain successor, a branch, a cycle, a cross-board claim, an unreadable
 * root) is reported as a diagnostic, and every ruling downstream of it is
 * kept out of the heads: an uncertain chain is never listed as current.
 */
import { resolveCitation, type CitationResolution, type CitationResolutionContext } from "./ruling.js";
import { isEffectivelyAccepted } from "./ruling-lifecycle.js";
import type { Ruling } from "../models/ruling.js";

export type CurrentOrigin = "local" | "root";

export interface CurrentHead {
  readonly id: string;
  readonly origin: CurrentOrigin;
  readonly text: string;
  readonly date: string;
  readonly createdAt: string | null;
  readonly scopeTags: readonly string[];
  /** Oldest first, ending at this head: the rulings it replaced. */
  readonly chain: readonly string[];
  readonly extends: readonly string[];
  readonly extendedBy: readonly string[];
}

export type CurrentDiagnosticKind =
  | "incomplete-scan"
  | "uncertain-successor"
  | "branch"
  | "cycle"
  | "cross-board"
  | "root-not-configured"
  | "root-unreadable";

export interface CurrentDiagnostic {
  readonly kind: CurrentDiagnosticKind;
  readonly origin: CurrentOrigin;
  readonly ids: readonly string[];
  readonly detail: string;
}

export interface CurrentGroup {
  readonly tag: string;
  readonly heads: readonly CurrentHead[];
}

export interface RulingCurrent {
  readonly opDate: string;
  readonly scope: string | null;
  readonly root: "none" | "board" | "unreadable";
  readonly groups: readonly CurrentGroup[];
  readonly diagnostics: readonly CurrentDiagnostic[];
}

export const UNTAGGED = "(untagged)";

function scanIncomplete(ctx: CitationResolutionContext): boolean {
  return ctx.scanCompleteness !== "complete" || ctx.unavailableIds.size > 0 || ctx.hasUnrecoverableEntries;
}

/** Every ruling reachable forward from `start` through recorded successors, bounded by a visited set. */
function descendants(ctx: CitationResolutionContext, start: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...start];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of ctx.index.successorsByTarget.get(id) ?? []) queue.push(next);
    for (const next of ctx.index.uncertainSuccessorsByTarget.get(id) ?? []) queue.push(next);
  }
  return seen;
}

/** The rulings a head replaced, oldest first, walking `supersedes` back with a visited set. */
/**
 * The supersedes chain ending at a head, oldest first. Memoised per board
 * (Codex minor m2): each id's chain is computed once, so heads that share
 * ancestors never walk a long chain twice. A walk that meets an id already
 * on its own path stops there, as before.
 */
function ancestryOf(ctx: CitationResolutionContext): (head: string) => string[] {
  const memo = new Map<string, readonly string[]>();
  return (head) => {
    const path: string[] = [];
    const seen = new Set<string>();
    let base: readonly string[] = [];
    let cur: string | null = head;
    while (cur !== null && !seen.has(cur)) {
      const known = memo.get(cur);
      if (known !== undefined && !known.some((id) => seen.has(id))) {
        base = known;
        break;
      }
      seen.add(cur);
      path.push(cur);
      cur = ctx.rulingsById.get(cur)?.supersedes ?? null;
    }
    let chain: readonly string[] = base;
    for (let i = path.length - 1; i >= 0; i--) {
      chain = [...chain, path[i]!];
      memo.set(path[i]!, chain);
    }
    return [...chain];
  };
}

/** Which rulings extend each id, built once per board (Codex minor m2). */
function extendedByIndex(ctx: CitationResolutionContext): ReadonlyMap<string, string[]> {
  const index = new Map<string, string[]>();
  for (const r of ctx.rulingsById.values()) {
    for (const target of new Set(r.extends ?? [])) {
      const list = index.get(target);
      if (list) list.push(r.id);
      else index.set(target, [r.id]);
    }
  }
  for (const list of index.values()) list.sort();
  return index;
}

function sorted(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort();
}

/**
 * One board's heads and diagnostics. `resolve` is how a ruling on this board
 * is resolved: the local context directly, and a root ruling through the
 * local context too, so its upward leg (and its cross-board check against
 * the local index) is the same one every citation uses.
 */
function boardCurrent(
  ctx: CitationResolutionContext,
  origin: CurrentOrigin,
  resolve: (id: string) => CitationResolution,
  diagnostics: CurrentDiagnostic[],
): CurrentHead[] {
  if (scanIncomplete(ctx)) {
    const ids = sorted(ctx.unavailableIds);
    diagnostics.push({
      kind: "incomplete-scan",
      origin,
      ids,
      detail: `the ruling ledger cannot be read whole${ids.length > 0 ? ` (unreadable: ${ids.join(", ")})` : ""}; no ruling on it is listed as current`,
    });
    return [];
  }
  const candidates: string[] = [];
  const tainted = new Set<string>();
  const taint = (kind: CurrentDiagnosticKind, ids: readonly string[], from: readonly string[], detail: string): void => {
    diagnostics.push({ kind, origin, ids: sorted(ids), detail });
    for (const id of descendants(ctx, from)) tainted.add(id);
  };
  for (const r of [...ctx.rulingsById.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const lc = ctx.lifecycleById.get(r.id);
    if (lc === undefined || !isEffectivelyAccepted(lc)) continue;
    const res = resolve(r.id);
    switch (res.status) {
      case "resolved":
        if (!res.stale && res.current.id === r.id) candidates.push(r.id);
        break;
      case "ended":
        break;
      case "branch": {
        const at = res.chain[res.chain.length - 1]!;
        taint("branch", [at, ...res.competingSuccessors], [at], `${at} has more than one successor (${res.competingSuccessors.join(", ")})`);
        break;
      }
      case "cycle":
        taint("cycle", res.chain, res.chain, `the supersedes chain loops: ${res.chain.join(" -> ")}`);
        break;
      case "indeterminate":
        if (res.reason === "unverifiable-successor") {
          taint("uncertain-successor", [r.id, ...(res.ids ?? [])], [r.id], `a successor claim on ${r.id}'s chain cannot be verified (${(res.ids ?? []).join(", ")})`);
        } else if (res.reason === "cross-board-supersession") {
          taint("cross-board", [r.id], [r.id], `${r.id} is superseded across boards; neither board alone settles it`);
        } else if (res.reason === "unreadable-orchestrator") {
          tainted.add(r.id);
        } else {
          taint("incomplete-scan", [r.id], [r.id], `${r.id}'s chain cannot be verified`);
        }
        break;
      default:
        tainted.add(r.id);
    }
  }
  const ancestry = ancestryOf(ctx);
  const extendedBy = extendedByIndex(ctx);
  return candidates.filter((id) => !tainted.has(id)).map((id) => {
    const r = ctx.rulingsById.get(id)!;
    return {
      id,
      origin,
      text: r.text,
      date: r.date,
      createdAt: r.createdAt ?? null,
      scopeTags: r.scopeTags,
      chain: ancestry(id),
      extends: sorted(r.extends ?? []),
      extendedBy: [...(extendedBy.get(id) ?? [])],
    };
  });
}

/**
 * Rulings on `claimant` that claim to supersede a ruling which lives only on
 * `target`: the claimants and every ruling after them on `claimant`, and the
 * claimed ruling and every ruling after it on `target`. Each claim is reported
 * as a cross-board diagnostic on the claimant's board.
 */
function crossBoardClaimants(
  claimant: CitationResolutionContext,
  target: CitationResolutionContext,
  origin: CurrentOrigin,
  diagnostics: CurrentDiagnostic[],
): { claimant: Set<string>; target: Set<string> } {
  const held = new Set<string>();
  const targetHeld = new Set<string>();
  for (const targetId of [...target.rulingsById.keys()].sort()) {
    if (claimant.rulingsById.has(targetId)) continue;
    const claims = [
      ...(claimant.index.successorsByTarget.get(targetId) ?? []),
      ...(claimant.index.uncertainSuccessorsByTarget.get(targetId) ?? []),
    ];
    if (claims.length === 0) continue;
    diagnostics.push({
      kind: "cross-board",
      origin,
      ids: sorted(claims),
      detail: `${sorted(claims).join(", ")} claims to supersede ${targetId} on the other board; neither board alone settles it`,
    });
    for (const id of descendants(claimant, claims)) held.add(id);
    for (const id of descendants(target, [targetId])) targetHeld.add(id);
  }
  return { claimant: held, target: targetHeld };
}

function newestFirst(a: CurrentHead, b: CurrentHead): number {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  const ac = a.createdAt ?? "";
  const bc = b.createdAt ?? "";
  if (ac !== bc) return ac < bc ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The current heads of `local` (whose `upward` is the root board, when one
 * is configured), grouped by scope tag, newest first. `scope` keeps only
 * that tag's group; diagnostics are never filtered.
 */
export function rulingCurrent(local: CitationResolutionContext, opDate: string, scope?: string): RulingCurrent {
  const diagnostics: CurrentDiagnostic[] = [];
  const heads = boardCurrent(local, "local", (id) => resolveCitation(id, local), diagnostics);
  let root: RulingCurrent["root"] = "none";
  if (local.upward === undefined) {
    diagnostics.push({ kind: "root-not-configured", origin: "root", ids: [], detail: "no root board is configured; only this board's rulings are listed" });
  } else if (local.upward.kind === "unreadable") {
    root = "unreadable";
    diagnostics.push({
      kind: "root-unreadable",
      origin: "root",
      ids: [],
      detail: `the configured root board cannot be read (${local.upward.reason}); no ruling is listed as current until it can`,
    });
  } else {
    root = "board";
    const rootCtx = { ...local.upward.ctx, opDate };
    if (scanIncomplete(rootCtx)) {
      // An unreadable root file could supersede a local ruling, so the local
      // heads are held back with the root's (the resolver's own rule for an
      // unreadable successor, applied one board over).
      boardCurrent(rootCtx, "root", (id) => resolveCitation(id, rootCtx), diagnostics);
      heads.length = 0;
    } else if (!scanIncomplete(local)) {
      // A local scan that is not whole could hide a local claim on a root
      // ruling, so the root's heads are held back with the local ones.
      heads.push(...boardCurrent(rootCtx, "root", (id) => (local.rulingsById.has(id) ? resolveCitation(id, rootCtx) : resolveCitation(id, local)), diagnostics));
      // A cross-board claim leaves both chains unsettled. The resolver holds
      // the target back only for an accepted claim, and the claimant (with
      // everything after it) lives on the OTHER board, where it resolves
      // cleanly, so both sides are held back here.
      const up = crossBoardClaimants(local, rootCtx, "local", diagnostics);
      const down = crossBoardClaimants(rootCtx, local, "root", diagnostics);
      const localHeld = new Set([...up.claimant, ...down.target]);
      const rootHeld = new Set([...down.claimant, ...up.target]);
      const kept = heads.filter((h) => !(h.origin === "local" ? localHeld : rootHeld).has(h.id));
      heads.length = 0;
      heads.push(...kept);
    }
  }

  const byTag = new Map<string, CurrentHead[]>();
  for (const h of heads) {
    // Codex minor m1: a tag listed twice still files the head once.
    for (const tag of h.scopeTags.length > 0 ? new Set(h.scopeTags) : [UNTAGGED]) {
      if (scope !== undefined && tag !== scope) continue;
      const list = byTag.get(tag);
      if (list) list.push(h);
      else byTag.set(tag, [h]);
    }
  }
  const groups = [...byTag.entries()]
    .sort(([a], [b]) => (a === UNTAGGED ? 1 : b === UNTAGGED ? -1 : a < b ? -1 : a > b ? 1 : 0))
    .map(([tag, list]) => ({ tag, heads: list.sort(newestFirst) }));
  return { opDate, scope: scope ?? null, root, groups, diagnostics };
}

export function formatRulingCurrentMd(result: RulingCurrent): string {
  const lines: string[] = [];
  if (result.groups.length === 0) lines.push(result.scope !== null ? `No current rulings for ${result.scope}.` : "No current rulings.");
  for (const g of result.groups) {
    lines.push(`## ${g.tag}`);
    for (const h of g.heads) {
      const preview = h.text.length > 80 ? `${h.text.slice(0, 80)}...` : h.text;
      const extra = [
        h.chain.length > 1 ? `replaces ${h.chain.slice(0, -1).join(", ")}` : "",
        h.extends.length > 0 ? `extends ${h.extends.join(", ")}` : "",
        h.extendedBy.length > 0 ? `extended by ${h.extendedBy.join(", ")}` : "",
      ].filter((s) => s !== "");
      lines.push(`- ${h.id} (${h.origin}, ${h.date}): ${preview}${extra.length > 0 ? ` [${extra.join("; ")}]` : ""}`);
    }
  }
  if (result.diagnostics.length > 0) {
    lines.push("", "## Diagnostics");
    for (const d of result.diagnostics) lines.push(`- ${d.kind} (${d.origin}): ${d.detail}`);
  }
  return lines.join("\n");
}

export type { Ruling };
