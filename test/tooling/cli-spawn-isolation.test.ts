/**
 * T-577 B: a structural pin. A test that spawns the BUILT CLI must do it
 * through the isolated E2ECliFixture (runE2ECli, or a spawn passing
 * `env: fixture.env(...)`), so the subprocess runs under a scratch HOME,
 * CODEX_HOME, STORYBLOQ_GLOBAL_DIR and XDG config with git escape variables
 * removed. A real-CLI subprocess with the inherited environment can write
 * machine-wide records outside its temp board (T-577 A's first commit-scope row
 * rewrote the real skill refresh-ownership record this way, 2026-12-07).
 *
 * The verdict is test/helpers/cli-spawn-scan.ts `isUnisolatedCliSpawner`: each
 * spawn of the built CLI is judged on its own (comments removed; a fixture name
 * in a comment, an unused import, or an isolated call beside a bare one exempts
 * nothing), plus a file-level rule for a CLI path that reaches a spawn through
 * function parameters. Its residual is stated there.
 *
 * WHAT THIS PREVENTS AND WHAT IT DOES NOT. The files below did this before the
 * pin existed. A new offending file that is not listed fails. A listed file that
 * no longer offends fails until its entry is removed: the list may only shrink.
 * Adding a file AND its entry is NOT prevented here (there is no automated run
 * against a base revision); it is made visible: the list is pinned a second time
 * by its count and the sha256 of the sorted list, so growing it takes two more
 * deliberate edits that a reviewer sees. Additions are detected by review, not
 * prevented.
 */
import { describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isUnisolatedCliSpawner } from "../helpers/cli-spawn-scan.js";
import { E2ECliFixture, INHERITED_SCRUB } from "../helpers/e2e-cli.js";
import { fixtureGitEnv, GIT_ESCAPE_VARS } from "../helpers/git-fixture.js";

const PKG = fileURLToPath(new URL("../..", import.meta.url));

