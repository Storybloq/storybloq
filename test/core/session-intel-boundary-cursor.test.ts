/**
 * ISS-1565: every compaction boundary reaches the boundary ledger. The rows
 * follow the order of the real client: the SessionStart(compact) hook ends
 * BEFORE the client writes the boundary, and far more than one tail stands
 * behind it when the next caller comes. "BETWEEN" marks what holds between two
 * steps.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** Test seams: called before each locked write of the record ("busy": its lock is held, "unwritten": the disk refuses the bytes), and before each try for the ledger's lock. */
const seam: {
  record: ((call: number) => "busy" | "unwritten" | void) | null;
  refuseWrite: boolean;
  recordCalls: number;
  ledger: (() => "busy" | void) | null;
  ledgerWaits: number[];
  /** Before each scan of the tail; "fail" makes it unreadable. */
  tail: ((call: number) => "fail" | void) | null;
  tailCalls: number;
  /** Behind each scan of the tail. */
  tailDone: (() => void) | null;
  /** Behind each read of a file in place: where it began and how much was asked for. */
  read: ((position: number, length: number) => void) | null;
} = { record: null, refuseWrite: false, recordCalls: 0, ledger: null, ledgerWaits: [], tail: null, tailCalls: 0, tailDone: null, read: null };
vi.mock("node:fs", async (importOriginal) => {
  const mod = await importOriginal<typeof import("node:fs")>();
  const readSync = ((fd: number, buf: NodeJS.ArrayBufferView, offset: number, length: number, position: number) => {
    const n = mod.readSync(fd, buf, offset, length, position);
    seam.read?.(position, length);
    return n;
  }) as typeof mod.readSync;
  return { ...mod, readSync };
});
vi.mock("../../src/core/presence-enrichment.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../src/core/presence-enrichment.js")>();
  const wrapped: typeof mod.applyPresenceEnrichment = (root, sessionId, budgetMs, source, mutate, now) => {
    const said = source === "session-intel" ? seam.record?.(++seam.recordCalls) : undefined;
    if (said === "busy") return { status: "skipped-lock-busy" };
    seam.refuseWrite = said === "unwritten";
    try { return mod.applyPresenceEnrichment(root, sessionId, budgetMs, source, mutate, now); } finally { seam.refuseWrite = false; }
  };
  return { ...mod, applyPresenceEnrichment: wrapped };
});
vi.mock("../../src/presence/io.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../src/presence/io.js")>();
  const wrapped: typeof mod.acquireLock = (lockPath, budgetMs) => {
    if (/boundaries\.lock$/.test(lockPath)) {
      seam.ledgerWaits.push(budgetMs ?? -1);
      if (seam.ledger?.() === "busy") return false;
    }
    return mod.acquireLock(lockPath, budgetMs);
  };
  return { ...mod, acquireLock: wrapped, atomicWriteInDir: ((...args) => !seam.refuseWrite && mod.atomicWriteInDir(...args)) as typeof mod.atomicWriteInDir };
});
vi.mock("../../src/core/session-intel/transcript-scan.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../src/core/session-intel/transcript-scan.js")>();
  const scanTail: typeof mod.scanTail = (req) => {
    if (seam.tail?.(++seam.tailCalls) === "fail") return null;
    try { return mod.scanTail(req); } finally { seam.tailDone?.(); }
  };
  return { ...mod, scanTail };
});
import { formatSessionIntelMd, handleSessionIntelPrompt, handleSessionIntelStart, handleStopHookSample } from "../../src/cli/commands/session-intel.js";
import { LEDGER_FILE, LEDGER_GLOBAL_CAP, LEDGER_MAX_INPUT_BYTES, LEDGER_SUBDIR, ingestBoundaries, ingestWithReport, ledgerKeyOf, readLedger, type LedgerEntry } from "../../src/core/session-intel/boundary-ledger.js";
import { ERA_STORE_SUBDIR, createEraIfAbsent } from "../../src/core/session-intel/era-store.js";
import { publishCompactPending } from "../../src/core/session-intel/capture.js";
import { PENDING_SUBDIR, readPresenceRecord } from "../../src/core/session-intel/presence-bridge.js";
import { resetLedgerRoutingCache } from "../../src/core/session-intel/ledger-root.js";
import { processEra } from "../../src/core/session-intel/process-era.js";
import { cliBannerFor, stampHandoverForCaller, tokenPressureBannerFor } from "../../src/core/session-intel/push.js";
import { BoundaryWork, describeBoundaryReport, type BoundaryReport } from "../../src/core/session-intel/boundary-step.js";
import { runReadCommandWithRoot } from "../../src/cli/run.js";
import { runMcpReadTool, runMcpWriteTool } from "../../src/mcp/tools.js";
import { runPresenceHook } from "../../src/presence/handler.js";
import { acquireLock } from "../../src/presence/io.js";
import { presenceFileBase } from "../../src/presence/types.js";
import { sampleSession, type SampleSessionOptions } from "../../src/core/session-intel/query.js";
import { applyPresenceEnrichment, LIFECYCLE_LOCK_BUDGET_MS } from "../../src/core/presence-enrichment.js";
import { emptySessionIntel, type SessionIntelBoundaryCursor, type SessionIntelPresence } from "../../src/presence/session-intel-fields.js";
import { SID, assistantRecord, boundaryRecord, growingSession, makeWorktreePair, provenProcess, userRecord, writeTranscript } from "./session-intel-fixtures.js";

const T0 = Date.parse("2026-09-09T12:00:00Z");
const ms = (m: number) => T0 + m * 60_000;
const at = (m: number) => new Date(ms(m)).toISOString();
const MIB = 1024 * 1024;

/** Records the scanner has no use for, `bytes` of them in all, each about 50 KB like a pasted file. */
function filler(bytes: number, char = "x"): string {
  const shell = JSON.stringify({ type: "attachment", sessionId: SID, text: "" }).length + 1;
  let out = "";
  for (let left = bytes; left > 0; ) {
    const size = left < 2 * 50_000 ? left : 50_000;
    out += JSON.stringify({ type: "attachment", sessionId: SID, text: char.repeat(Math.max(0, size - shell)) }) + "\n";
    left -= size;
  }
  return out;
}

class Session {
  readonly base = realpathSync(mkdtempSync(join(tmpdir(), "si-cursor-")));
  readonly root: string;
  readonly projects = join(this.base, "home", ".claude", "projects");
  readonly userSettings = join(this.base, "home", ".claude", "settings.json");
  readonly transcript: string;
  era = "";

  /** `root`: a checkout that exists already, instead of a new project. */
  constructor(lines: readonly string[] = growingSession(2, 100_000, 5_000), config: Record<string, unknown> = {}, root?: string) {
    this.root = root ?? join(this.base, "proj");
    mkdirSync(join(this.root, ".story"), { recursive: true });
    writeFileSync(join(this.root, ".story", "config.json"), JSON.stringify(config));
    mkdirSync(this.projects, { recursive: true });
    writeFileSync(this.userSettings, JSON.stringify({ autoCompactWindow: 450_000 }));
    this.transcript = writeTranscript(this.projects, this.root.replace(/[^A-Za-z0-9]/g, "-"), SID, lines);
  }

  /** The live process, captured 30 minutes before T0, on the record and in the era store. */
  bind(): this {
    const era = provenProcess();
    this.era = era.id;
    createEraIfAbsent(this.root, { era: era.id, pid: process.pid, startedAt: era.startedAt, captureKind: "startup", autoCompactWindowAtStart: 450_000, autoCompactWindowSource: "user", capturedAt: at(-30), endedAt: null, lastVerifiedAt: at(-30), unverifiableStreak: 0, sessionIds: [SID] });
    this.edit((intel) => ({ ...intel, era: era.id, captureKind: "startup", autoCompactWindowAtStart: 450_000, capturedAt: at(-30) }));
    return this;
  }

  edit(change: (intel: SessionIntelPresence) => SessionIntelPresence): void {
    applyPresenceEnrichment(this.root, SID, LIFECYCLE_LOCK_BUDGET_MS, "t", (b) => ({ ...b, sessionIntel: change(b.sessionIntel ?? emptySessionIntel()) }));
  }

  append(...parts: string[]): void {
    for (const p of parts) appendFileSync(this.transcript, p.endsWith("\n") ? p : `${p}\n`);
  }

  size(): number { return statSync(this.transcript).size; }
  intel(): SessionIntelPresence { return readPresenceRecord(this.root, SID)!.sessionIntel!; }
  cursor(): SessionIntelBoundaryCursor | null { return this.intel().boundaryCursor; }
  ledger() { return readLedger(this.root); }
  ledgerBytes(): string | null { const p = join(this.root, ".story", "telemetry", LEDGER_SUBDIR, LEDGER_FILE); return existsSync(p) ? readFileSync(p, "utf-8") : null; }
  marks(): string[] { const d = join(this.root, ".story", "telemetry", PENDING_SUBDIR); return existsSync(d) ? readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name) : []; }
  mark(m: number): void { expect(publishCompactPending(this.root, SID, ms(m))).toBe(true); }

  private seams = () => ({ projectsDir: this.projects, userSettingsPath: this.userSettings });
  hook(m: number, more = {}) { return handleSessionIntelStart({ source: "compact", sessionId: SID, cwd: this.root, transcriptPath: this.transcript, now: ms(m), ...this.seams(), ...more }); }
  prompt(m: number, more = {}) { return handleSessionIntelPrompt({ sessionId: SID, cwd: this.root, transcriptPath: this.transcript, now: ms(m), softBudgetMs: 60_000, ...this.seams(), ...more }); }
  stop(m: number, more = {}) { return handleStopHookSample({ root: this.root, sessionId: SID, cwd: this.root, transcriptPath: this.transcript, now: ms(m), softBudgetMs: 60_000, ...this.seams(), ...more }); }
  query(m: number, more: Partial<SampleSessionOptions> = {}) { return sampleSession({ root: this.root, cwd: this.root, sampledBy: "query", now: ms(m), ...this.seams(), ...more }); }
  stamp(m: number, more = {}) { return stampHandoverForCaller(this.root, { cwd: this.root, now: ms(m), projectsDir: this.projects, handoverFile: "h.md", ...more }); }
}

const open: Session[] = [];
function session(lines?: readonly string[], config?: Record<string, unknown>, root?: string): Session {
  const s = new Session(lines, config, root);
  open.push(s);
  return s;
}

