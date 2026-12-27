import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { appendFileSync, chmodSync, constants, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, readlinkSync, existsSync, lstatSync, renameSync, rmSync, symlinkSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { gitAtLeast } from "../helpers/git-versions.js";
import { withProjectLock } from "../../src/core/project-loader.js";
import {
  MERGE_DRIVER_VERSION,
  MERGE_DRIVER_NAME,
  installMergeDriver,
  writeCheckpointGitattributes,
  writeGitattributes,
  writeJourneyGitattributes,
  updateConfigVersion,
  teamSetup,
  checkMergeDriverSetup,
  rulingLifecycleReadiness,
  effectiveMergeDriver,
} from "../../src/core/team-setup.js";
import { STORY_GITIGNORE_ENTRIES } from "../../src/core/init.js";
import { teamInit } from "../../src/core/team-init.js";
import { RULING_LIFECYCLE_MIN_CLI_VERSION } from "../../src/core/team-capabilities.js";

/** While `calls` is a list, each call of the file system's two modules is noted there: its name and its first two arguments. Every call is the real one. */
const files = vi.hoisted(() => {
  const state = { calls: null as (readonly [name: string, path: string, flags: unknown])[] | null };
  const noting = (module: Record<string, unknown>) => {
    const noted = Object.fromEntries(Object.entries(module).map(([name, value]) => [name, typeof value !== "function" || /^[A-Z]/.test(name) ? value
      : Object.assign((...args: unknown[]) => {
        state.calls?.push([name, String(args[0]), args[1]]);
        return (value as (...args: unknown[]) => unknown)(...args);
      }, value)]));
    return { ...noted, default: noted };
  };
  return { state, noting };
});
vi.mock("node:fs", async (actual) => files.noting(await actual()));
vi.mock("node:fs/promises", async (actual) => files.noting(await actual()));

function createTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "team-setup-"));
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

function createStoryDir(root: string): string {
  const storyDir = join(root, ".story");
  mkdirSync(storyDir, { recursive: true });
  return storyDir;
}

function writeConfig(root: string, config: Record<string, unknown>): void {
  const storyDir = join(root, ".story");
  mkdirSync(storyDir, { recursive: true });
  for (const dir of ["tickets", "issues", "handovers", "notes", "lessons"]) {
    mkdirSync(join(storyDir, dir), { recursive: true });
  }
  writeFileSync(join(storyDir, "config.json"), JSON.stringify(config, null, 2) + "\n", "utf-8");
  writeFileSync(
    join(storyDir, "roadmap.json"),
    JSON.stringify({
      title: "test",
      date: "2026-01-01",
      phases: [{ id: "p0", label: "PHASE 0", name: "Setup", description: "Setup." }],
      blockers: [],
    }, null, 2) + "\n",
    "utf-8",
  );
}

function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 2,
    project: "test",
    type: "npm",
    language: "ts",
    features: {
      tickets: true,
      issues: true,
      handovers: true,
      roadmap: true,
      reviews: true,
    },
    ...overrides,
  };
}

