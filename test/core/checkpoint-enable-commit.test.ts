/**
 * ISS-1561: `checkpoint enable --commit` on a team board. The config that says
 * checkpoints are on and the attributes block that protects an older clone are
 * only right together, so one commit holds both or nothing is committed. The
 * rows run the command's own handler, or the recorder alone where they say so,
 * and read a real repository afterwards.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { cleanupTempDirs, git, headFiles, headSha, installHook, isolateGit, makeProjectRepo, porcelain, tempDir } from "../mcp/board-git-fixtures.js";
import { runBoardWrite } from "../../src/cli/run.js";
import { handleCheckpointEnable } from "../../src/cli/commands/checkpoint.js";
import { mergeDriverCapabilities } from "../../src/cli/commands/merge-driver.js";
import { reportBoardWrite } from "../../src/core/board-git-state.js";
import { recordCommittedTogether, runWithBoardWriteContext } from "../../src/core/board-write-recorder.js";
import { defaultEnableDeps, enableCheckpoints } from "../../src/core/checkpoint-enable.js";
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

/** From now on git cannot read the config as it would store it: a filter that it must run fails. */
function failingFilter(root: string): void {
  git(root, "config", "filter.x.clean", "false");
  git(root, "config", "filter.x.required", "true");
  mkdirSync(join(root, ".git", "info"), { recursive: true });
  appendFileSync(join(root, ".git", "info", "attributes"), `/${CONFIG} filter=x\n`);
}

/** Writes these files in a call that records them as only right together, and gives its report. */
async function writeTogether(files: Record<string, string>) {
  const { context } = await runWithBoardWriteContext("checkpoint enable", true, async () => {
    for (const [path, text] of Object.entries(files)) writeFileSync(path, text);
    recordCommittedTogether(Object.keys(files));
  });
  return reportBoardWrite(context);
}

const BOTH = `${CONFIG} ${ATTRIBUTES}`;
const COMMIT = (paths: string) => `git commit -m 'docs(story): config enabled' -- ${paths}`;
/** The line of a call that wrote nothing, for what an earlier one left out of HEAD. */
const notCommitted = (root: string, files: string, command: string, ignored = "") =>
  `Git: not committed: ${files}. This call commits only what it wrote.${ignored && ` Left out by the ignore rules, and added by the command all the same (add -f): ${ignored}.`} To commit by hand, in ${root} run: ${command}`;
/** The same line where no command would be safe. */
const noCommand = (root: string, files: string, blocked: string, inspect: string) =>
  `Git: not committed: ${files}. This call commits only what it wrote, and gives no command to commit by hand: ${blocked}. To look, in ${root} run: ${inspect}`;
const commandIn = (output: string) => output.slice(output.indexOf(" run: ") + 6).split("\n")[0]!;
const byHand = (root: string, output: string) => execSync(commandIn(output), { cwd: root, encoding: "utf-8" });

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
    expect(output).toBe(`Owner checkpoints are already enabled.\n\n${notCommitted(root, `${CONFIG} differs from HEAD`, COMMIT(BOTH))}`);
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

  it("a hook changes the attributes file on disk, and not what is committed: the commit holds what enable wrote, and the reply says that the file is modified", async () => {
    const root = await teamBoard();
    const before = headSha(root);
    installHook(root, "pre-commit", `cp ${ATTRIBUTES} .git/written\necho '# late' >> ${ATTRIBUTES}`);
    const { output } = await enable(root);
    expect(git(root, "rev-parse", "HEAD^").trim()).toBe(before);
    expect(headFiles(root)).toEqual([ATTRIBUTES, CONFIG]);
    expect(inHead(root, ATTRIBUTES)).toBe(read(root, ".git/written"));
    expect(read(root, ATTRIBUTES)).toBe(`${inHead(root, ATTRIBUTES)}# late\n`);
    expect(output.split("\n").filter((line) => line.startsWith("Git: "))).toEqual([`Git: ${CONFIG} committed`, `Git: ${ATTRIBUTES} modified`, `Git: committed ${headSha(root)}`]);
  });

  it("a hook takes the block out of what is committed and leaves an edit of its own there: the commit is there, and the reply does not call it whole", async () => {
    const root = await teamBoard();
    const before = headSha(root);
    // The file as HEAD has it, without the block, and a line of the hook's own: the commit still changes both files.
    installHook(root, "pre-commit", `git show HEAD:${ATTRIBUTES} > .git/old\ncp .git/old ${ATTRIBUTES}\necho '# theirs' >> ${ATTRIBUTES}\ngit add -- ${ATTRIBUTES}`);
    const { output } = await enable(root, { format: "json" });
    const { data } = JSON.parse(output) as { data: { gitCommit: unknown[] } };
    expect(git(root, "rev-parse", "HEAD^").trim()).toBe(before);
    expect(headFiles(root)).toEqual([ATTRIBUTES, CONFIG]);
    expect(inHead(root, ATTRIBUTES)).toBe(`${git(root, "show", `HEAD^:${ATTRIBUTES}`)}# theirs\n`);
    expect(JSON.parse(inHead(root, CONFIG)).checkpointEnable.step).toBe("complete");
    expect(data.gitCommit).toEqual([{
      repo: root, outcome: "verification_failed", sha: headSha(root),
      reason: `the commit holds other content than this call recorded at ${ATTRIBUTES}`, paths: [CONFIG, ATTRIBUTES],
    }]);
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
    // The same file with one more line: git converts it only where HEAD's version has no carriage return, and either way it is what was written.
    const more = await writeTogether({ [join(root, CONFIG)]: "[]\n", [join(root, ATTRIBUTES)]: "a\r\nb\r\nc\r\n" });
    expect(inHead(root, ATTRIBUTES)).toBe(first ? "a\nb\nc\n" : "a\r\nb\r\nc\r\n");
    expect(more.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [CONFIG, ATTRIBUTES] }]);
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

