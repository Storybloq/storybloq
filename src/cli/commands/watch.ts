/**
 * ISS-1434 commit D2: `storybloq watch` and storybloq_watch. Read-only: the
 * project root is discovered without loading, every board is read through
 * the non-recovering loader (core/watch.ts), the federation totals come from
 * the existing scan cache without refreshing it, and nothing is written or
 * locked.
 *
 * --node: omitted or "." is this board; a node name is that node's board;
 * "all" (orchestrator only) is this board plus every reachable node, with the
 * federation totals and the node lists.
 */
import { join } from "node:path";
import { loadProjectNoRecover } from "../../core/project-loader.js";
import { ActivityWindowError, DEFAULT_ACTIVITY_LIMITS, parseActivityWindow, type Count } from "../../core/activity.js";
import { mergeWatch, watchBoard, type BoardWatch, type WatchResult } from "../../core/watch.js";
import { federationCounts, type FederationCounts } from "../../core/activity-counts.js";
import { readFederationCache } from "../../federation/cache.js";
import { reconstructFromCache } from "../../federation/recommend-loader.js";
import { resolveNodeRoot, ORCHESTRATOR_NODE_SENTINEL } from "../../mcp/node-resolution.js";
import type { Config } from "../../models/config.js";
import type { FederationTotals } from "../../federation/state.js";
import { formatError, successEnvelope } from "../../core/output-formatter.js";
import type { OutputFormat } from "../../models/types.js";

/** Federation totals from the existing scan cache (never refreshed here); totals null when there is no cache. */
export type WatchFederation = Omit<FederationCounts, "totals"> & { readonly totals: FederationTotals | null; readonly asOf: string };

export interface WatchArgs { readonly since: string; readonly until?: string; readonly node?: string }

export type WatchOutcome =
  | { readonly ok: true; readonly result: WatchResult & { readonly federation?: WatchFederation } }
  | { readonly ok: false; readonly code: "invalid_input" | "not_found"; readonly message: string };

export async function runWatch(root: string, args: WatchArgs, now: Date = new Date()): Promise<WatchOutcome> {
  let w;
  try { w = parseActivityWindow(args.since, args.until, now); } catch (err) {
    if (err instanceof ActivityWindowError) return { ok: false, code: "invalid_input", message: err.message };
    throw err;
  }
  const limits = DEFAULT_ACTIVITY_LIMITS;
  const boards: BoardWatch[] = [];
  let federation: (WatchFederation) | undefined;
  if (args.node === undefined || args.node === ORCHESTRATOR_NODE_SENTINEL) {
    boards.push(await watchBoard("this", root, w, limits, now));
  } else if (args.node === "all") {
    const config = (await loadProjectNoRecover(root)).state.config as Config;
    if (config.type !== "orchestrator") return { ok: false, code: "invalid_input", message: "--node all needs an orchestrator project." };
    boards.push(await watchBoard("this", root, w, limits, now));
    const nodes = Object.keys((config.nodes ?? {}) as Record<string, unknown>).sort();
    // A node that cannot be resolved or read is listed with its reason, never counted as zero.
    const missing: { node: string; reason: string }[] = [];
    for (const name of nodes) {
      const r = resolveNodeRoot(root, name, config as unknown as Record<string, unknown>);
      if (!r.ok) { missing.push({ node: name, reason: r.error }); continue; }
      try { boards.push(await watchBoard(name, r.root, w, limits, now)); } catch (err) {
        missing.push({ node: name, reason: `not read: ${err instanceof Error ? err.message : String(err)}` });
      }
    }
    // Totals count only the nodes configured now and readable now: a cached
    // entry for a node that is gone or failing now contributes nothing.
    const cache = readFederationCache(join(root, ".story"));
    const fed = cache ? reconstructFromCache(cache, config) : null;
    if (fed) {
      const configured = new Set(nodes);
      const failing = new Map(missing.map((m) => [m.node, m.reason]));
      const entries = fed.nodes.filter((e) => configured.has(e.name)).map((e) => {
        const reason = failing.get(e.name);
        return reason === undefined ? e : { ...e, reachable: false, unreachableReason: reason, legacy: undefined };
      });
      federation = { ...federationCounts(entries), asOf: fed.lastScanTimestamp };
    }
    const base: WatchFederation = federation ?? { totals: null, nodesLegacy: [], nodesUnavailable: [], nodesPartial: [], asOf: "no scan cache" };
    federation = { ...base, nodesUnavailable: [...base.nodesUnavailable.filter((x) => !missing.some((m) => m.node === x.node)), ...missing].sort((a, b) => (a.node < b.node ? -1 : a.node > b.node ? 1 : 0)) };
  } else {
    const r = resolveNodeRoot(root, args.node);
    if (!r.ok) return { ok: false, code: "not_found", message: r.error };
    boards.push(await watchBoard(args.node, r.root, w, limits, now));
  }
  const merged = mergeWatch(boards, w, limits);
  return { ok: true, result: federation ? { ...merged, federation } : merged };
}

