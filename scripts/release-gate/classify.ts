/**
 * T-570 release gate, change 1: the failure classifier.
 *
 * Classifies one test-run ATTEMPT from the Vitest JSON reporter's own error
 * information, never from elapsed time. The same classifier runs on every
 * attempt (the whole run and each rerun). Only two kinds are rerunnable: a
 * test timeout and a hook timeout. Everything else blocks: an assertion of any
 * duration, any other error, a file-level error (a worker crash or a
 * collection error), a missing or malformed report, files that were expected
 * but not reported, a non-zero exit that the reported failures do not
 * explain, and any failure caused by a missing prerequisite (a build, the
 * evaluation bundle, a pinned dist).
 *
 * Pure: no subprocesses, no file system. The runner (change 2) feeds it.
 */

export type FailureKind = "test-timeout" | "hook-timeout" | "blocking";

export interface TestFailure {
  readonly file: string;
  /** The full test name; null for a file-level failure (crash, collection error). */
  readonly test: string | null;
  readonly kind: FailureKind;
  /** Normalised first line: numbers removed, capped. */
  readonly signature: string;
}

export interface AttemptInput {
  /** The parsed Vitest JSON report, or anything (a malformed report blocks). */
  readonly report: unknown;
  readonly exitCode: number;
  /** Files the run was asked to cover; any not reported is incomplete discovery. */
  readonly expectedFiles?: readonly string[];
}