describe("the attributes file is published under its name, never written through it", () => {
  /** Enable, with another hand that acts after the new text is made and right before it is published. */
  const enableWith = (root: string, beforeAttributes: () => void) =>
    runBoardWrite({ _: ["checkpoint", "enable"], commit: true }, "md", async () => {
      const result = await enableCheckpoints(root, { ...defaultEnableDeps, beforeAttributes: async () => beforeAttributes() });
      return { output: result.status };
    });
  const STOPPED = "Stopped before the merge rules were written: .story/.gitattributes is a link, and git needs the merge rules in a regular file. Put one there, then run this command again: it finishes what this run has begun.";

  it.each(["a first enable", "the repair of a finished one"])("a link takes the name in the meantime, %s: what it points to is unchanged, and the enable is not called complete", async (when) => {
    const root = await teamBoard();
    const at = join(root, ATTRIBUTES);
    if (when !== "a first enable") {
      await enable(root);
      writeFileSync(at, read(root, ATTRIBUTES).split("\n").filter((l) => !l.endsWith(" -merge")).join("\n"));
    }
    const elsewhere = join(tempDir("elsewhere"), "attributes");
    copyFileSync(at, elsewhere);
    const theirs = readFileSync(elsewhere, "utf-8");
    const before = { head: headSha(root), schemaVersion: stored(root).schemaVersion };
    const reply = await enableWith(root, () => { rmSync(at); symlinkSync(elsewhere, at); }).then(({ output }) => output, (err: Error) => err.message);
    expect(readFileSync(elsewhere, "utf-8")).toBe(theirs);
    expect(lstatSync(at).isSymbolicLink()).toBe(true);
    expect(reply).toBe(STOPPED);
    expect({ head: headSha(root), schemaVersion: stored(root).schemaVersion }).toEqual(before);
    expect(stored(root).checkpointEnable?.step).toBe(when === "a first enable" ? "attributes" : "complete");
    // A regular file there again: the next enable finishes it.
    rmSync(at);
    copyFileSync(elsewhere, at);
    await enable(root);
    expect(hasCheckpointGitattributes(join(root, ".story"))).toBe(true);
    expect(stored(root).checkpointEnable?.step).toBe("complete");
    expect(headFiles(root)).toEqual([ATTRIBUTES, CONFIG]);
    expect(porcelain(root, ".story")).toEqual([]);
  });

  const RULE = "notes/*.json text\n";

  it("another hand adds a rule after the new text was made: the file has the rule, and the block after it", async () => {
    const root = await teamBoard();
    const before = read(root, ATTRIBUTES);
    let looks = 0;
    await enableWith(root, () => { if (++looks === 1) appendFileSync(join(root, ATTRIBUTES), RULE); });
    expect(read(root, ATTRIBUTES).startsWith(before + RULE)).toBe(true);
    expect(hasCheckpointGitattributes(join(root, ".story"))).toBe(true);
    expect(looks).toBe(2);
    expect(stored(root).checkpointEnable?.step).toBe("complete");
    expect(headFiles(root)).toEqual([ATTRIBUTES, CONFIG]);
    expect(porcelain(root, ".story")).toEqual([]);
  });

  it("another hand adds a rule each time: enable stops, both rules are there, and the next enable finishes it", async () => {
    const root = await teamBoard();
    const theirs = read(root, ATTRIBUTES) + RULE + RULE;
    const before = { head: headSha(root), schemaVersion: stored(root).schemaVersion };
    const reply = await enableWith(root, () => appendFileSync(join(root, ATTRIBUTES), RULE)).then(({ output }) => output, (err: Error) => err.message);
    expect(reply).toBe("Stopped before the merge rules were written: another writer changed .story/.gitattributes twice while its new text was made. Wait until that writer is done, then run this command again: it finishes what this run has begun.");
    expect(read(root, ATTRIBUTES)).toBe(theirs);
    expect({ head: headSha(root), schemaVersion: stored(root).schemaVersion }).toEqual(before);
    expect(stored(root).checkpointEnable?.step).toBe("attributes");
    await enable(root);
    expect(read(root, ATTRIBUTES).startsWith(theirs)).toBe(true);
    expect(hasCheckpointGitattributes(join(root, ".story"))).toBe(true);
    expect(stored(root).checkpointEnable?.step).toBe("complete");
  });

  it("another hand adds a line that is not UTF-8 text after the new text was made: enable stops, and the line is as they wrote it", async () => {
    const root = await teamBoard();
    const at = join(root, ATTRIBUTES);
    const line = Buffer.from("notes/caf\u00e9.json text\n", "latin1");
    const theirs = Buffer.concat([readFileSync(at), line]);
    const reply = await enableWith(root, () => appendFileSync(at, line)).then(({ output }) => output, (err: Error) => err.message);
    expect(reply).toBe("Stopped before the merge rules were written: .story/.gitattributes holds bytes that are not UTF-8 text, and writing it again would change them. Save it as UTF-8, then run this command again: it finishes what this run has begun.");
    expect(readFileSync(at).equals(theirs)).toBe(true);
  });

  it("another name for the same file keeps its content", async () => {
    const root = await teamBoard();
    const elsewhere = join(root, "attributes-of-another");
    linkSync(join(root, ATTRIBUTES), elsewhere);
    const theirs = readFileSync(elsewhere, "utf-8");
    await enable(root);
    expect(hasCheckpointGitattributes(join(root, ".story"))).toBe(true);
    expect(readFileSync(elsewhere, "utf-8")).toBe(theirs);
  });
});

