/**
 * ISS-958 section 6: every catch a state-write error can reach in src, every
 * promise handler on a writer, every writer passed as a value, and every call
 * whose callee the scan cannot resolve, is declared in
 * src/autonomous/state-write-policy.ts. A new one fails here until it is given
 * a policy; a removed one fails until its key is dropped. The lock contract
 * (tiers, context constructions, lock lifetime, the lock entry) holds on src.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { threadId as mainThreadId, Worker } from "node:worker_threads";
import type { ScanWorkerReply } from "./_state-write-scan-worker.js";

import type { ScanOptions, ScanResult } from "./_state-write-scanner.js";
import {
  AWAITED_CALLBACK_PRIMITIVES,
  CONTEXT_CONSTRUCTIONS,
  CONTEXT_PARAMS,
  INJECTED_CALLBACK_SLOTS,
  LOCK_ENTRIES,
  LOCK_HELD_BY_CONTRACT,
  LOCK_HELD_VIA_CALLER,
  RESULT_ALLOWLIST,
  SINK_ALLOWLIST,
  STATE_WRITE_CATCHES,
  STATE_WRITE_EDGES,
  STATE_WRITE_UNRESOLVED,
  TEST_ONLY_EXPORTS,
  TEST_SEAM_SLOTS,
  UNFOLLOWED_SINK_CHAINS,
} from "../../src/autonomous/state-write-policy.js";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Plan 1b: the functions holding a catch or handler a state write reaches, by
 * file#fn. Pinned both ways, so the scan can neither lose one nor gain one
 * without this list changing in review.
 */
const PLAN_1B_FUNCTIONS: readonly string[] = [
  "src/autonomous/candidate-recovery.ts#commitCandidateCancelLocked",
  "src/autonomous/candidate-recovery.ts#commitCandidateTakeoverLocked",
  "src/autonomous/guide.ts#handleAutonomousGuide",
  "src/autonomous/guide.ts#handlePreCompact",
  "src/autonomous/guide.ts#handleResume",
  "src/autonomous/guide.ts#handleStartAfterNormalization",
  "src/autonomous/guide.ts#publishResume",
  "src/autonomous/guide.ts#recoverPendingMutation",
  "src/autonomous/guide.ts#trySupersedeFinishedOrphan",
  "src/autonomous/plan-context.ts#runGoverningGate",
  "src/autonomous/plan-context.ts#withPlanContext",
  "src/autonomous/retired-limit-park.ts#normalizeRetiredLimitParkLocked",
  "src/autonomous/retired-limit-park.ts#normalizeRetiredParksBestEffort",
  "src/autonomous/retired-limit-park.ts#publish",
  "src/autonomous/retired-limit-park.ts#strip",
  "src/autonomous/session.ts#createSession",
  "src/autonomous/session.ts#writeSessionWithEvent",
  "src/autonomous/stages/complete.ts#CompleteStage.tryCheckpoint",
  "src/autonomous/stages/handover.ts#HandoverStage.report",
  "src/autonomous/stages/pick-ticket.ts#PickTicketStage.handleIssuePick",
  "src/autonomous/stages/types.ts#StageContext.finalizeSession",
  "src/autonomous/stages/types.ts#StageContext.writeState",
  "src/cli/commands/brief.ts#handleBriefRebase",
  "src/cli/commands/session-compact.ts#handleSessionClearCompact",
  "src/cli/commands/session-compact.ts#handleSessionCompactPrepare",
  "src/cli/commands/session-compact.ts#handleSessionLimitStop",
  "src/cli/commands/session-compact.ts#handleSessionResumePrompt",
  "src/cli/commands/session-compact.ts#handleSessionStop",
  "src/cli/housekeeping.ts#preCommandHousekeeping",
  "src/cli/index.ts#<module>",
  "src/cli/limit-retirement-entry.ts#retireLimitAutoResumeBestEffort",
  "src/cli/register.ts#registerSessionCommand",
  "src/cli/register.ts#runCatalogWrite",
  "src/core/limit-retirement.ts#runLimitRetirement",
  "src/mcp/index.ts#<module>",
  "src/mcp/index.ts#swapToFullSurface",
];

