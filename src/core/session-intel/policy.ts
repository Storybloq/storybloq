/**
 * ISS-1428 (handover lines slice C): the context notice, decided and worded in
 * one place. Every surface that pushes text into the model's context (the
 * UserPromptSubmit hook, the MCP and CLI banners, the autonomous guide) calls
 * these and nothing else decides or words a notice.
 *
 *   band      the sampler's raw state: advisory, imperative, compact-needed.
 *   era       the span between two compaction boundaries (`lastBoundaryAt`).
 *   notice    one per band per era, on whichever surface carries it first.
 *   covered   a stamp for this era whose tokens are no more than the headroom
 *             before the imperative line (or anywhere after it).
 *
 * ISS-1541: a sample can also be past every forecast. It has no band and no
 * expected point; it is asked for once per era, by its own text, and the marks
 * of the era are shared with the bands.
 *
 * Pure: no file access. The claim that makes a notice "delivered" lives with
 * the presence bridge (`claimNotice`) and runs `decideFromRecord` again on the
 * locked record.
 */

import { SAMPLE_POLICY, type CeilingConfidence, type CeilingSource, type SessionIntelPresence, type SessionIntelSample } from "../../presence/session-intel-fields.js";
import type { SessionIntelConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Thresholds
// ---------------------------------------------------------------------------

export interface EffectiveThresholds {
  readonly advisoryPct: number;
  readonly imperativePct: number;
  readonly imperativeHeadroomTokens: number;
  readonly compactNeededPct: number;
  /** Null when the expected point is unknown. */
  readonly point: number | null;
  /**
   * The token count at which the imperative band starts: the later of the
   * share and the headroom lines (owner ruling r-awey8xrtwqf1r005). Never
   * relaxed.
   */
  readonly imperativeLine: number | null;
  readonly compactLine: number | null;
  /** The imperative line is at or past the compact line, so the band holds no token count at all. */
  readonly bandEmpty: boolean;
  /**
   * This session's `session alert` override: `applied` when its values are in
   * use, `ignored` when its pct no longer sits between the project's advisory
   * and compact values (then the project's values are used, whole), null when
   * there is none.
   */
  readonly override: "applied" | "ignored" | null;
  /** The ignored override's pct, for the reason line; null otherwise. */
  readonly ignoredOverridePct: number | null;
}

/** Whether an imperative pct fits the project: above its advisory value and below its compact value. */
export function imperativePctFits(cfg: SessionIntelConfig, pct: number): boolean {
  return pct > cfg.advisoryPct && pct < cfg.compactNeededPct;
}

/**
 * The thresholds one session is held to, for every reader alike (the sampler,
 * coverage, the notice and `session alert`).
 */
export function effectiveThresholds(cfg: SessionIntelConfig, intel: SessionIntelPresence | null, point: number | null): EffectiveThresholds {
  const ov = intel?.override ?? null;
  const ignored = ov !== null && ov.imperativePct !== null && !imperativePctFits(cfg, ov.imperativePct);
  const use = ov !== null && !ignored;
  const imperativePct = use && ov.imperativePct !== null ? ov.imperativePct : cfg.imperativePct;
  const imperativeHeadroomTokens = use && ov.imperativeHeadroomTokens !== null ? ov.imperativeHeadroomTokens : cfg.imperativeHeadroomTokens;
  const known = point !== null && Number.isFinite(point) && point > 0;
  const imperativeLine = known ? Math.max(imperativePct * point, point - imperativeHeadroomTokens) : null;
  const compactLine = known ? cfg.compactNeededPct * point : null;
  return {
    advisoryPct: cfg.advisoryPct,
    imperativePct,
    imperativeHeadroomTokens,
    compactNeededPct: cfg.compactNeededPct,
    point: known ? point : null,
    imperativeLine,
    compactLine,
    bandEmpty: imperativeLine !== null && compactLine !== null && imperativeLine >= compactLine,
    override: ov === null ? null : ignored ? "ignored" : "applied",
    ignoredOverridePct: ignored ? ov.imperativePct : null,
  };
}

/** The reason line's clause for an ignored override, or null. */
export function ignoredOverrideReason(th: EffectiveThresholds): string | null {
  if (th.override !== "ignored") return null;
  return `this session's threshold override (imperativePct ${th.ignoredOverridePct}) is ignored: it is no longer above the project's advisoryPct ${th.advisoryPct} and below its compactNeededPct ${th.compactNeededPct}, so the project's values apply`;
}

/** The reason line's clause for an empty imperative band, or null. */
export function emptyBandReason(th: EffectiveThresholds): string | null {
  if (!th.bandEmpty || th.imperativeLine === null || th.compactLine === null) return null;
  return `the imperative band is empty: its line (${Math.round(th.imperativeLine)}, the later of ${th.imperativePct} x ${Math.round(th.point!)} and ${th.imperativeHeadroomTokens} tokens of headroom) is at or past the compact line (${Math.round(th.compactLine)}), so the state goes from advisory straight to compact-needed`;
}

// ---------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------

/** A stamp exists for the record's current era. */
export function stampedThisEra(intel: SessionIntelPresence): boolean {
  return intel.handoverWrittenAt !== null && intel.handoverBoundaryAt === intel.lastBoundaryAt;
}

/**
 * Whether the era's stamp answers the notice. It does not depend on the
 * current token count, so once it holds it holds until the boundary. A stamp
 * with unknown tokens never covers.
 */
export function eraCovered(intel: SessionIntelPresence, th: EffectiveThresholds): boolean {
  if (!stampedThisEra(intel)) return false;
  if (intel.tokensAtHandover === null || th.imperativeLine === null) return false;
  return intel.tokensAtHandover >= th.imperativeLine - th.imperativeHeadroomTokens;
}

/**
 * ISS-1541: the point coverage is measured from: the expected one, or, when
 * every forecast is disproven, the highest of them. Coverage only: a disproven
 * forecast is never shown as the expected point.
 */
export function pointOfSample(sample: SessionIntelSample | null): number | null {
  return sample === null ? null : sample.ceiling ?? sample.disproven;
}

/**
 * ISS-1541: the record's own last sample when today's rules have judged it. A
 * sample of an older build may name a forecast this session has disproven, so
 * nothing is said or decided on one: its count is a fact, its point is not.
 * An older build can put one in place at any moment, so whoever reads a record
 * again asks again.
 */
export function currentSample(intel: SessionIntelPresence | null): SessionIntelSample | null {
  const s = intel?.lastSample ?? null;
  return s !== null && s.policy === SAMPLE_POLICY ? s : null;
}

/** The thresholds for the record's own last sample, as coverage reads them. */
export function thresholdsForRecord(intel: SessionIntelPresence, cfg: SessionIntelConfig): EffectiveThresholds {
  return effectiveThresholds(cfg, intel, pointOfSample(currentSample(intel)));
}

/** ISS-1541: the context is past every forecast, by the current count and not by an earlier, higher one. */
export function isPastForecast(s: Pick<SessionIntelSample, "contextTokens" | "ceiling" | "disproven">): boolean {
  return s.ceiling === null && s.disproven !== null && s.contextTokens !== null && s.contextTokens > s.disproven;
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

/** What the record alone says. */
export type NoticeCandidate = "none" | "covered" | "rule" | "ask" | "ask-past-forecast" | "uncovered" | "catch-up";
/** The six texts. */
export type NoticeKind = "covered" | "rule" | "ask" | "ask-past-forecast" | "uncovered" | "catch-up";
/** What a call does once the arrangement rule is known: emit a kind, settle `owed` silently, or nothing. */
export type FinalAction = NoticeKind | "settle" | null;

/**
 * The candidate from the record and its own `lastSample`. The claim runs this
 * again under the lock, on the locked record, and refuses when it differs.
 */
export function decideFromRecord(intel: SessionIntelPresence, cfg: SessionIntelConfig): NoticeCandidate {
  const s = currentSample(intel);
  if (!s) return "none";
  const raw = s.rawState;
  // A catch-up is for a compaction that happened, so not for `spanOwes`.
  if (raw === "ok" || raw === "advisory") return intel.owed !== null ? "catch-up" : "none";
  if (isPastForecast(s)) {
    if (intel.lastImperativeEmittedAt !== null || intel.compactNeededEmittedAt !== null) return "none";
    return intel.rule !== null || eraCovered(intel, thresholdsForRecord(intel, cfg)) ? "none" : "ask-past-forecast";
  }
  if (raw !== "imperative" && raw !== "compact-needed") return "none";
  const covered = eraCovered(intel, thresholdsForRecord(intel, cfg));
  if (raw === "imperative") {
    if (intel.lastImperativeEmittedAt !== null) return "none";
    if (intel.rule !== null) return "rule";
    return covered ? "covered" : "ask";
  }
  if (intel.compactNeededEmittedAt !== null || intel.rule !== null || covered) return "none";
  return "uncovered";
}

/** A rule found on an arrangement party at notice time. */
export interface ArrangementRuleInForce {
  readonly arrangementId: string;
  readonly where: string | null;
}

/** Only these candidates look the arrangement rule up. */
export function needsArrangementRule(candidate: NoticeCandidate): boolean {
  return candidate === "ask" || candidate === "ask-past-forecast" || candidate === "uncovered" || candidate === "catch-up";
}

export function resolveFinal(candidate: NoticeCandidate, arrangementRule: ArrangementRuleInForce | null): FinalAction {
  switch (candidate) {
    case "none": return null;
    case "covered": return "covered";
    case "rule": return "rule";
    case "ask": return arrangementRule ? "rule" : "ask";
    case "ask-past-forecast": return arrangementRule ? null : "ask-past-forecast";
    case "uncovered": return arrangementRule ? null : "uncovered";
    case "catch-up": return arrangementRule ? "settle" : "catch-up";
  }
}

/** The fixed table a claim checks: exactly the pairs `resolveFinal` can produce with a non-null action. */
export function finalAllowed(candidate: NoticeCandidate, final: FinalAction): boolean {
  switch (candidate) {
    case "covered": return final === "covered";
    case "rule": return final === "rule";
    case "ask": return final === "ask" || final === "rule";
    case "ask-past-forecast": return final === "ask-past-forecast";
    case "uncovered": return final === "uncovered";
    case "catch-up": return final === "catch-up" || final === "settle";
    default: return false;
  }
}

// ---------------------------------------------------------------------------
// Texts
// ---------------------------------------------------------------------------

export type NoticeSurface = "hook" | "mcp" | "cli" | "guide";

export interface MeasuredFacts {
  readonly kind?: "measured";
  readonly used: number;
  readonly point: number;
  readonly source: CeilingSource;
  readonly confidence: CeilingConfidence | null;
}

/** ISS-1541: the count is known and is past every forecast. There is no expected point to name. */
export interface PastForecastFacts {
  readonly kind: "past-forecast";
  readonly used: number;
  readonly disproven: number;
}

export type NoticeFacts = MeasuredFacts | PastForecastFacts;

/** The numbers of a sample, or null when it has none to report (no notice is possible then). */
export function noticeFactsOf(sample: SessionIntelSample): NoticeFacts | null {
  if (sample.contextTokens === null) return null;
  if (sample.ceiling !== null) return { kind: "measured", used: sample.contextTokens, point: sample.ceiling, source: sample.ceilingSource, confidence: sample.ceilingConfidence };
  return isPastForecast(sample) ? { kind: "past-forecast", used: sample.contextTokens, disproven: sample.disproven! } : null;
}

export const count = (v: number) => Math.round(v).toLocaleString("en-US");
const n = count;

/** ISS-1541: what a session past every forecast knows, for the notice and for `session intel` alike. */
export function passedEveryForecast(disproven: number): string {
  return `this session has passed every auto-compaction forecast (highest ${count(disproven)}), so where compaction fires is not known`;
}

/** `H`: the numbers first, before the percentage. */
export function noticeHead(f: NoticeFacts): string {
  if (f.kind === "past-forecast") {
    const passed = passedEveryForecast(f.disproven);
    return `Context: ${n(f.used)} tokens in use. ${passed[0]!.toUpperCase()}${passed.slice(1)}.`;
  }
  const pct = Math.round((f.used / f.point) * 100);
  const where = `auto-compaction is expected near ${n(f.point)} (${f.source}${f.confidence ? `, ${f.confidence} confidence` : ""})`;
  const tail = f.used >= f.point
    ? `${n(f.used - f.point)} past the expected point (${pct}%)`
    : `about ${n(f.point - f.used)} left (${pct}%)`;
  return `Context: ${n(f.used)} tokens in use; ${where}; ${tail}.`;
}

export interface NoticeDetail {
  /** `covered`: the stamp's file, or the `--covered-by` text. */
  readonly file?: string | null;
  readonly coveredBy?: string | null;
  /** `rule`: where the rule says handovers live. */
  readonly where?: string | null;
  /** `ask` and `catch-up`: the tip of the line this session is on (commit 3). */
  readonly tip?: string | null;
  /** `catch-up`: it is owed for a compaction before the latest one (ISS-1541). */
  readonly earlier?: boolean;
}

export function renderNotice(kind: NoticeKind, facts: NoticeFacts, surface: NoticeSurface, detail: NoticeDetail = {}): string {
  const tool = surface === "cli" ? "storybloq handover create" : "storybloq_handover_create";
  const line = detail.tip ? ` It continues the line this session is on (${detail.tip}).` : "";
  const H = noticeHead(facts);
  let text: string;
  switch (kind) {
    case "ask":
    case "ask-past-forecast": {
      const keep = surface === "guide" ? "keep driving the state machine" : "keep working";
      text = `${H} Write a handover now with ${tool}, then ${keep} in this same turn.${line} \`storybloq handover template\` gives the scaffold. One handover covers this compaction and this notice does not repeat before it. Do not stop and do not ask the user whether to continue: the session continues through auto-compaction.`;
      break;
    }
    case "covered":
      text = detail.coveredBy
        ? `${H} This compaction is covered by ${detail.coveredBy}: nothing to write. Keep working.`
        : `${H} Your handover ${detail.file ? `${detail.file} ` : ""}covers this compaction: nothing to write. Keep working.`;
      break;
    case "rule":
      text = `${H} No handover is asked for here: handover suppressed by session rule (${detail.where ?? "set for this session"}). Keep working.`;
      break;
    case "uncovered":
      text = `${H} No handover that covers this compaction is recorded for this session. If you already wrote one, nothing more is needed. Otherwise, if one short handover fits in a single step, write it now with ${tool}; if not, keep working and write it first thing after the compaction, from the summary. This notice is for this compaction only.`;
      break;
    case "catch-up":
      text = detail.earlier
        ? `No handover is recorded for an earlier compaction in this session. If you wrote one, nothing more is needed. Otherwise write one now with ${tool}, from the summary above, before new work; then keep working.${line}`
        : `No handover is recorded for this session for the auto-compaction that just happened. If you wrote one, nothing more is needed. Otherwise write one now with ${tool}, from the summary above, before new work; then keep working.${line}`;
      break;
  }
  return surface === "hook" ? `[storybloq] ${text}` : text;
}

/** The detail a kind needs, read from the record (and the arrangement rule, when that decided it). */
/**
 * `tip` is read lazily: only an `ask` or `catch-up` text calls it, so a
 * delivered notice costs at most one memo read and every other path none.
 */
export function noticeDetailFor(kind: NoticeKind, intel: SessionIntelPresence, arrangementRule: ArrangementRuleInForce | null, tip: (() => string | null) | null = null): NoticeDetail {
  if (kind === "catch-up") return { ...(tip === null ? {} : { tip: tip() }), earlier: intel.owed !== null && intel.owed.boundaryAt !== intel.lastBoundaryAt };
  if ((kind === "ask" || kind === "ask-past-forecast") && tip !== null) return { tip: tip() };
  if (kind === "covered") return { file: intel.handoverFile, coveredBy: intel.coveredBy };
  if (kind === "rule") {
    if (intel.rule !== null) return { where: intel.rule.where };
    if (arrangementRule !== null) return { where: arrangementRule.where ?? `set on arrangement ${arrangementRule.arrangementId}` };
  }
  return {};
}
