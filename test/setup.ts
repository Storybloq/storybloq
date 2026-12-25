import { afterEach, afterAll, beforeEach } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareConfig, CONFIG_SNAPSHOT_BASENAME, PROBE_DIR_ENV, snapshotConfigAt, snapshotProductionConfig, type ConfigSnapshot } from "./helpers/git-config-tripwire.js";
import { clearIsolationViolation, recordedIsolationViolation } from "./helpers/git-fixture.js";
import { PROJECT_ROOT_ENV_VAR, LEGACY_PROJECT_ROOT_ENV_VAR } from "../src/core/project-root-shared.js";
import { useTestSupervisorEntry } from "./helpers/test-supervisor-entry.js";

// ISS-1497: setup reviews run the supervisor bundled from the current src, never dist's.
useTestSupervisorEntry();

const CLIENT_IDENTITY_ENV = [
  "STORYBLOQ_CLIENT",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
] as const;

function clearAmbientClientIdentity(): void {
  for (const key of CLIENT_IDENTITY_ENV) delete process.env[key];
}

/**
 * ISS-1220: strip git's repository-pointing variables from the WORKER'S OWN
 * environment, once per test file, exactly as the client-identity scrub above
 * does.
 *
 * `test/helpers/git-fixture.ts` scrubs the env it hands to each child, but it
 * only protects call sites that go through it. A survey found 75 direct
 * `execFileSync("git", ...)` calls in this suite that belong to no `git()`
 * helper (test/core/team-init, team-setup, reservation-check,
 * merge-driver-e2e's own setup, and others). Converting all of them would be a
 * large, risky diff across files this issue is not meant to touch; clearing
 * the variables at the source closes that escape route for every one of them,
 * for any spawn helper, and for any test added later.
 *
 * This covers the INHERITED-ENV route only. The upward-discovery route is
 * closed by the cwd assertion and GIT_CEILING_DIRECTORIES in the fixture
 * helper; those direct call sites already pass explicit temp fixture roots, so
 * discovery from them cannot climb into a real checkout.
 *
 * Cleared before each test rather than only once, so a test that sets one of
 * these deliberately cannot leak it into the next test. A test that needs one
 * sets it inside its own body, after this hook has run.
 */
const GIT_REPOSITORY_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
] as const;

function clearAmbientGitRepository(): void {
  for (const key of GIT_REPOSITORY_ENV) delete process.env[key];
}

/**
 * ISS-1305 (D9): a duet worker spawned in a directory with no ledger runs
 * with STORYBLOQ_PROJECT_ROOT set to the pen's board, and every process it
 * starts inherits it, this suite included. Discovery honours that variable
 * before any walk, so every discovering handler, and every built-CLI e2e
 * (whose env is this process's), would resolve the pen's REAL board from a
 * fixture and write real ledger files. Cleared at the source like the
 * variables above, before and after each test; a test that needs one sets it
 * in its own body.
 */
const PROJECT_ROOT_ENV = [PROJECT_ROOT_ENV_VAR, LEGACY_PROJECT_ROOT_ENV_VAR] as const;

function clearAmbientProjectRoot(): void {
  for (const key of PROJECT_ROOT_ENV) delete process.env[key];
}

