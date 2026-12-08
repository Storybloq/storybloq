/**
 * T-570 gate change (2): the isolated subprocess runner, the supplemental
 * runner-error reporter and the source-build rows (R1 to R10, R12). Rows are
 * driven with recorded outcomes through `Deps`; the isolation and reporter
 * rows run real subprocesses (node, the built CLI, Vitest on a fixture), each
 * in an isolated scenario.
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildEnv, createScenario, disposeScenario, fileHashes, isRedirecting, runInScenario, verifyDecoys, type Scenario } from "../../scripts/release-gate/isolate.js";
import { readFailureEvidence, readRunnerErrors, renderRunnerError } from "../../scripts/release-gate/runner-errors-reporter.js";
import {
  didNotExit, exitProblem, liveDeps, journeySnapshot, liveJourneyFence, liveMcpProbe, liveSkillMarker, rowBuild, rowEvalBundle, NPM_OFFLINE, LOCAL_TSC, normaliseDiagnostics, rowIdentity, rowSkillMirror, rowValidate, rowMcp, rowQuiet, rowReference, rowTypecheck, rowVersions, rowWholePackage,
  type Deps, type ExecResult, type VersionInputs, type VitestRun,
} from "../../scripts/release-gate/rows.js";
import { classifyAttempt, fileVerdict } from "../../scripts/release-gate/classify.js";
import { applyExceptions, parseExceptions, type ExceptionContext, type ExceptionEntry } from "../../scripts/release-gate/exceptions.js";
import { liveExceptionContext } from "../../scripts/release-gate/live.js";

const PKG = fileURLToPath(new URL("../..", import.meta.url));
const scenarios: Scenario[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of scenarios.splice(0)) disposeScenario(s);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const scenario = (parent?: NodeJS.ProcessEnv) => {
  const s = createScenario("test", parent);
  scenarios.push(s);
  return s;
};

const ok = (stdout = ""): ExecResult => ({ status: 0, stdout, stderr: "" });
function deps(over: Partial<Deps> & { files?: Record<string, string>; execMap?: (cmd: string, args: readonly string[]) => ExecResult | undefined } = {}): Deps {
  return {
    exec: (cmd, args) => over.execMap?.(cmd, args) ?? ok(),
    readText: (rel) => over.files?.[rel] ?? null,
    mtimeMs: () => 1,
    loadAverage1: () => 1,
    cpuCount: () => 8,
    ...over,
  };
}

describe("isolation (II.1)", () => {
  const PARENT_DECOYS: Record<string, string> = {
    HOME: "/decoy/home", CODEX_HOME: "/decoy/codex", STORYBLOQ_GLOBAL_DIR: "/decoy/global", STORYBLOQ_ANYTHING: "/decoy/x",
    XDG_CONFIG_HOME: "/decoy/xdg", GIT_DIR: "/decoy/git", GIT_CONFIG_GLOBAL: "/decoy/gitconfig", npm_config_prefix: "/decoy/npm",
    NPM_CONFIG_USERCONFIG: "/decoy/npmrc", CLAUDE_CONFIG_DIR: "/decoy/claude",
  };

  it("the parent canary: every state-redirecting variable set to a decoy in the parent is seen by no subprocess", () => {
    const s = scenario({ ...process.env, ...PARENT_DECOYS });
    // runInScenario runs `node <bin>`: a script file is the explicit binary.
    const script = join(s.root, "print-env.js");
    writeFileSync(script, "process.stdout.write(JSON.stringify(process.env));\n");
    const out = runInScenario(s, script, [], { cwd: s.root });
    const childEnv = JSON.parse(out.stdout) as Record<string, string>;
    for (const value of Object.values(PARENT_DECOYS)) expect(Object.values(childEnv), value).not.toContain(value);
    expect(childEnv.HOME).toBe(s.home);
    expect(childEnv.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(childEnv.NO_UPDATE_NOTIFIER).toBe("1");
  });

  it("buildEnv keeps only the allowlist; isRedirecting treats names exactly and prefixes by their underscore", () => {
    expect(Object.keys(buildEnv({ PATH: "/bin", LC_ALL: "C", SECRET_TOKEN: "x", HOMEBREW_PREFIX: "/opt", ...PARENT_DECOYS }, {})).sort()).toEqual(["LC_ALL", "PATH"]);
    expect(isRedirecting("HOME")).toBe(true);
    expect(isRedirecting("HOMEBREW_PREFIX")).toBe(false);
    expect(isRedirecting("STORYBLOQ_GLOBAL_DIR")).toBe(true);
    expect(isRedirecting("npm_config_cache")).toBe(true);
  });

  it("refuses a bare binary and a row that tries to set a redirecting variable", () => {
    const s = scenario();
    expect(() => runInScenario(s, "storybloq", ["--version"], { cwd: s.root })).toThrow(/explicit absolute path/);
    expect(() => runInScenario(s, join(PKG, "dist", "cli.js"), ["--version"], { cwd: s.root, extraEnv: { HOME: "/x" } })).toThrow(/may not set/);
  });

  it("E1: row variables are an allowlist; a preload through NODE_OPTIONS is refused, an allowed name passes", () => {
    const s = scenario();
    const script = join(s.root, "ok.js");
    writeFileSync(script, "process.stdout.write(String(process.env.RELEASE_GATE_RUNNER_ERRORS));\n");
    const pre = join(s.root, "pre.cjs");
    writeFileSync(pre, "console.log('PRELOADED')\n");
    expect(() => runInScenario(s, script, [], { cwd: s.root, extraEnv: { NODE_OPTIONS: `--require=${pre}` } })).toThrow(/may not set NODE_OPTIONS/);
    expect(() => runInScenario(s, script, [], { cwd: s.root, extraEnv: { STORYBLOQ_GLOBAL_DIR: "/x" } })).toThrow(/may not set/);
    expect(runInScenario(s, script, [], { cwd: s.root, extraEnv: { RELEASE_GATE_RUNNER_ERRORS: "/tmp/e.json" } }).stdout).toBe("/tmp/e.json");
  });

  it("the legacy refresh-ownership record (the W1 file) is reported BY NAME", () => {
    const s = scenario();
    writeFileSync(join(s.home, ".claude", "storybloq", "refresh-ownership.json"), "{}");
    expect(verifyDecoys(s)).toEqual({ failures: [], changes: ["NAMED changed: .claude/storybloq/refresh-ownership.json"] });
  });

  it("a protected decoy changed is a failure; any other change is reported, not failed", () => {
    const s = scenario();
    writeFileSync(join(s.home, "storybloq-global", "update-check.json"), "{}");
    expect(verifyDecoys(s)).toEqual({ failures: [], changes: ["added: storybloq-global/update-check.json"] });
    writeFileSync(join(s.home, ".codex", "auth.json"), '{"real":"token"}');
    expect(verifyDecoys(s).failures).toEqual(["isolation: the protected decoy .codex/auth.json changed"]);
  });

  it("the built CLI's own first command writes only inside the scenario and touches no protected decoy", () => {
    const parentDecoy = mkdtempSync(join(tmpdir(), "release-gate-parent-"));
    dirs.push(parentDecoy);
    mkdirSync(join(parentDecoy, ".claude"));
    writeFileSync(join(parentDecoy, ".claude", "settings.json"), '{"parent":"decoy"}');
    const before = fileHashes(parentDecoy);
    const s = scenario({ ...process.env, HOME: parentDecoy, CODEX_HOME: join(parentDecoy, ".codex"), STORYBLOQ_GLOBAL_DIR: join(parentDecoy, "g") });
    const board = join(s.root, "board");
    mkdirSync(board);
    const r = runInScenario(s, join(PKG, "dist", "cli.js"), ["init", "--name", "canary"], { cwd: board });
    expect(r.status, r.stderr).toBe(0);
    expect(fileHashes(parentDecoy)).toEqual(before);
    expect(verifyDecoys(s).failures).toEqual([]);
    expect(existsSync(join(s.home, "storybloq-global", "update-check.json"))).toBe(false);
  });
});

describe("the supplemental reporter", () => {
  const F = join(PKG, "test", "fixtures", "release-gate-runner");
  const run = (name: string) => {
    const out = mkdtempSync(join(tmpdir(), "release-gate-reporter-"));
    dirs.push(out);
    const s = scenario();
    const r = spawnSync(process.execPath, [join(PKG, "node_modules", "vitest", "vitest.mjs"), "run", "--config", join(F, "vitest.config.mjs"), "--root", F, name,
      "--reporter=json", `--outputFile.json=${join(out, "report.json")}`, `--reporter=${join(PKG, "scripts", "release-gate", "runner-errors-reporter.ts")}`],
    { cwd: PKG, env: { ...s.env, RELEASE_GATE_RUNNER_ERRORS: join(out, "errors.json") }, encoding: "utf-8", timeout: 120_000 });
    const report = JSON.parse(readFileSync(join(out, "report.json"), "utf-8")) as { success: boolean; numPassedTests: number };
    return { exit: r.status, report, errors: readRunnerErrors(existsSync(join(out, "errors.json")) ? readFileSync(join(out, "errors.json"), "utf-8") : null) };
  };

  it("captures the error the JSON reporter drops: every test passed, success true, Vitest exits 1, one runner error", () => {
    const r = run("boom");
    expect(r.report).toMatchObject({ success: true, numPassedTests: 1 });
    expect(r.exit).toBe(1);
    expect(r.errors).toEqual(["Error: escaped outside any test"]);
  }, 180_000);

  it("the clean pair writes an empty list (captured, none)", () => {
    const r = run("clean");
    expect(r.exit).toBe(0);
    expect(r.errors).toEqual([]);
  }, 180_000);

  it("accepted exceptions on a REAL Vitest JSON report: absolute report names, a package-relative entry matches; another clone's path does not; fullName joins titles with single spaces", () => {
    const pkg = realpathSync(F);
    const abs = join(pkg, "slow.case.ts");
    const reports: { name: string; assertionResults: { fullName: string }[] }[] = [];
    const runVitest = (files: readonly string[] | null, extra: readonly string[]): VitestRun => {
      const out = mkdtempSync(join(tmpdir(), "release-gate-exceptions-"));
      dirs.push(out);
      const s = scenario();
      const r = spawnSync(process.execPath, [join(PKG, "node_modules", "vitest", "vitest.mjs"), "run", "--config", join(F, "vitest.config.mjs"), "--root", F, ...(files ?? ["slow"]), ...extra,
        "--reporter=json", `--outputFile.json=${join(out, "report.json")}`, `--reporter=${join(PKG, "scripts", "release-gate", "runner-errors-reporter.ts")}`],
      { cwd: PKG, env: { ...s.env, RELEASE_GATE_RUNNER_ERRORS: join(out, "errors.json"), GATE_FIXTURE_SLOW: files === null ? "1" : "0" }, encoding: "utf-8", timeout: 120_000 });
      const report = JSON.parse(readFileSync(join(out, "report.json"), "utf-8")) as { testResults: { name: string; assertionResults: { fullName: string }[] }[] };
      reports.push(...report.testResults);
      const ev = existsSync(join(out, "errors.json")) ? readFileSync(join(out, "errors.json"), "utf-8") : null;
      return { report, exitCode: r.status ?? 1, runnerErrors: readRunnerErrors(ev), failureEvidence: readFailureEvidence(ev) };
    };
    const story = mkdtempSync(join(tmpdir(), "release-gate-exceptions-story-"));
    dirs.push(story);
    mkdirSync(join(story, "issues"));
    writeFileSync(join(story, "issues", "ISS-9001.json"), JSON.stringify({ id: "ISS-9001", status: "open" }));
    const c = liveExceptionContext(F, "1.20.0", story);
    const entry: ExceptionEntry = {
      file: "slow.case.ts", test: "gate exceptions waits", signature: "Error: Test timed out in Nms.", issue: "ISS-9001", rationale: "fixture", acceptedBy: "cpm-w17", release: "1.20.0",
      fingerprint: createHash("sha256").update(readFileSync(abs)).digest("hex"),
    };
    expect(parseExceptions({ exceptions: [entry] })).toEqual({ entries: [entry], errors: [] });
    const r = rowWholePackage({ listFiles: () => [abs], runVitest }, [entry], c);
    // The report really names the file by its absolute path, and fullName joins describe and test titles with single spaces.
    expect(reports.length).toBeGreaterThanOrEqual(2);
    for (const t of reports) {
      expect(t.name).toBe(abs);
      expect(t.assertionResults.map((x) => x.fullName)).toEqual(["gate exceptions waits"]);
    }
    expect(r.verdicts).toEqual([expect.objectContaining({ file: abs, outcome: "reclassified" })]);
    expect(r.row, r.row.detail.join("\n")).toMatchObject({ id: "R6", status: "PASS" });
    expect(r.row.detail.join("\n")).toContain("accepted");
    expect(applyExceptions(r.verdicts[0]!, [entry], c)).toEqual({ kind: "accepted", entries: [entry] });
    // Another clone: an absolute entry is refused by the parser, and never matches even if it got through.
    const other = { ...entry, file: "/elsewhere/storybloq/test/fixtures/release-gate-runner/slow.case.ts" };
    expect(parseExceptions({ exceptions: [other] }).errors).toEqual([expect.stringMatching(/package-relative/)]);
    expect(applyExceptions(r.verdicts[0]!, [other], c)).toMatchObject({ kind: "owed", reasons: [expect.stringMatching(/no accepted exception/)] });
    expect(applyExceptions({ ...r.verdicts[0]!, failures: r.verdicts[0]!.failures.map((f) => ({ ...f, file: other.file })) }, [entry], c)).toMatchObject({ kind: "owed" });
    // The package-relative entry under the WRONG package directory does not match either.
    expect(applyExceptions(r.verdicts[0]!, [entry], { ...c, packageDir: "/elsewhere/storybloq" }).kind).toBe("owed");
  }, 300_000);

  /** One real fixture run: the JSON report, the run, and the reporter's evidence. */
  const real = (name: string, slow: boolean) => {
    const out = mkdtempSync(join(tmpdir(), "release-gate-evidence-"));
    dirs.push(out);
    const s = scenario();
    const r = spawnSync(process.execPath, [join(PKG, "node_modules", "vitest", "vitest.mjs"), "run", "--config", join(F, "vitest.config.mjs"), "--root", F, name,
      "--reporter=json", `--outputFile.json=${join(out, "report.json")}`, `--reporter=${join(PKG, "scripts", "release-gate", "runner-errors-reporter.ts")}`],
    { cwd: PKG, env: { ...s.env, RELEASE_GATE_RUNNER_ERRORS: join(out, "errors.json"), GATE_FIXTURE_SLOW: slow ? "1" : "0" }, encoding: "utf-8", timeout: 120_000 });
    const report = JSON.parse(readFileSync(join(out, "report.json"), "utf-8")) as { testResults: { name: string; status: string; message: string; assertionResults: { fullName: string; status: string; failureMessages: string[] }[] }[] };
    const ev = existsSync(join(out, "errors.json")) ? readFileSync(join(out, "errors.json"), "utf-8") : null;
    const run: VitestRun = { report, exitCode: r.status ?? 1, runnerErrors: readRunnerErrors(ev), failureEvidence: readFailureEvidence(ev) };
    return { report, run, attempt: classifyAttempt({ report, exitCode: run.exitCode, expectedFiles: [join(realpathSync(F), `${name}.case.ts`)], runnerErrors: run.runnerErrors!, failureEvidence: run.failureEvidence! }) };
  };

  it("REAL timeout: the JSON report carries Vitest's placeholder stack; the reporter's true message is pinned and decides the kind", () => {
    const { report, run, attempt } = real("slow", true);
    // Notice a future Vitest change: today the JSON message is the placeholder, with no timeout text anywhere.
    expect(report.testResults[0]!.assertionResults[0]!.failureMessages[0]!.split("\n")[0]).toBe("Error: STACK_TRACE_ERROR");
    expect(JSON.stringify(report)).not.toContain("timed out");
    expect(run.failureEvidence).toEqual([{ file: join(realpathSync(F), "slow.case.ts"), scope: "test", test: "gate exceptions waits",
      messages: ['Error: Test timed out in 300ms.\nIf this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".'] }]);
    expect(attempt.failures).toEqual([{ file: join(realpathSync(F), "slow.case.ts"), test: "gate exceptions waits", kind: "test-timeout", signature: "Error: Test timed out in Nms." }]);
  }, 180_000);

  it("REAL hook timeout (beforeAll): the JSON shows only a failed file with a skipped test; the evidence names the hook, blocking and never exceptable", () => {
    const { report, run, attempt } = real("hook", false);
    expect(report.testResults[0]).toMatchObject({ status: "failed", message: "" });
    expect(report.testResults[0]!.assertionResults).toEqual([expect.objectContaining({ fullName: "gate hook never runs", status: "skipped", failureMessages: [] })]);
    expect(run.failureEvidence).toEqual([{ file: join(realpathSync(F), "hook.case.ts"), scope: "suite", test: "gate hook",
      messages: ['Error: Hook timed out in 300ms.\nIf this is a long-running hook, pass a timeout value as the last argument or configure it globally with "hookTimeout".'] }]);
    expect(attempt.failures).toEqual([{ file: join(realpathSync(F), "hook.case.ts"), test: null, kind: "blocking", signature: 'hook failure in "gate hook" (timeout, never exceptable): Error: Hook timed out in Nms.' }]);
    expect(fileVerdict(join(realpathSync(F), "hook.case.ts"), [attempt]).outcome).toBe("blocking");
  }, 180_000);

  it("REAL assertion failure: blocking, signed by its true first line", () => {
    const { attempt } = real("assert", false);
    expect(attempt.failures).toEqual([{ file: join(realpathSync(F), "assert.case.ts"), test: "gate assert fails", kind: "blocking", signature: "AssertionError: expected N to be N // Object.is equality" }]);
  }, 180_000);

  it("REAL timeout in one attempt and an assertion failure in the next: blocking (only a complete clean rerun reclassifies)", () => {
    const file = join(realpathSync(F), "flip.case.ts");
    const first = real("flip", true).attempt;
    expect(first.failures).toEqual([expect.objectContaining({ test: "gate flip changes", kind: "test-timeout" })]);
    const second = real("flip", false).attempt;
    expect(second.failures).toEqual([expect.objectContaining({ test: "gate flip changes", kind: "blocking", signature: "AssertionError: expected N to be N // Object.is equality" })]);
    expect(fileVerdict(file, [first, second]).outcome).toBe("blocking");
  }, 300_000);

  for (const [name, test] of [["beforeeach", "gate before each runs"], ["aftereach", "gate after each runs"]] as const) {
    it(`D1 REAL ${name} timeout: lands on the test as a hook timeout, stays BLOCKING after a passing rerun with a matching exception present`, () => {
      const pkg = realpathSync(F);
      const abs = join(pkg, `${name}.case.ts`);
      const first = real(name, true);
      expect(first.run.failureEvidence).toEqual([{ file: abs, scope: "test", test, messages: ['Error: Hook timed out in 300ms.\nIf this is a long-running hook, pass a timeout value as the last argument or configure it globally with "hookTimeout".'] }]);
      const runs = [first.run, real(name, false).run, real(name, false).run];
      let i = 0;
      const story = mkdtempSync(join(tmpdir(), "release-gate-hook-story-"));
      dirs.push(story);
      mkdirSync(join(story, "issues"));
      writeFileSync(join(story, "issues", "ISS-9001.json"), JSON.stringify({ id: "ISS-9001", status: "open" }));
      const entry: ExceptionEntry = { file: `${name}.case.ts`, test, signature: "Error: Hook timed out in Nms.", issue: "ISS-9001", rationale: "fixture", acceptedBy: "cpm-w17", release: "1.20.0",
        fingerprint: createHash("sha256").update(readFileSync(abs)).digest("hex") };
      const r = rowWholePackage({ listFiles: () => [abs], runVitest: () => runs[i++]! }, [entry], liveExceptionContext(F, "1.20.0", story));
      expect(r.verdicts).toEqual([expect.objectContaining({ file: abs, outcome: "blocking" })]);
      expect(r.row.status).toBe("FAIL");
    }, 300_000);
  }

  it("REAL test with a soft assertion AND a timeout in its own errors: both messages recorded, assertion first; blocking", () => {
    const { run, attempt } = real("mixed", true);
    expect(run.failureEvidence).toEqual([expect.objectContaining({ scope: "test", test: "gate mixed both", messages: [
      "AssertionError: expected 1 to be 2 // Object.is equality",
      'Error: Test timed out in 300ms.\nIf this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".',
    ] })]);
    expect(attempt.failures).toEqual([expect.objectContaining({ test: "gate mixed both", kind: "blocking", signature: "AssertionError: expected N to be N // Object.is equality" })]);
  }, 180_000);

  it("a missing or malformed file is absent evidence (null), never zero errors", () => {
    expect(readRunnerErrors(null)).toBeNull();
    expect(readRunnerErrors("{")).toBeNull();
    expect(readRunnerErrors('{"errors":[]}')).toBeNull();
    expect(renderRunnerError(Object.assign(new Error("a\nb"), { name: "TypeError" }))).toBe("TypeError: a");
  });
});

