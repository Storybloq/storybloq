/**
 * T-499: `storybloq session intel` -- one call that tells an agent its
 * current context usage, the expected auto-compaction point and where that
 * number came from, plus the session facts the transcript carries.
 *
 * Works without `.story/` (transcript-only, read-only). CLI and MCP share
 * this handler so both surfaces return identical numbers.
 */

import { readLineMemoTip } from "../../core/handover-line-memo.js";
import { discoverProjectRoot } from "../../core/project-root-discovery.js";
import { LIFECYCLE_LOCK_BUDGET_MS } from "../../core/presence-enrichment.js";
import { isPresenceEnabled } from "../../presence/handler.js";
import { ensureCapture, type CaptureOutcome, type CaptureSource } from "../../core/session-intel/capture.js";
import { LEDGER_LOCK_BUDGET_MS } from "../../core/session-intel/boundary-ledger.js";
import { BoundaryWork, describeBoundaryReport, type BoundaryReport } from "../../core/session-intel/boundary-step.js";
import { readSessionIntelConfig } from "../../core/session-intel/config.js";
import { claimNotice, findPresenceRecordAcrossWorktrees, noticeSeenOf, readPresenceRecord, reconcileUnderLock, type ReconcileOutcome } from "../../core/session-intel/presence-bridge.js";
import { decideFromRecord, needsArrangementRule, noticeDetailFor, noticeFactsOf, renderNotice, resolveFinal } from "../../core/session-intel/policy.js";
import { arrangementRuleInForce } from "../../core/session-intel/arrangement-rule.js";
import { renderUsageAdvisory } from "../../core/session-intel/push.js";
import { sampleSession, type SessionIntelResult } from "../../core/session-intel/query.js";
import { authorizeTranscriptPath, locateTranscript } from "../../core/session-intel/transcript-locate.js";
import { scanTail } from "../../core/session-intel/transcript-scan.js";
import type { OwnExclusion } from "../../core/session-intel/types.js";
import { classifySessionStart, type ClassifyOptions, type SubagentCompactionVerdict, type SubagentHookSignal } from "../../autonomous/subagent-compaction.js";

export interface SessionIntelOptions {
  readonly cwd?: string;
  readonly format?: "json" | "md";
  readonly sessionId?: string | null;
  readonly transcript?: string | null;
  readonly callerModel?: string | null;
  readonly full?: boolean;
  readonly clientTaskId?: string | null;
  readonly sampledBy?: "query" | "mcp-refresh";
  /** Test seams, threaded to the engine unchanged. */
  readonly projectsDir?: string;
  readonly userSettingsPath?: string;
  readonly fullBudgetBytes?: number;
}

export interface SessionIntelCommandResult {
  readonly output: string;
  readonly result: SessionIntelResult;
  readonly errorCode?: string;
}

/**
 * The same upward discovery every other command uses, so a call from a
 * project subdirectory finds the project (its capture, ledger, config and
 * handover state) instead of silently answering transcript-only. The
 * invocation cwd is kept for transcript lookup. Unreadable `.story/` reads
 * as no project.
 */
function projectRootFor(cwd: string): string | null {
  try { return discoverProjectRoot(cwd); } catch { return null; }
}

function pctText(p: number | null): string {
  return p === null ? "n/a" : `${(p * 100).toFixed(1)}%`;
}

