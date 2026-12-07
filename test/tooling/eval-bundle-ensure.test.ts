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
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildEval, EVAL_DIST, EVAL_GEN, EVAL_METAFILE, pruneGenerations } from "../../scripts/build-eval.mjs";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BUILD_EVAL = join(PKG, "scripts", "build-eval.mjs");
const FILES = ["eval-mcp.js", "eval-cli.js", "eval-helper.js", EVAL_METAFILE];
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
/** A temp root with one input under src/, so its digest changes when that file does. */
const root = (): string => {
  const r = mkdtempSync(join(tmpdir(), "eval-ensure-"));
  roots.push(r);
  mkdirSync(join(r, "src"));
  writeFileSync(join(r, "src", "x.ts"), "v0");
  return r;
};
/** Generation names (without the prefix), temp builds excluded. */
const gens = (r: string) => readdirSync(r).filter((n) => n.startsWith(EVAL_GEN) && !n.startsWith(`${EVAL_GEN}tmp-`)).map((n) => n.slice(EVAL_GEN.length)).sort();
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
function child(code: string, args: string[]): Promise<{ status: number | null; out: string; err: string }> {
  return new Promise((done) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", code, BUILD_EVAL, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => { out += String(d); });
    c.stderr.on("data", (d) => { err += String(d); });
    c.on("close", (status) => done({ status, out, err }));
  });
}
const slow = (content: string) => async (_root: string, out: string): Promise<void> => {
  mkdirSync(out, { recursive: true });
  for (const f of FILES) writeFileSync(join(out, f), content);
};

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
      import { readFileSync, realpathSync } from "node:fs";
      import { execFileSync } from "node:child_process";
      import { join } from "node:path";
      const dist = join(process.argv[2], ${JSON.stringify(EVAL_DIST)});
      const bad = []; let reads = 0; let launches = 0;
      const until = Date.now() + Number(process.argv[3]);
      while (Date.now() < until) {
        try {
          const gen = realpathSync(dist);
          const marks = new Set(${JSON.stringify(FILES.filter((f) => f !== "eval-mcp.js"))}.map((f) => readFileSync(join(gen, f), "utf-8")));
          const launched = execFileSync(process.execPath, [join(gen, "eval-mcp.js")], { encoding: "utf-8" });
          marks.add(launched);
          if (marks.size !== 1) bad.push("mixed " + [...marks].join("|"));
          reads++; launches++;
        } catch (e) { bad.push("missing " + (e.code ?? e.message)); }
      }
      process.stdout.write(JSON.stringify({ bad, reads, launches }));
    `;
    const reader = child(READER, [r, "2500"]);
    for (let i = 1; i <= 5; i++) {
      writeFileSync(join(r, "src", "x.ts"), `v${i}`);
      expect((await child(BUILDER, [r])).status).toBe(0);
    }
    const res = await reader;
    const seen = JSON.parse(res.out) as { bad: string[]; reads: number; launches: number };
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
      const stop = join(process.argv[2], "stop");
      writeFileSync(join(process.argv[2], "spinning"), "");
      let checks = 0; let missing = 0;
      while (!existsSync(stop)) { for (let i = 0; i < 200; i++) { checks++; try { lstatSync(dist); } catch { missing++; } } }
      process.stdout.write(JSON.stringify({ checks, missing }));
    `;
    const spinner = child(SPIN, [r]);
    while (!existsSync(join(r, "spinning"))) await new Promise((res) => setTimeout(res, 5));
    for (let i = 1; i <= 300; i++) {
      writeFileSync(join(r, "src", "x.ts"), `s${i}`);
      await buildEval(r, { build: slow(`s${i}`), now: () => 0 });
    }
    writeFileSync(join(r, "stop"), "");
    const seen = JSON.parse((await spinner).out) as { checks: number; missing: number };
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
  });

  it("pruning keeps the current and the previous generation, and removes older ones only past an hour", () => {
    const r = root();
    const now = Date.now();
    const make = (name: string, ageMs: number) => {
      mkdirSync(join(r, `${EVAL_GEN}${name}`), { recursive: true });
      const t = (now - ageMs) / 1000;
      utimesSync(join(r, `${EVAL_GEN}${name}`), t, t);
    };
    make("current", 3 * 3600_000);
    make("previous", 2 * 3600_000);
    make("old-but-young", 30 * 60_000);
    make("old", 4 * 3600_000);
    make("older", 5 * 3600_000);
    make("tmp-abandoned", 2 * 3600_000);
    make("previous-candidate-older", 6 * 3600_000);
    // previous = the newest generation other than the current: old-but-young; it stays.
    expect(pruneGenerations(r, "current", now).sort()).toEqual(["tmp-abandoned", "old", "older", "previous", "previous-candidate-older"].sort());
    expect(readdirSync(r).filter((n) => n.startsWith(EVAL_GEN)).sort()).toEqual([`${EVAL_GEN}current`, `${EVAL_GEN}old-but-young`]);
    // With nothing young, the newest non-current one is kept as previous whatever its age.
    const r2 = root();
    mkdirSync(join(r2, `${EVAL_GEN}cur`));
    for (const [n, h] of [["p", 2], ["q", 3]] as const) {
      mkdirSync(join(r2, `${EVAL_GEN}${n}`));
      utimesSync(join(r2, `${EVAL_GEN}${n}`), (now - h * 3600_000) / 1000, (now - h * 3600_000) / 1000);
    }
    expect(pruneGenerations(r2, "cur", now)).toEqual(["q"]);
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
      if (/\.eval-dist|EVAL_DIST|EVAL_MCP_BUNDLE|eval-(mcp|cli|helper)\.js|buildEval/.test(text)) readers.push(rel);
      // Nothing may rebuild the package's bundle by force, delete it, or spawn tsup into it behind the lock.
      expect(text, rel).not.toMatch(/buildEval\([^)]*force:\s*true/);
      expect(text, rel).not.toMatch(/rmSync\([^)]*\.eval-dist/);
      expect(text, rel).not.toMatch(/--tsup-only/);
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
