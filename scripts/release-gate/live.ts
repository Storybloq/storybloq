/**
 * T-570 gate change (4): the LIVE runners behind R6 (the whole package) and
 * R13 (the T-577 dependency), and the exception context's live lookups.
 *
 * Vitest runs as `node node_modules/vitest/vitest.mjs` (never npx) in the
 * scenario, with the pinned JSON reporter AND the supplemental runner-error
 * reporter. One exit rule: a run that did not exit (didNotExit) yields NO
 * report and NO runner-error evidence, which the classifier blocks on.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { RowResult } from "./contract.js";
import { isPackageRelative, type ExceptionContext } from "./exceptions.js";
import { runInScenario, type Scenario } from "./isolate.js";
import { readFailureEvidence, readRunnerErrors, RUNNER_ERRORS_ENV } from "./runner-errors-reporter.js";
import { didNotExit, exitProblem, type ExecResult, type VitestRun, type WholePackageDeps } from "./rows.js";

export const LOCAL_VITEST = "node_modules/vitest/vitest.mjs";
export const RUNNER_ERRORS_REPORTER = "scripts/release-gate/runner-errors-reporter.ts";

/**
 * T-570 slice 3: every vitest run the gate makes (the whole package, each rerun,
 * R13's file) uses four workers. Measured (W1, 2026-12-07): the 22 files that
 * timed out or failed on timing in the first pre-bump run failed 4 times at the
 * default worker count (load 9.1) and 0 times at four (load 13.9).
 */
export const VITEST_WORKERS = 4;

/** The argument list of one gate vitest run; the worker pin is always present. */
export function vitestRunArgs(files: readonly string[] | null, report: string, reporter: string, extraArgs: readonly string[]): string[] {
  return ["run", ...(files ?? []), `--maxWorkers=${VITEST_WORKERS}`, "--reporter=json", `--outputFile.json=${report}`, `--reporter=${reporter}`, ...extraArgs];
}

const asExec = (r: ReturnType<typeof runInScenario>): ExecResult => ({
  status: r.status,
  stdout: String(r.stdout ?? ""),
  stderr: String(r.stderr ?? ""),
  ...(r.error ? { error: `${(r.error as NodeJS.ErrnoException).code ?? r.error.name}: ${r.error.message}` } : {}),
});

/**
 * The live whole-package deps. `compat` carries the verified published 1.16.0
 * CLI path; SB1160_CLI and STORYBLOQ_COMPAT_REQUIRED=1 go to every run.
 */
export function liveWholePackage(s: Scenario, pkgDir: string, compat: { sb1160Cli: string }, timeoutMs = 3_600_000): WholePackageDeps {
  const vitest = join(pkgDir, LOCAL_VITEST);
  const extraEnv = { SB1160_CLI: compat.sb1160Cli, STORYBLOQ_COMPAT_REQUIRED: "1" };
  return {
    listFiles: () => {
      const out = join(mkdtempSync(join(s.root, "list-")), "files.json");
      const r = asExec(runInScenario(s, vitest, ["list", "--filesOnly", `--json=${out}`], { cwd: pkgDir, timeoutMs: 600_000, extraEnv }));
      if (exitProblem("vitest list", r) !== null || !existsSync(out)) return null;
      try {
        const files = (JSON.parse(readFileSync(out, "utf-8")) as { file?: unknown }[]).map((f) => f.file);
        return files.every((f): f is string => typeof f === "string") ? files : null;
      } catch {
        return null;
      }
    },
    runVitest: (files, extraArgs): VitestRun => {
      const dir = mkdtempSync(join(s.root, "run-"));
      const report = join(dir, "report.json");
      const errors = join(dir, "runner-errors.json");
      const r = asExec(runInScenario(s, vitest, vitestRunArgs(files, report, join(pkgDir, RUNNER_ERRORS_REPORTER), extraArgs), {
        cwd: pkgDir, timeoutMs, extraEnv: { ...extraEnv, [RUNNER_ERRORS_ENV]: errors },
      }));
      // A run that did not exit gives no evidence at all: no report, no runner-error list (both block).
      if (didNotExit(r)) return { report: null, exitCode: 1, runnerErrors: null, failureEvidence: null };
      let parsed: unknown = null;
      try {
        parsed = existsSync(report) ? JSON.parse(readFileSync(report, "utf-8")) : null;
      } catch {
        parsed = null;
      }
      return { report: parsed, exitCode: r.status!, runnerErrors: readRunnerErrors(existsSync(errors) ? readFileSync(errors, "utf-8") : null), failureEvidence: readFailureEvidence(existsSync(errors) ? readFileSync(errors, "utf-8") : null) };
    },
  };
}