// Test behavior must not depend on whether Vitest was launched by Claude Code,
// Codex, or a plain shell. Individual tests opt into client identity explicitly.
clearAmbientClientIdentity();
clearAmbientGitRepository();
clearAmbientProjectRoot();
// ISS-1270: storybloq resolves Claude's config dir from CLAUDE_CONFIG_DIR before
// HOME, so an inherited value would send every scratch-HOME test's writes to
// that directory. Cleared once per file, not per test: a test that sets it on
// purpose keeps it for its own duration.
delete process.env.CLAUDE_CONFIG_DIR;
// T-577 B: the same for every other config root the product resolves before HOME. With these absent, each falls back
// to a HOME-derived default (~/.codex, ~/.claude/storybloq), so a test that points HOME at a temp directory moves all
// of them with it; an inherited value would send an in-process write (the Codex skill refresh, the update cache, the
// ownership record) to the developer's own directories. A test that sets one on purpose keeps it for its duration.
delete process.env.CODEX_HOME;
delete process.env.STORYBLOQ_GLOBAL_DIR;
delete process.env.XDG_CONFIG_HOME;
// No in-process status call or spawned CLI fetches the npm registry: the update refresh is off unless a test
// re-enables it (update-check.test deletes it per row; a fixture child takes NO_UPDATE_NOTIFIER: "").
process.env.NO_UPDATE_NOTIFIER = "1";
// npm's own update notifier is separate: any npm child spawned in process with the inherited environment (a product
// `npm root -g` probe, an `npm test` baseline) would start an npm@latest check whenever the HOME's npm cache has no
// fresh stamp. Off for the suite; a test that needs it sets it for its own child. npm reads the name in any letter
// case and with - for _, and takes the last one, so every inherited spelling is removed first.
for (const name of Object.keys(process.env)) if (/^npm_config_update[-_]notifier$/i.test(name)) delete process.env[name];
process.env.npm_config_update_notifier = "false";
/**
 * Suite reliability: one real macrotask between tests. Vitest's runner moves from one synchronous test to the
 * next on microtasks only, so the worker never reads its RPC replies during a chain of synchronous tests; a chain
 * longer than vitest's 60 s RPC timeout ends in `[vitest-worker]: Timeout calling "onTaskUpdate"` (measured: one
 * 160 s block across 67 tests in t538-s5a-variants, alone). With this yield only a single test over 60 s can.
 * setImmediate is captured here, at load, before any test file runs: a test that leaves fake timers on (whose
 * default set fakes setImmediate) must not turn the yield into a hook timeout. The afterEach yield is registered
 * first in this file, so under vitest's default "stack" hook order it runs after every other afterEach of the run;
 * the runner stops running afterEach hooks once one throws, so the same yield also runs as the FIRST beforeEach of
 * every test, the fallback when an earlier cleanup failed.
 */
const realSetImmediate = globalThis.setImmediate;
const yieldOnce = (): Promise<void> => new Promise<void>((done) => { realSetImmediate(done); });
afterEach(yieldOnce);
beforeEach(yieldOnce);

beforeEach(clearAmbientClientIdentity);
afterEach(clearAmbientClientIdentity);
beforeEach(clearAmbientGitRepository);
afterEach(clearAmbientGitRepository);
beforeEach(clearAmbientProjectRoot);
afterEach(clearAmbientProjectRoot);

/**
 * ISS-1220: watch the real repository's git config for the duration of this
 * test file.
 *
 * The baseline is taken once per run by `e2e-acceptance-probe.global.ts` and
 * read from disk here. If that file is missing the baseline is computed
 * locally instead of skipping: a run that silently loses its tripwire is the
 * one case this must not allow, and one `git rev-parse` per worker is cheap.
 */
const PKG_ROOT = resolve(fileURLToPath(import.meta.url), "../..");

function baseline(): ConfigSnapshot | null {
  try {
    // Test-infra knob (same spirit as STORYBLOQ_E2E_PROBE_STRICT): lets this
    // wiring be proven by a child vitest run against a synthetic config,
    // instead of a test having to modify the real repository to prove the
    // afterAll fires. Never set in an ordinary run.
    const override = process.env.STORYBLOQ_ISS1220_CONFIG_PATH;
    if (override !== undefined && override !== "") return snapshotConfigAt(override);

    // ISS-1420: this run's own directory, from the global setup.
    const runDir = process.env[PROBE_DIR_ENV];
    const snapshotFile = runDir ? join(runDir, CONFIG_SNAPSHOT_BASENAME) : null;
    if (snapshotFile !== null && existsSync(snapshotFile)) {
      return JSON.parse(readFileSync(snapshotFile, "utf-8")) as ConfigSnapshot;
    }
    return snapshotProductionConfig(PKG_ROOT);
  } catch {
    // Not in a git repository (or git is unavailable): nothing to protect.
    return null;
  }
}

const configBaseline = baseline();

afterAll(() => {
  // A recorded isolation violation fails the file even when the throw itself
  // was swallowed by an `expect(...).toThrow()` that was written for an
  // ordinary git error. The guard must not be defeatable by a catch.
  const violation = recordedIsolationViolation();
  // Cleared immediately: a worker is reused across test files, and globalThis
  // outlives the module registry, so a violation left set would fail every
  // later file in that worker as a cascade and hide which file was at fault.
  clearIsolationViolation();
  if (violation !== undefined) {
    throw new Error(
      `ISS-1220: a fixture attempted to run git outside a temp root during this file.\n${violation}`,
    );
  }

  if (configBaseline === null) return;
  const failure = compareConfig(configBaseline, `test file: ${expandCurrentFile()}`);
  if (failure !== null) throw new Error(failure);
});

/** Best-effort name of the file being torn down, for the failure message. */
function expandCurrentFile(): string {
  return process.env.VITEST_WORKER_ID !== undefined
    ? `worker ${process.env.VITEST_WORKER_ID}`
    : "unknown";
}
