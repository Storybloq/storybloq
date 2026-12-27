/**
 * T-499: the ceiling resolver. Pure. Precedence:
 *   1 measured-session  median preTokens of THIS session's auto boundaries
 *                       attributed to the target's non-null era;
 *   2 measured-project  other sessions' auto boundaries with the SAME
 *                       captured window, non-null era and startup capture
 *                       (>= 2 sessions, >= 5 boundaries);
 *   3 setting           ceilingFraction x autoCompactWindowAtStart;
 *   4 model             ceilingFraction x native window (1M flag or 200k);
 *   5 unknown.
 * Every result names its source, confidence and basis. A scanned high-water
 * mark never promotes: above the forecast it keeps the forecast and raises a
 * conflict, which the sampler floors at advisory. An observed AUTO BOUNDARY
 * does promote (ISS-1197 commit 3): it measures where compaction actually
 * fired, so a forecast below one this session has already passed is raised to
 * it rather than left to report "97%" of a point already behind. The raise is
 * scoped to the window it was measured under and refused outright above the
 * window the resolution is forecasting from, rather than clamped down to it;
 * it is also not monotonic, because ledger retention (per-session newest
 * `boundarySampleCount`, then the global cap) can evict the boundary the raise
 * rests on, after which the ceiling falls back to the forecast.
 *
 * ISS-1541: where compaction fires depends on the model, so 1 and 2 compare
 * boundaries of the target's model first. Boundaries whose model was never
 * recorded stand in only when not one entry matches, at medium confidence at
 * most; a boundary known to be another model's is never used, and never
 * raises a forecast. A source strictly under `disprovenBelow` is passed over
 * and the next one that stands answers, at medium confidence at most; when none
 * stands the result is 5, with the highest of them in `disproven`.
 */

import { modelOrNull } from "../../presence/session-intel-fields.js";
import type { SessionIntelConfig } from "./config.js";
import type { LedgerEntry } from "./boundary-ledger.js";
import type { CeilingEvidence, CeilingResolution, DisprovenSource, ModelCohort, ModelEvidence, OwnExclusion, TargetProvenance } from "./types.js";

export interface ResolveCeilingInput {
  readonly sessionId: string;
  readonly target: TargetProvenance;
  readonly ledger: readonly LedgerEntry[];
  /** Current settings are retained for API compatibility, never session pressure evidence. */
  readonly liveSetting: { readonly value: number; readonly basis: string } | null;
  /** ISS-1541: the model the context was counted under; the latest model only when there is no count. The two fields below belong to it. */
  readonly targetModel: string | null;
  readonly oneMillionFlag: boolean | null;
  readonly modelEvidence: ModelEvidence;
  readonly highWaterMark: number | null;
  /** ISS-1541: a forecast strictly under this is disproven by this session (`disproof.ts`). */
  readonly disprovenBelow?: number | null;
  readonly cfg: SessionIntelConfig;
}

export const NATIVE_WINDOW_1M = 1_000_000;
export const NATIVE_WINDOW_DEFAULT = 200_000;
/** A pool measures only from this many other sessions and boundaries. */
const POOL_MIN_SESSIONS = 2;
const POOL_MIN_BOUNDARIES = 5;

function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

const ts = (e: LedgerEntry) => Date.parse(e.timestamp);

/**
 * ISS-1197 commit 3: the highest `preTokens` THIS session has actually
 * auto-compacted at. Era-agnostic on purpose: when the boundary belongs to a
 * previous era, `measured-session` cannot consume it and the resolver falls
 * through to a forecast, which is exactly the case that went wrong in the
 * field (an auto boundary at 416,642 under a 416,250 forecast, read out as
 * "97%" of a point the session was already past).
 *
 * Window-scoped, by the same rule `measured-project` pools on: an entry is
 * skipped when its `autoCompactWindowAtStart` and the target's are both known
 * and unequal. Crossing a window change is what makes the raise dangerous
 * rather than merely wrong: a 450k-era boundary carried into a session
 * restarted at 200k would hold the ceiling at 416,642 while compaction fires
 * at 185,000, suppressing advisory, imperative and compact-needed through the
 * very event the raise exists to predict. When either side is unknown the
 * entry still counts here rather than being discarded over a missing field,
 * which matters because the unknown side is the common one: `query.ts` stamps
 * every boundary outside the live era with a null era and a null window, and
 * `capture.ts` does the same when the window read fails. What keeps that safe
 * is the caller, which REFUSES any floor above the window it is forecasting
 * from, so an unattributable boundary can sharpen the forecast but never
 * exceed it.
 *
 * Manual and unclassified triggers are excluded: a user compacting early
 * measures nothing about where compaction fires on its own. So is a boundary
 * known to be another model's (ISS-1541).
 */
