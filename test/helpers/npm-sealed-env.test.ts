/**
 * npmSealedEnv: npm reads npm_config_* in any letter case and takes the last one it meets, so a test's npm or npx
 * child is sealed only when no inherited one, in any case, is left beside the sealed values.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { callText, stripComments } from "./cli-spawn-scan.js";
import { npmSealedEnv } from "./npm-sealed-env.js";

const TEST_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const inherited = mkdtempSync(join(tmpdir(), "npm-inherited-"));
afterAll(() => rmSync(inherited, { recursive: true, force: true }));

/** Both spellings of the settings that keep a child off ~/.npm and the registry; the lower-case one comes first, as npm itself leaves them for its children. */
const conflicting = {
  npm_config_cache: join(inherited, "lower"),
  NPM_CONFIG_CACHE: join(inherited, "upper"),
  npm_config_offline: "false",
  Npm_Config_Offline: "false",
  npm_config_userconfig: join(inherited, "npmrc"),
  NPM_CONFIG_USERCONFIG: join(inherited, "NPMRC"),
  NPM_CONFIG_UPDATE_NOTIFIER: "true",
  NPM_CONFIG_REGISTRY: "http://127.0.0.1:9/",
};
const SEALED = ["npm_config_cache", "npm_config_globalconfig", "npm_config_logs_dir", "npm_config_offline", "npm_config_update_notifier", "npm_config_userconfig"];

describe("npmSealedEnv", () => {
  it("drops every inherited npm_config_ variable in any letter case, from the parent and from the extras, and keeps the rest", () => {
    const npm = npmSealedEnv({ CI: "1", NPM_CONFIG_PREFIX: "/extra" }, { ...conflicting, PATH: "/bin", npm_lifecycle_event: "test" });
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
    const npm = npmSealedEnv({}, { ...process.env, ...conflicting });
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
      const src = stripComments(readFileSync(join(TEST_DIR, file), "utf-8"));
      for (const m of src.matchAll(/\b(?:spawn|spawnSync|execFile|execFileSync)\(\s*["'`]np[mx]["'`]/g)) {
        const env = /\benv:\s*([\w.]+(?:\(\))?)\s*[,}]/.exec(callText(src, src.indexOf("(", m.index)))?.[1];
        if (env === "npm.env" && src.includes("const npm = npmSealedEnv(")) sealed.add(file);
        else others.push(`${file}: ${env ?? "no environment of its own"}`);
      }
    }
    expect([...sealed]).toEqual(expect.arrayContaining(["helpers/git-config-tripwire-wiring.test.ts", "helpers/project-root-env-scrub.test.ts", "tooling/continuity-run.test.ts"]));
    // npmEnv() there is a minimal environment: nothing is inherited.
    expect(others).toEqual(["tooling/t538-s5a-fault-entry.test.ts: npmEnv()", "tooling/t538-s5a-fault-entry.test.ts: npmEnv()"]);
  });
});
