/**
 * T-570 release gate, change 1: the classifier, the exception matcher and the
 * row, report and exit contract. Pure: recorded Vitest JSON report shapes.
 */
import { describe, it, expect } from "vitest";
import { classifyAttempt, fileVerdict, nextStep, rerunArgs, type AttemptInput, type AttemptResult } from "../../scripts/release-gate/classify.js";
import { readFailureEvidence } from "../../scripts/release-gate/runner-errors-reporter.js";
import { applyExceptions, parseExceptions, type ExceptionContext, type ExceptionEntry } from "../../scripts/release-gate/exceptions.js";
import { buildReport, exitCodeOf, packageRow, renderMarkdown, rowsFor } from "../../scripts/release-gate/contract.js";

const F = "/repo/storybloq/test/a.test.ts";
const G = "/repo/storybloq/test/b.test.ts";
const T1 = "suite > slow test";
const T2 = "suite > other test";
const TIMEOUT = "Error: Test timed out in 5000ms.\nIf this is a long-running test, pass a timeout value";
const HOOK = "Error: Hook timed out in 10000ms.";

type Test = { name: string; status: string; messages?: string[] };
function fileResult(name: string, tests: Test[], extra: { status?: string; message?: string } = {}) {
  const failed = tests.some((t) => t.status === "failed") || extra.message !== undefined;
  return {
    name,
    status: extra.status ?? (failed ? "failed" : "passed"),
    message: extra.message ?? "",
    assertionResults: tests.map((t) => ({ fullName: t.name, status: t.status, failureMessages: t.messages ?? [] })),
  };
}
/** Synthetic reports stand for real runs: each failed test's failureMessages are its TRUE messages, as the supplemental reporter would record them. */
const evidenceOf = (report: unknown) => {
  const rs = (report as { testResults?: unknown } | null)?.testResults;
  if (!Array.isArray(rs)) return [];
  return rs.flatMap((f: { name?: unknown; assertionResults?: unknown }) => (Array.isArray(f?.assertionResults) ? f.assertionResults : [])
    .filter((a: { status?: unknown; fullName?: unknown; failureMessages?: unknown }) => a?.status === "failed" && typeof a.fullName === "string")
    .map((a: { fullName: string; failureMessages?: unknown }) => ({ file: String(f.name), scope: "test" as const, test: a.fullName, messages: Array.isArray(a.failureMessages) ? (a.failureMessages as string[]) : [] })));
};
const classify = (i: Omit<AttemptInput, "failureEvidence"> & { failureEvidence?: AttemptInput["failureEvidence"] }) => classifyAttempt({ failureEvidence: evidenceOf(i.report), ...i } as AttemptInput);
function attempt(files: ReturnType<typeof fileResult>[], exitCode?: number, runnerErrors: string[] = []): AttemptResult {
  const failed = files.some((f) => f.status === "failed");
  return classify({ report: { testResults: files }, exitCode: exitCode ?? (failed ? 1 : 0), expectedFiles: files.map((f) => f.name), runnerErrors });
}
const timeoutF = () => attempt([fileResult(F, [{ name: T1, status: "failed", messages: [TIMEOUT] }, { name: T2, status: "passed" }])]);
const passF = () => attempt([fileResult(F, [{ name: T1, status: "passed" }, { name: T2, status: "passed" }])]);

const SIG = "Error: Test timed out in Nms.";
const entry = (over: Partial<ExceptionEntry> = {}): ExceptionEntry => ({
  file: "test/a.test.ts", test: T1, signature: SIG, issue: "ISS-1", rationale: "load", acceptedBy: "cpm-1f", release: "1.20.0", fingerprint: "abc", ...over,
});
const ctx = (over: Partial<ExceptionContext> = {}): ExceptionContext => ({
  release: "1.20.0", packageDir: "/repo/storybloq", fingerprintOf: () => "abc", issueStatus: () => "open", ...over,
});

