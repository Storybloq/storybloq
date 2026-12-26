/**
 * ISS-1561: `checkpoint enable --commit` on a team board. The config that says
 * checkpoints are on and the attributes block that protects an older clone are
 * only right together, so one commit holds both or nothing is committed. The
 * rows run the command's own handler, or the recorder alone where they say so,
 * and read a real repository afterwards.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { cleanupTempDirs, git, headFiles, headSha, installHook, isolateGit, makeProjectRepo, porcelain, tempDir } from "../mcp/board-git-fixtures.js";
import { runBoardWrite } from "../../src/cli/run.js";
import { handleCheckpointEnable } from "../../src/cli/commands/checkpoint.js";
import { mergeDriverCapabilities } from "../../src/cli/commands/merge-driver.js";
import { reportBoardWrite } from "../../src/core/board-git-state.js";
import { recordCommittedTogether, runWithBoardWriteContext } from "../../src/core/board-write-recorder.js";
import { initProject } from "../../src/core/init.js";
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
const staged = (root: string) => git(root, "diff", "--cached", "--name-only").trim();
const inHead = (root: string, rel: string) => git(root, "show", `HEAD:${rel}`);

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

/** The command as the CLI runs it: the handler inside the board write report. `meanwhile` acts after its last write and before the report. */
const enable = (root: string, opts: { commit?: boolean; format?: "md" | "json"; meanwhile?: () => void } = {}) =>
  runBoardWrite({ _: ["checkpoint", "enable"], commit: opts.commit ?? true }, opts.format ?? "md", async () => {
    const result = await handleCheckpointEnable(opts.format ?? "md", root);
    opts.meanwhile?.();
    return result;
  });

/** Writes these files in a call that records them as only right together, and gives its report. */
async function writeTogether(files: Record<string, string>) {
  const { context } = await runWithBoardWriteContext("checkpoint enable", true, async () => {
    for (const [path, text] of Object.entries(files)) writeFileSync(path, text);
    recordCommittedTogether(Object.keys(files));
  });
  return reportBoardWrite(context);
}

/** The line of a call that wrote nothing, for what an earlier one left out of HEAD. */
const notCommitted = (root: string, files: string, paths: string) =>
  `Git: not committed: ${files}. This call commits only what it wrote. To commit by hand, in ${root} run: git add -f -- ${paths} && git commit -m 'docs(story): config enabled' -- ${paths}`;