function observedAutoFloor(ledger: readonly LedgerEntry[], sessionId: string, targetWindow: number | null, model: string | null): number | null {
  let floor: number | null = null;
  for (const e of ledger) {
    if (e.sessionId !== sessionId || e.trigger !== "auto" || e.preTokens === null) continue;
    if (targetWindow !== null && e.autoCompactWindowAtStart !== null && e.autoCompactWindowAtStart !== targetWindow) continue;
    if (model !== null && e.model !== undefined && e.model !== model) continue;
    if (floor === null || e.preTokens > floor) floor = e.preTokens;
  }
  return floor;
}

type Unjudged = Omit<CeilingResolution, "evidence">;

function withConflict(r: Unjudged, hwm: number | null, notes: readonly string[], observedFloor: number | null, targetWindow: number | null): Unjudged {
  let ceiling = r.ceiling;
  let basis = r.basis;
  let conflict = r.conflict;
  // An auto boundary is a MEASUREMENT of the fire point, so a forecast below
  // one is not in conflict with the evidence, it has been replaced by it.
  //
  // Not applied to `measured-session`: that source is this session's own auto
  // boundaries within the CURRENT era, and its median is the deliberate robust
  // estimator of where the NEXT compaction fires, while the floor is taken
  // across eras; raising the one by the other both imports a prior era's fire
  // point and, whenever the floor comes from the current era, turns that
  // median into a max. Confidence is untouched either way: the raise sharpens
  // the number, not the provenance.
  //
  // The bound is the window this resolution is forecasting from: the target's
  // startup-captured window, or, when there is none, the native window the
  // model path uses (non-null only there). A floor above it was measured under
  // a different window state, so it is evidence about THAT state and none
  // about this one: the raise has no basis and is refused outright rather than
  // clamped down to the bound, which would report a number no evidence
  // supports. At or below the bound the boundary is reachable here and raises
  // normally, which is what keeps the field case and an older ledger's
  // null-window entries useful.
  const bound = targetWindow ?? r.nativeWindow ?? null;
  if (r.source !== "measured-session" && ceiling !== null && observedFloor !== null && observedFloor > ceiling && !(bound !== null && observedFloor > bound)) {
    ceiling = observedFloor;
    basis = `${basis}; raised to observed boundary ${observedFloor}`;
  }
  // Judged against the RAISED ceiling, so a boundary that explains the
  // overshoot clears the conflict instead of reporting it forever. A scanned
  // high-water mark is not evidence of the same kind and never raises: it
  // proves the context got that big, not that compaction fires there.
  if (ceiling !== null && hwm !== null && hwm > ceiling) conflict = conflict ? `${conflict}; high-water exceeds forecast` : "high-water exceeds forecast";
  return { ...r, ceiling, conflict, basis: notes.length ? `${basis}; config: ${notes.join("; ")}` : basis, highWaterMark: hwm };
}

interface Cohort {
  readonly entries: readonly LedgerEntry[];
  readonly cohort: ModelCohort | null;
  readonly matching: number;
  readonly unknown: number;
  /** For the basis: which boundaries these are. */
  readonly label: string;
}

/**
 * ISS-1541: the boundaries that may be compared with the target's model,
 * chosen BEFORE the newest ones are taken. One matching entry is enough to
 * rule the unrecorded ones out: they stand in for a missing answer, they do
 * not outvote a small one.
 *
 * When the target's own model is not known, another session's boundaries are
 * comparable only if theirs is not known either; this session's own are all
 * its own (`own`).
 */
function cohortOf(candidates: readonly LedgerEntry[], model: string | null, own: boolean): Cohort {
  const same = model === null ? [] : candidates.filter((e) => e.model === model);
  const unnamed = candidates.filter((e) => e.model === undefined);
  const counts = { matching: same.length, unknown: unnamed.length };
  if (same.length > 0) return { ...counts, entries: same, cohort: "same-model", label: `on ${model}` };
  if (model === null && own && candidates.length > 0) return { ...counts, entries: candidates, cohort: "any-model", label: "on any model, because the current one is not known" };
  if (unnamed.length > 0) return { ...counts, entries: unnamed, cohort: "unknown-model", label: "whose model was not recorded" };
  return { ...counts, entries: [], cohort: null, label: "" };
}