export interface AttemptResult {
  readonly failures: readonly TestFailure[];
  /** Problems with the attempt as a whole; any one blocks. */
  readonly problems: readonly string[];
  /** Files the report covered. */
  readonly files: readonly string[];
  /** Per file, each test's reported status by full name ("passed", "failed", "skipped", "pending", "todo"). */
  readonly statuses: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

const TEST_TIMEOUT = /^(?:Error: )?Test timed out in \d+ ?ms/;
const HOOK_TIMEOUT = /^(?:Error: )?Hook timed out in \d+ ?ms/;
/** A missing build, evaluation bundle or pinned dist: never rerunnable, never an exception. */
const PREREQUISITE = /\.eval-dist\b|eval-mcp\.js|Cannot find module ['"][^'"]*\/dist\/|ENOENT[^\n]*\/dist\/|SB1160_CLI/;

export function signatureOf(message: string): string {
  const first = (message.split("\n").find((l) => l.trim() !== "") ?? "").trim();
  return first.replace(/\d+/g, "N").slice(0, 200);
}

function kindOf(messages: readonly string[]): FailureKind {
  if (messages.length === 0) return "blocking";
  if (messages.some((m) => PREREQUISITE.test(m))) return "blocking";
  if (messages.every((m) => TEST_TIMEOUT.test(m.trim()))) return "test-timeout";
  if (messages.every((m) => HOOK_TIMEOUT.test(m.trim()))) return "hook-timeout";
  return "blocking";
}

export function isPrerequisiteSignature(signature: string): boolean {
  return signature.startsWith("prerequisite: ");
}

export function classifyAttempt(input: AttemptInput): AttemptResult {
  const problems: string[] = [];
  const failures: TestFailure[] = [];
  const report = input.report as { testResults?: unknown } | null;
  if (report === null || typeof report !== "object" || !Array.isArray(report.testResults)) {
    return { failures, problems: ["malformed report: no testResults array"], files: [], statuses: {} };
  }
  const files: string[] = [];
  const statuses: Record<string, Record<string, string>> = {};
  for (const raw of report.testResults as unknown[]) {
    const r = raw as { name?: unknown; status?: unknown; message?: unknown; assertionResults?: unknown };
    if (r === null || typeof r !== "object" || typeof r.name !== "string" || !Array.isArray(r.assertionResults)) {
      problems.push("malformed report: a test result without a name or assertion list");
      continue;
    }
    const file = r.name;
    files.push(file);
    const fileStatuses: Record<string, string> = (statuses[file] ??= {});
    let failedTests = 0;
    for (const a of r.assertionResults as unknown[]) {
      const t = a as { fullName?: unknown; status?: unknown; failureMessages?: unknown };
      if (t === null || typeof t !== "object" || typeof t.status !== "string") {
        problems.push(`malformed report: an assertion result in ${file}`);
        continue;
      }
      const name = typeof t.fullName === "string" ? t.fullName : "(unnamed test)";
      fileStatuses[name] = t.status;
      if (t.status !== "failed") continue;
      failedTests++;
      const messages = Array.isArray(t.failureMessages) ? t.failureMessages.filter((m): m is string => typeof m === "string") : [];
      const kind = kindOf(messages);
      const prereq = messages.some((m) => PREREQUISITE.test(m));
      failures.push({
        file,
        test: name,
        kind,
        signature: (prereq ? "prerequisite: " : "") + signatureOf(messages[0] ?? "no failure message"),
      });
    }
    const fileMessage = typeof r.message === "string" ? r.message.trim() : "";
    // A failed file with no failed test (a worker crash, a collection error), or any file-level message: blocking.
    if (fileMessage !== "" || (r.status === "failed" && failedTests === 0)) {
      const prereq = PREREQUISITE.test(fileMessage);
      failures.push({ file, test: null, kind: "blocking", signature: (prereq ? "prerequisite: " : "") + signatureOf(fileMessage || "file failed with no failed test (crash or collection error)") });
    }
  }
  if (input.expectedFiles !== undefined) {
    const seen = new Set(files);
    const missing = input.expectedFiles.filter((f) => !seen.has(f));
    if (missing.length > 0) problems.push(`incomplete discovery: ${missing.length} expected file(s) not reported`);
  }
  if (input.exitCode !== 0 && failures.length === 0 && problems.length === 0) problems.push(`unexplained exit ${input.exitCode} with no reported failure`);
  return { failures, problems, files, statuses };
}

export type NextStep = "done" | "rerun-alone" | "rerun-long";

export type FileOutcome =
  /** Passed on the first attempt. */
  | "pass"
  /** Failed only with recognised timeouts and then passed on a rerun: needs an accepted exception. */
  | "reclassified"
  /** Blocked: a non-timeout failure on some attempt, an attempt problem, or still failing after the long rerun. */
  | "blocking";

export interface FileVerdict {
  readonly file: string;
  readonly outcome: FileOutcome;
  /** Attempts considered, including the whole run. */
  readonly attempts: number;
  /** True when the file passed only with the long timeouts. */
  readonly longTimeout: boolean;
  /** Every failure seen for this file on any attempt. */
  readonly failures: readonly TestFailure[];
  readonly reason: string;
}

/**
 * The verdict for one file from its attempts in order: attempt 0 is the whole
 * run, then the file alone at the default timeouts, then alone with the long
 * timeouts. An attempt that did not report the file counts as a problem for it.
 */
export function fileVerdict(file: string, attempts: readonly AttemptResult[]): FileVerdict {
  const seen: TestFailure[] = [];
  for (let i = 0; i < attempts.length; i++) {
    const a = attempts[i]!;
    const mine = a.failures.filter((f) => f.file === file);
    seen.push(...mine);
    const base = { file, attempts: i + 1, failures: seen };
    if (a.problems.length > 0) return { ...base, outcome: "blocking", longTimeout: false, reason: `attempt ${i + 1}: ${a.problems.join("; ")}` };
    if (i > 0 && !a.files.includes(file)) return { ...base, outcome: "blocking", longTimeout: false, reason: `attempt ${i + 1} did not report the file` };
    const blocking = mine.find((f) => f.kind === "blocking");
    if (blocking) return { ...base, outcome: "blocking", longTimeout: false, reason: `attempt ${i + 1}: ${blocking.test ?? "file-level"}: ${blocking.signature}` };
    if (mine.length === 0) {
      if (i === 0) return { ...base, outcome: "pass", longTimeout: false, reason: "passed" };
      // U1: a rerun counts only when it is a COMPLETE SUCCESSFUL run of the file: every test that
      // failed on an earlier attempt executed and passed on it. Skipped, todo or pending is not executed.
      const now = a.statuses[file] ?? {};
      const affected = [...new Set(seen.map((f) => f.test).filter((t): t is string => t !== null))];
      const notRun = affected.filter((t) => now[t] !== "passed");
      if (notRun.length > 0) return { ...base, outcome: "blocking", longTimeout: false, reason: `attempt ${i + 1} did not execute and pass ${notRun.length} affected test(s): ${notRun.join("; ")}` };
      return { ...base, outcome: "reclassified", longTimeout: i >= 2, reason: `timeouts on attempt 1, passed on attempt ${i + 1}` };
    }
  }
  return { file, attempts: attempts.length, failures: seen, outcome: "blocking", longTimeout: false, reason: attempts.length >= 3 ? "still timing out with the long timeouts" : "timeouts not yet rerun" };
}

/** What the runner should do next for a file, from its attempts so far. */
export function nextStep(file: string, attempts: readonly AttemptResult[]): NextStep {
  const v = fileVerdict(file, attempts);
  if (v.outcome !== "blocking" || v.reason !== "timeouts not yet rerun") return "done";
  return attempts.length === 1 ? "rerun-alone" : "rerun-long";
}

/** The extra arguments for a rerun: hook timeouts are not raised by --testTimeout. */
export function rerunArgs(step: NextStep): string[] {
  if (step === "rerun-long") return ["--testTimeout=120000", "--hookTimeout=120000"];
  return [];
}
