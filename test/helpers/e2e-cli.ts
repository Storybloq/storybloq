/**
 * ISS-1091: shared isolation for every test that spawns a real `dist/cli.js`
 * subprocess. Before this helper, each e2e file rolled its own (inconsistent)
 * HOME override or none at all, so those subprocesses could read/write the
 * real developer machine's `~/.claude/skills`, Codex config/hooks, the
 * update-check cache, and the limit ledger -- and, on a machine where a
 * concurrent process invokes a different CLI version, race the skill-marker
 * refresh and leak a stderr notice into a test's captured output.
 *
 * `E2ECliFixture` owns a per-fixture scratch HOME/CODEX_HOME/
 * STORYBLOQ_GLOBAL_DIR/XDG_CONFIG_HOME and exposes `env()` for call sites with
 * their own spawn/stdin/signal/timeout semantics (MCP long-lived subprocess,
 * readiness polling, deliberately-open stdin, concurrent children). `runE2ECli`
 * is a convenience wrapper over the fixture for the simple
 * spawn-wait-inspect-output case.
 */
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assertFixtureCwd, GIT_ESCAPE_VARS } from "./git-fixture.js";

const pkgRoot = resolve(fileURLToPath(import.meta.url), "../../..");
export const CLI_PATH = join(pkgRoot, "dist", "cli.js");

export const PROTECTED_ENV_VARS = ["HOME", "USERPROFILE", "CODEX_HOME", "STORYBLOQ_GLOBAL_DIR", "XDG_CONFIG_HOME"] as const;

/**
 * Variables dropped from the INHERITED environment in env() (an explicit override still reaches the child). Each
 * one redirects git, npm or a state directory away from the fixture: git configuration injected or relocated past
 * GIT_CONFIG_GLOBAL (core.hooksPath, merge drivers), git repository and exec redirection the escape list does not
 * cover, npm's config, cache and prefix (exported by `npm test` and pointing at the real ~/.npm and ~/.npmrc), and
 * the XDG state, data and cache directories. Git and session identity variables are deliberately NOT listed.
 * env() then sets GIT_CONFIG_NOSYSTEM=1 as a fixture default (an override wins), so the system config stays unread,
 * and npm_config_update_notifier=false the same way, so npm asks no registry for a newer npm.
 * npm reads its config variables in any case and with - for _, so npm_config_* is matched in all those spellings.
 */
export const INHERITED_SCRUB = [
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CEILING_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_EXEC_PATH",
  "GIT_TEMPLATE_DIR",
  "npm_config_cache",
  "npm_config_userconfig",
  "npm_config_globalconfig",
  "npm_config_prefix",
  "npm_config_update_notifier",
  "XDG_STATE_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
] as const;
const SCRUB_NAMES = new Set(INHERITED_SCRUB.map((k) => (k.startsWith("npm_config_") ? k.toLowerCase() : k)));
/** True for an inherited variable env() drops: a listed name, an npm_config_* one in every spelling npm reads, or GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n. */
export function isInheritedScrub(key: string): boolean {
  if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) return true;
  if (key.toLowerCase().startsWith("npm_config_")) return SCRUB_NAMES.has(key.toLowerCase().replaceAll("-", "_"));
  return SCRUB_NAMES.has(key);
}

export interface E2ECapturedResult {
  stdout: string;
  stderr: string;
}

/** The three housekeeping side-effect notices `preCommandHousekeeping` can print to stderr (F6). */
const NOTICE_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "skill refresh", pattern: /refreshed skill files/ },
  { label: "codex mcp config refresh", pattern: /refreshed Codex Storybloq MCP config/ },
  { label: "codex hook refresh", pattern: /refreshed .*Codex hook entr/ },
];

export class E2ECliFixture {
  private readonly results: E2ECapturedResult[] = [];

  private constructor(
    readonly root: string,
    readonly home: string,
    readonly codexHome: string,
    readonly globalDir: string,
    readonly xdgConfigHome: string,
  ) {}