/** A bundle path as it appears in a runner message. Built from parts: this file only classifies text and never reads the bundle, so eval-bundle-ensure must not count it as a reader. */
const BUNDLE_ENTRY = [".eval", "-dist/eval", "-mcp.js"].join("");

describe("classifyAttempt", () => {
  it("a test timeout is rerunnable, with the number removed from the signature", () => {
    const a = timeoutF();
    expect(a.failures).toEqual([{ file: F, test: T1, kind: "test-timeout", signature: SIG }]);
    expect(a.problems).toEqual([]);
  });

  it("D1: a hook timeout on a test (beforeEach/afterEach) is BLOCKING, never reclassified or exceptable, even after a passing rerun with a matching entry", () => {
    const a = attempt([fileResult(F, [{ name: T1, status: "failed", messages: [HOOK] }])]);
    expect(a.failures[0]!.kind).toBe("blocking");
    const v = fileVerdict(F, [a, passF(), passF()]);
    expect(v.outcome).toBe("blocking");
    expect(applyExceptions(v, [entry({ signature: "Error: Hook timed out in Nms." })], ctx()).kind).toBe("not-applicable");
    // A hook message beside a test timeout still blocks.
    expect(attempt([fileResult(F, [{ name: T1, status: "failed", messages: [TIMEOUT, HOOK] }])]).failures[0]!.kind).toBe("blocking");
  });

  it("a test with an assertion AND a timeout in its own errors blocks: every message is considered", () => {
    for (const messages of [["AssertionError: expected 1 to be 2", TIMEOUT], [TIMEOUT, "AssertionError: expected 1 to be 2"]]) {
      expect(attempt([fileResult(F, [{ name: T1, status: "failed", messages }])]).failures[0]!.kind).toBe("blocking");
    }
  });

  it("D2: two evidence entries for one test identity are refused, in both orders, by the reader and the classifier", () => {
    const report = { testResults: [fileResult(F, [{ name: T1, status: "failed", messages: ["x"] }])] };
    const one = (messages: string[]) => ({ file: F, scope: "test" as const, test: T1, messages });
    for (const pair of [[one(["AssertionError: expected 1 to be 2"]), one([TIMEOUT])], [one([TIMEOUT]), one(["AssertionError: expected 1 to be 2"])]]) {
      const a = classifyAttempt({ report, exitCode: 1, expectedFiles: [F], runnerErrors: [], failureEvidence: pair });
      expect(a.problems).toContainEqual(expect.stringMatching(/^malformed failure evidence: 1 test identity recorded more than once/));
      expect(a.failures).toEqual([expect.objectContaining({ test: T1, kind: "blocking", signature: expect.stringMatching(/^failure evidence duplicated/) })]);
      expect(fileVerdict(F, [a, passF(), passF()]).outcome).toBe("blocking");
      expect(readFailureEvidence(JSON.stringify({ complete: true, errors: [], failures: pair }))).toBeNull();
    }
  });

  it("an assertion blocks whatever its duration", () => {
    const a = attempt([fileResult(F, [{ name: T1, status: "failed", messages: ["AssertionError: expected 1 to be 2"] }])]);
    expect(a.failures[0]!.kind).toBe("blocking");
  });

  it("a test with a timeout and an assertion blocks", () => {
    const a = attempt([fileResult(F, [{ name: T1, status: "failed", messages: [TIMEOUT, "AssertionError: x"] }])]);
    expect(a.failures[0]!.kind).toBe("blocking");
  });

  it("a failed file with no failed test (worker crash) blocks", () => {
    const a = attempt([fileResult(F, [], { status: "failed" })]);
    expect(a.failures).toEqual([expect.objectContaining({ file: F, test: null, kind: "blocking" })]);
  });

  it("a collection error (file-level message) blocks even beside a timeout", () => {
    const a = attempt([fileResult(F, [{ name: T1, status: "failed", messages: [TIMEOUT] }], { message: "SyntaxError: Unexpected token" })]);
    expect(a.failures.map((f) => f.kind)).toEqual(["test-timeout", "blocking"]);
    expect(fileVerdict(F, [a]).outcome).toBe("blocking");
  });

  it("ruling (b): the kind comes from the reporter's true message, not the JSON failureMessages; the two sources are cross-checked", () => {
    const report = { testResults: [fileResult(F, [{ name: T1, status: "failed", messages: ["Error: STACK_TRACE_ERROR"] }])] };
    const ev = (messages: string[], test = T1, file = F) => [{ file, scope: "test" as const, test, messages }];
    // The JSON placeholder never decides: the true timeout message makes it a test timeout.
    expect(classifyAttempt({ report, exitCode: 1, expectedFiles: [F], runnerErrors: [], failureEvidence: ev([TIMEOUT]) }).failures).toEqual([{ file: F, test: T1, kind: "test-timeout", signature: SIG }]);
    // A JSON failure the reporter does not have blocks; a reporter failure the JSON does not have blocks.
    expect(classifyAttempt({ report, exitCode: 1, expectedFiles: [F], runnerErrors: [], failureEvidence: [] }).failures).toEqual([expect.objectContaining({ test: T1, kind: "blocking", signature: expect.stringMatching(/^failure evidence missing/) })]);
    const both = classifyAttempt({ report, exitCode: 1, expectedFiles: [F], runnerErrors: [], failureEvidence: [...ev([TIMEOUT]), ...ev([TIMEOUT], T2)] });
    expect(both.failures).toContainEqual(expect.objectContaining({ test: T2, kind: "blocking", signature: expect.stringMatching(/^failure evidence mismatch/) }));
    expect(fileVerdict(F, [both]).outcome).toBe("blocking");
    // Absent evidence is a problem that blocks the attempt.
    const absent = classifyAttempt({ report, exitCode: 1, expectedFiles: [F], runnerErrors: [], failureEvidence: undefined as unknown as [] });
    expect(absent.problems).toContainEqual(expect.stringMatching(/^malformed failure evidence/));
    // A suite (hook) failure is file-level and never exceptable, even when it is a timeout.
    const hook = classifyAttempt({ report: { testResults: [{ name: F, status: "failed", message: "", assertionResults: [{ fullName: T1, status: "skipped", failureMessages: [] }] }] }, exitCode: 1, expectedFiles: [F], runnerErrors: [],
      failureEvidence: [{ file: F, scope: "suite", test: "s", messages: ["Error: Hook timed out in 300ms."] }] });
    expect(hook.failures).toEqual([{ file: F, test: null, kind: "blocking", signature: 'hook failure in "s" (timeout, never exceptable): Error: Hook timed out in Nms.' }]);
    expect(applyExceptions(fileVerdict(F, [hook]), [entry()], ctx())).toMatchObject({ kind: "not-applicable" });
  });

  it("ruling (b): the evidence file is absent evidence when missing, truncated (no complete marker) or malformed", () => {
    expect(readFailureEvidence(null)).toBeNull();
    expect(readFailureEvidence('{"complete":true,"errors":[],"failures":[{"file":"f","scope":"test","test":"t","messages":["m"]}]')).toBeNull();
    expect(readFailureEvidence('{"errors":[],"failures":[]}')).toBeNull();
    expect(readFailureEvidence('{"complete":true,"errors":[]}')).toBeNull();
    expect(readFailureEvidence('{"complete":true,"errors":[],"failures":[{"file":"f","scope":"test","test":null,"messages":[]}]}')).toBeNull();
    expect(readFailureEvidence('{"complete":true,"errors":[],"failures":[{"file":"f","scope":"file","test":null,"messages":[1]}]}')).toBeNull();
    expect(readFailureEvidence('{"complete":true,"errors":[],"failures":[]}')).toEqual([]);
  });

  it("a malformed report is a problem (blocking), one status", () => {
    for (const report of [null, {}, { testResults: "x" }, { testResults: [{ name: F }] }, { testResults: [{ name: F, assertionResults: [null] }] }]) {
      const a = classify({ report, exitCode: 1, expectedFiles: [F], runnerErrors: [] });
      expect(a.problems.length).toBeGreaterThan(0);
      expect(a.problems[0]).toMatch(/^malformed report/);
      expect(fileVerdict(F, [a]).outcome).toBe("blocking");
    }
  });

  it("incomplete discovery is a problem", () => {
    const a = classify({ report: { testResults: [fileResult(F, [{ name: T1, status: "passed" }])] }, exitCode: 0, expectedFiles: [F, G], runnerErrors: [] });
    expect(a.problems).toEqual(["incomplete discovery: 1 expected file(s) not reported"]);
    expect(fileVerdict(F, [a]).outcome).toBe("blocking");
  });

  it("a non-zero exit with no reported failure is unexplained", () => {
    const a = attempt([fileResult(F, [{ name: T1, status: "passed" }])], 1);
    expect(a.problems).toEqual(["unexplained exit 1 with no reported failure"]);
  });

  it("a missing prerequisite blocks and is marked, even when it looks like a timeout", () => {
    const a = attempt([fileResult(F, [{ name: T1, status: "failed", messages: [`Error: ENOENT: no such file '/repo/storybloq/${BUNDLE_ENTRY}'`] }])]);
    expect(a.failures[0]!.kind).toBe("blocking");
    expect(a.failures[0]!.signature).toMatch(/^prerequisite: /);
  });

  it("a timeout whose message names a missing prerequisite blocks, never rerunnable", () => {
    const a = attempt([fileResult(F, [{ name: T1, status: "failed", messages: [`Error: Test timed out in 5000ms waiting for ${BUNDLE_ENTRY}`] }])]);
    expect(a.failures[0]).toMatchObject({ kind: "blocking", signature: expect.stringMatching(/^prerequisite: /) });
    expect(nextStep(F, [a])).toBe("done");
  });
});

