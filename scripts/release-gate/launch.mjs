// T-570 slice 3 (1b): starts the gate inside the ONE temporary directory it owns.
//
// The directory is made BEFORE tsx starts, because tsx writes too: in its TMPDIR it keeps a compile cache, expires old
// entries and deletes the folder an older tsx used. So this file is plain JavaScript, and in this order it
//   1. finds the system's per-user temporary directory without reading TMPDIR, and refuses one that sits below a client
//      or ledger directory, or that is too long for the sockets the suite opens (socket-budget.mjs);
//   2. makes one private directory in it, writes its own process id there, and proves that the system's own spelling of
//      the path leads there;
//   3. runs the gate under tsx's loader with that directory as TMPDIR. The gate takes the directory over as its first
//      step (adoptGateRoot), which leaves the sign that it started, and records its status there as its last
//      (recordStatus), in a file whose name has this process's id;
//   4. tries to remove the directory when the gate returns. One that cannot be removed is left and named on stderr. When
//      what is at its path is no longer that directory, nothing is removed and stderr names the path.
// The gate's status is passed on only when the directory is still at its path, with the sign and, under this process's
// id, a record of that same status in it. Each of these files counts only as a regular file: anything else that a row
// left at its name, such as a link, is no sign and no record. A launch that does not get as far as starting node, and a
// gate that ended while the directory still said that none had taken it over, is "release-gate: NOT STARTED: <why>" on
// stderr and exit status 3. Any other end, but for the signal below, is no verdict, whatever the status says:
// "release-gate: INCOMPLETE: <what>" on stderr and exit status 3, because rows may have run.
//
// The suite STARTS with TMPDIR inside that directory. A child that a test starts with an environment that leaves TMPDIR
// out writes to the shared /tmp all the same: that is a defect of the test, and the gate does not detect it.
//
// RESIDUAL (T-570 slice 3, ruling U2): there is no signal supervisor. When the gate or this process is ended by a
// signal the directory is LEFT, possibly with running children. The run's first line names it, and the operator removes
// it after checking that no child remains. A run ended before that line leaves one without naming it: s and six
// characters. A later run never touches an earlier run's directory.
import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdirLimit } from "./socket-budget.mjs";

const PKG = fileURLToPath(new URL("../..", import.meta.url));
const LOADER = join(PKG, "node_modules", "tsx", "dist", "loader.mjs");
/** The suite's TMPDIR inside the root. Both names are short: every byte comes out of the room its sockets have. */
const SUITE = "t";
/** In the root: the file with the launcher's process id, and its name once the gate has taken the root over. */
const [GIVEN, TAKEN] = ["launcher.pid", "taken.pid"];
/** The file there with the gate's status. It is named after the launcher that waits for it: a status that a row left under another name is no record. */
const recordFor = (launcher) => `status.${launcher}`;
/** The most bytes read of any of them: more than a process id or a status has. */
const LONGEST = 16;