describe("T-388: team-setup", () => {
  describe("MERGE_DRIVER_VERSION", () => {
    it("is 1", () => {
      expect(MERGE_DRIVER_VERSION).toBe(1);
    });

    it("MERGE_DRIVER_NAME is storybloq-json", () => {
      expect(MERGE_DRIVER_NAME).toBe("storybloq-json");
    });
  });

  describe("installMergeDriver", () => {
    it("sets git config correctly", async () => {
      const root = createTempGitRepo();
      await installMergeDriver(root);
      const driver = execFileSync("git", ["config", "--local", "--get", "merge.storybloq-json.driver"], { cwd: root, encoding: "utf-8" }).trim();
      expect(driver).toBe("storybloq merge-driver %O %A %B %P");
      const name = execFileSync("git", ["config", "--local", "--get", "merge.storybloq-json.name"], { cwd: root, encoding: "utf-8" }).trim();
      expect(name).toBe("Storybloq JSON three-way merge");
    });
  });

  describe("writeGitattributes", () => {
    it("creates managed block with correct patterns", async () => {
      const root = createTempGitRepo();
      const storyDir = createStoryDir(root);
      await writeGitattributes(storyDir);
      const content = readFileSync(join(storyDir, ".gitattributes"), "utf-8");
      expect(content).toContain("# storybloq-merge-begin");
      expect(content).toContain("# storybloq-merge-end");
      expect(content).toContain("tickets/*.json merge=storybloq-json");
      expect(content).toContain("issues/*.json merge=storybloq-json");
      expect(content).toContain("notes/*.json merge=storybloq-json");
      expect(content).toContain("lessons/*.json merge=storybloq-json");
      expect(content).toContain("arrangements/*.json merge=storybloq-json");
      expect(content).toContain("config.json merge=storybloq-json");
      expect(content).toContain("roadmap.json merge=storybloq-json");
    });

    it("preserves custom content outside managed block", async () => {
      const root = createTempGitRepo();
      const storyDir = createStoryDir(root);
      writeFileSync(join(storyDir, ".gitattributes"), "custom/*.md linguist-generated\n", "utf-8");
      await writeGitattributes(storyDir);
      const content = readFileSync(join(storyDir, ".gitattributes"), "utf-8");
      expect(content).toContain("custom/*.md linguist-generated");
      expect(content).toContain("# storybloq-merge-begin");
    });

    it("is idempotent", async () => {
      const root = createTempGitRepo();
      const storyDir = createStoryDir(root);
      await writeGitattributes(storyDir);
      const first = readFileSync(join(storyDir, ".gitattributes"), "utf-8");
      await writeGitattributes(storyDir);
      const second = readFileSync(join(storyDir, ".gitattributes"), "utf-8");
      expect(second).toBe(first);
    });
  });

  describe("updateConfigVersion", () => {
    it("sets team.mergeDriverVersion", async () => {
      const root = createTempGitRepo();
      writeConfig(root, baseConfig());
      await updateConfigVersion(root);
      const config = JSON.parse(readFileSync(join(root, ".story", "config.json"), "utf-8"));
      expect(config.team).toBeDefined();
      expect(config.team.mergeDriverVersion).toBe(MERGE_DRIVER_VERSION);
    });

    it("preserves existing config fields", async () => {
      const root = createTempGitRepo();
      writeConfig(root, baseConfig({
        team: { idAllocator: "git-refs", minCliVersion: "1.0.0" },
        customField: "preserved",
      }));
      await updateConfigVersion(root);
      const config = JSON.parse(readFileSync(join(root, ".story", "config.json"), "utf-8"));
      expect(config.team.idAllocator).toBe("git-refs");
      // T-522: a CLI that meets the ruling fence raises it; the other fields stand.
      expect(config.team.minCliVersion).toBe(RULING_LIFECYCLE_MIN_CLI_VERSION);
      expect(config.team.mergeDriverVersion).toBe(MERGE_DRIVER_VERSION);
      expect(config.customField).toBe("preserved");
    });

    it("ISS-793: rejects a schema-invalid config instead of rewriting it", async () => {
      const root = createTempGitRepo();
      // Bypass baseConfig on purpose: omit features entirely so ConfigSchema fails.
      writeConfig(root, { version: 2, project: "test", type: "npm", language: "ts" });
      await expect(updateConfigVersion(root)).rejects.toThrow(/validation/i);
    });

    it("ISS-793: writes atomically with no temp residue and stamps mergeDriverVersion", async () => {
      const root = createTempGitRepo();
      writeConfig(root, baseConfig());
      await updateConfigVersion(root);
      const storyDir = join(root, ".story");
      const leftovers = readdirSync(storyDir).filter((f) => f.endsWith(".tmp"));
      expect(leftovers).toEqual([]);
      const config = JSON.parse(readFileSync(join(storyDir, "config.json"), "utf-8"));
      expect(config.team.mergeDriverVersion).toBe(MERGE_DRIVER_VERSION);
    });
  });

  describe("teamSetup", () => {
    it("orchestrates all steps", async () => {
      const root = createTempGitRepo();
      writeConfig(root, baseConfig());
      const result = await teamSetup(root);
      expect(result.driverInstalled).toBe(true);
      expect(result.gitattributesWritten).toBe(true);
      expect(result.versionUpdated).toBe(true);
    });

    it("fails if not in a git repo", async () => {
      const dir = mkdtempSync(join(tmpdir(), "no-git-"));
      writeConfig(dir, baseConfig());
      await expect(teamSetup(dir)).rejects.toThrow();
    });

    it("fails if no .story/ dir", async () => {
      const root = createTempGitRepo();
      await expect(teamSetup(root)).rejects.toThrow();
    });
  });

  describe("checkMergeDriverSetup", () => {
    it("returns ok when fully set up", async () => {
      const root = createTempGitRepo();
      writeConfig(root, baseConfig());
      await teamSetup(root);
      const check = await checkMergeDriverSetup(root);
      expect(check.ok).toBe(true);
      expect(check.issues).toHaveLength(0);
    });

    it("detects missing git config", async () => {
      const root = createTempGitRepo();
      writeConfig(root, baseConfig({ team: { mergeDriverVersion: 1 } }));
      createStoryDir(root);
      const check = await checkMergeDriverSetup(root);
      expect(check.ok).toBe(false);
      expect(check.issues.length).toBeGreaterThan(0);
    });

    it("detects missing .gitattributes", async () => {
      const root = createTempGitRepo();
      writeConfig(root, baseConfig({ team: { mergeDriverVersion: 1 } }));
      execFileSync("git", ["config", "--local", "merge.storybloq-json.driver", "storybloq merge-driver %O %A %B %P"], { cwd: root });
      const check = await checkMergeDriverSetup(root);
      expect(check.ok).toBe(false);
      expect(check.issues.some((i) => i.includes("gitattributes"))).toBe(true);
    });

    it("detects version mismatch", async () => {
      const root = createTempGitRepo();
      writeConfig(root, baseConfig({ team: { mergeDriverVersion: 999 } }));
      await writeGitattributes(join(root, ".story"));
      execFileSync("git", ["config", "--local", "merge.storybloq-json.driver", "storybloq merge-driver %O %A %B %P"], { cwd: root });
      const check = await checkMergeDriverSetup(root);
      expect(check.ok).toBe(false);
      expect(check.issues.some((i) => i.includes("version"))).toBe(true);
    });
  });
});

