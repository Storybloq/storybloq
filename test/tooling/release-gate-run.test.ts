/**
 * T-570 gate change (4): the entry (refusals, phase rows, the build
 * dependency, exit codes and the success line), owner evidence (R15), the
 * accepted-exceptions reader, R16, R13, and the live whole-package runner on
 * a fixture. No whole package runs here; the registry is never contacted.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createScenario, disposeScenario, fileHashes, runInScenario, type Scenario } from "../../scripts/release-gate/isolate.js";
import { rowsFor, type GateReport, type RowResult } from "../../scripts/release-gate/contract.js";
import {
  CLIENT_CHECK_KINDS, EXCEPTIONS_KIND, readAcceptedExceptions, REAL_BOARD_KIND, rowOwnerEvidence, rowUpgrade, sha256,
} from "../../scripts/release-gate/evidence.js";
import { liveExceptionContext, liveWholePackage, rowT577, T577_COMMITS, T577_TOPOLOGY_TEST } from "../../scripts/release-gate/live.js";
import { parseGateArgs, runGate, NEEDS_BUILD, type GateOptions } from "../../scripts/release-gate/run.js";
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
const C = "a".repeat(40);
const fullReport = (over: Partial<GateReport> = {}): GateReport => ({
  phase: "candidate", commit: C, digest: D, longTimeout: [], exitCode: 0, summary: "",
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
    const r = await runGate("candidate", runners, { commit: C, digest: () => D });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toBe("phase candidate: every required row passed (phase success, not release approval)");
    expect(r.digest).toBe(D);
  });

  it("the phases carry their contract rows; registry is R1, R2, R9, R14", async () => {
    expect(rowsFor("registry").map((r) => r.id)).toEqual(["R1", "R2", "R9", "R14"]);
    expect((await runGate("pre-bump", all("pre-bump").runners, { commit: C, digest: () => null })).rows.map((r) => r.id)).toEqual(["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8", "R9", "R10", "R13"]);
  });

  it("the registry phase has no build row, so R9 (which reads an install) still runs there", async () => {
    const { runners, called } = all("registry");
    const r = await runGate("registry", runners, { commit: C, digest: () => D });
    expect(called).toEqual(["R1", "R2", "R9", "R14"]);
    expect(r.exitCode).toBe(0);
  });

  it("R4 not passing: every row that reads the build is INCOMPLETE and never run", async () => {
    const { runners, called } = all("candidate", { R4: () => ({ id: "R4", status: "FAIL", detail: ["x"] }) });
    const r = await runGate("candidate", runners, { commit: C, digest: () => null });
    for (const id of NEEDS_BUILD) {
      expect(r.rows.find((x) => x.id === id)).toMatchObject({ status: "INCOMPLETE", detail: ["not run: R4 (build) did not pass"] });
      expect(called).not.toContain(id);
    }
    expect(r.exitCode).toBe(1);
  });

  it("a row that throws, a missing runner, or one answering for another row is INCOMPLETE; OWED gives 2, INCOMPLETE alone gives 3", async () => {
    const throws = await runGate("pre-bump", all("pre-bump", { R7: () => { throw new Error("boom"); } }).runners, { commit: C, digest: () => null });
    expect(throws.rows.find((x) => x.id === "R7")).toMatchObject({ status: "INCOMPLETE", detail: ["the row threw: boom"] });
    expect(throws.exitCode).toBe(3);
    const { runners } = all("pre-bump");
    delete (runners as Record<string, unknown>).R8;
    expect((await runGate("pre-bump", runners, { commit: C, digest: () => null })).rows.find((x) => x.id === "R8")).toMatchObject({ status: "INCOMPLETE", detail: ["no runner for this row"] });
    expect((await runGate("pre-bump", all("pre-bump", { R7: () => pass("R8") }).runners, { commit: C, digest: () => null })).rows.find((x) => x.id === "R7")?.status).toBe("INCOMPLETE");
    const owed = await runGate("candidate", all("candidate", { R15: () => ({ id: "R15", status: "OWED", detail: [] }) }).runners, { commit: C, digest: () => D });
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

describe("the accepted-exceptions file and R16", () => {
  it("an empty list is valid; missing, not JSON or a malformed entry is an error; the checked-in file is the empty list", () => {
    expect(readAcceptedExceptions(null).errors).toEqual(["scripts/release-gate/accepted-exceptions.json is missing"]);
    expect(readAcceptedExceptions("{").errors).toEqual(["scripts/release-gate/accepted-exceptions.json is not JSON"]);
    expect(readAcceptedExceptions('{"exceptions":[]}')).toEqual({ entries: [], errors: [], sha256: sha256('{"exceptions":[]}') });
    expect(readAcceptedExceptions('{"exceptions":[{"file":"a"}]}').errors[0]).toMatch(/^exceptions\[0\]: missing/);
    expect(readAcceptedExceptions('{"nope":1}').errors).toEqual(["exceptions file: no exceptions array"]);
    const real = readAcceptedExceptions(readFileSync(join(PKG, "scripts/release-gate/accepted-exceptions.json"), "utf-8"));
    expect(real).toMatchObject({ entries: [], errors: [] });
  });

  it("R16 stays INCOMPLETE until slice 2 lands", () => {
    expect(rowUpgrade()).toMatchObject({ id: "R16", status: "INCOMPLETE" });
  });
});

describe("R13 and the live runners", () => {
  const ok: ExecResult = { status: 0, stdout: "", stderr: "" };
  const passing: VitestRun = { report: { success: true, numTotalTests: 5, numPassedTests: 5 }, exitCode: 0, runnerErrors: [] };

  it("every T-577 commit an ancestor and the topology file passing alone: PASS; otherwise FAIL or INCOMPLETE", () => {
    expect(rowT577(() => ok, () => passing).status).toBe("PASS");
    expect(rowT577((a) => (a[2] === T577_COMMITS[3] ? { status: 1, stdout: "", stderr: "" } : ok), () => passing)).toMatchObject({ status: "FAIL", detail: [`T-577 commits not on the candidate: ${T577_COMMITS[3]}`] });
    expect(rowT577(() => ({ status: 0, stdout: "", stderr: "", error: "ETIMEDOUT: x" }), () => passing).status).toBe("INCOMPLETE");
    expect(rowT577(() => ({ status: 128, stdout: "", stderr: "fatal: bad object" }), () => passing).status).toBe("INCOMPLETE");
    expect(rowT577(() => ok, () => ({ ...passing, runnerErrors: ["Error: x"] })).status).toBe("FAIL");
    expect(rowT577(() => ok, () => ({ ...passing, runnerErrors: null })).status).toBe("INCOMPLETE");
    expect(rowT577(() => ok, () => ({ report: { success: true, numTotalTests: 0, numPassedTests: 0 }, exitCode: 0, runnerErrors: [] })).status).toBe("FAIL");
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
    expect(boom).toMatchObject({ exitCode: 1, runnerErrors: ["Error: escaped outside any test"], report: { success: true, numPassedTests: 1 } });
    expect(w.runVitest(["clean"], fixture)).toMatchObject({ exitCode: 0, runnerErrors: [] });
    const killed = liveWholePackage(s, PKG, { sb1160Cli: "/nonexistent" }, 50).runVitest(["clean"], fixture);
    expect(killed).toEqual({ report: null, exitCode: 1, runnerErrors: null });
  }, 300_000);

  it("the exception context: fingerprints by absolute or relative path, issue status from the ledger by id or display id", () => {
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
    expect(c.fingerprintOf(join(PKG, rel))).toBe(c.fingerprintOf(rel));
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
