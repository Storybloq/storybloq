/**
 * Suite reliability (T-570 gate): the evaluation bundle is ensured once per
 * run by a global setup, and buildEval is safe under concurrent callers.
 * Before this, continuity-run read .eval-dist/ without building it and passed
 * only when a t538 file had built it earlier in the same run: alone in a fresh
 * clone it failed 92 of 213 rows on "the evaluation bundle .eval-dist/eval-mcp.js
 * is missing".
 *
 * The concurrency rows use a temp root and an injected builder, never the
 * package's own .eval-dist, which other files read while this one runs.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildEval, EVAL_DIST, EVAL_LOCK, EVAL_METAFILE } from "../../scripts/build-eval.mjs";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const FILES = ["eval-mcp.js", "eval-cli.js", "eval-helper.js", EVAL_METAFILE];
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const root = (): string => { const r = mkdtempSync(join(tmpdir(), "eval-ensure-")); roots.push(r); return r; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A builder that writes the bundle one file at a time, slowly, so a reader could see a partial one. */
function slowBuilder(log: string[], content = "v1") {
  return async (_root: string, out: string): Promise<void> => {
    log.push(out);
    mkdirSync(out, { recursive: true });
    for (const f of FILES) {
      await sleep(40);
      writeFileSync(join(out, f), content);
    }
  };
}
const leftovers = (r: string) => readdirSync(r).filter((n) => n.startsWith(`${EVAL_DIST}.`));

describe("buildEval under concurrent callers", () => {
  it("four concurrent callers build once, and a reader never sees a partial bundle", async () => {
    const r = root();
    const log: string[] = [];
    const partial: string[] = [];
    let reading = true;
    const reader = (async () => {
      while (reading) {
        const dist = join(r, EVAL_DIST);
        if (existsSync(dist)) {
          const present = readdirSync(dist);
          if (!FILES.every((f) => present.includes(f)) || !present.includes("build-input.json")) partial.push(present.join(","));
        }
        await sleep(2);
      }
    })();
    const results = await Promise.all([0, 1, 2, 3].map(() => buildEval(r, { build: slowBuilder(log) })));
    reading = false;
    await reader;
    expect(log).toHaveLength(1);
    expect(results.filter((x) => x.built)).toHaveLength(1);
    expect(new Set(results.map((x) => x.digest)).size).toBe(1);
    expect(partial).toEqual([]);
    expect(leftovers(r)).toEqual([]);
    expect(JSON.parse(readFileSync(join(r, EVAL_DIST, "build-input.json"), "utf-8")).evalInputDigest).toBe(results[0]!.digest);
    // A later call finds it current and builds nothing.
    expect(await buildEval(r, { build: slowBuilder(log) })).toMatchObject({ built: false });
    expect(log).toHaveLength(1);
  });

  it("a lock left by a process that is gone is taken over", async () => {
    const r = root();
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
    mkdirSync(join(r, EVAL_LOCK));
    writeFileSync(join(r, EVAL_LOCK, "owner"), String(dead));
    const log: string[] = [];
    expect(await buildEval(r, { build: slowBuilder(log), lockWaitMs: 5_000 })).toMatchObject({ built: true });
    expect(log).toHaveLength(1);
    expect(leftovers(r)).toEqual([]);
  });

  it("a lock held by a live process is waited on, then reported by name, never broken", async () => {
    const r = root();
    mkdirSync(join(r, EVAL_LOCK));
    writeFileSync(join(r, EVAL_LOCK, "owner"), String(process.pid));
    const log: string[] = [];
    await expect(buildEval(r, { build: slowBuilder(log), lockWaitMs: 200 })).rejects.toThrow(`${EVAL_LOCK} held by pid ${process.pid}`);
    expect(log).toEqual([]);
    expect(existsSync(join(r, EVAL_LOCK, "owner"))).toBe(true);
  });

  it("a failed rebuild leaves the previous complete bundle in place and no temp or lock behind", async () => {
    const r = root();
    await buildEval(r, { build: slowBuilder([], "v1") });
    const failing = async (_root: string, out: string): Promise<void> => {
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "eval-mcp.js"), "half");
      throw new Error("tsup failed");
    };
    await expect(buildEval(r, { force: true, build: failing })).rejects.toThrow("tsup failed");
    for (const f of FILES) expect(readFileSync(join(r, EVAL_DIST, f), "utf-8")).toBe("v1");
    expect(leftovers(r)).toEqual([]);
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
