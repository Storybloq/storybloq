/**
 * ISS-1434 commit D1: the watch view's core wiring. Read-only: it loads with
 * the non-recovering loader, reads git without writing, and takes no lock.
 *
 * Per board:
 * - every record becomes a RecordInput whose ref is `node:<stored id>` (the
 *   id reconcile never changes), with the display id beside it; a ticket
 *   holding an owner checkpoint is fed once as a ticket and once as a
 *   checkpoint;
 * - the scan, then the seat classifier on the same event budget (what the
 *   scan left), so a cut anywhere is reported, never a silent complete;
 * - landings: every item's stored receipts first, the graph as the labelled
 *   fallback; the remote URL is read with `git remote get-url`, which makes
 *   no network call, under a timeout; any failure leaves the graph side
 *   unknown with its reason while receipt rows stand;
 * - counts and owner-owed (C3b).
 */
import { execFile } from "node:child_process";
import { loadProjectNoRecover } from "./project-loader.js";
import { loadRulingsSafe } from "./ruling-loader.js";
import { loadArrangementsSafe } from "./arrangement-loader.js";
import { displayIdOf } from "./resolver.js";
import { REF_TOKEN_RE } from "./landings.js";
import { takeGitSnapshot } from "./git-facts/snapshot.js";
import {
  DEFAULT_ACTIVITY_LIMITS, mergeActivity, scanNode,
  type ActivityLimits, type ActivityWindow, type MergedActivity, type NodeScan, type RecordInput,
} from "./activity.js";
import { classifySeats, type SeatResult } from "./activity-seats.js";
import { collectLandings, compareLandings, type GraphLandingSource, type LandingRow, type ReceiptInput, type WatchLandingsResult } from "./activity-landings.js";
import { activityRowCounts, boardCounts, mergeOwnerOwed, type BoardCounts, type OwnerOwedEntry } from "./activity-counts.js";

/** What this version does not show, said plainly on every result. */
export const WATCH_NOT_SHOWN =
  "Not shown in this version: per-event rows for paired-session assignments, messages, seat changes and receipts (a follow-up). Seats use them as evidence only.";

const REMOTE_TIMEOUT_MS = 2_000;

export interface BoardWatch {
  readonly node: string;
  readonly scan: NodeScan;
  readonly seats: readonly SeatResult[];
  readonly landings: WatchLandingsResult;
  readonly counts: BoardCounts;
  readonly warnings: readonly string[];
}

type Item = { readonly id: string; readonly displayId?: string | null };
const asRec = (v: unknown) => v as unknown as Record<string, unknown>;

/** The board's records as scan inputs, refs on stored ids. Exported for its row. */
export function boardRecords(node: string, parts: {
  tickets: readonly Item[]; issues: readonly Item[]; notes: readonly Item[]; lessons: readonly Item[];
  rulings: readonly Item[]; arrangements: readonly Item[]; handoverFilenames: readonly string[];
}): { all: RecordInput[]; arrangements: RecordInput[] } {
  const input = (kind: RecordInput["kind"], x: Item): RecordInput => ({ kind, rec: asRec(x), ref: `${node}:${x.id}`, displayId: displayIdOf(x), node });
  const all: RecordInput[] = [];
  for (const t of parts.tickets) {
    all.push(input("ticket", t));
    if (asRec(t).ownerCheckpoint !== undefined) all.push(input("checkpoint", t));
  }
  for (const x of parts.issues) all.push(input("issue", x));
  for (const x of parts.notes) all.push(input("note", x));
  for (const x of parts.lessons) all.push(input("lesson", x));
  for (const x of parts.rulings) all.push(input("ruling", x));
  const arrangements = parts.arrangements.map((x) => input("arrangement", x));
  all.push(...arrangements);
  for (const f of parts.handoverFilenames) all.push({ kind: "handover", rec: { filename: f }, ref: `${node}:${f}`, displayId: f, node });
  return { all, arrangements };
}

function remoteUrl(root: string, remote: string): Promise<{ ok: true; url: string } | { ok: false; reason: string }> {
  return new Promise((done) => {
    execFile("git", ["remote", "get-url", remote], { cwd: root, timeout: REMOTE_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 64 * 1024 }, (err, stdout) => {
      const url = String(stdout ?? "").trim();
      done(err || url === "" ? { ok: false, reason: `remote URL unreadable: ${err ? (err.killed ? "timed out" : "git remote get-url failed") : "empty"}` } : { ok: true, url });
    });
  });
}

/** The same snapshot settings readGitFacts passes, from the board's config.gitState. */
function snapshotOptions(config: unknown): Parameters<typeof takeGitSnapshot>[1] {
  const s = ((config as { gitState?: Record<string, unknown> } | undefined)?.gitState ?? {}) as Record<string, unknown>;
  const pick = <K extends string>(k: K) => (s[k] !== undefined ? { [k]: s[k] } : {});
  return { ...pick("maxGraphCommits"), ...pick("maxRefs"), ...pick("defaultBranch"), ...pick("releaseTagPattern") } as Parameters<typeof takeGitSnapshot>[1];
}