const newest = (entries: readonly LedgerEntry[], n: number) => [...entries].sort((a, b) => ts(b) - ts(a)).slice(0, n);

/** This session's own boundaries, narrowed one reason at a time so that the first reason that leaves nothing explains the result. */
function ownBoundaries(ledger: readonly LedgerEntry[], sessionId: string, era: string | null, model: string | null): { readonly cohort: Cohort; readonly counts: CeilingEvidence["own"] } {
  const recorded = ledger.filter((e) => e.sessionId === sessionId);
  const automatic = recorded.filter((e) => e.trigger === "auto");
  const counted = automatic.filter((e) => e.preTokens !== null);
  const placed = counted.filter((e) => e.era !== null);
  const inEra = era === null ? [] : placed.filter((e) => e.era === era);
  const cohort = cohortOf(inEra, model, true);
  const excluded: OwnExclusion | null =
    cohort.entries.length > 0 ? null
    : era === null ? "no-proven-era"
    : recorded.length === 0 ? "none-recorded"
    : automatic.length === 0 ? "not-automatic"
    : counted.length === 0 ? "no-token-count"
    : placed.length === 0 ? "no-era"
    : inEra.length === 0 ? "other-era"
    : "other-model";
  return {
    cohort,
    counts: {
      recorded: recorded.length,
      automatic: automatic.length,
      withoutTokens: automatic.length - counted.length,
      noEra: counted.length - placed.length,
      // Without a proven process of this session, none can be called another one's.
      otherEra: era === null ? 0 : placed.length - inEra.length,
      otherModel: model === null ? 0 : inEra.length - cohort.matching - cohort.unknown,
      unknownModel: cohort.unknown,
      eligible: cohort.entries.length,
      excluded,
    },
  };
}

const named = (s: Unjudged): DisprovenSource => ({ source: s.source, ceiling: s.ceiling!, sampleCount: s.sampleCount });
const listed = (l: readonly DisprovenSource[]) => l.map((d) => `${d.source} ${Math.round(d.ceiling)}`).join(", ");