  static async create(): Promise<E2ECliFixture> {
    const root = await mkdtemp(join(tmpdir(), "storybloq-e2e-"));
    const home = join(root, "home");
    const codexHome = join(root, "codex-home");
    const globalDir = join(root, "global-dir");
    const xdgConfigHome = join(root, "xdg-config-home");
    // "Genuinely empty" means an EXISTING empty dir (P2) -- a nonexistent HOME
    // produces inconsistent behavior for code that expands ~ or writes without
    // mkdir -p, and would push mkdir-before-use onto every seeding call site.
    await Promise.all([mkdir(home, { recursive: true }), mkdir(codexHome, { recursive: true }), mkdir(globalDir, { recursive: true }), mkdir(xdgConfigHome, { recursive: true })]);
    return new E2ECliFixture(root, home, codexHome, globalDir, xdgConfigHome);
  }

  /**
   * Builds the env object for a subprocess. HOME/USERPROFILE/CODEX_HOME/
   * STORYBLOQ_GLOBAL_DIR/XDG_CONFIG_HOME are always the fixture's own scratch
   * paths -- `overrides` cannot widen the isolation boundary (F12: rejects any
   * attempt unconditionally, not just ones that resolve outside the fixture).
   */
  env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
    for (const key of PROTECTED_ENV_VARS) {
      if (Object.prototype.hasOwnProperty.call(overrides, key)) {
        throw new Error(
          `E2ECliFixture.env(): overriding ${key} is not permitted -- it is isolation-critical. ` +
            "Read it off the fixture instance instead (fixture.home / fixture.codexHome / " +
            "fixture.globalDir / fixture.xdgConfigHome).",
        );
      }
    }
    // ISS-1270: an ambient CLAUDE_CONFIG_DIR would outrank the fixture HOME for
    // Claude's config dir. Dropped from the inherited env only, so an explicit
    // override still reaches the child.
    const { CLAUDE_CONFIG_DIR: _ambientClaudeConfigDir, ...inherited } = process.env;
    // INHERITED_SCRUB: dropped from the inherited environment only, before the overrides are applied.
    for (const key of Object.keys(inherited)) if (isInheritedScrub(key)) delete inherited[key];
    const env: NodeJS.ProcessEnv = {
      ...inherited,
      // G1: the scrub drops an inherited GIT_CONFIG_NOSYSTEM / GIT_CONFIG_SYSTEM, so the child's git would read the
      // machine's real system configuration again. The fixture's default ignores it; an explicit override still wins.
      GIT_CONFIG_NOSYSTEM: "1",
      // A built CLI's pre-command housekeeping refreshes the update cache from the npm registry unless this is set,
      // and a fixture's global dir never holds a fresh cache: so by default no child contacts the registry. An
      // explicit override (NO_UPDATE_NOTIFIER: "" to re-enable) still wins.
      NO_UPDATE_NOTIFIER: "1",
      // npm's own notifier is separate: every npm command (an `npm root -g` behind housekeeping's ownership check,
      // an `npm test` baseline) starts an npm@latest check when the HOME's npm cache has no fresh stamp, and a
      // fixture HOME never has one. Off by default; an explicit override still wins.
      npm_config_update_notifier: "false",
      ...overrides,
      HOME: this.home,
      USERPROFILE: this.home,
      CODEX_HOME: this.codexHome,
      STORYBLOQ_GLOBAL_DIR: this.globalDir,
      XDG_CONFIG_HOME: this.xdgConfigHome,
    };
    // ISS-1220: a CLI subprocess runs git of its own. An inherited GIT_DIR (or
    // friend) would point that git at whatever repository the *parent* vitest
    // process belongs to -- the real checkout. Scrubbed here so every call
    // site using `fixture.env()` directly is covered, not just `runE2ECli`.
    // env() removes the escape variables ENTIRELY, inherited or explicit; only minimalEnv() accepts the contained form.
    for (const key of GIT_ESCAPE_VARS) delete env[key];
    return env;
  }

  /**
   * A MINIMAL environment: exactly the fixture's HOME, USERPROFILE, CODEX_HOME, STORYBLOQ_GLOBAL_DIR and
   * XDG_CONFIG_HOME, three settings that turn the update notifiers and node's coverage off, and the caller's `extra`;
   * nothing is inherited from the parent process. For call sites that must stay hermetic (no ambient
   * GIT_CONFIG_COUNT/KEY_N/VALUE_N or GIT_CONFIG_PARAMETERS, no client identity variables), so the caller names every
   * other variable the child sees, PATH included. `extra` cannot widen the isolation boundary: the protected keys are
   * refused, and a git escape variable (GIT_DIR, GIT_WORK_TREE, ...) is accepted only as a path contained in this
   * fixture's root (assertContainedGitPath); env() removes them entirely.
   */
  minimalEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    for (const key of PROTECTED_ENV_VARS) {
      if (Object.prototype.hasOwnProperty.call(extra, key)) {
        throw new Error(`E2ECliFixture.minimalEnv(): overriding ${key} is not permitted -- it is isolation-critical.`);
      }
    }
    // E2: env() removes the git escape variables; here they would come only from `extra`, so they are refused, or a
    // GIT_DIR or GIT_WORK_TREE could point the child's git at a real checkout behind a form the scanner trusts.
    for (const key of GIT_ESCAPE_VARS) {
      if (Object.prototype.hasOwnProperty.call(extra, key)) this.assertContainedGitPath(key, extra[key]!);
    }
    return {
      // As in env(): no child contacts the npm registry unless the caller says so (NO_UPDATE_NOTIFIER: "").
      NO_UPDATE_NOTIFIER: "1",
      npm_config_update_notifier: "false",
      // Node hands this process's coverage directory on to a child whose environment does not have this name.
      NODE_V8_COVERAGE: "",
      ...extra,
      HOME: this.home,
      USERPROFILE: this.home,
      CODEX_HOME: this.codexHome,
      STORYBLOQ_GLOBAL_DIR: this.globalDir,
      XDG_CONFIG_HOME: this.xdgConfigHome,
    };
  }

  /**
   * A git escape variable passed to minimalEnv() must name a path inside THIS fixture's own root (a decoy repository
   * a test builds there), never a real checkout: an absolute value with no ".." segment whose real path, resolved
   * through its longest existing prefix (symlinks followed, nothing created), is strictly inside the root's real path
   * by separator-aware containment. A relative value is refused because git would resolve it against the child's cwd.
   * An existing target must also be plain (I1, below): checked when minimalEnv() is called, not again at the spawn.
   */
  private assertContainedGitPath(key: string, value: string): void {
    const refuse = (why: string): never => {
      throw new Error(`E2ECliFixture.minimalEnv(): ${key} is not permitted -- ${why}; only a path inside this fixture's root is accepted.`);
    };
    if (!isAbsolute(value)) refuse("a relative path would be resolved against the child's cwd");
    if (value.split(/[\\/]/).includes("..")) refuse('a ".." segment');
    const rel = relative(realpathSync(this.root), realPrefix(value));
    if (rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) refuse("it would point git outside the fixture");
    // I1: path containment is not repository containment. Git follows some FILE CONTENTS to other places, so an
    // existing target must be a plain, self-contained one: a GIT_DIR or GIT_COMMON_DIR is a real directory (not a
    // `gitdir:` file) with no `commondir` and no `objects` symlink; no object store (theirs or GIT_OBJECT_DIRECTORY)
    // borrows through `info/alternates`. GIT_INDEX_FILE names a file whose content names no other repository, and
    // GIT_WORK_TREE a directory git only checks files out to. A path that does not exist yet has no content.
    const st = lstatSync(value, { throwIfNoEntry: false });
    if (st === undefined) return;
    const has = (...parts: string[]) => lstatSync(join(value, ...parts), { throwIfNoEntry: false }) !== undefined;
    if (key === "GIT_DIR" || key === "GIT_COMMON_DIR") {
      if (!st.isDirectory()) refuse("it is not a plain git directory (a gitfile can name a repository anywhere)");
      if (has("commondir")) refuse("its commondir file can name a repository anywhere");
      if (lstatSync(join(value, "objects"), { throwIfNoEntry: false })?.isSymbolicLink()) refuse("its objects directory is a symlink");
      if (has("objects", "info", "alternates")) refuse("its object store borrows through info/alternates");
    } else if (key === "GIT_OBJECT_DIRECTORY") {
      if (!st.isDirectory()) refuse("it is not a directory");
      if (has("info", "alternates")) refuse("its object store borrows through info/alternates");
    }
  }

  /** Registers a captured child result with the F6 notice-pattern registry. */
  recordResult(result: E2ECapturedResult): void {
    this.results.push(result);
  }

  /** Alias for recordResult (F8) -- call sites that already say "trackChild" in their own vocabulary use this name. */
  trackChild(result: E2ECapturedResult): void {
    this.recordResult(result);
  }

  /** F6: fails loudly if any recorded child emitted a housekeeping side-effect notice. */
  assertNoHousekeepingNotices(): void {
    for (const result of this.results) {
      const combined = `${result.stdout}\n${result.stderr}`;
      for (const { label, pattern } of NOTICE_PATTERNS) {
        if (pattern.test(combined)) {
          throw new Error(
            `E2ECliFixture: a recorded child emitted a ${label} notice. Housekeeping should never run ` +
              "against this fixture's isolated HOME/CODEX_HOME -- either the fixture's isolation has a " +
              "gap, or this call site isn't actually using fixture.env().\n" +
              `Matched output:\n${combined}`,
          );
        }
      }
    }
  }

  async cleanup(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }
}