/** Synthetic reports stand for real runs: each failed test's failureMessages are its TRUE messages, as the supplemental reporter would record them. */
const evidenceOf = (report: unknown) => {
  const rs = (report as { testResults?: unknown } | null)?.testResults;
  if (!Array.isArray(rs)) return [];
  return rs.flatMap((f: { name?: unknown; assertionResults?: unknown }) => (Array.isArray(f?.assertionResults) ? f.assertionResults : [])
    .filter((a: { status?: unknown; fullName?: unknown; failureMessages?: unknown }) => a?.status === "failed" && typeof a.fullName === "string")
    .map((a: { fullName: string; failureMessages?: unknown }) => ({ file: String(f.name), scope: "test" as const, test: a.fullName, messages: Array.isArray(a.failureMessages) ? (a.failureMessages as string[]) : [] })));
};
type T = { name: string; status: string; messages?: string[] };
const fileResult = (name: string, tests: T[]) => ({
  name, status: tests.some((t) => t.status === "failed") ? "failed" : "passed", message: "",
  assertionResults: tests.map((t) => ({ fullName: t.name, status: t.status, failureMessages: t.messages ?? [] })),
});
const report = (...files: ReturnType<typeof fileResult>[]) => ({ testResults: files });
const A = "/p/test/a.test.ts";
const B = "/p/test/b.test.ts";
const ctx: ExceptionContext = { release: "1.20.0", packageDir: "/p", fingerprintOf: () => "abc", issueStatus: () => "open" };
const TIMEOUT = "Error: Test timed out in 5000ms.";