describe("enable --commit finds checkpoints on, and HEAD does not hold what turned them on", () => {
  it("git refused the commit of the first call: the second says so, and its command commits both files", async () => {
    const root = await teamBoard();
    const before = headSha(root);
    installHook(root, "pre-commit", "exit 1");
    expect((await enable(root)).output).toContain("Git: commit skipped (commit failed: ");
    const { output } = await enable(root);
    expect(output).toBe(`Owner checkpoints are already enabled.\n\n${notCommitted(root, `${CONFIG} differs from HEAD, ${ATTRIBUTES} differs from HEAD`, COMMIT(BOTH))}`);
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
        command: COMMIT(BOTH),
      },
    });
    expect(headSha(root)).toBe(before);
    expect(staged(root)).toBe("");
  });

  it("the second call repairs the attributes file and commits it: the line is about the config alone", async () => {
    const root = await teamBoard();
    await enable(root, { commit: false });
    writeFileSync(join(root, ATTRIBUTES), read(root, ATTRIBUTES).split("\n").filter((l) => !l.endsWith(" -merge")).join("\n"));
    const { output } = await enable(root);
    expect(headFiles(root)).toEqual([ATTRIBUTES]);
    expect(output).toContain(notCommitted(root, `${CONFIG} differs from HEAD`, COMMIT(BOTH)));
    byHand(root, output);
    expect(headFiles(root)).toEqual([CONFIG]);
    expect(porcelain(root, ".story")).toEqual([]);
  });

  it("a board without a team: the config alone, by name and in the command", async () => {
    const { root } = await makeProjectRepo();
    await enable(root, { commit: false });
    const { output } = await enable(root);
    expect(output).toBe(`Owner checkpoints are already enabled.\n\n${notCommitted(root, `${CONFIG} differs from HEAD`, COMMIT(CONFIG))}`);
    byHand(root, output);
    expect(headFiles(root)).toEqual([CONFIG]);
  });

  it("a board in no repository: there is nothing to commit, and nothing more to say", async () => {
    const root = tempDir("plain");
    await initProject(root, { name: "plain" });
    await enable(root);
    expect((await enable(root)).output).toBe("Owner checkpoints are already enabled.");
  });

  describe("the command adds only what git does not track yet, and says so of a file the ignore rules leave out", () => {
    /** A finished enable that is not in HEAD, on a board that does not track `rel`. */
    async function untracking(rel: string, ignore = ""): Promise<string> {
      const root = await teamBoard();
      writeFileSync(join(root, ".gitignore"), ignore);
      git(root, "add", "--", ".gitignore");
      git(root, "rm", "-q", "-r", "--cached", "--", rel);
      git(root, "commit", "-q", "-m", "not tracked");
      await enable(root, { commit: false });
      return root;
    }
    const files = `${CONFIG} differs from HEAD, ${ATTRIBUTES} is not in HEAD`;

    it("not tracked", async () => {
      const root = await untracking(ATTRIBUTES);
      const { output } = await enable(root);
      expect(output).toContain(notCommitted(root, files, `git add -- ${ATTRIBUTES} && ${COMMIT(BOTH)}`));
      byHand(root, output);
      expect(headFiles(root)).toEqual([ATTRIBUTES, CONFIG]);
      expect(porcelain(root, ".story")).toEqual([]);
    });

    it("ignored", async () => {
      const root = await untracking(ATTRIBUTES, `/${ATTRIBUTES}\n`);
      const { output } = await enable(root);
      expect(output).toContain(notCommitted(root, files, `git add -f -- ${ATTRIBUTES} && ${COMMIT(BOTH)}`, ATTRIBUTES));
      byHand(root, output);
      expect(headFiles(root)).toEqual([ATTRIBUTES, CONFIG]);
      const { data } = JSON.parse((await enable(await untracking(ATTRIBUTES, `/${ATTRIBUTES}\n`), { format: "json" })).output) as { data: { notCommitted: object } };
      expect(data.notCommitted).toMatchObject({ command: `git add -f -- ${ATTRIBUTES} && ${COMMIT(BOTH)}`, addsIgnored: [ATTRIBUTES] });
    });

    it("the whole board folder ignored", async () => {
      const root = await untracking(".story", "/.story/\n");
      const { output } = await enable(root);
      expect(output).toContain(notCommitted(root, `${CONFIG} is not in HEAD, ${ATTRIBUTES} is not in HEAD`, `git add -f -- ${BOTH} && ${COMMIT(BOTH)}`, `${CONFIG}, ${ATTRIBUTES}`));
      byHand(root, output);
      expect(headFiles(root)).toEqual([ATTRIBUTES, CONFIG]);
    });

    it("tracked, and named by an ignore rule all the same", async () => {
      const root = await teamBoard();
      writeFileSync(join(root, ".gitignore"), "/.story/\n");
      commitAll(root, "ignored from now on");
      await enable(root, { commit: false });
      const { output } = await enable(root);
      expect(output).toContain(notCommitted(root, `${CONFIG} differs from HEAD, ${ATTRIBUTES} differs from HEAD`, COMMIT(BOTH)));
      byHand(root, output);
      expect(headFiles(root)).toEqual([ATTRIBUTES, CONFIG]);
    });

    it("marked for adding, without content", async () => {
      const root = await untracking(ATTRIBUTES);
      git(root, "add", "-N", "--", ATTRIBUTES);
      const { output } = await enable(root);
      expect(output).toContain(notCommitted(root, files, COMMIT(BOTH)));
      byHand(root, output);
      expect(headFiles(root)).toEqual([ATTRIBUTES, CONFIG]);
    });
  });

  describe("no command where it could take more than the files hold: the reply says what is in the way, and gives one that only reads", () => {
    const look = `git status --short -- ${BOTH}`;
    const isStaged = (rel: string) => `a change of ${rel} is already staged, and such a command would commit the file on disk in its place`;
    const entry = (root: string) => git(root, "ls-files", "-s", "--", CONFIG, ATTRIBUTES);
    const differs = (...rels: string[]) => rels.map((rel) => `${rel} differs from HEAD`).join(", ");

    it.each([ATTRIBUTES, CONFIG])("another hand staged %s before the first call: what it staged outlives both calls and the command they give", async (rel) => {
      const root = await teamBoard();
      appendFileSync(join(root, rel), "\n");
      git(root, "add", "--", rel);
      const theirs = entry(root);
      const before = headSha(root);
      expect((await enable(root)).output).toContain(`Git: commit skipped (${rel} already staged by another change)`);
      expect(entry(root)).toBe(theirs);
      const { output } = await enable(root);
      expect(output).toBe(`Owner checkpoints are already enabled.\n\n${noCommand(root, differs(CONFIG, ATTRIBUTES), isStaged(rel), look)}`);
      expect(byHand(root, output)).toContain(`MM ${rel}`);
      expect(entry(root)).toBe(theirs);
      expect(headSha(root)).toBe(before);
    });

    it("another hand staged a file just as it is on disk: no command either, and the entry stays", async () => {
      const root = await teamBoard();
      await enable(root, { commit: false });
      git(root, "add", "--", ATTRIBUTES);
      const theirs = entry(root);
      const { output } = await enable(root);
      expect(output).toBe(`Owner checkpoints are already enabled.\n\n${noCommand(root, differs(CONFIG, ATTRIBUTES), isStaged(ATTRIBUTES), look)}`);
      expect(byHand(root, output)).toContain(`M  ${ATTRIBUTES}`);
      expect(entry(root)).toBe(theirs);
    });

    it("the staged file is one that HEAD holds as it is on disk, so the reply does not list it, but the command would name it", async () => {
      const root = await teamBoard();
      await enable(root);
      const held = read(root, ATTRIBUTES);
      writeFileSync(join(root, ATTRIBUTES), `${held}notes/*.json text\n`);
      git(root, "add", "--", ATTRIBUTES);
      writeFileSync(join(root, ATTRIBUTES), held);
      appendFileSync(join(root, CONFIG), "\n");
      const theirs = entry(root);
      const { data } = JSON.parse((await enable(root, { format: "json" })).output) as { data: Record<string, unknown> };
      expect(data.notCommitted).toEqual({ repo: root, files: [{ path: CONFIG, reason: "differs from HEAD" }], blocked: isStaged(ATTRIBUTES), inspect: look });
      expect(entry(root)).toBe(theirs);
    });

    it("a removal is staged, and the file is there", async () => {
      const root = await teamBoard();
      await enable(root, { commit: false });
      git(root, "rm", "-q", "--cached", "--", ATTRIBUTES);
      const { output } = await enable(root);
      expect(output).toContain(noCommand(root, differs(CONFIG, ATTRIBUTES), isStaged(ATTRIBUTES), look));
    });

    it("the config is a link", async () => {
      const root = await teamBoard();
      await enable(root, { commit: false });
      const elsewhere = join(tempDir("elsewhere"), "config.json");
      copyFileSync(join(root, CONFIG), elsewhere);
      rmSync(join(root, CONFIG));
      symlinkSync(elsewhere, join(root, CONFIG));
      const { output } = await enable(root);
      expect(output).toContain(noCommand(root, `${CONFIG} is a link, ${ATTRIBUTES} differs from HEAD`, `${CONFIG} is a link`, look));
      expect(byHand(root, output)).toContain(` T ${CONFIG}`);
    });

    it.each([
      ["--assume-unchanged", "h"],
      ["--skip-worktree", "S"],
    ])("git was told to pass over a file (%s): git status is silent about it, so the command shows the mark", async (flag, letter) => {
      const root = await teamBoard();
      git(root, "update-index", flag, "--", ATTRIBUTES);
      await enable(root);
      const { output } = await enable(root);
      const why = `${ATTRIBUTES} differs from HEAD, though git reports no change (a file marked assume-unchanged or skip-worktree reads so)`;
      expect(output).toContain(noCommand(root, differs(CONFIG, ATTRIBUTES), why, `git ls-files -v -- ${BOTH}`));
      expect(byHand(root, output)).toContain(`${letter} ${ATTRIBUTES}`);
    });

    it.each([
      ["git status still answers, because the length differs", false],
      ["git status cannot answer either", true],
    ])("git cannot compare one of them with HEAD, and %s", async (_, unanswered) => {
      const root = await teamBoard();
      await enable(root, { commit: unanswered });
      if (unanswered) {
        writeFileSync(join(root, CONFIG), read(root, CONFIG).replace(/(\d)Z"/, (_z, digit: string) => `${(Number(digit) + 1) % 10}Z"`));
        writeFileSync(join(root, ATTRIBUTES), `# theirs\n${read(root, ATTRIBUTES)}`);
      }
      failingFilter(root);
      const { output } = await enable(root);
      const why = "(error: external filter 'false' failed 1)";
      const compared = `${CONFIG} could not be compared with HEAD ${why}`;
      const blocked = unanswered ? `git status could not be read ${why}; ${compared}` : compared;
      expect(output).toBe(`Owner checkpoints are already enabled.\n\n${noCommand(root, `${compared}, ${ATTRIBUTES} differs from HEAD`, blocked, look)}`);
    });
  });

  describe("whether HEAD holds the files could not be seen: one line says so and why, and no command", () => {
    // These rows pin what git says, so git says it in one language.
    beforeEach(() => { vi.stubEnv("LC_ALL", "C"); });
    /** The second call on a board without a team, which asks git nothing before that. `nested`: the project is in this folder of the repository. */
    async function second(change: (top: string) => void, nested?: string): Promise<{ root: string; md: string; json: Record<string, unknown> }> {
      const { top, root } = await makeProjectRepo(nested === undefined ? {} : { nested });
      await enable(root, { commit: false });
      change(top);
      const md = (await enable(root)).output;
      return { root, md, json: (JSON.parse((await enable(root, { format: "json" })).output) as { data: Record<string, unknown> }).data };
    }

    it.each([
      ["git refuses the repository", () => vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1"), "fatal: detected dubious ownership in repository at "],
      ["there is no git to run", () => vi.stubEnv("PATH", tempDir("empty")), "git unavailable"],
    ])("%s", async (_, change, why) => {
      const { md, json } = await second(change);
      const line = `could not check whether HEAD holds ${CONFIG}: ${why}`;
      expect(md.startsWith(`Owner checkpoints are already enabled.\n\nGit: ${line}`)).toBe(true);
      expect(md.split("\n")).toHaveLength(3);
      expect(md).not.toMatch(/ run: |not committed/);
      expect(json).toEqual({ status: "already", team: false, commitNotChecked: expect.stringContaining(line) });
    });

    describe("git cannot use the repository, and ends as it does where there is none", () => {
      const UNUSABLE: Record<string, (top: string) => void> = {
        ".git is a file that points to a folder that is not there": (top) => writeFileSync(join(top, ".git"), "gitdir: gone\n"),
        ".git is a link that points to nothing": (top) => symlinkSync("gone", join(top, ".git")),
        ".git is an empty folder": (top) => mkdirSync(join(top, ".git")),
        "there is no .git, and GIT_DIR names a folder that is not there": (top) => { vi.stubEnv("GIT_DIR", join(top, "gone")); },
      };
      const [FILE] = Object.keys(UNUSABLE) as [string];
      const make = (top: string, how: string) => { rmSync(join(top, ".git"), { recursive: true }); UNUSABLE[how]!(top); };
      const line = `could not check whether HEAD holds ${CONFIG}: fatal: not a git repository`;

      it.each<readonly [string, string, string | undefined]>([
        ...Object.keys(UNUSABLE).map((how) => [how, "the project's own folder", undefined] as const),
        [FILE, "a folder above the project", "app"],
      ])("%s (%s)", async (how, _, nested) => {
        const { md, json } = await second((top) => make(top, how), nested);
        expect(md.startsWith(`Owner checkpoints are already enabled.\n\nGit: ${line}`)).toBe(true);
        expect(md).not.toMatch(/ run: |not committed/);
        expect(json).toEqual({ status: "already", team: false, commitNotChecked: expect.stringContaining(line) });
      });

      it("the project is reached through a link: the folders above its real place count", async () => {
        const { top, root } = await makeProjectRepo({ nested: "app" });
        await enable(root, { commit: false });
        make(top, FILE);
        const link = join(tempDir("links"), "project");
        symlinkSync(root, link);
        expect((await enable(link)).output).toContain(`Git: ${line}`);
      });
    });

    it("git cannot compare the one file there is", async () => {
      const { md, json } = await second(failingFilter);
      const line = `${CONFIG} could not be compared with HEAD (error: external filter 'false' failed`;
      expect(md.startsWith(`Owner checkpoints are already enabled.\n\nGit: ${line}`)).toBe(true);
      expect(md).not.toMatch(/ run: |not committed/);
      expect(json).toEqual({ status: "already", team: false, commitNotChecked: expect.stringContaining(line) });
    });
  });
});