async function graphSource(root: string, config: unknown, items: Map<string, { ref: string; displayId: string }>): Promise<GraphLandingSource> {
  const snap = await takeGitSnapshot(root, snapshotOptions(config));
  if (snap.status !== "ok") return { status: "unknown", reason: `git facts unknown: ${snap.reason}` };
  const m = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(snap.defaultRef);
  if (!m) return { status: "unknown", reason: "no remote-tracking default branch (local branch only)" };
  const [, remote, branch] = m as unknown as [string, string, string];
  const url = await remoteUrl(root, remote);
  if (!url.ok) return { status: "unknown", reason: url.reason };
  const commits = snap.graph.landedCommits().map((c) => ({ ...c, ...(snap.graph.subjects.get(c.sha) !== undefined ? { subject: snap.graph.subjects.get(c.sha)! } : {}) }));
  const itemsFor = (subject: string) => {
    const out = new Map<string, { ref: string; displayId: string }>();
    for (const tok of subject.match(REF_TOKEN_RE) ?? []) { const hit = items.get(tok); if (hit) out.set(hit.ref, hit); }
    return [...out.values()].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  };
  return { status: "ok", remote, branch, remoteUrl: url.url, commits, itemsFor };
}

/** One board, read-only, under the two budgets. */
export async function watchBoard(node: string, root: string, w: ActivityWindow, limits: ActivityLimits = DEFAULT_ACTIVITY_LIMITS, now: Date = new Date()): Promise<BoardWatch> {
  const loaded = await loadProjectNoRecover(root);
  const state = loaded.state;
  const rulings = loadRulingsSafe(root);
  const arr = loadArrangementsSafe(root);
  const warnings = [...rulings.warnings, ...arr.warnings];
  if (rulings.scanCompleteness !== "complete") warnings.push(`rulings: ${rulings.scanCompleteness}`);
  const { all, arrangements } = boardRecords(node, {
    tickets: state.tickets, issues: state.issues, notes: state.notes, lessons: state.lessons,
    rulings: rulings.rulings, arrangements: arr.arrangements, handoverFilenames: state.handoverFilenames,
  });
  const scan = scanNode(node, all, w, limits.maxScan, limits.maxEvents);
  const rowWriters = new Set(scan.rows.map((r) => r.writer).filter((x): x is string => x !== null));
  const seats = classifySeats(arrangements, w, { left: scan.eventsLeft, exhausted: scan.eventsTruncated }, rowWriters, scan.state === "complete");
  const items = new Map<string, { ref: string; displayId: string }>();
  const receipts: ReceiptInput[] = [];
  for (const x of [...state.tickets, ...state.issues] as Item[]) {
    const hit = { ref: `${node}:${x.id}`, displayId: displayIdOf(x) };
    items.set(hit.displayId, hit);
    items.set(x.id, hit);
    const stored = asRec(x).landings;
    if (Array.isArray(stored)) for (const entry of stored) receipts.push({ itemRef: hit.ref, displayId: hit.displayId, node, entry });
  }
  const landings = collectLandings(node, receipts, await graphSource(root, state.config, items), w);
  return { node, scan, seats, landings, counts: boardCounts(node, state.tickets, now), warnings };
}

export interface WatchResult {
  readonly window: { readonly since: string; readonly until: string };
  readonly activity: MergedActivity & { readonly rows: ReturnType<typeof activityRowCounts>["rows"] };
  readonly seats: readonly SeatResult[];
  readonly landings: readonly LandingRow[];
  readonly graph: readonly { readonly node: string; readonly state: WatchLandingsResult["graph"]; readonly invalidReceipts: number }[];
  readonly counts: readonly BoardCounts[];
  readonly ownerOwed: readonly OwnerOwedEntry[];
  readonly warnings: readonly string[];
  readonly notShown: string;
}

/** Merges boards: activity per node and writer, seats and landings node-qualified, owner-owed oldest first. */
export function mergeWatch(boards: readonly BoardWatch[], w: ActivityWindow, limits: ActivityLimits = DEFAULT_ACTIVITY_LIMITS): WatchResult {
  const merged = mergeActivity(boards.map((b) => b.scan), limits);
  return {
    window: { since: new Date(w.since).toISOString(), until: new Date(w.until).toISOString() },
    activity: { ...merged, rows: activityRowCounts(boards.flatMap((b) => b.scan.rows)).rows },
    seats: boards.flatMap((b) => b.seats),
    landings: boards.flatMap((b) => b.landings.rows).sort(compareLandings),
    graph: boards.map((b) => ({ node: b.node, state: b.landings.graph, invalidReceipts: b.landings.invalidReceipts })),
    counts: boards.map((b) => b.counts),
    ownerOwed: mergeOwnerOwed(boards.map((b) => b.counts)),
    warnings: boards.flatMap((b) => b.warnings.map((x) => `${b.node}: ${x}`)),
    notShown: WATCH_NOT_SHOWN,
  };
}