/**
 * The registered catches the scan classifies as contained (they swallow
 * rather than propagate). Pinned so a catch that changes shape is reviewed.
 */
const CONTAINED_CATCHES: readonly string[] = [
  "src/autonomous/stages/complete.ts#CompleteStage.tryCheckpoint#catch#2",
  "src/autonomous/stages/pick-ticket.ts#PickTicketStage.handleIssuePick#catch#5",
  "src/cli/commands/session-compact.ts#handleSessionLimitStop#catch#1",
  "src/cli/commands/session-compact.ts#handleSessionResumePrompt#catch#6",
  "src/cli/housekeeping.ts#preCommandHousekeeping#catch#4",
  "src/mcp/index.ts#swapToFullSurface#catch#3",
];

/**
 * ISS-1381 pen ruling: reviewed generic-result sites, `file:line:trimmed source text` -> why nothing reaches a writer
 * through it. Exact set; the line is in the key so an edit above the site forces a re-review.
 */
const REVIEWED_SITES: Readonly<Record<string, string>> = {
  "src/autonomous/stages/registry.ts:7:new Map<string, WorkflowStage>()":
    "an empty default-library Map with explicit type arguments. stages.set is not a generic call, so rule I never sees it. Reviewed: its only writer is registerStage in this file, and its only callers are the registrations in stages/index.ts, each a new stage instance. Nothing reaches the writer through it.",
};

/** The scan run on a worker thread: its result, the thread it ran on, and the timer ticks this thread saw meanwhile. */
interface WorkerScan { readonly result: ScanResult; readonly threadId: number; readonly ticks: number }
const TSX_ESM_API = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm/api")).href;
const SCAN_WORKER = new URL("./_state-write-scan-worker.ts", import.meta.url).href;
/** The worker's bootstrap: tsx's scoped tsImport loads the TypeScript entry (a rejection surfaces as the worker's error). */
const BOOTSTRAP = `import(${JSON.stringify(TSX_ESM_API)}).then((m) => m.tsImport(${JSON.stringify(SCAN_WORKER)}, ${JSON.stringify(SCAN_WORKER)}));`;
/**
 * Runs the scan on a worker thread (_state-write-scan-worker.ts, loaded through tsx's tsImport: engines allows
 * Node 20, which cannot strip types itself). A 10 ms timer counts ticks on this thread while the worker scans: a scan that blocked
 * this thread would leave it at zero. Rejects with the worker's own message when the scan throws, and when the
 * worker errors or exits without a reply.
 */
function scanInWorker(opts: ScanOptions): Promise<WorkerScan> {
  return new Promise((resolve, reject) => {
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 10);
    let settled = false;
    const done = (f: () => void): void => { if (settled) return; settled = true; clearInterval(timer); f(); };
    const worker = new Worker(BOOTSTRAP, { eval: true, workerData: { pkg: PKG, opts } });
    worker.once("message", (reply: ScanWorkerReply) => {
      done(() => reply.ok
        ? resolve({ result: reply.result, threadId: reply.threadId, ticks })
        : reject(new Error(`the state-write scan failed in its worker thread: ${reply.message}`)));
      void worker.terminate();
    });
    worker.once("error", (e) => done(() => reject(new Error(`the state-write scan worker errored: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`))));
    worker.once("exit", (code) => done(() => reject(new Error(`the state-write scan worker exited with code ${code} before replying`))));
  });
}

