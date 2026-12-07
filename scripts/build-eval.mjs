// T-538 S5a: bundles the evaluation entry (scripts/eval-fault-mcp.ts) into
// .eval-dist/eval-mcp.js and .eval-dist/eval-cli.js with tsup.config.ts's own
// options, so the bundle carries the shipped version define and the same
// splitting: false (each entry owns its module instances). .eval-dist/ is
// gitignored and never in package.json `files`. The bundle is cached by
// content: evalInputDigest covers src/, this script, the wrapper, the tsup
// config, package.json and the lockfile, and a run rebuilds when it differs.
//
//   node scripts/build-eval.mjs           build when the digest changed
//   node scripts/build-eval.mjs --force   build regardless
//   node scripts/build-eval.mjs --digest  print the current digest only
//   (--tsup-only is the child process buildEval runs in the package root)
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const EVAL_DIST = ".eval-dist";
// T-538 S5b-0 commit 6a: the in-attempt helper and every script file its bundle pulls in (a test holds this list to the import closure).
export const HELPER_INPUTS = ["scripts/eval-helper.ts", "scripts/continuity-lib.ts", "scripts/headless-policy.ts", "scripts/onboarding-eval-checkset6.ts", "scripts/onboarding-eval-checkset7-events.ts", "scripts/onboarding-eval-checkset7-writes.ts", "scripts/onboarding-eval-checkset7.ts", "scripts/onboarding-eval-lib.ts", "scripts/onboarding-eval-preserve.ts", "scripts/onboarding-eval-review.ts", "scripts/onboarding-eval-schedule.ts", "scripts/onboarding-eval-sessions.ts", "scripts/onboarding-eval-states.ts", "scripts/onboarding-eval-walk.ts"];
/** The bundler's own record of what each output was built from, written beside the bundles. */
export const EVAL_METAFILE = "metafile-esm.json";
export const EVAL_INPUTS = ["src", "scripts/eval-fault-mcp.ts", "scripts/build-eval.mjs", "tsup.config.ts", "package.json", "package-lock.json", ...HELPER_INPUTS];

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function filesUnder(abs) {
  if (!statSync(abs).isDirectory()) return [abs];
  return readdirSync(abs, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? filesUnder(join(abs, d.name)) : d.isFile() ? [join(abs, d.name)] : []));
}