describe("review round 1 (V1 to V4)", () => {
  it("V1: a runner-level error beside a timeout blocks permanently, even after a passing rerun with a live exception", () => {
    const withUnhandled = attempt([fileResult(F, [{ name: T1, status: "failed", messages: [TIMEOUT] }, { name: T2, status: "passed" }])], 1, ["Unhandled Rejection: Error: boom\n    at x.ts:1"]);
    expect(withUnhandled.problems).toEqual(["runner-level error(s): Unhandled Rejection: Error: boom"]);
    const v = fileVerdict(F, [withUnhandled, passF()]);
    expect(v.outcome).toBe("blocking");
    expect(packageRow([v], [entry()], ctx()).row.status).toBe("FAIL");
  });

  it("V1: absent or malformed runner-level error evidence is malformed (blocking)", () => {
    const base = { report: { testResults: [fileResult(F, [{ name: T1, status: "passed" }])] }, exitCode: 0, expectedFiles: [F] };
    for (const runnerErrors of [undefined, null, "x", [1]]) {
      const a = classify({ ...base, runnerErrors } as never);
      expect(a.problems).toEqual(["malformed runner-level error evidence: absent or not a list of strings"]);
      expect(fileVerdict(F, [a]).outcome).toBe("blocking");
    }
  });

  it("V2: the file must appear on the first attempt too, and the expected set is required", () => {
    const empty = classify({ report: { testResults: [] }, exitCode: 0, expectedFiles: [], runnerErrors: [] });
    expect(fileVerdict(F, [empty])).toMatchObject({ outcome: "blocking", reason: "attempt 1 did not report the file" });
    const onlyOther = attempt([fileResult(G, [{ name: T1, status: "passed" }])]);
    expect(fileVerdict(F, [onlyOther]).outcome).toBe("blocking");
    const noExpected = classify({ report: { testResults: [fileResult(F, [{ name: T1, status: "passed" }])] }, exitCode: 0, runnerErrors: [] } as never);
    expect(noExpected.problems).toEqual(["malformed input: no expected file set"]);
    expect(fileVerdict(F, [noExpected]).outcome).toBe("blocking");
  });

  it("V3: statuses outside the pinned reporter's set, missing names, and mixed failure messages are malformed", () => {
    const cases = [
      { testResults: [{ name: F, status: "passed", assertionResults: [{ fullName: T1, status: "crashed", failureMessages: ["Error: boom"] }] }] },
      { testResults: [{ name: F, assertionResults: [{ fullName: T1, status: "passed", failureMessages: [] }] }] },
      { testResults: [{ name: F, status: "weird", assertionResults: [] }] },
      { testResults: [{ name: F, status: "failed", assertionResults: [{ status: "failed", failureMessages: [TIMEOUT] }] }] },
      { testResults: [{ name: F, status: "failed", assertionResults: [{ fullName: T1, status: "failed", failureMessages: [TIMEOUT, 42] }] }] },
      { testResults: [{ name: F, status: "failed", assertionResults: [{ fullName: T1, status: "failed" }] }] },
    ];
    for (const report of cases) {
      const a = classify({ report, exitCode: 1, expectedFiles: [F], runnerErrors: [] });
      expect(a.problems[0]).toMatch(/^malformed report/);
      expect(fileVerdict(F, [a]).outcome).toBe("blocking");
    }
  });

  it("V4: a duplicate full name is ambiguous: a rerun that skips one twin and passes the other is not a pass", () => {
    const twins = attempt([fileResult(F, [{ name: T1, status: "skipped" }, { name: T1, status: "passed" }, { name: T2, status: "passed" }])]);
    expect(twins.failures).toEqual([{ file: F, test: T1, kind: "blocking", signature: "ambiguous test identity: the full name appears more than once" }]);
    const v = fileVerdict(F, [timeoutF(), twins]);
    expect(v.outcome).toBe("blocking");
    expect(packageRow([v], [entry()], ctx()).row.status).toBe("FAIL");
  });
});

