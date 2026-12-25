// Fails when any test file collects two tests with the same full name: the describe titles and the test title joined
// with single spaces, as Vitest's JSON reporter writes it and the release gate reads it. Two such tests make a result,
// an exception entry or a rerun filter ambiguous. The package is collected through Vitest's API, in a process of its
// own under a sealed environment: global setups, setup files, modules and describe callbacks run, tests and hooks do not.
//
// Contract (for the release gate):
//   node scripts/check-duplicate-test-names.mjs [--inventory <file>] [test files...]
//     No files: the whole package (310 s at load 76 to 97 on 2026-12-25). Files: only those, each the path of one test
//     file from the package root.
//     --inventory <file>: a new file. With exit 0 and exit 1 it has what was collected as JSON, skipped tests included:
//     {"files": [<path>], "tests": [{"file": <path>, "titles": [<describe>, ..., <test>], "skipped": <boolean>}]}.
//   Exit 0: no duplicate. The last stdout line is
//     "check-duplicate-test-names: <F> files, <T> tests, 0 duplicated names".
//   Exit 1: duplicates. One stdout line per duplicated name,
//     "DUPLICATE <count> <file> > <full name>", sorted by file then name, then the summary line with the count.
//   Exit 2: no verdict, and nothing on stdout. One stderr line for each reason, prefixed "check-duplicate-test-names: ":
//     it was started inside a vitest process (it must not run beside the suite), or with --collect, which is for the
//     process that it starts itself; an argument is not a test file of the package, a module or Vitest failed, Vitest
//     failed a test while it collected it (a .only that is not allowed), the collected files are not exactly the ones
//     asked for (without any: every test/**/*.test.ts outside test/fixtures), a file has no test, an entry is
//     malformed, or the temp directory or the inventory could not be written.
//   In these lines a line break that is part of a title or an argument is written as \n.
//   What Vitest and the collected modules print goes to stderr.
//   Environment: the collection gets PATH, LANG, TERM, TZ, SHELL, USER and LOGNAME from the caller and nothing else.
//   HOME, the clients', git's, npm's and the XDG directories and TMPDIR are in a fresh temp directory; npm is offline,
//   and update notifiers and node's coverage are off. So a test that exists only with something of the caller's, such as
//   an installed old build, is not collected. The directory is removed at the end, unless the script is killed; if that
//   fails, a stderr line names it and the exit code stays. The global setups write in the package what they write for
//   the suite: the evaluation bundle, when it is not current.
//   There is no time limit. A caller that sets one has to stop the whole process group: the collection is a process of
//   its own, and does not end with this one.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const PKG = join(dirname(SELF), "..");
const NAME = "check-duplicate-test-names";
/** The first argument of the second process, which collects. It seals nothing itself, so it goes on only when main() started it. */
const COLLECT = "--collect";

/** A test's full name as Vitest's JSON reporter writes it, where an empty test title adds nothing. */
const fullName = (titles) => (titles.at(-1) === "" ? titles.slice(0, -1) : titles).join(" ");

const firstLine = (e) => `${e?.name ?? "Error"}: ${e?.message ?? e}`.split("\n")[0];

const oneLine = (text) => `${text.replaceAll("\n", "\\n")}\n`;

/**
 * The duplicated full names of a listing: each (file, full name) that occurs more than once, with its count, sorted by
 * file then name. The same name in two different files is not a duplicate.
 */