const many = (n: number, one: string, more = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : more}`;

/** What a forecast is the median of: all that are eligible, or the newest of them. */
function madeFrom(used: number, eligible: number): string {
  if (used === eligible) return eligible === 1 ? "it" : "them";
  return used === 1 ? "the newest of them" : `the newest ${used} of them`;
}

/** ISS-1541: why the forecast is not this session's own measurement, from the counts of the ledger it was made from. */
function notMeasuredLine(r: SessionIntelResult): string | null {
  const c = r.pressure?.ceiling;
  const own = c?.evidence?.own;
  if (!c?.evidence || !own?.excluded) return null;
  const passed = c.evidence.disproven.find((d) => d.source === "measured-session");
  const why: Record<OwnExclusion, string> = {
    "no-proven-era": "this session's process could not be proven",
    "none-recorded": "the boundary ledger holds no compaction of this session",
    "not-automatic": `${many(own.recorded, "compaction")} recorded, none of them automatic`,
    "no-token-count": `${many(own.automatic, "automatic compaction")} recorded, none with a token count`,
    "no-era": `${many(own.noEra, "automatic compaction")} recorded, none tied to a process`,
    "other-era": `${many(own.otherEra, "automatic compaction")} recorded from another process of this session, none from this one`,
    "other-model": `${many(own.otherModel, "automatic compaction")} recorded from this process, none on ${c.evidence.model}`,
    // The forecast is a median, so passing it is not passing each of them.
    "disproven": `${many(own.eligible, "automatic compaction")} recorded from this process, but this session has passed the forecast made from ${madeFrom(passed?.sampleCount ?? own.eligible, own.eligible)}${passed ? `, ${Math.round(passed.ceiling).toLocaleString("en-US")} tokens` : ""}`,
  };
  const late = r.unrecordedBoundaries > 0
    ? `; ${many(r.unrecordedBoundaries, "compaction")} seen by this scan ${r.unrecordedBoundaries === 1 ? "was" : "were"} not in the ledger yet when it was read`
    : "";
  return `Not measured-session: ${why[own.excluded]}${late}`;
}

const MIB = 1024 * 1024;
const sizeText = (bytes: number) => (bytes < MIB ? many(bytes, "byte") : `${Number((bytes / MIB).toFixed(1)).toLocaleString("en-US")} MiB`);

/** What the observed compactions were counted in, from the scan itself: its budget is not always the default one. */
function observedIn(r: SessionIntelResult): string {
  switch (r.coverage) {
    case "none": return "";
    case "tail": return " in the scanned tail only";
    case "partial": return ` in the last ${sizeText(r.scannedBytes)}`;
    case "full": return " in the whole transcript";
  }
}

export function formatSessionIntelMd(r: SessionIntelResult, root: string | null = null, recordRoot: string | null = null): string {
  const lines: string[] = ["# Session intel", ""];
  const p = r.pressure;
  if (!p || !r.usable) {
    lines.push(`Token pressure: unknown (${r.unusableReason ?? "no pressure available"})`);
    // ISS-1541: unknown because every forecast is disproven, not for want of one.
    if (p && r.unusableReason === p.reason && p.ceiling.disproven !== null) {
      lines.push(`- Basis: ${p.ceiling.basis}`);
      lines.push(`- Jump allowance ${p.jumpAllowance!.toLocaleString("en-US")} (${p.jumpAllowanceBasis})`);
    }
  } else {
    const c = p.ceiling;
    lines.push(`Token pressure: ${p.state.toUpperCase()}${p.suppressedBy === "rule" ? " (held by this session's handover rule)" : p.suppressedBy === "handover" ? " (a handover covers this compaction)" : ""}`);
    lines.push(`- Context in use: ${p.contextTokens?.toLocaleString("en-US") ?? "n/a"} tokens (${pctText(p.pct)} of the expected auto-compact point)`);
    lines.push(`- Expected auto-compact at: ${c.ceiling === null ? "unknown" : Math.round(c.ceiling).toLocaleString("en-US")} tokens, source ${c.source}${c.confidence ? ` (${c.confidence} confidence)` : ""}`);
    lines.push(`- Basis: ${c.basis}`);
    if (c.conflict) lines.push(`- Conflict: ${c.conflict}`);
    lines.push(`- Headroom: ${p.headroom?.toLocaleString("en-US") ?? "n/a"} tokens; jump allowance ${p.jumpAllowance?.toLocaleString("en-US") ?? "n/a"} (${p.jumpAllowanceBasis})`);
    if (p.reason) lines.push(`- Why: ${p.reason}`);
    // ISS-1428: this is a read the agent asked for, so it reports the numbers
    // and words no notice; the notice itself is shown once per band per
    // compaction by the push surfaces.
  }
  const notMeasured = notMeasuredLine(r);
  if (notMeasured) lines.push(`- ${notMeasured}`);
  // T-501: reported on every call, whatever the pressure state, and never
  // stamped -- this surface is the diagnostic, not the push.
  if (p?.usageAdvisory) lines.push("", `Usage advisory: ${renderUsageAdvisory(p.usageAdvisory)}`);
  lines.push("");
  lines.push(`Session ${r.sessionId ?? "unknown"}: ${r.binding} (${r.bindingReason}); coverage ${r.coverage}, ${r.scannedBytes.toLocaleString("en-US")} bytes scanned${r.truncationReason ? `; ${r.truncationReason}` : ""}`);
  if (r.transcriptPath) lines.push(`Transcript: ${r.transcriptPath}`);
  const s = r.session;
  if (s) {
    const facts: string[] = [];
    if (s.startedAt) facts.push(`started ${s.startedAt}`);
    if (s.version) facts.push(`Claude Code ${s.version}`);
    if (s.entrypoint) facts.push(`entrypoint ${s.entrypoint}`);
    if (s.gitBranch) facts.push(`branch ${s.gitBranch}`);
    if (s.permissionMode) facts.push(`permissions ${s.permissionMode}`);
    if (s.effort) facts.push(`effort ${s.effort}`);
    if (s.aiTitle) facts.push(`title "${s.aiTitle}"`);
    if (s.slug) facts.push(`slug ${s.slug}`);
    if (s.bridgeSessionId) facts.push(`bridge ${s.bridgeSessionId}`);
    if (facts.length) lines.push(`Facts: ${facts.join("; ")}`);
    if (s.models.length) lines.push(`Models: ${s.models.map((m) => m.model).join(" -> ")}${p?.oneMillionFlag ? " (1M context)" : ""}`);
    if (s.turns) lines.push(`Turns observed: ${s.turns.assistant} assistant, ${s.turns.user} user (user count includes peer messages)`);
    const recorded = p?.ceiling.evidence?.own.recorded;
    lines.push(`Compactions observed${observedIn(r)}: ${s.compactions.autoObserved} auto, ${s.compactions.manualObserved} manual${s.compactions.unknownObserved ? `, ${s.compactions.unknownObserved} unknown` : ""}${s.compactions.last ? `; last ${s.compactions.last.timestamp}` : ""}${recorded === undefined ? "" : `; ${recorded} recorded in the boundary ledger`}`);
  }
  if (r.callerModelMismatch) lines.push(`Caller model mismatch: caller says ${r.callerModelMismatch.caller}, transcript says ${r.callerModelMismatch.transcript ?? "unknown"}`);
  lines.push(`Provenance: era ${r.provenance.era ?? "none"}, capture ${r.provenance.capture ? `${r.provenance.capture.captureKind} (autoCompactWindow ${r.provenance.capture.autoCompactWindowAtStart ?? "absent"})` : "none"}`);
  lines.push(`Presence: ${r.presence}${r.presenceReason ? ` (${r.presenceReason})` : ""}`);
  // ISS-1211: a boundary that was scanned but not recorded is otherwise
  // invisible here, because the presence record can persist while the ledger
  // write is lock-busy or fails.
  if (r.boundaries) lines.push(`Boundary ledger: ${describeBoundaryReport(r.boundaries)}`);
  // ISS-1185: the record can live under a different root than the one
  // sampled (a git worktree). Diagnostic only -- reported when it differs.
  if (recordRoot !== null && recordRoot !== root) lines.push(`Record found under a different root: ${recordRoot} (sampled root: ${root ?? "none"})`);
  if (r.config.notes.length) lines.push(`Config notes: ${r.config.notes.join("; ")}`);
  return lines.join("\n");
}

export function handleSessionIntel(options: SessionIntelOptions = {}): SessionIntelCommandResult {
  const cwd = options.cwd ?? process.cwd();
  const root = projectRootFor(cwd);
  const result = sampleSession({
    root,
    cwd,
    sampledBy: options.sampledBy ?? "query",
    sessionId: options.sessionId ?? null,
    transcriptPath: options.transcript ?? null,
    callerModel: options.callerModel ?? null,
    full: options.full ?? false,
    explicitTaskId: options.clientTaskId ?? null,
    allowGlob: true,
    projectsDir: options.projectsDir,
    userSettingsPath: options.userSettingsPath,
    fullBudgetBytes: options.fullBudgetBytes,
  });
  // ISS-1185: a purely additive, read-only diagnostic. Never feeds back into
  // `sampleSession`'s own binding/persistence logic (untouched above): a
  // direct miss under `root` only probes the worktree candidates to REPORT
  // where the record actually lives, exactly the way `session intel` is
  // scoped on the ticket (find only, report only).
  let recordRoot: string | null = null;
  if (root && result.sessionId && !readPresenceRecord(root, result.sessionId)) {
    const match = findPresenceRecordAcrossWorktrees(root, result.sessionId);
    if (match) recordRoot = match.root;
  }
  const format = options.format ?? "md";
  const output = format === "json"
    ? JSON.stringify({ ok: true, data: { ...result, root, recordRoot } }, null, 2)
    : formatSessionIntelMd(result, root, recordRoot);
  // A Codex client short-circuits to "unknown" by design: an answer, not a
  // lookup failure. For Claude, no identity or no authorized transcript is.
  const notFound = result.client === "claude" && (result.sessionId === null || result.transcriptPath === null);
  return { output, result, errorCode: notFound ? "not_found" : undefined };
}

// ---------------------------------------------------------------------------
// session intel-start (SessionStart hook: startup | resume | clear | compact)
// ---------------------------------------------------------------------------

export interface SessionIntelStartOptions {
  readonly source?: string;
  readonly sessionId?: string | null;
  readonly cwd?: string;
  readonly transcriptPath?: string;
  readonly client?: "claude" | "codex";
  readonly now?: number;
  /** ISS-1307: explicit subagent signals from hook stdin; a subagent's start is not this session's. */
  readonly subagent?: SubagentHookSignal;
  /** Test seams. */
  readonly projectsDir?: string;
  readonly userSettingsPath?: string;
  readonly classify?: ClassifyOptions;
  readonly clock?: () => number;
}

export interface SessionIntelStartOutcome {
  readonly status: "done" | "skipped";
  readonly reason: string | null;
  readonly capture: CaptureOutcome | null;
  readonly reconcile: ReconcileOutcome | null;
  /** ISS-1565: what the ledger step did; null when nothing was reconciled. */
  readonly boundaries: BoundaryReport | null;
}

const CAPTURE_SOURCES: ReadonlySet<string> = new Set(["startup", "resume", "clear", "compact"]);

/**
 * Per-source capture at SessionStart. `startup` and `resume` are a new
 * process: capture the setting as `startup`. `clear` is the same process
 * with a new session id: transfer the era's entry with its ORIGINAL kind.
 * `compact` is the same process: preserve the capture, never re-read
 * settings, and reconcile. Silent on every failure; the hook always exits 0.
 *
 * ISS-1565: the present client writes the boundary AFTER this hook has ended,
 * so as a rule the hook moves the boundary cursor up to it and the session's
 * next prompt or Stop records it.
 */
export function handleSessionIntelStart(options: SessionIntelStartOptions = {}): SessionIntelStartOutcome {
  const work = new BoundaryWork();
  const outcome = startSession(options, work);
  return { ...outcome, boundaries: work.run() };
}

function startSession(options: SessionIntelStartOptions, work: BoundaryWork): Omit<SessionIntelStartOutcome, "boundaries"> {
  const skipped = (reason: string) => ({ status: "skipped" as const, reason, capture: null, reconcile: null });
  try {
    const clock = options.clock ?? Date.now;
    const startedAt = clock();
    if ((options.client ?? "claude") !== "claude") return skipped("client is not Claude");
    if (options.subagent && (options.subagent.agentId || options.subagent.viaTranscriptPath)) return skipped("subagent hook");
    const source = options.source ?? "startup";
    if (!CAPTURE_SOURCES.has(source)) return skipped(`unknown source ${source}`);
    const sessionId = options.sessionId ?? null;
    if (!sessionId) return skipped("no session id");
    const root = projectRootFor(options.cwd ?? process.cwd());
    if (!root) return skipped("no project");
    if (!isPresenceEnabled(root)) return skipped("presence disabled");
    const cfg = readSessionIntelConfig(root);
    if (!cfg.enabled) return skipped("sessionIntel disabled");
    const now = options.now ?? Date.now();

    // ISS-1310: a subagent's compaction fires the parent's SessionStart(compact)
    // with the parent's ids. The ISS-1307 classifier decides; on any doubt,
    // including a throw, this is the parent's own compaction and is recorded.
    if (source === "compact") {
      let verdict: SubagentCompactionVerdict | null = null;
      try {
        verdict = classifySessionStart(
          { root, client: "claude", source, subagent: options.subagent, transcriptPath: options.transcriptPath, sessionId },
          { projectsDir: options.projectsDir, ...options.classify },
        );
      } catch {
        verdict = null;
      }
      if (verdict) return skipped(`subagent compaction (${verdict.signal})`);
    }

    const capture = ensureCapture({ root, sessionId, source: source as CaptureSource, now, userSettingsPath: options.userSettingsPath });
    if (source !== "compact") return { status: "done", reason: null, capture, reconcile: null };

    const record = readPresenceRecord(root, sessionId);
    const transcriptPath = authorizeTranscriptPath(options.transcriptPath, sessionId, options.projectsDir)
      ?? locateTranscript({ sessionId, cwd: options.cwd ?? process.cwd(), hint: record?.sessionIntel?.transcriptPath ?? null, allowGlob: false, projectsDir: options.projectsDir })?.path
      ?? null;
    const tail = transcriptPath ? scanTail({ path: transcriptPath, sessionId, era: null, revisionSeen: null, epochSince: null }) : null;
    const caller = { era: "era" in capture ? capture.era : null, tailIncarnation: tail?.observation.incarnation ?? null, authoritative: true };
    const reconcile = reconcileUnderLock({ root, sessionId, cfg, tailBoundaries: tail?.boundaries ?? [], transcriptPath, now, caller }, LIFECYCLE_LOCK_BUDGET_MS);
    work.add(reconcile, { startedAt, softMs: LIFECYCLE_LOCK_BUDGET_MS, clock, ledgerWaitMs: LEDGER_LOCK_BUDGET_MS });
    return { status: "done", reason: null, capture, reconcile };
  } catch (err) {
    return skipped(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Stop-hook sample
// ---------------------------------------------------------------------------

export const STOP_SAMPLE_SOFT_BUDGET_MS = 2000;

export interface StopSampleOptions {
  readonly root: string;
  readonly sessionId: string | null;
  readonly cwd: string;
  readonly transcriptPath?: string | null;
  readonly now?: number;
  readonly softBudgetMs?: number;
  /** Test seams. */
  readonly projectsDir?: string;
  readonly userSettingsPath?: string;
  readonly clock?: () => number;
}

export interface StopSampleOutcome {
  readonly status: "sampled" | "skipped";
  readonly reason: string | null;
  readonly capture: CaptureOutcome | null;
  readonly result: SessionIntelResult | null;
  /** ISS-1565: what the ledger step did; null when nothing was reconciled. */
  readonly boundaries: BoundaryReport | null;
}

/**
 * The Stop hook's bounded sample: a late capture when the record has none
 * for the live era, then one lifecycle-bound tail sample persisted under the
 * ordering rule, then the ledger step for its boundaries. Best-effort and
 * budgeted; the caller writes status.json regardless of what happens here.
 */
export function handleStopHookSample(options: StopSampleOptions): StopSampleOutcome {
  const work = new BoundaryWork();
  const outcome = sampleAtStop(options, work);
  return { ...outcome, boundaries: work.run() };
}

function sampleAtStop(options: StopSampleOptions, work: BoundaryWork): Omit<StopSampleOutcome, "boundaries"> {
  const skipped = (reason: string, capture: CaptureOutcome | null = null) => ({ status: "skipped" as const, reason, capture, result: null });
  try {
    if (!options.sessionId) return skipped("no session id");
    const { root, sessionId } = options;
    if (!isPresenceEnabled(root)) return skipped("presence disabled");
    if (!readSessionIntelConfig(root).enabled) return skipped("sessionIntel disabled");
    const clock = options.clock ?? Date.now;
    const startedAt = clock();
    const now = options.now ?? startedAt;
    const softMs = options.softBudgetMs ?? STOP_SAMPLE_SOFT_BUDGET_MS;
    const capture = ensureCapture({ root, sessionId, source: "stop", now, userSettingsPath: options.userSettingsPath });
    if (clock() - startedAt > softMs) return skipped("soft budget exceeded after capture", capture);
    const result = sampleSession({
      root,
      cwd: options.cwd,
      sampledBy: "stop-hook",
      boundaryWork: work,
      explicitTaskId: sessionId,
      transcriptHint: options.transcriptPath ?? null,
      allowGlob: true,
      now,
      projectsDir: options.projectsDir,
      userSettingsPath: options.userSettingsPath,
      budget: { startedAt, softMs, clock },
    });
    return { status: "sampled", reason: null, capture, result };
  } catch (err) {
    return skipped(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// session intel-prompt (UserPromptSubmit hook, synchronous)
// ---------------------------------------------------------------------------

export const PROMPT_SAMPLE_SOFT_BUDGET_MS = 500;
export const PROMPT_HOOK_EVENT_NAME = "UserPromptSubmit";

export interface SessionIntelPromptOptions {
  readonly sessionId?: string | null;
  readonly cwd?: string;
  readonly transcriptPath?: string;
  readonly client?: "claude" | "codex";
  readonly now?: number;
  readonly softBudgetMs?: number;
  /** Test seams. */
  readonly projectsDir?: string;
  readonly userSettingsPath?: string;
  readonly clock?: () => number;
}

export interface SessionIntelPromptOutcome {
  readonly status: "emitted" | "silent" | "skipped";
  readonly reason: string | null;
  readonly capture: CaptureOutcome | null;
  readonly result: SessionIntelResult | null;
  /** The hook's stdout, or null when nothing is emitted. */
  readonly output: string | null;
  /** ISS-1565: what the ledger step did; null when nothing was reconciled. */
  readonly boundaries: BoundaryReport | null;
}

/**
 * The synchronous UserPromptSubmit sample: one bounded, lifecycle-bound tail
 * sample for the caller's own session (no glob, 500 ms soft budget), persisted
 * under the ordering rule. Emits `additionalContext` ONLY when the sample is
 * usable and a notice is due and claimed (ISS-1428: once per band per
 * compaction); every other outcome, including every failure, is silent. The
 * prompt text is never read. The ledger step runs behind all of it.
 */
export function handleSessionIntelPrompt(options: SessionIntelPromptOptions = {}): SessionIntelPromptOutcome {
  const work = new BoundaryWork();
  const outcome = sampleAtPrompt(options, work);
  return { ...outcome, boundaries: work.run() };
}

function sampleAtPrompt(options: SessionIntelPromptOptions, work: BoundaryWork): Omit<SessionIntelPromptOutcome, "boundaries"> {
  const skipped = (reason: string, capture: CaptureOutcome | null = null) => ({ status: "skipped" as const, reason, capture, result: null, output: null });
  try {
    if ((options.client ?? "claude") !== "claude") return skipped("client is not Claude");
    const sessionId = options.sessionId ?? null;
    if (!sessionId) return skipped("no session id");
    const cwd = options.cwd ?? process.cwd();
    const root = projectRootFor(cwd);
    if (!root) return skipped("no project");
    if (!isPresenceEnabled(root)) return skipped("presence disabled");
    const cfg = readSessionIntelConfig(root);
    if (!cfg.enabled) return skipped("sessionIntel disabled");
    if (!cfg.promptHook) return skipped("promptHook disabled");
    const clock = options.clock ?? Date.now;
    const startedAt = clock();
    const now = options.now ?? startedAt;
    const softMs = options.softBudgetMs ?? PROMPT_SAMPLE_SOFT_BUDGET_MS;
    const capture = ensureCapture({ root, sessionId, source: "stop", now, userSettingsPath: options.userSettingsPath });
    if (clock() - startedAt > softMs) return skipped("soft budget exceeded after capture", capture);
    const result = sampleSession({
      root,
      cwd,
      sampledBy: "prompt-hook",
      boundaryWork: work,
      explicitTaskId: sessionId,
      transcriptHint: options.transcriptPath ?? null,
      allowGlob: false,
      now,
      projectsDir: options.projectsDir,
      userSettingsPath: options.userSettingsPath,
      budget: { startedAt, softMs, clock },
    });
    const pressure = result.pressure;
    // A push surface: only a BOUND caller (record exists, not ended, live era
    // equal to the record's) may reach the model. A read-only sample of the
    // same transcript (null era, ended id, era mismatch) can still be usable
    // and imperative, and stays silent.
    if (result.binding !== "bound") {
      return { status: "silent", reason: `unbound caller: ${result.bindingReason}`, capture, result, output: null };
    }
    if (!result.deliverable || !pressure) {
      return { status: "silent", reason: result.deliverable ? "no pressure" : (result.unusableReason ?? "unusable"), capture, result, output: null };
    }
    // ISS-1428: the notice is decided from the record this sample was
    // persisted into, and claimed under the lock against it. The record must
    // still hold THIS sample (a newer sample, reset or stamp since means the
    // decision is not ours to act on); a refusal of any kind is silent.
    const record = readPresenceRecord(root, sessionId);
    const intel = record?.sessionIntel ?? null;
    const ours = intel !== null && intel.lastSample !== null && intel.lastSample.sampledAt === pressure.sampledAt;
    if (!ours) return { status: "silent", reason: "the record no longer holds this sample", capture, result, output: null };
    const facts = noticeFactsOf(intel.lastSample!);
    const candidate = decideFromRecord(intel, cfg);
    // Plan 6.2: the arrangement is read only for a candidate that would ask,
    // and before the claim; the claim checks the pair against its table.
    const arrangementRule = needsArrangementRule(candidate) ? arrangementRuleInForce(root, record) : null;
    const final = resolveFinal(candidate, arrangementRule);
    if (final === null || facts === null) return { status: "silent", reason: `state ${pressure.state}, no notice due`, capture, result, output: null };
    if (!claimNotice(root, sessionId, noticeSeenOf(intel), candidate, final, now, cfg)) {
      return { status: "silent", reason: "notice not claimed (superseded or already delivered)", capture, result, output: null };
    }
    if (final === "settle") return { status: "silent", reason: "owed catch-up settled by a rule", capture, result, output: null };
    const output = JSON.stringify({ hookSpecificOutput: { hookEventName: PROMPT_HOOK_EVENT_NAME, additionalContext: renderNotice(final, facts, "hook", noticeDetailFor(final, intel, arrangementRule, () => readLineMemoTip(root, sessionId))) } });
    return { status: "emitted", reason: null, capture, result, output };
  } catch (err) {
    return skipped(err instanceof Error ? err.message : String(err));
  }
}
