/**
 * ISS-1408: `claude plugin validate`, run against one named client so that a
 * stale claude earlier on PATH can never stand in for it. The client is
 * STORYBLOQ_TEST_CLAUDE when set (an absolute path), else the claude installed
 * beside the node running the tests; PATH is never searched. Its links are
 * resolved, and it must be in an installation this suite already runs code
 * from (installations, below), where only its owner can put a file in its
 * place (forOthers); that same file is then executed. Its version is
 * read before validation. A failure names the path, its version and what
 * validate printed, since a bare execFileSync failure reports only "Command
 * failed".
 */

import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { E2ECliFixture } from "./e2e-cli.js";

/**
 * The version this suite was proven against, not a researched minimum: the
 * failure ISS-1408 guards is an older client shadowing a current one. Raising
 * it is a deliberate edit.
 */
export const MIN_CLAUDE_VERSION = "2.1.303";

export const CLAUDE_PATH_ENV = "STORYBLOQ_TEST_CLAUDE";

export interface Claude {
  readonly path: string;
  readonly version: string;
}
type NotFound = { readonly found: false; readonly reason: string };
export type ClaudeResolution = (Claude & { readonly found: true }) | NotFound;

function firstLine(text: string): string {
  return text.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";
}

function atLeast(version: string, floor: string): boolean {
  const a = version.split(".").map((part) => parseInt(part, 10));
  const b = floor.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Where a client may be: the directory of the node running the tests, the packages npm installed for that node, and
 * this package's own node_modules (where a client of one version can be installed for a run). An override is
 * inherited, so it could lead anywhere, a real ~/.claude included.
 */
function installations(nodePath: string): readonly string[] {
  const bin = dirname(nodePath);
  return [bin, join(bin, "..", "lib", "node_modules"), join(dirname(fileURLToPath(import.meta.url)), "..", "..", "node_modules")];
}

/** The way from `dir` to the file `realPath`: that directory, each one below it on the way, and the file. Undefined when it is not in `dir`. */
function wayTo(dir: string, realPath: string): readonly string[] | undefined {
  if (!existsSync(dir)) return undefined;
  const root = realpathSync(dir);
  const rel = relative(root, realPath);
  if (rel === "" || isAbsolute(rel) || rel.split(sep)[0] === "..") return undefined;
  const names = rel.split(sep);
  return [root, ...names.map((_, i) => join(root, ...names.slice(0, i + 1)))];
}

/**
 * Why somebody else can decide what is at `path`, or null: it belongs to neither the user who runs the tests nor root, or
 * its mode lets others write. That is asked of every part of the way to a client, before the client is started. What is
 * above the installation is not looked at, and neither are access lists (ACLs). Windows has no such owner and mode.
 */
function forOthers(path: string): string | null {
  const me = process.getuid?.();
  if (me === undefined) return null;
  const { uid, mode } = statSync(path);
  if (uid !== 0 && uid !== me) return `belongs to another user (uid ${uid})`;
  return (mode & 0o022) === 0 ? null : `is writable by other users (mode ${(mode & 0o777).toString(8)})`;
}

/**
 * Names the client WITHOUT starting it (T-577 B): STORYBLOQ_TEST_CLAUDE when set, else the claude beside node, links
 * resolved. It only looks at the file, so a probe at collection launches nothing. Every problem but "nothing found"
 * throws, as resolveClaude does.
 */
export function locateClaude(env: NodeJS.ProcessEnv, nodePath: string = process.execPath): { readonly found: true; readonly path: string } | NotFound {
  const configured = env[CLAUDE_PATH_ENV];
  const besideNode = join(dirname(nodePath), "claude");
  let named = besideNode;
  let label = besideNode;
  if (configured !== undefined && configured !== "") {
    if (!isAbsolute(configured)) throw new Error(`${CLAUDE_PATH_ENV} must be an absolute path, got "${configured}"`);
    named = configured;
    label = `${CLAUDE_PATH_ENV}=${configured}`;
  } else if (!existsSync(besideNode)) {
    return { found: false, reason: `no claude: ${CLAUDE_PATH_ENV} is unset and ${besideNode} does not exist (PATH is not searched)` };
  }
  if (!existsSync(named)) throw new Error(`${label} is not an executable file`);
  const path = realpathSync(named);
  const allowed = installations(nodePath);
  const way = allowed.map((dir) => wayTo(dir, path)).find((parts) => parts !== undefined);
  if (way === undefined) throw new Error(`${label} leads to ${path}, outside the installations this suite runs code from (${allowed.join(", ")})`);
  for (const part of way) {
    const why = forOthers(part);
    if (why !== null) throw new Error(`${label} leads to ${path}, but ${part} ${why}`);
  }
  if (!executable(path)) throw new Error(`${label} is not an executable file`);
  return { found: true, path };
}

/**
 * What a client is started with, under the fixture `fx`: its homes, and an empty CLAUDE_CONFIG_DIR and a TMPDIR in it.
 * PATH is not the inherited one: a client can begin with "#!/usr/bin/env node", and the node that this starts has to be
 * the one that runs the tests.
 */
export function clientEnv(fx: Pick<E2ECliFixture, "root" | "minimalEnv">): NodeJS.ProcessEnv {
  const [CLAUDE_CONFIG_DIR, TMPDIR] = [join(fx.root, "claude-config"), join(fx.root, "client-tmp")];
  for (const dir of [CLAUDE_CONFIG_DIR, TMPDIR]) mkdirSync(dir, { recursive: true });
  const PATH = [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter);
  return fx.minimalEnv({ PATH, TMPDIR, CLAUDE_CONFIG_DIR, CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: "1" });
}

/** Starts the located client for its version line; throws unless that identifies Claude Code. Which versions will do is the caller's rule. */
export function claudeVersion(path: string, env: NodeJS.ProcessEnv): string {
  const run = spawnSync(path, ["--version"], { encoding: "utf8", env });
  const line = firstLine(run.stdout ?? "");
  if (run.error !== undefined || run.status !== 0 || !/^\d+\.\d+\.\d+ \(Claude Code\)$/.test(line)) {
    throw new Error(`${path} --version did not identify Claude Code (exit ${run.status}): "${line}"`);
  }
  return line;
}

/**
 * Names the client to run, at least MIN_CLAUDE_VERSION. Not found only when the
 * variable is unset and no claude sits beside node; every other problem throws,
 * so a misconfigured or outdated client fails loudly instead of being skipped
 * or replaced.
 */
export function resolveClaude(env: NodeJS.ProcessEnv, nodePath: string = process.execPath): ClaudeResolution {
  const located = locateClaude(env, nodePath);
  if (!located.found) return located;
  const version = claudeVersion(located.path, env);
  if (!atLeast(version, MIN_CLAUDE_VERSION)) {
    throw new Error(`${located.path} is Claude Code ${version.split(" ")[0]}, older than the ${MIN_CLAUDE_VERSION} this suite was proven against`);
  }
  return { ...located, version };
}

/** Returns validate's stdout on exit 0; throws an Error carrying the diagnostics otherwise. */
export function claudeValidate(dir: string, env: NodeJS.ProcessEnv, nodePath: string = process.execPath): string {
  const claude = resolveClaude(env, nodePath);
  if (!claude.found) throw new Error(claude.reason);
  return validateWith(claude, dir, env);
}

/** The same, with a client already chosen, whatever its version. */
export function validateWith(claude: Claude, dir: string, env: NodeJS.ProcessEnv): string {
  const run = spawnSync(claude.path, ["plugin", "validate", dir], { encoding: "utf8", env });
  if (run.error === undefined && run.status === 0) return run.stdout;
  const exit = run.error !== undefined ? `spawn error ${run.error.message}` : run.status === null ? `signal ${run.signal}` : `exit ${run.status}`;
  throw new Error(
    [
      `claude plugin validate ${dir} failed (${exit})`,
      `claude: ${claude.path}`,
      `version: ${claude.version}`,
      `stdout:\n${run.stdout ?? ""}`,
      `stderr:\n${run.stderr ?? ""}`,
    ].join("\n"),
  );
}