describe("R6 whole package", () => {
  const whole = (given: (Omit<VitestRun, "failureEvidence"> & { failureEvidence?: VitestRun["failureEvidence"] })[], files = [A, B]) => {
    const runs: VitestRun[] = given.map((r) => ({ failureEvidence: evidenceOf(r.report), ...r }));
    const calls: (readonly string[] | null)[][] = [];
    let i = 0;
    const r = rowWholePackage({ listFiles: () => files, runVitest: (f, extra) => (calls.push([f, extra]), runs[i++]!) }, [], ctx);
    return { ...r, calls };
  };
  const clean = report(fileResult(A, [{ name: "a", status: "passed" }]), fileResult(B, [{ name: "b", status: "passed" }]));

  it("a clean run with no runner errors is PASS", () => {
    expect(whole([{ report: clean, exitCode: 0, runnerErrors: [] }]).row.status).toBe("PASS");
  });

  it("every test passed but four runner-level errors (the T-577 whole package at load 167) is FAIL", () => {
    const four = Array.from({ length: 4 }, () => 'Error: [vitest-worker]: Timeout calling "onTaskUpdate"');
    const r = whole([{ report: clean, exitCode: 1, runnerErrors: four }]);
    expect(r.row.status).toBe("FAIL");
    expect(r.row.detail.join("\n")).toMatch(/runner-level error/);
  });

  it("absent runner-error evidence (the reporter never finished) is FAIL, not zero errors", () => {
    expect(whole([{ report: clean, exitCode: 0, runnerErrors: null }]).row.status).toBe("FAIL");
  });

  it("a timeout reruns alone, then alone with the long timeouts; passing there is reclassified and OWED without an accepted exception, and the file is named", () => {
    const first = report(fileResult(A, [{ name: "a", status: "failed", messages: [TIMEOUT] }]), fileResult(B, [{ name: "b", status: "passed" }]));
    const again = report(fileResult(A, [{ name: "a", status: "failed", messages: [TIMEOUT] }]));
    const passes = report(fileResult(A, [{ name: "a", status: "passed" }]));
    const r = whole([{ report: first, exitCode: 1, runnerErrors: [] }, { report: again, exitCode: 1, runnerErrors: [] }, { report: passes, exitCode: 0, runnerErrors: [] }]);
    expect(r.calls).toEqual([[null, []], [[A], []], [[A], ["--testTimeout=120000", "--hookTimeout=120000"]]]);
    expect(r.row.status).toBe("OWED");
    expect(r.longTimeout).toEqual([`${A} > a`]);
    expect(r.row.detail.join("\n")).toContain(`long timeout needed: ${A} > a`);
  });

  it("a skipped required compatibility row is FAIL", () => {
    const skipped = report(fileResult(A, [{ name: "published 1.16.0 keeps the key", status: "skipped" }]), fileResult(B, [{ name: "b", status: "passed" }]));
    const r = whole([{ report: skipped, exitCode: 0, runnerErrors: [] }]);
    expect(r.row.status).toBe("FAIL");
    expect(r.row.detail.join("\n")).toMatch(/SKIPPED required compatibility row/);
  });

  it("an unreadable file list is INCOMPLETE", () => {
    expect(rowWholePackage({ listFiles: () => null, runVitest: () => { throw new Error("not called"); } }, [], ctx).row.status).toBe("INCOMPLETE");
  });
});

