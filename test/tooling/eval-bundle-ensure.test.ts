/**
 * Suite reliability (T-570 gate): the evaluation bundle is ensured once per
 * run by a global setup, and buildEval is safe under concurrent callers.
 * Before this, continuity-run read .eval-dist/ without building it and passed
 * only when a t538 file had built it earlier in the same run: alone in a fresh
 * clone it failed 92 of 213 rows on "the evaluation bundle .eval-dist/eval-mcp.js
 * is missing".
 *
 * The concurrency rows use temp roots, separate processes and a fake builder,
 * never the package's own .eval-dist, which other files read while this one runs.
 * Every child process is stopped and awaited before its directory is removed.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildEval, EVAL_DIST, EVAL_GEN, EVAL_METAFILE, EVAL_PRUNE_HINT_AT, evalEntryPath, listGenerations, pruneGenerations, pruneHint } from "../../scripts/build-eval.mjs";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BUILD_EVAL = join(PKG, "scripts", "build-eval.mjs");
const FILES = ["eval-mcp.js", "eval-cli.js", "eval-helper.js", EVAL_METAFILE];

type Done = { status: number | null; signal: NodeJS.Signals | null; out: string; err: string };
type Child = { proc: ChildProcess; done: Promise<Done> };
const roots: string[] = [];
const children: Child[] = [];
const cleanups: (() => void)[] = [];

/** Asks a child to stop (by its stop file), waits up to 3 s, then kills it; always awaits its exit. */
async function stop(c: Child, stopFile?: string): Promise<Done> {
  if (c.proc.exitCode === null && c.proc.signalCode === null) {
    if (stopFile !== undefined) { try { writeFileSync(stopFile, ""); } catch { /* its directory is gone */ } }
    const timer = setTimeout(() => c.proc.kill("SIGKILL"), 3_000);
    try { return await c.done; } finally { clearTimeout(timer); }
  }
  return c.done;
}
afterEach(async () => {
  for (const c of children.splice(0)) await stop(c);
  for (const f of cleanups.splice(0)) f();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** A temp root with one input under src/, so its digest changes when that file does. */
const root = (): string => {
  const r = mkdtempSync(join(tmpdir(), "eval-ensure-"));
  roots.push(r);
  mkdirSync(join(r, "src"));
  writeFileSync(join(r, "src", "x.ts"), "v0");
  return r;
};
/** Generation names (without the prefix), temp builds excluded. */
const gens = (r: string) => listGenerations(r).filter((n) => !n.startsWith("tmp-"));
const stray = (r: string) => readdirSync(r).filter((n) => n.startsWith(`${EVAL_DIST}.`) || n.startsWith(`${EVAL_GEN}tmp-`));

/**
 * A child process that runs buildEval on `r` with a slow fake builder: every bundle file carries the same
 * generation marker, and eval-mcp.js is a program that prints it.
 */
const BUILDER = `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const { buildEval } = await import(process.argv[1]);
const marker = process.pid + "-" + Date.now();
const build = async (_root, out) => {
  mkdirSync(out, { recursive: true });
  for (const f of ${JSON.stringify(FILES)}) {
    await new Promise((r) => setTimeout(r, 30));
    writeFileSync(join(out, f), f === "eval-mcp.js" ? "process.stdout.write(" + JSON.stringify(marker) + ")" : marker);
  }
};
await buildEval(process.argv[2], { build });
`;
/** Starts a node child running `code` (an ES module) with build-eval.mjs as argv[1]; tracked for cleanup. */
function start(code: string, args: string[], nodeArgs: string[] = [], env?: NodeJS.ProcessEnv): Child {
  const proc = spawn(process.execPath, [...nodeArgs, "--input-type=module", "-e", code, BUILD_EVAL, ...args], { stdio: ["ignore", "pipe", "pipe"], env: env ?? process.env });
  let out = "";
  let err = "";
  proc.stdout!.on("data", (d) => { out += String(d); });
  proc.stderr!.on("data", (d) => { err += String(d); });
  const done = new Promise<Done>((ok) => proc.on("close", (status, signal) => ok({ status, signal, out, err })));
  const c = { proc, done };
  children.push(c);
  return c;
}
const child = (code: string, args: string[]) => start(code, args).done;
/** Waits for `file` to exist, at most `ms`. */
async function ready(file: string, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!existsSync(file)) {
    if (Date.now() > until) throw new Error(`child not ready after ${ms} ms: ${file}`);
    await new Promise((res) => setTimeout(res, 5));
  }
}
const slow = (content: string) => async (_root: string, out: string): Promise<void> => {
  mkdirSync(out, { recursive: true });
  for (const f of FILES) writeFileSync(join(out, f), content);
};
const fail = (code: string) => Object.assign(new Error(`injected ${code}`), { code });

describe("immutable generations behind an atomically swapped link (no lock)", () => {
  it("two separate processes building at once from clean both exit 0; one generation; the link resolves to it, whole", async () => {
    const r = root();
    const [a, b] = await Promise.all([child(BUILDER, [r]), child(BUILDER, [r])]);
    expect([a.status, b.status], a.err + b.err).toEqual([0, 0]);
    expect(gens(r)).toHaveLength(1);
    expect(lstatSync(join(r, EVAL_DIST)).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(r, EVAL_DIST))).toBe(`${EVAL_GEN}${gens(r)[0]!}`);
    const markers = new Set(FILES.filter((f) => f !== "eval-mcp.js").map((f) => readFileSync(join(r, EVAL_DIST, f), "utf-8")));
    expect(markers.size).toBe(1);
    expect(stray(r)).toEqual([]);
  });

  it("a separate reader process, resolving the link and launching the bundle during five rebuilds with changed inputs, never sees it missing or mixed", async () => {
    const r = root();
    expect((await child(BUILDER, [r])).status).toBe(0);
    const READER = `
      import { readFileSync, realpathSync, writeFileSync, existsSync } from "node:fs";
      import { execFileSync } from "node:child_process";
      import { join } from "node:path";
      const dist = join(process.argv[2], ${JSON.stringify(EVAL_DIST)});
      const stopFile = join(process.argv[2], "stop");
      writeFileSync(join(process.argv[2], "reading"), "");
      const bad = []; let launches = 0;
      while (!existsSync(stopFile)) {
        try {
          const gen = realpathSync(dist);
          const marks = new Set(${JSON.stringify(FILES.filter((f) => f !== "eval-mcp.js"))}.map((f) => readFileSync(join(gen, f), "utf-8")));
          marks.add(execFileSync(process.execPath, [join(gen, "eval-mcp.js")], { encoding: "utf-8" }));
          if (marks.size !== 1) bad.push("mixed " + [...marks].join("|"));
          launches++;
        } catch (e) { bad.push("missing " + (e.code ?? e.message)); }
      }
      process.stdout.write(JSON.stringify({ bad, launches }));
    `;
    const reader = start(READER, [r]);
    let seen: { bad: string[]; launches: number };
    try {
      await ready(join(r, "reading"));
      for (let i = 1; i <= 5; i++) {
        writeFileSync(join(r, "src", "x.ts"), `v${i}`);
        expect((await child(BUILDER, [r])).status).toBe(0);
      }
    } finally {
      seen = JSON.parse((await stop(reader, join(r, "stop"))).out || '{"bad":["no report"],"launches":0}') as typeof seen;
    }
    expect(seen.bad.slice(0, 3)).toEqual([]);
    expect(seen.bad).toHaveLength(0);
    expect(seen.launches).toBeGreaterThan(5);
    expect(gens(r).length).toBe(6);
  }, 30_000);

  it("the link is never absent: a process spinning on it sees it at every check across 300 swaps", async () => {
    const r = root();
    await buildEval(r, { build: slow("v0") });
    const SPIN = `
      import { lstatSync, writeFileSync, existsSync } from "node:fs";
      import { join } from "node:path";
      const dist = join(process.argv[2], ${JSON.stringify(EVAL_DIST)});
      const stopFile = join(process.argv[2], "stop");
      writeFileSync(join(process.argv[2], "spinning"), "");
      let checks = 0; let missing = 0;
      while (!existsSync(stopFile)) { for (let i = 0; i < 200; i++) { checks++; try { lstatSync(dist); } catch { missing++; } } }
      process.stdout.write(JSON.stringify({ checks, missing }));
    `;
    const spinner = start(SPIN, [r]);
    let seen: { checks: number; missing: number };
    try {
      await ready(join(r, "spinning"));
      for (let i = 1; i <= 300; i++) {
        writeFileSync(join(r, "src", "x.ts"), `s${i}`);
        await buildEval(r, { build: slow(`s${i}`) });
      }
    } finally {
      seen = JSON.parse((await stop(spinner, join(r, "stop"))).out || '{"checks":0,"missing":-1}') as typeof seen;
    }
    expect(seen.checks).toBeGreaterThan(1000);
    expect(seen.missing).toBe(0);
  }, 30_000);

  it("a generation is never replaced: a slower builder of the same digest is discarded, the first one's files untouched", async () => {
    const r = root();
    const builder = (content: string, delayMs: number) => async (_root: string, out: string): Promise<void> => {
      mkdirSync(out, { recursive: true });
      await new Promise((res) => setTimeout(res, delayMs));
      for (const f of FILES) writeFileSync(join(out, f), content);
    };
    const first = buildEval(r, { build: builder("first", 20) });
    const second = buildEval(r, { build: builder("second", 300) });
    expect(await first).toMatchObject({ built: true });
    const gen = realpathSync(join(r, EVAL_DIST));
    const ino = lstatSync(join(gen, "eval-mcp.js")).ino;
    expect(await second).toMatchObject({ built: false });
    expect(realpathSync(join(r, EVAL_DIST))).toBe(gen);
    expect(lstatSync(join(gen, "eval-mcp.js")).ino).toBe(ino);
    for (const f of FILES) expect(readFileSync(join(gen, f), "utf-8")).toBe("first");
    expect(stray(r)).toEqual([]);
  });

  it("a failed build leaves the link and the previous generation intact", async () => {
    const r = root();
    await buildEval(r, { build: slow("v1") });
    const before = readlinkSync(join(r, EVAL_DIST));
    writeFileSync(join(r, "src", "x.ts"), "changed");
    const failing = async (_root: string, out: string): Promise<void> => {
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "eval-mcp.js"), "half");
      throw new Error("tsup failed");
    };
    await expect(buildEval(r, { build: failing })).rejects.toThrow("tsup failed");
    expect(readlinkSync(join(r, EVAL_DIST))).toBe(before);
    for (const f of FILES) expect(readFileSync(join(r, EVAL_DIST, f), "utf-8")).toBe("v1");
    expect(gens(r)).toHaveLength(1);
    expect(stray(r)).toEqual([]);
  });

  it("nothing is pruned on the build path: every generation stays, and the count is reported", async () => {
    const r = root();
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(r, "src", "x.ts"), `p${i}`);
      expect((await buildEval(r, { build: slow(`p${i}`) })).generations).toBe(i + 1);
    }
    expect(gens(r)).toHaveLength(4);
    expect(pruneHint(EVAL_PRUNE_HINT_AT + 1)).toContain("node scripts/build-eval.mjs --prune");
    expect(pruneHint(EVAL_PRUNE_HINT_AT + 1)).toContain("when no test run is active");
  });

  it("--prune keeps the link's current target and removes the rest; with no valid link it removes nothing", async () => {
    const r = root();
    for (const v of ["a", "b", "c"]) {
      writeFileSync(join(r, "src", "x.ts"), v);
      await buildEval(r, { build: slow(v) });
    }
    // The link is moved back to the OLDEST generation (as a republish of a cached one would): it must survive.
    writeFileSync(join(r, "src", "x.ts"), "a");
    await buildEval(r, { build: slow("a") });
    const current = readlinkSync(join(r, EVAL_DIST)).slice(EVAL_GEN.length);
    mkdirSync(join(r, `${EVAL_GEN}tmp-abandoned`));
    expect(pruneGenerations(r)).toHaveLength(3);
    expect(listGenerations(r)).toEqual([current]);
    for (const f of FILES) expect(readFileSync(join(r, EVAL_DIST, f), "utf-8")).toBe("a");
    // The CLI form, on a root whose link is missing: nothing removed.
    const r2 = root();
    mkdirSync(join(r2, `${EVAL_GEN}x`));
    expect(pruneGenerations(r2)).toEqual([]);
    expect(listGenerations(r2)).toEqual(["x"]);
  });

  it("migrates a real .eval-dist directory from an older checkout: kept as a generation, then the link installed", async () => {
    const r = root();
    mkdirSync(join(r, EVAL_DIST));
    writeFileSync(join(r, EVAL_DIST, "eval-mcp.js"), "old");
    await buildEval(r, { build: slow("new") });
    expect(lstatSync(join(r, EVAL_DIST)).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(r, EVAL_DIST, "eval-mcp.js"), "utf-8")).toBe("new");
    const legacy = gens(r).filter((g) => g.startsWith("legacy-"));
    expect(legacy).toHaveLength(1);
    expect(readFileSync(join(r, `${EVAL_GEN}${legacy[0]!}`, "eval-mcp.js"), "utf-8")).toBe("old");
    expect(stray(r)).toEqual([]);
  });

  it("migration: if the link cannot be created, the real directory is never moved", async () => {
    const r = root();
    mkdirSync(join(r, EVAL_DIST));
    writeFileSync(join(r, EVAL_DIST, "eval-mcp.js"), "old");
    await expect(buildEval(r, { build: slow("new"), fsOps: { symlink: () => { throw fail("EPERM"); } } })).rejects.toThrow("injected EPERM");
    expect(lstatSync(join(r, EVAL_DIST)).isDirectory()).toBe(true);
    expect(readFileSync(join(r, EVAL_DIST, "eval-mcp.js"), "utf-8")).toBe("old");
    expect(gens(r).filter((g) => g.startsWith("legacy-"))).toEqual([]);
    expect(stray(r)).toEqual([]);
  });

  it("migration: if the link cannot be renamed into place, the real directory is moved back", async () => {
    const r = root();
    mkdirSync(join(r, EVAL_DIST));
    writeFileSync(join(r, EVAL_DIST, "eval-mcp.js"), "old");
    const rename = (from: string, to: string): void => {
      if (from.includes(`${EVAL_DIST}.link-`)) throw fail("EIO");
      renameSync(from, to);
    };
    await expect(buildEval(r, { build: slow("new"), fsOps: { rename } })).rejects.toThrow("injected EIO");
    expect(lstatSync(join(r, EVAL_DIST)).isDirectory()).toBe(true);
    expect(readFileSync(join(r, EVAL_DIST, "eval-mcp.js"), "utf-8")).toBe("old");
    expect(gens(r).filter((g) => g.startsWith("legacy-"))).toEqual([]);
    expect(stray(r)).toEqual([]);
  });

  it("migration: the move back never overwrites another publisher's link that arrived meanwhile", async () => {
    const r = root();
    mkdirSync(join(r, EVAL_DIST));
    writeFileSync(join(r, EVAL_DIST, "eval-mcp.js"), "old");
    mkdirSync(join(r, `${EVAL_GEN}theirs`));
    writeFileSync(join(r, `${EVAL_GEN}theirs`, "eval-mcp.js"), "theirs");
    // Another publisher installs its link after this one moved the directory aside, then this one's rename fails.
    const rename = (from: string, to: string): void => {
      if (from.includes(`${EVAL_DIST}.link-`)) {
        symlinkSync(`${EVAL_GEN}theirs`, join(r, EVAL_DIST), "dir");
        throw fail("EIO");
      }
      renameSync(from, to);
    };
    await expect(buildEval(r, { build: slow("new"), fsOps: { rename } })).rejects.toThrow("injected EIO");
    expect(readlinkSync(join(r, EVAL_DIST))).toBe(`${EVAL_GEN}theirs`);
    const legacy = gens(r).filter((g) => g.startsWith("legacy-"));
    expect(legacy).toHaveLength(1);
    expect(readFileSync(join(r, `${EVAL_GEN}${legacy[0]!}`, "eval-mcp.js"), "utf-8")).toBe("old");
  });

  it("migration: a concurrent migrator that moved the directory first is tolerated (ENOENT, state read again)", async () => {
    const r = root();
    mkdirSync(join(r, EVAL_DIST));
    writeFileSync(join(r, EVAL_DIST, "eval-mcp.js"), "old");
    // Simulates the other migrator winning between this one's lstat and its rename.
    const rename = (from: string, to: string): void => {
      if (from === join(r, EVAL_DIST) && existsSync(from) && !lstatSync(from).isSymbolicLink()) {
        renameSync(from, join(r, `${EVAL_GEN}legacy-other`));
        throw fail("ENOENT");
      }
      renameSync(from, to);
    };
    await buildEval(r, { build: slow("new"), fsOps: { rename } });
    expect(readFileSync(join(r, EVAL_DIST, "eval-mcp.js"), "utf-8")).toBe("new");
    expect(gens(r).filter((g) => g.startsWith("legacy-"))).toEqual(["legacy-other"]);
    expect(stray(r)).toEqual([]);
  });

  it("migration: two separate migrator processes from one real directory both exit 0; the link is valid and the old files kept once", async () => {
    const r = root();
    mkdirSync(join(r, EVAL_DIST));
    writeFileSync(join(r, EVAL_DIST, "eval-mcp.js"), "old");
    const [a, b] = await Promise.all([child(BUILDER, [r]), child(BUILDER, [r])]);
    expect([a.status, b.status], a.err + b.err).toEqual([0, 0]);
    expect(lstatSync(join(r, EVAL_DIST)).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(r, EVAL_DIST, "eval-cli.js"), "utf-8")).not.toBe("old");
    const legacy = gens(r).filter((g) => g.startsWith("legacy-"));
    expect(legacy).toHaveLength(1);
    expect(readFileSync(join(r, `${EVAL_GEN}${legacy[0]!}`, "eval-mcp.js"), "utf-8")).toBe("old");
    expect(stray(r)).toEqual([]);
  });

  it("a bundle entry started through the link still starts when the link moves between module load and the entry check", () => {
    // Two copies of the real generation beside the package's own (the bundle finds the package from its real path),
    // and a private link to the first. A loader hook swaps that link to the second right after node resolved and
    // read the entry, before it runs: a second resolution of argv[1] would now name the other generation.
    const tag = `${process.pid}-${Date.now().toString(36)}`;
    const genA = join(PKG, `${EVAL_GEN}l2-a-${tag}`);
    const genB = join(PKG, `${EVAL_GEN}l2-b-${tag}`);
    const link = join(PKG, `.eval-l2-${tag}`);
    cleanups.push(() => { for (const p of [genA, genB, link, `${link}.swap`]) rmSync(p, { recursive: true, force: true }); });
    const real = realpathSync(join(PKG, EVAL_DIST));
    cpSync(real, genA, { recursive: true });
    cpSync(real, genB, { recursive: true });
    symlinkSync(genA, link, "dir");
    const hooks = root();
    writeFileSync(join(hooks, "hooks.mjs"), `
      import { renameSync, symlinkSync } from "node:fs";
      let swapped = false;
      export async function load(url, context, next) {
        if (!swapped && url.endsWith("/eval-cli.js")) {
          swapped = true;
          symlinkSync(process.env.L2_TO, process.env.L2_LINK + ".swap", "dir");
          renameSync(process.env.L2_LINK + ".swap", process.env.L2_LINK);
        }
        return next(url, context);
      }
    `);
    writeFileSync(join(hooks, "register.mjs"), `import { register } from "node:module"; register(${JSON.stringify(pathToFileURL(join(hooks, "hooks.mjs")).href)});`);
    const env = { PATH: process.env.PATH ?? "", L2_LINK: link, L2_TO: genB };
    const r = spawnSync(process.execPath, ["--import", pathToFileURL(join(hooks, "register.mjs")).href, join(link, "eval-cli.js"), "--entry", "cli", "--version"], { env, encoding: "utf-8", timeout: 60_000 });
    // The swap happened, so a re-resolution names generation B while the running module is A's.
    expect(realpathSync(link)).toBe(realpathSync(genB));
    // Started: the fault entry refuses without its events log (exit 2). Skipped silently: exit 0, no output.
    expect({ status: r.status, err: r.stderr.trim() }).toEqual({ status: 2, err: "eval-fault-mcp: STORYBLOQ_EVAL_EVENTS is required" });
  }, 60_000);

  it("evalEntryPath resolves the link once to a file inside one generation, and falls back to the link path when unbuilt", () => {
    const p = evalEntryPath(PKG, "eval-cli.js");
    expect(p).toBe(join(realpathSync(join(PKG, EVAL_DIST)), "eval-cli.js"));
    expect(relative(realpathSync(PKG), p).startsWith(EVAL_GEN)).toBe(true);
    const r = root();
    expect(evalEntryPath(r, "eval-cli.js")).toBe(join(r, EVAL_DIST, "eval-cli.js"));
  });

  it("the package's own bundle is a link into a whole generation (the global setup ran)", () => {
    expect(lstatSync(join(PKG, EVAL_DIST)).isSymbolicLink()).toBe(true);
    const gen = realpathSync(join(PKG, EVAL_DIST));
    // A generation sits beside .eval-dist, at the same depth, so a bundle's own-path lookups still find the package.
    expect(dirname(gen)).toBe(realpathSync(PKG));
    expect(relative(realpathSync(PKG), gen).startsWith(EVAL_GEN)).toBe(true);
    for (const f of [...FILES, "build-input.json"]) expect(existsSync(join(gen, f)), f).toBe(true);
  });
});

