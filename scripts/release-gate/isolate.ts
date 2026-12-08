/**
 * T-570 gate change (2), plan v5 section II.1: the isolated subprocess runner.
 *
 * Isolated state is per SCENARIO and shared by that scenario's subprocesses (a
 * multi-step check keeps one HOME). A scenario owns a temp root holding a HOME
 * with DECOY client directories (`.claude`, `.codex` and a storybloq global
 * directory) seeded with files. DEVIATION from plan v5 II.1 ("any change is a
 * FAIL"), measured: the built CLI's own first command legitimately writes this
 * HOME (`.claude/settings.json` through the skill refresh, the storybloq
 * global directory's ownership and update records), so a whole-tree hash fails
 * every run. Instead: PROTECTED decoys (the Codex files and a canary the CLI
 * has no reason to read) must stay byte-identical, which is a FAIL otherwise;
 * every other change is REPORTED by path. The escape check proper is the
 * parent canary: each state-redirecting variable is set to a decoy in the
 * parent, and no subprocess may see it (`buildEnv` drops it). Observations of
 * the real directories are not made here: live clients legitimately change
 * them. NO_UPDATE_NOTIFIER is set, and no gate step runs npx or any other
 * resolver that could download: the SOURCE-BUILD phase makes no network
 * request. The registry phase (change 3) is the one place the network is
 * allowed, by name.
 *
 * Row-specific variables (`extraEnv`) are an explicit ALLOWLIST
 * (EXTRA_ENV_ALLOWED); everything else is refused, Node's startup variables
 * (NODE_OPTIONS and the like) included, so no row can preload code ahead of
 * the approved script.
 *
 * Every subprocess environment is built from an ALLOWLIST; everything else is
 * dropped, and the state-redirecting variables (HOME, CODEX_HOME, STORYBLOQ_*,
 * XDG_*, GIT_*, npm_config_*, CLAUDE_*) are set by the scenario or absent. The
 * binary is always an explicit path run with the current node, never a bare
 * `storybloq` from PATH.
 *
 * The runner never registers a real client, widens a permission, repairs a
 * board, or rewrites a baseline or the accepted list; `refuse` names the
 * actions that are recorded as blocked instead of performed.
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, lstatSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

/** Inherited variables a subprocess may see, by exact name or prefix (LC_). */
export const ENV_ALLOWLIST: readonly string[] = ["PATH", "LANG", "TERM", "TZ", "SHELL", "USER", "LOGNAME", "TMPDIR"];
const ALLOW_PREFIXES: readonly string[] = ["LC_"];

/** Prefixes and names that could redirect state; never inherited (the allowlist already drops them; this is the stated contract and the test's list). */
export const REDIRECTING: readonly string[] = ["HOME", "CODEX_HOME", "STORYBLOQ_", "XDG_", "GIT_", "npm_config_", "NPM_CONFIG_", "CLAUDE_"];

/** Names without a trailing underscore are exact; the others are prefixes (so HOMEBREW_PREFIX is not HOME). */
export function isRedirecting(name: string): boolean {
  return REDIRECTING.some((p) => (p.endsWith("_") ? name.startsWith(p) : name === p));
}

export interface Scenario {
  readonly root: string;
  readonly home: string;
  readonly env: Readonly<Record<string, string>>;
  /** sha256 per file under HOME at creation, by relative path. */
  readonly decoyFiles: Readonly<Record<string, string>>;
}

/** The only variables a row may add to a subprocess environment. */
export const EXTRA_ENV_ALLOWED: readonly string[] = ["RELEASE_GATE_RUNNER_ERRORS", "SB1160_CLI", "STORYBLOQ_COMPAT_REQUIRED", "STORYBLOQ_TEST_PACKAGE_ROOT"];

/**
 * Decoys whose change is REPORTED BY NAME (prefixed "NAMED") rather than among
 * the other changes: the refresh-ownership record at its legacy home path is
 * the file the T-577 A unisolated run rewrote (W1, 2026-12-07).
 */
export const NAMED_DECOYS: readonly string[] = [".claude/storybloq/refresh-ownership.json", "storybloq-global/refresh-ownership.json"];

/** Decoy paths the CLI must never change (relative to HOME). */
export const PROTECTED_DECOYS: readonly string[] = [".codex/config.toml", ".codex/auth.json", ".claude/release-gate-canary.json"];

/** Actions the gate never performs; a row that would need one records it as blocked or owed. */
export const REFUSED_ACTIONS = [
  "register a real client",
  "widen a permission",
  "repair a board",
  "update a baseline or the accepted list",
  "complete an owner row",
] as const;

const DECOYS: Readonly<Record<string, string>> = {
  ".claude/settings.json": '{"decoy":"claude"}\n',
  ".claude/skills/story/SKILL.md": "decoy skill\n",
  ".codex/config.toml": "# decoy codex\n",
  ".codex/auth.json": '{"decoy":"codex"}\n',
  ".claude/release-gate-canary.json": '{"decoy":"canary"}\n',
  ".claude/storybloq/refresh-ownership.json": '{"decoy":"legacy-ownership"}\n',
  "storybloq-global/refresh-ownership.json": '{"decoy":"global"}\n',
};