// ISS-754: standalone `team setup` must also ensure the ephemeral gitignore
// (teamSetup is the shared implementation for both `team init` and `team setup`).
describe("ISS-754: teamSetup ensures .story/.gitignore", () => {
  it("creates the gitignore with every ephemeral entry", async () => {
    const root = createTempGitRepo();
    writeConfig(root, baseConfig({ project: "t" }));
    const result = await teamSetup(root);
    expect(result.gitignoreEnsured).toBe(true);
    const content = readFileSync(join(root, ".story", ".gitignore"), "utf-8");
    for (const entry of STORY_GITIGNORE_ENTRIES) {
      expect(content).toContain(entry);
    }
  });
});

describe("ISS-1561: an attributes file that git would not read", () => {
  const PUT: Record<string, (at: string, elsewhere: string) => void> = {
    "a link": (at, elsewhere) => symlinkSync(elsewhere, at),
    "a link to a file that is not there": (at, elsewhere) => { rmSync(elsewhere); symlinkSync(elsewhere, at); },
    "a directory": (at) => mkdirSync(at),
  };

  it.each(Object.keys(PUT).flatMap((kind) => [["team setup", kind], ["team init", kind]]))("%s refuses %s, and nothing is written", async (command, kind) => {
    const root = createTempGitRepo();
    writeConfig(root, baseConfig());
    const elsewhere = join(root, "attributes-of-another");
    writeFileSync(elsewhere, "theirs\n");
    const at = join(root, ".story", ".gitattributes");
    PUT[kind]!(at, elsewhere);
    // The entry itself, for something else could be there under the same name.
    const entry = () => {
      const { mode, ino } = lstatSync(at);
      return { mode, ino, to: kind === "a directory" ? null : readlinkSync(at) };
    };
    const seen = () => ({
      entry: entry(),
      config: readFileSync(join(root, ".story", "config.json"), "utf-8"),
      theirs: existsSync(elsewhere) ? readFileSync(elsewhere, "utf-8") : null,
      board: readdirSync(join(root, ".story")).sort(),
      git: readFileSync(join(root, ".git", "config"), "utf-8"),
      local: existsSync(join(root, ".git", "info", "attributes")),
    });
    const before = seen();
    const refusal = await (command === "team setup" ? teamSetup(root) : teamInit(root, {})).then(() => "done", (err: Error) => err.message);
    expect(refusal).toBe(
      `Cannot set up merging: .story/.gitattributes is ${kind === "a directory" ? "not a regular file" : "a link"}, and git needs the merge rules in a regular file. Put one there, then run this command again. Nothing was written.`,
    );
    expect(seen()).toEqual(before);
  });

  afterEach(() => { files.state.calls = null; vi.unstubAllEnvs(); });

  const WRITERS = { "the merge rules": writeGitattributes, "the journey block": writeJourneyGitattributes, "the checkpoint block": writeCheckpointGitattributes };
  it.each(Object.entries(WRITERS).flatMap(([what, write]) => [{ what, write, file: "a file without them" }, { what, write, file: "a file that has them" }]))(
    "the writer of $what neither reads nor writes through a link that is there by then, to $file",
    async ({ write, file }) => {
      const storyDir = createStoryDir(createTempGitRepo());
      const at = join(storyDir, ".gitattributes");
      const elsewhere = join(storyDir, "attributes-of-another");
      if (file === "a file that has them") {
        await write(storyDir);
        renameSync(at, elsewhere);
      } else writeFileSync(elsewhere, "theirs\n");
      const theirs = readFileSync(elsewhere, "utf-8");
      symlinkSync(elsewhere, at);
      files.state.calls = [];
      await expect((async () => write(storyDir))()).rejects.toThrow("Stopped before the merge rules were written: .story/.gitattributes is a link");
      const reached = files.state.calls.filter(([, path]) => path === at || path === elsewhere).map(([name, , flags]) =>
        name === "openSync" && (Number(flags) & constants.O_NOFOLLOW) !== 0 ? "openSync, which follows no link" : name);
      expect([...new Set(reached)].sort(), "how the link and its target were reached").toEqual(["lstatSync", "openSync, which follows no link"]);
      expect(readFileSync(elsewhere, "utf-8")).toBe(theirs);
      expect(lstatSync(at).isSymbolicLink()).toBe(true);
    },
  );

  it.skipIf(process.getuid?.() === 0).each(Object.entries(WRITERS))("the writer of %s stops at a file it cannot read, and leaves it as it is", async (_, write) => {
    const storyDir = createStoryDir(createTempGitRepo());
    const at = join(storyDir, ".gitattributes");
    writeFileSync(at, "theirs\n");
    chmodSync(at, 0o000);
    await expect((async () => write(storyDir))()).rejects.toThrow(/^Stopped before the merge rules were written: \.story\/\.gitattributes could not be read \(.+\)\. Make it readable, then run this command again: it finishes what this run has begun\.$/);
    chmodSync(at, 0o644);
    expect(readFileSync(at, "utf-8")).toBe("theirs\n");
  });

  describe("the largest attributes file that git reads", () => {
    const LARGEST = 104_857_599;
    let storyDir = "";
    let at = "";
    beforeEach(() => {
      storyDir = createStoryDir(createTempGitRepo());
      at = join(storyDir, ".gitattributes");
    });
    afterEach(() => rmSync(at, { force: true }));

    // Git has this limit since 2.40, and in later corrections of the versions before it.
    it.runIf(gitAtLeast(2, 40)).each([[LARGEST, "mine"], [LARGEST + 1, "unspecified"]])("git and a file of %i bytes with a rule: %s", (size, merge) => {
      writeFileSync(at, "tickets/x merge=mine\n");
      truncateSync(at, size);
      expect(execFileSync("git", ["check-attr", "merge", "--", ".story/tickets/x"], { cwd: join(storyDir, ".."), encoding: "utf-8", stdio: "pipe" })).toBe(`.story/tickets/x: merge: ${merge}\n`);
    }, 60_000);

    it("a file that passes it only with the block is refused, and stays as it is; one that just reaches it is written, and git reads the block's rules", async () => {
      await writeCheckpointGitattributes(storyDir);
      const block = lstatSync(at).size;
      // It ends with a line, so that nothing but the block is added, and has one character of two bytes.
      const sized = (size: number) => { writeFileSync(at, ""); truncateSync(at, size - 3); appendFileSync(at, "\u00e9\n"); };
      let accepted = 0;
      const counted = () => { accepted += 1; return Promise.resolve(); };
      sized(LARGEST - block + 1);
      const { ino, mtimeMs } = lstatSync(at);
      await expect(writeCheckpointGitattributes(storyDir, counted)).rejects.toThrow(
        `Stopped before the merge rules were written: .story/.gitattributes would have ${LARGEST + 1} bytes with them, and git reads no attributes file of more than ${LARGEST} bytes. Make it smaller, then run this command again: it finishes what this run has begun.`,
      );
      expect(accepted).toBe(0);
      expect(lstatSync(at)).toMatchObject({ ino, mtimeMs, size: LARGEST - block + 1 });
      expect(readdirSync(storyDir)).toEqual([".gitattributes"]);
      sized(LARGEST - block);
      await writeCheckpointGitattributes(storyDir, counted);
      expect(accepted).toBe(1);
      expect(lstatSync(at).size).toBe(LARGEST);
      expect(execFileSync("git", ["check-attr", "merge", "--", ".story/tickets/x.json"], { cwd: join(storyDir, ".."), encoding: "utf-8", stdio: "pipe" })).toBe(".story/tickets/x.json: merge: unset\n");
    }, 60_000);
  });

  it("team setup holds the project's lock around all it writes there, as checkpoint enable does", async () => {
    const root = createTempGitRepo();
    writeConfig(root, baseConfig());
    const at = join(root, ".story", ".gitattributes");
    // With a block that must stay last, the file is written three times.
    await writeCheckpointGitattributes(join(root, ".story"));
    const before = readFileSync(at, "utf-8");
    let [taken, free] = [() => {}, () => {}];
    const isTaken = new Promise<void>((done) => { taken = done; });
    const isFree = new Promise<void>((done) => { free = done; });
    const other = withProjectLock(root, { strict: false }, () => { taken(); return isFree; });
    await isTaken;
    const setup = teamSetup(root);
    try {
      // The last entry of the step before it.
      await vi.waitFor(() => expect(execFileSync("git", ["config", "--local", "--get", "merge.storybloq-json-v6.name"], { cwd: root, encoding: "utf-8" })).not.toBe(""), { timeout: 20_000, interval: 50 });
      await new Promise((done) => setTimeout(done, 300));
      expect(readFileSync(at, "utf-8")).toBe(before);
    } finally {
      files.state.calls = [];
      free();
    }
    await Promise.all([other, setup]);
    const lock = join(root, ".story", ".lock");
    const steps = files.state.calls.flatMap(([name, path, to]) => name === "rename" && to === at ? ["written"] : name === "unlinkSync" && path === lock ? ["lock given back"] : []);
    expect(steps.slice(0, 5)).toEqual(["lock given back", "written", "written", "written", "lock given back"]);
    expect(readFileSync(at, "utf-8").endsWith(before)).toBe(true);
  }, 30_000);

  it("a board that this version may not write: team setup leaves the file as it is", async () => {
    vi.stubEnv("STORYBLOQ_VERSION", "1.16.0");
    const root = createTempGitRepo();
    writeConfig(root, baseConfig({ team: { enabled: true, minCliVersion: "99.0.0" } }));
    await expect(teamSetup(root)).rejects.toThrow("99.0.0");
    expect(existsSync(join(root, ".story", ".gitattributes"))).toBe(false);
  });

  it("a line that is not UTF-8 text: team setup stops, and the file is as it was; with the rules in place there is nothing to write, and it does not stop", async () => {
    const root = createTempGitRepo();
    writeConfig(root, baseConfig());
    const at = join(root, ".story", ".gitattributes");
    const line = Buffer.from("notes/caf\u00e9.json text\n", "latin1");
    writeFileSync(at, line);
    await expect(teamSetup(root)).rejects.toThrow("Stopped before the merge rules were written: .story/.gitattributes holds bytes that are not UTF-8 text, and writing it again would change them. Save it as UTF-8, then run this command again: it finishes what this run has begun.");
    expect(readFileSync(at).equals(line)).toBe(true);
    rmSync(at);
    await teamSetup(root);
    const whole = Buffer.concat([line, readFileSync(at)]);
    writeFileSync(at, whole);
    await teamSetup(root);
    expect(readFileSync(at).equals(whole)).toBe(true);
  });
});

