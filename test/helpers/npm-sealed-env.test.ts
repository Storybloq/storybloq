/**
 * npmSealedEnv: npm reads npm_config_* in any letter case and takes the last one it meets, so a test's npm or npx
 * child is sealed only when no inherited one, in any case, is left beside the sealed values.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { E2ECliFixture } from "./e2e-cli.js";
import { npmSealedEnv } from "./npm-sealed-env.js";

const TEST_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
let inherited = "";
beforeAll(() => { inherited = mkdtempSync(join(tmpdir(), "npm-inherited-")); });
afterAll(() => { if (inherited !== "") rmSync(inherited, { recursive: true, force: true }); });

/** Both spellings of the settings that keep a child off ~/.npm and the registry; the lower-case one comes first, as npm itself leaves them for its children. */
const conflicting = () => ({
  npm_config_cache: join(inherited, "lower"),
  NPM_CONFIG_CACHE: join(inherited, "upper"),
  npm_config_offline: "false",
  Npm_Config_Offline: "false",
  npm_config_userconfig: join(inherited, "npmrc"),
  NPM_CONFIG_USERCONFIG: join(inherited, "NPMRC"),
  NPM_CONFIG_UPDATE_NOTIFIER: "true",
  NPM_CONFIG_REGISTRY: "http://127.0.0.1:9/",
});
const SEALED = ["npm_config_cache", "npm_config_globalconfig", "npm_config_logs_dir", "npm_config_offline", "npm_config_update_notifier", "npm_config_userconfig"];

/** The environment that each start of npm or npx by name has in the end: undefined when it is given none, or when something after it could replace it. */
function npmStarts(file: string, code: string): (string | undefined)[] {
  const found: (string | undefined)[] = [];
  const visit = (n: ts.Node): void => {
    ts.forEachChild(n, visit);
    if (!ts.isCallExpression(n) || !/(?:^|\.)(?:spawn|execFile)(?:Sync)?$/.test(n.expression.getText())) return;
    const command = n.arguments[0];
    if (command === undefined || !ts.isStringLiteralLike(command) || !/^np[mx]$/.test(command.text)) return;
    const members = n.arguments.find(ts.isObjectLiteralExpression)?.properties ?? [];
    const last = [...members].reverse().find((p) => ts.isSpreadAssignment(p) || ts.isComputedPropertyName(p.name!) || /^["']?env["']?$/.test(p.name!.getText()));
    found.push(last !== undefined && ts.isPropertyAssignment(last) && !ts.isComputedPropertyName(last.name) ? last.initializer.getText() : undefined);
  };
  visit(ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true));
  return found;
}

describe("npmSealedEnv", () => {
  it("drops every inherited npm_config_ variable in any letter case, from the parent and from the extras, and keeps the rest", () => {
    const npm = npmSealedEnv({ CI: "1", NPM_CONFIG_PREFIX: "/extra" }, { ...conflicting(), PATH: "/bin", npm_lifecycle_event: "test" });
    try {
      const config = Object.keys(npm.env).filter((k) => /^npm_config_/i.test(k));
      expect(config.sort()).toEqual(SEALED);
      expect(Object.values(npm.env).filter((v) => v?.startsWith(inherited))).toEqual([]);
      expect([npm.env.npm_config_offline, npm.env.npm_config_update_notifier]).toEqual(["true", "false"]);
      expect([npm.env.PATH, npm.env.CI, npm.env.npm_lifecycle_event]).toEqual(["/bin", "1", "test"]);
    } finally {
      npm.cleanup();
    }
  });

  it("npm itself reads the sealed values when the parent has conflicting ones", () => {
    const npm = npmSealedEnv({}, { ...process.env, ...conflicting() });
    try {
      const out = execFileSync("npm", ["config", "get", "cache", "userconfig", "offline"], { cwd: inherited, encoding: "utf-8", env: npm.env });
      expect(out.trim().split("\n")).toEqual([`cache=${npm.env.npm_config_cache}`, `userconfig=${npm.env.npm_config_userconfig}`, "offline=true"]);
    } finally {
      npm.cleanup();
    }
  }, 60_000);

  it("every test that starts npm or npx by name gives it a sealed environment, whole", () => {
    const sealed = new Set<string>();
    const others: string[] = [];
    for (const file of readdirSync(TEST_DIR, { recursive: true, encoding: "utf-8" })) {
      if (!file.endsWith(".ts") || file.startsWith("fixtures")) continue;
      const src = readFileSync(join(TEST_DIR, file), "utf-8");
      if (!/["'`]np[mx]["'`]/.test(src)) continue;
      for (const env of npmStarts(file, src)) {
        if (env === "npm.env" && src.includes("const npm = npmSealedEnv(")) sealed.add(file);
        else others.push(`${file}: ${env ?? "no environment that stays its own"}`);
      }
    }
    expect([...sealed]).toEqual(expect.arrayContaining(["helpers/git-config-tripwire-wiring.test.ts", "helpers/project-root-env-scrub.test.ts", "tooling/continuity-run.test.ts"]));
    // npmEnv() there is a minimal environment: nothing is inherited.
    expect(others).toEqual(["tooling/t538-s5a-fault-entry.test.ts: npmEnv()", "tooling/t538-s5a-fault-entry.test.ts: npmEnv()"]);
  });

  it.each([
    ["{ cwd, env: npm.env }", "npm.env"],
    ["{ ...options, env: npm.env }", "npm.env"],
    ["{ env: npm.env, ...options }", undefined],
    ["{ env: npm.env, [name]: value }", undefined],
    ['{ env: npm.env, "env": process.env }', "process.env"],
    ["{ nested: { env: npm.env } }", undefined],
    ["options", undefined],
  ])("a start with the options %s ends up with the environment %s", (options, env) => {
    expect(npmStarts("a.ts", `execFileSync("npm", ["test"], ${options}); // spawn("npm", [], { env: npm.env })`)).toEqual([env]);
  });

  it("listing this file leaves nothing in TMPDIR and does not take its parent's HOME or NODE_OPTIONS", async () => {
    const e2e = await E2ECliFixture.create();
    try {
      const [own, theirs] = [join(e2e.root, "tmp"), join(e2e.root, "theirs")];
      mkdirSync(own);
      // Long ago: a change shows then also on a file system that keeps only whole seconds.
      const longAgo = new Date("2001-01-01T00:00:00Z");
      utimesSync(own, longAgo, longAgo);
      // A listing runs the package's global setup, which makes directories in TMPDIR, removes them again, and reads the clients' files below HOME. Each of these two values would stop it.
      mkdirSync(join(theirs, ".claude", "settings.json"), { recursive: true });
      vi.stubEnv("HOME", theirs);
      vi.stubEnv("NODE_OPTIONS", `--import=${join(theirs, "none.mjs")}`);
      const [pkg, file] = [join(TEST_DIR, ".."), "test/helpers/npm-sealed-env.test.ts"];
      const listed = execFileSync(process.execPath, [join(pkg, "node_modules", "vitest", "vitest.mjs"), "list", file], { cwd: pkg, encoding: "utf-8", env: e2e.minimalEnv({ PATH: process.env.PATH!, TMPDIR: own }) });
      expect(listed).toContain(`${file} > npmSealedEnv > `);
      expect(readdirSync(own)).toEqual([]);
      expect(statSync(own).mtimeMs, "the setup's directories came and went there").toBeGreaterThan(longAgo.getTime());
    } finally {
      vi.unstubAllEnvs();
      await e2e.cleanup();
    }
  }, 60_000);
});