const saved = { ...process.env };
/** The home of every row and of every process it starts. */
let home = "";
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "si-home-")));
  process.env.HOME = home;
  process.env.CLAUDE_CODE_SESSION_ID = SID;
  process.env.CLAUDE_PID = String(process.pid);
  delete process.env.STORYBLOQ_CLIENT;
  processEra.reset();
  Object.assign(seam, { record: null, recordCalls: 0, ledger: null, ledgerWaits: [], tail: null, tailCalls: 0, tailDone: null, read: null });
});
afterEach(() => {
  seam.read = null;
  for (const k of ["HOME", "CLAUDE_PID", "CLAUDE_CODE_SESSION_ID", "STORYBLOQ_CLIENT", "CLAUDE_CONFIG_DIR"]) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
  vi.useRealTimers();
  processEra.reset();
  for (const s of open.splice(0)) rmSync(s.base, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

it("the rows run in a home of their own", () => {
  expect(homedir()).toBe(home);
  expect(home).not.toBe(saved.HOME);
});

describe("one compaction", () => {
  it("1: a boundary 600,000 bytes before the end is recorded by the hook, with its era and window", () => {
    const s = session().bind();
    s.append(boundaryRecord({ ts: at(5), pre: 417_000, post: 31_000 }), filler(600_000));
    expect(s.hook(6).boundaries).toMatchObject({ status: "written", written: 1, notKept: 0, attempt: 1, cursor: "settled" });
    expect(s.ledger()).toMatchObject([{ sessionId: SID, timestamp: at(5), trigger: "auto", preTokens: 417_000, postTokens: 31_000, era: s.era, captureKind: "startup", autoCompactWindowAtStart: 450_000 }]);
    expect(s.ledger()).toHaveLength(1);
  });

  it("2: a boundary in the tail is recorded once: a query after the hook leaves the ledger's bytes alone", () => {
    const s = session().bind();
    s.append(boundaryRecord({ ts: at(5), pre: 417_000 }), assistantRecord({ ts: at(5.5), read: 40_000 }));
    s.hook(6);
    const bytes = s.ledgerBytes();
    expect(s.ledger()).toHaveLength(1);
    expect(s.query(7).ledgerIngest).toBe("unchanged");
    expect(s.ledgerBytes()).toBe(bytes);
  });

  it("3: the second hook over the same file finds nothing: the cursor stands at the end", () => {
    const s = session().bind();
    s.append(boundaryRecord({ ts: at(5), pre: 417_000 }), filler(600_000));
    s.hook(6);
    const bytes = s.ledgerBytes();
    expect(s.cursor()).toMatchObject({ offset: s.size(), tries: 0, insideLine: false }); // BETWEEN
    expect(s.hook(7).boundaries).toMatchObject({ status: "none", readBytes: 0, restarted: null });
    expect(s.ledgerBytes()).toBe(bytes);
  });

  it("4: without a cursor nothing further back than 4 MiB is seen, and the outcome says so", () => {
    const s = session([boundaryRecord({ ts: at(1), pre: 417_000 })]).bind();
    s.append(filler(5 * MIB));
    const r = s.hook(6).boundaries!;
    expect(r).toMatchObject({ status: "none", restarted: "there is none yet", readBytes: 4 * MIB });
    expect(s.ledger()).toEqual([]);
    expect(formatOf(s.query(7))).toContain("Boundary ledger: no compaction in the 0 bytes read");
    s.edit((i) => ({ ...i, boundaryCursor: null }));
    expect(formatOf(s.query(8))).toContain("the cursor was not usable (there is none yet), so nothing further back than 4,194,304 bytes is seen");
  });

  it("7: a manual boundary in front of the tail is recorded as manual and measures nothing", () => {
    const s = session().bind();
    s.append(boundaryRecord({ ts: at(5), pre: 300_000, trigger: "manual" }), filler(600_000), assistantRecord({ ts: at(6), read: 50_000 }));
    s.hook(6);
    expect(s.ledger()).toMatchObject([{ trigger: "manual", preTokens: 300_000 }]);
    expect(s.query(7).pressure?.ceiling.source).toBe("setting");
  });

  it("8: while the ledger's lock is held the record is reset, the cursor waits before the boundary, and the record can be written", () => {
    const s = session().bind();
    s.mark(5);
    s.append(boundaryRecord({ ts: at(5), pre: 417_000 }), filler(600_000));
    let during: string | null = null;
    seam.ledger = () => {
      during = applyPresenceEnrichment(s.root, SID, 0, "other", (b) => ({ ...b, milestone: null })).status;
      return "busy";
    };
    const before = s.size() - 600_000 - Buffer.byteLength(boundaryRecord({ ts: at(5), pre: 417_000 })) - 1;
    expect(s.hook(6).boundaries).toMatchObject({ status: "lock-busy", attempt: 1, cursor: null });
    expect(during).toBe("written"); // the step holds no lock of the record
    expect(s.intel().lastBoundaryAt).toBe(at(5)); // BETWEEN
    expect(s.marks()).toEqual([]);
    expect(s.cursor()).toMatchObject({ offset: before, tries: 1 });
    expect(s.ledger()).toEqual([]);
    seam.ledger = null;
    expect(s.prompt(7).boundaries).toMatchObject({ status: "written", attempt: 2 });
    expect(s.ledger()).toHaveLength(1);
    expect(s.cursor()).toMatchObject({ offset: s.size(), tries: 0 });
  });
});

describe("the real order: the hook ends before the client writes the boundary", () => {
  it("9: two compactions, each recorded by the caller behind it, once", () => {
    const s = session().bind();
    expect(s.hook(4).boundaries).toMatchObject({ status: "none" });
    s.append(boundaryRecord({ ts: at(5), pre: 417_000 }), filler(MIB), assistantRecord({ ts: at(6), read: 50_000 }));
    expect(s.ledger()).toEqual([]); // BETWEEN
    s.prompt(7);
    expect(s.ledger().map((e) => e.timestamp)).toEqual([at(5)]);
    const bytes = s.ledgerBytes();
    s.hook(20);
    expect(s.ledgerBytes()).toBe(bytes);
    s.append(boundaryRecord({ ts: at(21), pre: 415_000 }), filler(MIB), assistantRecord({ ts: at(22), read: 50_000 }));
    s.stop(23);
    expect(s.ledger().map((e) => e.timestamp)).toEqual([at(5), at(21)]);
    const both = s.ledgerBytes();
    s.prompt(24);
    expect(s.ledgerBytes()).toBe(both);
  });

  it("10: a mark older than five minutes ends in the observed boundary, not in an assumed one", () => {
    const s = session().bind();
    s.mark(0);
    s.hook(0.1);
    s.append(boundaryRecord({ ts: at(4), pre: 417_000 }), filler(MIB), assistantRecord({ ts: at(4.5), read: 50_000 }));
    s.prompt(301 / 60);
    expect(s.ledger()).toHaveLength(1);
    expect(s.intel().epoch).toEqual({ kind: "observed", at: at(4) });
    expect(s.marks()).toEqual([]);
  });

  it("11: no mark and no hook: the first caller records the boundary and resets the record", () => {
    const s = session().bind();
    s.query(1);
    s.append(boundaryRecord({ ts: at(5), pre: 417_000 }), filler(MIB), assistantRecord({ ts: at(6), read: 50_000 }));
    const r = s.query(7);
    expect(r.ledgerIngest).toBe("written");
    expect(r.unrecordedBoundaries).toBe(1); // the forecast was made before the ledger had it
    expect(s.intel().lastBoundaryAt).toBe(at(5));
    expect(s.query(8)).toMatchObject({ unrecordedBoundaries: 0, pressure: { ceiling: { source: "measured-session", ceiling: 417_000 } } });
  });

  it.each(["busy", "unwritten"] as const)("12: the record cannot be written (%s): nothing is offered, and marks, cursor and count stay", (how) => {
    const s = session().bind();
    s.query(1);
    s.mark(4);
    s.append(boundaryRecord({ ts: at(5), pre: 417_000 }), filler(MIB));
    const cursor = s.cursor();
    seam.record = () => how;
    expect(s.query(6)).toMatchObject({ usable: false, ledgerIngest: null, boundaries: { status: "not reconciled" } });
    expect(s.ledger()).toEqual([]); // BETWEEN
    expect(s.marks()).toHaveLength(1);
    expect(s.cursor()).toEqual(cursor);
    seam.record = null;
    s.query(7);
    expect(s.ledger()).toHaveLength(1);
  });

  it("13: a handover's stamp comes first: the boundary is recorded and the stamp stands behind it", () => {
    const s = session().bind();
    s.query(1);
    s.append(boundaryRecord({ ts: at(5), pre: 417_000 }), filler(MIB), assistantRecord({ ts: at(6), read: 50_000 }));
    expect(s.stamp(7)).toMatchObject({ status: "stamped", binding: "bound" });
    expect(s.ledger()).toHaveLength(1);
    expect(s.intel()).toMatchObject({ lastBoundaryAt: at(5), handoverBoundaryAt: at(5), handoverWrittenAt: at(7) });
  });
});

/** Runs `fn` just before the nth locked write from here on, outside its lock. */
function beforeWrite(n: number, fn: () => "busy" | void): void {
  seam.recordCalls = 0;
  seam.record = (call) => (call === n ? fn() : undefined);
}

function formatOf(r: ReturnType<typeof sampleSession>): string { return formatSessionIntelMd(r); }

/** B1 in front of the tail, with everything behind it that the client writes before the next caller. */
const B1 = boundaryRecord({ ts: at(5), pre: 417_000 });
const B2 = boundaryRecord({ ts: at(6), pre: 416_000 });
const after = (m = 6) => assistantRecord({ ts: at(m), read: 50_000 });

describe("14: a sample that fails leaves the boundary recorded or waiting, never lost", () => {
  it.each([["in the tail", 1000], ["in front of the tail", 600_000]])("a: time used up after the reconciliation, B1 %s: deferred, and the next caller records it", (_where, bytes) => {
    const s = session().bind();
    s.query(1);
    s.append(B1, filler(bytes), after());
    let t = 0;
    beforeWrite(2, () => { t = 501; }); // the first write is the capture's
    // The write itself still runs: the time ends while it waits for its lock.
    expect(s.prompt(7, { clock: () => t, softBudgetMs: 500 })).toMatchObject({ output: null, boundaries: { status: "deferred", attempt: 1, cursor: null } });
    expect(s.intel().lastBoundaryAt).toBe(at(5)); // BETWEEN
    expect(s.cursor()!.tries).toBe(1);
    expect(s.ledger()).toEqual([]);
    expect(seam.ledgerWaits).toEqual([]);
    seam.record = null;
    expect(s.prompt(8).boundaries).toMatchObject({ status: "written", attempt: 2 });
    expect(s.ledger()).toHaveLength(1);
  });

  it("a: exactly at the end of the time the step still runs", () => {
    const s = session().bind();
    s.query(1);
    s.append(B1, filler(600_000), after());
    let t = 0;
    beforeWrite(2, () => { t = 500; });
    expect(s.prompt(7, { clock: () => t, softBudgetMs: 500 }).boundaries!.status).toBe("written");
  });

  it("b: the sample's own write finds the lock busy: the sample is not usable, the boundary is recorded", () => {
    const s = session().bind();
    s.query(1);
    s.append(B1, filler(600_000), after());
    beforeWrite(2, () => "busy");
    expect(s.query(7)).toMatchObject({ usable: false, presence: "skipped", ledgerIngest: "written" });
    expect(s.ledger()).toHaveLength(1);
  });

  it("c: the record's baseline is broken but the file is whole: the sample is rejected, the boundary is recorded", () => {
    const s = session().bind();
    s.append(B1, filler(600_000), after());
    const st = statSync(s.transcript);
    s.edit((i) => ({ ...i, incarnation: `${st.dev}:${st.ino}`, consumedOffset: st.size + 10_000, baselineAnchor: { offset: st.size + 10_000, sha256: "0".repeat(64) } }));
    expect(s.query(7)).toMatchObject({ usable: false, presence: "rejected", ledgerIngest: "written" });
    expect(s.ledger()).toHaveLength(1);
  });

  it("d: the second scan after the reset fails: the boundary is recorded", () => {
    const s = session().bind();
    s.query(1);
    s.append(B1, filler(600_000), after());
    seam.tailCalls = 0;
    seam.tail = (call) => (call === 2 ? "fail" : undefined);
    expect(s.query(7)).toMatchObject({ usable: false, unusableReason: expect.stringMatching(/re-read after reconciliation/), ledgerIngest: "written" });
    expect(s.ledger()).toHaveLength(1);
  });

  const changes: Array<[string, RegExp, (s: Session, from: number) => void]> = [
    ["replaced by another file with the same bytes", /another file/, (s) => { copyFileSync(s.transcript, `${s.transcript}.new`); renameSync(`${s.transcript}.new`, s.transcript); }],
    ["cut", /shorter/, (s, from) => truncateSync(s.transcript, from - 10)],
    ["rewritten in place with other bytes", /others now/, (s, from) => {
      const text = readFileSync(s.transcript);
      writeFileSync(s.transcript, Buffer.concat([text.subarray(0, from - 200), Buffer.from("y".repeat(text.length - from + 200))]));
    }],
  ];

  for (const [form, reason, change] of changes) {
    it.each([["in front of the tail", 600_000], ["in the tail", 1000]])(`e: the transcript is ${form} before the first write, B1 %s: nothing is offered, record and cursor stay, and the next caller goes by the file as it is`, (_where, bytes) => {
      const s = session().bind();
      s.query(1);
      const from = s.size();
      const cursor = s.cursor();
      s.append(B1, filler(bytes), after());
      beforeWrite(1, () => change(s, from));
      expect(s.query(7).boundaries).toMatchObject({ status: "transcript changed during the call" });
      expect(s.ledger()).toEqual([]);
      expect(s.intel().lastBoundaryAt).toBeNull();
      expect(s.cursor()).toEqual(cursor); // BETWEEN
      seam.record = null;
      s.query(8);
      const there = form.startsWith("replaced");
      expect(s.intel().lastBoundaryAt).toBe(there ? at(5) : null);
      expect(times(s)).toEqual(there ? [at(5)] : []);
    });

    it(`f: the transcript is ${form} between the first write and the step: nothing is offered, the next caller says why it starts anew`, () => {
      const s = session().bind();
      s.query(1);
      const from = s.size();
      s.append(B1, filler(600_000), after());
      let between: SessionIntelPresence | null = null;
      beforeWrite(2, () => { between = s.intel(); change(s, from); });
      expect(s.query(7)).toMatchObject({ usable: false, boundaries: { status: "transcript changed during the call", attempt: 1, cursor: null } });
      expect(between).toMatchObject({ lastBoundaryAt: at(5), boundaryCursor: { offset: from, tries: 1 } }); // BETWEEN
      expect(s.ledger()).toEqual([]);
      expect(s.cursor()).toEqual(between!.boundaryCursor);
      seam.record = null;
      expect(s.query(8).boundaries!.restarted).toMatch(reason);
    });
  }

  it("h: the second write finds the record busy: the reply says that the cursor stands and the stretch is read again", () => {
    const s = begun();
    s.append(B1, filler(600_000), after());
    seam.ledger = () => { seam.record = () => "busy"; };
    const r = s.query(7);
    expect(r.boundaries).toMatchObject({ status: "written", written: 1, attempt: 1, cursor: "not written" });
    expect(formatOf(r)).toContain("1 written; the newest begins");
    expect(formatOf(r)).toContain("the cursor could not be moved, so the next call reads this stretch again");
  });

  it.each([[1880, 120], [1200, 300]])("g: a stamp with the clock at %i of 2000 ms waits for the ledger's lock at most %i ms", (reached, wait) => {
    const s = session().bind();
    s.query(1);
    s.append(B1, filler(600_000), after());
    seam.ledgerWaits = [];
    let t = 0;
    beforeWrite(1, () => { t = reached; });
    s.stamp(7, { clock: () => t });
    expect(seam.ledgerWaits).toEqual([wait]);
  });
});

describe("the names on an entry", () => {
  it("15: the model of the last assistant record travels with the cursor, and never over a boundary", () => {
    const s = session([assistantRecord({ ts: at(1), model: "claude-a-1", read: 9 })]).bind();
    s.hook(4);
    expect(s.cursor()).toMatchObject({ offset: s.size(), model: "claude-a-1" }); // BETWEEN
    s.append(B1, B2, filler(600_000));
    s.prompt(7);
    expect(s.ledger()).toMatchObject([{ timestamp: at(5), model: "claude-a-1", clientVersion: "2.1.266" }, { timestamp: at(6) }]);
    expect(s.ledger()[1]).not.toHaveProperty("model");
    expect(s.cursor()!.model).toBeNull();
  });

  it("15: a last assistant record without a model leaves none", () => {
    const s = session([assistantRecord({ ts: at(1), model: "claude-a-1", read: 9 }), assistantRecord({ ts: at(2), read: 9 }).replace(/"model":"[^"]*",/, "")]).bind();
    s.hook(4);
    expect(s.cursor()!.model).toBeNull();
    s.append(B1, filler(600_000));
    s.prompt(7);
    expect(times(s)).toEqual([at(5)]);
    expect(s.ledger()[0]).not.toHaveProperty("model");
  });

  it("15: the client version is the boundary's own, not the assistant record's", () => {
    const s = session([assistantRecord({ ts: at(1), read: 9, version: "2.1.100" })]).bind();
    s.hook(4);
    s.append(B1, filler(600_000));
    s.prompt(7);
    expect(s.ledger()[0]!.clientVersion).toBe("2.1.266");
  });
});

const ledgerDir = (s: Session) => join(s.root, ".story", "telemetry", LEDGER_SUBDIR);
/** A file where the ledger's folder should be: every write of the ledger fails. */
const blockLedger = (s: Session) => { rmSync(ledgerDir(s), { recursive: true, force: true }); writeFileSync(ledgerDir(s), "x"); };
const freeLedger = (s: Session) => rmSync(ledgerDir(s));
const times = (s: Session) => s.ledger().map((e) => e.timestamp);
/** A session whose cursor stands at the end of its growing start. */
function begun(config?: Record<string, unknown>): Session {
  const s = session(undefined, config).bind();
  s.query(1);
  return s;
}

describe("the record beside the ledger", () => {
  it("16: a boundary on disk before the hook: one entry, the revision up by one, no mark left", () => {
    const s = session().bind();
    s.mark(1);
    s.append(boundaryRecord({ ts: at(1), pre: 417_000 }), after(2));
    const rev = s.intel().revision;
    s.hook(3);
    expect(s.ledger()).toHaveLength(1);
    expect(s.intel().revision).toBe(rev + 1);
    expect(s.marks()).toEqual([]);
  });

  it("20: the ledger's lock is held through ten callers: marks go, samples stay, the count rises; then one entry", () => {
    const s = begun();
    s.mark(5);
    s.append(B1, filler(600_000), after());
    seam.ledger = () => "busy";
    for (let k = 1; k <= 10; k++) {
      expect(s.query(6 + k)).toMatchObject({ usable: true, presence: "persisted", ledgerIngest: "lock-busy" });
      expect(s.marks()).toEqual([]); // BETWEEN
      expect(s.cursor()!.tries).toBe(k);
      expect(s.ledger()).toEqual([]);
    }
    seam.ledger = null;
    s.prompt(17);
    expect(s.ledger()).toHaveLength(1);
    expect(s.cursor()).toMatchObject({ tries: 0, offset: s.size() });
  });

  it("20: while the ledger is busy the imperative notice is claimed and delivered", () => {
    const s = begun();
    s.append(B1, filler(600_000), assistantRecord({ ts: at(6), read: 410_000 }));
    seam.ledger = () => "busy";
    const r = s.prompt(7);
    expect(r.output).not.toBeNull();
    expect(r.boundaries!.status).toBe("lock-busy");
    expect(s.intel().lastSample).not.toBeNull();
    expect(s.prompt(7.1).output).toBeNull(); // claimed: not said twice
  });

  it("21: a compaction that never writes a boundary: refused at 299 s, an assumed reset at 301 s, never an entry", () => {
    const s = begun();
    s.mark(2);
    s.append(after(3));
    expect(s.query(2 + 299 / 60).usable).toBe(false); // BETWEEN
    expect(s.query(2 + 301 / 60).usable).toBe(true);
    expect(s.intel().epoch.kind).toBe("assumed");
    expect(s.ledger()).toEqual([]);
  });

  it("22: a caller whose process is not proven offers nothing and counts nothing; the next one records it with its era", () => {
    const s = begun();
    s.append(B1, filler(600_000), after());
    const cursor = s.cursor();
    delete process.env.CLAUDE_PID;
    processEra.reset();
    s.hook(7);
    expect(s.ledger()).toEqual([]); // BETWEEN
    expect(s.cursor()).toEqual(cursor);
    process.env.CLAUDE_PID = String(process.pid);
    processEra.reset();
    provenProcess();
    s.prompt(8);
    expect(s.ledger()).toMatchObject([{ timestamp: at(5), era: s.era }]);
  });

  it("23: a newer mark still open: the sample is refused, the proven boundary is recorded", () => {
    const s = begun();
    s.append(B1, filler(600_000), after());
    s.mark(7);
    expect(s.query(8)).toMatchObject({ usable: false, ledgerIngest: "written" });
    expect(s.marks()).toHaveLength(1);
    expect(times(s)).toEqual([at(5)]);
  });

  it("23: more marks than are listed: nothing is offered and nothing is counted", () => {
    const s = begun();
    for (let k = 0; k < 33; k++) s.mark(4 + k / 100);
    s.append(B1, filler(600_000), after());
    const cursor = s.cursor();
    expect(s.query(8).boundaries!.status).toBe("marks not listed");
    expect(s.ledger()).toEqual([]);
    expect(s.cursor()).toEqual(cursor);
  });

  it("24: two compactions 40 seconds apart: one call, two entries, the record at the newer one", () => {
    const s = begun();
    s.append(B1, filler(300_000), boundaryRecord({ ts: at(5 + 40 / 60), pre: 416_000 }), filler(600_000), after(7));
    expect(s.prompt(8).boundaries).toMatchObject({ status: "written", written: 2 });
    expect(times(s)).toEqual([at(5), at(5 + 40 / 60)]);
    expect(s.intel().lastBoundaryAt).toBe(at(5 + 40 / 60));
  });

  it.each([["ends", "session ended"], ["belongs to another process", "another process's record"]])("25: the record %s while the caller waits for its lock: nothing is offered", (form, status) => {
    const s = begun();
    s.append(B1, filler(600_000), after());
    const cursor = s.cursor();
    let done = false;
    seam.record = () => {
      // Before the reconciliation's own write: the cursor has been read already.
      if (done || seam.recordCalls < 1) return;
      done = true;
      applyPresenceEnrichment(s.root, SID, LIFECYCLE_LOCK_BUDGET_MS, "t", (b) => form === "ends" ? { ...b, endedAt: at(7) } : { ...b, sessionIntel: { ...b.sessionIntel!, era: "9:9" } });
    };
    const r = s.query(8);
    expect(r.boundaries!.status).toBe(status);
    expect(s.ledger()).toEqual([]);
    expect(s.cursor()).toEqual(cursor);
  });

  it.each([
    ["a query, the cursor at the last look's end", 1, false],
    ["a query, no cursor yet", 1, true],
    ["the hook, no cursor yet", 2, true],
  ])("25: a real SessionEnd while %s waits for the lock: nothing of the session comes back", (who, write, bare) => {
    const s = begun();
    if (bare) s.edit((i) => ({ ...i, boundaryCursor: null }));
    s.mark(4);
    s.append(B1, filler(1000), after());
    const file = join(s.root, ".story", "telemetry", "presence", `${presenceFileBase(SID)}.json`);
    /** A write of the same content is another file. */
    const record = () => ({ ...readPresenceRecord(s.root, SID)!, file: statSync(file).ino });
    let ended: ReturnType<typeof record> | null = null;
    beforeWrite(write, () => {
      runPresenceHook({ hook_event_name: "SessionEnd", session_id: SID, cwd: s.root, reason: "exit" }, new Date(ms(7)));
      ended = record();
      expect(s.marks()).toHaveLength(1);
    });
    const r = who.startsWith("the hook") ? s.hook(8) : s.query(8);
    expect(r.boundaries).toMatchObject({ status: "session ended", cursor: null });
    expect(ended).toMatchObject({ endedAt: at(7), sessionIntel: null });
    expect(record()).toEqual(ended);
    expect(s.marks()).toHaveLength(1);
    expect(s.ledger()).toEqual([]);
  });

  it("36: another caller moves the cursor between a sample and its write: the sample is accepted, the cursor stays the other's", () => {
    const s = begun();
    const rev = s.intel().revision;
    s.append(filler(600_000), after());
    const seenTo = s.size();
    let theirs: SessionIntelBoundaryCursor | null = null;
    beforeWrite(2, () => {
      s.append(filler(1000));
      s.hook(6.9);
      theirs = s.cursor();
    });
    expect(s.query(7)).toMatchObject({ usable: true, presence: "persisted" });
    expect(theirs).toMatchObject({ offset: s.size() });
    expect(s.size()).toBeGreaterThan(seenTo);
    expect(s.cursor()).toEqual(theirs);
    expect(s.intel().lastSample).toMatchObject({ sampledAt: at(7), observation: { consumedOffset: seenTo } });
    expect(s.intel().revision).toBe(rev);
  });

  it.each([["the handover first", true], ["the query first", false]])("37: %s, then every caller twice: one entry", (_name, stampFirst) => {
    const s = session([assistantRecord({ ts: at(0), model: "claude-a-1", read: 9 })]).bind();
    s.hook(1);
    s.append(B1, filler(600_000), after());
    if (stampFirst) s.stamp(7); else s.query(7);
    for (const m of [8, 9]) { s.hook(m); s.query(m + 0.1); s.stop(m + 0.2); s.stamp(m + 0.3); }
    expect(s.ledger()).toMatchObject([{ timestamp: at(5), model: "claude-a-1", era: s.era }]);
    expect(s.ledger()).toHaveLength(1);
  });
});

describe("giving up", () => {
  it("27: twenty failed attempts give up the first boundary alone, by name; the next one is still recorded", () => {
    const s = begun();
    const before = s.size();
    s.append(B1, filler(600_000), B2, filler(600_000), after());
    blockLedger(s);
    for (let k = 1; k <= 19; k++) expect(s.prompt(7 + k / 10).boundaries).toMatchObject({ status: "failed", attempt: k, givenUp: null });
    expect(s.cursor()).toMatchObject({ offset: before, tries: 19 }); // BETWEEN
    const r = s.query(9.5);
    expect(r.boundaries).toMatchObject({ status: "failed", attempt: 20, givenUp: { timestamp: at(5), reason: "failed" } });
    expect(formatOf(r)).toContain(`the compaction of ${at(5)} is given up after 20 attempts`);
    expect(s.cursor()).toMatchObject({ offset: before + Buffer.byteLength(B1) + 1, tries: 0 });
    freeLedger(s);
    s.prompt(10);
    expect(times(s)).toEqual([at(6)]);
  });

  it("27: the twentieth attempt with a good ledger writes, and gives nothing up", () => {
    const s = begun();
    s.append(B1, filler(600_000), after());
    seam.ledger = () => "busy";
    for (let k = 1; k <= 19; k++) s.prompt(7 + k / 10);
    seam.ledger = null;
    expect(s.prompt(9.5).boundaries).toMatchObject({ status: "written", attempt: 20, givenUp: null });
    expect(times(s)).toEqual([at(5)]);
    expect(s.cursor()).toMatchObject({ offset: s.size(), tries: 0 });
  });

  it("27: the twentieth attempt writes the ledger and finds the record busy: the next caller changes nothing", () => {
    const s = begun();
    const behind = s.size() + Buffer.byteLength(B1) + 1;
    s.append(B1, filler(600_000), B2, filler(600_000), after());
    s.edit((i) => ({ ...i, boundaryCursor: { ...i.boundaryCursor!, tries: 19 } }));
    seam.ledger = () => { seam.record = () => "busy"; };
    const r = s.prompt(8).boundaries!;
    expect(r).toMatchObject({ status: "written", attempt: 20, cursor: "not written" });
    expect(describeBoundaryReport(r)).toContain("the cursor could not be moved, so the next call reads what stands behind the first compaction again");
    expect(times(s)).toEqual([at(5), at(6)]); // BETWEEN
    expect(s.cursor()).toMatchObject({ offset: behind, tries: 0 });
    Object.assign(seam, { record: null, ledger: null });
    const bytes = s.ledgerBytes();
    expect(s.prompt(9).boundaries!.status).toBe("unchanged");
    expect(s.ledgerBytes()).toBe(bytes);
    expect(s.cursor()).toMatchObject({ offset: s.size(), tries: 0 });
  });

  it("27: the second write of the twentieth attempt throws: the ledger's outcome stands and nothing is given up", () => {
    const s = begun();
    s.append(B1, filler(600_000), B2, filler(600_000), after());
    s.edit((i) => ({ ...i, boundaryCursor: { ...i.boundaryCursor!, tries: 19 } }));
    seam.ledger = () => { seam.record = () => { throw new Error("no record"); }; };
    expect(s.prompt(8).boundaries).toMatchObject({ status: "written", written: 2, attempt: 20, givenUp: null, cursor: "not written" });
    expect(times(s)).toEqual([at(5), at(6)]);
  });

  it("27: another caller begins with the next boundary inside the twentieth attempt: its count stays", () => {
    const s = begun();
    s.append(B1, filler(600_000), B2, filler(600_000), after());
    s.edit((i) => ({ ...i, boundaryCursor: { ...i.boundaryCursor!, tries: 19 } }));
    let nested = false;
    seam.ledger = () => {
      if (!nested) { nested = true; s.prompt(8.1); }
      return "busy";
    };
    expect(s.prompt(8).boundaries).toMatchObject({ attempt: 20, givenUp: { timestamp: at(5), reason: "lock-busy" } });
    expect(s.cursor()!.tries).toBe(1);
    seam.ledger = null;
    s.prompt(9);
    expect(times(s)).toEqual([at(6)]);
  });
});

describe("a long way behind", () => {
  it("28: 9 MiB behind the cursor: the first call records the first boundary, the record is at the newest already", () => {
    const s = begun();
    s.append(B1, filler(8 * MIB), B2, filler(MIB), after());
    const r = s.prompt(7).boundaries!;
    expect(times(s)).toEqual([at(5)]); // BETWEEN
    expect(s.intel().lastBoundaryAt).toBe(at(6));
    expect(r.leftBytes).toBeGreaterThan(5 * MIB);
    s.prompt(8);
    s.prompt(9);
    expect(times(s)).toEqual([at(5), at(6)]);
    expect(s.cursor()!.offset).toBe(s.size());
  });

  /** B2 stands in the tail, more than a piece behind the cursor; `B1` in the piece itself, when there is one. */
  const farTail = (s: Session, inPiece: string[]): number => {
    s.append(...inPiece, filler(5 * MIB));
    const from = s.size();
    s.append(B2, after(6.5));
    return from;
  };
  const gone: Array<[string, (s: Session, from: number) => void]> = [
    ["cut off", (s, from) => truncateSync(s.transcript, from)],
    ["overwritten", (s, from) => writeFileSync(s.transcript, Buffer.concat([readFileSync(s.transcript).subarray(0, from), Buffer.from("y".repeat(s.size() - from))]))],
  ];
  it.each(gone)("28: the tail's boundary is %s between the first write and the step: the piece's one is recorded, the tail's is not", (_how, change) => {
    const s = begun();
    const from = farTail(s, [B1]);
    let between: SessionIntelPresence | null = null;
    beforeWrite(2, () => { between = s.intel(); change(s, from); });
    expect(s.query(7).boundaries).toMatchObject({ status: "written", written: 1, attempt: 1, cursor: "settled" });
    expect(between).toMatchObject({ lastBoundaryAt: at(6) }); // BETWEEN: it was in the file at the first write
    expect(times(s)).toEqual([at(5)]);
    seam.record = null;
    s.append("", after(7));
    s.query(8);
    expect(s.cursor()!.offset).toBe(s.size());
    expect(times(s)).toEqual([at(5)]);
  });

  it.each(gone)("28: the tail's boundary is %s, and the piece has none: there is nothing to offer, and no ledger is made", (_how, change) => {
    const s = begun();
    const from = farTail(s, []);
    seam.ledgerWaits = [];
    beforeWrite(2, () => change(s, from));
    expect(s.query(7).boundaries).toMatchObject({ status: "none", written: 0, attempt: 0, cursor: null });
    expect(seam.ledgerWaits).toEqual([]);
    expect(s.ledgerBytes()).toBeNull();
  });

  it("28: the tail's boundary is still there: it is offered at once, although the piece ends before it", () => {
    const s = begun();
    farTail(s, []);
    expect(s.query(7).boundaries).toMatchObject({ status: "written", attempt: 0, cursor: null });
    expect(times(s)).toEqual([at(6)]);
  });

  it("28: a boundary in the first piece and none in the last 4 MiB: the record follows the first", () => {
    const s = begun();
    s.append(B1, filler(9 * MIB), after());
    s.prompt(7);
    expect(s.intel().lastBoundaryAt).toBe(at(5));
  });

  it("28: a second boundary in the part not read yet: the record goes to it when a call reaches it, and never back", () => {
    const s = begun();
    s.append(B1, filler(5 * MIB), B2, filler(6 * MIB), after());
    s.prompt(7);
    expect(s.intel().lastBoundaryAt).toBe(at(5));
    s.prompt(8);
    expect(s.intel().lastBoundaryAt).toBe(at(6));
    for (const m of [9, 10]) { s.prompt(m); expect(s.intel().lastBoundaryAt).toBe(at(6)); }
    expect(times(s)).toEqual([at(5), at(6)]);
  });

  it("29: the ledger fails while the file grows by 5 MiB with a second boundary in it: the record goes to that one all the same", () => {
    const s = begun();
    s.append(B1, filler(600_000), after(5.5));
    blockLedger(s);
    s.prompt(5.6);
    s.append(filler(4 * MIB), B2, filler(MIB), after(6.5));
    s.prompt(7);
    expect(s.intel().lastBoundaryAt).toBe(at(6));
    expect(s.cursor()!.tries).toBe(2);
  });

  it("31: a line longer than a piece is passed over; the model in front of it is not kept", () => {
    const s = session([assistantRecord({ ts: at(1), model: "claude-a-1", read: 9 })]).bind();
    s.hook(2);
    const from = s.size();
    expect(s.cursor()!.model).toBe("claude-a-1");
    s.append(JSON.stringify({ type: "attachment", text: "x".repeat(5 * MIB) }), B1, filler(600_000));
    const r = s.prompt(7).boundaries!;
    expect(r.passedOverBytes).toBe(4 * MIB);
    expect(s.cursor()).toMatchObject({ offset: from + 4 * MIB, insideLine: true, model: null }); // BETWEEN
    s.prompt(8);
    expect(times(s)).toEqual([at(5)]);
    expect(s.ledger()[0]).not.toHaveProperty("model");
  });

  it("31: an unfinished line moves nothing until it is longer than a piece; completed, the boundary behind it is found", () => {
    const s = begun();
    const cursor = s.cursor();
    appendFileSync(s.transcript, `{"type":"attachment","text":"${"x".repeat(3 * MIB)}`);
    for (const m of [2, 3]) { s.prompt(m); expect(s.cursor()).toEqual(cursor); }
    appendFileSync(s.transcript, "x".repeat(2 * MIB));
    s.prompt(4);
    expect(s.cursor()).toMatchObject({ offset: cursor!.offset + 4 * MIB, insideLine: true });
    appendFileSync(s.transcript, `"}\n${B1}\n`);
    s.prompt(6);
    expect(times(s)).toEqual([at(5)]);
  });

  it("31: the rest of a long line is never read as a record of its own", () => {
    const s = begun();
    const head = `{"type":"attachment","text":"`;
    appendFileSync(s.transcript, head + "x".repeat(4 * MIB - head.length) + B1 + "\n" + filler(600_000));
    s.prompt(6);
    expect(s.cursor()!.insideLine).toBe(true);
    s.prompt(7);
    expect(s.ledger()).toEqual([]);
    expect(s.cursor()).toMatchObject({ insideLine: false, offset: s.size() });
  });

  it("31: distances are counted in bytes, and half a boundary line is taken when it is whole", () => {
    const s = begun();
    s.append(B1, filler(600_000, "\u00e9"));
    const text = readFileSync(s.transcript);
    expect(s.prompt(7).boundaries!.newestDistance).toBe(text.length - text.indexOf(B1));
    const end = s.size();
    appendFileSync(s.transcript, B2.slice(0, 100));
    expect(s.prompt(8).boundaries!.status).toBe("none"); // BETWEEN
    expect(s.cursor()!.offset).toBe(end);
    appendFileSync(s.transcript, `${B2.slice(100)}\n`);
    s.prompt(9);
    s.prompt(10);
    expect(times(s)).toEqual([at(5), at(6)]);
  });

  it("32: inside the last 512 KiB but in front of the last 400 lines", () => {
    const s = begun();
    s.append(B1, ...Array.from({ length: 600 }, () => userRecord({ ts: at(6), text: "x" })));
    expect(s.prompt(7).boundaries!.newestDistance).toBeLessThan(512 * 1024);
    expect(times(s)).toEqual([at(5)]);
  });
});

describe("30: a cursor that cannot be used", () => {
  const forms: Array<[string, RegExp, (s: Session) => void]> = [
    ["the field dropped by an older build", /none yet/, (s) => s.edit((i) => ({ ...i, boundaryCursor: null }))],
    ["another inode with the same bytes", /another file/, (s) => { copyFileSync(s.transcript, `${s.transcript}.n`); renameSync(`${s.transcript}.n`, s.transcript); }],
    ["a shorter file", /shorter/, (s) => truncateSync(s.transcript, s.size() - 10)],
    ["other bytes in front of the offset", /others now/, (s) => { const t = readFileSync(s.transcript); t.fill(0x79, t.length - 30, t.length - 1); writeFileSync(s.transcript, t); }],
  ];
  it.each(forms)("%s: the reason is said, and there is no second entry", (_name, reason, change) => {
    const s = begun();
    s.append(B1, filler(600_000), after());
    s.prompt(7);
    const bytes = s.ledgerBytes();
    change(s);
    expect(s.query(8).boundaries!.restarted).toMatch(reason);
    expect(s.ledgerBytes()).toBe(bytes);
    expect(s.cursor()).toMatchObject({ tries: 0 });
  });

  it("the last 4 MiB begin exactly with the boundary's record: it is found", () => {
    const s = session().bind();
    s.append(filler(100_000), B1, filler(4 * MIB - Buffer.byteLength(B1) - 1));
    s.hook(7);
    expect(times(s)).toEqual([at(5)]);
  });

  it("the last 4 MiB begin inside a line whose rest reads like a boundary: it is none", () => {
    const s = session().bind();
    s.append(filler(100_000), `{"type":"attachment","text":"${B1}`, filler(4 * MIB - Buffer.byteLength(B1) - 1));
    expect(s.hook(7).boundaries).toMatchObject({ status: "none", readBytes: 4 * MIB, passedOverBytes: 0 });
    expect(s.ledger()).toEqual([]);
  });

  it("a stored cursor inside a line at the very start of the file is none: the first record is read", () => {
    const s = session([B1, after()]).bind();
    const st = statSync(s.transcript);
    s.edit((i) => ({ ...i, boundaryCursor: { offset: 0, sha256: createHash("sha256").digest("hex"), incarnation: `${st.dev}:${st.ino}`, insideLine: true, model: null, tries: 0 } }));
    expect(s.hook(7).boundaries).toMatchObject({ status: "written", restarted: "there is none yet" });
    expect(times(s)).toEqual([at(5)]);
  });

  it("the old model is not carried into another file", () => {
    const s = session([assistantRecord({ ts: at(1), model: "claude-a-1", read: 9 })]).bind();
    s.hook(2);
    s.append(filler(4 * MIB), B1, filler(MIB));
    copyFileSync(s.transcript, `${s.transcript}.n`);
    renameSync(`${s.transcript}.n`, s.transcript);
    expect(s.prompt(7).boundaries!.restarted).toMatch(/another file/);
    expect(times(s)).toEqual([at(5)]);
    expect(s.ledger()[0]).not.toHaveProperty("model");
  });

  it("the start of the stretch is stored: a boundary found without a cursor survives a busy ledger and 4 MiB more", () => {
    const s = session().bind();
    s.append(B1, filler(3 * MIB), after());
    seam.ledger = () => "busy";
    s.prompt(7);
    seam.ledger = null;
    s.append(filler(4 * MIB));
    s.prompt(8);
    expect(times(s)).toEqual([at(5)]);
  });
});

describe("who may use the ledger", () => {
  it("5: a subagent's compaction leaves record and ledger as they are", () => {
    const s = begun();
    s.append(B1, filler(600_000));
    const record = JSON.stringify(readPresenceRecord(s.root, SID));
    expect(s.hook(6, { subagent: { agentId: "a1" } })).toMatchObject({ status: "skipped", boundaries: null });
    expect(JSON.stringify(readPresenceRecord(s.root, SID))).toBe(record);
    expect(s.ledger()).toEqual([]);
  });

  it("6: a process without an identity: the record is reconciled as before, nothing is recorded, and the outcome says why", () => {
    const s = session();
    delete process.env.CLAUDE_PID;
    s.append(B1, after());
    expect(s.hook(7).boundaries).toMatchObject({ status: "process not proven", cursor: null });
    expect(s.intel()).toMatchObject({ lastBoundaryAt: at(5), boundaryCursor: null });
    expect(s.ledger()).toEqual([]);
  });

  it.each([[17, "1,000 seconds", 5 + 1000 / 60], [18, "three hours", 185]])("%i: no mark, the hook before the boundary, and %s until the next caller: one entry, epoch observed", (_n, _t, m) => {
    const s = session().bind();
    s.hook(4);
    expect(s.ledger()).toEqual([]); // BETWEEN
    expect(s.cursor()!.offset).toBe(s.size());
    s.append(B1, filler(MIB), assistantRecord({ ts: at(m - 0.1), read: 50_000 }));
    s.prompt(m);
    expect(times(s)).toEqual([at(5)]);
    expect(s.intel().epoch).toEqual({ kind: "observed", at: at(5) });
  });
});

describe("who may use the ledger, further", () => {
  it("a full read that went over its size records nothing and moves nothing; the next caller does both", () => {
    const s = begun();
    s.append(B1, filler(600_000), after());
    const cursor = s.cursor();
    expect(s.query(7, { full: true, fullBudgetBytes: 300_000 }).boundaries!.status).toBe("partial scan");
    expect(s.cursor()).toEqual(cursor);
    expect(s.ledger()).toEqual([]);
    s.query(8);
    expect(times(s)).toEqual([at(5)]);
  });
});

describe("19: a new process on an old transcript", () => {
  /** The process before this one: same record, another era, nothing in the era store about this process. */
  function resumed(lines?: readonly string[]): Session {
    const s = session(lines);
    s.edit((i) => ({ ...i, era: "1:2", captureKind: "startup", autoCompactWindowAtStart: 450_000, capturedAt: at(-30) }));
    return s;
  }

  it("a: gone without a SessionEnd: the open boundary is recorded without an era, with its model, and counts for no forecast", () => {
    const s = session([assistantRecord({ ts: at(1), model: "claude-a-1", read: 9 })]).bind();
    s.hook(2);
    const cursor = s.cursor();
    s.edit((i) => ({ ...i, era: "1:2" })); // the process that wrote the cursor is another one now
    rmSync(join(s.root, ".story", "telemetry", ERA_STORE_SUBDIR), { recursive: true });
    s.mark(5);
    s.append(B1, filler(5 * MIB), assistantRecord({ ts: at(6), model: "claude-a-1", read: 50_000 }));
    s.hook(8, { source: "resume" });
    expect(s.cursor()).toEqual(cursor); // BETWEEN
    expect(s.intel().era).not.toBe("1:2");
    const r = s.query(9);
    expect(s.ledger()).toMatchObject([{ timestamp: at(5), era: null, model: "claude-a-1", preTokens: 417_000 }]);
    expect(r).toMatchObject({ usable: true, presence: "persisted" });
    expect(s.marks()).toEqual([]);
    expect(s.intel().epoch.kind).toBe("observed");
    expect(["measured-session", "measured-project"]).not.toContain(s.query(10).pressure?.ceiling.source);
  });

  it("the entry written before the process ended keeps its era", () => {
    const s = begun();
    s.append(B1, filler(600_000), after());
    seam.ledger = () => { seam.record = () => "busy"; };
    s.prompt(7);
    expect(s.ledger()).toMatchObject([{ era: s.era }]);
    expect(s.cursor()!.tries).toBe(1); // BETWEEN: the entry is there, the cursor still stands in front of it
    Object.assign(seam, { record: null, ledger: null });
    // The process that did this is another one now.
    const file = join(ledgerDir(s), LEDGER_FILE);
    writeFileSync(file, readFileSync(file, "utf-8").replaceAll(s.era, "1:2"));
    s.edit((i) => ({ ...i, era: "1:2" }));
    rmSync(join(s.root, ".story", "telemetry", ERA_STORE_SUBDIR), { recursive: true });
    s.hook(8, { source: "resume" });
    expect(s.query(9).boundaries).toMatchObject({ status: "unchanged", attempt: 2, cursor: "settled" });
    expect(s.ledger()).toMatchObject([{ timestamp: at(5), era: "1:2" }]);
  });

  it.each([["in the stretch", true], ["in front of it", false]])("b: a real SessionEnd, then a resume, the assistant record %s", (_name, inside) => {
    const s = resumed([assistantRecord({ ts: at(1), model: "claude-a-1", read: 9 })]);
    if (!inside) s.append(filler(5 * MIB));
    s.append(...(inside ? [] : [filler(100)]), B1, filler(600_000));
    runPresenceHook({ hook_event_name: "SessionEnd", session_id: SID, cwd: s.root, reason: "exit" }, new Date(ms(6)));
    expect(readPresenceRecord(s.root, SID)!.sessionIntel).toBeNull(); // BETWEEN
    runPresenceHook({ hook_event_name: "SessionStart", session_id: SID, cwd: s.root, source: "resume" }, new Date(ms(7)));
    s.hook(7, { source: "resume" });
    expect(s.cursor()).toBeNull();
    s.query(8);
    expect(times(s)).toEqual([at(5)]);
    expect(s.ledger()[0]!.model).toBe(inside ? "claude-a-1" : undefined);
  });

  it("b: further back than 4 MiB it is not found, and the outcome says how far it looked", () => {
    const s = resumed();
    s.append(B1, filler(5 * MIB));
    runPresenceHook({ hook_event_name: "SessionEnd", session_id: SID, cwd: s.root, reason: "exit" }, new Date(ms(6)));
    runPresenceHook({ hook_event_name: "SessionStart", session_id: SID, cwd: s.root, source: "resume" }, new Date(ms(7)));
    s.hook(7, { source: "resume" });
    expect(formatOf(s.query(8))).toContain("nothing further back than 4,194,304 bytes is seen");
    expect(s.ledger()).toEqual([]);
  });
});

describe("the transcript is rewritten in place during the call", () => {
  /** Everything from `keep` on is another text now, in the same file. */
  function rewrite(s: Session, keep: number, ...parts: string[]): void {
    truncateSync(s.transcript, keep);
    s.append(...parts);
  }
  /** Once, behind the first read that `which` names. */
  function behindRead(which: (position: number, length: number) => boolean, fn: () => void): void {
    seam.read = (position, length) => {
      if (!which(position, length)) return;
      seam.read = null;
      fn();
    };
  }

  it.each([
    ["behind the tail's read", false, {}],
    ["inside the tail's read", true, {}],
    ["inside a full read", true, { full: true }],
  ])("%s: the boundary that is gone resets nothing and is recorded nowhere", (_name, inside, more) => {
    const s = begun();
    const from = s.size();
    const before = s.intel();
    s.append(B1, after());
    const change = () => rewrite(s, from, filler(20_000), after(7));
    if (inside) behindRead((position, length) => position === 0 && length === s.size(), change);
    else seam.tailDone = () => { seam.tailDone = null; change(); };
    expect(s.query(8, more).boundaries).toMatchObject({ status: "none", cursor: null });
    expect(s.size()).toBeGreaterThan(from + 20_000);
    expect(s.ledger()).toEqual([]);
    expect(s.intel()).toMatchObject({ lastBoundaryAt: null, epoch: before.epoch, boundaryCursor: { offset: s.size(), tries: 0 } });
  });

  it("behind the look back at the last 4 MiB: a boundary that only it saw resets nothing", () => {
    const s = begun();
    s.append(filler(5 * MIB));
    const behind = s.size();
    s.append(B2, filler(600_000), after());
    beforeWrite(1, () => rewrite(s, behind, filler(700_000), after(7)));
    expect(s.query(8).boundaries).toMatchObject({ status: "none", readBytes: 4 * MIB });
    expect(s.intel().lastBoundaryAt).toBeNull();
  });

  // What the scan parsed is gone; what stands in its place has a boundary the scan never saw.
  it.each([["behind the stretch's first byte", false], ["in front of the stretch, with the end as it was", true]])("inside the forward read, %s: the look is void and the next caller finds the new boundary", (_name, front) => {
    const s = begun();
    const from = s.size();
    const cursor = s.cursor();
    s.append(filler(600_000), after());
    const size = s.size();
    behindRead((position, length) => position > 0 && length >= size - from && length < size - from + 100, () => {
      if (!front) return rewrite(s, from, B2, filler(700_000), after(7));
      const text = readFileSync(s.transcript);
      writeFileSync(s.transcript, Buffer.concat([Buffer.from(`${B2}\n`), Buffer.from(filler(size - 500 - Buffer.byteLength(B2) - 1)), text.subarray(size - 500)]));
    });
    expect(s.query(8).boundaries).toMatchObject({ status: "transcript not read" });
    expect(seam.read).toBeNull();
    expect(s.cursor()).toEqual(cursor); // BETWEEN
    s.query(9);
    expect(times(s)).toEqual([at(6)]);
  });

  it("between the check of the cursor and the read from it: the look is void and the next caller begins anew", () => {
    const s = begun();
    const from = s.size();
    const cursor = s.cursor();
    s.append(filler(600_000), after());
    behindRead((position, length) => position === from - 64 && length === 64, () => rewrite(s, 0, B2, filler(700_000 + from), after(7)));
    expect(s.query(8).boundaries).toMatchObject({ status: "transcript not read" });
    expect(s.cursor()).toEqual(cursor); // BETWEEN
    expect(s.query(9).boundaries!.restarted).toMatch(/others now/);
    expect(times(s)).toEqual([at(6)]);
  });
});

describe("the count of compactions the ledger does not hold yet", () => {
  it("one written between the reconciliation and the second scan is counted with the one before it", () => {
    const s = begun();
    s.append(B1, after(5.5));
    seam.tailCalls = 0;
    seam.tail = (call) => { if (call === 2) s.append(B2, after(6.5)); };
    expect(s.query(7).unrecordedBoundaries).toBe(2);
  });

  it("one in front of the tail is counted also when the record could not be written", () => {
    const s = begun();
    s.append(B1, filler(600_000), after());
    beforeWrite(1, () => "busy");
    expect(s.query(7)).toMatchObject({ unrecordedBoundaries: 1, boundaries: { status: "not reconciled" } });
  });

  it("two whose times are one instant in two spellings are two, as in the ledger", () => {
    const s = begun();
    const [long, short] = [at(5), at(5).replace(".000Z", "Z")];
    s.append(boundaryRecord({ ts: long, pre: 417_000 }), boundaryRecord({ ts: short, pre: 416_000 }), after());
    seam.ledger = () => "busy";
    expect(s.query(7).unrecordedBoundaries).toBe(2);
    seam.ledger = null;
    ingestBoundaries(s.root, [{ sessionId: SID, era: null, captureKind: null, timestamp: long, trigger: "auto", preTokens: 417_000, postTokens: 1, autoCompactWindowAtStart: null }], 20);
    expect(times(s)).toEqual([long]); // BETWEEN
    expect(s.query(8).unrecordedBoundaries).toBe(1);
    expect([...times(s)].sort()).toEqual([long, short].sort());
    expect(s.query(9).unrecordedBoundaries).toBe(0);
  });

  it("one that is no longer in the file is not counted", () => {
    const s = begun();
    const from = s.size();
    s.append(B1, filler(600_000), after());
    beforeWrite(1, () => { truncateSync(s.transcript, from); s.append(after()); });
    expect(s.query(7).unrecordedBoundaries).toBe(0);
  });
});

describe("33: several callers at once", () => {
  /** What another caller leaves in the record between this one's look and its write. */
  const replace = (s: Session, change: (c: SessionIntelBoundaryCursor) => SessionIntelBoundaryCursor) =>
    s.edit((i) => ({ ...i, boundaryCursor: change(i.boundaryCursor!) }));

  it.each([
    ["a: a smaller offset, one attempt counted", (c: SessionIntelBoundaryCursor) => ({ ...c, tries: 1 })],
    ["b: the same offset with another hash", (c: SessionIntelBoundaryCursor) => ({ ...c, sha256: "ab".repeat(32) })],
    ["b: the same place with another count", (c: SessionIntelBoundaryCursor) => ({ ...c, tries: 3 })],
  ])("%s: the late caller says moved, offers nothing and leaves the other's value", (_name, change) => {
    const s = begun();
    s.append(B1, filler(600_000), after());
    let other: SessionIntelBoundaryCursor | null = null;
    beforeWrite(1, () => { replace(s, change); other = s.cursor(); });
    expect(s.query(7).boundaries!.status).toBe("moved by another caller");
    expect(other).not.toBeNull();
    expect(s.cursor()).toEqual(other); // BETWEEN
    expect(s.ledger()).toEqual([]);
    seam.record = null;
    s.query(8);
    expect(times(s)).toEqual([at(5)]);
  });

  it("a: the late caller's own tail still resets the record, and is offered nowhere", () => {
    const s = begun();
    s.append(B1, after());
    beforeWrite(1, () => replace(s, (c) => ({ ...c, tries: 1 })));
    expect(s.query(7).boundaries!.status).toBe("moved by another caller");
    expect(s.intel().lastBoundaryAt).toBe(at(5));
    expect(s.ledger()).toEqual([]);
  });

  it("a: a caller that looked from far ahead does not win over a smaller offset", () => {
    const s = begun();
    const early = s.cursor()!;
    s.append(filler(MIB));
    s.query(4);
    s.append(B1, filler(600_000), after());
    beforeWrite(1, () => replace(s, () => early));
    expect(s.query(7).boundaries!.status).toBe("moved by another caller");
    expect(s.cursor()).toEqual(early);
    expect(s.ledger()).toEqual([]);
  });

  it("c: the cursor is replaced between the ledger's write and the second write: the entry stands, and so does the other's count", () => {
    const s = begun();
    s.append(B1, filler(600_000), after());
    let entries = -1;
    seam.ledger = () => {
      beforeWrite(1, () => {
        entries = s.ledger().length;
        replace(s, (c) => ({ ...c, tries: 7 }));
      });
    };
    const r = s.query(7);
    expect(entries).toBe(1); // BETWEEN
    expect(r.boundaries).toMatchObject({ status: "written", cursor: "moved" });
    expect(formatOf(r)).toContain("moved by another caller");
    expect(times(s)).toEqual([at(5)]);
    expect(s.cursor()!.tries).toBe(7);
  });

  it("d: five callers look before one of them writes: one attempt, one with open work, four say moved", () => {
    const s = begun();
    s.append(B1, filler(600_000), after());
    const inner: string[] = [];
    let depth = 0;
    let triesAtStep = -1;
    seam.ledger = () => { triesAtStep = s.cursor()!.tries; };
    seam.record = () => {
      if (depth >= 4) return;
      depth++;
      inner.push(s.query(7).boundaries!.status);
    };
    inner.push(s.query(7).boundaries!.status);
    expect(inner.filter((x) => x === "written")).toHaveLength(1);
    expect(inner.filter((x) => x === "moved by another caller")).toHaveLength(4);
    expect(triesAtStep).toBe(1); // BETWEEN
    expect(times(s)).toEqual([at(5)]);
    expect(s.cursor()).toMatchObject({ offset: s.size(), tries: 0 });
  });

  it("d: twenty callers, each between the other's two writes: the entry is in the ledger and nothing is given up", () => {
    const s = begun();
    s.append(B1, filler(600_000), after());
    const reports: Array<ReturnType<Session["prompt"]>["boundaries"]> = [];
    let depth = 1;
    seam.ledger = () => {
      if (depth < 20) { depth++; reports.push(s.prompt(7 + depth / 100).boundaries); }
    };
    reports.push(s.prompt(7).boundaries);
    expect(reports.map((r) => r!.attempt).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, k) => k + 1));
    expect(reports.every((r) => r!.givenUp === null)).toBe(true);
    expect(s.ledger()).toHaveLength(1);
    expect(s.cursor()).toMatchObject({ offset: s.size(), tries: 0 });
  });
});

describe("real processes", () => {
  type End = { readonly code: number | null; readonly signal: NodeJS.Signals | null };
  interface Worker { readonly ready: string; readonly done: Promise<End>; readonly child: ChildProcess }
  const started: Worker[] = [];
  afterEach(async () => {
    const all = started.splice(0);
    for (const w of all) w.child.kill("SIGKILL"); // one that has ended already takes no signal
    await Promise.all(all.map((w) => w.done));
  });

  function start(s: Session, name: string, m: number, kill = "", barrier = ""): Worker {
    const ready = join(s.base, `${name}.ready`);
    const worker = join(process.cwd(), "test", "core", "fixtures", "boundary-cursor-worker.ts");
    const child = spawn(process.execPath, ["--import", "tsx", worker, s.root, s.transcript, SID, String(ms(m)), kill, ready, barrier], { stdio: "ignore", env: { ...process.env, HOME: home } });
    const done = new Promise<End>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", () => resolve({ code: -1, signal: null }));
    });
    const w = { ready, done, child };
    started.push(w);
    return w;
  }

  /** Until every worker stands at the barrier. One that ends before that, or 30 seconds, is an error. */
  async function allReady(workers: readonly Worker[]): Promise<void> {
    let early: End | null = null;
    for (const w of workers) void w.done.then((end) => { early ??= end; });
    const until = Date.now() + 30_000;
    while (!workers.every((w) => existsSync(w.ready))) {
      if (early !== null) throw new Error(`a worker ended before it was ready: ${JSON.stringify(early)}`);
      if (Date.now() > until) throw new Error("a worker was not ready in time");
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  it("a worker that ends before it is ready is an error of the row, not a wait without an end", async () => {
    const s = begun();
    const barrier = join(s.base, "go");
    await expect(allReady([start(s, "p", 7, "", barrier), start(s, "q", 7, "before-ready", barrier)])).rejects.toThrow('ended before it was ready: {"code":1,"signal":null}');
  }, 60_000);

  /** A killed process leaves the lock it held; 30 seconds later anyone may take it. */
  function releaseDeadLocks(s: Session): void {
    const locks = readdirSync(join(s.root, ".story"), { recursive: true, encoding: "utf-8" }).filter((f) => f.endsWith(".lock"));
    expect(locks).toHaveLength(1);
    const then = new Date(Date.now() - 31_000);
    utimesSync(join(s.root, ".story", locks[0]!), then, then);
  }

  it.each([["before-first", 0, 0], ["after-first", 1, 0], ["after-ledger", 1, 1]])("26: killed %s: the next caller finishes the work", async (kill, tries, entries) => {
    const s = begun();
    const from = s.size();
    s.append(B1, filler(600_000), after());
    expect(await start(s, "k", 7, kill).done).toEqual({ code: null, signal: "SIGKILL" });
    expect(s.ledger()).toHaveLength(entries); // BETWEEN
    expect(s.cursor()).toMatchObject({ offset: from, tries });
    const bytes = s.ledgerBytes();
    releaseDeadLocks(s);
    // A caller that may not wait for the ledger's lock clears a dead one and leaves the work to the next.
    if (entries) expect(s.prompt(7.5).boundaries!.status).toBe("lock-busy");
    expect(s.prompt(8).boundaries!.status).toBe(entries ? "unchanged" : "written");
    if (entries) expect(s.ledgerBytes()).toBe(bytes);
    expect(s.ledger()).toHaveLength(1);
    expect(s.cursor()).toMatchObject({ offset: s.size(), tries: 0 });
  }, 60_000);

  it("33e: two processes released together: one entry, and the cursor where their reports say", async () => {
    const s = begun();
    const from = s.size();
    s.append(B1, filler(600_000), after());
    const barrier = join(s.base, "go");
    const both = [start(s, "p", 7, "", barrier), start(s, "q", 7, "", barrier)];
    await allReady(both);
    writeFileSync(barrier, "go");
    expect(await Promise.all(both.map((b) => b.done))).toEqual([{ code: 0, signal: null }, { code: 0, signal: null }]);
    const reports = both.map((b) => JSON.parse(readFileSync(`${b.ready}.out`, "utf-8")) as BoundaryReport);
    // BETWEEN: whoever finds a lock held, or the cursor moved, leaves the work to the one that holds it.
    expect(reports.filter((r) => r.status === "written"), JSON.stringify(reports)).toHaveLength(1);
    expect(times(s)).toEqual([at(5)]);
    expect(s.cursor()).toMatchObject(reports.some((r) => r.cursor === "settled")
      ? { offset: s.size(), tries: 0 }
      : { offset: from, tries: Math.max(...reports.map((r) => r.attempt)) });
    const bytes = s.ledgerBytes();
    s.prompt(8);
    expect(s.ledgerBytes()).toBe(bytes);
    expect(s.cursor()).toMatchObject({ offset: s.size(), tries: 0 });
  }, 60_000);
});

describe("35: a session in a worktree", () => {
  function inWorktree(): { s: Session; main: string } {
    const pair = makeWorktreePair("si-cursor-wt-");
    mkdirSync(join(pair.main, ".story"), { recursive: true });
    const s = session(undefined, undefined, pair.worktree).bind();
    open.push({ base: pair.base } as Session);
    s.query(1);
    s.append(B1, filler(600_000), after());
    resetLedgerRoutingCache();
    return { s, main: pair.main };
  }
  const own = (root: string) => existsSync(join(root, ".story", "telemetry", LEDGER_SUBDIR, LEDGER_FILE));

  it("time left: the entry goes to the main checkout", () => {
    const { s, main } = inWorktree();
    expect(s.prompt(7).boundaries!.status).toBe("written");
    expect([own(main), own(s.root)]).toEqual([true, false]);
  });

  it("time exceeded: deferred, no entry anywhere; the next caller writes to the main checkout", () => {
    const { s, main } = inWorktree();
    let t = 0;
    beforeWrite(2, () => { t = 501; });
    expect(s.prompt(7, { clock: () => t, softBudgetMs: 500 }).boundaries!.status).toBe("deferred");
    expect([own(main), own(s.root)]).toEqual([false, false]);
    seam.record = null;
    s.prompt(8);
    expect(own(main)).toBe(true);
  });

  it("the folder is another one after the first write: nothing is written into it", () => {
    const { s, main } = inWorktree();
    const work = new BoundaryWork();
    tokenPressureBannerFor(main, { now: ms(7), clock: () => 0, cwd: s.root, projectsDir: s.projects, userSettingsPath: s.userSettings, boundaryWork: work });
    expect(s.cursor()!.tries).toBe(1); // BETWEEN
    renameSync(s.root, `${s.root}-moved`);
    mkdirSync(join(s.root, ".story"), { recursive: true });
    expect(work.run()!.status).toBe("failed");
    expect(readdirSync(join(s.root, ".story"))).toEqual([]);
    expect([own(main), own(`${s.root}-moved`)]).toEqual([false, false]);
  });

  it("the time ends inside the routing: the entry is in the own checkout, without a wait for the lock", () => {
    const { s, main } = inWorktree();
    // The step's own look at the clock is the last one inside the budget.
    let inStep = false;
    const clock = () => {
      if (inStep) return 501;
      inStep = new Error().stack!.includes("boundary-step");
      if (inStep) resetLedgerRoutingCache(); // the forecast has asked before; its answer is no longer fresh
      return inStep ? 500 : 0;
    };
    seam.ledgerWaits = [];
    expect(s.prompt(7, { clock, softBudgetMs: 500 }).boundaries).toMatchObject({ status: "written", cursor: "settled" });
    expect([own(main), own(s.root)]).toEqual([false, true]);
    expect(seam.ledgerWaits).toEqual([0]);
  });

  it.each([[2000, 0], [1900, 100]])("a stamp with 120 ms left whose routing ends at %i of 2000: it waits %i ms for a held lock, not 120", (reached, wait) => {
    const { s, main } = inWorktree();
    for (const root of [main, s.root]) mkdirSync(join(root, ".story", "telemetry", LEDGER_SUBDIR, "boundaries.lock"), { recursive: true });
    let inStep = false;
    const clock = () => {
      if (inStep) return reached;
      inStep = new Error().stack!.includes("boundary-step");
      if (inStep) resetLedgerRoutingCache();
      return inStep ? 1880 : 0;
    };
    seam.ledgerWaits = [];
    s.stamp(7, { clock });
    expect(seam.ledgerWaits).toEqual([wait]);
    expect([own(main), own(s.root)]).toEqual([false, false]);
    expect(s.cursor()!.tries).toBe(1);
  });

  it("a wait for a held lock never sleeps past its budget", () => {
    const s = session();
    const lock = join(s.base, "held.lock");
    mkdirSync(lock);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const slept: number[] = [];
    const wait = vi.spyOn(Atomics, "wait").mockImplementation(((_a: unknown, _i: number, _v: number, sleep: number) => {
      slept.push(sleep);
      vi.setSystemTime(Date.now() + sleep);
      return "timed-out";
    }) as typeof Atomics.wait);
    try { expect(acquireLock(lock, 12)).toBe(false); } finally { wait.mockRestore(); }
    expect(slept).toEqual([5, 5, 2]);
  });

  it.each([["the ledger's write", 1], ["the second write", 2]])("the time ends inside %s: written, the cursor at the end", (_name, where) => {
    const { s } = inWorktree();
    let t = 0;
    if (where === 1) seam.ledger = () => { t = 501; };
    else seam.ledger = () => { beforeWrite(1, () => { t = 501; }); };
    expect(s.prompt(7, { clock: () => t, softBudgetMs: 500 }).boundaries).toMatchObject({ status: "written", cursor: "settled" });
    expect(t).toBe(501);
    expect(s.cursor()!.offset).toBe(s.size());
  });
});

describe("the step stands behind the caller's own work", () => {
  const imperative = () => assistantRecord({ ts: at(6), read: 410_000 });
  /** Calls made with `Date` standing still, in a home of their own: the pipelines take no seams. */
  function still(s: Session, m: number): void {
    vi.useFakeTimers({ toFake: ["Date"], now: ms(m) });
    process.env.CLAUDE_CONFIG_DIR = join(s.base, "home", ".claude");
  }

  it.each([["the banner", 150], ["the prompt hook", 500]])("39: %s: the time ends inside the step, the notice is claimed before it and delivered", (which, softMs) => {
    const s = begun();
    s.append(B1, filler(600_000), imperative());
    let t = softMs - 1;
    let claimed: unknown = null;
    seam.ledger = () => { claimed = s.intel(); t = softMs + 50; };
    const clock = () => (seam.recordCalls === 0 ? 0 : t);
    seam.recordCalls = 0;
    seam.record = () => {};
    let text: string | null;
    if (which === "the banner") {
      const work = new BoundaryWork();
      text = cliBannerFor(s.root, "md", { now: ms(7), clock, cwd: s.root, projectsDir: s.projects, userSettingsPath: s.userSettings, boundaryWork: work }).stdout;
      expect(claimed).toBeNull(); // BETWEEN: the step has not begun
      expect(work.run()!.status).toBe("written");
    } else {
      const r = s.prompt(7, { clock, softBudgetMs: softMs });
      text = r.output;
      expect(r.boundaries!.status).toBe("written");
    }
    expect(text).toMatch(/Context/);
    const before = claimed as SessionIntelPresence;
    expect(before.lastSample).not.toBeNull();
    expect(before.lastImperativeEmittedAt).not.toBeNull();
    // Said once: the claim was on the record when the ledger's lock was asked for.
    s.edit(() => ({ ...before }));
    expect(tokenPressureBannerFor(s.root, { now: ms(7.1), cwd: s.root, projectsDir: s.projects, userSettingsPath: s.userSettings })?.notice ?? null).not.toBe("ask");
  });

  it.each(["read tool", "write tool", "command"])("40: a %s whose banner is empty records the boundary too", async (which) => {
    const s = begun({ version: 2, project: "p", type: "npm", language: "ts", features: { tickets: true, issues: true, handovers: true, roadmap: true, reviews: true } });
    writeFileSync(join(s.root, ".story", "roadmap.json"), JSON.stringify({ title: "p", date: "2026-09-09", phases: [{ id: "p", label: "P", name: "P", description: "" }], blockers: [] }));
    s.append(B1, filler(600_000), after());
    still(s, 7);
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      if (which === "read tool") expect((await runMcpReadTool(s.root, () => ({ output: "hello" }))).content[0]!.text).toBe("hello");
      else if (which === "write tool") expect((await runMcpWriteTool(s.root, async () => ({ output: "wrote" }))).content[0]!.text).toBe("wrote");
      else {
        await runReadCommandWithRoot("md", s.root, () => ({ output: "body" }));
        expect(out.mock.calls.map((c) => String(c[0])).join("")).toBe("body\n");
      }
    } finally {
      out.mockRestore();
    }
    expect(times(s)).toEqual([at(5)]);
  });
});

describe("41: the ledger's limits are no failure", () => {
  const one = { sessionIntel: { boundarySampleCount: 1 } };

  it("two boundaries in one stretch, one kept per session", () => {
    const s = begun(one);
    s.append(B1, filler(300_000), B2, filler(600_000), after());
    const r = s.query(7);
    expect(r.boundaries).toMatchObject({ status: "written", written: 1, notKept: 1, cursor: "settled" });
    expect(formatOf(r)).toContain("1 written, 1 not kept");
    expect(times(s)).toEqual([at(6)]);
    expect(s.cursor()).toMatchObject({ offset: s.size(), tries: 0 });
  });

  it("two sessions with a boundary at the same time, room for one: the report says which of them stayed", () => {
    const s = session();
    const [a, b] = others(2, () => ({ timestamp: at(5) })) as [LedgerEntry, LedgerEntry];
    expect(ingestWithReport(s.root, [a, b], 5, 1)).toEqual({ outcome: "written", added: new Set([ledgerKeyOf(a)]), notKept: new Set([ledgerKeyOf(b)]) });
    expect(s.ledger()).toEqual([a]);
  });

  it("an older boundary beside a newer one that is there already", () => {
    const s = begun(one);
    const early = s.cursor()!;
    s.append(B1, filler(300_000), B2, filler(600_000), after());
    s.query(7);
    const bytes = s.ledgerBytes();
    s.edit((i) => ({ ...i, boundaryCursor: early }));
    const r = s.query(8);
    expect(r.boundaries).toMatchObject({ status: "unchanged", written: 0, notKept: 2 - 1, cursor: "settled" });
    expect(formatOf(r)).toContain("unchanged, 1 not kept");
    expect(s.ledgerBytes()).toBe(bytes);
  });

  /** Other sessions, each with one boundary between B1 and B2. */
  const others = (count: number, over: (i: number) => Partial<LedgerEntry> = () => ({})): LedgerEntry[] => Array.from({ length: count }, (_, i) => ({
    sessionId: `${i}-s`, era: "1:3", captureKind: "startup", timestamp: at(5.1 + i / 1000),
    trigger: "auto", preTokens: 200_000, postTokens: 30_000, autoCompactWindowAtStart: 450_000, ...over(i),
  }));
  /** Two entries under the cap, every field as long as a reader accepts it, but for so much that one more entry has room and not two. */
  function nearlyFull(): LedgerEntry[] {
    const count = LEDGER_GLOBAL_CAP - 2;
    const n = Number.MAX_SAFE_INTEGER;
    const wide = (spare: number) => others(count, (i) => ({
      sessionId: `${i}-s`.padEnd(128 - Math.floor((spare + i) / count), "\u0001"), era: "1:3".padEnd(64, "\u0001"),
      timestamp: at(5.1 + i / 1000).replace("Z", `${"0".repeat(16)}Z`), preTokens: n, postTokens: n, autoCompactWindowAtStart: n,
    }));
    const size = (e: LedgerEntry[]) => Buffer.byteLength(JSON.stringify({ version: 1, entries: e }));
    const over = size(wide(0)) - (LEDGER_MAX_INPUT_BYTES - 350);
    expect(over).toBeGreaterThan(0);
    return wide(Math.ceil(over / 6));
  }

  it.each([["the cap over all sessions", () => others(LEDGER_GLOBAL_CAP - 1)], ["the size of the file", nearlyFull]])("%s leaves the older one out: the cursor goes on, and offering it again changes nothing", (_name, fill) => {
    const s = begun();
    const early = s.cursor()!;
    const before = fill();
    expect(ingestBoundaries(s.root, before, 5)).toBe("written");
    expect(s.ledger()).toHaveLength(before.length);
    s.append(B1, filler(300_000), B2, filler(600_000), after(7));
    expect(s.query(8).boundaries).toMatchObject({ status: "written", written: 1, notKept: 1, cursor: "settled" });
    const own = () => s.ledger().filter((e) => e.sessionId === SID).map((e) => e.timestamp);
    expect(own()).toEqual([at(6)]);
    expect(s.cursor()).toMatchObject({ offset: s.size(), tries: 0 });
    const bytes = s.ledgerBytes();
    s.edit((i) => ({ ...i, boundaryCursor: early }));
    expect(s.query(9).boundaries).toMatchObject({ status: "unchanged", written: 0, notKept: 1, cursor: "settled" });
    expect(s.ledgerBytes()).toBe(bytes);
  });
});