describe("T-522 commit 3: team setup enables 1.16 rulings", () => {
  const saved = process.env.STORYBLOQ_VERSION;
  afterEach(() => {
    if (saved === undefined) delete process.env.STORYBLOQ_VERSION;
    else process.env.STORYBLOQ_VERSION = saved;
  });

  it("writes the rulings merge attribute line", async () => {
    const root = createTempGitRepo();
    const storyDir = createStoryDir(root);
    await writeGitattributes(storyDir);
    const content = readFileSync(join(storyDir, ".gitattributes"), "utf-8");
    expect(content).toContain("rulings/*.json merge=storybloq-json");
  });

  it("raises minCliVersion to 1.16.0 when the running CLI is at least 1.16.0, and reports it", async () => {
    process.env.STORYBLOQ_VERSION = "1.16.0";
    const root = createTempGitRepo();
    writeConfig(root, baseConfig({ team: { enabled: true, minCliVersion: "1.4.4" } }));
    const result = await teamSetup(root);
    expect(result.rulingFence).toBe("raised");
    const config = JSON.parse(readFileSync(join(root, ".story", "config.json"), "utf-8"));
    expect(config.team.minCliVersion).toBe("1.16.0");
  });

  it("keeps a fence already at or above 1.16.0", async () => {
    process.env.STORYBLOQ_VERSION = "1.17.2";
    const root = createTempGitRepo();
    writeConfig(root, baseConfig({ team: { enabled: true, minCliVersion: "1.16.5" } }));
    const result = await teamSetup(root);
    expect(result.rulingFence).toBe("already");
    expect(JSON.parse(readFileSync(join(root, ".story", "config.json"), "utf-8")).team.minCliVersion).toBe("1.16.5");
  });

  it("DEFERS the raise when the running CLI is older than 1.16.0: a fence this CLI cannot pass is never written", async () => {
    process.env.STORYBLOQ_VERSION = "1.15.9";
    const root = createTempGitRepo();
    writeConfig(root, baseConfig({ team: { enabled: true, minCliVersion: "1.4.4" } }));
    const result = await teamSetup(root);
    expect(result.rulingFence).toBe("deferred");
    expect(JSON.parse(readFileSync(join(root, ".story", "config.json"), "utf-8")).team.minCliVersion).toBe("1.4.4");
  });
});

