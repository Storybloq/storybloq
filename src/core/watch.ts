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
import { redactAbsolutePaths } from "./command-hygiene.js";
import { execFile } from "node:child_process";
import { loadProjectNoRecover } from "./project-loader.js";
import { loadRulingsSafe } from "./ruling-loader.js";
import { loadArrangementsSafe } from "./arrangement-loader.js";
import { displayIdOf } from "./resolver.js";
import { REF_TOKEN_RE } from "./landings.js";
import { takeGitSnapshot } from "./git-facts/snapshot.js";
import {
  DEFAULT_ACTIVITY_LIMITS, mergeActivity, scanNode, takeEvent,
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
  /** Q1/Q3: partial when a loader skipped or could not read a record, or a read was cut; counts are then at least. */
  readonly completeness: { readonly state: "complete" | "partial"; readonly reasons: readonly string[]; readonly counts: "whole" | "at least" };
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

async function graphSource(root: string, config: unknown, resolve: (token: string) => { ref: string; displayId: string } | undefined): Promise<GraphLandingSource> {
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
    for (const tok of subject.match(REF_TOKEN_RE) ?? []) { const hit = resolve(tok); if (hit) out.set(hit.ref, hit); }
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
  // Q1: anything the loaders skipped or could not read makes the board partial, visibly.
  const incomplete: string[] = [
    ...loaded.warnings.map((x) => `record not loaded: ${redactAbsolutePaths(x.message, [root])}`),
    ...rulings.warnings.map((x) => `ruling not loaded: ${redactAbsolutePaths(String(x), [root])}`),
    ...(rulings.scanCompleteness !== "complete" ? [`rulings: ${rulings.scanCompleteness}`] : []),
    ...arr.warnings.map((x) => `arrangement not loaded: ${redactAbsolutePaths(String(x), [root])}`),
  ];
  const warnings: string[] = [];
  const { all, arrangements } = boardRecords(node, {
    tickets: state.tickets, issues: state.issues, notes: state.notes, lessons: state.lessons,
    rulings: rulings.rulings, arrangements: arr.arrangements, handoverFilenames: state.handoverFilenames,
  });
  const read = scanNode(node, all, w, limits.maxScan, limits.maxEvents);
  // Q3: one event budget runs through the scan, the seats and the receipts.
  const budget = { left: read.eventsLeft, exhausted: read.eventsTruncated };
  const rowWriters = new Set(read.rows.map((r) => r.writer).filter((x): x is string => x !== null));
  const classified = classifySeats(arrangements, w, budget, rowWriters, read.state === "complete" && incomplete.length === 0);
  const seatReadCut = budget.exhausted && !read.eventsTruncated;
  // Q2: stored ids and display ids are separate lookups; a display id two items share is ambiguous.
  const byId = new Map<string, { ref: string; displayId: string }>();
  const byDisplay = new Map<string, { ref: string; displayId: string } | "ambiguous">();
  const receipts: ReceiptInput[] = [];
  let receiptsCut = false;
  for (const x of [...state.tickets, ...state.issues] as Item[]) {
    const hit = { ref: `${node}:${x.id}`, displayId: displayIdOf(x) };
    byId.set(x.id, hit);
    const prior = byDisplay.get(hit.displayId);
    byDisplay.set(hit.displayId, prior === undefined ? hit : prior !== "ambiguous" && prior.ref === hit.ref ? prior : "ambiguous");
    const stored = asRec(x).landings;
    if (!receiptsCut && Array.isArray(stored)) {
      for (const entry of stored) {
        if (!takeEvent(budget)) { receiptsCut = true; break; }
        receipts.push({ itemRef: hit.ref, displayId: hit.displayId, node, entry });
      }
    }
  }
  const ambiguous = new Set<string>();
  const resolve = (tok: string) => {
    // A legacy item's stored id is its display id, so ambiguity is checked first.
    const alias = byDisplay.get(tok);
    if (alias === "ambiguous") { ambiguous.add(tok); return undefined; }
    return byId.get(tok) ?? alias;
  };
  // The one completeness value, from every source, computed after every shared-budget read.
  if (read.state === "partial") incomplete.push(read.eventsTruncated ? "event budget exhausted during the record scan" : `record limit reached (maxScan ${limits.maxScan})`);
  if (seatReadCut) incomplete.push("seat read cut by the event budget");
  if (receiptsCut) incomplete.push("receipt read cut by the event budget");
  const partial = incomplete.length > 0;
  // Every dependent label derives from it here, and nowhere else: the scan
  // state, the counts' basis, the seats and the graph rows (an unread record
  // or receipt could suppress a graph row, so a partial board withholds them).
  const scan: NodeScan = { ...read, state: partial ? "partial" : "complete", eventsTruncated: read.eventsTruncated || budget.exhausted, eventsLeft: budget.left };
  const seats: SeatResult[] = partial
    ? classified.map((x) => ({ arrangementRef: x.arrangementRef, node: x.node, role: x.role, identity: x.identity, state: "unknown" as const, reason: "scan partial" }))
    : classified;
  const graph: GraphLandingSource = partial
    ? { status: "unknown", reason: "board partial: graph rows withheld" }
    : await graphSource(root, state.config, resolve);
  const landings = collectLandings(node, receipts, graph, w);
  for (const d of [...ambiguous].sort()) warnings.push(`display id ${d} names more than one item; a commit naming it is credited to none`);
  const counts = boardCounts(node, state.tickets, now);
  return { node, scan, seats, landings, counts, completeness: partial ? { state: "partial", reasons: incomplete, counts: "at least" } : { state: "complete", reasons: [], counts: "whole" }, warnings };
}

export interface WatchResult {
  readonly window: { readonly since: string; readonly until: string };
  readonly activity: MergedActivity & { readonly rows: ReturnType<typeof activityRowCounts>["rows"] };
  readonly seats: readonly SeatResult[];
  readonly landings: readonly LandingRow[];
  readonly graph: readonly { readonly node: string; readonly state: WatchLandingsResult["graph"]; readonly invalidReceipts: number }[];
  readonly counts: readonly BoardCounts[];
  readonly completeness: readonly { readonly node: string; readonly state: "complete" | "partial"; readonly reasons: readonly string[]; readonly counts: "whole" | "at least" }[];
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
    completeness: boards.map((b) => ({ node: b.node, ...b.completeness })),
    ownerOwed: mergeOwnerOwed(boards.map((b) => b.counts)),
    warnings: boards.flatMap((b) => b.warnings.map((x) => `${b.node}: ${x}`)),
    notShown: WATCH_NOT_SHOWN,
  };
}