export function findDuplicateTestNames(tests) {
  const counts = new Map();
  for (const t of tests) {
    const key = JSON.stringify([t.file, fullName(t.titles)]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const out = [];
  for (const [key, count] of counts) {
    if (count < 2) continue;
    const [file, name] = JSON.parse(key);
    out.push({ file, name, count });
  }
  return out.sort((a, b) => (a.file === b.file ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.file < b.file ? -1 : 1));
}

/** Every reason why a listing gives no verdict; none when it is well formed, without errors, and has exactly the expected files, each with a test. */
export function listingProblems(expected, listing) {
  const lists = [listing?.files, listing?.errors, listing?.tests];
  if (!lists.every(Array.isArray)) return ["there is no listing, or it is malformed"];
  const [files, errors, tests] = lists;
  const problems = [...errors];
  if (expected.length === 0) problems.push("the package has no test file");
  const times = new Map(expected.map((f) => [f, 0]));
  for (const f of files) {
    if (times.has(f)) times.set(f, times.get(f) + 1);
    else problems.push(`collected, but not expected: ${f}`);
  }
  for (const [f, n] of times) if (n !== 1) problems.push(n === 0 ? `not collected: ${f}` : `collected ${n} times: ${f}`);
  const withTest = new Set();
  for (const t of tests) {
    const named = Array.isArray(t?.titles) && t.titles.every((x) => typeof x === "string") && fullName(t.titles).trim() !== "";
    if (named && times.has(t.file) && typeof t.skipped === "boolean") withTest.add(t.file);
    else problems.push(`malformed entry: ${JSON.stringify(t)}`);
  }
  for (const f of files) if (!withTest.has(f)) problems.push(`no test in ${f}`);
  return problems;
}

/** The collection's whole environment: a few variables of the caller; home, temp, client, git, npm and XDG paths are below `root`. */
export function sealedListEnv(root, base = process.env) {
  const env = {};
  for (const name of ["PATH", "LANG", "TERM", "TZ", "SHELL", "USER", "LOGNAME"]) if (base[name] !== undefined) env[name] = base[name];
  const tmp = join(root, "tmp");
  return {
    ...env,
    HOME: root,
    USERPROFILE: root,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    CODEX_HOME: join(root, ".codex"),
    STORYBLOQ_GLOBAL_DIR: join(root, "global"),
    XDG_CONFIG_HOME: join(root, ".config"),
    XDG_CACHE_HOME: join(root, ".cache"),
    XDG_DATA_HOME: join(root, ".local", "share"),
    XDG_STATE_HOME: join(root, ".local", "state"),
    GIT_CONFIG_GLOBAL: join(root, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    npm_config_cache: join(root, "npm-cache"),
    npm_config_userconfig: join(root, "npmrc"),
    npm_config_globalconfig: join(root, "npmrc-global"),
    npm_config_offline: "true",
    npm_config_update_notifier: "false",
    NO_UPDATE_NOTIFIER: "1",
    // Node hands the caller's on to a process whose environment does not have this name.
    NODE_V8_COVERAGE: "",
    // As Vitest's own command sets them before it reads its configuration.
    TEST: "true",
    VITEST: "true",
    NODE_ENV: "test",
  };
}

/** The package's test files, found without Vitest by the rule of vitest.config.ts. */
function testFiles() {
  const inTest = readdirSync(join(PKG, "test"), { recursive: true });
  return inTest.filter((f) => f.endsWith(".test.ts") && !/^fixtures\/|(^|\/)node_modules\//.test(f)).map((f) => `test/${f}`);
}

/** Whether main() started this process: the environment is the sealed one of its HOME, and descriptor 3 takes output. */
function startedByMain() {
  try {
    if (!Object.entries(sealedListEnv(process.env.HOME)).every(([name, value]) => process.env[name] === value)) return false;
    // An empty write, and no stat: node 22.18 follows no link to a package while the last stat was of a socket.
    writeSync(3, "");
    return true;
  } catch {
    return false;
  }
}

/** What the second process does: it collects the asked files, or all, and writes the listing to file descriptor 3. */
async function collect(asked) {
  if (!startedByMain()) {
    process.exitCode = noVerdict([`refused: ${COLLECT} is for the process that this script starts itself`]);
    return;
  }
  const { createVitest } = await import("vitest/node");
  // Vitest keeps what a module prints through console to itself when it only collects, unless it is told not to take it.
  const vitest = await createVitest("test", { watch: false, maxWorkers: 4, disableConsoleIntercept: true });
  const pathOf = (m) => relative(PKG, m.moduleId);
  const found = await vitest.globTestSpecifications();
  const { testModules, unhandledErrors } = await vitest.collectTests(found.filter((s) => asked.length === 0 || asked.includes(pathOf(s))));
  const [errors, tests] = [unhandledErrors.map(firstLine), []];
  for (const m of testModules) {
    const file = pathOf(m);
    const walk = (parent, titles) => {
      errors.push(...parent.errors().map((e) => `${file}: ${firstLine(e)}`));
      for (const child of parent.children) {
        if (child.type === "suite") walk(child, [...titles, child.name]);
        else {
          tests.push({ file, titles: [...titles, child.name], skipped: child.result().state === "skipped" });
          errors.push(...(child.result().errors ?? []).map((e) => `${file} > ${fullName(tests.at(-1).titles)}: ${firstLine(e)}`));
        }
      }
    };
    walk(m, []);
  }
  writeFileSync(3, JSON.stringify({ files: testModules.map(pathOf), errors, tests }));
  await vitest.exit(true);
}

/** Exit code 2 and its stderr lines. */
function noVerdict(reasons) {
  for (const reason of reasons) process.stderr.write(oneLine(`${NAME}: ${reason}`));
  return 2;
}

export function main(args) {
  if (process.env.VITEST !== undefined || process.env.VITEST_WORKER_ID !== undefined) {
    return noVerdict(["refused: it runs inside a vitest process, and it must not run beside the suite"]);
  }
  let root = null;
  try {
    const [inventory, asked] = args[0] === "--inventory" && args.length > 1 ? [args[1], args.slice(2)] : [null, args];
    const all = testFiles();
    const unknown = asked.filter((f) => !all.includes(f));
    if (unknown.length > 0) return noVerdict(unknown.map((f) => `not a test file of this package: ${f}`));
    const expected = asked.length === 0 ? all : all.filter((f) => asked.includes(f));
    root = mkdtempSync(join(tmpdir(), "dup-test-names-"));
    const env = sealedListEnv(root);
    mkdirSync(env.TMPDIR);
    const r = spawnSync(process.execPath, [SELF, COLLECT, ...asked], { cwd: PKG, env, stdio: ["ignore", 2, 2, "pipe"], encoding: "utf-8", maxBuffer: 1 << 30 });
    let listing = null;
    try {
      listing = JSON.parse(r.output[3]);
    } catch {
      // The collection wrote none, or not all of it. How it ended is said below.
    }
    const problems = listingProblems(expected, listing);
    if (r.status !== 0) problems.push(`the collection ended with ${r.error?.message ?? r.signal ?? `exit ${r.status}`}`);
    if (problems.length > 0) return noVerdict(problems);
    const { files, tests } = listing;
    if (inventory !== null) writeFileSync(inventory, `${JSON.stringify({ files, tests })}\n`, { flag: "wx" });
    const dups = findDuplicateTestNames(tests);
    for (const d of dups) process.stdout.write(oneLine(`DUPLICATE ${d.count} ${d.file} > ${d.name}`));
    process.stdout.write(`${NAME}: ${files.length} files, ${tests.length} tests, ${dups.length} duplicated names\n`);
    return dups.length === 0 ? 0 : 1;
  } catch (e) {
    return noVerdict([firstLine(e)]);
  } finally {
    try {
      if (root !== null) rmSync(root, { recursive: true, force: true });
    } catch (e) {
      process.stderr.write(oneLine(`${NAME}: the temp directory ${root} was left in place: ${firstLine(e)}`));
    }
  }
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(SELF)) {
  if (process.argv[2] !== COLLECT) process.exitCode = main(process.argv.slice(2));
  else await collect(process.argv.slice(3)).catch((e) => process.exit(noVerdict([firstLine(e)])));
}