const BOTH = `${CONFIG} ${ATTRIBUTES}`;
const byHand = (root: string, output: string) => execSync(output.slice(output.indexOf(" run: ") + 6).split("\n")[0]!, { cwd: root });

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

  it("an enable that finds everything in place writes nothing and commits nothing", async () => {
    const root = await teamBoard();
    await enable(root);
    const before = headSha(root);
    const { output } = await enable(root);
    expect(headSha(root)).toBe(before);
    expect(output).toBe("Owner checkpoints are already enabled.");
    expect(porcelain(root)).toEqual([]);
  });

  it("another hand's config edit after that is left alone, and the reply says that it is not committed", async () => {
    const root = await teamBoard();
    await enable(root);
    const before = headSha(root);
    writeFileSync(join(root, CONFIG), read(root, CONFIG) + "\n");
    const { output } = await enable(root);
    expect(headSha(root)).toBe(before);
    expect(output).toBe(`Owner checkpoints are already enabled.\n\n${notCommitted(root, `${CONFIG} differs from HEAD`, BOTH)}`);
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

describe("both or neither is seen in the files and in HEAD, not in the words git has for a file", () => {
  it.each([
    ["is missing", (at: string) => rmSync(at)],
    ["is a link", (at: string) => { rmSync(at); symlinkSync("config.json", at); }],
  ])("between the write and the commit the attributes file changes so that it %s: nothing is committed", async (what, change) => {
    const root = await teamBoard();
    const before = headSha(root);
    const { output } = await enable(root, { meanwhile: () => change(join(root, ATTRIBUTES)) });
    expect(headSha(root)).toBe(before);
    expect(staged(root)).toBe("");
    expect(output).toContain(`Git: commit incomplete (${ATTRIBUTES} ${what}; nothing committed)`);
  });

  it.each([
    ["--assume-unchanged", ATTRIBUTES],
    ["--skip-worktree", ATTRIBUTES],
    ["--assume-unchanged", CONFIG],
  ])("git was told to pass over a file (%s %s): nothing is committed", async (flag, rel) => {
    const root = await teamBoard();
    git(root, "update-index", flag, "--", rel);
    const before = headSha(root);
    const { output } = await enable(root);
    expect(headSha(root)).toBe(before);
    expect(staged(root)).toBe("");
    expect(output).toContain(`Git: commit incomplete (${rel} differs from HEAD, though git reports no change (a file marked assume-unchanged or skip-worktree reads so); nothing committed)`);
  });

  it("such a file that HEAD holds as it is on disk is no obstacle", async () => {
    const root = await teamBoard();
    await enable(root);
    git(root, "checkout", "-q", "HEAD^", "--", CONFIG);
    git(root, "commit", "-q", "-m", "config as it was");
    git(root, "update-index", "--skip-worktree", "--", ATTRIBUTES);
    const { output } = await enable(root);
    expect(output).toContain("Git: committed");
    expect(headFiles(root)).toEqual([CONFIG]);
    expect(inHead(root, CONFIG)).toBe(read(root, CONFIG));
    expect(inHead(root, ATTRIBUTES)).toBe(read(root, ATTRIBUTES));
  });

  it("a hook changes the attributes file after it was staged: the commit is there, and the reply does not call it whole", async () => {
    const root = await teamBoard();
    const before = headSha(root);
    installHook(root, "pre-commit", `echo '# late' >> ${ATTRIBUTES}`);
    const { output } = await enable(root, { format: "json" });
    const { data } = JSON.parse(output) as { data: { gitCommit: unknown[] } };
    expect(git(root, "rev-parse", "HEAD^").trim()).toBe(before);
    expect(inHead(root, ATTRIBUTES)).not.toBe(read(root, ATTRIBUTES));
    expect(data.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha: headSha(root), reason: `${ATTRIBUTES} differs from HEAD`, paths: [CONFIG, ATTRIBUTES] }]);
  });

  it.each([
    ["LF, because git converted them", true],
    ["CRLF, because git began to convert later", false],
  ])("the attributes file has CRLF on disk, and HEAD has %s: HEAD holds it (recorder alone)", async (_, first) => {
    const { root } = await makeProjectRepo();
    if (first) git(root, "config", "core.autocrlf", "true");
    writeFileSync(join(root, ATTRIBUTES), "a\r\nb\r\n");
    commitAll(root, "attributes");
    git(root, "config", "core.autocrlf", "true");
    expect(inHead(root, ATTRIBUTES)).toBe(first ? "a\nb\n" : "a\r\nb\r\n");
    const report = await writeTogether({ [join(root, CONFIG)]: "{}\n", [join(root, ATTRIBUTES)]: "a\r\nb\r\n" });
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [CONFIG] }]);
    expect(inHead(root, CONFIG)).toBe("{}\n");
  });
});

describe("the files of a set are in more than one place: nothing is committed anywhere (recorder alone)", () => {
  it.each([true, false])("the second place is a repository: %s", async (isRepository) => {
    const a = (await makeProjectRepo()).root;
    const b = isRepository ? (await makeProjectRepo()).root : tempDir("plain");
    if (!isRepository) await initProject(b, { name: "plain" });
    const heads = () => [headSha(a), isRepository ? headSha(b) : null];
    const before = heads();
    const report = await writeTogether({ [join(a, CONFIG)]: "{}\n", [join(b, ATTRIBUTES)]: "x\n" });
    expect(heads()).toEqual(before);
    expect([staged(a), isRepository ? staged(b) : ""]).toEqual(["", ""]);
    const reason = `${CONFIG} is in ${a}, ${isRepository ? `${ATTRIBUTES} is in ${b}` : `no repository was found for ${ATTRIBUTES}`}, but one commit must hold them all`;
    expect(report.gitCommit!.map((c) => [c.repo, c.outcome, c.reason])).toEqual((isRepository ? [a, b] : [a]).map((repo) => [repo, "incomplete", reason]));
    expect(report.lines.filter((l) => l.startsWith("Git: commit"))).toEqual([`Git: commit incomplete (${reason}; nothing committed)`]);
  });
});

describe("an attributes file that is not a regular file: enable refuses and writes nothing", () => {
  const PUT: Record<string, (at: string, elsewhere: string) => void> = {
    "a link": (at, elsewhere) => { writeFileSync(elsewhere, "theirs\n"); symlinkSync(elsewhere, at); },
    "a link to a file that is not there": (at, elsewhere) => symlinkSync(elsewhere, at),
    "a directory": (at) => mkdirSync(at),
  };

  it.each([
    ["a link", "a first enable"],
    ["a link", "the repair of a finished one"],
    ["a link to a file that is not there", "a first enable"],
    ["a directory", "a first enable"],
  ])("%s, %s", async (kind, when) => {
    const root = await teamBoard();
    if (when !== "a first enable") await enable(root);
    const elsewhere = join(tempDir("elsewhere"), "attributes");
    rmSync(join(root, ATTRIBUTES));
    PUT[kind]!(join(root, ATTRIBUTES), elsewhere);
    const seen = () => ({ head: headSha(root), config: read(root, CONFIG), theirs: existsSync(elsewhere) ? readFileSync(elsewhere, "utf-8") : null, status: porcelain(root) });
    const before = seen();
    const refusal = await enable(root).then(({ output }) => output, (err: Error) => err.message);
    expect(seen()).toEqual(before);
    expect(refusal).toBe(
      `Cannot enable owner checkpoints: .story/.gitattributes is ${kind === "a directory" ? "not a regular file" : "a link"}, and git needs the merge rules in a regular file. Put one there, then enable again. Nothing was written.`,
    );
  });
});