/** The exception context's live lookups: a test file's sha256, and an issue's status from the candidate's own ledger. */
export function liveExceptionContext(pkgDir: string, release: string, storyDir = join(pkgDir, "..", ".story")): ExceptionContext {
  return {
    release,
    // Vitest names files by their real path (/tmp is /private/tmp on macOS), so the package directory is too.
    packageDir: existsSync(pkgDir) ? realpathSync(pkgDir) : pkgDir,
    // The entry's package-relative path only (exceptions.ts, File identity); anything else has no fingerprint.
    fingerprintOf: (file) => {
      if (!isPackageRelative(file)) return undefined;
      const p = join(pkgDir, file);
      return existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : undefined;
    },
    issueStatus: (issue) => {
      const dir = join(storyDir, "issues");
      if (!existsSync(dir)) return undefined;
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const o = JSON.parse(readFileSync(join(dir, name), "utf-8")) as { id?: string; displayId?: string; status?: string };
          if (o.id === issue || o.displayId === issue) return o.status as ReturnType<ExceptionContext["issueStatus"]>;
        } catch {
          /* a malformed issue file is not this issue */
        }
      }
      return undefined;
    },
  };
}

/** T-577's landed commits (first-parent on main, 2026-12-07), oldest first. */
export const T577_COMMITS: readonly string[] = [
  "b17b01ac", "8fb553d7", "2f050468", "21153eb2", "d4043333", "df70e454", "a113a5f3", "7dedd7a7", "bcf902b5", "c322f22b",
];
/** T-577 D's scripted topology (the reference federation through the isolated CLI). */
export const T577_TOPOLOGY_TEST = "test/cli/commands/node-federation.e2e.test.ts";

/**
 * R13: every T-577 commit is an ancestor of HEAD, and the topology test file
 * passes alone with no runner-level error.
 */
export function rowT577(git: (args: readonly string[]) => ExecResult, runFile: (file: string) => VitestRun): RowResult {
  const missing: string[] = [];
  for (const c of T577_COMMITS) {
    const r = git(["merge-base", "--is-ancestor", c, "HEAD"]);
    if (didNotExit(r)) return { id: "R13", status: "INCOMPLETE", detail: [`git merge-base did not exit for ${c}`] };
    if (r.status === 1) missing.push(c);
    else if (r.status !== 0) return { id: "R13", status: "INCOMPLETE", detail: [`git merge-base --is-ancestor ${c} HEAD exited ${r.status}: ${r.stderr.trim().split("\n")[0] ?? ""}`] };
  }
  if (missing.length > 0) return { id: "R13", status: "FAIL", detail: [`T-577 commits not on the candidate: ${missing.join(", ")}`] };
  const run = runFile(T577_TOPOLOGY_TEST);
  const rep = run.report as { numTotalTests?: number; numPassedTests?: number; success?: boolean } | null;
  if (rep === null || run.runnerErrors === null) return { id: "R13", status: "INCOMPLETE", detail: [`${T577_TOPOLOGY_TEST}: no report or no runner-error evidence`] };
  if (run.exitCode !== 0 || run.runnerErrors.length > 0 || rep.success !== true || !rep.numTotalTests || rep.numPassedTests !== rep.numTotalTests) {
    return { id: "R13", status: "FAIL", detail: [`${T577_TOPOLOGY_TEST}: exit ${run.exitCode}, ${rep.numPassedTests ?? 0} of ${rep.numTotalTests ?? 0} passed, ${run.runnerErrors.length} runner error(s)`] };
  }
  return { id: "R13", status: "PASS", detail: [`${T577_COMMITS.length} T-577 commits on the candidate`, `${T577_TOPOLOGY_TEST}: ${rep.numPassedTests} of ${rep.numTotalTests} passed`] };
}
