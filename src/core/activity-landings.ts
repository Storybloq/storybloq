/**
 * ISS-1434 commit C2: the watch view's landings in the window, receipts first (plan
 * v2.1 section 3.4 as amended by the delta, section 3, and the pen's rulings
 * Y1 to Y3).
 *
 * - Receipt landings first. Every item's stored land receipt whose
 *   `landedAt` falls in the window is listed under that item. A receipt is
 *   historical evidence: it is listed whether or not its commit is still
 *   reachable, and it never claims that it is.
 * - Graph landings as the labelled fallback: commits reachable from the
 *   remote default target whose committer time is in the window.
 * - One key for both, `(repoIdentity, sha)`. The receipt index is built from
 *   every valid receipt BEFORE any window filter (Y1), so a commit with a
 *   receipt is never listed from the graph, in or out of the window.
 * - Which time controls inclusion: a receipt's `landedAt`; a graph commit's
 *   committer time. A close records `landedAt` before it creates, pushes and
 *   verifies the closing commit (land.ts), so a close's time is labelled as a
 *   recorded pre-push time, not the moment it reached the remote (Y2).
 * - The graph's completeness is reported apart from the rows, so receipt
 *   rows stand even when the graph is unknown (Y3).
 */
import { inWindow, parseInstant, type ActivityWindow } from "./activity.js";

const DEFAULT_PORT: Record<string, string> = { https: "443", http: "80", ssh: "22", git: "9418" };

/**
 * A remote URL as a repository identity: scheme, credentials, a trailing
 * `.git` and trailing slashes removed, the host lower-cased, and the scp form
 * `user@host:path` read as `host/path`. A port is kept unless it is the
 * scheme's default (443 https, 80 http, 22 ssh, 9418 git), so two services on
 * one host stay two repositories. A local path is kept as given.
 */
export function repoIdentity(url: string): string {
  let u = url.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(u);
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(u);
  if (scp && !scheme) u = `${scp[1]!.toLowerCase()}/${scp[2]}`;
  else if (scheme) {
    const m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::(\d+))?(\/.*)?$/i.exec(u);
    if (m) {
      const port = m[2] !== undefined && m[2] !== DEFAULT_PORT[scheme[1]!.toLowerCase()] ? `:${m[2]}` : "";
      u = `${m[1]!.toLowerCase()}${port}${m[3] ?? ""}`;
    }
  }
  return u.replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
}

/** One stored receipt, as read from an item's `landings[]`. */
export interface ReceiptInput {
  /** The board-qualified ref of the item holding it. */
  readonly itemRef: string;
  readonly displayId: string;
  readonly node: string;
  readonly entry: unknown;
}

/**
 * What a receipt's landedAt means. land writes an entry in exactly two places
 * (land.ts): after push and verify have passed, and inside a close, before
 * its push. Nothing else is stored to say which, so:
 * - "after the push was verified": the steps hold push and verify, passed;
 * - "recorded before the push (close)": the steps are a well-formed list,
 *   every step passed, secrets among them, and no push or verify step at all,
 *   the shape only the close path writes;
 * - "unknown": anything else (steps missing or malformed, an older receipt).
 */
export type LandedAtMeaning = "after the push was verified" | "recorded before the push (close)" | "unknown";

export interface LandingRow {
  readonly key: { readonly repoIdentity: string; readonly sha: string };
  readonly node: string;
  readonly source: "receipt" | "graph";
  /** Receipt rows: every item holding a receipt for this key, sorted by ref (Y3: duplicates are one row). */
  readonly items: readonly { readonly ref: string; readonly displayId: string }[];
  /** The time that decided inclusion, epoch milliseconds. */
  readonly at: number;
  readonly label: string;
  readonly timeSource: "landedAt" | "committer time";
  readonly landedAtMeaning?: LandedAtMeaning;
  /** A duplicate receipt for the same landing recorded a verified push at this time (epoch ms); `at` keeps its own meaning. */
  readonly verifiedAt?: number;
  readonly subject?: string;
}

export type GraphLandingSource =
  | { readonly status: "ok"; readonly remote: string; readonly branch: string; readonly remoteUrl: string; readonly commits: readonly { readonly sha: string; readonly committedAt?: number; readonly subject?: string }[]; readonly itemsFor?: (subject: string) => readonly { readonly ref: string; readonly displayId: string }[] }
  | { readonly status: "unknown"; readonly reason: string };