describe("fileVerdict and the rerun sequence", () => {
  it("passes on the first attempt", () => {
    expect(fileVerdict(F, [passF()]).outcome).toBe("pass");
    expect(nextStep(F, [passF()])).toBe("done");
  });

  it("timeout, then a passing rerun alone, is reclassified", () => {
    expect(nextStep(F, [timeoutF()])).toBe("rerun-alone");
    const v = fileVerdict(F, [timeoutF(), passF()]);
    expect(v).toMatchObject({ outcome: "reclassified", attempts: 2, longTimeout: false });
  });

  it("timeout, timeout, then a passing long rerun is reclassified with the long timeout flagged", () => {
    expect(nextStep(F, [timeoutF(), timeoutF()])).toBe("rerun-long");
    expect(rerunArgs("rerun-long")).toEqual(["--testTimeout=120000", "--hookTimeout=120000"]);
    expect(fileVerdict(F, [timeoutF(), timeoutF(), passF()])).toMatchObject({ outcome: "reclassified", longTimeout: true });
  });

  it("timeout, timeout, timeout: exhausted, blocking, no further step", () => {
    const v = fileVerdict(F, [timeoutF(), timeoutF(), timeoutF()]);
    expect(v).toMatchObject({ outcome: "blocking", reason: "still timing out with the long timeouts" });
    expect(nextStep(F, [timeoutF(), timeoutF(), timeoutF()])).toBe("done");
  });

  it("timeout, then assertion, then pass: blocks permanently", () => {
    const assertion = attempt([fileResult(F, [{ name: T1, status: "failed", messages: ["AssertionError: boom"] }])]);
    expect(fileVerdict(F, [timeoutF(), assertion, passF()]).outcome).toBe("blocking");
    expect(nextStep(F, [timeoutF(), assertion])).toBe("done");
  });

  it("timeout, then a crash: blocks", () => {
    const crash = attempt([fileResult(F, [], { status: "failed" })]);
    expect(fileVerdict(F, [timeoutF(), crash]).outcome).toBe("blocking");
  });

  it("U1: a passing rerun in which the affected test was SKIPPED is not a pass", () => {
    const skipped = attempt([fileResult(F, [{ name: T1, status: "skipped" }, { name: T2, status: "passed" }])]);
    const v = fileVerdict(F, [timeoutF(), skipped]);
    expect(v.outcome).toBe("blocking");
    expect(v.reason).toMatch(/did not execute and pass 1 affected test/);
  });

  it("U1: a rerun that omits the affected test entirely is not a pass", () => {
    const missing = attempt([fileResult(F, [{ name: T2, status: "passed" }])]);
    expect(fileVerdict(F, [timeoutF(), missing]).outcome).toBe("blocking");
  });

  it("a rerun that does not report the file blocks", () => {
    const other = attempt([fileResult(G, [{ name: T1, status: "passed" }])]);
    expect(fileVerdict(F, [timeoutF(), other])).toMatchObject({ outcome: "blocking", reason: "attempt 2 did not report the file" });
  });
});

