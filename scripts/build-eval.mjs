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
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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

function isCurrent(root, digest) {
  return builtDigest(root) === digest && BUNDLE_FILES.every((f) => existsSync(join(root, EVAL_DIST, f)));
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
  // The bundler keys its record by the output directory it wrote to; name the directory the bundle is served from.
  const meta = join(outDir, EVAL_METAFILE);
  const tmpPrefix = `${relative(root, outDir).split(sep).join("/")}/`;
  writeFileSync(meta, readFileSync(meta, "utf-8").split(JSON.stringify(tmpPrefix).slice(1, -1)).join(`${EVAL_DIST}/`));
}

/** The build lock: a directory created atomically, holding the owner's pid. A lock whose owner is gone is taken over. */
export const EVAL_LOCK = `${EVAL_DIST}.lock`;
const LOCK_WAIT_MS = 180_000;

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

async function acquireLock(root, waitMs) {
  const lock = join(root, EVAL_LOCK);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, "owner"), String(process.pid));
      return lock;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      let owner = NaN;
      try { owner = Number(readFileSync(join(lock, "owner"), "utf-8")); } catch { /* the owner file is not written yet */ }
      if (Number.isInteger(owner) && owner > 0 && !pidAlive(owner)) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`eval build: ${EVAL_LOCK} held by pid ${owner} for over ${waitMs} ms`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/**
 * Builds when the digest differs from the recorded one (or `force`); returns the digest and whether it built.
 *
 * Safe when several processes call it at once (vitest workers, a global setup, a human): one builder at a time
 * under EVAL_LOCK; the others wait, then find the bundle current. The build goes to a temp directory with its
 * digest record, and only a complete bundle is moved into EVAL_DIST, so no caller reads a half-written one.
 * The swap is two renames (the old bundle aside, then the new one in); between them EVAL_DIST is briefly absent,
 * which only a rebuild with changed inputs can cause.
 */
export async function buildEval(root, { force = false, build = tsupBuild, lockWaitMs = LOCK_WAIT_MS } = {}) {
  const digest = evalInputDigest(root);
  if (!force && isCurrent(root, digest)) return { digest, built: false };
  const lock = await acquireLock(root, lockWaitMs);
  const tag = `${process.pid}-${Date.now().toString(36)}`;
  const tmp = join(root, `${EVAL_DIST}.tmp-${tag}`);
  const old = join(root, `${EVAL_DIST}.old-${tag}`);
  try {
    // Another caller may have built while this one waited.
    if (!force && isCurrent(root, digest)) return { digest, built: false };
    await build(root, tmp);
    writeFileSync(join(tmp, "build-input.json"), JSON.stringify({ evalInputDigest: digest }, null, 2) + "\n");
    const dist = join(root, EVAL_DIST);
    if (existsSync(dist)) renameSync(dist, old);
    renameSync(tmp, dist);
    return { digest, built: true };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(old, { recursive: true, force: true });
    rmSync(lock, { recursive: true, force: true });
  }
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
  } else {
    const { digest, built } = await buildEval(root, { force: process.argv.includes("--force") });
    console.log(`${built ? "built" : "up to date"} ${EVAL_DIST} ${digest}`);
  }
}