export function resolveCeiling(input: ResolveCeilingInput): CeilingResolution {
  const { cfg, target, ledger, sessionId } = input;
  const capture = target.capture;
  const captureKind = capture?.captureKind ?? "absent";
  const window = capture?.captureKind === "startup" ? capture.autoCompactWindowAtStart : null;
  // A name the ledger would not store cannot be compared with one it did.
  const model = modelOrNull(input.targetModel);
  // ISS-1197 commit 3: computed once, applied by `withConflict` to whichever
  // source wins, so every path gets the same treatment. The window it is
  // scoped to is the startup-captured one; the model path has none and is
  // bounded by `nativeWindow` instead.
  const floor = observedAutoFloor(ledger, sessionId, window, model);
  const base = {
    sampleCount: 0,
    independentSessions: 0,
    effectiveSampleWindow: 0,
    autoCompactWindowAtStart: window,
    captureKind,
    nativeWindow: null as number | null,
    highWaterMark: input.highWaterMark,
    conflict: null as string | null,
    disproven: null as number | null,
  };
  /** Every source that can answer, in order of precedence. The first one does. */
  const sources: Unjudged[] = [];

  // 1. measured-session
  const own = ownBoundaries(ledger, sessionId, target.era, model);
  if (own.cohort.entries.length > 0) {
    const sample = newest(own.cohort.entries, cfg.boundarySampleCount);
    const reduced = sample.length < cfg.boundarySampleCount ? ` (window ${sample.length} of ${cfg.boundarySampleCount} configured; ledger holds fewer)` : "";
    sources.push({
      ...base,
      ceiling: median(sample.map((e) => e.preTokens!)),
      source: "measured-session",
      confidence: own.cohort.cohort === "same-model" && sample.length >= 3 ? "high" : "medium",
      sampleCount: sample.length,
      independentSessions: 1,
      effectiveSampleWindow: sample.length,
      basis: `median preTokens of ${sample.length} auto boundaries in this session's process era, ${own.cohort.label}${reduced}`,
    });
  }

  // 2. measured-project
  const sameWindow = window === null ? [] : ledger.filter(
    (e) => e.sessionId !== sessionId && e.trigger === "auto" && e.era !== null && e.captureKind === "startup" && e.autoCompactWindowAtStart === window && e.preTokens !== null,
  );
  const pool = cohortOf(sameWindow, model, false);
  // Select the sample FIRST, then judge diversity on what is actually
  // pooled: three sessions in the ledger prove nothing if the newest
  // window is one session's boundaries.
  const poolSample = newest(pool.entries, Math.max(cfg.boundarySampleCount, POOL_MIN_BOUNDARIES));
  const poolSessions = new Set(poolSample.map((e) => e.sessionId)).size;
  if (poolSessions >= POOL_MIN_SESSIONS && poolSample.length >= POOL_MIN_BOUNDARIES) {
    sources.push({
      ...base,
      ceiling: median(poolSample.map((e) => e.preTokens!)),
      source: "measured-project",
      confidence: pool.cohort === "same-model" && poolSessions >= 3 ? "high" : "medium",
      sampleCount: poolSample.length,
      independentSessions: poolSessions,
      effectiveSampleWindow: poolSample.length,
      basis: `median preTokens of ${poolSample.length} auto boundaries from ${poolSessions} other sessions captured at startup with autoCompactWindow ${window}, ${pool.label}`,
    });
  }

  // 3. setting. Live settings and late captures cannot prove what this process
  // started with. They remain available for configuration advice, never pressure.
  if (window !== null) {
    sources.push({
      ...base,
      ceiling: cfg.ceilingFraction * window,
      source: "setting",
      confidence: "high",
      basis: `${cfg.ceilingFraction} x autoCompactWindow ${window} captured at process start`,
    });
  } else if (capture && capture.captureKind !== "late" && model !== null) {
    // 4. model
    const nativeWindow = input.oneMillionFlag ? NATIVE_WINDOW_1M : NATIVE_WINDOW_DEFAULT;
    const seen = input.modelEvidence;
    sources.push({
      ...base,
      ceiling: cfg.ceilingFraction * nativeWindow,
      source: "model",
      confidence: seen === "full" ? "medium" : "low",
      nativeWindow,
      conflict: seen === "none" ? "no model-window evidence" : null,
      basis: `${cfg.ceilingFraction} x native window ${nativeWindow} for ${model} (${seen === "none" ? "no model-window record; 200k assumed" : `1M flag ${input.oneMillionFlag ? "set" : "not set"} from ${seen} scan`})`,
    });
  }

  // ISS-1541: every source is first raised to what was observed, then tested.
  // This session's own boundaries on the model it runs now are measurements of
  // the point itself, so a higher count says something about that count only.
  const threshold = input.disprovenBelow ?? null;
  const judged = sources.map((s) => withConflict(s, input.highWaterMark, cfg.notes, floor, window));
  const standing = judged.filter((s) =>
    threshold === null || s.ceiling! >= threshold || (s.source === "measured-session" && own.cohort.cohort === "same-model"));
  const ownDisproven = judged.some((s) => s.source === "measured-session" && !standing.includes(s));

  const evidence: CeilingEvidence = {
    model,
    own: ownDisproven ? { ...own.counts, excluded: "disproven" } : own.counts,
    pool: {
      sameWindow: sameWindow.length,
      matching: pool.matching,
      unknown: pool.unknown,
      used: poolSample.length,
      sessions: poolSessions,
      minSessions: POOL_MIN_SESSIONS,
      minBoundaries: POOL_MIN_BOUNDARIES,
      cohort: pool.cohort,
    },
    next: standing[1]?.source ?? null,
    disproven: judged.filter((s) => !standing.includes(s)).map(named),
  };
  const chosen = standing[0];
  if (chosen) {
    const passed = judged.slice(0, judged.indexOf(chosen)).map(named);
    if (passed.length === 0) return { ...chosen, evidence };
    return {
      ...chosen,
      confidence: chosen.confidence === "high" ? "medium" : chosen.confidence,
      basis: `${chosen.basis}; not used: ${listed(passed)}, disproven by this session's own count`,
      evidence,
    };
  }
  if (judged.length > 0) {
    return {
      ...base, ceiling: null, source: "unknown", confidence: null, evidence,
      disproven: Math.max(...judged.map((s) => s.ceiling!)),
      basis: `every auto-compaction forecast is disproven by this session's own count: ${listed(judged.map(named))}`,
    };
  }

  // 5. unknown
  if (!capture || capture.captureKind === "late") {
    return {
      ...base, ceiling: null, source: "unknown", confidence: null, evidence,
      basis: "session-start compaction window was not captured; current settings are not session evidence",
    };
  }
  return {
    ...withConflict({ ...base, ceiling: null, source: "unknown", confidence: null, basis: "no capture, no setting, no measured boundary, no model evidence" }, input.highWaterMark, cfg.notes, floor, window),
    evidence,
  };
}
