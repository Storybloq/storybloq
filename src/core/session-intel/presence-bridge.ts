/**
 * T-499: the presence bridge -- everything that reads or writes the
 * `sessionIntel` subtree of a presence record from the heavy path.
 *
 *   caller binding      may THIS process push or persist for a session?
 *   target provenance   which era and capture does the TARGET session have?
 *   reconciliation      apply compaction boundaries and pending files under
 *                       the record lock, returning complete | incomplete;
 *   persistence rule    accept a sample only when it provably describes the
 *                       file the record describes (era, revision, incarnation,
 *                       baseline anchor, incoming anchor, byte order);
 *   handover stamp      record a handover against the current boundary.
 *
 * Every locked section goes through `applyPresenceEnrichment` so the presence
 * hook's own lock and atomic write are the only primitives used.
 */

import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { ABORT_ENRICHMENT, applyPresenceEnrichment, LIFECYCLE_LOCK_BUDGET_MS, TRY_LOCK_BUDGET_MS, type EnrichmentOutcome } from "../presence-enrichment.js";
import { currentClientTaskId, currentStorybloqClient } from "../../autonomous/client-profile.js";
import { assertNoSymlinkOnPath } from "../skill-sync-check.js";
import { presenceDirIfPresent, readBoundedNoFollow, directoryIdentity, ensureTelemetrySubdir, removeRegularFile, telemetrySubdirIfPresent } from "../../presence/io.js";
import { parsePresenceRecord } from "../../presence/record.js";
import { MAX_RECORD_BYTES, presenceFileBase, type SessionPresence } from "../../presence/types.js";
import { MAX_BOUNDARY_ATTEMPTS, SAMPLE_POLICY, emptySessionIntel, type Epoch, type SessionIntelBoundaryCursor, type SessionIntelDisproof, type SessionIntelOwed, type SessionIntelPresence, type SessionIntelSample, type TokenPressureState } from "../../presence/session-intel-fields.js";
import type { SessionIntelConfig } from "./config.js";
import { currentSample, decideFromRecord, eraCovered, finalAllowed, isPastForecast, stampedThisEra, thresholdsForRecord, type FinalAction, type NoticeCandidate } from "./policy.js";
import { readEra, type EraEntry } from "./era-store.js";
import { processEra, type ProcessCheck, type ProcessEraResolver } from "./process-era.js";
import { anchorsStillMatch, placesStillHold, scanBackwardForBoundary, scanForward, type ForwardScan, type TranscriptPlace } from "./transcript-scan.js";
import type { TargetProvenance, TokenPressureSample, TranscriptBoundary } from "./types.js";

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export function readPresenceRecord(root: string, sessionId: string): SessionPresence | null {
  const dir = presenceDirIfPresent(root);
  if (!dir) return null;
  const text = readBoundedNoFollow(join(dir, `${presenceFileBase(sessionId)}.json`), MAX_RECORD_BYTES);
  return text === null ? null : parsePresenceRecord(text, sessionId);
}

/**
 * Provenance for the TARGET session, never the caller: the era on its
 * presence record and the capture from the era store (authoritative), or the
 * record's own copy when the store has no entry.
 */
export function resolveTargetProvenance(root: string | null, sessionId: string): TargetProvenance {
  if (!root) return { era: null, capture: null };
  const record = readPresenceRecord(root, sessionId);
  const intel = record?.sessionIntel ?? null;
  if (!intel) return { era: null, capture: null };
  const entry = intel.era ? readEra(root, intel.era) : null;
  if (entry) {
    // T-501: the source travels with the window in BOTH branches. It only
    // ever names the file the value came from; older or incomplete data
    // reports null and the advisory then names no file at all.
    return { era: intel.era, capture: { captureKind: entry.captureKind, autoCompactWindowAtStart: entry.autoCompactWindowAtStart, autoCompactWindowSource: entry.autoCompactWindowSource, capturedAt: entry.capturedAt } };
  }
  if (intel.capturedAt === null && intel.autoCompactWindowAtStart === null) return { era: intel.era, capture: null };
  return { era: intel.era, capture: { captureKind: intel.captureKind, autoCompactWindowAtStart: intel.autoCompactWindowAtStart, autoCompactWindowSource: intel.autoCompactWindowSource, capturedAt: intel.capturedAt } };
}

// ---------------------------------------------------------------------------
// Worktree fallback (ISS-1185)
//
// The MCP server's own root and the hook cwd that actually WRITES presence
// records can resolve to two different `.story` directories: a git worktree
// is the field case (the server launched from the main checkout, hooks
// running with cwd = a worktree). This walk FINDS an existing record under a
// sibling worktree; it never creates one. Strictly opt-in (the `walk`
// parameter below): every existing 2-3 arg `resolveCallerBinding` call site
// (all of query.ts's sampleSession) takes zero fallback code path, so
// sampleSession's own binding + persistence semantics are byte-identical to
// before this ticket.
// ---------------------------------------------------------------------------

export interface WorktreeWalkOptions {
  readonly deadline?: number;
  readonly clock?: () => number;
}

const GIT_TIMEOUT_MS_DEFAULT = 1000;
const WORKTREE_DISCOVERY_MAX_BUFFER = 1024 * 1024;
const WORKTREE_DISCOVERY_DEFAULT_LIMIT = 32;
/**
 * Absolute parse cap. The memo below holds up to this many roots and `limit`
 * slices what each caller sees, so one spawn serves callers asking for
 * different limits.
 */
const WORKTREE_DISCOVERY_MAX_ROOTS = 64;
/**
 * ISS-1211 gate: a FAILED discovery is remembered this long. Nothing about a
 * failure is cached permanently (a repo can be initialized, git can be
 * installed), but one short-lived hook process must never pay for git twice,
 * and a long-lived server retries within seconds.
 */
export const WORKTREE_DISCOVERY_FAILURE_TTL_MS = 10_000;

/**
 * ISS-1211 gate round 2: a SUCCESSFUL discovery expires just as fast, because
 * the worktree set is not a fixed property of a repository. The orchestrator
 * working style adds a worktree mid-session and a hook running there writes
 * its presence record under it; an MCP server that had already listed the
 * repo would otherwise never see that worktree again, and ISS-1185's whole
 * point (find the record wherever the hook wrote it) would be undone for the
 * life of the server. A hook process still pays for git exactly once; a
 * long-lived server re-lists within seconds.
 */
export const WORKTREE_DISCOVERY_SUCCESS_TTL_MS = 10_000;

/** Test seam: `git worktree list` spawns this process has actually made. */
export const worktreeDiscoveryStats = { spawns: 0 };

const discoveryCache = new Map<string, { readonly roots: string[]; readonly at: number }>();
const discoveryFailures = new Map<string, number>();

/**
 * Both memos measure elapsed time against the caller's clock. A NEGATIVE
 * elapsed means this caller's clock disagrees with the one that wrote the
 * entry (a test seam, or an injected budget clock), so the entry is treated as
 * expired and the answer is re-resolved rather than honoured against a
 * different time base.
 */
const withinTtl = (recordedAt: number, now: number, ttlMs: number): boolean => {
  const elapsed = now - recordedAt;
  return elapsed >= 0 && elapsed < ttlMs;
};

/** Forgets both the successful and the failed discoveries. Tests only. */
export function resetWorktreeDiscoveryCache(): void {
  discoveryCache.clear();
  discoveryFailures.clear();
}

/**
 * The main checkout plus every worktree `git worktree list --porcelain -z`
 * reports for `root`, capped at `limit`. `-z` (NUL-delimited) avoids any
 * quoting/escaping of path bytes that line-based porcelain output applies.
 * Any git failure (absent binary, not a repository, timeout) returns `[]`:
 * this is a fallback only, never the primary path. The deadline is checked
 * with a SINGLE `clock()` call before deciding whether to invoke git at all,
 * so a deadline that expires between the check and the read can never turn
 * into a zero (unbounded) `execFileSync` timeout.
 *
 * ISS-1211 gate: the result is memoized per root, for a SHORT TTL in both
 * directions (success and failure). The worktree LIST is what is cached, never
 * a verdict about any root's contents, so every caller still re-checks safety
 * and identity at use. The memo is what lets the boundary-ledger routing and
 * the presence walk share one spawn on a path (`handleSessionIntel`) that
 * reaches both; the TTL is what keeps a worktree added after the first listing
 * from being invisible for the life of a long-lived server. A deadline that is
 * already spent still returns `[]` before the memo is consulted: the contract
 * is "no work now", and a caller that had no budget gets no answer rather than
 * a cheaper one it did not ask for.
 */