describe("R1, R2, R3, R7", () => {
  const pgrep = (n: number) => (cmd: string) => (cmd === "pgrep" ? (n > 0 ? ok("1\n".repeat(n)) : { status: 1, stdout: "", stderr: "" }) : undefined);

  it("R1: quiet passes; a foreign runner or a load above the CPU count is INCOMPLETE unless forced, then disclosed", () => {
    expect(rowQuiet(deps({ execMap: pgrep(0) })).status).toBe("PASS");
    expect(rowQuiet(deps({ execMap: pgrep(2) })).status).toBe("INCOMPLETE");
    expect(rowQuiet(deps({ execMap: pgrep(0), loadAverage1: () => 20 })).status).toBe("INCOMPLETE");
    const forced = rowQuiet(deps({ execMap: pgrep(0), loadAverage1: () => 20 }), { forceLoad: true });
    expect(forced.status).toBe("PASS");
    expect(forced.detail[0]).toMatch(/^FORCED: /);
  });

  it("E2: only pgrep's exit 1 means none; a failure, a timeout or malformed output is INCOMPLETE", () => {
    const pg = (res: ExecResult) => (cmd: string) => (cmd === "pgrep" ? res : undefined);
    expect(rowQuiet(deps({ execMap: pg({ status: 2, stdout: "", stderr: "pgrep: permission denied" }) })).status).toBe("INCOMPLETE");
    expect(rowQuiet(deps({ execMap: pg({ status: null, stdout: "", stderr: "" }) })).status).toBe("INCOMPLETE");
    // Forced, so a real count would PASS (forced): only the malformed-output guard makes it INCOMPLETE.
    expect(rowQuiet(deps({ execMap: pg({ status: 0, stdout: "not a pid\n", stderr: "" }) }), { forceLoad: true }).status).toBe("INCOMPLETE");
    expect(rowQuiet(deps({ execMap: pg({ status: 0, stdout: "123\n", stderr: "" }) }), { forceLoad: true }).status).toBe("PASS");
    expect(rowQuiet(deps({ execMap: pg({ status: 127, stdout: "", stderr: "pgrep: not found" }) }), { forceLoad: true }).status).toBe("INCOMPLETE");
  });

  it("R2: a dirty tree FAILs; HEAD off origin/main FAILs; a candidate's package.json must read the version", () => {
    const H = (c: string) => c.repeat(40);
    const git = (porcelain: string, head: string, main: string) => (cmd: string, args: readonly string[]) =>
      cmd !== "git" ? undefined : args[0] === "status" ? ok(porcelain) : ok(H(args[1] === "HEAD" ? head : main));
    expect(rowIdentity(deps({ execMap: git(" M x", "a", "a") }), { phase: "pre-bump" }).status).toBe("FAIL");
    expect(rowIdentity(deps({ execMap: git("", "a", "b") }), { phase: "pre-bump" }).status).toBe("FAIL");
    expect(rowIdentity(deps({ execMap: git("", "a", "a") }), { phase: "pre-bump" }).status).toBe("PASS");
    const files = { "package.json": '{"version":"1.16.0"}' };
    expect(rowIdentity(deps({ execMap: git("", "a", "a"), files }), { phase: "candidate", version: "1.20.0" }).status).toBe("FAIL");
    expect(rowIdentity(deps({ execMap: git("", "a", "a"), files: { "package.json": '{"version":"1.20.0"}' } }), { phase: "candidate", version: "1.20.0" }).status).toBe("PASS");
    // F2: a failed rev-parse that still printed a hash is INCOMPLETE, never a comparison.
    const revFail = (status: number | null) => (cmd: string, args: readonly string[]) => (cmd !== "git" ? undefined : args[0] === "status" ? ok("") : { status, stdout: H("a"), stderr: "fatal" });
    expect(rowIdentity(deps({ execMap: revFail(128) }), { phase: "pre-bump" }).status).toBe("INCOMPLETE");
    expect(rowIdentity(deps({ execMap: revFail(null) }), { phase: "pre-bump" }).status).toBe("INCOMPLETE");
    expect(rowIdentity(deps({ execMap: (cmd, args) => (args[0] === "status" ? { status: null, stdout: "", stderr: "" } : undefined) }), { phase: "pre-bump" }).status).toBe("INCOMPLETE");
  });

  it("F1: the compiler prerequisite is checked before tsc-gate.sh starts, and the script runs with npm offline", () => {
    const calls: { cmd: string; env?: Record<string, string> }[] = [];
    const d = (present: boolean) => deps({ mtimeMs: () => (present ? 1 : null), exec: (cmd, _a, o) => (calls.push({ cmd, env: o?.env }), ok()) });
    expect(rowTypecheck(d(false)).detail[0]).toMatch(/missing prerequisite/);
    expect(calls).toEqual([]);
    rowTypecheck(d(true));
    expect(calls[0]).toEqual({ cmd: "bash", env: { npm_config_offline: "true" } });
    expect(NPM_OFFLINE).toEqual({ npm_config_offline: "true" });
  });

  it("F2: tsc-gate, build, build-eval and the mirror check: a null status is INCOMPLETE, a non-zero exit FAIL", () => {
    const res = (status: number | null) => () => ({ status, stdout: "", stderr: "" });
    const tg = (status: number | null) => rowTypecheck(deps({ exec: (cmd) => (cmd === "bash" ? { status, stdout: "", stderr: "" } : ok()) })).status;
    expect([tg(null), tg(1)]).toEqual(["INCOMPLETE", "FAIL"]);
    expect([rowBuild(deps({ exec: res(null) })).status, rowBuild(deps({ exec: res(2) })).status, rowBuild(deps()).status]).toEqual(["INCOMPLETE", "FAIL", "PASS"]);
    const calls: { cmd: string; env?: Record<string, string> }[] = [];
    rowBuild(deps({ exec: (cmd, _a, o) => (calls.push({ cmd, env: o?.env }), ok()) }));
    expect(calls).toEqual([{ cmd: "npm", env: { npm_config_offline: "true" } }]);
    expect([rowEvalBundle(deps({ exec: res(null) })).status, rowEvalBundle(deps({ exec: res(1) })).status]).toEqual(["INCOMPLETE", "FAIL"]);
    expect(rowEvalBundle(deps({ exec: (cmd) => (cmd === process.execPath ? ok() : res(1)()) })).status).toBe("PASS");
    expect([rowSkillMirror(deps({ exec: res(null) })).status, rowSkillMirror(deps({ exec: res(1) })).status]).toEqual(["INCOMPLETE", "FAIL"]);
  });

  it("R3: an added diagnostic FAILs until reviewed; a removed one is reported; a missing baseline is INCOMPLETE", () => {
    const baseline = JSON.stringify({ diagnostics: ["src/a.ts(1,1): TS2322", "src/b.ts(2,2): TS2345"] });
    const tsc = (out: string) => (cmd: string, args: readonly string[]) => (cmd === process.execPath && args[0] === LOCAL_TSC ? (args.includes("tsconfig.test.json") ? ok("") : { status: out ? 2 : 0, stdout: out, stderr: "" }) : undefined);
    const added = rowTypecheck(deps({ files: { "scripts/release-gate/tsc-baseline.json": baseline }, execMap: tsc("src/a.ts(1,1): error TS2322: x\nsrc/b.ts(2,2): error TS2345: y\nsrc/c.ts(3,3): error TS7006: z") }));
    expect(added.status).toBe("FAIL");
    expect(added.detail).toContain("ADDED: src/c.ts(3,3): TS7006");
    const removed = rowTypecheck(deps({ files: { "scripts/release-gate/tsc-baseline.json": baseline }, execMap: tsc("src/a.ts(1,1): error TS2322: x") }));
    expect(removed.status).toBe("PASS");
    expect(removed.detail).toContain("removed: src/b.ts(2,2): TS2345");
    expect(rowTypecheck(deps()).status).toBe("INCOMPLETE");
    expect(normaliseDiagnostics("x.ts(1,2): error TS1: a\nx.ts(1,2): error TS1: a")).toEqual(["x.ts(1,2): TS1"]);
  });

  it("E3: a compiler result is validated on its own before any comparison; E5: no installed compiler is a missing prerequisite", () => {
    const files = { "scripts/release-gate/tsc-baseline.json": JSON.stringify({ diagnostics: ["src/a.ts(1,1): TS2322"] }) };
    const one = (res: ExecResult) => (cmd: string, args: readonly string[]) => (cmd === process.execPath && args[0] === LOCAL_TSC ? res : undefined);
    const st = (res: ExecResult) => rowTypecheck(deps({ files, execMap: one(res) }));
    expect(st({ status: null, stdout: "", stderr: "" }).status).toBe("INCOMPLETE");
    expect(st({ status: null, stdout: "src/a.ts(1,1): error TS2322: x", stderr: "" }).detail[0]).toMatch(/did not exit/);
    expect(st({ status: 1, stdout: "", stderr: "" }).status).toBe("INCOMPLETE");
    expect(st({ status: 0, stdout: "", stderr: "Killed" }).status).toBe("INCOMPLETE");
    expect(st({ status: 1, stdout: "error TS5058: The specified path does not exist: 'x'.", stderr: "" }).status).toBe("FAIL");
    expect(st({ status: 2, stdout: "Segmentation fault somewhere", stderr: "" }).status).toBe("INCOMPLETE");
    expect(st({ status: 2, stdout: "src/a.ts(1,1): error TS2322: x\n  continued", stderr: "" }).status).toBe("PASS");
    expect(rowTypecheck(deps({ files, mtimeMs: () => null })).detail[0]).toMatch(/missing prerequisite/);
    expect(rowSkillMirror(deps({ mtimeMs: () => null })).status).toBe("INCOMPLETE");
  });

  it("E5: no gate step runs npx or another downloading resolver (code, comments removed)", () => {
    for (const f of ["isolate.ts", "rows.ts", "artifact.ts", "runner-errors-reporter.ts", "classify.ts", "contract.ts", "exceptions.ts"]) {
      const code = readFileSync(join(PKG, "scripts", "release-gate", f), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(code, f).not.toMatch(/["'`](npx|pnpm|yarn|bunx)["'`]/);
    }
  });

  it("E4: R10 requires exit 0 with a valid zero-error response", () => {
    const good = JSON.stringify({ data: { errorCount: 0 } });
    expect(rowValidate(deps({ execMap: () => ({ status: 0, stdout: good, stderr: "" }) }), "/x").status).toBe("PASS");
    expect(rowValidate(deps({ execMap: () => ({ status: 1, stdout: good, stderr: "boom" }) }), "/x").status).toBe("FAIL");
    expect(rowValidate(deps({ execMap: () => ({ status: null, stdout: good, stderr: "" }) }), "/x").status).toBe("INCOMPLETE");
  });

  it("R7: at the cap passes, one byte over FAILs", () => {
    expect(rowReference(deps({ files: { "src/skill/reference.md": "x".repeat(53_000) } })).status).toBe("PASS");
    expect(rowReference(deps({ files: { "src/skill/reference.md": "x".repeat(53_001) } })).status).toBe("FAIL");
  });

  it("the checked-in baselines exist and parse (R3 diagnostics, R9 inventory)", () => {
    expect((JSON.parse(readFileSync(join(PKG, "scripts/release-gate/tsc-baseline.json"), "utf-8")) as { diagnostics: unknown[] }).diagnostics.length).toBeGreaterThan(0);
    expect((JSON.parse(readFileSync(join(PKG, "scripts/release-gate/expected-tools.json"), "utf-8")) as { tools: unknown[] }).tools.length).toBeGreaterThan(3);
  });
});

describe("R9 MCP inventory and payload", () => {
  const files = { "scripts/release-gate/expected-tools.json": JSON.stringify({ tools: ["a", "b", "c", "d"] }) };
  const probe = (v: { names: string[]; bytes: number } | { error: string }) => ({ toolsList: async () => v });

  it("the full inventory under the cap passes; the degraded three FAIL; over the cap FAILs; a failed probe is INCOMPLETE", async () => {
    expect((await rowMcp(deps({ files }), probe({ names: ["a", "b", "c", "d"], bytes: 99_000 }))).status).toBe("PASS");
    const degraded = await rowMcp(deps({ files }), probe({ names: ["a", "b", "c"], bytes: 10 }));
    expect(degraded.status).toBe("FAIL");
    expect(degraded.detail).toContain("missing: d");
    expect((await rowMcp(deps({ files }), probe({ names: ["a", "b", "c", "d", "e"], bytes: 10 }))).detail).toContain("unexpected: e");
    expect((await rowMcp(deps({ files }), probe({ names: ["a", "b", "c", "d"], bytes: 99_001 }))).status).toBe("FAIL");
    expect((await rowMcp(deps({ files }), probe({ error: "x" }))).status).toBe("INCOMPLETE");
  });
});

describe("R12 version checks", () => {
  const manifests = (v: string) => ({
    "plugins/storybloq/.claude-plugin/plugin.json": JSON.stringify({ version: v }),
    "plugins/storybloq/.codex-plugin/plugin.json": JSON.stringify({ version: v }),
    ".codex-plugin/plugin.json": JSON.stringify({ version: v }),
    "plugins/storybloq/hooks/dashboard-view.ts": `export const MOD_VERSION = "${v}";`,
  });
  const exec = (printed: string, errors = 0) => (cmd: string, args: readonly string[]) =>
    args.includes("--version") ? ok(printed + "\n") : args.includes("validate") ? ok(JSON.stringify({ data: { errorCount: errors } })) : undefined;
  const fence = (okay = true) => () => ({ ok: okay, detail: [okay ? "fence held" : "fence broken"] });
  const marker = (status: "PASS" | "FAIL" | "INCOMPLETE" = "PASS") => () => ({ status, detail: [`marker ${status}`] });
  const mins = [{ file: "a.ts", now: 'export const OLD_MIN_CLI_VERSION = "1.8.0";\nexport const NEW_MIN_CLI_VERSION = "1.20.0";', previous: 'export const OLD_MIN_CLI_VERSION = "1.8.0";' }];

  it("all six right is PASS; V5 FAIL and INCOMPLETE carry through", () => {
    const run = (m = marker()) => rowVersions(deps({ files: manifests("1.20.0"), execMap: exec("1.20.0") }), { version: "1.20.0", bin: "/x/cli.js", minSources: mins, journeyFence: fence(), skillMarker: m });
    expect(run().status).toBe("PASS");
    expect(run(marker("FAIL")).detail).toContain("FAIL V5 marker FAIL");
    expect(run(marker("INCOMPLETE")).status).toBe("INCOMPLETE");
  });

  it("V5 live: the skill installs into the scenario HOME with no client on PATH, the marker reads the build's version, nothing is registered", () => {
    const s = scenario();
    const version = (JSON.parse(readFileSync(join(PKG, "package.json"), "utf-8")) as { version: string }).version;
    const r = liveSkillMarker(s, join(PKG, "dist", "cli.js"), version)();
    expect(r).toEqual({ status: "PASS", detail: [`marker reads ${version}, no registration`] });
    expect(existsSync(join(s.home, ".claude.json"))).toBe(false);
    expect(verifyDecoys(s).failures).toEqual([]);
  }, 180_000);

  it("V5 refuses a registration trace and a marker at another version (a stand-in setup binary)", () => {
    const s = scenario();
    const fake = join(s.root, "fake-setup.js");
    const write = (body: string) => writeFileSync(fake, `const fs=require("fs"),p=require("path"),h=process.env.HOME;fs.mkdirSync(p.join(h,".claude/skills/story"),{recursive:true});${body}\n`);
    write('fs.writeFileSync(p.join(h,".claude/skills/story/.storybloq-version"),"1.19.0");');
    expect(liveSkillMarker(s, fake, "1.20.0")()).toEqual({ status: "FAIL", detail: ["marker reads 1.19.0, not 1.20.0"] });
    write('fs.writeFileSync(p.join(h,".claude/skills/story/.storybloq-version"),"1.20.0");fs.writeFileSync(p.join(h,".claude.json"),"{}");');
    expect(liveSkillMarker(s, fake, "1.20.0")().status).toBe("FAIL");
  });

  it("E6: the journey snapshot sees a refusal that keeps the name but changes the contents", () => {
    const d = mkdtempSync(join(tmpdir(), "release-gate-journeys-"));
    dirs.push(d);
    writeFileSync(join(d, "j-1.json"), '{"title":"a"}');
    const before = journeySnapshot(d);
    writeFileSync(join(d, "j-1.json"), "");
    expect(journeySnapshot(d)).not.toBe(before);
    writeFileSync(join(d, "j-1.json"), '{"title":"a"}');
    expect(journeySnapshot(d)).toBe(before);
  });

  it("H1 V1: the right version, exit 0, but ETIMEDOUT is INCOMPLETE", () => {
    const r = rowVersions(deps({ files: manifests("1.20.0"), execMap: (cmd, args) => (args.includes("--version") ? { status: 0, stdout: "1.20.0\n", stderr: "", error: "ETIMEDOUT: x" } : exec("1.20.0")(cmd, args)) }), { version: "1.20.0", bin: "/x/cli.js", minSources: mins, journeyFence: fence(), skillMarker: marker() });
    expect(r.status).toBe("INCOMPLETE");
  });

  it("F2 V1: the right version printed and then a failure is FAIL; then a timeout is INCOMPLETE", () => {
    const run = (status: number | null) => rowVersions(deps({ files: manifests("1.20.0"), execMap: (cmd, args) => (args.includes("--version") ? { status, stdout: "1.20.0\n", stderr: "" } : exec("1.20.0")(cmd, args)) }), { version: "1.20.0", bin: "/x/cli.js", minSources: mins, journeyFence: fence(), skillMarker: marker() });
    expect(run(1).status).toBe("FAIL");
    expect(run(1).detail).toContain('FAIL V1 --version exited 1 (printed "1.20.0")');
    expect(run(null).status).toBe("INCOMPLETE");
    expect(run(null).detail.some((d) => /^INCOMPLETE V1 --version did not exit/.test(d))).toBe(true);
    expect(run(0).status).toBe("PASS");
  });

  it("F2 V4: a fence step that did not exit is INCOMPLETE, never a refusal (a stand-in CLI killed by a signal)", () => {
    const s = scenario();
    const killed = join(s.root, "killed.js");
    writeFileSync(killed, 'process.kill(process.pid, "SIGKILL");\n');
    const r = liveJourneyFence(s, killed, "1.20.0")();
    expect(r).toMatchObject({ ok: false, incomplete: true });
    expect(r.detail.at(-1)).toMatch(/did not exit/);
    const row4 = rowVersions(deps({ files: manifests("1.20.0"), execMap: exec("1.20.0") }), { version: "1.20.0", bin: "/x/cli.js", minSources: mins, journeyFence: () => r, skillMarker: marker() });
    expect(row4.status).toBe("INCOMPLETE");
  });

  it("F2 V4: a refusal step killed by a signal is INCOMPLETE, not a refusal (stand-in passes setup, dies only above the fence)", () => {
    const s = scenario();
    const cli = join(s.root, "fence-cli.js");
    writeFileSync(cli, [
      'const fs=require("fs"),p=require("path"),a=process.argv.slice(2),c=p.join(process.cwd(),".story","config.json");',
      'if(a[0]==="init"){fs.mkdirSync(p.dirname(c),{recursive:true});fs.writeFileSync(c,"{}");process.exit(0)}',
      'if(a[0]==="team")process.exit(0);',
      'if(a[0]==="journey"){if(JSON.parse(fs.readFileSync(c,"utf-8")).journeyMinCliVersion==="1.20.0")process.exit(0);process.kill(process.pid,"SIGKILL")}',
      "process.exit(3);",
    ].join("\n"));
    const r = liveJourneyFence(s, cli, "1.20.0")();
    expect(r).toMatchObject({ ok: false, incomplete: true });
    expect(r.detail.at(-1)).toBe("create at 1.20.1 did not exit (timeout, signal or spawn failure)");
  });

  it("H1 V4: the last fence step times out but traps SIGTERM and exits 143 (ETIMEDOUT with a numeric status): INCOMPLETE, never a refusal", () => {
    const s = scenario();
    const cli = join(s.root, "fence-cli-term.js");
    writeFileSync(cli, [
      'const fs=require("fs"),p=require("path"),a=process.argv.slice(2),c=p.join(process.cwd(),".story","config.json");',
      'if(a[0]==="init"){fs.mkdirSync(p.dirname(c),{recursive:true});fs.writeFileSync(c,"{}");process.exit(0)}',
      'if(a[0]==="team"&&a[1]==="init")process.exit(0);',
      'if(a[0]==="journey"){if(JSON.parse(fs.readFileSync(c,"utf-8")).journeyMinCliVersion==="1.20.0")process.exit(0);console.error("below 1.20.1");process.exit(1)}',
      'process.on("SIGTERM",()=>process.exit(143));setInterval(()=>{},1000);',
    ].join("\n"));
    const r = liveJourneyFence(s, cli, "1.20.0", 1_500)();
    expect(r).toMatchObject({ ok: false, incomplete: true });
    expect(r.detail.at(-1)).toMatch(/^team config set journeyMinCliVersion 9\.9\.9 did not exit/);
  }, 60_000);

  it("H1 ordinary row: liveDeps keeps both ETIMEDOUT and status 143; exitProblem, R4 and V1 read it as INCOMPLETE", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-gate-term-"));
    dirs.push(dir);
    writeFileSync(join(dir, "term.js"), 'process.on("SIGTERM",()=>process.exit(143));setInterval(()=>{},1000);\n');
    const live = liveDeps(dir, { PATH: process.env.PATH ?? "" }).exec(process.execPath, ["term.js"], { timeoutMs: 1_000 });
    expect(live.status).toBe(143);
    expect(live.error).toMatch(/^ETIMEDOUT/);
    expect(didNotExit(live)).toBe(true);
    expect(exitProblem("x", live)?.status).toBe("INCOMPLETE");
    expect(rowBuild(deps({ exec: () => live })).status).toBe("INCOMPLETE");
    const timedOutButZero = { status: 0, stdout: "1.20.0\n", stderr: "", error: "ETIMEDOUT: spawnSync node ETIMEDOUT" };
    expect(exitProblem("x", timedOutButZero)?.status).toBe("INCOMPLETE");
    expect(rowValidate(deps({ exec: () => ({ ...timedOutButZero, stdout: JSON.stringify({ data: { errorCount: 0 } }) }) }), "/x").status).toBe("INCOMPLETE");
    expect(rowSkillMirror(deps({ exec: () => timedOutButZero })).status).toBe("INCOMPLETE");
    expect(rowQuiet(deps({ exec: () => ({ status: 1, stdout: "", stderr: "", error: "ETIMEDOUT: x" }) })).status).toBe("INCOMPLETE");
    expect(rowTypecheck(deps({ files: { "scripts/release-gate/tsc-baseline.json": JSON.stringify({ diagnostics: [] }) }, exec: (cmd) => (cmd === "bash" ? ok() : { status: 0, stdout: "", stderr: "", error: "ETIMEDOUT: tsc" }) })).status).toBe("INCOMPLETE");
  }, 60_000);

  it("H1 V5: a setup that times out, traps SIGTERM and exits 143 is INCOMPLETE", () => {
    const s = scenario();
    const term = join(s.root, "term-setup.js");
    writeFileSync(term, 'process.on("SIGTERM",()=>process.exit(143));setInterval(()=>{},1000);\n');
    expect(liveSkillMarker(s, term, "1.20.0", 1_000)().status).toBe("INCOMPLETE");
  }, 60_000);

  it("F2 V5: a setup killed by a signal is INCOMPLETE", () => {
    const s = scenario();
    const killed = join(s.root, "killed.js");
    writeFileSync(killed, 'process.kill(process.pid, "SIGKILL");\n');
    expect(liveSkillMarker(s, killed, "1.20.0")().status).toBe("INCOMPLETE");
  });

  it("F2 R9: a server that cannot start answers with an error, it never hangs or throws", async () => {
    const s = scenario();
    const r = await liveMcpProbe(join(s.root, "no-such-cli.js"), s.root, { ...s.env }).toolsList();
    expect(r).toMatchObject({ error: expect.stringMatching(/exited \(1\) before answering/) });
  });

  it("V1, V2, V3 and V4 each FAIL on their own fault", () => {
    const base: VersionInputs = { version: "1.20.0", bin: "/x/cli.js", minSources: mins, journeyFence: fence(), skillMarker: marker() };
    const fails = (d: Deps, over: Partial<VersionInputs> = {}) => rowVersions(d, { ...base, ...over }).detail.filter((x) => x.startsWith("FAIL"));
    expect(fails(deps({ files: manifests("1.20.0"), execMap: exec("1.19.0") }))).toEqual([expect.stringMatching(/^FAIL V1/)]);
    expect(fails(deps({ files: { ...manifests("1.20.0"), ".codex-plugin/plugin.json": '{"version":"1.16.0"}' }, execMap: exec("1.20.0") }))).toEqual([expect.stringMatching(/^FAIL V2 \.codex-plugin/)]);
    expect(fails(deps({ files: manifests("1.20.0"), execMap: exec("1.20.0") }), { minSources: [{ file: "a.ts", now: 'export const OLD_MIN_CLI_VERSION = "1.9.0";', previous: 'export const OLD_MIN_CLI_VERSION = "1.8.0";' }] })).toEqual([expect.stringMatching(/^FAIL V3 OLD_MIN_CLI_VERSION 1\.9\.0 \(previous release 1\.8\.0\)/)]);
    expect(fails(deps({ files: manifests("1.20.0"), execMap: exec("1.20.0") }), { minSources: [{ file: "a.ts", now: 'export const NEW_MIN_CLI_VERSION = "1.19.0";', previous: "" }] })).toEqual([expect.stringMatching(/^FAIL V3 NEW_MIN_CLI_VERSION 1\.19\.0 is new/)]);
    expect(fails(deps({ files: manifests("1.20.0"), execMap: exec("1.20.0") }), { minSources: [{ file: "a.ts", now: 'export const X_MIN_CLI_VERSION = "1.21.0";', previous: null }] })).toEqual([expect.stringMatching(/^FAIL V3 X_MIN_CLI_VERSION 1\.21\.0 exceeds/)]);
    expect(fails(deps({ files: manifests("1.20.0"), execMap: exec("1.20.0") }), { journeyFence: fence(false) })).toEqual(["FAIL V4 fence broken"]);
    expect(fails(deps({ files: manifests("1.20.0"), execMap: exec("1.20.0", 2) }))).toEqual([expect.stringMatching(/^FAIL V6 validate: 2 error/)]);
  });
});

describe("T-570 slice 3: the gate's vitest worker pin", () => {
  it("the whole package, a rerun and a single file each carry --maxWorkers=4, and an extra argument cannot drop it", async () => {
    const { VITEST_WORKERS, vitestRunArgs } = await import("../../scripts/release-gate/live.js");
    expect(VITEST_WORKERS).toBe(4);
    for (const [files, extra] of [[null, []], [["test/a.test.ts"], ["--testTimeout=120000", "--hookTimeout=120000"]], [["test/b.test.ts"], []]] as const) {
      const args = vitestRunArgs(files, "/r/report.json", "/r/reporter.ts", extra);
      expect(args.filter((a) => a.startsWith("--maxWorkers"))).toEqual(["--maxWorkers=4"]);
      expect(args[0]).toBe("run");
      expect(args).toEqual(expect.arrayContaining(["--reporter=json", "--outputFile.json=/r/report.json", "--reporter=/r/reporter.ts", ...extra]));
    }
  });

  it("liveWholePackage's runVitest spawns with the pin, on the whole package and on a rerun (a stand-in vitest records its argv)", async () => {
    const { liveWholePackage } = await import("../../scripts/release-gate/live.js");
    const s = createScenario("worker-pin");
    try {
      const pkg = join(s.root, "pkg");
      const log = join(s.root, "argv.jsonl");
      mkdirSync(join(pkg, "node_modules", "vitest"), { recursive: true });
      writeFileSync(join(pkg, "node_modules", "vitest", "vitest.mjs"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
      const w = liveWholePackage(s, pkg, { sb1160Cli: "/nonexistent" });
      w.runVitest(null, []);
      w.runVitest(["test/x.test.ts"], ["--testTimeout=120000"]);
      const calls = readFileSync(log, "utf-8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
      expect(calls).toHaveLength(2);
      for (const c of calls) expect(c.filter((a) => a.startsWith("--maxWorkers"))).toEqual(["--maxWorkers=4"]);
      expect(calls[1]).toEqual(expect.arrayContaining(["test/x.test.ts", "--testTimeout=120000"]));
    } finally {
      disposeScenario(s);
    }
  });
});
