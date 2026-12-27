/**
 * ISS-1541, commit A: where compaction fires depends on the model, so a
 * forecast compares this session with boundaries of the model its context was
 * counted under, and says which boundaries it used.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatSessionIntelMd, handleSessionIntelPrompt } from "../../src/cli/commands/session-intel.js";
import {
  LEDGER_FILE, LEDGER_GLOBAL_CAP, LEDGER_MAX_INPUT_BYTES, LEDGER_SUBDIR,
  fitLedger, ingestBoundaries, parseLedger, readLedger, trimLedger, type LedgerEntry,
} from "../../src/core/session-intel/boundary-ledger.js";
import { resolveCeiling, type ResolveCeilingInput } from "../../src/core/session-intel/ceiling-resolver.js";
import { resolveSessionIntelConfig } from "../../src/core/session-intel/config.js";
import { createEraIfAbsent } from "../../src/core/session-intel/era-store.js";
import { resetLedgerRoutingCache } from "../../src/core/session-intel/ledger-root.js";
import { processEra } from "../../src/core/session-intel/process-era.js";
import { sampleSession } from "../../src/core/session-intel/query.js";
import { scanTail } from "../../src/core/session-intel/transcript-scan.js";
import { applyPresenceEnrichment, LIFECYCLE_LOCK_BUDGET_MS } from "../../src/core/presence-enrichment.js";
import { emptySessionIntel } from "../../src/presence/session-intel-fields.js";
import { SID, assistantRecord, bareStoryInit, boundaryRecord, inLanguage, localCommandRecord, makeWorktreePair, provenProcess, userRecord, writeTranscript } from "./session-intel-fixtures.js";

const A = "claude-model-a";
const B = "claude-model-b";
const WINDOW = 300_000;
const SETTING = 0.925 * WINDOW; // 277,500
const T0 = Date.parse("2026-09-09T12:00:00Z");
const at = (m: number) => new Date(T0 + m * 60_000).toISOString();
const cfg = resolveSessionIntelConfig(null);

const entry = (sessionId: string, minute: number, pre: number, over: Partial<LedgerEntry> = {}): LedgerEntry =>
  ({ sessionId, era: "1:2", captureKind: "startup", timestamp: at(minute), trigger: "auto", preTokens: pre, postTokens: 30_000, autoCompactWindowAtStart: WINDOW, ...over });
/** Six boundaries of three other sessions around 227,000 tokens. */
const pool = (over: Partial<LedgerEntry> = {}) => [225_000, 226_000, 227_000, 227_000, 228_000, 229_000].map((p, i) => entry(`other-${i % 3}`, i, p, over));

const resolve = (over: Partial<ResolveCeilingInput> = {}) => resolveCeiling({
  sessionId: SID,
  target: { era: "1:2", capture: { captureKind: "startup", autoCompactWindowAtStart: WINDOW, autoCompactWindowSource: "user", capturedAt: at(-10) } },
  ledger: [], liveSetting: null, targetModel: B, oneMillionFlag: null, modelEvidence: "none", highWaterMark: null, cfg, ...over,
});
const absent: ResolveCeilingInput["target"] = { era: null, capture: { captureKind: "absent", autoCompactWindowAtStart: null, autoCompactWindowSource: null, capturedAt: at(-10) } };
/** An assistant record that names no model. */
const nameless = (line: string) => { const r = JSON.parse(line) as { message: { model?: string } }; delete r.message.model; return JSON.stringify(r); };
/** The record as another client version writes it; null: one that names none. */
const versioned = (version: string | null, line: string) => { const { version: _v, ...r } = JSON.parse(line) as Record<string, unknown>; return JSON.stringify(version === null ? r : { ...r, version }); };

/**
 * A ledger as the last build without names wrote it (commit 0434ebd9): its
 * bytes, pasted, never made by the code under test. That build leaves the same
 * bytes of a ledger that does hold names.
 */
const OLD_LEDGER = '{"version":1,"entries":['
  + '{"sessionId":"u","era":"3:4","captureKind":"late","timestamp":"2026-09-09T12:01:00.000Z","trigger":"auto","preTokens":210000,"postTokens":28000,"autoCompactWindowAtStart":450000},'
  + '{"sessionId":"4d99abbf-5dcb-4be3-90d3-2b13e0f50b29","era":"1:2","captureKind":"startup","timestamp":"2026-09-09T12:02:00.000Z","trigger":"auto","preTokens":220000,"postTokens":30000,"autoCompactWindowAtStart":300000},'
  + '{"sessionId":"t","era":null,"captureKind":null,"timestamp":"2026-09-09T12:03:00.000Z","trigger":"manual","preTokens":null,"postTokens":null,"autoCompactWindowAtStart":null},'
  + '{"sessionId":"t","era":"9:9","captureKind":"absent","timestamp":"2026-09-09T12:04:00.000Z","trigger":"unknown","preTokens":0,"postTokens":null,"autoCompactWindowAtStart":null}]}\n';

interface Fx { base: string; root: string; projects: string; userSettings: string }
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
});