/** The real path of the directory `p` leads to, or null. */
const realDirOrNull = (p) => {
  try {
    const real = realpathSync(p);
    return statSync(real).isDirectory() ? real : null;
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
  const real = isAbsolute(alias) ? realDirOrNull(alias) : null;
  return real === null ? null : { alias, real };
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

/** True when `path` is, itself and not through a link, the directory with the device and inode of `made`. */
const isStill = (path, made) => {
  try {
    const now = lstatSync(path);
    return now.isDirectory() && now.dev === made.dev && now.ino === made.ino;
  } catch {
    return false;
  }
};

/** The text of `name` in `root`, one of the three files, to LONGEST bytes. Only a regular file is read: no link is followed, and a FIFO is not waited for. */
function read(root, name) {
  const fd = openSync(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${join(root, name)} is not a regular file`);
    const bytes = Buffer.alloc(LONGEST);
    let had = 0;
    // A read can give less than there is. Only at the end does it give nothing.
    for (let got = 1; got > 0 && had < LONGEST; had += got) got = readSync(fd, bytes, had, LONGEST - had);
    return bytes.toString("utf-8", 0, had);
  } finally {
    closeSync(fd);
  }
}

/** The same, or null when there is no such file or it cannot be read. */
const readOrNull = (root, name) => {
  try {
    return read(root, name);
  } catch {
    return null;
  }
};

/** Removes the directory `made` from `root`. Anything else at that path stays, and so does one that will not go: then `say` names the path. */
function remove(root, made, say) {
  if (!isStill(root, made)) return say(`${root} is no longer the directory this run made: nothing is removed`);
  try {
    rmSync(root, { recursive: true, force: true });
  } catch (e) {
    say(`${root} could not be removed: ${e.message}`);
  }
}

/**
 * The gate's last act: it leaves its status in the root it took over, for the `launch` that started this process to hold
 * its exit status against. It writes a new file or none, and none when that root is no longer at its path. A status that
 * cannot be recorded is no verdict: stderr says why, and the gate ends with 3.
 */
export function recordStatus(taken, status) {
  try {
    if (!isStill(taken.root, taken)) throw new Error(`${taken.root} is no longer the directory the gate took over`);
    writeFileSync(join(taken.root, recordFor(process.ppid)), String(status), { flag: "wx" });
    return status;
  } catch (e) {
    process.stderr.write(`release-gate: the status ${status} could not be recorded: ${e.message}\n`);
    return 3;
  }
}

/**
 * Runs the TypeScript file `entry` under tsx's loader in a temporary directory of its own; returns the exit status.
 * The process's own status is passed on only when the directory is still the one made here, the gate took it over, and it
 * recorded the same status there for this process: 1 is also what an entry that does not load ends with, and any
 * exception, and 0 what one that does nothing ends with.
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
  let made;
  let keep = false;
  try {
    made = lstatSync(root);
    writeFileSync(join(root, GIVEN), String(process.pid));
    const tmpdir = `${system.alias}/${basename(root)}`;
    if (realDirOrNull(tmpdir) !== root) return notStarted(`${tmpdir} does not lead to ${root}, the directory just made`);
    const r = spawnSync(process.execPath, ["--import", pathToFileURL(LOADER).href, entry, ...args], {
      cwd,
      stdio: "inherit",
      env: { ...env, TMPDIR: tmpdir, RELEASE_GATE_ROOT: root, RELEASE_GATE_INHERITED_TMPDIR: JSON.stringify(env.TMPDIR ?? null) },
    });
    if (r.signal) {
      keep = true;
      say(`ended by ${r.signal}: ${root} is LEFT; remove it by hand once no child of the run remains`);
      return 3;
    }
    // What the directory says counts only while it is the one made above, so nothing in it is read before that is known.
    let why = `${root} is no longer the directory this run made`;
    if (isStill(root, made)) {
      if (readOrNull(root, TAKEN) !== null) {
        const recorded = readOrNull(root, recordFor(process.pid));
        if (recorded === String(r.status)) return r.status;
        why = `the status it recorded: ${recorded || "none"}`;
      } else if (readOrNull(root, GIVEN) === String(process.pid)) {
        return notStarted(r.error ? `node could not be started: ${r.error.message}` : `it ended with status ${r.status} and the gate had not taken ${root} over`);
      } else {
        why = "nothing in its directory says whether it started";
      }
    }
    say(`INCOMPLETE: the gate ended with status ${r.status} and without a verdict (${why}); rows may have run`);
    return 3;
  } catch (e) {
    // Only what comes before node is started can throw here, so no row has run.
    return notStarted(`the launch failed: ${e.message}`);
  } finally {
    if (!keep) remove(root, made, say);
  }
}

/**
 * The directory `launch` made for this process, or why there is none. The gate takes nothing else, so it cannot run on
 * a TMPDIR it inherited, in a directory that was there before, or in the one an interrupted run left. What launch
 * checked is checked again, and the directory must carry the process id of this process's parent: only the launch that
 * started this process can have written it. Taking the directory over is the last step, and it works once; a refusal
 * changes nothing. `tmpdir` is the suite's, in the system's spelling; createScenario makes it.
 */
export function adoptGateRoot(env = process.env, system = systemTempDir(), limit = limitOf(system)) {
  const refuse = (why) => ({ refused: `${why}; start the gate with scripts/release-gate/run.mjs` });
  const problem = unusable(system, limit);
  if (problem !== null) return refuse(problem);
  const root = env.RELEASE_GATE_ROOT ?? "";
  const name = basename(root);
  if (!/^s[A-Za-z0-9]{6}$/.test(name) || root !== join(system.real, name) || env.TMPDIR !== `${system.alias}/${name}` || realDirOrNull(env.TMPDIR) !== root) {
    return refuse("this process has no temporary directory of its own");
  }
  let inherited;
  try {
    inherited = JSON.parse(env.RELEASE_GATE_INHERITED_TMPDIR ?? "");
  } catch {
    // Neither a path nor null: refused below.
  }
  if (inherited !== null && typeof inherited !== "string") return refuse("the inherited TMPDIR was not recorded");
  try {
    const { uid, mode, dev, ino } = lstatSync(root);
    if (uid !== process.geteuid() || (mode & 0o077) !== 0) return refuse(`${root} is not private to this user`);
    const given = read(root, GIVEN);
    if (given !== String(process.ppid)) return refuse(`${root} was made by process ${given}, not by this one's parent`);
    renameSync(join(root, GIVEN), join(root, TAKEN));
    const tmpdir = `${env.TMPDIR}/${SUITE}`;
    return { root, dev, ino, tmpdir, bytes: Buffer.byteLength(tmpdir), limit, inherited };
  } catch (e) {
    return refuse(`${root} was not made for this process: ${e.message}`);
  }
}