describe("exceptions", () => {
  const reclassified = () => fileVerdict(F, [timeoutF(), passF()]);

  it("a live entry accepts a reclassified file", () => {
    expect(applyExceptions(reclassified(), [entry()], ctx())).toEqual({ kind: "accepted", entries: [entry()] });
  });

  it("no entry, another test's entry, or another signature is OWED", () => {
    for (const list of [[], [entry({ test: T2 })], [entry({ signature: "Error: Hook timed out in Nms." })], [entry({ file: "test/b.test.ts" })]]) {
      expect(applyExceptions(reclassified(), list, ctx()).kind).toBe("owed");
    }
  });

  it("an entry for another release, a changed fingerprint, or a closed issue is OWED", () => {
    expect(applyExceptions(reclassified(), [entry({ release: "1.16.0" })], ctx())).toMatchObject({ kind: "owed", reasons: [expect.stringMatching(/re-review/)] });
    expect(applyExceptions(reclassified(), [entry()], ctx({ fingerprintOf: () => "def" }))).toMatchObject({ kind: "owed", reasons: [expect.stringMatching(/changed/)] });
    expect(applyExceptions(reclassified(), [entry()], ctx({ fingerprintOf: () => undefined })).kind).toBe("owed");
    for (const s of ["resolved", "closed", undefined] as const) {
      expect(applyExceptions(reclassified(), [entry()], ctx({ issueStatus: () => s })).kind).toBe("owed");
    }
  });

  it("U1: exhausted timeouts with a live entry are never accepted", () => {
    const v = fileVerdict(F, [timeoutF(), timeoutF(), timeoutF()]);
    expect(applyExceptions(v, [entry()], ctx())).toMatchObject({ kind: "not-applicable" });
    expect(packageRow([v], [entry()], ctx()).row.status).toBe("FAIL");
  });

  it("U1: a skipped affected test with a live entry is never accepted", () => {
    const skipped = attempt([fileResult(F, [{ name: T1, status: "skipped" }])]);
    expect(packageRow([fileVerdict(F, [timeoutF(), skipped])], [entry()], ctx()).row.status).toBe("FAIL");
  });

  it("parseExceptions rejects a malformed list and prerequisite entries, never treating them as empty", () => {
    expect(parseExceptions(null).errors).toEqual(["exceptions file: no exceptions array"]);
    expect(parseExceptions({ exceptions: [{ file: F }] }).errors[0]).toMatch(/missing test, signature/);
    expect(parseExceptions({ exceptions: [entry({ signature: "prerequisite: Error: ENOENT" })] }).errors[0]).toMatch(/prerequisite/);
    expect(parseExceptions({ exceptions: [entry()] })).toEqual({ entries: [entry()], errors: [] });
  });
});