export interface WatchLandingsResult {
  readonly rows: readonly LandingRow[];
  /** The graph source's own state, reported apart from the rows (Y3). */
  readonly graph: { readonly status: "complete"; readonly label: string } | { readonly status: "unknown"; readonly reason: string };
  /** Receipts that could not be read (no sha, no remote URL, an unreadable landedAt); never listed, never indexed. */
  readonly invalidReceipts: number;
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function provenance(steps: unknown): LandedAtMeaning {
  if (!Array.isArray(steps)) return "unknown";
  const passed = (name: string) => steps.some((x) => isRecord(x) && x.step === name && x.outcome === "passed");
  if (passed("push") && passed("verify")) return "after the push was verified";
  const wellFormed = steps.length > 0 && steps.every((x) => isRecord(x) && typeof x.step === "string" && x.outcome === "passed");
  const pushed = steps.some((x) => isRecord(x) && (x.step === "push" || x.step === "verify"));
  return wellFormed && passed("secrets") && !pushed ? "recorded before the push (close)" : "unknown";
}

function readReceipt(entry: unknown): { sha: string; repo: string; at: number; meaning: LandedAtMeaning } | undefined {
  if (!isRecord(entry)) return undefined;
  const { sha, remoteUrl, landedAt, steps } = entry;
  if (typeof sha !== "string" || !SHA.test(sha) || typeof remoteUrl !== "string" || remoteUrl.trim() === "") return undefined;
  const at = parseInstant(landedAt);
  if (at === undefined) return undefined;
  return { sha, repo: repoIdentity(remoteUrl), at, meaning: provenance(steps) };
}

const RANK: Record<LandedAtMeaning, number> = { "after the push was verified": 0, "recorded before the push (close)": 1, unknown: 2 };

const keyOf = (repo: string, sha: string) => `${repo}\u0000${sha}`;

/** Newest first; then by repository identity and sha. */
export function compareLandings(a: LandingRow, b: LandingRow): number {
  return b.at - a.at
    || (a.key.repoIdentity < b.key.repoIdentity ? -1 : a.key.repoIdentity > b.key.repoIdentity ? 1 : 0)
    || (a.key.sha < b.key.sha ? -1 : a.key.sha > b.key.sha ? 1 : 0);
}

/** One board's landings in the window: receipts first, the graph as the labelled fallback. */
export function collectLandings(node: string, receipts: readonly ReceiptInput[], graph: GraphLandingSource, w: ActivityWindow): WatchLandingsResult {
  // Y1: index every valid receipt before any window filter.
  const byKey = new Map<string, { repo: string; sha: string; at: number; meaning: LandedAtMeaning; verifiedAt?: number; items: Map<string, string> }>();
  let invalidReceipts = 0;
  for (const r of receipts) {
    const read = readReceipt(r.entry);
    if (!read) { invalidReceipts++; continue; }
    const k = keyOf(read.repo, read.sha);
    const prior = byKey.get(k);
    const verified = read.meaning === "after the push was verified" ? read.at : undefined;
    if (!prior) {
      byKey.set(k, { repo: read.repo, sha: read.sha, at: read.at, meaning: read.meaning, ...(verified !== undefined ? { verifiedAt: verified } : {}), items: new Map([[r.itemRef, r.displayId]]) });
      continue;
    }
    prior.items.set(r.itemRef, r.displayId);
    // The earliest receipt controls inclusion and keeps its own meaning (a tie
    // goes to the stronger evidence); a verified push recorded by any of them
    // is kept apart, at its own time, so the result never depends on order.
    if (read.at < prior.at || (read.at === prior.at && RANK[read.meaning] < RANK[prior.meaning])) { prior.at = read.at; prior.meaning = read.meaning; }
    if (verified !== undefined && (prior.verifiedAt === undefined || verified < prior.verifiedAt)) prior.verifiedAt = verified;
  }
  const rows: LandingRow[] = [];
  for (const v of byKey.values()) {
    if (!inWindow({ precision: "instant", field: "landedAt", at: v.at }, w)) continue;
    rows.push({
      key: { repoIdentity: v.repo, sha: v.sha }, node, source: "receipt",
      items: [...v.items].map(([ref, displayId]) => ({ ref, displayId })).sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0)),
      at: v.at,
      label: v.meaning === "after the push was verified"
        ? `landed ${new Date(v.at).toISOString()} via land`
        : v.meaning === "recorded before the push (close)"
          ? `closed via land; landedAt ${new Date(v.at).toISOString()} was recorded before the push`
          : `recorded landedAt ${new Date(v.at).toISOString()}`,
      timeSource: "landedAt", landedAtMeaning: v.meaning,
      ...(v.verifiedAt !== undefined && v.meaning !== "after the push was verified" ? { verifiedAt: v.verifiedAt } : {}),
    });
  }
  let graphState: WatchLandingsResult["graph"];
  if (graph.status === "ok") {
    const repo = repoIdentity(graph.remoteUrl);
    const label = `commits reachable from ${graph.remote}/${graph.branch} committed in the window`;
    graphState = { status: "complete", label };
    for (const c of graph.commits) {
      if (c.committedAt === undefined || byKey.has(keyOf(repo, c.sha))) continue;
      const at = c.committedAt * 1000;
      if (!inWindow({ precision: "instant", field: "committer time", at }, w)) continue;
      rows.push({
        key: { repoIdentity: repo, sha: c.sha }, node, source: "graph",
        items: c.subject !== undefined && graph.itemsFor ? graph.itemsFor(c.subject) : [],
        at, label, timeSource: "committer time",
        ...(c.subject !== undefined ? { subject: c.subject } : {}),
      });
    }
  } else {
    graphState = { status: "unknown", reason: graph.reason };
  }
  rows.sort(compareLandings);
  return { rows, graph: graphState, invalidReceipts };
}
