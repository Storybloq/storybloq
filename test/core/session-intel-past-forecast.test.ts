/**
 * ISS-1541, commit B: a forecast this session has disproven is not reported as
 * a fact. The rows of the plan's sections 1, 4, 5, 5a and 6.
 *
 * Except where a row says pure, everything runs through the real entry points
 * (the prompt hook, the banner, the guide, the handover stamp) over a real
 * transcript and one presence record.
 *
 * The setting forecast is 0.925 x 300,000 = 277,500 and the allowance is the
 * floor, 25,000, so the count that disproves it is 302,501.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleHandoverCreate } from "../../src/cli/commands/handover.js";
import { formatSessionIntelMd, handleSessionIntelPrompt } from "../../src/cli/commands/session-intel.js";
import { coverReply, handleSessionAlert } from "../../src/cli/commands/session-alert.js";
import { writeArrangementUnlocked } from "../../src/core/arrangement-loader.js";
import { initProject } from "../../src/core/init.js";
import { applyPresenceEnrichment, LIFECYCLE_LOCK_BUDGET_MS } from "../../src/core/presence-enrichment.js";
import { ingestBoundaries, type LedgerEntry } from "../../src/core/session-intel/boundary-ledger.js";
import { ensureCapture } from "../../src/core/session-intel/capture.js";
import { resolveCeiling, type ResolveCeilingInput } from "../../src/core/session-intel/ceiling-resolver.js";
import { resolveSessionIntelConfig } from "../../src/core/session-intel/config.js";
import { countEvidence, disproofStanding } from "../../src/core/session-intel/disproof.js";
import { resetLedgerRoutingCache } from "../../src/core/session-intel/ledger-root.js";
import { decideFromRecord, finalAllowed, noticeHead, renderNotice, resolveFinal, type FinalAction, type NoticeKind } from "../../src/core/session-intel/policy.js";
import { applyAssumedReset, applyBoundaryReset, fellPastForecast, healIntel, markCompactPending, peekPending, persistSample, readPresenceRecord, reconcileIntel, stampHandover, type HandoverStampObservation, type SampleResolution } from "../../src/core/session-intel/presence-bridge.js";
import { processEra } from "../../src/core/session-intel/process-era.js";
import { bannerJson, deliverBanner, guideDirectiveFor, statusPushesFor, tokenPressureBannerFor } from "../../src/core/session-intel/push.js";
import { sampleSession } from "../../src/core/session-intel/query.js";
import { computeSample, jumpAllowanceFor } from "../../src/core/session-intel/sampler.js";
import { readCoarseTokenPressureForSession } from "../../src/core/session-intel/status-projection.js";
import { DEFAULT_TAIL_LINES, scanTail } from "../../src/core/session-intel/transcript-scan.js";
import type { TokenPressureSample } from "../../src/core/session-intel/types.js";
import { emptySessionIntel, type SessionIntelPresence } from "../../src/presence/session-intel-fields.js";
import { SID, assistantRecord, boundaryRecord, inLanguage, localCommandRecord, provenProcess, writeTranscript } from "./session-intel-fixtures.js";

/** What another process does between the next sample and the moment its caller reads the record again; runs once. */
const afterSampling = vi.hoisted(() => ({ once: null as (() => void) | null }));
vi.mock("../../src/core/session-intel/query.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/core/session-intel/query.js")>();
  return {
    ...real,
    sampleSession: (opts: Parameters<typeof real.sampleSession>[0]) => {
      const r = real.sampleSession(opts);
      const other = afterSampling.once;
      afterSampling.once = null;
      other?.();
      return r;
    },
  };
});

const A = "claude-model-a";
const B = "claude-model-b";
const WINDOW = 300_000;
const SETTING = 0.925 * WINDOW; // 277,500
const cfg = resolveSessionIntelConfig(null);
const SOFT = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

const HEAD = (used: string, highest = "277,500") =>
  `Context: ${used} tokens in use. This session has passed every auto-compaction forecast (highest ${highest}), so where compaction fires is not known.`;
const IMMEDIATE = "No handover is recorded for this session for the compaction that just happened.";
const EARLIER = "No handover is recorded for an earlier compaction in this session.";
/** A catch-up as the prompt hook delivers it, whole. */
const catchUp = (first: string) => `[storybloq] ${first} If you wrote one, nothing more is needed. Otherwise write one now with storybloq_handover_create, from the summary above, before new work; then keep working.`;

// ---------------------------------------------------------------------------
// One session, driven sample by sample
// ---------------------------------------------------------------------------

interface Sess {
  readonly base: string;
  readonly root: string;
  readonly projects: string;
  readonly userSettings: string;
  readonly lines: string[];
  readonly era: string;
  path: string;
  t: number;
  readonly texts: string[];
  readonly kinds: string[];
}

const bases: string[] = [];
const saved = { ...process.env };
beforeEach(() => {
  process.env.CLAUDE_CODE_SESSION_ID = SID;
  process.env.CLAUDE_PID = String(process.pid);
  delete process.env.STORYBLOQ_CLIENT;
  processEra.reset();
  resetLedgerRoutingCache();
});
afterEach(() => {
  for (const k of ["CLAUDE_PID", "CLAUDE_CODE_SESSION_ID", "STORYBLOQ_CLIENT"]) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
  processEra.reset();
  afterSampling.once = null;
  for (const b of bases.splice(0)) rmSync(b, { recursive: true, force: true });
});

async function start(window: number | null = WINDOW): Promise<Sess> {
  const era = provenProcess().id; // before the capture, which asks once
  const base = realpathSync(mkdtempSync(join(tmpdir(), "si-past-")));
  bases.push(base);
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  await initProject(root, { name: "past" });
  const projects = join(base, "home", ".claude", "projects");
  mkdirSync(projects, { recursive: true });
  const userSettings = join(base, "home", ".claude", "settings.json");
  writeFileSync(userSettings, JSON.stringify(window === null ? {} : { autoCompactWindow: window }));
  const t = Date.parse("2026-12-20T08:00:00Z");
  ensureCapture({ root, sessionId: SID, source: "startup", now: t - 30 * 60_000, userSettingsPath: userSettings });
  const s: Sess = { base, root, projects, userSettings, lines: [], era, path: "", t, texts: [], kinds: [] };
  save(s);
  return s;
}

function save(s: Sess): void {
  s.path = writeTranscript(s.projects, s.root.replace(/[^A-Za-z0-9]/g, "-"), SID, s.lines);
}
const intelOf = (s: Sess) => readPresenceRecord(s.root, SID)!.sessionIntel!;
const patch = (s: Sess, fn: (i: SessionIntelPresence) => SessionIntelPresence) =>
  expect(applyPresenceEnrichment(s.root, SID, LIFECYCLE_LOCK_BUDGET_MS, "t", (b) => ({ ...b, sessionIntel: fn(b.sessionIntel!) })).status).toBe("written");
const configure = (s: Sess, keys: Record<string, unknown>) => {
  const p = join(s.root, ".story", "config.json");
  const c = JSON.parse(readFileSync(p, "utf8")) as { sessionIntel?: Record<string, unknown> };
  writeFileSync(p, JSON.stringify({ ...c, sessionIntel: { ...c.sessionIntel, ...keys } }));
};

function kindOf(text: string): NoticeKind {
  if (text.includes("passed every auto-compaction forecast")) return "ask-past-forecast";
  if (text.includes("Write a handover now")) return "ask";
  if (text.includes("No handover that covers this compaction is recorded")) return "uncovered";
  if (text.includes("No handover is recorded for")) return "catch-up";
  if (text.includes("covers this compaction: nothing to write")) return "covered";
  if (text.includes("handover suppressed by session rule")) return "rule";
  throw new Error(`unclassified notice: ${text}`);
}