let cached: WorkerScan | undefined;
function scan(): ScanResult {
  if (cached === undefined) throw new Error("the state-write scan did not run: its beforeAll failed (see the hook error)");
  return cached.result;
}
const SCAN_OPTIONS: ScanOptions = {
  base: PKG,
  rootFile: "src/autonomous/session.ts",
  rootName: "writeSessionSync",
  lockName: "withSessionLock",
  // T2: the session lock is taken by proper-lockfile's lock, and by nothing else.
  lockAcquisitions: { "src/autonomous/session.ts#withSessionLock": { module: "proper-lockfile", name: "lock" } },
  registry: {
    catches: STATE_WRITE_CATCHES,
    edges: STATE_WRITE_EDGES,
    lockHeldByContract: LOCK_HELD_BY_CONTRACT,
    sinks: SINK_ALLOWLIST,
    results: RESULT_ALLOWLIST,
    testOnlyExports: TEST_ONLY_EXPORTS,
    unresolved: STATE_WRITE_UNRESOLVED,
    lockHeldViaCaller: LOCK_HELD_VIA_CALLER,
    contextConstructions: CONTEXT_CONSTRUCTIONS,
    lockEntries: LOCK_ENTRIES,
    awaitedCallbackPrimitives: AWAITED_CALLBACK_PRIMITIVES,
    injectedCallbackSlots: INJECTED_CALLBACK_SLOTS,
    contextParams: CONTEXT_PARAMS,
    testSeamSlots: TEST_SEAM_SLOTS,
    unfollowedSinkChains: UNFOLLOWED_SINK_CHAINS,
    reviewedSites: REVIEWED_SITES,
  },
  lockContext: { file: "src/autonomous/stages/types.ts", className: "StageContext", stageInterface: "WorkflowStage" },
  checkRefIndex: true,
};

const fnOf = (key: string) => key.split("#").slice(0, 2).join("#");