/** `p` resolved through the real path of its longest existing prefix (symlinks followed; nothing is created). */
function realPrefix(p: string): string {
  let head = p;
  const rest: string[] = [];
  while (!existsSync(head)) {
    const parent = join(head, "..");
    if (parent === head) break;
    rest.unshift(head.slice(parent.length + 1));
    head = parent;
  }
  return join(existsSync(head) ? realpathSync(head) : head, ...rest);
}

export interface RunE2ECliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface RunE2ECliOptions {
  cwd?: string;
  input?: string;
  env?: Record<string, string>;
  timeout?: number;
}

/**
 * Convenience wrapper for the simple "spawn, wait for exit, inspect output"
 * case. Long-lived (MCP subprocess), readiness-polling, stdin-driven, or
 * signal-driven call sites keep their own spawn call and use `fixture.env()`
 * directly instead -- see the plan's Design section for why a single wrapper
 * can't serve every call site.
 */
export function runE2ECli(fixture: E2ECliFixture, args: string[], opts: RunE2ECliOptions = {}): RunE2ECliResult {
  // ISS-1220: scrubbing the environment is NOT sufficient on its own -- git
  // still discovers a repository by walking UP from cwd. Proven against this
  // checkout: with no GIT_* set, `git -C storybloq/test rev-parse
  // --git-common-dir` resolves to the production `.git`. So a CLI subprocess
  // whose cwd sits inside the repo can reach the real repository even fully
  // scrubbed, which is why the cwd is asserted here too.
  //
  // An OMITTED cwd is the dangerous case, not the safe one: spawnSync would
  // inherit process.cwd(), which under vitest is the real checkout. Guarding
  // only when a cwd was supplied would leave precisely that hole open, so the
  // default is the fixture's own temp root and the assertion is unconditional.
  const cwd = assertFixtureCwd(opts.cwd ?? fixture.root, "runE2ECli");
  const result = spawnSync("node", [CLI_PATH, ...args], {
    cwd,
    encoding: "utf-8",
    input: opts.input,
    // Every migrated call site's original helper explicitly ignored stdin
    // (`stdio: ["ignore", "pipe", "pipe"]`) to avoid a child blocking on an
    // open, never-closed stdin pipe. Verified directly (not assumed): explicit
    // stdio[0]="ignore" SUPPRESSES `input` entirely rather than being
    // overridden by it, so this must only apply when no input is given --
    // otherwise a caller's `opts.input` would silently reach the child as
    // nothing.
    stdio: opts.input === undefined ? ["ignore", "pipe", "pipe"] : undefined,
    env: fixture.env(opts.env),
    timeout: opts.timeout ?? 30_000,
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  fixture.recordResult({ stdout, stderr });
  // P4: spawnSync's `error` (ENOENT, timeout, ...) must surface loudly rather
  // than silently degrading to a null status with empty output -- otherwise
  // the failure shows up as a confusing downstream assertion mismatch instead
  // of the actual spawn error. Recorded first so partial output still reaches
  // the F6 notice registry even when the child never really ran.
  if (result.error) throw result.error;
  return { status: result.status, stdout, stderr };
}

/** Parses the stdout-only JSON envelope (fix direction d) -- stderr is never mixed into the parse. */
export function parseE2EJson<T = unknown>(result: RunE2ECliResult): T {
  return JSON.parse(result.stdout) as T;
}
