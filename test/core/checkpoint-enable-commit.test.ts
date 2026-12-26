/**
 * ISS-1561: `checkpoint enable --commit` on a team board. The config that says
 * checkpoints are on and the attributes block that protects an older clone are
 * only right together, so one commit holds both or nothing is committed. Every
 * row runs the command's own handler and reads a real repository afterwards.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { cleanupTempDirs, git, headFiles, headSha, isolateGit, makeProjectRepo, porcelain, tempDir } from "../mcp/board-git-fixtures.js";
import { runBoardWrite } from "../../src/cli/run.js";
import { handleCheckpointEnable } from "../../src/cli/commands/checkpoint.js";
import { mergeDriverCapabilities } from "../../src/cli/commands/merge-driver.js";
import { hasCheckpointGitattributes, teamSetup } from "../../src/core/team-setup.js";

const CONFIG = ".story/config.json";
const ATTRIBUTES = ".story/.gitattributes";

let restoreGit: () => void;
beforeEach(() => {
  restoreGit = isolateGit();
  // Enable asks the `storybloq` git would run what it can merge; this one answers as this build does.
  const bin = tempDir("bin");
  const answer = (protocol: number) => JSON.stringify(mergeDriverCapabilities(protocol));
  writeFileSync(join(bin, "storybloq"), `#!/bin/sh\ncase "$3" in 4) echo '${answer(4)}';; *) echo '${answer(5)}';; esac\n`);
  chmodSync(join(bin, "storybloq"), 0o755);
  vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
});
afterEach(() => { vi.unstubAllEnvs(); restoreGit(); cleanupTempDirs(); });

const subject = (cwd: string) => git(cwd, "log", "-1", "--format=%s").trim();
const read = (root: string, rel: string) => readFileSync(join(root, rel), "utf-8");
const stored = (root: string) => JSON.parse(read(root, CONFIG)) as { schemaVersion?: number; checkpointEnable?: { step: string } };

function commitAll(root: string, message: string): void {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
}

/** A committed team board whose clone is set up to merge checkpoints. */
async function teamBoard(): Promise<string> {
  const { root } = await makeProjectRepo();
  const path = join(root, CONFIG);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf-8")), team: { enabled: true } }, null, 2) + "\n");
  await teamSetup(root);
  commitAll(root, "team");
  return root;
}

/** The command as the CLI runs it: the handler inside the board write report. */
const enable = (root: string, opts: { commit?: boolean; format?: "md" | "json" } = {}) =>
  runBoardWrite({ _: ["checkpoint", "enable"], commit: opts.commit ?? true }, opts.format ?? "md", () => handleCheckpointEnable(opts.format ?? "md", root));