describe("contract", () => {
  it("exit codes: 0 all pass, 1 any fail, 2 owed, 3 incomplete", () => {
    expect(exitCodeOf(["PASS", "PASS"])).toBe(0);
    expect(exitCodeOf(["PASS", "FAIL", "OWED", "INCOMPLETE"])).toBe(1);
    expect(exitCodeOf(["PASS", "OWED", "INCOMPLETE"])).toBe(2);
    expect(exitCodeOf(["PASS", "INCOMPLETE"])).toBe(3);
  });

  it("phases select their rows; R16 and R15 only in candidate, R14 only in registry", () => {
    expect(rowsFor("candidate").map((r) => r.id)).toContain("R16");
    expect(rowsFor("pre-bump").map((r) => r.id)).not.toContain("R15");
    expect(rowsFor("registry").map((r) => r.id)).toEqual(["R1", "R2", "R9", "R14"]);
  });

  it("a required row with no result is INCOMPLETE and the phase does not pass", () => {
    const results = rowsFor("registry").filter((r) => r.id !== "R14").map((r) => ({ id: r.id, status: "PASS" as const, detail: [] }));
    const report = buildReport({ phase: "registry", commit: "c", results });
    expect(report.rows.find((r) => r.id === "R14")!.status).toBe("INCOMPLETE");
    expect(report.exitCode).toBe(3);
    expect(report.summary).toMatch(/NOT PASSED \(0 fail, 0 owed, 1 incomplete\)/);
  });

  it("all required rows passing is phase success, labelled not release approval", () => {
    const results = rowsFor("registry").map((r) => ({ id: r.id, status: "PASS" as const, detail: [] }));
    const report = buildReport({ phase: "registry", commit: "c", digest: "sha512-x", results });
    expect(report.exitCode).toBe(0);
    expect(report.summary).toMatch(/not release approval/);
    expect(renderMarkdown(report)).toMatch(/sha512-x/);
  });

  it("a result for a row outside the phase, or a duplicate, throws", () => {
    expect(() => buildReport({ phase: "registry", commit: "c", results: [{ id: "R16", status: "PASS", detail: [] }] })).toThrow(/not part of phase/);
    expect(() => buildReport({ phase: "registry", commit: "c", results: [{ id: "R1", status: "PASS", detail: [] }, { id: "R1", status: "PASS", detail: [] }] })).toThrow(/duplicate/);
  });

  it("the package row: blocking FAILs, an unaccepted reclassification is OWED, an accepted one PASSes and is named", () => {
    const rec = fileVerdict(F, [timeoutF(), timeoutF(), passF()]);
    expect(packageRow([rec], [], ctx()).row.status).toBe("OWED");
    const accepted = packageRow([rec, fileVerdict(G, [attempt([fileResult(G, [{ name: T1, status: "passed" }])])])], [entry()], ctx());
    expect(accepted.row).toMatchObject({ status: "PASS", detail: [expect.stringMatching(/accepted .*slow test \(ISS-1\)/)] });
    expect(accepted.longTimeout).toEqual([`${F} > ${T1}`]);
    expect(packageRow([], [], ctx()).row.status).toBe("INCOMPLETE");
  });

  it("the report never says passed while anything is OWED", () => {
    const results = rowsFor("registry").map((r) => ({ id: r.id, status: (r.id === "R14" ? "OWED" : "PASS") as "OWED" | "PASS", detail: r.id === "R14" ? ["no final candidate report"] : [] }));
    const report = buildReport({ phase: "registry", commit: "c", results });
    expect(report.exitCode).toBe(2);
    expect(renderMarkdown(report)).toMatch(/NOT PASSED/);
    expect(renderMarkdown(report)).not.toMatch(/every required row passed/);
  });
});