describe("T-522 commit 3 (byte-review round 2): the fence is SemVer-aware and the attribute check is git-accurate", () => {
  const saved = process.env.STORYBLOQ_VERSION;
  afterEach(() => {
    if (saved === undefined) delete process.env.STORYBLOQ_VERSION;
    else process.env.STORYBLOQ_VERSION = saved;
  });

  it("a prerelease of 1.16.0 cannot raise the fence: 1.16.0-rc.1 defers", async () => {
    process.env.STORYBLOQ_VERSION = "1.16.0-rc.1";
    const root = createTempGitRepo();
    writeConfig(root, baseConfig({ team: { enabled: true, minCliVersion: "1.4.4" } }));
    const result = await teamSetup(root);
    expect(result.rulingFence).toBe("deferred");
    expect(JSON.parse(readFileSync(join(root, ".story", "config.json"), "utf-8")).team.minCliVersion).toBe("1.4.4");
  });

  it("readiness: a prerelease fence of the minimum's core is below it; a prerelease of a later core is above it", () => {
    const storyDir = createStoryDir(createTempGitRepo());
    expect(rulingLifecycleReadiness(storyDir, "1.16.0-rc").fenceOk).toBe(false);
    expect(rulingLifecycleReadiness(storyDir, "1.16.0-rc.1").fenceOk).toBe(false);
    expect(rulingLifecycleReadiness(storyDir, "1.16.0").fenceOk).toBe(true);
    expect(rulingLifecycleReadiness(storyDir, "1.16.1-rc.1").fenceOk).toBe(true);
    expect(rulingLifecycleReadiness(storyDir, "1.15.9").fenceOk).toBe(false);
    expect(rulingLifecycleReadiness(storyDir, "garbage").fenceOk).toBe(false);
    expect(rulingLifecycleReadiness(storyDir, undefined).fenceOk).toBe(false);
  });

  it("attribute: git's own answer for the actual ruling path; comments, unrelated patterns and every kind of later override are honoured", () => {
    const root = createTempGitRepo();
    const storyDir = createStoryDir(root);
    const attrs = join(storyDir, ".gitattributes");
    const ok = (content: string, id = "r-0000000000000000"): boolean => {
      writeFileSync(attrs, content);
      return rulingLifecycleReadiness(storyDir, "1.16.0", id).attributeOk;
    };
    const managed = "# storybloq-merge-begin\nrulings/*.json merge=storybloq-json\n# storybloq-merge-end\n";
    expect(ok(managed)).toBe(true);
    expect(ok("# rulings/*.json merge=storybloq-json\n")).toBe(false);
    expect(ok("old-rulings/*.json merge=storybloq-json\n")).toBe(false);
    expect(ok("")).toBe(false);
    expect(ok("/rulings/*.json merge=storybloq-json\n")).toBe(true);
    expect(ok("*.json merge=storybloq-json\n")).toBe(true);
    // Overrides placed after the managed block (setup preserves custom content there) win, as in git.
    expect(ok(managed + "rulings/*.json merge=text\n")).toBe(false);
    expect(ok(managed + "rulings/*.json -merge\n")).toBe(false);
    expect(ok(managed + "*.json merge=text\n")).toBe(false);
    expect(ok(managed + "**/*.json merge=text\n")).toBe(false);
    expect(ok(managed + "rulings/** -merge\n")).toBe(false);
    expect(ok(managed + "rulings/r-[0-9a-f]*.json merge=text\n")).toBe(false);
    // A per-file override is caught for THAT file and only that file: the check runs on the real path.
    expect(ok(managed + "rulings/r-a*.json merge=text\n", "r-abcdefabcdefabcd")).toBe(false);
    expect(ok(managed + "rulings/r-a*.json merge=text\n", "r-0000000000000000")).toBe(true);
    expect(ok(managed + "*.txt merge=text\n")).toBe(true);
    expect(ok(managed + "tickets/*.json merge=text\n")).toBe(true);
    expect(ok("rulings/*.json merge=text\n" + managed)).toBe(true);
    // Outside a git repository nothing can merge structurally: not ready.
    const bare = mkdtempSync(join(tmpdir(), "no-git-"));
    mkdirSync(join(bare, ".story"), { recursive: true });
    writeFileSync(join(bare, ".story", ".gitattributes"), managed);
    expect(rulingLifecycleReadiness(join(bare, ".story"), "1.16.0").attributeOk).toBe(false);
    expect(effectiveMergeDriver(bare, ".story/rulings/r-0000000000000000.json")).toBeNull();
  });

  it("the file setup itself writes is active", async () => {
    const root = createTempGitRepo();
    const storyDir = createStoryDir(root);
    await writeGitattributes(storyDir);
    // T-486 A2: the attribute counts only beside the registration setup also writes.
    expect(rulingLifecycleReadiness(storyDir, "1.16.0")).toMatchObject({ fenceOk: true, attributeOk: true, registration: { ok: false, reason: "unregistered" } });
    await installMergeDriver(root);
    expect(rulingLifecycleReadiness(storyDir, "1.16.0")).toEqual({ fenceOk: true, attributeOk: true, registration: { ok: true, name: MERGE_DRIVER_NAME, protocol: null } });
  });
});