const timeOf = (t: { precision: "instant"; at: number } | { precision: "day"; day: string }): string => (t.precision === "instant" ? new Date(t.at).toISOString() : `${t.day} (day)`);
const n = (c: Count) => (typeof c === "number" ? String(c) : `at least ${c.atLeast}`);

export function formatWatchMd(r: WatchResult & { federation?: WatchFederation }): string {
  const out: string[] = [`# Watch ${r.window.since} to ${r.window.until}`, ""];
  for (const c of r.completeness) out.push(`- **${c.node}**: ${c.state}${c.reasons.length ? ` (${c.reasons.join("; ")})` : ""}; counts ${c.counts}`);
  const kinds = Object.entries(r.activity.rows).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}`).join(", ");
  out.push("", `## Activity: ${n(r.activity.rowCount)} rows${kinds ? ` (${kinds})` : ""}`);
  for (const g of r.activity.writers.items) {
    out.push(`- ${g.node} ${g.writer ?? "unattributed"}: ${n(g.count)}${g.incomplete ? " (incomplete)" : ""}`);
    for (const x of g.rows.items) out.push(`  - ${timeOf(x.time)} ${x.kind} ${x.ref} (${x.displayId}) ${x.change}${x.writer === null ? `, unattributed: ${x.unattributed ?? "no writer recorded"}` : ""}`);
    if (g.rows.truncated) out.push(`  - ${g.rows.total - g.rows.shown} more rows cut by the row limit`);
  }
  if (r.activity.writers.truncated) out.push(`- ${r.activity.writers.total - r.activity.writers.shown} more writer groups cut by the row limit`);
  if (r.activity.observations.shown > 0 || r.activity.observations.truncated) {
    out.push("", `## Observations (file times, not record times): ${r.activity.observations.total}`);
    for (const o of r.activity.observations.items) out.push(`- ${new Date(o.mtime).toISOString()} ${o.kind} ${o.ref} (${o.displayId})`);
    if (r.activity.observations.truncated) out.push(`- ${r.activity.observations.total - r.activity.observations.shown} more cut by the observation limit`);
  }
  out.push("", "## Board counts");
  for (const c of r.counts) {
    const basis = r.completeness.find((x) => x.node === c.node)?.counts ?? "whole";
    const t = c.tickets; const k = c.checkpoints;
    out.push(`- ${c.node} (${basis}): tickets ${t.leaf} (active ${t.active}, delivered ${t.delivered}, withdrawn ${t.withdrawn}); checkpoints pending ${k.pending}, approved ${k.approved}, retired ${k.retired}${k.unrecognized ? `, unrecognized ${k.unrecognized}` : ""}`);
  }
  out.push("", `## Seats`);
  for (const s of r.seats) out.push(`- ${s.node} ${s.arrangementRef} ${s.role} ${s.identity}: ${s.state}${s.reason ? ` (${s.reason})` : ""}${s.evidence ? ` (${s.evidence})` : ""}`);
  out.push("", `## Landings`);
  for (const l of r.landings) out.push(`- ${l.node} ${l.key.sha.slice(0, 12)} ${l.label}${l.items.length ? ` [${l.items.map((i) => i.displayId).join(", ")}]` : ""}`);
  for (const g of r.graph) if (g.state.status === "unknown") out.push(`- ${g.node} graph unknown: ${g.state.reason}`);
  out.push("", `## Owner-owed: ${r.ownerOwed.length} pending`);
  for (const o of r.ownerOwed) out.push(`- ${o.node} ${o.displayId} ${o.summary.title}${o.summary.pastDue ? " (past due)" : ""}`);
  if (r.federation) {
    out.push("", `## Federation (scan cache ${r.federation.asOf})`);
    const ft = r.federation.totals;
    if (ft === null) out.push("- totals unknown: no federation scan cache");
    else out.push(`- totals (readable nodes on the current counting contract): tickets ${ft.totalTickets} (open ${ft.totalOpenTickets}, complete ${ft.totalCompleteTickets}, delivered ${ft.totalDeliveredTickets}, withdrawn ${ft.totalWithdrawnTickets}); issues ${ft.totalIssues} (open ${ft.totalOpenIssues})`);
    for (const x of r.federation.nodesUnavailable) out.push(`- unavailable ${x.node}: ${x.reason}`);
    for (const x of r.federation.nodesLegacy) out.push(`- legacy ${x.node}: ${x.reason}`);
    for (const x of r.federation.nodesPartial) out.push(`- partial ${x.node}: ${x.excludedTickets} tickets excluded`);
  }
  for (const x of r.warnings) out.push(`- warning: ${x}`);
  out.push("", r.notShown);
  return out.join("\n");
}

/** The one rendering both surfaces use: the result in the standard envelope, or the error. */
export function renderWatch(outcome: WatchOutcome, format: OutputFormat): { readonly text: string; readonly isError: boolean } {
  if (!outcome.ok) return { text: formatError(outcome.code, outcome.message, format), isError: true };
  return { text: format === "json" ? JSON.stringify(successEnvelope(outcome.result), null, 2) : formatWatchMd(outcome.result), isError: false };
}