describe("ISS-958 state-write enforcement over src", () => {
  beforeAll(async () => {
    cached = await scanInWorker(SCAN_OPTIONS);
  }, 120_000);

  it("the scan runs off this thread: on a worker thread, while this thread's timers keep firing", () => {
    if (cached === undefined) scan();
    expect(cached!.threadId).not.toBe(mainThreadId);
    // The scan takes seconds; a 10 ms timer on a free thread fires many times. On a blocked thread it never would.
    expect(cached!.ticks).toBeGreaterThan(10);
  });

  it("a scanner failure inside the worker fails with the scanner's own message, never a silent pass", async () => {
    await expect(scanInWorker({ ...SCAN_OPTIONS, rootFile: "src/autonomous/no-such-root.ts" })).rejects.toThrow(
      /failed in its worker thread: Error: scanner: root file src\/autonomous\/no-such-root\.ts not in the program/,
    );
  }, 60_000);

  it("the refsTo index is exact for every binding the scan resolved, and bounds the checker lookups by the references", () => {
    const { refIndex } = scan();
    expect(refIndex.bindings).toBeGreaterThan(0);
    // Every binding the real scan asked about, against an independent symbol-first grouping of every reference.
    expect(refIndex.mismatches).toEqual([]);
    // Each reference is looked up at most once per same-name binding in its file; before the index, every
    // binding's first lookup asked about every identifier in its file.
    expect(refIndex.lookups).toBeLessThanOrEqual(refIndex.refs);
  }, 120_000);

  it("the calls-within index is exact for every closure the scan asked about, and visits a closure's own span only", () => {
    const { callIndex } = scan();
    expect(callIndex.closures).toBeGreaterThan(0);
    // Every closure the fixed point asked about, against the plain span filter over every call in the program.
    expect(callIndex.mismatches).toEqual([]);
    // Measured 15,396 visits for 49,195 calls (2026-12-07). An observed bound, not a guarantee (nested closures
    // revisit their calls), with about 3x headroom; the unindexed walk visits every call once per closure.
    expect(callIndex.visited).toBeLessThanOrEqual(callIndex.calls);
  }, 120_000);

  it("every reachable catch, handler, value escape and unresolved call is registered, and no key is stale", () => {
    expect(scan().errors).toEqual([]);
    expect(scan().writers.length).toBeGreaterThan(1);
  }, 120_000);

  it("the found sites are exactly the registered catches and edges, and the contained ones are the pinned set", () => {
    const found = scan().found;
    expect([...found.keys()].sort()).toEqual([...Object.keys(STATE_WRITE_CATCHES), ...Object.keys(STATE_WRITE_EDGES), ...CONTAINED_CATCHES].sort());
    expect([...found].filter(([, v]) => v === "contained").map(([k]) => k).sort()).toEqual([...CONTAINED_CATCHES].sort());
  }, 120_000);

  it("the registered and contained catches sit in exactly the plan 1b functions", () => {
    const fns = new Set([...Object.keys(STATE_WRITE_CATCHES), ...CONTAINED_CATCHES].map(fnOf));
    expect([...fns].sort()).toEqual([...PLAN_1B_FUNCTIONS].sort());
  }, 120_000);

  it("every reviewed UNRESOLVED entry names its function, its callee and a reason", () => {
    for (const [key, reason] of Object.entries(STATE_WRITE_UNRESOLVED)) {
      expect(key.split("#").length).toBeGreaterThanOrEqual(4);
      expect(reason.trim().length).toBeGreaterThan(10);
    }
    expect(new Set(scan().unresolved.keys())).toEqual(new Set(Object.keys(STATE_WRITE_UNRESOLVED)));
  }, 120_000);

  it("ISS-1381: every reviewed generic-result site has a reason, and each one matched a finding", () => {
    for (const reason of Object.values(REVIEWED_SITES)) expect(reason.trim().length).toBeGreaterThan(10);
    expect(scan().reviewedSites).toEqual(Object.keys(REVIEWED_SITES).sort());
  }, 120_000);

  it("tier 3 is exactly the listed map and the context constructions are exactly the pinned set", () => {
    expect(scan().tiers.viaCaller).toEqual(Object.keys(LOCK_HELD_VIA_CALLER).sort());
    expect([...scan().constructions].sort()).toEqual([...CONTEXT_CONSTRUCTIONS].sort());
  }, 120_000);

  it("no writer is a get or set accessor, and the lock entry is withSessionLock alone", () => {
    expect(scan().errors.filter((e) => e.startsWith("writer-bearing accessor"))).toEqual([]);
    expect(LOCK_ENTRIES).toEqual(["src/autonomous/session.ts#withSessionLock"]);
  }, 120_000);

  it("the awaited-callback primitive, its delegation chain, the injected slots and the context parameters are the pinned sets", () => {
    expect(AWAITED_CALLBACK_PRIMITIVES).toEqual([
      "src/core/project-loader.ts#withProjectLock",
      "src/core/project-loader.ts#withProjectLockForIssueSweep",
    ]);
    expect(scan().chainMembers).toEqual([
      "src/core/project-loader.ts#withLock",
      // A hop of the verified default wrapper for the injected takeover slot.
      "src/core/project-loader.ts#withProjectLock",
      "src/core/project-loader.ts#withProjectLockInternal",
    ]);
    expect(Object.keys(INJECTED_CALLBACK_SLOTS)).toEqual(["src/autonomous/candidate-recovery.ts#CandidateTakeoverDeps.withProjectLock"]);
    expect(CONTEXT_PARAMS).toEqual([
      "src/autonomous/review-identity.ts#prepareReviewRound(host)",
      "src/autonomous/review-identity.ts#writeRoundArtifact(host)",
    ]);
    expect(Object.keys(TEST_SEAM_SLOTS)).toEqual([
      "src/autonomous/candidate-recovery.ts#CandidateCancelDeps.apply",
      "src/autonomous/candidate-recovery.ts#CandidateTakeoverDeps.writeState",
    ]);
    expect(UNFOLLOWED_SINK_CHAINS).toEqual({
      "src/cli/register.ts#runCatalogWrite#edge#1": [
        { fn: "src/cli/run.ts#runBoardWrite", param: "fn" },
        { fn: "src/core/board-write-recorder.ts#runWithBoardWriteContext", param: "fn" },
      ],
    });
  }, 120_000);
});