/** sha256 over the sorted (path, sha256) list of every input; a missing input is listed as missing. */
export function evalInputDigest(root) {
  const entries = [];
  for (const input of EVAL_INPUTS) {
    const abs = join(root, input);
    if (!existsSync(abs)) {
      entries.push([input, "missing"]);
      continue;
    }
    for (const file of filesUnder(abs)) entries.push([relative(root, file).split(sep).join("/"), sha256(readFileSync(file))]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha256(entries.map(([p, h]) => `${p}\u0000${h}\n`).join(""));
}

/**
 * The source files one output was bundled from, as the bundler resolved them (every import form: side
 * effect, either quote, a literal dynamic import), sorted, node_modules left out.
 */
export function bundleClosure(metafile, output) {
  const out = metafile?.outputs?.[output];
  if (out === undefined) throw new Error(`the metafile has no output ${output}`);
  return Object.keys(out.inputs).filter((f) => !f.split("/").includes("node_modules")).sort();
}

/** The helper bundle's closure, from the last build's metafile. */
export function helperClosure(root) {
  return bundleClosure(JSON.parse(readFileSync(join(root, EVAL_DIST, EVAL_METAFILE), "utf-8")), `${EVAL_DIST}/eval-helper.js`);
}

/** The digest recorded by the last build, or null when there is none. */
export function builtDigest(root) {
  try {
    return JSON.parse(readFileSync(join(root, EVAL_DIST, "build-input.json"), "utf-8")).evalInputDigest ?? null;
  } catch {
    return null;
  }
}

const BUNDLE_FILES = ["eval-mcp.js", "eval-cli.js", "eval-helper.js", EVAL_METAFILE];
/**
 * Immutable generations, one directory per input digest, named EVAL_GEN<digest> beside EVAL_DIST in the package
 * root (the same depth, so anything a bundle resolves relative to its own real path still finds the package);
 * EVAL_DIST is a symlink to the current one.
 */
export const EVAL_GEN = ".eval-gen-";

function complete(dir, digest) {
  if (!BUNDLE_FILES.every((f) => existsSync(join(dir, f)))) return false;
  try {
    return JSON.parse(readFileSync(join(dir, "build-input.json"), "utf-8")).evalInputDigest === digest;
  } catch {
    return false;
  }
}

/** The real build: tsup in a child process run in `root` (it reads its config from the working directory), into `outDir`. */
async function tsupBuild(root, outDir) {
  // Spawned, not spawnSync, so a caller's event loop (a vitest worker's RPC) keeps running through the build.
  const child = spawn(process.execPath, [join(root, "scripts", "build-eval.mjs"), "--tsup-only", "--out", outDir], { cwd: root, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += String(d); });
  const status = await new Promise((done, fail) => {
    child.on("error", fail);
    child.on("close", done);
  });
  if (status !== 0) throw new Error(`eval build failed (exit ${status}): ${stderr}`);
  // The bundler keys its record by the directory it wrote to; name the path the bundle is served from.
  const meta = join(outDir, EVAL_METAFILE);
  const tmpPrefix = `${relative(root, outDir).split(sep).join("/")}/`;
  writeFileSync(meta, readFileSync(meta, "utf-8").split(JSON.stringify(tmpPrefix).slice(1, -1)).join(`${EVAL_DIST}/`));
}

const tag = () => `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** Above this many generations the build prints one line naming the prune command. */
export const EVAL_PRUNE_HINT_AT = 10;
export const pruneHint = (n) =>
  `${n} evaluation bundle generations are kept beside ${EVAL_DIST} (about 12 MB each); remove all but the current one with node scripts/build-eval.mjs --prune when no test run is active`;

/**
 * Points EVAL_DIST at `name` (a generation beside it). The new link is prepared under a temp name FIRST, then
 * renamed over EVAL_DIST in one atomic step, so a reader resolving EVAL_DIST always finds one whole generation.
 *
 * One-time migration: an EVAL_DIST that is a real directory (an older checkout) is renamed aside to a legacy
 * generation only once the link exists, and moved back if the link cannot be put in its place (only when the path
 * is still absent: another publisher's result is never overwritten). A concurrent migrator that moved it first
 * shows up as ENOENT and the state is read again. Between the move aside and the link's rename, and only then,
 * EVAL_DIST is briefly absent.
 */
function pointAt(root, name, ops) {
  const dist = join(root, EVAL_DIST);
  const link = join(root, `${EVAL_DIST}.link-${tag()}`);
  try {
    ops.symlink(`${EVAL_GEN}${name}`, link, "dir");
  } catch (e) {
    if (process.platform === "win32") throw new Error(`eval build: creating the ${EVAL_DIST} symlink failed on Windows (${e?.code ?? e}); it needs Developer Mode or the symlink privilege. The suite is not run on Windows today.`);
    throw e;
  }
  try {
    for (let attempt = 0; ; attempt++) {
      let st = null;
      try { st = lstatSync(dist); } catch { /* absent */ }
      let legacy = null;
      if (st && !st.isSymbolicLink()) {
        if (!st.isDirectory()) throw new Error(`eval build: ${EVAL_DIST} is neither a directory nor a symlink`);
        legacy = join(root, `${EVAL_GEN}legacy-${tag()}`);
        try {
          ops.rename(dist, legacy);
        } catch (e) {
          // A concurrent migrator moved it first: read the state again.
          if (e?.code === "ENOENT" && attempt < 3) continue;
          throw e;
        }
      }
      try {
        ops.rename(link, dist);
        return;
      } catch (e) {
        if (legacy !== null) {
          let absent = false;
          try { lstatSync(dist); } catch { absent = true; }
          if (absent) {
            try { renameSync(legacy, dist); } catch { /* the legacy generation stays beside it, intact */ }
          }
        }
        throw e;
      }
    }
  } finally {
    rmSync(link, { force: true });
  }
}

/** The name (without the EVAL_GEN prefix) of the generation EVAL_DIST points at, or null. */
function currentName(root) {
  try {
    const target = readlinkSync(join(root, EVAL_DIST));
    return target.startsWith(EVAL_GEN) ? target.slice(EVAL_GEN.length) : null;
  } catch {
    return null;
  }
}

/** Generation directories beside EVAL_DIST (temp builds included), as names without the EVAL_GEN prefix. */
export function listGenerations(root) {
  return readdirSync(root).filter((n) => n.startsWith(EVAL_GEN)).map((n) => n.slice(EVAL_GEN.length)).sort();
}

/**
 * Explicit only (`node scripts/build-eval.mjs --prune`), never on the build path: removes every generation except
 * the one EVAL_DIST points at now. Run it when no test run is active; a running reader may hold an older one.
 * With no valid link it removes nothing.
 */
export function pruneGenerations(root) {
  const current = currentName(root);
  if (current === null || !existsSync(join(root, `${EVAL_GEN}${current}`))) return [];
  const removed = [];
  for (const name of listGenerations(root)) {
    if (name === current) continue;
    rmSync(join(root, `${EVAL_GEN}${name}`), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/**
 * The real path of a bundle entry, resolved through EVAL_DIST once. A launcher passes this to node, so the process
 * runs one immutable generation even if the link moves while it starts. Falls back to the link path when it does
 * not resolve, so a missing bundle still reports as missing.
 */
export function evalEntryPath(root, file) {
  const viaLink = join(root, EVAL_DIST, file);
  try {
    return realpathSync(viaLink);
  } catch {
    return viaLink;
  }
}

const FS_OPS = { symlink: symlinkSync, rename: renameSync };

/**
 * Builds when the current generation's digest differs (or `force`); returns the digest, whether it built, and how
 * many generations sit beside EVAL_DIST.
 *
 * No lock. Each build goes to a private temp directory and is renamed to EVAL_GEN<digest>. A generation is never
 * modified after it appears; if the name already exists another builder won, and this build is discarded. Two
 * concurrent builders of one digest both build (about 0.7 s) and one rename wins. EVAL_DIST is then swapped to the
 * generation atomically. A failed build touches neither EVAL_DIST nor any generation. Nothing is pruned here.
 *
 * Residual: a reader that opens two files by the EVAL_DIST path across a swap can see two generations. A swap
 * happens only when the inputs changed, which does not happen within one run after the global setup; a reader
 * that resolves EVAL_DIST once (evalEntryPath, realpath) and reads under the result always sees one generation.
 */
export async function buildEval(root, { force = false, build = tsupBuild, fsOps = {} } = {}) {
  const digest = evalInputDigest(root);
  const name = force ? `${digest}-f${tag()}` : digest;
  const gen = join(root, `${EVAL_GEN}${name}`);
  if (!force && currentName(root) === name && complete(join(root, EVAL_DIST), digest)) return { digest, built: false, generations: listGenerations(root).length };
  let built = false;
  if (!complete(gen, digest)) {
    const tmp = join(root, `${EVAL_GEN}tmp-${tag()}`);
    try {
      await build(root, tmp);
      writeFileSync(join(tmp, "build-input.json"), JSON.stringify({ evalInputDigest: digest }, null, 2) + "\n");
      try {
        renameSync(tmp, gen);
        built = true;
      } catch (e) {
        // Another builder's generation already holds the name: it wins, and it is complete by construction.
        if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes(e?.code) || !complete(gen, digest)) throw e;
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  pointAt(root, name, { ...FS_OPS, ...fsOps });
  return { digest, built, generations: listGenerations(root).length };
}

// The script's own path, as a file path (a URL's pathname keeps a space percent-encoded), with symlinks resolved on
// both sides: node resolves its main module, so an unresolved argv would silently skip all of this and exit 0.
const self = fileURLToPath(import.meta.url);
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(self)) {
  const root = resolve(dirname(self), "..");
  if (process.argv.includes("--tsup-only")) {
    const { build } = await import("tsup");
    await build({
      config: "tsup.config.ts",
      entry: { "eval-mcp": "scripts/eval-fault-mcp.ts", "eval-cli": "scripts/eval-fault-mcp.ts", "eval-helper": "scripts/eval-helper.ts" },
      outDir: process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : EVAL_DIST,
      dts: false,
      clean: true,
      metafile: true,
      silent: true,
    });
  } else if (process.argv.includes("--digest")) {
    console.log(evalInputDigest(root));
  } else if (process.argv.includes("--prune")) {
    const removed = pruneGenerations(root);
    console.log(`pruned ${removed.length} generation(s); kept ${currentName(root) ?? "none (no valid link, nothing removed)"}`);
  } else {
    const { digest, built, generations } = await buildEval(root, { force: process.argv.includes("--force") });
    console.log(`${built ? "built" : "up to date"} ${EVAL_DIST} ${digest}`);
    if (generations > EVAL_PRUNE_HINT_AT) console.error(pruneHint(generations));
  }
}
