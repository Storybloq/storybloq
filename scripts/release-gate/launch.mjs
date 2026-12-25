// T-570 slice 3 (1b): starts the gate inside the ONE temporary directory it owns.
//
// The directory is made BEFORE tsx starts, because tsx writes too: in its TMPDIR it keeps a compile cache, expires old
// entries and deletes the folder an older tsx used. So this file is plain JavaScript, and in this order it
//   1. finds the system's per-user temporary directory without reading TMPDIR, and refuses one that sits below a client
//      or ledger directory, or that is too long for the sockets the suite opens (socket-budget.mjs);
//   2. makes one private directory in it, and proves that the system's own spelling of the path leads there;
//   3. runs the gate under tsx's loader with that directory as TMPDIR, and removes it when the gate returns.
// A refusal is "release-gate: NOT STARTED: <why>" on stderr and exit status 3, with nothing left behind.
//
// RESIDUAL (T-570 slice 3, ruling U2): there is no signal supervisor. When the gate or this process is ended by a
// signal the directory is LEFT, possibly with running children. The run's first line names it, and the operator removes
// it after checking that no child remains. A run ended before that line leaves one without naming it: s and six
// characters. A later run never touches an earlier run's directory.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmdirSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdirLimit } from "./socket-budget.mjs";

const PKG = fileURLToPath(new URL("../..", import.meta.url));
const LOADER = join(PKG, "node_modules", "tsx", "dist", "loader.mjs");
/** The suite's TMPDIR inside the root. Both names are short: every byte comes out of the room its sockets have. */
const SUITE = "t";

const realOrNull = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

/**
 * The system's per-user temporary directory, read WITHOUT TMPDIR: `getconf DARWIN_USER_TEMP_DIR` on macOS, /tmp
 * elsewhere. `alias` is the system's own spelling, `real` the same directory with every link resolved. An inherited
 * TMPDIR is never trusted: in the first pre-bump run one under ~/Developer put the suite below a .claude directory.
 */
export function systemTempDir() {
  let alias = "/tmp";
  if (process.platform === "darwin") {
    const g = spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf-8", env: { PATH: "/usr/bin:/bin" }, timeout: 10_000 });
    alias = g.status === 0 ? g.stdout.trim().replace(/\/+$/, "") : "";
  }
  const real = isAbsolute(alias) ? realOrNull(alias) : null;
  return real !== null && statSync(real).isDirectory() ? { alias, real } : null;
}

/** The first of `dir` and its ancestors that holds a .claude or .story directory, or null. */
export function clientAncestor(dir) {
  for (let d = dir; ; d = join(d, "..")) {
    for (const name of [".claude", ".story"]) if (existsSync(join(d, name))) return join(d, name);
    if (join(d, "..") === d) return null;
  }
}

/** Why the gate cannot keep its files in `system`, or null. Nothing is created. */
function unusable(system, limit) {
  if (system === null) return "the system temporary directory could not be resolved (getconf DARWIN_USER_TEMP_DIR or /tmp)";
  // Both spellings: a program that walks up from TMPDIR follows the text it was given.
  const found = clientAncestor(system.real) ?? clientAncestor(system.alias);
  if (found !== null) return `the system temporary directory ${system.real} sits under ${found}; the gate will not run its suite below a client or ledger directory`;
  const tmpdir = `${system.alias}/sXXXXXX/${SUITE}`;
  const bytes = Buffer.byteLength(tmpdir);
  return bytes <= limit ? null : `the suite's TMPDIR ${tmpdir} would be ${bytes} bytes and the limit is ${limit}: a socket opened below a longer one loses the end of its name (socket-budget.mjs)`;
}

const limitOf = (system) => (system === null ? 0 : tmpdirLimit({ uid: process.geteuid(), ...system }));

/**
 * Runs the TypeScript file `entry` under tsx's loader in a temporary directory of its own; returns the exit status.
 * `system` and `limit` are for the tests, which run it in a directory that stands in for the system's.
 */
export function launch({ entry, args = [], cwd = PKG, env = process.env, system = systemTempDir(), limit = limitOf(system) }) {
  const say = (line) => process.stderr.write(`release-gate: ${line}\n`);
  const notStarted = (why) => (say(`NOT STARTED: ${why}`), 3);
  if (!existsSync(LOADER)) return notStarted(`missing prerequisite ${LOADER} (npm ci)`);
  const problem = unusable(system, limit);
  if (problem !== null) return notStarted(problem);
  let root;
  try {
    root = mkdtempSync(join(system.real, "s"));
  } catch (e) {
    return notStarted(`no directory could be made in ${system.real}: ${e.message}`);
  }
  const tmpdir = `${system.alias}/${basename(root)}`;
  if (realOrNull(tmpdir) !== root) {
    rmdirSync(root);
    return notStarted(`${tmpdir} does not lead to ${root}, the directory just made`);
  }
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(LOADER).href, entry, ...args], {
    cwd,
    stdio: "inherit",
    env: { ...env, TMPDIR: tmpdir, RELEASE_GATE_ROOT: root, RELEASE_GATE_INHERITED_TMPDIR: JSON.stringify(env.TMPDIR ?? null) },
  });
  if (r.signal) {
    say(`ended by ${r.signal}: ${root} is LEFT; remove it by hand once no child of the run remains`);
    return 3;
  }
  try {
    rmSync(root, { recursive: true, force: true });
  } catch (e) {
    say(`${root} could not be removed: ${e.message}`);
  }
  return r.status ?? notStarted(`node could not be started: ${r.error?.message}`);
}

/**
 * The directory `launch` made for this process, or why there is none. The gate takes nothing else, so it cannot run on
 * a TMPDIR it inherited. `tmpdir` is the suite's, in the system's spelling; createScenario makes it.
 */
export function adoptGateRoot(env = process.env, system = systemTempDir()) {
  const root = env.RELEASE_GATE_ROOT ?? "";
  const name = basename(root);
  try {
    const inherited = JSON.parse(env.RELEASE_GATE_INHERITED_TMPDIR ?? "");
    if (/^s[A-Za-z0-9]{6}$/.test(name) && root === join(system.real, name) && env.TMPDIR === `${system.alias}/${name}` && realOrNull(env.TMPDIR) === root) {
      const tmpdir = `${env.TMPDIR}/${SUITE}`;
      return { root, tmpdir, bytes: Buffer.byteLength(tmpdir), limit: limitOf(system), inherited };
    }
  } catch {
    // Not started by launch: the refusal below.
  }
  return { refused: "this process has no temporary directory of its own; start the gate with scripts/release-gate/run.mjs" };
}