const FROZEN_UNISOLATED: readonly string[] = [
  // A REASONED, permanent entry (ruling a): it runs only with a real codex binary (STORYBLOQ_REAL_CODEX=1) and runs
  // the CLI inside `codex sandbox`, whose workspace contains the row's own scratch HOME and CODEX_HOME (a literal env,
  // nothing inherited); moving HOME to a fixture outside that root would change what the sandbox lets the CLI write.
  "test/cli/setup-review-real-codex.test.ts",
  // A REASONED, permanent entry (ruling a): its end-to-end rows test the very variables the fixture imposes (where
  // the update cache lands with CLAUDE_CONFIG_DIR, with STORYBLOQ_GLOBAL_DIR, and with both unset under the row's own
  // HOME), so a fixture would make them vacuous. Its child env is a literal with nothing inherited and a fetch stub.
  "test/core/iss1492-update-cache-dir.test.ts",
  // A REASONED, permanent entry (K2): T3 symlinks the built CLI into a node_modules/.bin launcher to test, in process,
  // that PATH resolution does not make it the global install; the link is never run and the file spawns only mkfifo,
  // but a link to the CLI is conservatively counted.
  "test/core/skill-version-marker.test.ts",
  // A REASONED, permanent entry (ruling R1 a): it runs the CLI only as the continuity launcher's storybloqExecutable,
  // inside the launcher's own env -i allowlist with a scratch HOME (scripts/continuity-run.ts); a fixture cannot stand
  // in for the product's own sealed launcher environment.
  "test/tooling/continuity-run.test.ts",
  // A REASONED, permanent entry (ruling): it runs the CLI only through the signed-in launcher
  // (scripts/continuity-signed-in.ts), the product's own sealed env -i allowlist with a scratch HOME.
  "test/tooling/continuity-signed-in.test.ts",
  // A REASONED, permanent entry (ruling R1 a): it runs the CLI only as the continuity launcher's storybloqExecutable,
  // inside the launcher's own env -i allowlist with a scratch HOME (scripts/continuity-run.ts); a fixture cannot stand
  // in for the product's own sealed launcher environment.
  "test/tooling/iss1486-continuity-launch.test.ts",
];
/** The second pin (Y4): the count and the sha256 of the sorted list joined by newlines. */
const FROZEN_COUNT = 6;
const FROZEN_DIGEST = "602a556497b3492dfa436002690c48dfb882be47456aa262fb9725d581e7b29a";

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && e.name !== "fixtures") out.push(...testFiles(full));
    } else if (e.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

function offenders(): string[] {
  return testFiles(join(PKG, "test"))
    .filter((f) => isUnisolatedCliSpawner(readFileSync(f, "utf-8")))
    .map((f) => relative(PKG, f).split("\\").join("/"))
    .sort();
}

export function listDigest(list: readonly string[]): string {
  return createHash("sha256").update([...list].sort().join("\n")).digest("hex");
}

describe("CLI spawn isolation (T-577 B)", () => {
  const found = offenders();

  it("no test file outside the frozen list spawns the built CLI without the isolated fixture", () => {
    expect(found.filter((f) => !FROZEN_UNISOLATED.includes(f)), "spawn the built CLI through E2ECliFixture (test/helpers/e2e-cli.ts)").toEqual([]);
  });

  it("the frozen list only shrinks: every listed file still offends", () => {
    expect(FROZEN_UNISOLATED.filter((f) => !found.includes(f)), "remove these entries, and update FROZEN_COUNT and FROZEN_DIGEST").toEqual([]);
  });

  it("the list matches its second pin (count and digest)", () => {
    expect(FROZEN_UNISOLATED.length).toBe(FROZEN_COUNT);
    expect(listDigest(FROZEN_UNISOLATED)).toBe(FROZEN_DIGEST);
  });

  it("an added file with a matching entry fails the count and the digest", () => {
    const grown = [...FROZEN_UNISOLATED, "test/cli/new-bare.test.ts"];
    expect(grown.length).not.toBe(FROZEN_COUNT);
    expect(listDigest(grown)).not.toBe(FROZEN_DIGEST);
  });
});

describe("the fixture keeps every child off the npm registry (NO_UPDATE_NOTIFIER, npm_config_update_notifier)", () => {
  it("env() and minimalEnv() set NO_UPDATE_NOTIFIER=1 by default, whatever the parent has, and an explicit override wins", async () => {
    const f = await E2ECliFixture.create();
    const saved = process.env.NO_UPDATE_NOTIFIER;
    delete process.env.NO_UPDATE_NOTIFIER;
    try {
      expect(f.env().NO_UPDATE_NOTIFIER).toBe("1");
      expect(f.minimalEnv({ PATH: "/usr/bin" }).NO_UPDATE_NOTIFIER).toBe("1");
      process.env.NO_UPDATE_NOTIFIER = "";
      expect(f.env().NO_UPDATE_NOTIFIER).toBe("1");
      expect(f.env({ NO_UPDATE_NOTIFIER: "" }).NO_UPDATE_NOTIFIER).toBe("");
      expect(f.minimalEnv({ NO_UPDATE_NOTIFIER: "" }).NO_UPDATE_NOTIFIER).toBe("");
    } finally {
      if (saved === undefined) delete process.env.NO_UPDATE_NOTIFIER;
      else process.env.NO_UPDATE_NOTIFIER = saved;
      await f.cleanup();
    }
  });
  it("env() and minimalEnv() turn npm's own update notifier off by default, whatever the parent has, and an explicit override wins", async () => {
    const f = await E2ECliFixture.create();
    const saved = process.env.npm_config_update_notifier;
    process.env.npm_config_update_notifier = "true";
    try {
      expect(f.env().npm_config_update_notifier).toBe("false");
      expect(f.minimalEnv({ PATH: "/usr/bin" }).npm_config_update_notifier).toBe("false");
      expect(f.env({ npm_config_update_notifier: "true" }).npm_config_update_notifier).toBe("true");
      expect(f.minimalEnv({ npm_config_update_notifier: "true" }).npm_config_update_notifier).toBe("true");
    } finally {
      if (saved === undefined) delete process.env.npm_config_update_notifier;
      else process.env.npm_config_update_notifier = saved;
      await f.cleanup();
    }
  });
});

describe("E2ECliFixture.minimalEnv (E1)", () => {
  it("carries exactly the fixture's directories and the caller's extras, nothing from the parent, and refuses a protected key", async () => {
    const f = await E2ECliFixture.create();
    const keys = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_PARAMETERS"] as const;
    const saved = keys.map((k) => process.env[k]);
    Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/x", GIT_CONFIG_PARAMETERS: "'core.hookspath'='/x'" });
    try {
      expect(f.minimalEnv({ PATH: "/usr/bin", GIT_CONFIG_NOSYSTEM: "1" })).toEqual({
        PATH: "/usr/bin", GIT_CONFIG_NOSYSTEM: "1", NO_UPDATE_NOTIFIER: "1", npm_config_update_notifier: "false", NODE_V8_COVERAGE: "",
        HOME: f.home, USERPROFILE: f.home, CODEX_HOME: f.codexHome, STORYBLOQ_GLOBAL_DIR: f.globalDir, XDG_CONFIG_HOME: f.xdgConfigHome,
      });
      expect(() => f.minimalEnv({ HOME: "/elsewhere" })).toThrow(/HOME is not permitted/);
    } finally {
      keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
      await f.cleanup();
    }
  });

  it("a child started with it sees no coverage directory when this process has one, unless the caller names one", async () => {
    const f = await E2ECliFixture.create();
    const [suites, own] = [join(f.root, "suite-coverage"), join(f.root, "own-coverage")];
    const sees = (extra: Record<string, string>): string =>
      spawnSync(process.execPath, ["-p", "JSON.stringify(process.env.NODE_V8_COVERAGE)"], { cwd: f.root, encoding: "utf-8", env: f.minimalEnv({ TMPDIR: f.root, ...extra }) }).stdout.trim();
    vi.stubEnv("NODE_V8_COVERAGE", suites);
    try {
      expect([sees({}), sees({ NODE_V8_COVERAGE: own })]).toEqual(['""', JSON.stringify(own)]);
      expect([suites, own].map((dir) => existsSync(dir))).toEqual([false, true]);
    } finally {
      vi.unstubAllEnvs();
      await f.cleanup();
    }
  }, 60_000);
});

describe("E2ECliFixture.env drops the redirecting variables from the inherited environment (INHERITED_SCRUB)", () => {
  const ambient: Record<string, string> = {
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/x", GIT_CONFIG_KEY_12: "a.b", GIT_CONFIG_VALUE_12: "c",
    GIT_CONFIG_PARAMETERS: "'core.hookspath'='/x'", GIT_CONFIG_GLOBAL: "/real/.gitconfig", GIT_CONFIG_SYSTEM: "/etc/gitconfig", GIT_CONFIG_NOSYSTEM: "0",
    GIT_CEILING_DIRECTORIES: "/real", GIT_NAMESPACE: "ns", GIT_ALTERNATE_OBJECT_DIRECTORIES: "/real/objects", GIT_EXEC_PATH: "/real/libexec", GIT_TEMPLATE_DIR: "/real/templates",
    npm_config_cache: "/real/.npm", npm_config_userconfig: "/real/.npmrc", npm_config_globalconfig: "/real/etc/npmrc", npm_config_prefix: "/real/prefix", NPM_CONFIG_CACHE: "/real/.npm2", NPM_CONFIG_UPDATE_NOTIFIER: "true", "npm_config_update-notifier": "true",
    XDG_STATE_HOME: "/real/state", XDG_DATA_HOME: "/real/data", XDG_CACHE_HOME: "/real/cache",
    // Not scrubbed, on purpose: git and session identity, and an unrelated npm setting.
    GIT_AUTHOR_NAME: "inherited author", CLAUDE_CODE_SESSION_ID: "inherited-session", npm_config_loglevel: "warn",
  };
  const kept = ["GIT_AUTHOR_NAME", "CLAUDE_CODE_SESSION_ID", "npm_config_loglevel"];
  /** Dropped, then set by env() itself. */
  const defaults = ["GIT_CONFIG_NOSYSTEM", "npm_config_update_notifier"];
  async function withAmbient(body: (f: E2ECliFixture) => void): Promise<void> {
    const f = await E2ECliFixture.create();
    const saved = Object.keys(ambient).map((k) => [k, process.env[k]] as const);
    Object.assign(process.env, ambient);
    try {
      body(f);
    } finally {
      for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      await f.cleanup();
    }
  }

  it("an inherited value of every listed variable, GIT_CONFIG_KEY_n / VALUE_n and npm_config_* in any case or with - for _, does not reach the child", () =>
    withAmbient((f) => {
      const env = f.env();
      const leaked = Object.keys(ambient).filter((k) => !kept.includes(k) && k in env && !defaults.includes(k));
      expect(leaked).toEqual([]);
      for (const k of INHERITED_SCRUB) if (!defaults.includes(k)) expect(k in env, k).toBe(false);
    }));

  it("an explicit override of a listed variable still reaches the child", () =>
    withAmbient((f) => {
      const env = f.env({ npm_config_prefix: "/fixture/prefix", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "x.y", GIT_CONFIG_VALUE_0: "z", XDG_STATE_HOME: "/fixture/state" });
      expect([env.npm_config_prefix, env.GIT_CONFIG_COUNT, env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_VALUE_0, env.XDG_STATE_HOME]).toEqual(["/fixture/prefix", "1", "x.y", "z", "/fixture/state"]);
    }));

  it("GIT_CONFIG_NOSYSTEM is the fixture's safe default, not the inherited value, so the system config stays unread (G1)", () =>
    withAmbient((f) => {
      expect(process.env.GIT_CONFIG_NOSYSTEM).toBe("0");
      expect(f.env().GIT_CONFIG_NOSYSTEM).toBe("1");
      expect("GIT_CONFIG_SYSTEM" in f.env()).toBe(false);
    }));

  it("an explicit GIT_CONFIG_NOSYSTEM override wins over the default (G1)", () =>
    withAmbient((f) => {
      expect(f.env({ GIT_CONFIG_NOSYSTEM: "0" }).GIT_CONFIG_NOSYSTEM).toBe("0");
    }));

  it("git and session identity variables and unlisted npm settings are inherited unchanged", () =>
    withAmbient((f) => {
      const env = f.env();
      expect(kept.map((k) => env[k])).toEqual(["inherited author", "inherited-session", "warn"]);
    }));
});

describe("E2ECliFixture.minimalEnv accepts a git escape variable only inside the fixture's own root (A)", () => {
  async function withFixture(body: (f: E2ECliFixture, outside: string) => void): Promise<void> {
    const f = await E2ECliFixture.create();
    const outside = mkdtempSync(join(tmpdir(), "a-outside-"));
    try {
      body(f, outside);
    } finally {
      vi.restoreAllMocks();
      rmSync(outside, { recursive: true, force: true });
      await f.cleanup();
    }
  }
  const env = (f: E2ECliFixture, value: string) => f.minimalEnv({ PATH: "/usr/bin", GIT_DIR: value, GIT_OBJECT_DIRECTORY: join(f.root, "decoy", ".git", "objects") });

  it("a decoy repository inside the root (existing or not yet created) is accepted unchanged", () =>
    withFixture((f) => {
      expect(env(f, join(f.root, "decoy", ".git")).GIT_DIR).toBe(join(f.root, "decoy", ".git"));
      mkdirSync(join(f.root, "made", ".git"), { recursive: true });
      expect(env(f, join(f.root, "made", ".git")).GIT_DIR).toBe(join(f.root, "made", ".git"));
    }));
  it("a path outside the root throws", () =>
    withFixture((f, outside) => expect(() => env(f, join(outside, ".git"))).toThrow(/GIT_DIR is not permitted -- it would point git outside/)));
  it('a ".." escape throws, even one that a symlink makes look inside lexically', () =>
    withFixture((f, outside) => {
      expect(() => env(f, `${f.root}/../elsewhere/.git`)).toThrow(/GIT_DIR is not permitted -- a "\.\." segment/);
      symlinkSync(join(outside, "deep"), join(f.root, "hop"));
      mkdirSync(join(outside, "deep"));
      expect(() => env(f, `${f.root}/hop/../inside/.git`)).toThrow(/GIT_DIR is not permitted/);
    }));
  it("a symlink inside the root that points outside throws", () =>
    withFixture((f, outside) => {
      symlinkSync(outside, join(f.root, "link"));
      expect(() => env(f, join(f.root, "link", ".git"))).toThrow(/GIT_DIR is not permitted -- it would point git outside/);
    }));
  it("a sibling path sharing the root's prefix throws", () =>
    withFixture((f) => expect(() => env(f, `${f.root}-sibling/.git`)).toThrow(/GIT_DIR is not permitted -- it would point git outside/)));
  it("a contained gitfile naming a repository outside throws (I1)", () =>
    withFixture((f, outside) => {
      mkdirSync(join(outside, ".git"));
      mkdirSync(join(f.root, "wt"));
      writeFileSync(join(f.root, "wt", ".git"), `gitdir: ${join(outside, ".git")}\n`);
      expect(() => env(f, join(f.root, "wt", ".git"))).toThrow(/GIT_DIR is not permitted -- it is not a plain git directory/);
    }));
  it("contained linked-worktree metadata whose commondir names a repository outside throws (I1)", () =>
    withFixture((f, outside) => {
      mkdirSync(join(f.root, "wtmeta"), { recursive: true });
      writeFileSync(join(f.root, "wtmeta", "commondir"), `${join(outside, ".git")}\n`);
      expect(() => env(f, join(f.root, "wtmeta"))).toThrow(/GIT_DIR is not permitted -- its commondir file/);
      expect(() => f.minimalEnv({ GIT_COMMON_DIR: join(f.root, "wtmeta") })).toThrow(/GIT_COMMON_DIR is not permitted -- its commondir file/);
    }));
  it("an object store borrowing through info/alternates, or a symlinked objects directory, throws (I1)", () =>
    withFixture((f, outside) => {
      mkdirSync(join(f.root, "r", ".git", "objects", "info"), { recursive: true });
      writeFileSync(join(f.root, "r", ".git", "objects", "info", "alternates"), `${outside}\n`);
      expect(() => env(f, join(f.root, "r", ".git"))).toThrow(/GIT_DIR is not permitted -- its object store borrows/);
      expect(() => f.minimalEnv({ GIT_OBJECT_DIRECTORY: join(f.root, "r", ".git", "objects") })).toThrow(/GIT_OBJECT_DIRECTORY is not permitted -- its object store borrows/);
      mkdirSync(join(f.root, "s", ".git"), { recursive: true });
      symlinkSync(outside, join(f.root, "s", ".git", "objects"));
      expect(() => env(f, join(f.root, "s", ".git"))).toThrow(/GIT_DIR is not permitted -- its objects directory is a symlink/);
    }));
  it("a relative value throws, even when the parent's cwd is the fixture root", () =>
    withFixture((f) => {
      vi.spyOn(process, "cwd").mockReturnValue(f.root);
      expect(() => env(f, "decoy/.git")).toThrow(/GIT_DIR is not permitted -- a relative path/);
    }));
});

describe("E2ECliFixture.minimalEnv refuses the git escape variables (E2)", () => {
  it("an explicit GIT_DIR, GIT_WORK_TREE or any other git escape cannot get out through this form", async () => {
    const f = await E2ECliFixture.create();
    try {
      expect(GIT_ESCAPE_VARS).toEqual(expect.arrayContaining(["GIT_DIR", "GIT_WORK_TREE"]));
      for (const key of GIT_ESCAPE_VARS) expect(() => f.minimalEnv({ PATH: "/usr/bin", [key]: "/real/checkout/.git" }), key).toThrow(new RegExp(`${key} is not permitted`));
    } finally {
      await f.cleanup();
    }
  });
});

describe("the suite's setup (ISS-1270)", () => {
  it("removes CLAUDE_CONFIG_DIR from every worker, so no CLI resolves Claude's config dir from the developer's shell", () =>
    expect("CLAUDE_CONFIG_DIR" in process.env).toBe(false));
  it("removes CODEX_HOME, STORYBLOQ_GLOBAL_DIR and XDG_CONFIG_HOME, so every config root follows a test's HOME (T-577 B)", () => {
    for (const key of ["CODEX_HOME", "STORYBLOQ_GLOBAL_DIR", "XDG_CONFIG_HOME"]) expect(key in process.env, key).toBe(false);
  });
  it("sets NO_UPDATE_NOTIFIER=1, so no in-process status call or spawned CLI fetches the npm registry (T-577 B)", () =>
    expect(process.env.NO_UPDATE_NOTIFIER).toBe("1"));
  it("sets npm_config_update_notifier=false, so no npm child spawned in process starts npm's own update check (T-577 B)", () =>
    expect(process.env.npm_config_update_notifier).toBe("false"));
});

describe("fixtureGitEnv's baseEnv (T-577 A)", () => {
  it("defaults to exactly today's environment: process.env, then the overrides, then the ceiling and sandbox", () => {
    const viaDefault = fixtureGitEnv("/tmp/x", { GIT_MERGE_AUTOEDIT: "no" });
    const viaProcessEnv = fixtureGitEnv("/tmp/x", { GIT_MERGE_AUTOEDIT: "no" }, process.env);
    expect(viaDefault).toEqual(viaProcessEnv);
    for (const [k, v] of Object.entries(process.env)) {
      if (GIT_ESCAPE_VARS.includes(k as (typeof GIT_ESCAPE_VARS)[number]) || ["GIT_CEILING_DIRECTORIES", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_MERGE_AUTOEDIT"].includes(k)) continue;
      expect(viaDefault[k], k).toBe(v);
    }
  });
  it("a given baseEnv replaces process.env: a variable only process.env has does not reach git", () => {
    const saved = process.env.T577_ONLY_PARENT;
    process.env.T577_ONLY_PARENT = "parent";
    try {
      const env = fixtureGitEnv("/tmp/x", {}, { PATH: "/usr/bin", HOME: "/h" });
      expect(env.T577_ONLY_PARENT).toBeUndefined();
      expect(env.HOME).toBe("/h");
      expect(env.GIT_CONFIG_GLOBAL).toBeDefined();
    } finally {
      if (saved === undefined) delete process.env.T577_ONLY_PARENT;
      else process.env.T577_ONLY_PARENT = saved;
    }
  });
});

describe("the scanner refinement: data mentions, built command strings, commands handed to git (T-577 B)", () => {
  const header = 'const CLI = join(PKG, "dist", "cli.js");\n';
  const f = "const f = await E2ECliFixture.create();\n";
  // Call names and the CLI's file name are split so this file's own source creates and runs nothing.
  const SYM = "sym" + "link";
  const CLIJS = '"cli' + '.js"';
  it("a CLI path that is only data (a hash-record key, an existence check) is not a spawner", () => {
    expect(isUnisolatedCliSpawner('const D = { "dist/cli.js": "2".repeat(64) };\nspawnSync("mkfifo", [m]);\n')).toBe(false);
    expect(isUnisolatedCliSpawner(`expect(existsSync(join(p, "dist", ${CLIJS}))).toBe(true);\nspawnSync("mkfifo", [m]);\n`)).toBe(false);
  });
  it("a symlink or copy of the CLI is not data: its plain-name destination carries the CLI (K2)", () => {
    expect(isUnisolatedCliSpawner(`${SYM}Sync(join(p, "dist", ${CLIJS}), bin);\nspawnSync(bin, []);\n`)).toBe(true);
    expect(isUnisolatedCliSpawner(`cpSync(join(p, "dist", ${CLIJS}), copy);\nspawnSync(process.execPath, [copy]);\n`)).toBe(true);
    // Beside an isolated call rule (b) is silent, so only the propagation can find the bare run of the link.
    expect(isUnisolatedCliSpawner(`const f = await E2ECliFixture.create();\n${SYM}Sync(join(p, "dist", ${CLIJS}), bin);\nspawnSync(process.execPath, [CLI_PATH], { env: f.env() });\nspawnSync(bin, []);\n`)).toBe(true);
    // A link whose destination is not a plain name stays a counted mention (conservative).
    expect(isUnisolatedCliSpawner(`await ${SYM}(join(p, "dist", ${CLIJS}), join(d, "x"));\nspawnSync("mkfifo", [m]);\n`)).toBe(true);
  });
  it("a CLI path in a value position is still counted by rule (b)", () =>
    expect(isUnisolatedCliSpawner('const opts = { exe: join(PKG, "dist", "cli.js") };\nspawnSync("x", [opts]);\n')).toBe(true));
  it("a command string built from the CLI in a template and run through sh -c is a direct spawn", () => {
    // The callee is split so this file's own source does not run a CLI command through sh -c.
    const SPAWN = "spawn" + "Sync";
    const cmd = header + "const cmd = `node ${CLI} status`;\n";
    expect(isUnisolatedCliSpawner(cmd + `${SPAWN}("sh", ["-c", cmd]);\n`)).toBe(true);
    expect(isUnisolatedCliSpawner(cmd + f + `${SPAWN}("sh", ["-c", cmd], { env: f.env() });\n`)).toBe(false);
    // Beside an isolated call rule (b) is silent, so only the template propagation can find the bare sh -c.
    expect(isUnisolatedCliSpawner(cmd + f + `${SPAWN}(process.execPath, [CLI], { env: f.env() });\n${SPAWN}("sh", ["-c", cmd]);\n`)).toBe(true);
  });
  it("a call's result bound to a name does not carry the CLI", () =>
    expect(isUnisolatedCliSpawner(header + f + 'const run = (a: string[]) => spawnSync(process.execPath, [CLI, ...a], { env: f.env() });\nconst r = run(["x"]);\nspawnSync("git", ["log", r.stdout]);\n')).toBe(false));
  it("a CLI command written into git config offends unless git runs from a fixture's environment (rule c)", () => {
    // The word is split so this file's own source does not hand a CLI command to git config.
    const CONFIG = '"con' + 'fig"';
    const drv = header + "const driverCmd = `node ${CLI} merge-driver %O %A %B %P`;\n" + f + `git(dir, ${CONFIG}, "merge.storybloq-json.driver", driverCmd);\n`;
    expect(isUnisolatedCliSpawner(drv + 'gitAllowFailure(dir, ["merge", b], { env: { GIT_MERGE_AUTOEDIT: "no" } });\n')).toBe(true);
    expect(isUnisolatedCliSpawner(drv + 'gitAllowFailure(dir, ["merge", b], { baseEnv: f.env(), env: {} });\n')).toBe(false);
    expect(isUnisolatedCliSpawner(header + `execFileSync("git", [${CONFIG}, "merge.x.driver", \`node \${CLI} merge-driver\`]);\n`)).toBe(true);
    // K1: one sealed git call exempts nothing; the merge that runs the driver must itself be sealed.
    expect(isUnisolatedCliSpawner(drv + 'fixtureGit(dir, ["status"], { baseEnv: f.env() });\ngitAllowFailure(dir, ["mer' + 'ge", b], {});\n')).toBe(true);
    // A file-local wrapper whose body passes the fixture base seals the merges made through it.
    expect(isUnisolatedCliSpawner(drv + 'function g(dir: string, ...a: string[]) { return fixtureGit(dir, a, { baseEnv: f.env() }); }\ng(dir, "mer' + 'ge", b);\n')).toBe(false);
    // L1: a wrapper with one sealed call and one unsealed forwarding call is not sealed.
    expect(isUnisolatedCliSpawner(drv + 'spawnSync(process.execPath, [CLI], { env: f.env() });\nfunction g(dir: string, ...a: string[]) { fixtureGit(dir, ["status"], { baseEnv: f.env() }); return fixtureGit(dir, a); }\ng(dir, "mer' + 'ge", b);\n')).toBe(true);
    // L2: baseEnv on a raw subprocess call seals nothing (execFileSync ignores it); a raw call needs env: fixture.env().
    // An isolated CLI call beside it keeps rule (b) silent, so only rule (c) can judge the merge.
    const iso = 'spawnSync(process.execPath, [CLI], { env: f.env() });\n';
    expect(isUnisolatedCliSpawner(drv + iso + 'execFileSync("git", ["mer' + 'ge", b], { baseEnv: f.env() });\n')).toBe(true);
    expect(isUnisolatedCliSpawner(drv + iso + 'execFileSync("git", ["mer' + 'ge", b], { env: f.env() });\n')).toBe(false);
  });
});

describe("the verdict judges each spawn (Y3)", () => {
  const bare = 'const CLI = join(PKG, "dist", "cli.js");\nconst r = spawnSync(process.execPath, [CLI, "status"]);\n';
  const isolated = 'const f = await E2ECliFixture.create();\nconst ok = spawnSync(process.execPath, [CLI, "status"], { env: f.env() });\n';
  const header = 'const CLI = join(PKG, "dist", "cli.js");\n';

  it("a bare spawn offends", () => expect(isUnisolatedCliSpawner(bare)).toBe(true));
  it("a fixture name in a comment exempts nothing", () => expect(isUnisolatedCliSpawner("// uses E2ECliFixture and runE2ECli(fixture)\n" + bare)).toBe(true));
  it("a commented-out isolated call exempts nothing (the CLI reaches the spawn inside an object)", () =>
    expect(isUnisolatedCliSpawner(header + "/* runE2ECli(f, [\"x\"]) */\n// spawnSync(process.execPath, [CLI], { env: f.env() })\nconst opts = { bin: CLI };\nspawn(process.execPath, [opts.bin]);\n")).toBe(true));
  it("an unused import of the fixture exempts nothing", () => expect(isUnisolatedCliSpawner('import { E2ECliFixture, runE2ECli } from "../helpers/e2e-cli.js";\n' + bare)).toBe(true));
  it("an isolated call beside a bare one does not cover it", () => expect(isUnisolatedCliSpawner(header + isolated + 'const r = spawnSync(process.execPath, [CLI, "x"]);\n')).toBe(true));
  it("an unrelated object's .env() returning process.env isolates nothing (Y5)", () =>
    expect(isUnisolatedCliSpawner('const host = { env: () => process.env };\nspawnSync(process.execPath, ["dist/cli.js"], { env: host.env() });\n')).toBe(true));
  it("a fixture's minimalEnv() isolates (E1)", () =>
    expect(isUnisolatedCliSpawner(header + 'const f = await E2ECliFixture.create();\nconst ok = spawnSync(process.execPath, [CLI, "status"], { env: f.minimalEnv({ PATH: "/usr/bin" }) });\n')).toBe(false));
  it("an unrelated object's .minimalEnv() isolates nothing (E1)", () =>
    expect(isUnisolatedCliSpawner('const host = { minimalEnv: () => process.env };\nspawnSync(process.execPath, ["dist/cli.js"], { env: host.minimalEnv() });\n')).toBe(true));
  it("a parameter typed E2ECliFixture isolates", () =>
    expect(isUnisolatedCliSpawner(header + 'function go(fx: E2ECliFixture) { return spawnSync(process.execPath, [CLI, "x"], { env: fx.env() }); }\n')).toBe(false));
  it("only isolated calls pass", () => expect(isUnisolatedCliSpawner(header + isolated)).toBe(false));
  it("the release gate's runInScenario passes (T-570 gate change 2)", () => {
    // Built from fragments so the scanner reading THIS file sees no call in the sample.
    const q = JSON.stringify;
    const sample = ["const CLI = join(PKG, ", q("di" + "st"), ", ", q("cli" + ".js"), ");\n", "runIn", "Scenario(s, CLI, []);\n", "spa", "wnSync(", q("git"), ");\n"].join("");
    expect(isUnisolatedCliSpawner(sample)).toBe(false);
    expect(isUnisolatedCliSpawner(sample.replace("runIn" + "Scenario", "other"))).toBe(true);
  });
  it("runE2ECli passes", () => expect(isUnisolatedCliSpawner('import { runE2ECli, CLI_PATH } from "../helpers/e2e-cli.js";\nrunE2ECli(f, ["status"]);\n')).toBe(false));
  it("a wrapper spawning a CLI passed to it offends", () => expect(isUnisolatedCliSpawner('const run = (...a) => spawnSync(a[0], a.slice(1), { env });\nrun(process.execPath, CLI_PATH, "x");\n')).toBe(true));
  it("a CLI path reaching a spawn only through parameters offends when nothing is isolated", () => expect(isUnisolatedCliSpawner(header + "function go(bin) { return spawn(process.execPath, [bin]); }\ngo(CLI);\n")).toBe(true));
});
