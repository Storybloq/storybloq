/**
 * The duplicate-name detector behind scripts/check-duplicate-test-names.mjs. The script's whole-package listing
 * (about 94 s, a nested vitest) runs only in the release gate; these rows pin the pure detector and the sealed
 * environment, and launch nothing.
 */
import { describe, expect, it } from "vitest";
import { findDuplicateTestNames, main, sealedListEnv } from "../../scripts/check-duplicate-test-names.mjs";

describe("duplicate test names (check-duplicate-test-names)", () => {
  it("names each (file, full name) collected more than once, with its count; the same name in another file is not a duplicate", () => {
    const entries = [
      { file: "test/a.test.ts", name: "block > refuses a bad id" },
      { file: "test/a.test.ts", name: "block > refuses a bad id" },
      { file: "test/a.test.ts", name: "block > refuses a bad id" },
      { file: "test/a.test.ts", name: "block > refuses a bad label" },
      { file: "test/b.test.ts", name: "block > refuses a bad label" },
      { file: "test/b.test.ts", name: "other > passes" },
    ];
    expect(findDuplicateTestNames(entries)).toEqual([{ file: "test/a.test.ts", name: "block > refuses a bad id", count: 3 }]);
  });

  it("a listing whose full names are all distinct has no duplicate", () => {
    const entries = [
      { file: "test/a.test.ts", name: "block > refuses a bad id: \"Flip5\"" },
      { file: "test/a.test.ts", name: "block > refuses a bad id: \"p35\"" },
      { file: "test/b.test.ts", name: "block > refuses a bad id: \"Flip5\"" },
    ];
    expect(findDuplicateTestNames(entries)).toEqual([]);
  });

  it("the listing's environment is sealed: config dirs in the temp root, CLAUDE_CONFIG_DIR removed, npm offline and quiet", () => {
    const env = sealedListEnv("/t", { PATH: "/bin", HOME: "/real", CLAUDE_CONFIG_DIR: "/real/.claude", CODEX_HOME: "/real/.codex" });
    expect(env).toMatchObject({
      PATH: "/bin",
      HOME: "/t",
      CODEX_HOME: "/t/.codex",
      STORYBLOQ_GLOBAL_DIR: "/t/global",
      XDG_CONFIG_HOME: "/t/.config",
      GIT_CONFIG_NOSYSTEM: "1",
      npm_config_cache: "/t/npm-cache",
      npm_config_offline: "true",
      npm_config_update_notifier: "false",
    });
    expect("CLAUDE_CONFIG_DIR" in env).toBe(false);
  });

  it("refuses to list from inside a vitest process (exit 2), so it never runs beside the suite", () => {
    expect(main([])).toBe(2);
  });
});