/** sha256 over every entry under `dir`: relative path, kind, mode bits and content (or link target). */
export function hashTree(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = lstatSync(p);
      const rel = relative(dir, p);
      if (st.isDirectory()) {
        h.update(`d ${rel} ${st.mode & 0o7777}\n`);
        walk(p);
      } else if (st.isSymbolicLink()) {
        h.update(`l ${rel} ${readlinkSync(p)}\n`);
      } else {
        h.update(`f ${rel} ${st.mode & 0o7777} ${st.size}\n`);
        h.update(readFileSync(p));
      }
    }
  };
  walk(dir);
  return h.digest("hex");
}

/** The subprocess environment: the allowlist from `parent`, then the scenario's own state variables. */
export function buildEnv(parent: NodeJS.ProcessEnv, own: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) {
    if (v === undefined) continue;
    if (ENV_ALLOWLIST.includes(k) || ALLOW_PREFIXES.some((p) => k.startsWith(p))) env[k] = v;
  }
  return { ...env, ...own };
}

export function createScenario(label: string, parent: NodeJS.ProcessEnv = process.env): Scenario {
  const root = mkdtempSync(join(tmpdir(), `release-gate-${label.replace(/[^a-z0-9-]/gi, "")}-`));
  const home = join(root, "home");
  for (const [rel, content] of Object.entries(DECOYS)) {
    mkdirSync(join(home, rel, ".."), { recursive: true });
    writeFileSync(join(home, rel), content);
  }
  for (const d of ["xdg-config", "xdg-cache", "xdg-data"]) mkdirSync(join(root, d), { recursive: true });
  const gitConfig = join(root, "gitconfig-empty");
  writeFileSync(gitConfig, "");
  const own: Record<string, string> = {
    HOME: home,
    CODEX_HOME: join(home, ".codex"),
    STORYBLOQ_GLOBAL_DIR: join(home, "storybloq-global"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    NO_UPDATE_NOTIFIER: "1",
  };
  return { root, home, env: buildEnv(parent, own), decoyFiles: fileHashes(home) };
}

/** sha256 of each regular file under `dir` (links and directories recorded by kind). */
export function fileHashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = lstatSync(p);
      const rel = relative(dir, p);
      if (st.isDirectory()) walk(p);
      else out[rel] = st.isSymbolicLink() ? `link:${readlinkSync(p)}` : createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

export interface DecoyCheck {
  /** FAIL reasons: a protected decoy changed or vanished. */
  readonly failures: readonly string[];
  /** Every other change, reported (added, changed, removed). */
  readonly changes: readonly string[];
}

export function verifyDecoys(s: Scenario): DecoyCheck {
  const now = fileHashes(s.home);
  const failures: string[] = [];
  const changes: string[] = [];
  for (const rel of PROTECTED_DECOYS) {
    if (now[rel] !== s.decoyFiles[rel]) failures.push(`isolation: the protected decoy ${rel} ${now[rel] === undefined ? "vanished" : "changed"}`);
  }
  for (const rel of new Set([...Object.keys(s.decoyFiles), ...Object.keys(now)])) {
    if (PROTECTED_DECOYS.includes(rel) || now[rel] === s.decoyFiles[rel]) continue;
    const kind = s.decoyFiles[rel] === undefined ? "added" : now[rel] === undefined ? "removed" : "changed";
    changes.push(`${NAMED_DECOYS.includes(rel) ? "NAMED " : ""}${kind}: ${rel}`);
  }
  return { failures, changes: changes.sort() };
}

export interface RunOptions {
  readonly cwd: string;
  readonly input?: string;
  readonly timeoutMs?: number;
  /** Scenario-specific additions (never a REDIRECTING name; refused if so). */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

/** Runs `node <bin> ...args` in the scenario. `bin` must be an absolute path to a script. */
export function runInScenario(s: Scenario, bin: string, args: readonly string[], opts: RunOptions): SpawnSyncReturns<string> {
  if (!bin.startsWith("/")) throw new Error(`isolation: the binary must be an explicit absolute path, got ${JSON.stringify(bin)}`);
  for (const k of Object.keys(opts.extraEnv ?? {})) {
    if (!EXTRA_ENV_ALLOWED.includes(k)) throw new Error(`isolation: a row may not set ${k} (row variables are an allowlist: ${EXTRA_ENV_ALLOWED.join(", ")})`);
  }
  return spawnSync(process.execPath, [bin, ...args], {
    cwd: opts.cwd,
    env: { ...s.env, ...(opts.extraEnv ?? {}) },
    input: opts.input,
    stdio: opts.input === undefined ? ["ignore", "pipe", "pipe"] : undefined,
    encoding: "utf-8",
    timeout: opts.timeoutMs ?? 120_000,
  });
}

export function disposeScenario(s: Scenario): void {
  rmSync(s.root, { recursive: true, force: true });
}