describe("T-529: team setup routes both catalogs to the structural driver", () => {
  const PRE_T529_BLOCK =
    "# storybloq-merge-begin\ntickets/*.json merge=storybloq-json\nconfig.json merge=storybloq-json\n# storybloq-merge-end\n";

  it("writes the capabilities.json and glossary.json lines, and a rerun is byte-identical", async () => {
    const storyDir = createStoryDir(createTempGitRepo());
    await writeGitattributes(storyDir);
    const first = readFileSync(join(storyDir, ".gitattributes"), "utf-8");
    expect(first).toContain("capabilities.json merge=storybloq-json");
    expect(first).toContain("glossary.json merge=storybloq-json");
    await writeGitattributes(storyDir);
    expect(readFileSync(join(storyDir, ".gitattributes"), "utf-8")).toBe(first);
  });

  it("git itself resolves both catalogs to the driver only after setup: a pre-T-529 block leaves them as text", async () => {
    const setup = await import("../../src/core/team-setup.js");
    const storyDir = createStoryDir(createTempGitRepo());
    writeFileSync(join(storyDir, ".gitattributes"), PRE_T529_BLOCK, "utf-8");
    expect(setup.catalogsWithoutMergeDriver(storyDir)).toEqual(["capabilities.json", "glossary.json"]);
    await writeGitattributes(storyDir);
    expect(setup.catalogsWithoutMergeDriver(storyDir)).toEqual([]);
    expect(effectiveMergeDriver(join(storyDir, ".."), ".story/glossary.json")).toBe(MERGE_DRIVER_NAME);
  });
});
