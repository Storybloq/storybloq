// Fails when any test file collects two tests with the same full name (the file plus "describe > ... > title"):
// a duplicate name makes a result, an exception entry or a rerun filter ambiguous. It lists the package with
// `vitest list --json`, which collects every module (globalSetup and module top-level code run) but runs no test
// body, under a sealed environment, and groups the listing by file and full name.
//
// Contract (the release gate relies on it):
//   node scripts/check-duplicate-test-names.mjs [test files...]
//     No arguments: the whole package (about 94 s at load 9 on 2026-12-08). Files: only those, as vitest's
//     filters take them (paths relative to the package root).
//   Exit 0: no duplicate. The last stdout line is
//     "check-duplicate-test-names: <F> files, <T> tests, 0 duplicated names".
//   Exit 1: duplicates. One stdout line per duplicated name,
//     "DUPLICATE <count> <file> > <full name>", sorted by file then name, then the summary line with the count.
//   Exit 2: no verdict. The listing was refused (run inside a vitest process: it must not run beside the suite),
//     vitest exited non-zero, or its output did not parse. One stderr line names which, prefixed
//     "check-duplicate-test-names: ".
//   Environment: the listing runs with HOME, CODEX_HOME, STORYBLOQ_GLOBAL_DIR and XDG_CONFIG_HOME in a fresh temp
//   directory, CLAUDE_CONFIG_DIR removed, GIT_CONFIG_NOSYSTEM=1, npm's cache and config in the temp directory,
//   offline, no update notifier; the temp directory is removed afterwards. Nothing else is changed.
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const NAME = "check-duplicate-test-names";

/**
 * The duplicated full names of a listing: each (file, name) that occurs more than once, with its count, sorted by
 * file then name. The same name in two different files is not a duplicate.
 */
export function findDuplicateTestNames(entries) {
  const counts = new Map();
  for (const e of entries) {
    const key = JSON.stringify([e.file, e.name]);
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

/** The sealed environment for the listing, rooted at `root`. */
export function sealedListEnv(root, base = process.env) {
  const env = { ...base };
  delete env.CLAUDE_CONFIG_DIR;
  return {
    ...env,
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: join(root, ".codex"),
    STORYBLOQ_GLOBAL_DIR: join(root, "global"),
    XDG_CONFIG_HOME: join(root, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    npm_config_cache: join(root, "npm-cache"),
    npm_config_userconfig: join(root, "npmrc"),
    npm_config_globalconfig: join(root, "npmrc-global"),
    npm_config_offline: "true",
    npm_config_update_notifier: "false",
  };
}

function fail(message) {
  process.stderr.write(`${NAME}: ${message}\n`);
  return 2;
}

export function main(files) {
  if (process.env.VITEST !== undefined || process.env.VITEST_WORKER_ID !== undefined) {
    return fail("refused: it runs inside a vitest process, and it must not run beside the suite");
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dup-test-names-")));
  try {
    const r = spawnSync(join(PKG, "node_modules", ".bin", "vitest"), ["list", "--json", "--maxWorkers=4", ...files], {
      cwd: PKG,
      env: sealedListEnv(root),
      encoding: "utf-8",
      maxBuffer: 1 << 30,
    });
    if (r.error !== undefined) return fail(`vitest list did not start: ${r.error.message}`);
    if (r.status !== 0) return fail(`vitest list exited ${r.status ?? `on ${r.signal}`}: ${(r.stderr ?? "").trim().split("\n").at(-1) ?? ""}`);
    let entries;
    try {
      entries = JSON.parse(r.stdout);
      if (!Array.isArray(entries)) throw new Error("not an array");
    } catch (e) {
      return fail(`vitest list output did not parse (${e.message})`);
    }
    const rel = entries.map((e) => ({ file: relative(PKG, e.file), name: e.name }));
    const dups = findDuplicateTestNames(rel);
    for (const d of dups) process.stdout.write(`DUPLICATE ${d.count} ${d.file} > ${d.name}\n`);
    const fileCount = new Set(rel.map((e) => e.file)).size;
    process.stdout.write(`${NAME}: ${fileCount} files, ${rel.length} tests, ${dups.length} duplicated names\n`);
    return dups.length === 0 ? 0 : 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