function withFixture(fn: (f: Fx) => void): void {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "si-cohort-")));
  try {
    const root = join(base, "proj");
    mkdirSync(join(root, ".story"), { recursive: true });
    writeFileSync(join(root, ".story", "config.json"), "{}\n");
    const projects = join(base, "home", ".claude", "projects");
    mkdirSync(projects, { recursive: true });
    fn({ base, root, projects, userSettings: join(base, "home", ".claude", "settings.json") });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function bind(root: string, window: number | null = WINDOW): string {
  const { id: era, startedAt } = provenProcess();
  const captureKind = window === null ? "absent" as const : "startup" as const;
  expect(createEraIfAbsent(root, { era, pid: process.pid, startedAt, captureKind, autoCompactWindowAtStart: window, autoCompactWindowSource: window === null ? null : "user", capturedAt: at(-30), endedAt: null, lastVerifiedAt: at(-30), unverifiableStreak: 0, sessionIds: [SID] })).toBe("created");
  applyPresenceEnrichment(root, SID, LIFECYCLE_LOCK_BUDGET_MS, "t", (b) => ({ ...b, sessionIntel: { ...emptySessionIntel(), era, captureKind, autoCompactWindowAtStart: window, capturedAt: at(-30) } }));
  return era;
}

const transcript = (f: Fx, lines: readonly string[]) => writeTranscript(f.projects, f.root.replace(/[^A-Za-z0-9]/g, "-"), SID, lines);
const query = (f: Fx, minute = 30, full = false, fullBudgetBytes?: number) => sampleSession({ root: f.root, cwd: f.root, sampledBy: "query", projectsDir: f.projects, userSettingsPath: f.userSettings, now: T0 + minute * 60_000, full, fullBudgetBytes });
const prompt = (f: Fx, path: string, minute = 30) => handleSessionIntelPrompt({ sessionId: SID, transcriptPath: path, cwd: f.root, projectsDir: f.projects, userSettingsPath: f.userSettings, now: T0 + minute * 60_000 });

describe("ISS-1541 A1, A2: a pool of another model's boundaries is not this session's forecast", () => {
  it("240,000 tokens on B beside a pool of A near 227,000: the setting answers, advisory, and no notice is given", () => {
    withFixture((f) => {
      bind(f.root);
      expect(ingestBoundaries(f.root, pool({ model: A }), 20)).toBe("written");
      const path = transcript(f, [assistantRecord({ ts: at(20), model: B, read: 239_998 })]);
      const r = prompt(f, path);
      const c = r.result!.pressure!.ceiling;
      expect(c.source).toBe("setting");
      expect(c.ceiling).toBe(SETTING);
      expect(c.confidence).toBe("high");
      expect(c.basis).toBe("0.925 x autoCompactWindow 300000 captured at process start");
      expect(r.result!.pressure!.rawState).toBe("advisory");
      expect(r.output).toBeNull();
    });
  });

  it("the same pool recorded on B is the forecast, as today: compact-needed, and the notice names it", () => {
    withFixture((f) => {
      bind(f.root);
      ingestBoundaries(f.root, pool({ model: B }), 20);
      const path = transcript(f, [assistantRecord({ ts: at(20), model: B, read: 239_998 })]);
      const r = prompt(f, path);
      const c = r.result!.pressure!.ceiling;
      expect(c.source).toBe("measured-project");
      expect(c.ceiling).toBe(227_000);
      expect(c.confidence).toBe("high");
      expect(c.basis).toContain(`from 3 other sessions captured at startup with autoCompactWindow 300000, on ${B}`);
      expect(r.result!.pressure!.rawState).toBe("compact-needed");
      expect(r.output).toContain("227,000");
    });
  });
});

describe("ISS-1541 A3: which boundaries a pool is made of", () => {
  it("boundaries without a model stand in at medium confidence, and the basis says so", () => {
    const r = resolve({ ledger: pool() });
    expect(r).toMatchObject({ source: "measured-project", ceiling: 227_000, confidence: "medium" });
    expect(r.basis).toMatch(/, whose model was not recorded$/);
    expect(r.evidence!.pool).toEqual({ sameWindow: 6, matching: 0, unknown: 6, used: 6, sessions: 3, minSessions: 2, minBoundaries: 5, cohort: "unknown-model" });
  });

  it("with matching ones present the others do not take part: neither the unrecorded nor the other model's", () => {
    const mixed = [...pool({ model: B }), ...pool().map((e) => ({ ...e, sessionId: `u-${e.sessionId}`, preTokens: 100_000 })), ...pool({ model: A }).map((e) => ({ ...e, sessionId: `a-${e.sessionId}`, preTokens: 290_000 }))];
    const r = resolve({ ledger: mixed });
    expect(r).toMatchObject({ source: "measured-project", ceiling: 227_000, confidence: "high", sampleCount: 6 });
    expect(r.evidence!.pool).toMatchObject({ sameWindow: 18, matching: 6, unknown: 6, cohort: "same-model" });
  });

  it("one single matching boundary rules the unrecorded ones out, and is too few to be a forecast itself", () => {
    const r = resolve({ ledger: [...pool(), entry("other-9", 9, 200_000, { model: B })] });
    expect(r.source).toBe("setting");
    expect(r.evidence!.pool).toMatchObject({ matching: 1, unknown: 6, used: 1, cohort: "same-model" });
  });

  it("a matching boundary that could not be measured anyway rules nothing out", () => {
    const useless = [
      entry("other-9", 9, 200_000, { model: B, autoCompactWindowAtStart: 450_000 }),
      entry("other-9", 10, 200_000, { model: B, trigger: "manual" }),
      entry("other-9", 11, 200_000, { model: B, era: null }),
      entry("other-9", 12, 200_000, { model: B, preTokens: null }),
    ];
    expect(resolve({ ledger: [...pool(), ...useless] })).toMatchObject({ source: "measured-project", ceiling: 227_000, confidence: "medium" });
  });

  it("a session whose own model is not known compares with unrecorded boundaries only", () => {
    expect(resolve({ targetModel: null, ledger: pool({ model: A }) }).source).toBe("setting");
    expect(resolve({ targetModel: null, ledger: [...pool(), ...pool({ model: A }).map((e) => ({ ...e, sessionId: `a-${e.sessionId}`, preTokens: 100_000 }))] }))
      .toMatchObject({ source: "measured-project", ceiling: 227_000, confidence: "medium" });
  });

  it("the model is chosen before the newest boundaries are taken: a busy session on another model cannot fill the sample", () => {
    const small = resolveSessionIntelConfig({ boundarySampleCount: 5 });
    const busy = Array.from({ length: 5 }, (_, i) => entry("busy", 50 + i, 150_000, { model: A }));
    expect(resolve({ ledger: [...pool({ model: B }), ...busy], cfg: small })).toMatchObject({ source: "measured-project", sampleCount: 5, ceiling: 227_000 });
    // One session on the SAME model that fills it is still no pool.
    expect(resolve({ ledger: [...pool({ model: B }), ...busy.map((e) => ({ ...e, model: B }))], cfg: small }).source).toBe("setting");
  });

  it("names the source that would answer next", () => {
    expect(resolve({ ledger: pool({ model: B }) }).evidence!.next).toBe("setting");
    expect(resolve().evidence!.next).toBeNull();
  });
});

describe("ISS-1541 A4, A6: this session's own boundaries", () => {
  const own = (pre: number, over: Partial<LedgerEntry> = {}) => entry(SID, 5, pre, over);

  it("one on the same model measures the session, above the setting (363,941)", () => {
    const r = resolve({ ledger: [own(363_941, { model: B }), ...pool({ model: B })] });
    expect(r).toMatchObject({ source: "measured-session", ceiling: 363_941, confidence: "medium" });
    expect(r.basis).toContain(`in this session's process era, on ${B}`);
    expect(r.evidence!.own).toMatchObject({ recorded: 1, eligible: 1, excluded: null });
  });

  it("unrecorded ones measure it only when none matches, never above medium", () => {
    const unnamed = [1, 2, 3, 4].map((m) => entry(SID, m, 210_000));
    expect(resolve({ ledger: unnamed })).toMatchObject({ source: "measured-session", ceiling: 210_000, confidence: "medium", sampleCount: 4 });
    expect(resolve({ ledger: [...unnamed, own(260_000, { model: B })] })).toMatchObject({ ceiling: 260_000, sampleCount: 1 });
  });

  it("one on another model neither measures nor raises", () => {
    const r = resolve({ ledger: [own(290_000, { model: A })] });
    expect(r).toMatchObject({ source: "setting", ceiling: SETTING });
    expect(r.basis).not.toContain("raised");
    expect(r.evidence!.own).toMatchObject({ recorded: 1, automatic: 1, otherModel: 1, eligible: 0, excluded: "other-model" });
    // The same number on the same model, from another process, does raise; so does an unrecorded one inside the window.
    expect(resolve({ ledger: [own(290_000, { model: B, era: "9:9" })] }).ceiling).toBe(290_000);
    expect(resolve({ ledger: [own(290_000, { era: "9:9" })] }).ceiling).toBe(290_000);
    expect(resolve({ ledger: [own(310_000, { era: "9:9" })] }).ceiling).toBe(SETTING);
  });

  it("when the current model is not known all of them count, at medium", () => {
    const r = resolve({ targetModel: null, ledger: [entry(SID, 1, 200_000, { model: A }), entry(SID, 2, 210_000, { model: B }), entry(SID, 3, 220_000)] });
    expect(r).toMatchObject({ source: "measured-session", ceiling: 210_000, sampleCount: 3, confidence: "medium" });
    expect(r.basis).toContain("on any model, because the current one is not known");
  });
});

describe("ISS-1541 A4: what a boundary record learns", () => {
  const scan = (lines: readonly string[], tailLines?: number) => {
    const dir = mkdtempSync(join(tmpdir(), "si-cohort-scan-"));
    try {
      const path = writeTranscript(dir, "p", SID, lines);
      return scanTail({ path, sessionId: SID, era: null, revisionSeen: null, epochSince: null, ...(tailLines ? { tailLines } : {}) })!;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };

  it("the model that ran right before it, on each side of a change, and the client version of its own record alone", () => {
    const s = scan([
      assistantRecord({ ts: at(1), model: A, read: 100, version: "1.0.1" }), versioned("1.0.2", boundaryRecord({ ts: at(2), pre: 1 })),
      assistantRecord({ ts: at(3), model: A, read: 100, version: "1.0.3" }), assistantRecord({ ts: at(4), model: B, read: 100, version: "1.0.4" }), versioned("1.0.5", boundaryRecord({ ts: at(5), pre: 2 })),
      assistantRecord({ ts: at(6), model: B, read: 100, version: "1.0.6" }), versioned(null, boundaryRecord({ ts: at(7), pre: 3 })),
    ]);
    expect(s.boundaries.map((b) => b.model)).toEqual([A, B, B]);
    expect(s.boundaries.map((b) => b.clientVersion)).toEqual(["1.0.2", "1.0.5", undefined]);
    expect(s.boundaries[2]).not.toHaveProperty("clientVersion");
  });

  it("a count whose record names no model has no window flag and no evidence for one, though the display keeps both", () => {
    const s = scan([localCommandRecord({ ts: at(1), form: "backtick", oneMillion: true, model: "Model A" }), assistantRecord({ ts: at(2), model: A, read: 100 }), nameless(assistantRecord({ ts: at(3), read: 200 }))]);
    expect(s).toMatchObject({ contextTokens: 202, lastAssistantModel: A, oneMillionFlag: true, modelEvidence: "tail" });
    expect(s).toMatchObject({ usageModel: null, usageOneMillionFlag: null, usageModelEvidence: "none" });
  });

  it("nothing is carried over a boundary, into a tail that starts at one, or from a record that names no model", () => {
    const lines = [assistantRecord({ ts: at(1), model: A, read: 100 }), boundaryRecord({ ts: at(2), pre: 1 }), boundaryRecord({ ts: at(3), pre: 2 })];
    expect(scan(lines).boundaries.map((b) => b.model)).toEqual([A, undefined]);
    expect(scan(lines, 2).boundaries.map((b) => b.model)).toEqual([undefined, undefined]);
    expect("model" in scan(lines, 2).boundaries[0]!).toBe(false);
    expect(scan([assistantRecord({ ts: at(1), model: A, read: 100 }), nameless(assistantRecord({ ts: at(2), read: 100 })), boundaryRecord({ ts: at(3), pre: 1 })]).boundaries[0]!.model).toBeUndefined();
  });

  it("A to B across a boundary: what A measured is not B's forecast, and A's own boundary is stored as A's", () => {
    withFixture((f) => {
      bind(f.root);
      const before = [assistantRecord({ ts: at(1), model: A, read: 219_998 }), boundaryRecord({ ts: at(2), pre: 220_000 })];
      transcript(f, [...before, assistantRecord({ ts: at(3), model: A, read: 50_000 })]);
      query(f, 4);
      expect(readLedger(f.root)[0]).toMatchObject({ model: A, clientVersion: "2.1.266", preTokens: 220_000 });
      expect(query(f, 5).pressure!.ceiling).toMatchObject({ source: "measured-session", ceiling: 220_000 });
      transcript(f, [...before, assistantRecord({ ts: at(3), model: A, read: 50_000 }), assistantRecord({ ts: at(6), model: B, read: 60_000 })]);
      expect(query(f, 7)).toMatchObject({ usable: true, presence: "persisted", pressure: { ceiling: { source: "setting", ceiling: SETTING } } });
    });
  });
});

describe("ISS-1541 A4b: a count is judged by the record it came from", () => {
  const OWN_A = [assistantRecord({ ts: at(1), model: A, read: 219_998 }), boundaryRecord({ ts: at(2), pre: 220_000 })];

  it("a later record on another model without a count changes what is shown, not what is compared", () => {
    withFixture((f) => {
      bind(f.root);
      ingestBoundaries(f.root, pool({ model: A }), 20);
      transcript(f, [assistantRecord({ ts: at(20), model: A, read: 239_998 }), assistantRecord({ ts: at(21), model: B, noUsage: true })]);
      const p = query(f).pressure!;
      expect(p.lastAssistantModel).toBe(B);
      expect(p.ceiling).toMatchObject({ source: "measured-project", ceiling: 227_000, evidence: { model: A } });
    });
  });

  it("a later count whose record names no model has no model, whoever spoke before it", () => {
    withFixture((f) => {
      bind(f.root);
      transcript(f, [...OWN_A, assistantRecord({ ts: at(3), model: A, read: 50_000 })]);
      query(f, 4);
      expect(query(f, 4).pressure!.ceiling).toMatchObject({ source: "measured-session", evidence: { model: A } });
      transcript(f, [...OWN_A, assistantRecord({ ts: at(3), model: A, read: 50_000 }), nameless(assistantRecord({ ts: at(5), read: 60_000 }))]);
      const r = query(f, 6), p = r.pressure!;
      expect(r).toMatchObject({ usable: true, presence: "persisted" });
      expect(p.lastAssistantModel).toBe(A);
      expect(p.ceiling).toMatchObject({ source: "measured-session", confidence: "medium", evidence: { model: null, pool: { cohort: null } } });
      expect(p.ceiling.basis).toContain("on any model");
    });
  });

  it("with no count after a boundary the forecast shown is the latest model's, and there is no state", () => {
    withFixture((f) => {
      bind(f.root, null);
      transcript(f, OWN_A);
      const p = query(f).pressure!;
      expect(p).toMatchObject({ contextTokens: null, state: "unknown" });
      expect(p.ceiling).toMatchObject({ source: "model", ceiling: 185_000 });
      expect(p.ceiling.basis).toContain(`for ${A}`);
    });
  });

  // N4: the 1M flag belongs to the count too.
  it("a model change after the last count does not lend its window to that count", () => {
    withFixture((f) => {
      bind(f.root, null);
      const changed = [
        localCommandRecord({ ts: at(1), form: "backtick", oneMillion: false, model: "Model A" }), assistantRecord({ ts: at(2), model: A, read: 179_998 }),
        localCommandRecord({ ts: at(3), form: "backtick", oneMillion: true, model: "Model B" }), assistantRecord({ ts: at(4), model: B, noUsage: true }),
      ];
      transcript(f, changed);
      const p = query(f).pressure!;
      expect(p.oneMillionFlag).toBe(true); // what is displayed is still the latest
      expect(p.ceiling).toMatchObject({ source: "model", nativeWindow: 200_000, ceiling: 185_000 });
      expect(p.ceiling.basis).toContain(`for ${A} (1M flag not set from tail scan)`);
      expect(p.rawState).toBe("imperative");
      // The first count under the new model takes its window with it.
      transcript(f, [...changed, assistantRecord({ ts: at(5), model: B, read: 179_998 })]);
      expect(query(f, 31)).toMatchObject({ usable: true, presence: "persisted", pressure: { ceiling: { source: "model", nativeWindow: 1_000_000, evidence: { model: B } } } });
    });
  });

  it("a 1M session keeps its window when an unrelated record without a count ends the evidence for it", () => {
    withFixture((f) => {
      bind(f.root, null);
      transcript(f, [localCommandRecord({ ts: at(1), form: "backtick", oneMillion: true, model: "Model A" }), assistantRecord({ ts: at(2), model: A, read: 399_998 }), assistantRecord({ ts: at(3), model: B, noUsage: true })]);
      const p = query(f).pressure!;
      expect(p.oneMillionFlag).toBeNull();
      expect(p.ceiling).toMatchObject({ source: "model", nativeWindow: 1_000_000, conflict: null });
      expect(p.rawState).toBe("ok");
    });
  });

  it("a count without a model gives no native window either", () => {
    expect(resolve({ target: absent, targetModel: null, oneMillionFlag: true, modelEvidence: "full" })).toMatchObject({ source: "unknown", ceiling: null });
  });

  it("nor does a name the ledger would not store: it is no model for the forecast, for its basis or for the evidence", () => {
    const by = (targetModel: string) => resolve({ target: absent, targetModel, oneMillionFlag: true, modelEvidence: "full" });
    expect(by(B)).toMatchObject({ source: "model", nativeWindow: 1_000_000, evidence: { model: B } });
    for (const bad of ["a b", "a".repeat(97)]) {
      const r = by(bad);
      expect(r, bad).toMatchObject({ source: "unknown", ceiling: null, nativeWindow: null, evidence: { model: null } });
      expect(r.basis).not.toContain(bad);
    }
  });
});

describe("ISS-1541 A5: the ledger keeps what it learned", () => {
  const key = (e: LedgerEntry) => ({ era: e.era, model: e.model, clientVersion: e.clientVersion });
  const one = (existing: LedgerEntry, incoming: LedgerEntry) => key(trimLedger([existing], [incoming], 20).entries[0]!);
  const bare = entry("s", 1, 200_000);
  const orphan = entry("s", 1, 200_000, { era: null, captureKind: null, autoCompactWindowAtStart: null });

  it("each name is gained on its own, in both orders, and never lost", () => {
    expect(one(bare, { ...bare, model: A })).toEqual({ era: "1:2", model: A, clientVersion: undefined });
    expect(one({ ...bare, model: A }, { ...bare, clientVersion: "2.1.1" })).toEqual({ era: "1:2", model: A, clientVersion: "2.1.1" });
    expect(one({ ...bare, model: A, clientVersion: "2.1.1" }, bare)).toEqual({ era: "1:2", model: A, clientVersion: "2.1.1" });
  });

  it("a stored model survives the entry that brings the process, and the process survives the one that brings the model", () => {
    expect(one({ ...orphan, model: A }, { ...bare, clientVersion: "2.1.1" })).toEqual({ era: "1:2", model: A, clientVersion: "2.1.1" });
    expect(one(bare, { ...orphan, model: A })).toEqual({ era: "1:2", model: A, clientVersion: undefined });
  });

  it("two known, different names: the first one stays", () => {
    expect(one({ ...bare, model: A }, { ...bare, model: B })).toMatchObject({ model: A });
    expect(one({ ...orphan, model: A }, { ...bare, model: B })).toEqual({ era: "1:2", model: A, clientVersion: undefined });
  });

  it("in a worktree union the shared file answers first and the worktree's fills its gaps", () => {
    const pair = makeWorktreePair("si-cohort-wt-");
    try {
      for (const root of [pair.main, pair.worktree]) {
        bareStoryInit(root);
        mkdirSync(join(root, ".story", "telemetry", LEDGER_SUBDIR), { recursive: true });
      }
      const write = (root: string, entries: LedgerEntry[]) => writeFileSync(join(root, ".story", "telemetry", LEDGER_SUBDIR, LEDGER_FILE), JSON.stringify({ version: 1, entries }) + "\n");
      write(pair.main, [entry("s", 1, 1, { model: A }), entry("s", 2, 1)]);
      write(pair.worktree, [entry("s", 1, 1, { model: B }), entry("s", 2, 1, { model: B })]);
      expect(readLedger(pair.worktree).map((e) => e.model)).toEqual([A, B]);
    } finally { pair.cleanup(); }
  });

  const ledgerFile = (f: Fx) => join(f.root, ".story", "telemetry", LEDGER_SUBDIR, LEDGER_FILE);
  const oldLedger = (f: Fx) => { mkdirSync(join(f.root, ".story", "telemetry", LEDGER_SUBDIR), { recursive: true }); writeFileSync(ledgerFile(f), OLD_LEDGER); };

  it("a ledger of an older build keeps every byte when a boundary is added to it", () => {
    withFixture((f) => {
      oldLedger(f);
      expect(ingestBoundaries(f.root, [entry(SID, 2, 220_000)], 20)).toBe("unchanged");
      expect(ingestBoundaries(f.root, [entry("v", 5, 230_000)], 20)).toBe("written");
      const kept = OLD_LEDGER.slice(0, -"]}\n".length);
      expect(readFileSync(ledgerFile(f), "utf-8").slice(0, kept.length + 1)).toBe(`${kept},`);
    });
  });

  it("the next scan of the transcript brings the names, also again after an older build wrote the file without them", () => {
    withFixture((f) => {
      oldLedger(f);
      bind(f.root);
      transcript(f, [assistantRecord({ ts: at(1), model: A, read: 219_998 }), boundaryRecord({ ts: at(2), pre: 220_000 }), assistantRecord({ ts: at(3), model: A, read: 50_000 })]);
      const own = '"preTokens":220000,"postTokens":30000,"autoCompactWindowAtStart":300000';
      const learned = OLD_LEDGER.replace(own, `${own},"model":"${A}","clientVersion":"2.1.266"`);
      for (const minute of [4, 5]) {
        expect(query(f, minute).ledgerIngest).toBe("written");
        expect(readFileSync(ledgerFile(f), "utf-8")).toBe(learned);
        oldLedger(f);
      }
    });
  });

  it("a name with anything unexpected in it is not known, on read and on write", () => {
    for (const bad of ["", " a", "a b", "a\nb", "modèle", "-a", "a".repeat(97), 7, null]) {
      expect(parseLedger(JSON.stringify([{ ...bare, model: bad }]))[0]!.model, String(bad)).toBeUndefined();
    }
    for (const good of ["a".repeat(96), "us.anthropic.claude-x-1:0", "claude-x[1m]", "org/model@2"]) {
      expect(parseLedger(JSON.stringify([{ ...bare, model: good }]))[0]!.model).toBe(good);
    }
    expect(parseLedger(JSON.stringify([{ ...bare, clientVersion: "1".repeat(33) }]))[0]!.clientVersion).toBeUndefined();
    withFixture((f) => {
      bind(f.root);
      transcript(f, [assistantRecord({ ts: at(1), model: "a b", read: 100 }), versioned("2 1", boundaryRecord({ ts: at(2), pre: 200_000 })), assistantRecord({ ts: at(3), model: "a b", read: 100 })]);
      query(f, 4);
      // The file itself, not what a reader makes of it.
      const [written] = (JSON.parse(readFileSync(ledgerFile(f), "utf-8")) as { entries: object[] }).entries;
      expect(written).toMatchObject({ sessionId: SID, preTokens: 200_000 });
      for (const name of ["model", "clientVersion"]) expect(written).not.toHaveProperty(name);
      expect(query(f, 5).pressure!.ceiling.evidence!.model).toBeNull();
    });
  });

  it("a full ledger of the longest names still fits what a reader accepts: names go first, oldest first, then the oldest entries", () => {
    const wide = (pad: string) => Array.from({ length: LEDGER_GLOBAL_CAP }, (_, i) => entry(`${i}-${pad}`.slice(0, 128), i, 200_000, { era: pad.slice(0, 64), model: "m".repeat(96), clientVersion: "9".repeat(32) }));
    for (const pad of ["é".repeat(128), "\u0001".repeat(128)]) {
      withFixture((f) => {
        const entries = wide(pad);
        expect(Buffer.byteLength(JSON.stringify({ version: 1, entries }))).toBeGreaterThan(pad.startsWith("é") ? 0 : LEDGER_MAX_INPUT_BYTES);
        expect(ingestBoundaries(f.root, entries, 20)).toBe("written");
        expect(statSync(join(f.root, ".story", "telemetry", LEDGER_SUBDIR, LEDGER_FILE)).size).toBeLessThanOrEqual(LEDGER_MAX_INPUT_BYTES);
        const back = readLedger(f.root);
        expect(back.length).toBeGreaterThan(100);
        expect(back.at(-1)!.timestamp).toBe(at(LEDGER_GLOBAL_CAP - 1));
      });
    }
    const few = [entry("s", 1, 1, { model: A }), entry("s", 2, 1, { model: A }), entry("s", 3, 1, { model: A })];
    const full = Buffer.byteLength(fitLedger(few));
    expect(parseLedger(fitLedger(few, full)).map((e) => e.model)).toEqual([A, A, A]);
    expect(parseLedger(fitLedger(few, full - 1)).map((e) => e.model)).toEqual([undefined, A, A]);
    const none = Buffer.byteLength(fitLedger(few, full - 3 * `,"model":"${A}"`.length));
    expect(none).toBe(full - 3 * `,"model":"${A}"`.length);
    expect(parseLedger(fitLedger(few, none - 1)).map((e) => e.timestamp)).toEqual([at(2), at(3)]);
  });
});

describe("ISS-1541 A7: session intel says why the forecast is not a measurement", () => {
  const line = (f: Fx, minute = 30) => formatSessionIntelMd(query(f, minute)).split("\n").find((l) => l.startsWith("- Not measured-session:")) ?? null;
  const NOW_B = assistantRecord({ ts: at(20), model: B, read: 50_000 });

  it.each<[string, (era: string) => LedgerEntry[], string]>([
    ["nothing recorded", () => [], "the boundary ledger holds no compaction of this session"],
    ["only manual ones", (era) => [entry(SID, 1, 1, { era, trigger: "manual" }), entry(SID, 2, 1, { era, trigger: "unknown" })], "2 compactions recorded, none of them automatic"],
    ["no token count", (era) => [entry(SID, 1, 1, { era, preTokens: null })], "1 automatic compaction recorded, none with a token count"],
    ["no process", () => [entry(SID, 1, 1, { era: null })], "1 automatic compaction recorded, none tied to a process"],
    ["another process", () => [entry(SID, 1, 1, { era: "9:9" })], "1 automatic compaction recorded from another process of this session, none from this one"],
    ["another model", (era) => [entry(SID, 1, 1, { era, model: A })], `1 automatic compaction recorded from this process, none on ${B}`],
  ])("%s", (_name, entries, why) => {
    withFixture((f) => {
      const era = bind(f.root);
      ingestBoundaries(f.root, entries(era), 20);
      transcript(f, [NOW_B]);
      expect(line(f)).toBe(`- Not measured-session: ${why}`);
    });
  });

  it("passed: it names the forecast, which is the median of all of them or only of the newest, and which one of them may be above", () => {
    withFixture((f) => {
      const era = bind(f.root);
      ingestBoundaries(f.root, [200_000, 350_000, 210_000].map((pre, i) => entry(SID, i + 1, pre, { era })), 40);
      transcript(f, [assistantRecord({ ts: at(20), model: B, read: 239_998 })]);
      expect(line(f)).toBe("- Not measured-session: 3 automatic compactions recorded from this process, but this session has passed the forecast made from them, 210,000 tokens");
    });
    processEra.reset();
    withFixture((f) => {
      const era = bind(f.root);
      // The five oldest would move the median: it is taken from the newest twenty.
      ingestBoundaries(f.root, Array.from({ length: 25 }, (_, i) => entry(SID, i - 20, i < 5 ? 100_000 : 200_000 + i, { era })), 40);
      transcript(f, [assistantRecord({ ts: at(20), model: B, read: 239_998 })]);
      expect(cfg.boundarySampleCount).toBe(20);
      expect(line(f)).toBe("- Not measured-session: 25 automatic compactions recorded from this process, but this session has passed the forecast made from the newest 20 of them, 200,015 tokens");
    });
    processEra.reset();
    withFixture((f) => {
      const era = bind(f.root);
      ingestBoundaries(f.root, [entry(SID, 1, 210_000, { era })], 40);
      transcript(f, [assistantRecord({ ts: at(20), model: B, read: 239_998 })]);
      expect(line(f)).toBe("- Not measured-session: 1 automatic compaction recorded from this process, but this session has passed the forecast made from it, 210,000 tokens");
    });
    processEra.reset();
    withFixture((f) => {
      const era = bind(f.root);
      writeFileSync(join(f.root, ".story", "config.json"), JSON.stringify({ sessionIntel: { boundarySampleCount: 1 } }));
      ingestBoundaries(f.root, [200_000, 210_000].map((pre, i) => entry(SID, i + 1, pre, { era })), 40);
      transcript(f, [assistantRecord({ ts: at(20), model: B, read: 239_998 })]);
      expect(line(f)).toBe("- Not measured-session: 2 automatic compactions recorded from this process, but this session has passed the forecast made from the newest of them, 210,000 tokens");
    });
  });

  it("an unproven process is the first reason there is, and then no compaction is called another process's", () => {
    const ledger = [entry(SID, 1, 1, { trigger: "manual" }), entry(SID, 2, 200_000), entry(SID, 3, 200_000, { era: null })];
    expect(resolve({ target: { era: null, capture: null }, ledger }).evidence!.own).toMatchObject({ recorded: 3, automatic: 2, noEra: 1, otherEra: 0, eligible: 0, excluded: "no-proven-era" });
    expect(resolve({ target: { era: "9:9", capture: null }, ledger }).evidence!.own).toMatchObject({ otherEra: 1, excluded: "other-era" });
  });

  it("says that a compaction it just saw was not in the ledger yet, once; the next call measures", () => {
    withFixture((f) => {
      bind(f.root);
      transcript(f, [assistantRecord({ ts: at(1), model: B, read: 100 }), boundaryRecord({ ts: at(2), pre: 220_000 }), NOW_B]);
      expect(line(f)).toBe("- Not measured-session: the boundary ledger holds no compaction of this session; 1 compaction seen by this scan was not in the ledger yet when it was read");
      expect(line(f, 31)).toBeNull();
    });
  });

  it("says how much of the transcript the observed compactions come from, and how many are recorded", () => {
    withFixture((f) => {
      const era = bind(f.root);
      ingestBoundaries(f.root, [entry(SID, -20, 1, { era }), entry(SID, -10, 1, { era })], 20);
      transcript(f, [boundaryRecord({ ts: at(2), pre: 220_000 }), NOW_B]);
      expect(formatSessionIntelMd(query(f))).toContain(`Compactions observed in the scanned tail only: 1 auto, 0 manual; last ${at(2)}; 2 recorded in the boundary ledger`);
      expect(formatSessionIntelMd(query(f, 31, true))).toContain("Compactions observed in the whole transcript: 1 auto");
    });
  });

  it.each(["en-US", "de-DE"])("a scan over its budget says how much it read, whatever the budget is, and counts what it saw there: the same text in a process whose language is %s", (language) => {
    withFixture((f) => {
      bind(f.root);
      const partial = (minute: number, budget: number) => {
        const r = query(f, minute, true, budget);
        expect(r).toMatchObject({ coverage: "partial", scannedBytes: budget });
        return inLanguage(language, () => formatSessionIntelMd(r)).split("\n").find((l) => l.startsWith("Compactions observed"));
      };
      const inTheLast = (size: string) => `Compactions observed in the last ${size}: 1 auto, 0 manual; last ${at(2)}; 0 recorded in the boundary ledger`;
      // A budget that ends exactly between two records: the first one is not in it.
      const first = boundaryRecord({ ts: at(1), pre: 210_000 }), seen = [boundaryRecord({ ts: at(2), pre: 220_000 }), NOW_B];
      const rest = Buffer.byteLength(`\n${seen.join("\n")}\n`);
      transcript(f, [first, ...seen]);
      expect(partial(29, rest)).toBe(inTheLast(`${rest} bytes`));
      transcript(f, [first, userRecord({ ts: at(1), text: "x".repeat(2 ** 21) }), ...seen]);
      expect(partial(30, 999)).toBe(inTheLast("999 bytes"));
      expect(partial(31, 1_234)).toBe(inTheLast("1,234 bytes"));
      expect(partial(32, 1_048_576)).toBe(inTheLast("1 MiB"));
      expect(partial(33, 1_572_864)).toBe(inTheLast("1.5 MiB"));
    });
  });

  it("no number of the reply takes the form of the language the process runs in", () => {
    withFixture((f) => {
      bind(f.root);
      transcript(f, [userRecord({ ts: at(19), text: "x".repeat(2_000) }), NOW_B]); // over a thousand bytes to scan
      const r = query(f);
      const md = inLanguage("de-DE", () => formatSessionIntelMd(r));
      expect(md).toBe(inLanguage("en-US", () => formatSessionIntelMd(r)));
      expect(md).toContain("- Context in use: 50,002 tokens");
      expect(md).toContain("- Expected auto-compact at: 277,500 tokens");
    });
  });
});

describe("ISS-1541: the proven process of these fixtures", () => {
  it("is asked for again while there is no answer; an answer that it has ended stands", () => {
    const check = vi.spyOn(processEra, "revalidate");
    try {
      check.mockReturnValueOnce("unverifiable");
      expect(provenProcess().pid).toBe(process.pid);
      check.mockReturnValueOnce("ended");
      expect(() => provenProcess()).toThrow("the process of this test reads as ended");
    } finally {
      check.mockRestore();
    }
  });
});