interface TurnOpts { model?: string | null; noUsage?: boolean }
/** One assistant turn, written to the transcript and not sampled. */
function write(s: Sess, tokens: number, o: TurnOpts = {}): void {
  s.t += 60_000;
  const line = assistantRecord({ ts: iso(s.t - 1_000), read: tokens - 2, model: o.model ?? B, noUsage: o.noUsage });
  if (o.model === null) {
    const r = JSON.parse(line) as { message: { model?: string } };
    delete r.message.model;
    s.lines.push(JSON.stringify(r));
  } else s.lines.push(line);
  save(s);
}
function hook(s: Sess) {
  const r = handleSessionIntelPrompt({ sessionId: SID, transcriptPath: s.path, now: s.t, cwd: s.root, projectsDir: s.projects, userSettingsPath: s.userSettings, softBudgetMs: SOFT });
  if (r.status === "emitted") {
    const text = (JSON.parse(r.output!) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    s.texts.push(text);
    s.kinds.push(`${kindOf(text)}@${r.result!.pressure!.contextTokens}`);
  }
  return r;
}
/** One assistant turn, then one prompt-hook call. */
const turn = (s: Sess, tokens: number, o: TurnOpts = {}) => { write(s, tokens, o); return hook(s); };
const bannerOpts = (s: Sess) => ({ now: s.t, cwd: s.root, projectsDir: s.projects, userSettingsPath: s.userSettings, softBudgetMs: SOFT });
/** A turn sampled by a banner that is never delivered: the claim is not made. */
const sampledOnly = (s: Sess, tokens: number, o: TurnOpts = {}) => { write(s, tokens, o); s.t += 31_000; return tokenPressureBannerFor(s.root, bannerOpts(s)); };
/**
 * A sample that has no count: one turn without usage leaves the count before
 * it in place, so as many follow as the scan's tail has lines.
 */
function countless(s: Sess): void {
  s.t += 60_000;
  const line = assistantRecord({ ts: iso(s.t - 1_000), model: B, noUsage: true });
  for (let i = 0; i < DEFAULT_TAIL_LINES; i++) s.lines.push(line);
  save(s);
  s.t += 31_000;
  expect(tokenPressureBannerFor(s.root, bannerOpts(s))).toBeNull();
  expect(intelOf(s).lastSample).toMatchObject({ contextTokens: null, rawState: "unknown", sampledAt: iso(s.t) });
}

type Reset = "observed" | "assumed";
/** `observed`: a boundary record the next sample reconciles. `assumed`: the expiry of a pending event whose boundary never appeared. */
function compact(s: Sess, kind: Reset, o: { trigger?: "auto" | "manual"; pre?: number } = {}): void {
  s.t += 60_000;
  if (kind === "observed") {
    s.lines.push(boundaryRecord({ ts: iso(s.t), pre: o.pre ?? 363_941, trigger: o.trigger }));
    save(s);
  } else patch(s, (i) => applyAssumedReset(i, iso(s.t)));
}
function handover(s: Sess): HandoverStampObservation {
  const out: HandoverStampObservation = { state: null };
  expect(stampHandover(s.root, SID, s.era, null, s.t, { out, cfg }, "bound", { handoverFile: "2026-12-20-01-mine.md" }).status).toBe("written");
  return out;
}
const pressureOf = (r: { result: { pressure: TokenPressureSample | null } | null }) => r.result!.pressure!;

const entry = (sessionId: string, minute: number, pre: number, over: Partial<LedgerEntry> = {}): LedgerEntry =>
  ({ sessionId, era: "1:2", captureKind: "startup", timestamp: iso(Date.parse("2026-12-19T08:00:00Z") + minute * 60_000), trigger: "auto", preTokens: pre, postTokens: 30_000, autoCompactWindowAtStart: WINDOW, ...over });
/** Six boundaries of three other sessions, median 227,000. */
const pool = (over: Partial<LedgerEntry> = {}) => [225_000, 226_000, 227_000, 227_000, 228_000, 229_000].map((p, i) => entry(`other-${i % 3}`, i, p, over));

// ---------------------------------------------------------------------------
// B1 to B4: when a forecast is disproven, and what answers instead
// ---------------------------------------------------------------------------

describe("ISS-1541 B1: the count at which the setting is disproven", () => {
  for (const [tokens, past] of [[300_000, false], [302_500, false], [302_501, true]] as const) {
    it(`${tokens} tokens under a window of 300,000 beside another model's pool: ${past ? "unknown, past every forecast" : "the setting, compact-needed, as today"}`, async () => {
      const s = await start();
      expect(ingestBoundaries(s.root, pool({ model: A }), 20)).toBe("written");
      const r = turn(s, tokens);
      const p = pressureOf(r);
      if (!past) {
        expect(p.ceiling).toMatchObject({ source: "setting", ceiling: SETTING, confidence: "high", disproven: null });
        expect(p).toMatchObject({ state: "compact-needed", rawState: "compact-needed" });
        expect(s.kinds).toEqual([`uncovered@${tokens}`]);
        expect(intelOf(s)).toMatchObject({ disproof: null, owed: null, lastSample: { ceiling: SETTING, disproven: null, policy: 2 } });
        return;
      }
      expect(p.ceiling).toMatchObject({ source: "unknown", ceiling: null, confidence: null, disproven: SETTING });
      expect(p.ceiling.basis).toBe("every auto-compaction forecast is disproven by this session's own count: setting 277500");
      expect(p).toMatchObject({ state: "unknown", rawState: "unknown", pct: null, headroom: null, jumpAllowance: 25_000 });
      expect(r.result).toMatchObject({ usable: false, deliverable: true });
      expect(s.kinds).toEqual([`ask-past-forecast@${tokens}`]);
      expect(s.texts[0]!.startsWith(`[storybloq] ${HEAD("302,501")} Write a handover now`)).toBe(true);
      expect(s.texts[0]).not.toMatch(/%|expected point|expected near/);
      expect(intelOf(s).disproof).toEqual({ below: 277_501, model: B });
      expect(intelOf(s).lastSample).toMatchObject({ state: "unknown", ceiling: null, disproven: SETTING, policy: 2 });
    });
  }
});

describe("ISS-1541 B2: the allowance, and a disproof that stays", () => {
  it("a configured floor is the allowance: 40,000 moves the count to 317,501", async () => {
    const s = await start();
    configure(s, { jumpAllowanceFloorTokens: 40_000 });
    expect(pressureOf(turn(s, 317_500)).ceiling.ceiling).toBe(SETTING);
    expect(pressureOf(turn(s, 317_501))).toMatchObject({ jumpAllowance: 40_000, ceiling: { ceiling: null, disproven: SETTING } });
  });

  it("large steps raise the allowance above the floor, and one number is tested and reported", async () => {
    const s = await start();
    for (const t of [50_000, 95_000, 140_000, 185_000, 230_000, 275_000, 320_000]) write(s, t);
    expect(pressureOf(hook(s))).toMatchObject({ jumpAllowance: 45_000, ceiling: { ceiling: SETTING } }); // 275,000 is proven
    expect(pressureOf(turn(s, 322_501))).toMatchObject({ jumpAllowance: 45_000, ceiling: { ceiling: null, disproven: SETTING } });
  });

  it("the configured cap bounds it", async () => {
    const s = await start();
    configure(s, { jumpAllowanceCapTokens: 30_000 });
    for (const t of [50_000, 95_000, 140_000, 185_000, 230_000, 275_000]) write(s, t);
    expect(pressureOf(turn(s, 307_501))).toMatchObject({ jumpAllowance: 30_000, ceiling: { ceiling: null, disproven: SETTING } });
  });

  it("neither a later, larger allowance nor a lower count revives the forecast; a higher count raises what is proven", async () => {
    const s = await start();
    turn(s, 302_501);
    configure(s, { jumpAllowanceFloorTokens: 140_000 });
    expect(pressureOf(turn(s, 310_000)).ceiling).toMatchObject({ ceiling: null, disproven: SETTING });
    expect(pressureOf(turn(s, 200_000)).ceiling).toMatchObject({ ceiling: null, disproven: SETTING });
    expect(intelOf(s).disproof).toEqual({ below: 277_501, model: B });
    configure(s, { jumpAllowanceFloorTokens: 25_000 });
    turn(s, 330_000);
    expect(intelOf(s).disproof).toEqual({ below: 305_000, model: B });
  });
});

describe("ISS-1541 B3: a disproven source is passed over", () => {
  it("the pool goes first, and the setting answers at medium confidence, naming it", async () => {
    const s = await start();
    ingestBoundaries(s.root, pool(), 20);
    expect(pressureOf(turn(s, 252_000)).ceiling).toMatchObject({ source: "measured-project", ceiling: 227_000, confidence: "medium" });
    const p = pressureOf(turn(s, 252_001));
    expect(p.ceiling).toMatchObject({ source: "setting", ceiling: SETTING, confidence: "medium", disproven: null });
    expect(p.ceiling.basis).toBe("0.925 x autoCompactWindow 300000 captured at process start; not used: measured-project 227000, disproven by this session's own count");
    expect(p.ceiling.evidence!.disproven).toEqual([{ source: "measured-project", ceiling: 227_000, sampleCount: 6 }]);
    expect(p.rawState).toBe("imperative");
    expect(intelOf(s).disproof).toEqual({ below: 227_001, model: B });
  });

  it("when both are disproven the highest of them is named", async () => {
    const s = await start();
    ingestBoundaries(s.root, pool(), 20);
    const p = pressureOf(turn(s, 347_079));
    expect(p.ceiling).toMatchObject({ source: "unknown", disproven: SETTING });
    expect(p.ceiling.basis).toContain("measured-project 227000, setting 277500");
    expect(s.texts[0]).toContain(HEAD("347,079"));
  });
});

describe("ISS-1541 B4: which sources are eligible does not change (pure, and one captured absence)", () => {
  const resolve = (over: Partial<ResolveCeilingInput>) => resolveCeiling({
    sessionId: SID, target: { era: "1:2", capture: { captureKind: "startup", autoCompactWindowAtStart: WINDOW, autoCompactWindowSource: "user", capturedAt: iso(0) } },
    ledger: [], liveSetting: null, targetModel: B, oneMillionFlag: null, modelEvidence: "none", highWaterMark: null, disprovenBelow: 900_000, cfg, ...over,
  });

  it("a captured window never gives way to the model forecast, not even with 1M evidence", async () => {
    const s = await start();
    s.lines.push(localCommandRecord({ ts: iso(s.t), form: "backtick", oneMillion: true }));
    expect(pressureOf(turn(s, 302_501)).ceiling).toMatchObject({ source: "unknown", disproven: SETTING, evidence: { disproven: [{ source: "setting", ceiling: SETTING, sampleCount: 0 }] } });
  });

  it("a captured absence of a window: the model forecast itself is disproven", async () => {
    const s = await start(null);
    expect(pressureOf(turn(s, 210_000)).ceiling).toMatchObject({ source: "model", ceiling: 185_000 });
    expect(pressureOf(turn(s, 210_001)).ceiling).toMatchObject({ source: "unknown", ceiling: null, disproven: 185_000 });
  });

  it("no eligible source stays the ordinary unknown, and says nothing of a disproof", () => {
    for (const capture of [null, { captureKind: "late" as const, autoCompactWindowAtStart: WINDOW, autoCompactWindowSource: "user" as const, capturedAt: iso(0) }]) {
      const r = resolve({ target: { era: "1:2", capture } });
      expect(r, String(capture)).toMatchObject({ source: "unknown", ceiling: null, disproven: null });
      expect(r.basis).not.toContain("disproven");
    }
  });

  it("this session's own boundaries on the model it runs now are exempt; on an unrecorded model they are not", () => {
    const own = (over: Partial<LedgerEntry>) => [entry(SID, 1, 240_000, over)];
    expect(resolve({ ledger: own({ model: B }) })).toMatchObject({ source: "measured-session", ceiling: 240_000, disproven: null });
    const r = resolve({ ledger: own({}), disprovenBelow: 260_000 });
    expect(r).toMatchObject({ source: "setting", ceiling: SETTING, confidence: "medium" });
    expect(r.evidence!.own).toMatchObject({ eligible: 1, excluded: "disproven" });
  });

  it("a forecast is raised by an observed boundary first and tested after it", () => {
    // Recorded in an earlier process era: no own measurement, but it raises the setting to 290,000.
    const r = resolve({ ledger: [entry(SID, 1, 290_000, { era: "0:1", model: B })], disprovenBelow: 285_000 });
    expect(r).toMatchObject({ source: "setting", ceiling: 290_000, confidence: "high" });
  });

  it("a ceiling equal to the threshold stands", () => {
    expect(resolve({ disprovenBelow: SETTING }).ceiling).toBe(SETTING);
    expect(resolve({ disprovenBelow: SETTING + 1 }).ceiling).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// B5: what counts as evidence
// ---------------------------------------------------------------------------

describe("ISS-1541 B5: evidence is the current count of this span", () => {
  it("an earlier peak in the transcript disproves nothing at a low count, in a tail and in a full scan", async () => {
    const s = await start();
    write(s, 347_079);
    write(s, 200_000);
    for (const full of [false, true]) {
      const r = sampleSession({ root: s.root, cwd: s.root, sampledBy: "query", projectsDir: s.projects, userSettingsPath: s.userSettings, now: s.t, full });
      expect(r.pressure!.ceiling, `full ${full}`).toMatchObject({ source: "setting", ceiling: SETTING, disproven: null, conflict: "high-water exceeds forecast" });
    }
    expect(intelOf(s).disproof).toBeNull();
  });

  it("a read-only query uses the record's disproof and writes nothing", async () => {
    const s = await start();
    turn(s, 330_000);
    write(s, 280_000);
    const before = intelOf(s);
    const r = sampleSession({ root: s.root, cwd: s.root, sampledBy: "query", sessionId: SID, projectsDir: s.projects, userSettingsPath: s.userSettings, now: s.t });
    expect(r.pressure!.ceiling).toMatchObject({ ceiling: null, disproven: SETTING });
    expect(intelOf(s)).toEqual(before);
  });

  it("countEvidence (pure): only an authoritative count written after the epoch proves anything", () => {
    const scan = (over: object) => ({ contextTokens: 300_000, lastAssistantAt: iso(2_000), observation: { authoritative: true }, ...over });
    expect(countEvidence(scan({}), 25_000, null)).toBe(275_000);
    expect(countEvidence(scan({}), 25_000, { kind: "assumed", at: iso(1_000) })).toBe(275_000);
    for (const kind of ["assumed", "observed"] as const) expect(countEvidence(scan({}), 25_000, { kind, at: iso(2_000) }), kind).toBeNull();
    expect(countEvidence(scan({ lastAssistantAt: null }), 25_000, { kind: "observed", at: iso(1_000) })).toBeNull();
    expect(countEvidence(scan({ observation: { authoritative: false } }), 25_000, null)).toBeNull();
    expect(countEvidence(scan({ contextTokens: null }), 25_000, null)).toBeNull();
    expect(countEvidence(scan({ contextTokens: 25_000 }), 25_000, null)).toBeNull();
  });

  it("disproofStanding (pure): the stored and the sample's model, in every pairing", () => {
    const at = (model: string | null, below = 300_000) => ({ below, model });
    const run = (stored: ReturnType<typeof at> | null, own: number | null, model: string | null, disproved = true) => {
      const r = disproofStanding(stored, own, model);
      return [r.threshold, r.keep(disproved)];
    };
    for (const m of [B, null]) {
      expect(run(at(m), 280_000, m), "applied").toEqual([300_000, at(m)]);
      expect(run(at(m), 320_000, m), "raised").toEqual([320_000, at(m, 320_000)]);
      expect(run(at(m), null, m)).toEqual([300_000, at(m)]);
    }
    expect(run(at(B), 280_000, null)).toEqual([300_000, at(B)]);
    expect(run(at(B), 320_000, null), "applied now, not kept (N2)").toEqual([320_000, at(B)]);
    expect(run(at(null), 280_000, B, false), "dropped").toEqual([280_000, null]);
    expect(run(at(null), 280_000, B)).toEqual([280_000, at(B, 280_000)]);
    expect(run(at(A), 280_000, B)).toEqual([280_000, at(B, 280_000)]);
    expect(run(at(A), null, B)).toEqual([null, null]);
    expect(run(null, 280_000, B, false), "nothing eligible was disproven").toEqual([280_000, null]);
    expect(run(null, 280_000, B)).toEqual([280_000, at(B, 280_000)]);
  });

  it("B5b: a count under no recorded model disproves for itself and is not kept; the known model finds its own threshold again (N2)", async () => {
    const s = await start();
    ingestBoundaries(s.root, [...pool({ model: B }), ...pool().map((e) => ({ ...e, sessionId: `u-${e.sessionId}` }))], 20);
    turn(s, 260_000); // 235,000: the pool is disproven, the setting is not
    expect(intelOf(s).disproof).toEqual({ below: 235_000, model: B });
    expect(pressureOf(turn(s, 310_000, { model: null })).ceiling).toMatchObject({ ceiling: null, disproven: SETTING });
    expect(intelOf(s).disproof).toEqual({ below: 235_000, model: B });
    expect(pressureOf(turn(s, 262_000)).ceiling).toMatchObject({ source: "setting", ceiling: SETTING });
  });

  it("B5b: proven under no model, then a known one: dropped at a low count, proven anew at a high one", async () => {
    const low = await start();
    turn(low, 330_000, { model: null });
    expect(intelOf(low).disproof).toEqual({ below: 305_000, model: null });
    expect(pressureOf(turn(low, 280_000)).ceiling).toMatchObject({ source: "setting", ceiling: SETTING });
    expect(intelOf(low).disproof).toBeNull();
    processEra.reset();
    const high = await start();
    turn(high, 330_000, { model: null });
    expect(pressureOf(turn(high, 310_000)).ceiling).toMatchObject({ ceiling: null, disproven: SETTING });
    expect(intelOf(high).disproof).toEqual({ below: 285_000, model: B });
  });

  it.each(["my model", " claude-model-b", "claude\u00a0model", "mod\u00e8le-b"])("B5b: a disproof stored under %j, a name the ledger would not take, speaks for nobody: under no model the setting stands", async (model) => {
    const s = await start();
    turn(s, 100_000);
    patch(s, (i) => ({ ...i, disproof: { below: 300_000, model } }));
    expect(pressureOf(turn(s, 280_000, { model: null })).ceiling).toMatchObject({ source: "setting", ceiling: SETTING, disproven: null });
    expect(intelOf(s).disproof).toBeNull();
  });

  it("B5c: two samples of one revision; the second, computed before the first was written, is healed by what the first proved", async () => {
    const s = await start();
    turn(s, 280_000); // compact-needed: a mark at 280,000
    write(s, 329_193);
    const scanNow = () => scanTail({ path: s.path, sessionId: SID, era: s.era, revisionSeen: intelOf(s).revision, epochSince: null })!;
    const first = scanNow();
    write(s, 253_000);
    const second = scanNow();
    // The two samples as `sampleSession` makes them, both computed on the record as it is now.
    const persist = (scan: typeof first) => {
      const jump = jumpAllowanceFor(scan.deltas, cfg);
      const resolve = (rec: SessionIntelPresence): SampleResolution => {
        const standing = disproofStanding(rec.disproof, countEvidence(scan, jump.value, rec.epoch), scan.usageModel);
        const ceiling = resolveCeiling({
          sessionId: SID, target: { era: s.era, capture: { captureKind: "startup", autoCompactWindowAtStart: WINDOW, autoCompactWindowSource: "user", capturedAt: iso(s.t) } },
          ledger: [], liveSetting: null, targetModel: scan.usageModel, oneMillionFlag: null, modelEvidence: "none", highWaterMark: scan.highWaterMark, disprovenBelow: standing.threshold, cfg,
        });
        return {
          disproof: standing.keep((ceiling.evidence?.disproven.length ?? 0) > 0),
          sample: (record) => computeSample({ scan, ceiling, cfg, sampledBy: "query", sampledAt: iso(s.t), record, usage: { window: WINDOW, source: "user", provenance: "capture" }, jump }),
        };
      };
      const sample = resolve(intelOf(s)).sample(intelOf(s));
      return () => persistSample({ root: s.root, sessionId: SID, sample, transcriptPath: s.path, cfg, now: s.t, resolve });
    };
    const writeFirst = persist(first), writeSecond = persist(second);
    expect(writeFirst().status).toBe("accepted");
    expect(intelOf(s).disproof).toEqual({ below: 304_193, model: B });
    expect(writeSecond().status).toBe("accepted");
    // By the step of a measured forecast (13,875) the fall from 280,000 would have cleared the marks.
    expect(intelOf(s)).toMatchObject({ noticeTokens: 280_000, compactNeededEmittedAt: expect.any(String), lastSample: { ceiling: null, contextTokens: 253_000 } });
  });
});

// ---------------------------------------------------------------------------
// B6: the state table, line by line
// ---------------------------------------------------------------------------

describe("ISS-1541 B6: the state table", () => {
  it("1, 2: one ask, then silence, with the imperative mark and its tokens set", async () => {
    const s = await start();
    for (const t of [303_000, 310_000, 347_079]) turn(s, t);
    expect(s.kinds).toEqual(["ask-past-forecast@303000"]);
    expect(intelOf(s)).toMatchObject({ lastImperativeEmittedAt: expect.any(String), compactNeededEmittedAt: null, noticeTokens: 303_000, owed: null, spanOwes: true });
  });

  it.each(["both marks", "the compact-needed mark alone, the other one unreadable"])("2: an earlier uncovered speaks for the span: %s", async (marks) => {
    const s = await start();
    turn(s, 280_000);
    if (marks !== "both marks") patch(s, (i) => ({ ...i, lastImperativeEmittedAt: null }));
    turn(s, 303_000);
    expect(s.kinds).toEqual(["uncovered@280000"]);
  });

  it("3: a covering stamp silences it, and the reply calls nothing past a point", async () => {
    const s = await start();
    turn(s, 200_000);
    expect(handover(s)).toMatchObject({ covers: true, point: SETTING, pastCompact: false });
    turn(s, 303_000);
    expect(s.kinds).toEqual([]);
    expect(handover(s)).toMatchObject({ covers: true, point: null, pastCompact: false, tokens: 303_000 });
    expect(intelOf(s)).toMatchObject({ owed: null, spanOwes: false });
  });

  it("4: an early stamp does not cover: one ask", async () => {
    const s = await start();
    turn(s, 100_000);
    expect(handover(s)).toMatchObject({ covers: false });
    turn(s, 303_000);
    expect(s.kinds).toEqual(["ask-past-forecast@303000"]);
  });

  it.each(["in force at the compaction", "withdrawn before it, the count under every forecast again"])("5: a session rule: silent, and nothing is owed after the compaction: %s", async (rule) => {
    const s = await start();
    turn(s, 100_000);
    patch(s, (i) => ({ ...i, rule: { handovers: "elsewhere", where: "watch log", setAt: iso(s.t) }, policyGen: i.policyGen + 1 }));
    turn(s, 303_000);
    if (rule !== "in force at the compaction") {
      turn(s, 277_000);
      patch(s, (i) => ({ ...i, rule: null, policyGen: i.policyGen + 1 }));
    }
    compact(s, "observed");
    turn(s, 40_000);
    expect(s.kinds).toEqual([]);
    expect(intelOf(s)).toMatchObject({ owed: null, spanOwes: false });
  });

  /** The session is a party of an arrangement whose handovers are written elsewhere; `lifecycle` is what its record says of the arrangement. */
  async function arrangementRule(s: Sess, lifecycle: "active" | "suspended"): Promise<void> {
    await writeArrangementUnlocked({
      id: "a-0123456789abcdef", lifecycle: "active", bounds: ["ISS-1541"], gates: [], unreachability: { onIrreversibleWork: "hold" },
      parties: [{ role: "pen", client: "claude", identityAnchor: "pen-task" }, { role: "worker", client: "claude", identityAnchor: SID, handoverRule: { handovers: "elsewhere" } }],
      createdDate: "2026-12-20", updatedAt: "2026-12-20T00:00:00.000Z",
    } as never, s.root);
    expect(applyPresenceEnrichment(s.root, SID, LIFECYCLE_LOCK_BUDGET_MS, "t", (b) => ({
      ...b, arrangementPresence: [{ arrangementId: "a-0123456789abcdef", role: "worker", lifecycle, supervising: null }], ownerIdentity: { client: "claude", clientTaskId: SID },
    })).status).toBe("written");
  }

  it("6: an arrangement rule: silent with no claim, and it settles the catch-up without a text", async () => {
    const s = await start();
    await arrangementRule(s, "active");
    turn(s, 303_000);
    expect(intelOf(s)).toMatchObject({ lastImperativeEmittedAt: null, owed: null, spanOwes: true });
    compact(s, "observed");
    turn(s, 40_000);
    expect(s.kinds).toEqual([]);
    expect(intelOf(s).owed).toBeNull();
  });

  it("6, 14: the catch-up that an arrangement rule settles is the older compaction's; the span that is running still owes its own, told after its compaction when the rule is no longer in force", async () => {
    const s = await start();
    turn(s, 303_000);
    compact(s, "assumed");
    const first = { boundaryAt: iso(s.t), eraStartAt: expect.any(String) };
    sampledOnly(s, 310_000);
    expect(intelOf(s)).toMatchObject({ owed: first, spanOwes: true, lastImperativeEmittedAt: null });
    await arrangementRule(s, "active");
    turn(s, 100_000, { model: A });
    expect(s.kinds).toEqual(["ask-past-forecast@303000"]);
    expect(intelOf(s)).toMatchObject({ owed: null, spanOwes: true });
    await arrangementRule(s, "suspended");
    compact(s, "observed");
    turn(s, 40_000);
    expect(s.kinds).toEqual(["ask-past-forecast@303000", "catch-up@40000"]);
    expect(s.texts[1]).toBe(catchUp(IMMEDIATE));
  });

  for (const kind of ["observed", "assumed"] as const) {
    describe(`with an ${kind} reset`, () => {
      it("7, 8: past with no claim made, then a fall or a sample without a count: one catch-up after the compaction", async () => {
        for (const last of ["fall", "no count"] as const) {
          processEra.reset();
          const s = await start();
          expect(sampledOnly(s, 329_193)).toMatchObject({ notice: "ask-past-forecast" });
          if (last === "fall") expect(sampledOnly(s, 277_383)).toBeNull(); else countless(s);
          expect(intelOf(s), last).toMatchObject({ lastImperativeEmittedAt: null, owed: null, spanOwes: true, lastSample: { contextTokens: last === "fall" ? 277_383 : null } });
          compact(s, kind);
          const boundaryAt = iso(s.t);
          write(s, 40_000);
          s.t += 31_000;
          hook(s);
          expect(s.kinds, last).toEqual(["catch-up@40000"]);
          expect(s.texts[0], last).toBe(catchUp(IMMEDIATE));
          expect(intelOf(s).lastBoundaryAt, last).toBe(boundaryAt);
          expect(intelOf(s).owed, last).toBeNull();
        }
      });

      it("9: asked and not stamped: one catch-up", async () => {
        const s = await start();
        turn(s, 303_000);
        compact(s, kind);
        turn(s, 40_000);
        expect(s.kinds).toEqual(["ask-past-forecast@303000", "catch-up@40000"]);
      });

      it("10: any stamp of the span settles it", async () => {
        const s = await start();
        turn(s, 100_000);
        handover(s);
        turn(s, 303_000);
        compact(s, kind);
        turn(s, 40_000);
        expect(s.kinds).toEqual(["ask-past-forecast@303000"]);
        expect(intelOf(s).owed).toBeNull();
      });

      it("10: a stamp made while past settles the span for good: healed by a deep fall, it leaves nothing owed", async () => {
        const s = await start();
        expect(sampledOnly(s, 329_193)).toMatchObject({ notice: "ask-past-forecast" });
        expect(intelOf(s).spanOwes).toBe(true);
        handover(s);
        expect(intelOf(s)).toMatchObject({ handoverWrittenAt: iso(s.t), spanOwes: false });
        turn(s, 60_000);
        expect(intelOf(s)).toMatchObject({ handoverWrittenAt: null, owed: null, spanOwes: false });
        compact(s, kind);
        turn(s, 40_000);
        expect(s.kinds).toEqual([]);
      });

      it("14: owed from before, past again with no claim, a sample without a count, a second compaction, a manual one: one catch-up, for the compaction that just happened, which is not called automatic", async () => {
        const s = await start();
        turn(s, 303_000);
        compact(s, "assumed");
        const first = { boundaryAt: iso(s.t), eraStartAt: expect.any(String) };
        sampledOnly(s, 310_000);
        expect(intelOf(s)).toMatchObject({ owed: first, spanOwes: true });
        countless(s);
        expect(intelOf(s)).toMatchObject({ owed: first, spanOwes: true });
        compact(s, kind, { trigger: "manual" });
        turn(s, 40_000);
        turn(s, 45_000);
        expect(s.kinds).toEqual(["ask-past-forecast@303000", "catch-up@40000"]);
        expect(s.texts[1]).toBe(catchUp(IMMEDIATE));
        expect(s.texts[1]).not.toMatch(/auto/i);
        expect(intelOf(s)).toMatchObject({ owed: null, spanOwes: false });
      });

      it("14: owed from before, past again with no claim, then another model's forecast: the older catch-up is told, the span still owes its own, and that follows its compaction", async () => {
        const s = await start();
        turn(s, 303_000);
        compact(s, "assumed");
        const first = { boundaryAt: iso(s.t), eraStartAt: expect.any(String) };
        sampledOnly(s, 310_000);
        expect(intelOf(s)).toMatchObject({ owed: first, spanOwes: true, lastImperativeEmittedAt: null });
        turn(s, 100_000, { model: A });
        expect(intelOf(s).lastSample).toMatchObject({ rawState: "advisory", ceiling: SETTING });
        expect(s.kinds).toEqual(["ask-past-forecast@303000", "catch-up@100000"]);
        expect(intelOf(s)).toMatchObject({ owed: null, spanOwes: true });
        compact(s, kind);
        turn(s, 40_000);
        turn(s, 45_000);
        expect(s.kinds).toEqual(["ask-past-forecast@303000", "catch-up@100000", "catch-up@40000"]);
        expect(s.texts[2]).toBe(catchUp(IMMEDIATE));
        expect(intelOf(s)).toMatchObject({ owed: null, spanOwes: false });
      });

      it("18: owed from before, then a short span that never reached the line: carried over, one catch-up, said to be the earlier compaction's (N1)", async () => {
        const s = await start();
        turn(s, 303_000);
        compact(s, "assumed");
        const owed = intelOf(s).owed;
        compact(s, kind, { trigger: "manual" });
        turn(s, 40_000);
        turn(s, 45_000);
        expect(s.kinds).toEqual(["ask-past-forecast@303000", "catch-up@40000"]);
        expect(s.texts[1]).toBe(catchUp(EARLIER));
        expect(owed).toMatchObject({ boundaryAt: expect.any(String) });
        expect(intelOf(s).owed).toBeNull();
      });
    });
  }

  it.each(["automatic", "manual", "assumed"] as const)("18: a debt from a compaction (%s), told right after it: the text does not say what kind it was", async (origin) => {
    const s = await start();
    turn(s, 303_000);
    compact(s, origin === "assumed" ? "assumed" : "observed", { trigger: origin === "manual" ? "manual" : "auto" });
    turn(s, 40_000);
    expect(s.kinds).toEqual(["ask-past-forecast@303000", "catch-up@40000"]);
    expect(s.texts[1]).toBe(catchUp(IMMEDIATE));
  });

  it.each(["automatic", "manual", "assumed"] as const)("18: a debt from a compaction (%s), told after a later one: the text does not say what kind it was", async (origin) => {
    const s = await start();
    turn(s, 303_000);
    compact(s, origin === "assumed" ? "assumed" : "observed", { trigger: origin === "manual" ? "manual" : "auto" });
    const boundaryAt = iso(s.t);
    sampledOnly(s, 30_000);
    expect(intelOf(s).owed).toMatchObject({ boundaryAt });
    compact(s, "observed");
    turn(s, 40_000);
    expect(s.kinds).toEqual(["ask-past-forecast@303000", "catch-up@40000"]);
    expect(s.texts[1]).toBe(catchUp(EARLIER));
  });

  it("11, 12: a catch-up sets no mark, so the span that passes every forecast later is asked for by itself", async () => {
    const s = await start();
    turn(s, 303_000);
    compact(s, "assumed");
    turn(s, 40_000);
    expect(intelOf(s)).toMatchObject({ owed: null, lastImperativeEmittedAt: null });
    turn(s, 303_000);
    expect(s.kinds).toEqual(["ask-past-forecast@303000", "catch-up@40000", "ask-past-forecast@303000"]);
  });

  it("13: owed from before and past at once: the ask replaces the catch-up in this span", async () => {
    const s = await start();
    turn(s, 303_000);
    compact(s, "assumed");
    turn(s, 304_000);
    expect(intelOf(s)).toMatchObject({ owed: null, spanOwes: true });
    turn(s, 40_000);
    expect(s.kinds).toEqual(["ask-past-forecast@303000", "ask-past-forecast@304000"]);
  });

  it("13, measured: an ask or an uncovered answers the older one too", async () => {
    for (const [tokens, kind] of [[255_000, "ask"], [280_000, "uncovered"]] as const) {
      processEra.reset();
      const s = await start();
      turn(s, 303_000);
      compact(s, "assumed");
      turn(s, tokens);
      expect(s.kinds).toEqual(["ask-past-forecast@303000", `${kind}@${tokens}`]);
      expect(intelOf(s).owed, kind).toBeNull();
    }
  });

  it("15: the reported fall, 329,193 to 277,383, heals neither the mark nor the stamp", async () => {
    const s = await start();
    turn(s, 303_000);
    turn(s, 329_193);
    handover(s);
    const before = intelOf(s);
    turn(s, 277_383);
    turn(s, 347_079);
    expect(s.kinds).toEqual(["ask-past-forecast@303000"]);
    expect(intelOf(s)).toMatchObject({ noticeTokens: 303_000, tokensAtHandover: 329_193, handoverWrittenAt: before.handoverWrittenAt, policyGen: before.policyGen });
  });

  it("16: a fall to what a compaction leaves heals both and keeps the disproof and what is owed; asked again when past again", async () => {
    const s = await start();
    turn(s, 329_193);
    turn(s, 138_750); // half of 277,500 exactly: not under it
    expect(intelOf(s).noticeTokens).toBe(329_193);
    turn(s, 138_749);
    expect(intelOf(s)).toMatchObject({ noticeTokens: null, lastImperativeEmittedAt: null, disproof: { below: 304_193 }, owed: null, spanOwes: true, lastSample: { ceiling: null } });
    turn(s, 250_000);
    expect(s.kinds).toEqual(["ask-past-forecast@329193"]);
    turn(s, 290_000);
    expect(s.kinds).toEqual(["ask-past-forecast@329193", "ask-past-forecast@290000"]);

    processEra.reset();
    const stamped = await start();
    turn(stamped, 329_193);
    handover(stamped);
    turn(stamped, 60_000);
    expect(intelOf(stamped)).toMatchObject({ handoverWrittenAt: null, tokensAtHandover: null, disproof: { below: 304_193 } });
  });

  it("17: two surfaces decide on one record: one is granted, the other is silent", async () => {
    const s = await start();
    const first = sampledOnly(s, 303_000);
    const second = tokenPressureBannerFor(s.root, bannerOpts(s));
    expect([first?.notice, second?.notice]).toEqual(["ask-past-forecast", "ask-past-forecast"]);
    expect(deliverBanner(first)).toMatchObject({ notice: "ask-past-forecast" });
    expect(deliverBanner(second)).toBeNull();
  });

  it("19: the late boundary record of an assumed compaction keeps what is owed", async () => {
    const s = await start();
    turn(s, 303_000);
    compact(s, "assumed");
    const owed = intelOf(s).owed;
    compact(s, "observed");
    sampledOnly(s, 40_000);
    expect(intelOf(s).owed).toEqual(owed);
  });

  it("20: owed by the running span, the count back in the ok band: no compaction happened, so no catch-up", async () => {
    const s = await start();
    sampledOnly(s, 303_000, { model: null });
    expect(intelOf(s)).toMatchObject({ owed: null, spanOwes: true });
    turn(s, 100_000); // another cohort: the setting speaks again, held at advisory by this span's high-water mark
    expect(intelOf(s).lastSample).toMatchObject({ rawState: "advisory", ceiling: SETTING });
    expect(s.kinds).toEqual([]);
    expect(intelOf(s)).toMatchObject({ owed: null, spanOwes: true });
    // The same debt with no high count left in the scan: the ok band itself.
    const low = await start();
    turn(low, 90_000);
    patch(low, (i) => ({ ...i, spanOwes: true }));
    turn(low, 100_000);
    expect(intelOf(low).lastSample).toMatchObject({ rawState: "ok", ceiling: SETTING });
    expect(low.kinds).toEqual([]);
    expect(intelOf(low)).toMatchObject({ owed: null, spanOwes: true });
  });

  it("21: a fall to a quarter of the mark heals, whatever the forecast, the headroom and the rearm step", () => {
    const sampleAt = (tokens: number, disproven: number) => ({ contextTokens: tokens, ceiling: { ceiling: null, disproven } } as unknown as TokenPressureSample);
    for (const disproven of [40_000, 1_000_000]) for (const headroom of [10_000, 500_000]) for (const step of [1_000, 1_000_000]) {
      const c = resolveSessionIntelConfig({ imperativeHeadroomTokens: headroom, handoverRearmStepCapTokens: step });
      const mark = disproven * 1.2;
      const intel: SessionIntelPresence = { ...emptySessionIntel(), disproof: { below: disproven + 1, model: B }, lastImperativeEmittedAt: iso(0), noticeTokens: mark, tokensAtHandover: mark, handoverWrittenAt: iso(0) };
      const healed = healIntel(intel, sampleAt(mark / 4, disproven), c);
      expect(healed, `${disproven} ${headroom} ${step}`).toMatchObject({ noticeTokens: null, lastImperativeEmittedAt: null, tokensAtHandover: null, disproof: { below: disproven + 1 } });
      // A headroom of 1 is outside the settings; the rule does not read it at all.
      expect(healIntel(intel, sampleAt(mark / 4, disproven), { ...c, imperativeHeadroomTokens: 1 })).toEqual(healed);
    }
  });

  it("N3: both conditions of the heal are strict, a small mark can heal, and a large window heals just under half", () => {
    expect(fellPastForecast(329_193, 138_750, 277_500)).toBe(false);
    expect(fellPastForecast(329_193, 138_749, 277_500)).toBe(true);
    expect(fellPastForecast(60_000, 35_000, 277_500)).toBe(false); // exactly 25,000 under the mark
    expect(fellPastForecast(60_000, 34_999, 277_500)).toBe(true);
    expect(fellPastForecast(24_000, 12_000, 40_000)).toBe(false); // exactly half of a small mark
    expect(fellPastForecast(24_000, 11_999, 40_000)).toBe(true);
    for (const [disproven, line] of [[79_998, 40_000], [80_000, 40_000], [80_002, 40_001]] as const) {
      expect(fellPastForecast(200_000, line, disproven), `${disproven}`).toBe(false);
      expect(fellPastForecast(200_000, line - 1, disproven), `${disproven}`).toBe(true);
    }
    expect(fellPastForecast(1_050_000, 500_000, 1_000_000)).toBe(false);
    expect(fellPastForecast(1_050_000, 499_999, 1_000_000)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The surfaces
// ---------------------------------------------------------------------------

describe("ISS-1541: every surface says the same, and none names a point", () => {
  it("the banner and its JSON, the status line after the notice, and the guide", async () => {
    const s = await start();
    const b = sampledOnly(s, 347_079)!;
    expect(b).toMatchObject({ state: "unknown", pct: null, ceiling: null, disproven: SETTING, notice: "ask-past-forecast" });
    expect(b.text.startsWith(`${HEAD("347,079")} Write a handover now`)).toBe(true);
    expect(bannerJson(b)).toMatchObject({ state: "unknown", disproven: SETTING, ceiling: null });
    const directive = guideDirectiveFor(s.root, SID, s.t);
    expect(directive).toContain(HEAD("347,079"));
    expect(guideDirectiveFor(s.root, SID, s.t)).toBeNull();
    // A status answer keeps the numbers, unclaimed, once the notice is spent.
    const status = statusPushesFor(s.root, bannerOpts(s));
    expect(status.banner).toMatchObject({ notice: null, text: HEAD("347,079") });
    expect(tokenPressureBannerFor(s.root, bannerOpts(s))).toBeNull();
  });

  it("a measured banner carries no `disproven`", async () => {
    const s = await start();
    expect(sampledOnly(s, 280_000)).not.toHaveProperty("disproven");
  });

  it("a count under every forecast is silent although they are disproven", async () => {
    const s = await start();
    sampledOnly(s, 303_000);
    const b = sampledOnly(s, 277_383);
    expect(b).toBeNull();
    expect(statusPushesFor(s.root, bannerOpts(s)).banner).toBeNull();
    expect(intelOf(s).lastSample).toMatchObject({ contextTokens: 277_383, ceiling: null, disproven: SETTING });
  });

  it("session intel prints the count, the reason, the basis and the allowance; session alert an unknown point and what is owed", async () => {
    const s = await start();
    const r = turn(s, 347_079).result!;
    const md = inLanguage("de-DE", () => formatSessionIntelMd(r));
    expect(md).toContain("Token pressure: unknown (347,079 tokens in use; this session has passed every auto-compaction forecast (highest 277,500), so where compaction fires is not known)");
    expect(md).toContain("- Basis: every auto-compaction forecast is disproven by this session's own count: setting 277500");
    expect(md).toContain("- Jump allowance 25,000");
    const state = handleSessionAlert({ root: s.root, now: s.t }).output;
    expect(state).toContain("expected auto-compaction point: unknown, this session has passed every forecast (highest 277,500)");
    expect(state).toContain("- Catch-up owed: yes, for the span that is running");
  });

  it("session alert names both debts, the older compaction's and the running span's, and none once a handover is recorded", async () => {
    const s = await start();
    turn(s, 303_000);
    compact(s, "assumed");
    const boundaryAt = iso(s.t);
    sampledOnly(s, 310_000);
    const said = () => handleSessionAlert({ root: s.root, now: s.t }).output.split("\n").find((l) => l.startsWith("- Catch-up owed:"));
    expect(said()).toBe(`- Catch-up owed: yes, for the compaction at ${boundaryAt} and for the span that is running`);
    expect(JSON.parse(handleSessionAlert({ root: s.root, now: s.t, format: "json" }).output)).toMatchObject({ state: { owed: { boundaryAt }, spanOwes: true } });
    handover(s);
    expect(said()).toBe("- Catch-up owed: no");
  });

  it("status.json reads what it knows: unknown, with no percentage", async () => {
    const s = await start();
    turn(s, 347_079);
    expect(readCoarseTokenPressureForSession(s.root, { claudeCodeSessionId: SID }, s.t)).toMatchObject({ state: "unknown", pctBucket: null, ceilingSource: "unknown", compactNeeded: false });
  });

  it("a cover given early in a session past every forecast is not told that its size is unknown", async () => {
    const s = await start();
    turn(s, 303_000);
    turn(s, 145_000);
    const out = handover(s);
    expect(out).toMatchObject({ covers: false, point: null, tokens: 145_000 });
    expect(coverReply("ops/log.md", out)).toBe("Recorded ops/log.md, but it was given at 145,000 tokens in use, in a session that has passed every auto-compaction forecast, so the notice may still ask later.");
  });

  it("the texts and the table (pure)", () => {
    const facts = { kind: "past-forecast" as const, used: 347_079, disproven: SETTING };
    expect(noticeHead(facts)).toBe(HEAD("347,079"));
    const measured = { used: 205_200, point: 228_000, source: "setting" as const, confidence: "high" as const };
    const sentence = renderNotice("ask", measured, "mcp").slice(noticeHead(measured).length);
    expect(renderNotice("ask-past-forecast", facts, "mcp")).toBe(`${HEAD("347,079")}${sentence}`);
    const rule = { arrangementId: "a-1", where: null };
    expect(resolveFinal("ask-past-forecast", null)).toBe("ask-past-forecast");
    expect(resolveFinal("ask-past-forecast", rule)).toBeNull();
    const all: FinalAction[] = ["ask", "ask-past-forecast", "covered", "rule", "uncovered", "catch-up", "settle", null];
    expect(all.filter((a) => finalAllowed("ask-past-forecast", a))).toEqual(["ask-past-forecast"]);
    expect(finalAllowed("ask", "ask-past-forecast")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// B7: an older build on the same record
// ---------------------------------------------------------------------------

describe("ISS-1541 B7: records written by an older build", () => {
  /**
   * What an older build leaves of a record it rewrites: what its own parser
   * keeps. After src/presence/session-intel-fields.ts at 71cc5f11, rule by
   * rule: `parseSessionIntel` (266 to 303) and `parseSample` (420 to 451) copy
   * the keys they know, so the disproof, the running span's debt and the
   * sample's `disproven` and `policy` are gone; `parseOwed` (470 to 476) keeps
   * a debt whose boundary is a date and turns any other into null.
   */
  const rewrittenByOlder = (i: SessionIntelPresence): SessionIntelPresence => {
    const { disproof: _d, spanOwes: _s, owed, ...rest } = i;
    const { disproven: _n, policy: _p, ...sample } = i.lastSample!;
    return { ...rest, owed: owed !== null && Number.isFinite(Date.parse(owed.boundaryAt)) ? owed : null, lastSample: sample } as unknown as SessionIntelPresence;
  };
  /** An older sample: it names the disproven forecast as the expected point. */
  const olderSample = (i: SessionIntelPresence): SessionIntelPresence =>
    rewrittenByOlder({ ...i, lastSample: { ...i.lastSample!, state: "compact-needed", rawState: "compact-needed", pct: 1.25, ceiling: SETTING, ceilingSource: "setting", ceilingConfidence: "high" } });

  it("a fresh older sample is refreshed by the banner, never acted on by the guide, and unknown in status.json", async () => {
    const s = await start();
    sampledOnly(s, 347_079);
    patch(s, olderSample);
    expect(intelOf(s).lastSample).toMatchObject({ ceiling: SETTING, policy: null });
    expect(decideFromRecord(intelOf(s), cfg)).toBe("none");
    expect(guideDirectiveFor(s.root, SID, s.t)).toBeNull();
    expect(readCoarseTokenPressureForSession(s.root, { claudeCodeSessionId: SID }, s.t)).toMatchObject({ state: "unknown", pctBucket: null, compactNeeded: false });
    expect(tokenPressureBannerFor(s.root, bannerOpts(s))).toMatchObject({ notice: "ask-past-forecast", disproven: SETTING });
  });

  it("when the refresh fails there is nothing to say, and the next call tries again", async () => {
    const s = await start();
    sampledOnly(s, 347_079);
    patch(s, olderSample);
    rmSync(s.path);
    expect(tokenPressureBannerFor(s.root, bannerOpts(s))).toBeNull();
    save(s);
    expect(tokenPressureBannerFor(s.root, bannerOpts(s))).toMatchObject({ notice: "ask-past-forecast" });
  });

  it("an older sample that lands after the refresh and before the record is read again: no notice and no status line", async () => {
    const s = await start();
    sampledOnly(s, 347_079);
    for (const said of [() => tokenPressureBannerFor(s.root, bannerOpts(s)), () => statusPushesFor(s.root, bannerOpts(s)).banner]) {
      s.t += 31_000; // the stored sample is too old, so the call takes its own
      afterSampling.once = () => patch(s, olderSample);
      expect(said()).toBeNull();
      expect(afterSampling.once).toBeNull();
      expect(intelOf(s).lastSample).toMatchObject({ sampledAt: iso(s.t), ceiling: SETTING, policy: null });
    }
    expect(tokenPressureBannerFor(s.root, bannerOpts(s))).toMatchObject({ notice: "ask-past-forecast", disproven: SETTING });
  });

  it("session alert and the replies to a stamp name the count of an older sample and no point from it; the stamp keeps that count, and covers", async () => {
    const s = await start();
    sampledOnly(s, 347_079);
    patch(s, olderSample);
    const state = handleSessionAlert({ root: s.root, now: s.t }).output;
    expect(state).toContain("- In use: 347,079 tokens; expected auto-compaction point: unknown\n");
    expect(state).not.toContain("277,500");
    const out = handover(s);
    expect(out).toMatchObject({ state: null, tokens: 347_079, covers: false, point: null, pastCompact: false, pastForecast: false });
    const covered = "Recorded ops/log.md. It was given at 347,079 tokens in use. Where auto-compaction is expected is not known yet, so whether it covers this compaction is not known either, and the notice may still ask.";
    expect(coverReply("ops/log.md", out)).toBe(covered);
    expect(handleSessionAlert({ root: s.root, now: s.t, coveredBy: "ops/log.md" }).output).toBe(covered);
    const created = await handleHandoverCreate("# Mine", "mine", "md", s.root, { now: s.t, projectsDir: s.projects });
    expect(created.output).toMatch(/\n\nHandover recorded\. It was written at 347,079 tokens in use, and where auto-compaction is expected is not known, so the notice may still ask for one\. Keep working in this same turn\.$/);
    handover(s);
    const coverage = () => handleSessionAlert({ root: s.root, now: s.t }).output.split("\n").find((l) => l.startsWith("- Coverage:"));
    expect(coverage()).toBe("- Coverage: handover 2026-12-20-01-mine.md at 347,079 tokens, whether it covers this compaction is not known yet");
    turn(s, 348_000);
    expect(s.kinds).toEqual([]);
    expect(coverage()).toBe("- Coverage: handover 2026-12-20-01-mine.md at 347,079 tokens, covers this compaction");
  });

  it.each([
    ["it has no count", null, null],
    ["a compaction is pending", 0, { status: "incomplete", intel: { lastSample: { contextTokens: 347_079 } } }],
    ["a compaction whose boundary never appeared has replaced it", cfg.compactPendingTtlMs + 1, { status: "complete", intel: { lastSample: null } }],
  ] as const)("an older sample, and %s: the replies say that the size is not known", async (_name, sinceMark, reconciled) => {
    const s = await start();
    sampledOnly(s, 347_079);
    patch(s, (i) => { const o = olderSample(i); return sinceMark === null ? { ...o, lastSample: { ...o.lastSample!, contextTokens: null } } : o; });
    if (sinceMark !== null) {
      markCompactPending(s.root, SID, { eventId: "p", era: s.era, at: iso(s.t) });
      s.t += sinceMark;
      expect(reconcileIntel(intelOf(s), null, peekPending(s.root, SID, s.t), cfg, s.t)).toMatchObject(reconciled);
    }
    const out = handover(s);
    expect(out).toMatchObject({ state: null, tokens: null, covers: false, point: null });
    expect(coverReply("ops/log.md", out)).toBe("Recorded ops/log.md, but the context size is not known yet, so the notice may still ask near the compaction point.");
  });

  it("a count that no forecast was made for, judged by this build or by an older one: the reply names the count and does not say that a forecast was passed", async () => {
    for (const by of ["this build", "an older one"] as const) {
      processEra.reset();
      const s = await start(null); // no window, and a turn that names no model
      sampledOnly(s, 120_000, { model: null });
      if (by === "an older one") patch(s, rewrittenByOlder);
      expect(intelOf(s).lastSample, by).toMatchObject({ contextTokens: 120_000, ceiling: null, disproven: null, policy: by === "this build" ? 2 : null });
      expect(handleSessionAlert({ root: s.root, now: s.t, coveredBy: "ops/log.md" }).output, by)
        .toBe("Recorded ops/log.md. It was given at 120,000 tokens in use. Where auto-compaction is expected is not known yet, so whether it covers this compaction is not known either, and the notice may still ask.");
    }
  });

  it("a threshold set beside an older sample is not judged on its point; beside a sample of this build it is", async () => {
    const s = await start();
    configure(s, { compactNeededPct: 0.95 });
    const set = () => handleSessionAlert({ root: s.root, now: s.t, imperativeHeadroom: 10_000 }).output;
    turn(s, 100_000);
    expect(set()).toContain("\nWarning: on the current expected point the imperative band is empty: its line (267500, ");
    sampledOnly(s, 347_079);
    patch(s, olderSample);
    expect(set()).toBe("Recorded for this session only: imperativeHeadroomTokens 10,000.");
  });

  it.each(["claimed", "unclaimed"] as const)("an older rewrite while the ask is %s: what is left of the record, and what the next sample past every forecast makes of it", async (ask) => {
    const s = await start();
    if (ask === "claimed") expect(turn(s, 347_079).status).toBe("emitted"); else expect(sampledOnly(s, 347_079)).toMatchObject({ notice: "ask-past-forecast" });
    expect(intelOf(s)).toMatchObject({ spanOwes: true, lastSample: { contextTokens: 347_079, disproven: SETTING } });
    patch(s, rewrittenByOlder);
    expect(intelOf(s)).toMatchObject({
      disproof: null, owed: null, spanOwes: false, noticeTokens: ask === "claimed" ? 347_079 : null, lastImperativeEmittedAt: ask === "claimed" ? expect.any(String) : null,
      lastSample: { contextTokens: 347_079, rawState: "unknown", ceiling: null, disproven: null, policy: null },
    });
    turn(s, 348_000);
    expect(intelOf(s)).toMatchObject({ disproof: { below: 323_000, model: B }, spanOwes: true });
    expect(s.kinds).toEqual([ask === "claimed" ? "ask-past-forecast@347079" : "ask-past-forecast@348000"]);
  });

  it.each([
    ["the ask was claimed: its mark is left, one catch-up", "claimed", ["ask-past-forecast@347079", "catch-up@40000"]],
    ["the ask was not claimed: nothing says that the span reached the line, no catch-up", "unclaimed", []],
    ["an older compaction's debt is a date an older build keeps: one catch-up", "older debt", ["ask-past-forecast@303000", "catch-up@40000"]],
  ] as const)("an older rewrite, then a compaction with no sample between: %s", async (_name, before, kinds) => {
    const s = await start();
    let owed: { boundaryAt: string } | null = null;
    if (before === "older debt") {
      turn(s, 303_000);
      compact(s, "assumed");
      owed = { boundaryAt: iso(s.t) };
      expect(sampledOnly(s, 60_000)).toMatchObject({ notice: "catch-up" });
    } else if (before === "claimed") expect(turn(s, 347_079).status).toBe("emitted");
    else expect(sampledOnly(s, 347_079)).toMatchObject({ notice: "ask-past-forecast" });
    const marks = { lastImperativeEmittedAt: before === "claimed" ? iso(s.t) : null, compactNeededEmittedAt: null, owed: owed && expect.objectContaining(owed) };
    expect(intelOf(s)).toMatchObject({ ...marks, spanOwes: before !== "older debt" });
    patch(s, rewrittenByOlder);
    expect(intelOf(s)).toMatchObject({ ...marks, spanOwes: false });
    compact(s, "observed");
    const boundaryAt = iso(s.t);
    turn(s, 40_000);
    expect(intelOf(s)).toMatchObject({ lastBoundaryAt: boundaryAt, owed: null, lastSample: { sampledAt: iso(s.t), contextTokens: 40_000 } });
    turn(s, 45_000);
    expect(s.kinds).toEqual(kinds);
  });
});

// ---------------------------------------------------------------------------
// Q8, N6: one record through the whole reported day
// ---------------------------------------------------------------------------

describe("ISS-1541: one record from the first disproof to the span after a manual compaction", () => {
  for (const ownAuto of [false, true]) {
    it(ownAuto ? "with an automatic compaction of its own, measured on this model: that measurement answers after it" : "without one: the pooled forecast of the other sessions, 227,000, speaks again after it", async () => {
      const s = await start();
      ingestBoundaries(s.root, pool(), 20);
      if (ownAuto) {
        turn(s, 100_000);
        compact(s, "observed", { pre: 240_000 });
        // Recorded with this model, then left behind by a session that grew far past it on another one.
        sampledOnly(s, 50_000);
      }
      const other = ownAuto ? A : B; // the model the forecasts are disproven under
      const seen = () => { const i = intelOf(s); return [i.disproof?.below ?? null, i.noticeTokens, i.tokensAtHandover, i.owed?.boundaryAt ?? null, i.spanOwes]; };
      sampledOnly(s, 240_000, { model: other });
      expect(seen()).toEqual([null, null, null, null, false]);
      expect(intelOf(s).lastSample).toMatchObject({ ceilingSource: "measured-project", ceiling: 227_000 });
      if (!ownAuto) {
        sampledOnly(s, 260_000, { model: other }); // the pool is disproven, the setting is not
        expect(seen()).toEqual([235_000, null, null, null, false]);
        expect(intelOf(s).lastSample).toMatchObject({ ceilingSource: "setting", ceiling: SETTING, ceilingConfidence: "medium" });
      }
      turn(s, 303_308, { model: other });
      expect(seen()).toEqual([278_308, 303_308, null, null, true]);
      expect(s.kinds).toEqual(["ask-past-forecast@303308"]);
      turn(s, 329_193, { model: other });
      handover(s);
      expect(seen()).toEqual([304_193, 303_308, 329_193, null, false]);
      turn(s, 277_383, { model: other });
      turn(s, 347_079, { model: other });
      expect(seen()).toEqual([322_079, 303_308, 329_193, null, false]);
      expect(intelOf(s).lastSample).toMatchObject({ ceiling: null, disproven: SETTING });
      compact(s, "observed", { trigger: "manual", pre: 347_079 });
      const r = turn(s, 45_000);
      expect(seen()).toEqual([null, null, null, null, false]);
      expect(s.kinds).toEqual(["ask-past-forecast@303308"]);
      expect(pressureOf(r)).toMatchObject({ rawState: "ok", ceiling: ownAuto ? { source: "measured-session", ceiling: 240_000 } : { source: "measured-project", ceiling: 227_000 } });
    });
  }
});

describe("ISS-1541: the resets (pure)", () => {
  it("both end the disproof and turn the running span's debt into one debt of the compaction; a stamp or a rule settles it", () => {
    const past: SessionIntelPresence = { ...emptySessionIntel(), capturedAt: iso(0), disproof: { below: 304_193, model: B }, spanOwes: true };
    const older = { boundaryAt: iso(500), eraStartAt: null };
    for (const reset of [applyBoundaryReset, applyAssumedReset]) {
      expect(reset(past, iso(9_000))).toMatchObject({ disproof: null, owed: { boundaryAt: iso(9_000), eraStartAt: iso(0) }, spanOwes: false });
      expect(reset({ ...past, owed: older }, iso(9_000))).toMatchObject({ owed: { boundaryAt: iso(9_000) }, spanOwes: false });
      expect(reset({ ...past, owed: older, spanOwes: false }, iso(9_000))).toMatchObject({ owed: older, spanOwes: false });
      expect(reset({ ...past, handoverWrittenAt: iso(1_000), tokensAtHandover: 1 }, iso(9_000))).toMatchObject({ owed: null, spanOwes: false });
      expect(reset({ ...past, rule: { handovers: "elsewhere", where: null, setAt: iso(0) } }, iso(9_000))).toMatchObject({ owed: null, spanOwes: false });
    }
  });
});