describe("enable --commit finds checkpoints on, and HEAD does not hold what turned them on", () => {
  it("git refused the commit of the first call: the second says so, and its command commits both files", async () => {
    const root = await teamBoard();
    const before = headSha(root);
    installHook(root, "pre-commit", "exit 1");
    expect((await enable(root)).output).toContain("Git: commit skipped (commit failed: ");
    const { output } = await enable(root);
    expect(output).toBe(`Owner checkpoints are already enabled.\n\n${notCommitted(root, `${CONFIG} differs from HEAD, ${ATTRIBUTES} differs from HEAD`, BOTH)}`);
    expect(headSha(root)).toBe(before);
    expect(staged(root)).toBe("");
    installHook(root, "pre-commit", "exit 0");
    byHand(root, output);
    expect(headFiles(root)).toEqual([ATTRIBUTES, CONFIG]);
    expect(porcelain(root, ".story")).toEqual([]);
    expect((await enable(root)).output).toBe("Owner checkpoints are already enabled.");
  });

  it("the first call had no commit option: the json reply names the files and the command, and without the option nothing is said", async () => {
    const root = await teamBoard();
    const before = headSha(root);
    await enable(root, { commit: false });
    expect((await enable(root, { commit: false })).output).toBe("Owner checkpoints are already enabled.");
    const { data } = JSON.parse((await enable(root, { format: "json" })).output) as { data: Record<string, unknown> };
    expect(data).toEqual({
      status: "already",
      team: true,
      notCommitted: {
        repo: root,
        files: [{ path: CONFIG, reason: "differs from HEAD" }, { path: ATTRIBUTES, reason: "differs from HEAD" }],
        command: `git add -f -- ${BOTH} && git commit -m 'docs(story): config enabled' -- ${BOTH}`,
      },
    });
    expect(headSha(root)).toBe(before);
    expect(staged(root)).toBe("");
  });

  it("git ignores the attributes file: the command commits it all the same", async () => {
    const root = await teamBoard();
    git(root, "rm", "-q", "--cached", "--", ATTRIBUTES);
    writeFileSync(join(root, ".gitignore"), `/${ATTRIBUTES}\n`);
    commitAll(root, "kept local");
    await enable(root);
    const { output } = await enable(root);
    expect(output).toContain(notCommitted(root, `${CONFIG} differs from HEAD, ${ATTRIBUTES} is not in HEAD`, BOTH));
    byHand(root, output);
    expect(headFiles(root)).toEqual([ATTRIBUTES, CONFIG]);
  });

  it("the second call repairs the attributes file and commits it: the line is about the config alone", async () => {
    const root = await teamBoard();
    await enable(root, { commit: false });
    writeFileSync(join(root, ATTRIBUTES), read(root, ATTRIBUTES).split("\n").filter((l) => !l.endsWith(" -merge")).join("\n"));
    const { output } = await enable(root);
    expect(headFiles(root)).toEqual([ATTRIBUTES]);
    expect(output).toContain(notCommitted(root, `${CONFIG} differs from HEAD`, BOTH));
    byHand(root, output);
    expect(headFiles(root)).toEqual([CONFIG]);
    expect(porcelain(root, ".story")).toEqual([]);
  });

  it("a board without a team: the config alone, by name and in the command", async () => {
    const { root } = await makeProjectRepo();
    await enable(root, { commit: false });
    const { output } = await enable(root);
    expect(output).toBe(`Owner checkpoints are already enabled.\n\n${notCommitted(root, `${CONFIG} differs from HEAD`, CONFIG)}`);
    byHand(root, output);
    expect(headFiles(root)).toEqual([CONFIG]);
  });

  it("a board in no repository: there is nothing to commit, and nothing more to say", async () => {
    const root = tempDir("plain");
    await initProject(root, { name: "plain" });
    await enable(root);
    expect((await enable(root)).output).toBe("Owner checkpoints are already enabled.");
  });
});