describe("the shared step is the only way the suite gets the bundle", () => {
  it("the global setup ensures the bundle for the package root and is registered first", () => {
    const config = readFileSync(join(PKG, "vitest.config.ts"), "utf-8");
    expect(config).toMatch(/globalSetup: \["test\/eval-bundle\.global\.ts",/);
    const global = readFileSync(join(PKG, "test", "eval-bundle.global.ts"), "utf-8");
    expect(global).toContain("await buildEval(EVAL_BUNDLE_ROOT);");
  });

  it("every test file that reads the real bundle is known, and none forces, removes or hand-builds it", () => {
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      const p = join(d, e.name);
      if (e.isDirectory()) return e.name === "fixtures" || e.name === "node_modules" ? [] : walk(p);
      return e.name.endsWith(".ts") ? [p] : [];
    });
    const readers: string[] = [];
    for (const file of walk(join(PKG, "test"))) {
      const rel = relative(PKG, file);
      if (rel === "test/tooling/eval-bundle-ensure.test.ts" || rel === "test/eval-bundle.global.ts") continue;
      const text = readFileSync(file, "utf-8");
      if (/\.eval-dist|EVAL_DIST|EVAL_MCP_BUNDLE|eval-(mcp|cli|helper)\.js|buildEval|evalEntryPath/.test(text)) readers.push(rel);
      // Nothing may rebuild the package's bundle by force, delete it, or spawn tsup into it behind the lock.
      expect(text, rel).not.toMatch(/buildEval\([^)]*force:\s*true/);
      expect(text, rel).not.toMatch(/rmSync\([^)]*\.eval-dist/);
      expect(text, rel).not.toMatch(/--tsup-only/);
      // A test that names a bundle entry to spawn resolves it once through evalEntryPath, never by joining the link
      // path (a launcher text that records the link path, as continuity-run's does, is an assertion, not a spawn).
      expect(text, rel).not.toMatch(/=\s*join\([^)]*(\.eval-dist"|EVAL_DIST)\s*,\s*["`]eval-(mcp|cli|helper)\.js/);
    }
    // A new reader must be added here on purpose: it relies on the global setup, never on another file.
    expect(readers.sort()).toEqual([
      "test/compat/t538-setup-old-client.test.ts",
      "test/tooling/continuity-run.test.ts",
      "test/tooling/fake-transport.ts",
      "test/tooling/iss1486-continuity-launch.test.ts",
      "test/tooling/iss1486-policy-options.test.ts",
      "test/tooling/onboarding-eval-regrade.test.ts",
      "test/tooling/t525-a7-launch.test.ts",
      "test/tooling/t538-2a-host.test.ts",
      "test/tooling/t538-client-home.test.ts",
      "test/tooling/t538-headless-policy.test.ts",
      "test/tooling/t538-helper.test.ts",
      "test/tooling/t538-host-faults.test.ts",
      "test/tooling/t538-proxy.test.ts",
      "test/tooling/t538-s3-launcher.test.ts",
      "test/tooling/t538-s5a-fault-entry.test.ts",
    ]);
  });
});
