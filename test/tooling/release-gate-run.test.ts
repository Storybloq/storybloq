/**
 * T-570 gate change (4): the entry (refusals, phase rows, the build
 * dependency, exit codes and the success line), owner evidence (R15), the
 * accepted-exceptions reader, R16, R13, and the live whole-package runner on
 * a fixture. No whole package runs here; the registry is never contacted.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createScenario, disposeScenario, fileHashes, runInScenario, type Scenario } from "../../scripts/release-gate/isolate.js";
import { rowsFor, type GateReport, type RowResult } from "../../scripts/release-gate/contract.js";
import {
  CLIENT_CHECK_KINDS, EXCEPTIONS_KIND, readAcceptedExceptions, REAL_BOARD_KIND, rowOwnerEvidence, sha256,
} from "../../scripts/release-gate/evidence.js";
import { liveExceptionContext, liveWholePackage, rowT577, T577_COMMITS, T577_TOPOLOGY_TEST } from "../../scripts/release-gate/live.js";
import { mcpFromProbe, parseGateArgs, registryRows, REPORT_FIELDS, writeReport, rowMcpOnBoard, runGate, NEEDS_BUILD, type GateOptions } from "../../scripts/release-gate/run.js";
import { candidateEvidence, keepTarball, sha512Integrity } from "../../scripts/release-gate/artifact.js";
import { isInside } from "../../scripts/release-gate/evidence.js";
import type { ExecResult, VitestRun } from "../../scripts/release-gate/rows.js";

const PKG = fileURLToPath(new URL("../..", import.meta.url));
const scenarios: Scenario[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of scenarios.splice(0)) disposeScenario(s);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const scenario = () => {
  const s = createScenario("run");
  scenarios.push(s);
  return s;
};
const tmp = (label: string) => {
  const d = mkdtempSync(join(tmpdir(), `release-gate-${label}-`));
  dirs.push(d);
  return d;
};
const D = "sha512-candidate";
const clean = () => [] as string[];
const C = "a".repeat(40);
const fullReport = (over: Partial<GateReport> = {}): GateReport => ({
  phase: "candidate", commit: C, digest: D, longTimeout: [], exitCode: 0, summary: "", isolation: [],
  rows: rowsFor("candidate").filter((x) => x.required).map((x) => ({ ...x, status: "PASS" as const, detail: [] })),
  ...over,
});

describe("the entry refuses before running anything", () => {
  const args = (...a: string[]) => parseGateArgs(a, PKG, tmp("home"));
  it("unknown phase, a candidate without --version, a report or evidence directory inside the checkout", () => {
    expect(args("--phase", "nope")).toEqual({ refused: "--phase must be pre-bump, candidate or registry" });
    expect(args("--phase", "candidate")).toEqual({ refused: "--version is required for the candidate phase" });
    expect(args("--phase", "pre-bump", "--report", join(PKG, "reports"))).toMatchObject({ refused: expect.stringMatching(/report directory .* inside the candidate checkout/) });
    expect(args("--phase", "pre-bump", "--evidence", join(PKG, "..", ".story"))).toMatchObject({ refused: expect.stringMatching(/evidence directory .* inside the candidate checkout/) });
    expect(args("--phase", "pre-bump", "--publish")).toMatchObject({ refused: expect.stringMatching(/Unknown option '--publish'/) });
  });

  it("the registry phase needs --allow-registry AND a complete passing candidate report", () => {
    const dir = tmp("reports");
    const write = (r: unknown) => {
      const p = join(dir, `r-${Math.random()}.json`);
      writeFileSync(p, JSON.stringify(r));
      return p;
    };
    expect(args("--phase", "registry", "--version", "1.20.0", "--candidate-report", write(fullReport()))).toMatchObject({ refused: expect.stringMatching(/needs --allow-registry/) });
    expect(args("--phase", "registry", "--version", "1.20.0", "--allow-registry")).toMatchObject({ refused: expect.stringMatching(/needs --candidate-report/) });
    expect(args("--phase", "registry", "--version", "1.20.0", "--allow-registry", "--candidate-report", write({ ...fullReport(), rows: [] }))).toMatchObject({ refused: expect.stringMatching(/not a complete pass: .*0 R1 rows/) });
    expect(args("--phase", "registry", "--version", "1.20.0", "--allow-registry", "--candidate-report", write({ ...fullReport(), exitCode: 2 }))).toMatchObject({ refused: expect.stringMatching(/not a complete pass/) });
    const ok = args("--phase", "registry", "--version", "1.20.0", "--allow-registry", "--candidate-report", write(fullReport())) as GateOptions;
    expect(ok).toMatchObject({ phase: "registry", allowRegistry: true, candidateReport: { digest: D } });
  });

  it("defaults: pre-bump reads the version from package.json; evidence and reports live under the home's release-evidence directory", () => {
    const home = tmp("home");
    const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf-8")) as { version: string };
    expect(parseGateArgs(["--phase", "pre-bump"], PKG, home)).toMatchObject({
      version: pkg.version, evidenceDir: join(home, "Developer", "cpm-work", "release-evidence", pkg.version), reportDir: join(home, "Developer", "cpm-work", "release-evidence", pkg.version, "reports"),
    });
  });

  it("run.mjs: a refused start exits 3, says NOT STARTED and runs no row", () => {
    const s = scenario();
    const r = runInScenario(s, join(PKG, "scripts", "release-gate", "run.mjs"), ["--phase", "registry", "--version", "1.20.0"], { cwd: PKG, timeoutMs: 120_000 });
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/^release-gate: NOT STARTED: the registry phase contacts the npm registry: it needs --allow-registry/);
    expect(r.stdout).toBe("");
  }, 180_000);

  it("run.mjs (1b): with a poisoned inherited TMPDIR, a launch leaves that directory EMPTY; tsx's cache goes to the system temporary directory", () => {
    const s = scenario();
    const poisoned = join(s.root, "Developer", "work", "tmp");
    mkdirSync(join(s.root, "Developer", ".claude"), { recursive: true });
    mkdirSync(poisoned, { recursive: true });
    const r = spawnSync(process.execPath, [join(PKG, "scripts", "release-gate", "run.mjs"), "--phase", "registry", "--version", "1.20.0"], { cwd: PKG, env: { ...s.env, TMPDIR: poisoned }, encoding: "utf-8", timeout: 120_000 });
    // The refused start runs run-main.ts under tsx, so the loader did start and compile.
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/NOT STARTED: the registry phase contacts the npm registry/);
    expect(readdirSync(poisoned)).toEqual([]);
  }, 180_000);
});

describe("runGate", () => {
  const pass = (id: string): RowResult => ({ id, status: "PASS", detail: [] });
  const all = (phase: "pre-bump" | "candidate" | "registry", over: Record<string, () => RowResult> = {}) => {
    const called: string[] = [];
    const runners = Object.fromEntries(rowsFor(phase).map((r) => [r.id, () => (called.push(r.id), (over[r.id] ?? (() => pass(r.id)))())]));
    return { runners, called };
  };

  it("every row PASS: exit 0, and the success line says phase success is not release approval", async () => {
    const { runners } = all("candidate");
    const r = await runGate("candidate", runners, { commit: C, digest: () => D, isolation: clean });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toBe("phase candidate: every required row passed (phase success, not release approval)");
    expect(r.digest).toBe(D);
  });

  it("the phases carry their contract rows; registry is R1, R2, R9, R14", async () => {
    expect(rowsFor("registry").map((r) => r.id)).toEqual(["R1", "R2", "R9", "R14"]);
    expect((await runGate("pre-bump", all("pre-bump").runners, { commit: C, digest: () => null, isolation: clean })).rows.map((r) => r.id)).toEqual(["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8", "R9", "R10", "R13"]);
  });

  it("the registry phase has no build row, so R9 (which reads an install) still runs there", async () => {
    const { runners, called } = all("registry");
    const r = await runGate("registry", runners, { commit: C, digest: () => D, isolation: clean });
    expect(called).toEqual(["R1", "R2", "R9", "R14"]);
    expect(r.exitCode).toBe(0);
  });

  it("R4 not passing: every row that reads the build is INCOMPLETE and never run", async () => {
    const { runners, called } = all("candidate", { R4: () => ({ id: "R4", status: "FAIL", detail: ["x"] }) });
    const r = await runGate("candidate", runners, { commit: C, digest: () => null, isolation: clean });
    for (const id of NEEDS_BUILD) {
      expect(r.rows.find((x) => x.id === id)).toMatchObject({ status: "INCOMPLETE", detail: ["not run: R4 (build) did not pass"] });
      expect(called).not.toContain(id);
    }
    expect(r.exitCode).toBe(1);
  });

  it("a row that throws, a missing runner, or one answering for another row is INCOMPLETE; OWED gives 2, INCOMPLETE alone gives 3", async () => {
    const throws = await runGate("pre-bump", all("pre-bump", { R7: () => { throw new Error("boom"); } }).runners, { commit: C, digest: () => null, isolation: clean });
    expect(throws.rows.find((x) => x.id === "R7")).toMatchObject({ status: "INCOMPLETE", detail: ["the row threw: boom"] });
    expect(throws.exitCode).toBe(3);
    const { runners } = all("pre-bump");
    delete (runners as Record<string, unknown>).R8;
    expect((await runGate("pre-bump", runners, { commit: C, digest: () => null, isolation: clean })).rows.find((x) => x.id === "R8")).toMatchObject({ status: "INCOMPLETE", detail: ["no runner for this row"] });
    expect((await runGate("pre-bump", all("pre-bump", { R7: () => pass("R8") }).runners, { commit: C, digest: () => null, isolation: clean })).rows.find((x) => x.id === "R7")?.status).toBe("INCOMPLETE");
    const owed = await runGate("candidate", all("candidate", { R15: () => ({ id: "R15", status: "OWED", detail: [] }) }).runners, { commit: C, digest: () => D, isolation: clean });
    expect(owed.exitCode).toBe(2);
    expect(owed.summary).not.toMatch(/passed/);
  });
});

describe("owner evidence (R15)", () => {
  const item = (kind: string, over: Record<string, unknown> = {}) => JSON.stringify({ kind, commit: C, digest: D, outcome: "pass", recordedBy: "owner", recordedAt: "2026-12-08", ...over });
  const fill = (dir: string, kinds: readonly string[], over: (k: string) => Record<string, unknown> = () => ({})) => {
    for (const k of kinds) writeFileSync(join(dir, `${k}.json`), item(k, over(k)));
  };
  const none = { entries: [], sha256: "e" };
  const ctx = (dir: string, exceptions: { entries: never[] | { file: string }[]; sha256: string | null } = none) =>
    rowOwnerEvidence(dir, { checkout: tmp("checkout"), commit: C, digest: D, exceptions: exceptions as never });

  it("the items are the four client checks on both clients and the real-board upgrade", () => {
    expect(CLIENT_CHECK_KINDS).toEqual(["client-check-1-claude-code", "client-check-1-codex", "client-check-2-claude-code", "client-check-2-codex", "client-check-3-claude-code", "client-check-3-codex", "client-check-4-claude-code", "client-check-4-codex"]);
    expect(REAL_BOARD_KIND).toBe("real-board-upgrade");
  });

  it("no evidence is OWED item by item; all present and bound is PASS; the exceptions acceptance is not required for an empty list", () => {
    const dir = tmp("evidence");
    const empty = ctx(dir);
    expect(empty.status).toBe("OWED");
    expect(empty.detail.filter((d) => d.startsWith("OWED"))).toHaveLength(9);
    fill(dir, [...CLIENT_CHECK_KINDS, REAL_BOARD_KIND]);
    const ok = ctx(dir);
    expect(ok.status).toBe("PASS");
    expect(ok.detail).toContain(`${EXCEPTIONS_KIND}: not required (the accepted-exceptions list is empty)`);
  });

  it("evidence for another commit or digest is invalidated (OWED); malformed is INCOMPLETE; an owner-recorded failure FAILs", () => {
    const dir = tmp("evidence");
    fill(dir, [...CLIENT_CHECK_KINDS, REAL_BOARD_KIND]);
    writeFileSync(join(dir, `${REAL_BOARD_KIND}.json`), item(REAL_BOARD_KIND, { digest: "sha512-other" }));
    expect(ctx(dir)).toMatchObject({ status: "OWED", detail: [expect.stringMatching(/^OWED real-board-upgrade: invalidated/), ...Array(8).fill(expect.any(String)), expect.any(String)] });
    writeFileSync(join(dir, `${REAL_BOARD_KIND}.json`), item(REAL_BOARD_KIND, { commit: "b".repeat(40) }));
    expect(ctx(dir).status).toBe("OWED");
    writeFileSync(join(dir, `${REAL_BOARD_KIND}.json`), "{");
    expect(ctx(dir).status).toBe("INCOMPLETE");
    writeFileSync(join(dir, `${REAL_BOARD_KIND}.json`), item(REAL_BOARD_KIND, { kind: "client-check-1-codex" }));
    expect(ctx(dir).detail[0]).toMatch(/^INCOMPLETE real-board-upgrade: malformed \(kind client-check-1-codex/);
    writeFileSync(join(dir, `${REAL_BOARD_KIND}.json`), item(REAL_BOARD_KIND, { outcome: "fail", detail: "upgrade lost a ruling" }));
    expect(ctx(dir)).toMatchObject({ status: "FAIL", detail: [expect.stringMatching(/^FAIL real-board-upgrade: the owner recorded a failure: upgrade lost a ruling/), ...Array(9).fill(expect.any(String))] });
  });

  it("a non-empty exceptions list needs the owner's acceptance bound to that exact file", () => {
    const dir = tmp("evidence");
    fill(dir, [...CLIENT_CHECK_KINDS, REAL_BOARD_KIND]);
    const ex = { entries: [{ file: "x" }], sha256: "s1" };
    expect(ctx(dir, ex).detail).toContain(`OWED ${EXCEPTIONS_KIND}: no evidence`);
    writeFileSync(join(dir, `${EXCEPTIONS_KIND}.json`), item(EXCEPTIONS_KIND, { exceptionsSha256: "s1" }));
    expect(ctx(dir, ex).status).toBe("PASS");
    expect(ctx(dir, { ...ex, sha256: "s2" }).detail).toContain(`OWED ${EXCEPTIONS_KIND}: invalidated (the accepted-exceptions file changed since the acceptance)`);
  });

  it("an evidence directory inside the checkout FAILs; no digest is INCOMPLETE; nothing is written to the evidence directory", () => {
    const checkout = tmp("checkout");
    mkdirSync(join(checkout, "ev"));
    expect(rowOwnerEvidence(join(checkout, "ev"), { checkout, commit: C, digest: D, exceptions: none }).status).toBe("FAIL");
    const dir = tmp("evidence");
    expect(rowOwnerEvidence(dir, { checkout, commit: C, digest: null, exceptions: none }).status).toBe("INCOMPLETE");
    writeFileSync(join(dir, `${REAL_BOARD_KIND}.json`), item(REAL_BOARD_KIND));
    const before = fileHashes(dir);
    ctx(dir);
    expect(fileHashes(dir)).toEqual(before);
  });
});

describe("the accepted-exceptions file and R16's dependency", () => {
  it("an empty list is valid; missing, not JSON or a malformed entry is an error; the checked-in file is the empty list", () => {
    expect(readAcceptedExceptions(null).errors).toEqual(["scripts/release-gate/accepted-exceptions.json is missing"]);
    expect(readAcceptedExceptions("{").errors).toEqual(["scripts/release-gate/accepted-exceptions.json is not JSON"]);
    expect(readAcceptedExceptions('{"exceptions":[]}')).toEqual({ entries: [], errors: [], sha256: sha256('{"exceptions":[]}') });
    expect(readAcceptedExceptions('{"exceptions":[{"file":"a"}]}').errors[0]).toMatch(/^exceptions\[0\]: missing/);
    expect(readAcceptedExceptions('{"nope":1}').errors).toEqual(["exceptions file: no exceptions array"]);
    const real = readAcceptedExceptions(readFileSync(join(PKG, "scripts/release-gate/accepted-exceptions.json"), "utf-8"));
    expect(real).toMatchObject({ entries: [], errors: [] });
  });

  it("R16 needs R11: when R11 did not pass, R16 is INCOMPLETE and never runs; when it passed, R16 runs", async () => {
    let ran = 0;
    const mk = (r11: "PASS" | "FAIL") => Object.fromEntries(rowsFor("candidate").map((x) => [x.id, () => (x.id === "R16" ? (ran++, { id: "R16", status: "PASS" as const, detail: [] }) : { id: x.id, status: x.id === "R11" ? r11 : ("PASS" as const), detail: [] })]));
    const bad = await runGate("candidate", mk("FAIL"), { commit: C, digest: () => D, isolation: clean });
    expect(bad.rows.find((x) => x.id === "R16")).toMatchObject({ status: "INCOMPLETE", detail: ["not run: R11 (the packed and installed artifact) did not pass"] });
    expect(ran).toBe(0);
    const good = await runGate("candidate", mk("PASS"), { commit: C, digest: () => D, isolation: clean });
    expect(good.rows.find((x) => x.id === "R16")?.status).toBe("PASS");
    expect(ran).toBe(1);
  });
});

describe("R13 and the live runners", () => {
  const ok: ExecResult = { status: 0, stdout: "", stderr: "" };
  const passing: VitestRun = { report: { success: true, numTotalTests: 5, numPassedTests: 5 }, exitCode: 0, runnerErrors: [], failureEvidence: [] };

  it("every T-577 commit an ancestor and the topology file passing alone: PASS; otherwise FAIL or INCOMPLETE", () => {
    expect(rowT577(() => ok, () => passing).status).toBe("PASS");
    expect(rowT577((a) => (a[2] === T577_COMMITS[3] ? { status: 1, stdout: "", stderr: "" } : ok), () => passing)).toMatchObject({ status: "FAIL", detail: [`T-577 commits not on the candidate: ${T577_COMMITS[3]}`] });
    expect(rowT577(() => ({ status: 0, stdout: "", stderr: "", error: "ETIMEDOUT: x" }), () => passing).status).toBe("INCOMPLETE");
    expect(rowT577(() => ({ status: 128, stdout: "", stderr: "fatal: bad object" }), () => passing).status).toBe("INCOMPLETE");
    expect(rowT577(() => ok, () => ({ ...passing, runnerErrors: ["Error: x"] })).status).toBe("FAIL");
    expect(rowT577(() => ok, () => ({ ...passing, runnerErrors: null })).status).toBe("INCOMPLETE");
    expect(rowT577(() => ok, () => ({ report: { success: true, numTotalTests: 0, numPassedTests: 0 }, exitCode: 0, runnerErrors: [], failureEvidence: [] })).status).toBe("FAIL");
    let ran = "";
    rowT577(() => ok, (f) => ((ran = f), passing));
    expect(ran).toBe(T577_TOPOLOGY_TEST);
  });

  it("the T-577 commits are ancestors of this checkout's HEAD (real git, this clone)", () => {
    const s = scenario();
    const git = (args: readonly string[]) => {
      const r = spawnSync("git", [...args], { cwd: PKG, env: { ...s.env }, encoding: "utf-8" });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    expect(rowT577(git, () => passing)).toMatchObject({ status: "PASS" });
  });

  it("liveWholePackage on the fixture: the JSON report, the exit code and the runner errors; a run that did not exit gives no evidence", () => {
    const s = scenario();
    const F = join(PKG, "test", "fixtures", "release-gate-runner");
    const fixture = ["--config", join(F, "vitest.config.mjs"), "--root", F];
    const w = liveWholePackage(s, PKG, { sb1160Cli: "/nonexistent" });
    const boom = w.runVitest(["boom"], fixture);
    expect(boom).toMatchObject({ exitCode: 1, runnerErrors: ["Error: escaped outside any test"], report: { success: true, numPassedTests: 1 }, failureEvidence: [] });
    expect(w.runVitest(["clean"], fixture)).toMatchObject({ exitCode: 0, runnerErrors: [], failureEvidence: [] });
    const killed = liveWholePackage(s, PKG, { sb1160Cli: "/nonexistent" }, 50).runVitest(["clean"], fixture);
    expect(killed).toEqual({ report: null, exitCode: 1, runnerErrors: null, failureEvidence: null });
  }, 300_000);

  it("the exception context: fingerprints by package-relative path only, issue status from the ledger by id or display id", () => {
    const story = tmp("story");
    mkdirSync(join(story, "issues"));
    writeFileSync(join(story, "issues", "i-abc.json"), JSON.stringify({ id: "i-abc", displayId: "ISS-9001", status: "open" }));
    writeFileSync(join(story, "issues", "ISS-7.json"), JSON.stringify({ id: "ISS-7", status: "resolved" }));
    const c = liveExceptionContext(PKG, "1.20.0", story);
    expect(c.issueStatus("ISS-9001")).toBe("open");
    expect(c.issueStatus("ISS-7")).toBe("resolved");
    expect(c.issueStatus("ISS-1")).toBeUndefined();
    const rel = "scripts/release-gate/run.ts";
    expect(c.fingerprintOf(rel)).toBe(sha256(readFileSync(join(PKG, rel))));
    // Package-relative only (exceptions.ts, File identity): an absolute path has no fingerprint.
    expect(c.fingerprintOf(join(PKG, rel))).toBeUndefined();
    expect(c.fingerprintOf("../storybloq/scripts/release-gate/run.ts")).toBeUndefined();
    expect(c.fingerprintOf("nope.ts")).toBeUndefined();
  });
});

describe("the entry's own boundaries (source)", () => {
  it("no gate module publishes, moves a dist-tag, registers a client or runs npx", () => {
    for (const f of ["run.ts", "run.mjs", "run-main.ts", "live.ts", "evidence.ts", "artifact.ts"]) {
      const code = readFileSync(join(PKG, "scripts", "release-gate", f), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(code, f).not.toMatch(/["'`](publish|dist-tag|npx)["'`]/);
      expect(code, f).not.toMatch(/["'`]mcp["'`]\s*,\s*["'`]add["'`]/);
    }
  });
});

describe("change 4 review (N1 to N5)", () => {
  const item = (kind: string) => JSON.stringify({ kind, commit: C, digest: D, outcome: "pass", recordedBy: "owner", recordedAt: "2026-12-08" });
  const fillAll = (dir: string) => {
    for (const k of [...CLIENT_CHECK_KINDS, REAL_BOARD_KIND]) writeFileSync(join(dir, `${k}.json`), item(k));
  };
  const none = { entries: [], sha256: "e" };

  it("N1: containment is by real path; '..' and '../x' are outside, a child named '..evidence' is inside", () => {
    const checkout = tmp("checkout");
    expect(isInside(join(checkout, "..evidence"), checkout)).toBe(true);
    expect(isInside(join(checkout, ".."), checkout)).toBe(false);
    expect(isInside(join(checkout, "..", "x"), checkout)).toBe(false);
    expect(isInside(join(checkout, "a", "not-yet", "deeper"), checkout)).toBe(true);
    const outside = tmp("outside");
    symlinkSync(checkout, join(outside, "link"));
    expect(isInside(join(outside, "link", "ev"), checkout)).toBe(true);
  });

  it("N1: an evidence directory that is a symlink into the checkout FAILs", () => {
    const checkout = tmp("checkout");
    mkdirSync(join(checkout, "ev"));
    fillAll(join(checkout, "ev"));
    const link = join(tmp("outside"), "evidence");
    symlinkSync(join(checkout, "ev"), link);
    expect(rowOwnerEvidence(link, { checkout, commit: C, digest: D, exceptions: none })).toMatchObject({ status: "FAIL", detail: [expect.stringMatching(/inside the candidate checkout/)] });
  });

  it("N1: a single evidence file that is a symlink into the checkout FAILs", () => {
    const checkout = tmp("checkout");
    const dir = tmp("evidence");
    fillAll(dir);
    writeFileSync(join(checkout, "planted.json"), item(REAL_BOARD_KIND));
    rmSync(join(dir, `${REAL_BOARD_KIND}.json`));
    symlinkSync(join(checkout, "planted.json"), join(dir, `${REAL_BOARD_KIND}.json`));
    expect(rowOwnerEvidence(dir, { checkout, commit: C, digest: D, exceptions: none })).toMatchObject({ status: "FAIL", detail: [expect.stringMatching(/real-board-upgrade\.json resolves inside the candidate checkout/)] });
  });

  it("N1: an evidence directory named '..evidence' inside the checkout FAILs", () => {
    const checkout = tmp("checkout");
    mkdirSync(join(checkout, "..evidence"));
    fillAll(join(checkout, "..evidence"));
    expect(rowOwnerEvidence(join(checkout, "..evidence"), { checkout, commit: C, digest: D, exceptions: none }).status).toBe("FAIL");
    expect(parseGateArgs(["--phase", "pre-bump", "--evidence", join(PKG, "..", "..evidence")], PKG, tmp("home"))).toMatchObject({ refused: expect.stringMatching(/evidence directory .* inside the candidate checkout/) });
  });

  const probeOf = (over: Partial<{ failures: string[]; incomplete: string[]; detail: string[] }> = {}) => ({ failures: [], incomplete: [], detail: ["MCP on the install: 140 tools"], ...over });
  const pass = (id: string): RowResult => ({ id, status: "PASS", detail: [] });

  it("N2: a successful registry phase exits 0, with ONE registry run feeding R9 and R14", async () => {
    let runs = 0;
    const rows = registryRows(async (probe) => {
      runs++;
      await probe(undefined as never, "x.tgz", undefined as never);
      return pass("R14");
    }, (async () => probeOf()) as never);
    const r = await runGate("registry", { R1: () => pass("R1"), R2: () => pass("R2"), R9: rows.R9, R14: rows.R14 }, { commit: C, digest: () => D, isolation: clean });
    expect(r.rows.find((x) => x.id === "R9")).toMatchObject({ status: "PASS", detail: ["MCP on the install: 140 tools"] });
    expect(r.exitCode).toBe(0);
    expect(runs).toBe(1);
  });

  it("N2: R9 from the registry probe: MCP failure FAILs, MCP incomplete is INCOMPLETE, a probe that never ran is INCOMPLETE", () => {
    expect(mcpFromProbe(probeOf({ failures: ["MCP on the install: tools/list failed"] })).status).toBe("FAIL");
    expect(mcpFromProbe(probeOf({ failures: ["bins: missing"] })).status).toBe("PASS");
    expect(mcpFromProbe(probeOf({ incomplete: ["MCP on the install: did not exit"] })).status).toBe("INCOMPLETE");
    expect(mcpFromProbe(probeOf({ detail: [] })).status).toBe("INCOMPLETE");
    expect(mcpFromProbe(null).status).toBe("INCOMPLETE");
  });

  it("N3: the checked tarball is kept outside the scenario and its copy verified against the digest", () => {
    const src = join(tmp("scenario"), "storybloq-storybloq-1.20.0.tgz");
    writeFileSync(src, "tarball bytes");
    const dir = join(tmp("reports"), "r");
    const kept = keepTarball(src, dir, sha512Integrity(Buffer.from("tarball bytes")), C) as { path: string };
    expect(kept.path).toBe(join(dir, `${C.slice(0, 10)}-storybloq-storybloq-1.20.0.tgz`));
    expect(readFileSync(kept.path, "utf-8")).toBe("tarball bytes");
    rmSync(src);
    expect(existsSync(kept.path)).toBe(true);
    writeFileSync(src, "other");
    expect(keepTarball(src, dir, sha512Integrity(Buffer.from("tarball bytes")), C)).toMatchObject({ error: expect.stringMatching(/does not match the digest/) });
  });

  it("N4: a protected-decoy violation is a required FAIL, and such a report (or one with no isolation result) is not candidate evidence", async () => {
    const runners = Object.fromEntries(rowsFor("candidate").map((x) => [x.id, () => pass(x.id)]));
    const r = await runGate("candidate", runners, { commit: C, digest: () => D, isolation: () => ["isolation: the protected decoy .claude.json changed"] });
    expect(r.exitCode).toBe(1);
    expect(r.summary).toMatch(/^phase candidate: FAILED isolation \(1 protected decoy\(s\) changed\)/);
    expect(candidateEvidence({ ...r, exitCode: 0 }, D)).toMatch(/changed a protected decoy/);
    const { isolation: _drop, ...noIsolation } = fullReport();
    expect(candidateEvidence(noIsolation as GateReport, D)).toBe("the candidate report records no isolation result");
    expect(candidateEvidence(fullReport(), D)).toBeNull();
  });

  it("N5: R9 starts the MCP probe only after init exited 0", async () => {
    let probed = 0;
    const probe = () => (probed++, pass("R9"));
    expect(await rowMcpOnBoard(() => ({ status: 1, stdout: "", stderr: "x" }), probe)).toMatchObject({ status: "FAIL", detail: [expect.stringMatching(/init on the probe board exited 1; the MCP probe did not start/)] });
    expect(await rowMcpOnBoard(() => ({ status: null, stdout: "", stderr: "", error: "ETIMEDOUT: x" }), probe)).toMatchObject({ status: "INCOMPLETE" });
    expect(await rowMcpOnBoard(() => ({ status: 143, stdout: "", stderr: "", error: "ETIMEDOUT: x" }), probe)).toMatchObject({ status: "INCOMPLETE" });
    expect(probed).toBe(0);
    expect(await rowMcpOnBoard(() => ({ status: 0, stdout: "", stderr: "" }), probe)).toMatchObject({ status: "PASS" });
    expect(probed).toBe(1);
  });
});

describe("change 4 review round 2 (P1): the written report round-trips", () => {
  it("a passing candidate report written by writeReport is read back field for field, accepted by candidateEvidence and by the registry arguments", async () => {
    const pass = (id: string): RowResult => ({ id, status: "PASS", detail: [`${id} ok`] });
    const runners = Object.fromEntries(rowsFor("candidate").map((x) => [x.id, () => pass(x.id)]));
    const built = await runGate("candidate", runners, { commit: C, digest: () => D, isolation: clean });
    const report: GateReport = { ...built, longTimeout: ["test/x.test.ts"], artifact: { path: "/kept/a.tgz", digest: D } };
    const dir = tmp("reports");
    const decoys = { failures: [], changes: ["added: .config/x"] };
    const path = writeReport(dir, report, { decoys, npmVersion: "10.9.3" });
    const back = JSON.parse(readFileSync(path, "utf-8")) as GateReport & { decoyDetails: unknown; npmVersion: string };
    for (const k of REPORT_FIELDS) expect(back[k], k).toEqual(report[k]);
    expect(back.isolation).toEqual([]);
    expect(back.decoyDetails).toEqual(decoys);
    expect(back.npmVersion).toBe("10.9.3");
    expect(candidateEvidence(back, D)).toBeNull();
    const opts = parseGateArgs(["--phase", "registry", "--version", "1.20.0", "--allow-registry", "--candidate-report", path], PKG, tmp("home")) as GateOptions;
    expect(opts).toMatchObject({ phase: "registry", candidateReport: { digest: D, isolation: [], exitCode: 0 } });
  });

  it("a written report whose isolation carries a violation round-trips as a FAIL the registry arguments refuse", async () => {
    const runners = Object.fromEntries(rowsFor("candidate").map((x) => [x.id, () => ({ id: x.id, status: "PASS" as const, detail: [] })]));
    const built = await runGate("candidate", runners, { commit: C, digest: () => D, isolation: () => ["isolation: the protected decoy .claude.json changed"] });
    const path = writeReport(tmp("reports"), built, { decoys: { failures: ["isolation: the protected decoy .claude.json changed"], changes: [] }, npmVersion: null });
    expect(parseGateArgs(["--phase", "registry", "--version", "1.20.0", "--allow-registry", "--candidate-report", path], PKG, tmp("home"))).toMatchObject({ refused: expect.stringMatching(/not a complete pass/) });
  });
});

describe("T-570 slice 3 (1b): the gate-owned temporary root", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const tmpArea = () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "rg-1b-")));
    made.push(d);
    return d;
  };

  it("the root is resolved without TMPDIR: an inherited TMPDIR under a .claude ancestor is not where the root goes", async () => {
    const { createGateRoot, systemTempDir, clientAncestor } = await import("../../scripts/release-gate/isolate.js");
    const poisoned = tmpArea();
    mkdirSync(join(poisoned, ".claude"));
    mkdirSync(join(poisoned, "work", "tmp"), { recursive: true });
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = join(poisoned, "work", "tmp");
    try {
      const sys = systemTempDir();
      expect(sys).not.toBeNull();
      expect(sys!.startsWith(poisoned)).toBe(false);
      const root = createGateRoot();
      if ("refused" in root) throw new Error(root.refused);
      made.push(root.dir);
      expect(root.dir.startsWith(sys!)).toBe(true);
      expect(root.dir.startsWith(poisoned)).toBe(false);
      expect(clientAncestor(root.dir)).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });

  it("a system temporary directory under a .story or .claude ancestor is refused, and nothing is created", async () => {
    const { createGateRoot } = await import("../../scripts/release-gate/isolate.js");
    for (const name of [".story", ".claude"]) {
      const base = tmpArea();
      mkdirSync(join(base, name));
      mkdirSync(join(base, "a", "b"), { recursive: true });
      const r = createGateRoot(join(base, "a", "b"));
      expect(r).toEqual({ refused: expect.stringContaining(join(base, name)) });
      expect(readdirSync(join(base, "a", "b"))).toEqual([]);
    }
    expect(createGateRoot(null)).toEqual({ refused: expect.stringContaining("could not be resolved") });
  });

  it("withGateRoot removes exactly its root on a normal return and on a thrown error; a sibling it did not create stays", async () => {
    const { createGateRoot, withGateRoot } = await import("../../scripts/release-gate/isolate.js");
    const area = tmpArea();
    const sibling = join(area, "storybloq-release-gate-earlier");
    mkdirSync(sibling);
    writeFileSync(join(sibling, "keep.txt"), "an earlier run's root");
    const ok = createGateRoot(area);
    if ("refused" in ok) throw new Error(ok.refused);
    writeFileSync(join(ok.dir, "x"), "x");
    expect(await withGateRoot(ok, () => 7)).toBe(7);
    expect(existsSync(ok.dir)).toBe(false);
    const bad = createGateRoot(area);
    if ("refused" in bad) throw new Error(bad.refused);
    await expect(withGateRoot(bad, async () => { throw new Error("row threw"); })).rejects.toThrow("row threw");
    expect(existsSync(bad.dir)).toBe(false);
    expect(readFileSync(join(sibling, "keep.txt"), "utf-8")).toBe("an earlier run's root");
  });

  it("a scenario under the gate root lives inside it and hands every child a TMPDIR inside the scenario", async () => {
    const { createGateRoot, createScenario, disposeScenario } = await import("../../scripts/release-gate/isolate.js");
    const root = createGateRoot(tmpArea());
    if ("refused" in root) throw new Error(root.refused);
    const s = createScenario("under-root", { ...process.env, TMPDIR: "/elsewhere" }, { parentDir: root.dir });
    try {
      expect(s.root.startsWith(root.dir)).toBe(true);
      expect(s.env.TMPDIR).toBe(join(s.root, "tmp"));
      expect(existsSync(s.env.TMPDIR!)).toBe(true);
    } finally {
      disposeScenario(s);
    }
  });
});