export function discoverWorktreeRoots(root: string, opts: WorktreeWalkOptions & { readonly limit?: number } = {}): string[] {
  const clock = opts.clock ?? Date.now;
  const now = clock();
  const remaining = opts.deadline !== undefined ? opts.deadline - now : GIT_TIMEOUT_MS_DEFAULT;
  if (remaining <= 0) return [];
  const limit = opts.limit ?? WORKTREE_DISCOVERY_DEFAULT_LIMIT;
  if (limit <= 0) return [];
  const cached = discoveryCache.get(root);
  if (cached !== undefined && withinTtl(cached.at, now, WORKTREE_DISCOVERY_SUCCESS_TTL_MS)) return cached.roots.slice(0, limit);
  const failedAt = discoveryFailures.get(root);
  if (failedAt !== undefined && withinTtl(failedAt, now, WORKTREE_DISCOVERY_FAILURE_TTL_MS)) return [];
  let out: string;
  worktreeDiscoveryStats.spawns++;
  try {
    out = execFileSync("git", ["-C", root, "worktree", "list", "--porcelain", "-z"], {
      encoding: "utf-8",
      timeout: Math.min(GIT_TIMEOUT_MS_DEFAULT, remaining),
      maxBuffer: WORKTREE_DISCOVERY_MAX_BUFFER,
      // This runs on every "no record here" miss across every project, most
      // of which are not worktrees (or not git repos at all): git's own
      // "fatal: not a git repository" must never leak to the real process
      // stderr the way an ad hoc CLI git invocation's would.
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    discoveryFailures.set(root, now);
    return [];
  }
  const roots: string[] = [];
  for (const field of out.split("\0")) {
    if (!field.startsWith("worktree ")) continue;
    roots.push(field.slice("worktree ".length));
    if (roots.length >= WORKTREE_DISCOVERY_MAX_ROOTS) break;
  }
  if (roots.length === 0) {
    discoveryCache.delete(root);
    discoveryFailures.set(root, now);
    return [];
  }
  discoveryCache.set(root, { roots, at: now });
  discoveryFailures.delete(root);
  return roots.slice(0, limit);
}

export interface CandidateIdentity {
  readonly dev: number;
  readonly ino: number;
}

export interface SafeRootOptions {
  /** The directory under `.story/telemetry/` the no-symlink chain is checked down to. */
  readonly subdir: string;
  /**
   * Require `.story/` to already exist. The presence walk does not (it only
   * ever reads, and an absent directory simply misses); the boundary ledger
   * does, because it WRITES and must never seed `.story/` in a checkout that
   * is not a storybloq project.
   */
  readonly requireStory?: boolean;
}

const PRESENCE_ROOT: SafeRootOptions = { subdir: "presence" };

/**
 * A candidate root is safe to read from when it is itself a real directory
 * (not a symlink -- a registered worktree path can be replaced after
 * registration) AND no component from the candidate down through
 * `.story/telemetry/<subdir>` is a symlink (reusing `assertNoSymlinkOnPath`,
 * the same no-follow chain check `scripts/sync-plugin-skill.ts` already
 * relies on). The identity captured here is the SAME `lstatSync` call used
 * for the symlink check, so capture and validation happen atomically.
 */
export function isSafeCandidateRoot(candidate: string, opts: SafeRootOptions = PRESENCE_ROOT): { ok: true; identity: CandidateIdentity } | { ok: false } {
  try {
    const st = fs.lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false };
    if (opts.requireStory === true && directoryIdentity(join(candidate, ".story")) === null) return { ok: false };
    assertNoSymlinkOnPath(candidate, join(candidate, ".story", "telemetry", opts.subdir));
    return { ok: true, identity: { dev: st.dev, ino: st.ino } };
  } catch {
    return { ok: false };
  }
}

/**
 * Identity of a root the CALLER owns, following symlinks deliberately: it is
 * the caller's own trusted argument, not a walked candidate, so this is
 * identity lookup and not the untrusted-candidate symlink walk
 * `isSafeCandidateRoot` guards. `git worktree list` reports realpaths, so a
 * root reached through a symlinked ancestor (macOS resolves its own tmpdir
 * through `/private`) would never string-match its own entry.
 */
export function trustedRootIdentity(root: string): CandidateIdentity | null {
  try {
    const st = fs.statSync(root);
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

export const sameIdentity = (a: CandidateIdentity | null, b: CandidateIdentity | null): boolean =>
  a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;

/**
 * Re-runs the exact same safety check and additionally requires the
 * identity to be unchanged since discovery. Mirrors the inode-swap guard
 * already established in `core/limit-lock.ts` (capture an inode, re-check
 * it immediately before a security-relevant operation, refuse on mismatch):
 * this narrows, but does not eliminate, the filesystem TOCTOU window between
 * discovery and use, which is this codebase's already-accepted posture.
 */
export function revalidateCandidateIdentity(candidate: string, expected: CandidateIdentity, opts: SafeRootOptions = PRESENCE_ROOT): boolean {
  const check = isSafeCandidateRoot(candidate, opts);
  return check.ok && sameIdentity(check.identity, expected);
}

export interface WorktreePresenceMatch {
  readonly root: string;
  readonly record: SessionPresence;
  readonly identity: CandidateIdentity;
}

/**
 * Walks `root`'s worktree candidates (skipping `root` itself) looking for a
 * presence record for `sessionId`. Self is excluded by IDENTITY (dev/ino),
 * not by string comparison: `git worktree list` reports its own realpath,
 * so a `root` reached through a symlinked ancestor (a common case -- macOS
 * resolves its own tmpdir through `/private`) would never string-match its
 * own entry and would waste a walk slot re-considering itself. `fs.statSync`
 * on `root` follows symlinks deliberately here: `root` is the caller's own
 * trusted argument, not a walked candidate, so this is identity lookup, not
 * the untrusted-candidate symlink walk `isSafeCandidateRoot` guards.
 *
 * Exact-session-id matching by construction: `readPresenceRecord` always
 * targets `presenceFileBase(sessionId)` specifically, never lists a
 * directory and grabs the first file -- so a candidate holding a DIFFERENT
 * session's record is never mistaken for a match. Returns the first match
 * with its discovery-time identity, or `null`. Find only: never creates
 * anything.
 */
export function findPresenceRecordAcrossWorktrees(root: string, sessionId: string, opts: WorktreeWalkOptions = {}): WorktreePresenceMatch | null {
  const clock = opts.clock ?? Date.now;
  const rootIdentity = trustedRootIdentity(root);
  const candidates = discoverWorktreeRoots(root, opts);
  for (const candidate of candidates) {
    if (opts.deadline !== undefined && clock() >= opts.deadline) return null;
    const safe = isSafeCandidateRoot(candidate);
    if (!safe.ok) continue;
    if (sameIdentity(safe.identity, rootIdentity)) continue;
    const record = readPresenceRecord(candidate, sessionId);
    if (record) return { root: candidate, record, identity: safe.identity };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Caller binding
// ---------------------------------------------------------------------------

export interface CallerBinding {
  readonly sessionId: string | null;
  /** True only when every binding rule holds: record exists, not ended, live non-null era equal to the record's. */
  readonly bound: boolean;
  readonly era: string | null;
  readonly check: ProcessCheck;
  readonly reason: string;
  /** The root the caller's record was actually found under: `root` itself, a worktree found by `walk`, or null when unbound/nothing found. */
  readonly recordRoot: string | null;
  /** Populated only when `recordRoot` came from the worktree walk (never for a record found directly under `root`, which is the MCP server's own pre-existing trust boundary). */
  readonly recordRootIdentity: CandidateIdentity | null;
}

/**
 * `walk` is STRICTLY OPT-IN: `undefined` (every existing 2-3 arg call site)
 * takes zero fallback code path -- behavior is byte-identical to before
 * ISS-1185. Only an explicit object (even `{}`) turns the worktree fallback
 * on, and only when the direct read under `root` misses.
 */
export function resolveCallerBinding(root: string | null, explicitTaskId?: string | null, resolver: ProcessEraResolver = processEra, walk?: WorktreeWalkOptions): CallerBinding {
  if (currentStorybloqClient() !== "claude") return { sessionId: null, bound: false, era: null, check: "unverifiable", reason: "client is not Claude", recordRoot: null, recordRootIdentity: null };
  const sessionId = currentClientTaskId(explicitTaskId);
  if (!sessionId) return { sessionId: null, bound: false, era: null, check: "unverifiable", reason: "no caller session id", recordRoot: null, recordRootIdentity: null };
  const era = resolver.current();
  if (!root) return { sessionId, bound: false, era: era?.id ?? null, check: "unverifiable", reason: "no project", recordRoot: null, recordRootIdentity: null };
  let record = readPresenceRecord(root, sessionId);
  let recordRoot: string | null = record ? root : null;
  let recordRootIdentity: CandidateIdentity | null = null;
  if (!record && walk !== undefined) {
    const match = findPresenceRecordAcrossWorktrees(root, sessionId, walk);
    if (match) {
      record = match.record;
      recordRoot = match.root;
      recordRootIdentity = match.identity;
    }
  }
  if (!record) return { sessionId, bound: false, era: era?.id ?? null, check: "unverifiable", reason: "no presence record for the caller", recordRoot: null, recordRootIdentity: null };
  if (record.endedAt !== null) return { sessionId, bound: false, era: era?.id ?? null, check: "unverifiable", reason: "caller session has ended", recordRoot, recordRootIdentity };
  if (!era) return { sessionId, bound: false, era: null, check: "unverifiable", reason: "process era unknown", recordRoot, recordRootIdentity };
  const check = resolver.revalidate();
  if (check !== "live") return { sessionId, bound: false, era: era.id, check, reason: `process era ${check}`, recordRoot, recordRootIdentity };
  if (record.sessionIntel?.era !== era.id) return { sessionId, bound: false, era: era.id, check, reason: "record era differs from the live process era", recordRoot, recordRootIdentity };
  return { sessionId, bound: true, era: era.id, check, reason: "bound", recordRoot, recordRootIdentity };
}

// ---------------------------------------------------------------------------
// Pending compaction events
// ---------------------------------------------------------------------------

export const PENDING_SUBDIR = "session-intel-pending";
export const PENDING_MAX_LISTED = 32;
export const PENDING_TMP_STALE_MS = 60_000;
const PENDING_MAX_BYTES = 4096;

export interface PendingEvent {
  readonly eventId: string;
  readonly era: string | null;
  readonly at: string;
}

function pendingDirFor(root: string, sessionId: string, create: boolean): string | null {
  const base = create ? ensureTelemetrySubdir(root, PENDING_SUBDIR) : telemetrySubdirIfPresent(root, PENDING_SUBDIR);
  if (!base) return null;
  const dir = join(base, presenceFileBase(sessionId));
  if (directoryIdentity(dir) === null) {
    if (!create) return null;
    try { fs.mkdirSync(dir); } catch { /* identity check decides */ }
    if (directoryIdentity(dir) === null) return null;
  }
  return dir;
}

/**
 * Publishes an immutable pending file atomically: write + fsync to a `.tmp`
 * name, `link` to the final name (no replace; EEXIST with identical content
 * is success), unlink the tmp. Readers never open `.tmp` names.
 */
export function markCompactPending(root: string, sessionId: string, event: PendingEvent): boolean {
  const dir = pendingDirFor(root, sessionId, true);
  if (!dir) return false;
  const safeId = event.eventId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  const final = join(dir, `${event.at.replace(/[^0-9TZ.:-]/g, "")}-${safeId}.json`);
  const tmp = join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  const text = JSON.stringify(event) + "\n";
  const identity = directoryIdentity(dir);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeFileSync(fd, text, "utf-8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    try {
      fs.linkSync(tmp, final);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") return false;
      return readBoundedNoFollow(final, PENDING_MAX_BYTES) === text;
    }
  } catch {
    return false;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    removeRegularFile(dir, tmp, identity);
  }
}

export interface PendingListing {
  readonly complete: boolean;
  readonly files: ReadonlyArray<{ readonly name: string; readonly path: string; readonly event: PendingEvent | null; readonly mtimeMs: number }>;
}

const EMPTY_LISTING: PendingListing = { complete: true, files: [] };

/**
 * Lists the pending directory. `sweepTmp` removes stale `.tmp-*` leftovers
 * (locked callers only); a peek never mutates anything.
 */
function listPending(dir: string, now: number, identity: { dev: number; ino: number }, sweepTmp: boolean): PendingListing {
  let names: string[];
  try {
    const dirents = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile());
    for (const e of dirents) {
      if (!sweepTmp || !e.name.startsWith(".tmp-")) continue;
      try {
        const st = fs.lstatSync(join(dir, e.name));
        if (st.isFile() && now - st.mtimeMs > PENDING_TMP_STALE_MS) removeRegularFile(dir, join(dir, e.name), identity);
      } catch { /* gone */ }
    }
    names = dirents.filter((e) => e.name.endsWith(".json")).map((e) => e.name).sort();
  } catch {
    return { complete: false, files: [] };
  }
  const complete = names.length <= PENDING_MAX_LISTED;
  const files = names.slice(0, PENDING_MAX_LISTED).map((name) => {
    const path = join(dir, name);
    let mtimeMs = now;
    try { mtimeMs = fs.lstatSync(path).mtimeMs; } catch { /* keep now */ }
    const text = readBoundedNoFollow(path, PENDING_MAX_BYTES);
    let event: PendingEvent | null = null;
    if (text !== null) {
      try {
        const raw = JSON.parse(text) as Record<string, unknown>;
        if (raw && typeof raw.at === "string" && Number.isFinite(Date.parse(raw.at)) && typeof raw.eventId === "string") {
          event = { eventId: raw.eventId, era: typeof raw.era === "string" ? raw.era : null, at: raw.at };
        }
      } catch { /* unparsable */ }
    }
    return { name, path, event, mtimeMs };
  });
  return { complete, files };
}

interface ResolvedPending {
  readonly dir: string | null;
  readonly identity: { dev: number; ino: number } | null;
  readonly listing: PendingListing;
}

/**
 * Resolves the pending directory AND lists it in one step. Locked callers
 * call this INSIDE the lock so a directory created (and an event published)
 * while the lock was awaited is seen; a cached "absent" from before the
 * lock is never trusted.
 */
function resolvePending(root: string, sessionId: string, now: number, sweepTmp: boolean): ResolvedPending {
  const dir = pendingDirFor(root, sessionId, false);
  const identity = dir ? directoryIdentity(dir) : null;
  return { dir, identity, listing: dir && identity ? listPending(dir, now, identity, sweepTmp) : EMPTY_LISTING };
}

/** Non-mutating view of the pending set, for read-only computation. */
export function peekPending(root: string, sessionId: string, now: number): PendingListing {
  return resolvePending(root, sessionId, now, false).listing;
}

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

export type Reconciliation = "complete" | "incomplete";

export interface ReconcileInput {
  readonly root: string;
  readonly sessionId: string;
  readonly cfg: SessionIntelConfig;
  /** Boundaries the entry point's own tail scan saw (ascending). */
  readonly tailBoundaries: readonly TranscriptBoundary[];
  /** ISS-1565: where that scan ended. Without it the tail is used nowhere. */
  readonly tailPlace?: TranscriptPlace | null;
  /** Authorized transcript path for the read from the boundary cursor, if any. */
  readonly transcriptPath: string | null;
  readonly now: number;
  /** ISS-1565: what the caller proved. Left out by a caller that has nothing for the boundary ledger. */
  readonly caller?: BoundaryCaller;
}

/** ISS-1565: what decides, with the locked record, whether a caller may move the cursor and offer boundaries. */
export interface BoundaryCaller {
  /** The proven era of the caller's own live process, or null. */
  readonly era: string | null;
  /** False for a scan with a gap in front (`--full` over its budget). */
  readonly authoritative: boolean;
  /** Set for a record found by the worktree walk: checked again before each write. */
  readonly rootIdentity?: CandidateIdentity | null;
}

const tsOf = (iso: string) => Date.parse(iso);

/**
 * ISS-1428: what a compaction reset says about the era it ends. The catch-up
 * notice is owed when the record has no handover rule, the ending era had no
 * stamp for it (judged before the reset) and it reached the imperative line
 * (a band mark, or a last sample at imperative or compact-needed) or passed
 * every forecast (ISS-1541, `spanOwes`). That is the one catch-up from here
 * on, for the compaction that just happened: an older, unanswered one goes
 * into it. An era that owes nothing itself carries the older one over.
 */
export function owedAfterEra(intel: SessionIntelPresence, boundaryAt: string): SessionIntelOwed | null {
  if (intel.rule !== null || stampedThisEra(intel)) return null;
  const raw = intel.lastSample?.rawState ?? null;
  const reached = intel.spanOwes || intel.lastImperativeEmittedAt !== null || intel.compactNeededEmittedAt !== null || raw === "imperative" || raw === "compact-needed";
  return reached ? { boundaryAt, eraStartAt: intel.lastBoundaryAt ?? intel.capturedAt } : intel.owed;
}

/** Applies a boundary newer than `lastBoundaryAt`. Idempotent. Pure. */
export function applyBoundaryReset(intel: SessionIntelPresence, ts: string): SessionIntelPresence {
  if (intel.lastBoundaryAt !== null && tsOf(ts) <= tsOf(intel.lastBoundaryAt)) return intel;
  const handoverAfter = intel.handoverWrittenAt !== null && tsOf(intel.handoverWrittenAt) >= tsOf(ts);
  return {
    ...intel,
    lastBoundaryAt: ts,
    epoch: { kind: "observed", at: ts },
    revision: intel.revision + 1,
    lastSample: null,
    handoverWrittenAt: handoverAfter ? intel.handoverWrittenAt : null,
    tokensAtHandover: handoverAfter ? intel.tokensAtHandover : null,
    handoverBoundaryAt: handoverAfter ? ts : null,
    handoverStampBinding: handoverAfter ? intel.handoverStampBinding : null,
    handoverFile: handoverAfter ? intel.handoverFile : null,
    coveredBy: handoverAfter ? intel.coveredBy : null,
    // A new compaction is a new era: each band may be noticed once again.
    lastImperativeEmittedAt: null,
    compactNeededEmittedAt: null,
    noticeTokens: null,
    disproof: null,
    owed: handoverAfter ? null : owedAfterEra(intel, ts),
    spanOwes: false,
    policyGen: intel.policyGen + 1,
  };
}

/** An expired pending with its boundary out of reach: assumed identity, everything from before it cleared. */
export function applyAssumedReset(intel: SessionIntelPresence, at: string): SessionIntelPresence {
  if (intel.lastBoundaryAt !== null && tsOf(at) <= tsOf(intel.lastBoundaryAt)) return intel;
  return {
    ...intel,
    lastBoundaryAt: at,
    epoch: { kind: "assumed", at },
    revision: intel.revision + 1,
    lastSample: null,
    handoverWrittenAt: null,
    tokensAtHandover: null,
    handoverBoundaryAt: null,
    handoverStampBinding: null,
    handoverFile: null,
    coveredBy: null,
    lastImperativeEmittedAt: null,
    compactNeededEmittedAt: null,
    noticeTokens: null,
    disproof: null,
    owed: owedAfterEra(intel, at),
    spanOwes: false,
    policyGen: intel.policyGen + 1,
  };
}

/**
 * The reconciliation steps, pure over an already-listed pending set and an
 * already-found newest boundary. Returns the reconciled subtree, the files
 * to unlink AFTER the record is written, and whether anything remains.
 *
 * Era isolation: a pending event may block or reset the record only when
 * its era is non-null and equals the record's era. A null-era or foreign-era
 * file (an earlier process of a resumed session, an install without
 * CLAUDE_PID) is stale cleanup: unlinked, never counted, never applied.
 */
export function reconcileIntel(
  intel: SessionIntelPresence,
  newestBoundary: TranscriptBoundary | null,
  listing: PendingListing,
  cfg: SessionIntelConfig,
  now: number,
): { intel: SessionIntelPresence; unlink: string[]; remaining: number; status: Reconciliation } {
  let next = intel;
  if (newestBoundary) next = applyBoundaryReset(next, newestBoundary.timestamp);
  const unlink: string[] = [];
  let remaining = 0;
  for (const f of listing.files) {
    if (f.event === null) {
      // Unparsable: pending while young, unlinked once past the TTL.
      if (now - f.mtimeMs > cfg.compactPendingTtlMs) unlink.push(f.path);
      else remaining++;
      continue;
    }
    if (f.event.era === null || intel.era === null || f.event.era !== intel.era) {
      unlink.push(f.path); // foreign or unattributed: cannot describe this era
      continue;
    }
    if (next.lastBoundaryAt !== null && tsOf(f.event.at) <= tsOf(next.lastBoundaryAt)) {
      unlink.push(f.path); // resolved by a boundary at or after it
      continue;
    }
    if (now - tsOf(f.event.at) > cfg.compactPendingTtlMs) {
      next = applyAssumedReset(next, f.event.at);
      unlink.push(f.path);
      continue;
    }
    remaining++;
  }
  const status: Reconciliation = listing.complete && remaining === 0 ? "complete" : "incomplete";
  return { intel: next, unlink, remaining, status };
}

/** ISS-1565: why a caller has nothing to do for the boundary ledger. */
export type BoundaryRefusal =
  | "transcript not read"
  | "not reconciled"
  | "partial scan"
  | "process not proven"
  | "session ended"
  | "another process's record"
  | "marks not listed"
  | "moved by another caller"
  | "transcript changed during the call";

/**
 * ISS-1565: what the first write leaves for the ledger step
 * (`boundary-step.ts`), which runs behind the caller's own work and without
 * the record's lock.
 */
export interface OpenBoundaryWork {
  readonly root: string;
  readonly rootIdentity: CandidateIdentity | null;
  readonly sessionId: string;
  readonly era: string;
  readonly transcriptPath: string;
  readonly look: ForwardScan;
  /** What the tail shows, with the place of its own read: the tail can lie behind the end of `look`. */
  readonly tail: { readonly boundaries: readonly TranscriptBoundary[]; readonly place: TranscriptPlace } | null;
  /** The cursor as the first write left it: the second one only replaces this value. */
  readonly left: SessionIntelBoundaryCursor;
  /** The cursor once the ledger has the stretch. Null when the stretch had no boundary: `left` is at its end. */
  readonly settled: SessionIntelBoundaryCursor | null;
  /** Which attempt this is, 1 to `MAX_BOUNDARY_ATTEMPTS`; 0 without a boundary in the stretch. */
  readonly attempt: number;
  /** The boundary this last attempt gives up if the step fails. */
  readonly lastChanceFor: string | null;
  readonly perSession: number;
  readonly now: number;
}

export interface ReconcileOutcome {
  readonly status: Reconciliation;
  readonly enrichment: EnrichmentOutcome | null;
  readonly reason: string | null;
  /** ISS-1565: the read from the cursor, null when the transcript was not read. */
  readonly look: ForwardScan | null;
  readonly open: OpenBoundaryWork | null;
  /** Why `open` is null; null when it is not, or when there was nothing to offer. */
  readonly refusal: BoundaryRefusal | null;
}

/** ISS-1565: all six fields; null equals null. */
export function sameBoundaryCursor(a: SessionIntelBoundaryCursor | null, b: SessionIntelBoundaryCursor | null): boolean {
  if (a === null || b === null) return a === b;
  return a.offset === b.offset && a.sha256 === b.sha256 && a.incarnation === b.incarnation
    && a.insideLine === b.insideLine && a.model === b.model && a.tries === b.tries;
}

function newestOf(boundaries: ReadonlyArray<TranscriptBoundary | null | undefined>): TranscriptBoundary | null {
  let newest: TranscriptBoundary | null = null;
  for (const b of boundaries) if (b && (newest === null || tsOf(b.timestamp) > tsOf(newest.timestamp))) newest = b;
  return newest;
}

/**
 * Runs reconciliation under the presence lock. `budgetMs` is TRY (0) for
 * samplers and bounded-blocking for lifecycle hooks. Busy lock = incomplete.
 * The pending directory is RESOLVED AND LISTED INSIDE the lock (a PreCompact
 * that created the directory and published while the lock was awaited is
 * seen). The record is written FIRST; resolved and expired files are unlinked
 * only after the write.
 *
 * ISS-1565: the transcript is read forward from the record's boundary cursor
 * before the lock, and the locked write takes what that found only when the
 * file and the cursor are still the ones that were read. The tail and the look
 * back at the last 4 MiB are held to the same: a boundary that is no longer in
 * the file resets nothing and is offered nowhere. The write follows the newest
 * boundary known, and for a caller that may use the boundary ledger it
 * moves the cursor: past a stretch without a boundary, otherwise up to the
 * first boundary's record, one attempt counted. What is left then is handed out
 * as `open`; the cursor passes a boundary only in the ledger step's own write.
 *
 * Any change of the cursor makes it another value, so of several callers that
 * read from the same one exactly one goes on. A caller that reads after that
 * one's first write and before its second takes the boundary over, and counts
 * an attempt although nothing failed. That is harmless: the step of the last
 * attempt runs like any other, and a boundary is given up only when that step
 * fails.
 */
export function reconcileUnderLock(input: ReconcileInput, budgetMs: number): ReconcileOutcome {
  const { root, sessionId, transcriptPath, caller } = input;
  const seen = transcriptPath ? readPresenceRecord(root, sessionId)?.sessionIntel?.boundaryCursor ?? null : null;
  const look = transcriptPath ? scanForward({ path: transcriptPath, sessionId, cursor: seen }) : null;
  const back = look !== null && !look.reachedEnd
    ? scanBackwardForBoundary({ path: transcriptPath!, sessionId, era: null, revisionSeen: null, epochSince: null })
    : null;

  if (caller?.rootIdentity && !revalidateCandidateIdentity(root, caller.rootIdentity)) {
    return { status: "incomplete", enrichment: null, reason: "candidate root changed since discovery", look, open: null, refusal: "not reconciled" };
  }

  let ended = false;
  let refusal: BoundaryRefusal | null = null;
  let open: OpenBoundaryWork | null = null;
  let unlink: string[] = [];
  let status: Reconciliation = "incomplete";
  let locked: ResolvedPending = { dir: null, identity: null, listing: EMPTY_LISTING };
  const enrichment = applyPresenceEnrichment(root, sessionId, budgetMs, "session-intel", (base) => {
    // A session can end while its lock is awaited, and nothing of it comes back.
    ended = base.endedAt !== null;
    if (ended) return ABORT_ENRICHMENT;
    const current = base.sessionIntel ?? emptySessionIntel();
    locked = resolvePending(root, sessionId, input.now, true);
    // In here, because the lock can take as long as a lifecycle hook waits.
    const [lookHolds, tailHolds, backHolds] = transcriptPath ? placesStillHold(transcriptPath, [look?.end, input.tailPlace, back?.place]) : [];
    const tail = tailHolds && input.tailBoundaries.length > 0 ? { boundaries: input.tailBoundaries, place: input.tailPlace! } : null;
    const stale: BoundaryRefusal | null = look === null ? "transcript not read"
      : !lookHolds ? "transcript changed during the call"
        : !sameBoundaryCursor(current.boundaryCursor, seen) ? "moved by another caller" : null;
    const newest = newestOf([...(tail?.boundaries ?? []), ...(stale === null ? [...look!.boundaries, backHolds ? back!.boundary : null] : [])]);
    const r = reconcileIntel(current, newest, locked.listing, input.cfg, input.now);
    unlink = r.unlink;
    status = r.status;
    refusal = !caller || caller.era === null ? "process not proven"
      : current.era !== caller.era ? "another process's record"
        : !caller.authoritative ? "partial scan"
          : !locked.listing.complete ? "marks not listed" : stale;
    if (refusal !== null) return r.intel !== current ? { ...base, sessionIntel: r.intel } : base;

    const { boundaries, first, end } = look!;
    // A count belongs to the record the cursor stands in front of, so a new start has none.
    const attempt = first === null ? 0 : (look!.restarted === null ? seen!.tries : 0) + 1;
    const last = attempt === MAX_BOUNDARY_ATTEMPTS;
    const settled: SessionIntelBoundaryCursor = { ...end, tries: 0 };
    // The last attempt leaves the cursor behind its boundary, so that even a
    // caller killed in its step ends that boundary's attempts.
    const left = first === null ? settled : last ? { ...first.behind, tries: 0 } : { ...first.at, tries: attempt };
    if (boundaries.length > 0 || tail !== null) {
      open = {
        root, rootIdentity: caller!.rootIdentity ?? null, sessionId, era: caller!.era!, transcriptPath: transcriptPath!,
        look: look!, tail, left, settled: first === null ? null : settled, attempt,
        lastChanceFor: last ? boundaries[0]!.timestamp : null, perSession: input.cfg.boundarySampleCount, now: input.now,
      };
    }
    return { ...base, sessionIntel: { ...r.intel, boundaryCursor: left } };
  }, () => new Date(input.now));

  if (ended) return { status: "incomplete", enrichment, reason: "caller session has ended", look, open: null, refusal: "session ended" };
  if (enrichment.status !== "written") {
    return { status: "incomplete", enrichment, reason: `presence write ${enrichment.status}`, look, open: null, refusal: "not reconciled" };
  }
  if (locked.dir && locked.identity) for (const path of unlink) removeRegularFile(locked.dir, path, locked.identity);
  return { status, enrichment, reason: status === "incomplete" ? "pending compaction events remain" : null, look, open, refusal };
}

/**
 * ISS-1565: the second write, one try for the lock. It moves the cursor only
 * when it still is the one this caller's first write left: any other value is
 * another caller's, with a count that is not this one's to touch.
 */
export function settleBoundaryCursor(work: OpenBoundaryWork, settled: SessionIntelBoundaryCursor): "settled" | "moved" | "not written" {
  let moved = false;
  const outcome = applyPresenceEnrichment(work.root, work.sessionId, TRY_LOCK_BUDGET_MS, "session-intel", (base) => {
    const intel = base.sessionIntel;
    if (!intel || !sameBoundaryCursor(intel.boundaryCursor, work.left)) { moved = true; return ABORT_ENRICHMENT; }
    return { ...base, sessionIntel: { ...intel, boundaryCursor: settled } };
  }, () => new Date(work.now));
  return outcome.status === "written" ? "settled" : moved ? "moved" : "not written";
}

// ---------------------------------------------------------------------------
// Persistence rule
// ---------------------------------------------------------------------------

export type PersistOutcome =
  /**
   * `sample` is the verdict as it was computed against the locked record.
   * ISS-1197: the caller must report THIS rather than recompute from `intel`,
   * whose re-arm latches already record that this sample fired.
   */
  | { readonly status: "accepted"; readonly intel: SessionIntelPresence; readonly sample: TokenPressureSample }
  | { readonly status: "rejected"; readonly reason: string }
  /**
   * Not persisted. `validated` is true only when the locked checks RAN and
   * passed (the write itself failed afterwards): the evidence stands. False
   * means the lock was never acquired: nothing about the sample is proven.
   */
  | { readonly status: "skipped"; readonly reason: string; readonly validated: boolean };

export interface PersistInput {
  readonly root: string;
  readonly sessionId: string;
  readonly sample: TokenPressureSample;
  readonly transcriptPath: string;
  readonly cfg: SessionIntelConfig;
  readonly now: number;
  /** Resolves the sample again, against the record as it is under the lock. */
  readonly resolve: (record: SessionIntelPresence) => SampleResolution;
}

/**
 * ISS-1541: one count, judged against one record, once: what that record has
 * disproven with it, and the forecast that is left. `sample` puts the bands
 * and the suppression of a record on it. The heal and the settled disproof
 * leave the forecast as it is, so the record they give needs no second one.
 */
export interface SampleResolution {
  /** What the record's disproof becomes. */
  readonly disproof: SessionIntelDisproof | null;
  readonly sample: (record: SessionIntelPresence | null) => TokenPressureSample;
}

/** The compact form kept on the record. */
export function compactSample(s: TokenPressureSample): SessionIntelSample {
  return {
    sampledAt: s.sampledAt,
    sampledBy: s.sampledBy,
    state: s.state,
    rawState: s.rawState,
    pct: s.pct,
    contextTokens: s.contextTokens,
    ceiling: s.ceiling.ceiling,
    ceilingSource: s.ceiling.source,
    ceilingConfidence: s.ceiling.confidence,
    observation: s.observation,
    imperativeSince: s.imperativeSince,
    suppressedBy: s.suppressedBy,
    // T-501: the INPUTS, not the decision -- so a later render decides under
    // whatever `recommendedWindowMax` is configured then. Null when nothing
    // was resolved, which keeps an unresolved input off the record entirely.
    usageInput: s.usageInput.window === null && s.usageInput.source === null && s.oneMillionFlag === null
      ? null
      : { window: s.usageInput.window, source: s.usageInput.source, oneMillionFlag: s.oneMillionFlag },
    disproven: s.ceiling.disproven,
    policy: SAMPLE_POLICY,
  };
}

/** Pure acceptance decision given the record and the current file identity. Exported for tests. */
export function judgeSample(
  intel: SessionIntelPresence,
  sample: TokenPressureSample,
  file: { incarnation: string | null; size: number | null; baselineOk: boolean; incomingOk: boolean },
): { verdict: "accept" | "reject"; reason: string; bumpRevision: boolean } {
  const obs = sample.observation;
  if (obs.era === null || intel.era === null || obs.era !== intel.era) return { verdict: "reject", reason: "era mismatch or null", bumpRevision: false };
  if (!obs.authoritative) return { verdict: "reject", reason: "non-authoritative scan", bumpRevision: false };
  if (obs.revisionSeen !== intel.revision) return { verdict: "reject", reason: `stale revision ${obs.revisionSeen} (record ${intel.revision})`, bumpRevision: false };
  if (file.incarnation === null || file.size === null) return { verdict: "reject", reason: "transcript unreadable at persist", bumpRevision: false };
  if (obs.incarnation !== file.incarnation) return { verdict: "reject", reason: "transcript incarnation replaced", bumpRevision: false };
  // BASELINE: has the file been truncated or rewritten since the record's own anchor?
  if (intel.incarnation === file.incarnation && (file.size < intel.consumedOffset || !file.baselineOk)) {
    return { verdict: "reject", reason: "baseline anchor broken (truncated or rewritten)", bumpRevision: true };
  }
  // INCOMING: does the observation still describe the file?
  if (file.size < obs.consumedOffset || file.size < obs.sizeAtOpen || !file.incomingOk) {
    return { verdict: "reject", reason: "observation anchor broken since read", bumpRevision: true };
  }
  if (intel.incarnation === file.incarnation && obs.consumedOffset < intel.consumedOffset) {
    return { verdict: "reject", reason: "older by byte offset", bumpRevision: false };
  }
  return { verdict: "accept", reason: "accepted", bumpRevision: false };
}

/**
 * ISS-1428: the heal. A compaction that leaves no boundary record (no
 * PreCompact hook, a boundary outside the tail window) would otherwise keep
 * the band marks and the stamp of an era that has ended and silence every
 * later one. It is decided by a fall in tokens and by nothing else, so a change
 * of thresholds, override or expected point never heals: a sample more than
 * `min(stepPct x point, handoverRearmStepCapTokens)` below the tokens a notice
 * was claimed on clears both marks, and one that far below the stamp's tokens
 * clears the stamp. Either advances `policyGen`; neither bumps the revision,
 * touches the epoch or sets `owed`. Pure.
 */
export function healStep(cfg: SessionIntelConfig, point: number | null): number {
  return point === null ? cfg.handoverRearmStepCapTokens : Math.min(cfg.stepPct * point, cfg.handoverRearmStepCapTokens);
}

/** ISS-1541: constants of the rule below, not settings. */
const PAST_HEAL_FLOOR = 40_000;
const PAST_HEAL_DROP = 25_000;

/**
 * ISS-1541: the fall that reads as a missed compaction while every forecast is
 * disproven. A count can fall by 50,000 tokens there without a compaction, so
 * the step above is too small, and no expected point says how large one is. A
 * compaction leaves little: the count must be under half of the highest
 * forecast (or under 40,000), and under the mark's own tokens by more than
 * 25,000, or by more than half of them when the mark is small. Both are
 * strict. This finds a probable compaction, not a proven one: a very large
 * fall without one opens the notice again.
 */
export function fellPastForecast(reference: number, tokens: number, disproven: number): boolean {
  return tokens < Math.max(disproven / 2, PAST_HEAL_FLOOR) && reference - tokens > Math.min(PAST_HEAL_DROP, reference / 2);
}

export function healIntel(intel: SessionIntelPresence, sample: TokenPressureSample, cfg: SessionIntelConfig): SessionIntelPresence {
  const tokens = sample.contextTokens;
  if (tokens === null) return intel;
  const step = healStep(cfg, sample.ceiling.ceiling);
  const past = sample.ceiling.ceiling === null && intel.disproof !== null ? sample.ceiling.disproven ?? intel.disproof.below : null;
  const fell = (reference: number) => (past === null ? reference - tokens > step : fellPastForecast(reference, tokens, past));
  let next = intel;
  if (intel.noticeTokens !== null && fell(intel.noticeTokens)) {
    next = { ...next, lastImperativeEmittedAt: null, compactNeededEmittedAt: null, noticeTokens: null };
  }
  if (intel.tokensAtHandover !== null && fell(intel.tokensAtHandover)) {
    next = { ...next, handoverWrittenAt: null, tokensAtHandover: null, handoverBoundaryAt: null, handoverStampBinding: null, handoverFile: null, coveredBy: null };
  }
  return next === intel ? intel : { ...next, policyGen: intel.policyGen + 1 };
}

export function persistSample(input: PersistInput): PersistOutcome {
  // Boxed so the closure's assignment is visible to the narrowing below.
  const box: { outcome: PersistOutcome } = { outcome: { status: "skipped", reason: "not attempted", validated: false } };
  const enrichment = applyPresenceEnrichment(input.root, input.sessionId, TRY_LOCK_BUDGET_MS, "session-intel", (base) => {
    const intel = base.sessionIntel ?? emptySessionIntel();
    const obs = input.sample.observation;
    // Binding revalidated against the LOCKED record: an ended session never persists.
    if (base.endedAt !== null) {
      box.outcome = { status: "rejected", reason: "caller session has ended" };
      return base;
    }
    // A compaction that became pending since reconciliation (or one that
    // reconciliation has not applied) means the sample may predate it. The
    // directory is resolved HERE, under the lock: it may not have existed
    // when this call began.
    const pending = resolvePending(input.root, input.sessionId, input.now, false).listing;
    const pend = reconcileIntel(intel, null, pending, input.cfg, input.now);
    if (!pending.complete || pend.remaining > 0 || pend.intel !== intel) {
      box.outcome = { status: "rejected", reason: "compaction pending: reconciliation required" };
      return base;
    }
    // Both anchors through ONE descriptor, then the pathname re-checked.
    const wantBaseline = intel.baselineAnchor !== null;
    const check = anchorsStillMatch(input.transcriptPath, wantBaseline ? [obs.anchor, intel.baselineAnchor!] : [obs.anchor]);
    const baseline = wantBaseline && intel.incarnation === check.incarnation ? check.ok[1]! : true;
    const judged = judgeSample(intel, input.sample, { incarnation: check.incarnation, size: check.size, baselineOk: baseline, incomingOk: check.ok[0]! && check.pathStillIdentifies });
    if (judged.verdict === "reject") {
      box.outcome = { status: "rejected", reason: judged.reason };
      if (!judged.bumpRevision) return base;
      return { ...base, sessionIntel: { ...intel, revision: intel.revision + 1, consumedOffset: 0, baselineAnchor: null, incarnation: check.incarnation, lastSample: null } };
    }
    // ISS-1428: the heal runs first, on the record the sample is written
    // into, then suppression is recomputed against the record as it is NOW
    // (a handover stamp that landed between compute and persist is
    // honoured). The epoch is owned by reconciliation, never by a sample.
    // ISS-1541: what is proven is settled on the locked record before that,
    // so a sample computed earlier heals by what a later one has proven.
    const resolved = input.resolve(intel);
    const proven: SessionIntelPresence = { ...intel, disproof: resolved.disproof };
    const healed = healIntel(proven, resolved.sample(proven), input.cfg);
    const recomputed = resolved.sample(healed);
    const stored = compactSample(recomputed);
    const next: SessionIntelPresence = {
      ...healed,
      transcriptPath: input.transcriptPath,
      consumedOffset: obs.consumedOffset,
      incarnation: obs.incarnation,
      baselineAnchor: obs.anchor,
      lastSample: stored,
      // An older catch-up that is still open does not stand for this span.
      spanOwes: healed.spanOwes || (isPastForecast(stored) && healed.rule === null && !stampedThisEra(healed)),
    };
    box.outcome = { status: "accepted", intel: next, sample: recomputed };
    return { ...base, sessionIntel: next };
  }, () => new Date(input.now));
  if (enrichment.status !== "written") {
    if (box.outcome.status === "rejected") return box.outcome;
    // "accepted" here means the checks passed and only the write failed.
    return { status: "skipped", reason: `presence write ${enrichment.status}`, validated: box.outcome.status === "accepted" };
  }
  return box.outcome;
}

// ---------------------------------------------------------------------------
// Handover stamp
// ---------------------------------------------------------------------------

export type HandoverStampOutcome = EnrichmentOutcome | { readonly status: "refused"; readonly reason: string };

/**
 * ISS-1197 commit 2: an out-parameter filled with the state of the sample the
 * stamp actually saw UNDER THE LOCK. The reply's continuation line depends on
 * it, and reading it from a second, unlocked read would pair a line with a
 * different sample than the one stamped -- the same hazard `tokensAtHandover`
 * is taken inside the lock to avoid.
 *
 * `null` means "say nothing new": no sample, a refusal that returned before
 * the sample was read, or a sample the gates below rejected. The caller keeps
 * its existing continuation line for null. Going neutral instead is not an
 * option -- ISS-1185 exists because agents stopped working without that line.
 */
export interface HandoverStampObservation {
  state: TokenPressureState | null;
  /**
   * ISS-1428: what the reply may say, all read from the record the stamp was
   * written into, under the same lock. `asked`: a band notice was delivered in
   * this era. `covers`: `eraCovered` holds. `pastCompact`: the stamp's tokens
   * are at or past the compact line. `tokens` and `point` are the stamp's;
   * the count can be known without a point (ISS-1541).
   */
  asked?: boolean;
  covers?: boolean;
  pastCompact?: boolean;
  /** ISS-1541: every forecast is disproven, so `point` is null although the count is known. */
  pastForecast?: boolean;
  tokens?: number | null;
  point?: number | null;
}

/**
 * The observation and the banner prefixed to the SAME response must not
 * contradict each other: `runMcpWriteTool` runs the handler first and the
 * banner second, so the banner describes a LATER measurement than the reply
 * line beneath it.
 *
 * The gate is reconciliation, and only reconciliation. An age gate was tried
 * and was itself the defect: context grows monotonically within an epoch and
 * `computeSample` never suppresses compact-needed, so an old stored
 * compact-needed re-samples to compact-needed when the banner refreshes --
 * and refusing to report it printed "held at advisory" directly under a
 * COMPACT-NEEDED banner, the exact contradiction the line exists to prevent.
 * What actually invalidates a sample is a compaction, and a compaction
 * publishes a pending event or a boundary that `reconcileIntel` catches. The
 * config travels for that call.
 */
export interface HandoverStampObserve {
  readonly out: HandoverStampObservation;
  readonly cfg: SessionIntelConfig;
}

/**
 * Stamps a handover on the CALLER's record under the binding rule,
 * revalidated against the locked record: the session must not have ended
 * and its era must be the caller's live (non-null) era. Never creates a
 * subtree for an unbound record.
 *
 * ISS-1263: `mode` "unbound-era" skips ONLY the era-equality check, for a
 * caller whose process era could not be proven (unknown, or unverifiable
 * under load) on a live record with the same session id. Every other refusal
 * stands. The stamp's identity then rests on the session id alone; its worst
 * case is one withheld imperative, where the missing stamp produced a flood.
 */
export interface HandoverStampWhat {
  /** The handover file the stamp is made for; null for a stamp with no file. */
  readonly handoverFile?: string | null;
  /** ISS-1428: `session alert --covered-by` text, stamped through this same write path. */
  readonly coveredBy?: string | null;
}

/**
 * The stamp's own record mutation, pure over the locked record: what
 * `stampHandover` writes, and what `session alert --covered-by` writes inside
 * its one locked write (ISS-1228: one write path). `refused` non-null means
 * nothing may be written for the stamp.
 */
export function stampIntoRecord(root: string, sessionId: string, base: SessionPresence, nowIso: string, now: number, expectedEra: string | null, tokensAtHandover: number | null, observe: HandoverStampObserve | undefined, mode: "bound" | "unbound-era", what: HandoverStampWhat): { readonly next: SessionPresence; readonly refused: string | null } {
  const intel = base.sessionIntel;
  if (!intel) return { next: base, refused: mode === "bound" ? "record era differs from the caller's live era" : "no session intel on the record" };
  if (mode === "bound" && (expectedEra === null || intel.era === null || intel.era !== expectedEra)) return { next: base, refused: "record era differs from the caller's live era" };
  if (base.endedAt !== null) return { next: base, refused: "caller session has ended" };
  const last = intel.lastSample;
  // Applied to the record as it is HERE, so the answer belongs to the sample
  // actually being stamped. The identity clause is not redundant with the
  // status: an expired pending event of this era takes the ASSUMED reset,
  // which reports "complete" while nulling the sample, and reporting the
  // pre-reset reading would describe a compaction that has already happened.
  // ISS-1541: of a sample that older rules judged only the count is told: that
  // is a fact, and the stamp keeps it. Its state and its point are not.
  const judged = currentSample(intel);
  let sampleHolds = false;
  if (observe && last) {
    const rec = reconcileIntel(intel, null, peekPending(root, sessionId, now), observe.cfg, now);
    sampleHolds = rec.status === "complete" && rec.intel.lastSample === last;
    if (sampleHolds && judged) observe.out.state = judged.state;
  }
  const stamped: SessionIntelPresence = {
    ...intel,
    handoverWrittenAt: nowIso,
    tokensAtHandover: tokensAtHandover ?? intel.lastSample?.contextTokens ?? null,
    handoverBoundaryAt: intel.lastBoundaryAt,
    handoverFile: what.handoverFile ?? null,
    coveredBy: what.coveredBy ?? null,
    handoverStampBinding: mode,
    // ISS-1428: a landed stamp settles the catch-up the previous era owed,
    // and the one the running span would owe (ISS-1541).
    owed: null,
    spanOwes: false,
    policyGen: intel.policyGen + 1,
  };
  // The stored sample is rewritten to its projected form in the same write,
  // so every reader drops to advisory at once when the stamp covers.
  const measured = judged !== null && judged.ceiling !== null;
  const covers = observe ? eraCovered(stamped, thresholdsForRecord(stamped, observe.cfg)) : false;
  const lastSample = last && last.rawState === "imperative" && last.state === "imperative" && covers && stamped.rule === null
    ? { ...last, state: "advisory" as const, suppressedBy: "handover" as const }
    : last;
  if (observe) {
    // The reply describes only a sample the reconcile keeps: one a pending
    // compaction has already replaced says nothing about this compaction.
    const th = thresholdsForRecord(stamped, observe.cfg);
    const tokens = sampleHolds || tokensAtHandover !== null ? stamped.tokensAtHandover : null;
    observe.out.asked = intel.lastImperativeEmittedAt !== null || intel.compactNeededEmittedAt !== null;
    observe.out.covers = tokens !== null && covers;
    observe.out.tokens = tokens;
    // ISS-1541: a disproven forecast covers, but it is no expected point.
    observe.out.point = measured ? th.point : null;
    observe.out.pastForecast = judged !== null && judged.ceiling === null && judged.disproven !== null;
    observe.out.pastCompact = measured && tokens !== null && th.compactLine !== null && tokens >= th.compactLine;
  }
  return { next: { ...base, sessionIntel: { ...stamped, lastSample } }, refused: null };
}

export function stampHandover(root: string, sessionId: string, expectedEra: string | null, tokensAtHandover: number | null, now: number, observe?: HandoverStampObserve, mode: "bound" | "unbound-era" = "bound", what: HandoverStampWhat = {}): HandoverStampOutcome {
  let refused: string | null = null;
  const outcome = applyPresenceEnrichment(root, sessionId, LIFECYCLE_LOCK_BUDGET_MS, "session-intel", (base, nowIso) => {
    const r = stampIntoRecord(root, sessionId, base, nowIso, now, expectedEra, tokensAtHandover, observe, mode, what);
    refused = r.refused;
    return r.next;
  }, () => new Date(now));
  return refused !== null && outcome.status === "written" ? { status: "refused", reason: refused } : outcome;
}

// ---------------------------------------------------------------------------
// Notice claim (ISS-1428)
// ---------------------------------------------------------------------------

/** The identity of the record a surface decided its notice on. */
export interface NoticeSeen {
  readonly revision: number;
  readonly lastBoundaryAt: string | null;
  readonly handoverWrittenAt: string | null;
  readonly policyGen: number;
}

export function noticeSeenOf(intel: SessionIntelPresence): NoticeSeen {
  return { revision: intel.revision, lastBoundaryAt: intel.lastBoundaryAt, handoverWrittenAt: intel.handoverWrittenAt, policyGen: intel.policyGen };
}

/**
 * ISS-1428: the one right to deliver a notice (or to settle `owed` in
 * silence), taken under the record lock by the surface about to carry it.
 * Under the lock, in order: the record must still be the one the decision was
 * made on (`seen`, generation included); no compaction may be pending;
 * `decideFromRecord` run on the LOCKED record, with its own `lastSample`, must
 * give the same candidate; and the final action must be one the candidate
 * allows. Any failure refuses, with nothing written. A granted claim advances
 * `policyGen` and applies the action: `ask`, `ask-past-forecast`, `covered`
 * and `rule` set the imperative mark; `uncovered` sets both marks; `catch-up`
 * and `settle` clear `owed`. ISS-1541: so do the three that ask for a
 * handover, because one answers both and the mark speaks for the span that is
 * running. No claim touches `spanOwes`: a catch-up told for an older
 * compaction says nothing about the next one. An emit records the locked
 * sample's tokens in `noticeTokens`.
 */
export function claimNotice(root: string, sessionId: string, seen: NoticeSeen, candidate: NoticeCandidate, final: FinalAction, now: number, cfg: SessionIntelConfig): boolean {
  let granted = false;
  const outcome = applyPresenceEnrichment(root, sessionId, TRY_LOCK_BUDGET_MS, "session-intel", (base, nowIso) => {
    const intel = base.sessionIntel;
    if (!intel || base.endedAt !== null) return ABORT_ENRICHMENT;
    if (intel.revision !== seen.revision || intel.lastBoundaryAt !== seen.lastBoundaryAt) return ABORT_ENRICHMENT;
    if (intel.handoverWrittenAt !== seen.handoverWrittenAt || intel.policyGen !== seen.policyGen) return ABORT_ENRICHMENT;
    const pending = peekPending(root, sessionId, now);
    if (!pending.complete || pending.files.length > 0) return ABORT_ENRICHMENT;
    if (decideFromRecord(intel, cfg) !== candidate) return ABORT_ENRICHMENT;
    if (!finalAllowed(candidate, final)) return ABORT_ENRICHMENT;
    let next: SessionIntelPresence = { ...intel, policyGen: intel.policyGen + 1 };
    if (final === "ask" || final === "ask-past-forecast" || final === "covered" || final === "rule") next = { ...next, lastImperativeEmittedAt: nowIso };
    if (final === "uncovered") next = { ...next, lastImperativeEmittedAt: intel.lastImperativeEmittedAt ?? nowIso, compactNeededEmittedAt: nowIso };
    if (final !== "covered" && final !== "rule") next = { ...next, owed: null };
    if (final !== "settle") next = { ...next, noticeTokens: intel.lastSample?.contextTokens ?? null };
    granted = true;
    return { ...base, sessionIntel: next };
  }, () => new Date(now));
  return granted && outcome.status === "written";
}

// ---------------------------------------------------------------------------
// Usage-cost advisory stamp (T-501)
// ---------------------------------------------------------------------------

export interface UsageAdvisoryConsumeResult {
  readonly stamped: boolean;
  readonly reason: string;
}

/**
 * Consumes the once-per-session right to show the usage-cost advisory.
 *
 * Every precondition is re-checked INSIDE the lock callback against the
 * record as it is there -- same era as the caller's binding, the revision the
 * caller saw, the same `lastSample` by identity, and no stamp yet -- because
 * a check made before the lock cannot keep two callers from both deciding
 * they may show it. A failed precondition aborts (`ABORT_ENRICHMENT`): no
 * serialization, no write, and a record that does not exist is not created.
 *
 * `stamped: false` means NO advisory may be shown; a later priming call
 * retries. The stamp is cleared with the capture transfer on a new era, so
 * the advisory returns once per process era.
 */
export function consumeUsageAdvisory(
  root: string,
  binding: { readonly sessionId: string; readonly era: string | null },
  sample: SessionIntelSample,
  revisionSeen: number,
  now: number = Date.now(),
): UsageAdvisoryConsumeResult {
  let reason = "not attempted";
  const outcome = applyPresenceEnrichment(root, binding.sessionId, TRY_LOCK_BUDGET_MS, "session-intel", (base, nowIso) => {
    const intel = base.sessionIntel;
    if (!intel) { reason = "no session intel on the record"; return ABORT_ENRICHMENT; }
    if (base.endedAt !== null) { reason = "session has ended"; return ABORT_ENRICHMENT; }
    if (binding.era === null || intel.era === null || intel.era !== binding.era) { reason = "era changed since the sample"; return ABORT_ENRICHMENT; }
    if (intel.revision !== revisionSeen) { reason = "stale revision"; return ABORT_ENRICHMENT; }
    const last = intel.lastSample;
    if (!last || last.sampledAt !== sample.sampledAt || last.observation.consumedOffset !== sample.observation.consumedOffset) {
      reason = "sample replaced since it was read";
      return ABORT_ENRICHMENT;
    }
    if (intel.usageAdvisoryShownAt !== null) { reason = "already shown"; return ABORT_ENRICHMENT; }
    reason = "stamped";
    return { ...base, sessionIntel: { ...intel, usageAdvisoryShownAt: nowIso } };
  }, () => new Date(now));
  if (reason !== "stamped") return { stamped: false, reason };
  return outcome.status === "written"
    ? { stamped: true, reason: "stamped" }
    : { stamped: false, reason: `presence write ${outcome.status}` };
}

/** Whether a boundary timestamp lies inside an era entry's proven interval. */
export function boundaryInsideEra(entry: EraEntry | null, ts: string, now: number): boolean {
  if (!entry) return false;
  const t = tsOf(ts);
  const start = tsOf(entry.capturedAt);
  const end = entry.endedAt ? tsOf(entry.endedAt) : now;
  return Number.isFinite(t) && t >= start && t <= end;
}

export const UNOBSERVED: Epoch = { kind: "unobserved" };