describe("checkpoint enable --commit", () => {
  it("commits the config and the attributes block in one commit, and leaves the board clean", async () => {
    const root = await teamBoard();
    const before = headSha(root);
    const { output } = await enable(root);
    expect(headFiles(root)).toEqual([ATTRIBUTES, CONFIG]);
    expect(git(root, "rev-parse", "HEAD^").trim()).toBe(before);
    expect(porcelain(root, ".story")).toEqual([]);
    expect(subject(root)).toBe("docs(story): config enabled; 1 other file changed");
    expect(output).toContain(`Git: committed`);
    // What a fresh clone gets: the finished stamp, with the block beside it.
    const clone = join(tempDir("clone"), "c");
    git(root, "clone", "-q", root, clone);
    expect(stored(clone).checkpointEnable?.step).toBe("complete");
    expect(hasCheckpointGitattributes(join(clone, ".story"))).toBe(true);
  });

  it("without --commit it reports both files and commits neither", async () => {
    const root = await teamBoard();
    const before = headSha(root);
    const { output } = await enable(root, { commit: false });
    expect(headSha(root)).toBe(before);
    expect(output).toContain(`Git: ${CONFIG} modified\nGit: ${ATTRIBUTES} modified\nGit: not committed;`);
  });

  it("a board without a team commits the config alone and gets no attributes file", async () => {
    const { root } = await makeProjectRepo();
    await enable(root);
    expect(headFiles(root)).toEqual([CONFIG]);
    expect(subject(root)).toBe("docs(story): config enabled");
    expect(existsSync(join(root, ATTRIBUTES))).toBe(false);
    expect(porcelain(root)).toEqual([]);
  });

  it("an interrupted enable that already wrote the block still commits both", async () => {
    const root = await teamBoard();
    await enable(root, { commit: false });
    const done = JSON.parse(read(root, CONFIG)) as Record<string, unknown>;
    git(root, "checkout", "-q", "--", CONFIG);
    const base = JSON.parse(read(root, CONFIG)) as Record<string, unknown>;
    writeFileSync(join(root, CONFIG), JSON.stringify({ ...base, checkpointEnable: { ...(done.checkpointEnable as object), step: "attributes" } }, null, 2) + "\n");
    await enable(root);
    expect(headFiles(root)).toEqual([ATTRIBUTES, CONFIG]);
    expect(porcelain(root, ".story")).toEqual([]);
  });

  it("a block removed by hand is put back and committed alone, under a subject that names that file", async () => {
    const root = await teamBoard();
    await enable(root);
    const whole = read(root, ATTRIBUTES);
    writeFileSync(join(root, ATTRIBUTES), whole.split("\n").filter((l) => !l.endsWith(" -merge")).join("\n"));
    commitAll(root, "block lost");
    const { output } = await enable(root);
    expect(output).toContain("already enabled");
    expect(headFiles(root)).toEqual([ATTRIBUTES]);
    expect(read(root, ATTRIBUTES)).toBe(whole);
    expect(subject(root)).toBe("docs(story): .gitattributes changed");
    expect(porcelain(root, ".story")).toEqual([]);
  });

  it("an enable that finds everything in place writes nothing, commits nothing and leaves another hand's config edit alone", async () => {
    const root = await teamBoard();
    await enable(root);
    const before = headSha(root);
    writeFileSync(join(root, CONFIG), read(root, CONFIG) + "\n");
    const { output } = await enable(root);
    expect(headSha(root)).toBe(before);
    expect(output).not.toContain("Git:");
    expect(porcelain(root, ".story")).toEqual([` M ${CONFIG}`]);
  });

  it("attributes staged by another hand: nothing is committed, the reply names the file, and what was staged stays staged", async () => {
    const root = await teamBoard();
    writeFileSync(join(root, ATTRIBUTES), `${read(root, ATTRIBUTES)}notes/*.json text\n`);
    git(root, "add", "--", ATTRIBUTES);
    const staged = git(root, "ls-files", "-s", "--", ATTRIBUTES);
    const before = headSha(root);
    const { output } = await enable(root);
    expect(headSha(root)).toBe(before);
    expect(output).toContain(`Git: commit skipped (${ATTRIBUTES} already staged by another change)`);
    expect(git(root, "diff", "--cached", "--name-only").trim()).toBe(ATTRIBUTES);
    expect(git(root, "ls-files", "-s", "--", ATTRIBUTES)).toBe(staged);
    expect(stored(root).checkpointEnable?.step).toBe("complete");
  });

  describe("a file git ignores keeps the other one out of the commit", () => {
    /** The board with `rel` ignored and not tracked. */
    async function ignoring(rel: string): Promise<string> {
      const root = await teamBoard();
      git(root, "rm", "-q", "--cached", "--", rel);
      writeFileSync(join(root, ".gitignore"), `/${rel}\n`);
      commitAll(root, "kept local");
      return root;
    }

    it.each([ATTRIBUTES, CONFIG])("%s", async (rel) => {
      const root = await ignoring(rel);
      const before = headSha(root);
      const { output } = await enable(root);
      expect(headSha(root)).toBe(before);
      expect(output).toContain(`Git: commit incomplete (${rel} is ignored; nothing committed)`);
      expect(git(root, "diff", "--cached", "--name-only").trim()).toBe("");
      expect(stored(root).checkpointEnable?.step).toBe("complete");
    });

    it("says so in the json reply too", async () => {
      const root = await ignoring(ATTRIBUTES);
      const { output } = await enable(root, { format: "json" });
      const { data } = JSON.parse(output) as { data: { gitCommit: { outcome: string; reason: string; sha?: string }[] } };
      expect(data.gitCommit).toHaveLength(1);
      expect(data.gitCommit[0]).toMatchObject({ outcome: "incomplete", reason: `${ATTRIBUTES} is ignored` });
      expect(data.gitCommit[0]!.sha).toBeUndefined();
    });
  });

  it("attributes not tracked yet are added with the config", async () => {
    const root = await teamBoard();
    git(root, "rm", "-q", "--cached", "--", ATTRIBUTES);
    git(root, "commit", "-q", "-m", "attributes not tracked");
    await enable(root);
    expect(headFiles(root)).toEqual([ATTRIBUTES, CONFIG]);
    expect(porcelain(root, ".story")).toEqual([]);
  });
});
