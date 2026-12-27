/**
 * ISS-1560: how a write commits its files. No content is staged for the
 * commit; git's own record of the branch says what the commit command did, in
 * every ending of it; and the one other command that writes the index takes
 * back a mark of this call, and git refuses it for an entry that holds
 * content. The rows follow the way of a commit: git refuses it, the time
 * before it, the take-back, a git that cannot be ended, the record, and what
 * the commit holds. Hooks are real hooks. Another writer acts right before or
 * right after a named git command of the call (test/helpers/git-stub.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

vi.mock("node:child_process", async (actual) => (await import("../helpers/git-stub.js")).withGitStubs(await actual()));

import { reportBoardWrite } from "../../src/core/board-git-state.js";
import { recordBoardTarget, recordCommittedTogether, recordRequiredCommitTarget, runWithBoardWriteContext } from "../../src/core/board-write-recorder.js";
import { cleanupTempDirs, git, headFiles, headSha, indexEntries, installHook, isolateGit, makeProjectRepo, porcelain, tempDir } from "../mcp/board-git-fixtures.js";
import { CLEAN, commitFile, HANG, limitWhenHookHangs, marked, REFUSE, runs, staged, theirCommit, writeAndCommit } from "../helpers/board-commit.js";
import { expectStubsUsed, resetGitStubs, shortLimits, stubs, writingCommands, type GitStub } from "../helpers/git-stub.js";
import { gitAtLeast, onEveryGit } from "../helpers/git-versions.js";

// A row starts 20 to 60 git processes.
vi.setConfig({ testTimeout: 30_000 });

let restoreGit: () => void;
beforeEach(() => {
  restoreGit = isolateGit();
  // These rows pin what git says, so git says it in one language.
  vi.stubEnv("LC_ALL", "C");
  resetGitStubs();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  restoreGit();
  cleanupTempDirs();
  expectStubsUsed();
});

const REL = ".story/issues/ISS-001.json";
const OTHER = ".story/issues/ISS-002.json";
const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const COMMIT = "commit --only";
/** The commands by which the call looks at its files: before anything else, and right before the commit. */
const FIRST_LOOK = "status --porcelain=v1 -z -uall --no-renames --ignored=matching";
const LAST_LOOK = "status --porcelain=v1 -z -uall --no-renames -- ";
const RECORD_AFTER = "reflog show -n 512";
const AGAIN = "rev-parse --verify -q HEAD";
/** Without its lock git cannot write the index back, which it does after the commit: it makes the commit and fails. */
const NO_LOCK = "rm .git/index.lock";
const FAILED = "fatal: repository has been updated, but unable to write";
const FALLBACK = "the branch's record could not be used; HEAD was taken as this call's commit";
const HOOKS_UNKNOWN = "whether hooks of this repository moved the branch during the commit is not known: its record was not read back to the entry from before";
const failedAfter = (why: string) => `the commit is there, but the git command failed (${why}); a hook that runs after a commit may not have run to its end`;

const entry = (root: string, rel: string) => git(root, "ls-files", "-s", "--", rel);
const verbs = () => writingCommands().map((command) => command.split(" ")[0]);
const onDisk = (root: string, rel = REL) => readFileSync(join(root, rel), "utf-8");
const skipped = (root: string, reason: string, paths = [REL]) => [{ repo: root, outcome: "skipped", reason, paths }];
/** A file's content as an object of the repository. */
const blob = (root: string, text: string) => execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: text, encoding: "utf-8" }).trim();
/** Another writer stages this content at a path; the file on disk stays. */
const stage = (root: string, rel: string, text: string) => git(root, "update-index", "--add", "--cacheinfo", `100644,${blob(root, text)},${rel}`);
/** Another writer commits this content at a path, by an index of their own. */
function commitTheirs(root: string, rel: string, text: string): string {
  const env = { ...process.env, GIT_INDEX_FILE: join(root, ".git", "their-index") };
  const run = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf-8" }).trim();
  run("read-tree", "HEAD");
  run("update-index", "--add", "--cacheinfo", `100644,${blob(root, text)},${rel}`);
  const sha = run("commit-tree", "-p", "HEAD", "-m", "theirs", run("write-tree"));
  run("update-ref", "refs/heads/main", sha);
  return sha;
}
/** The entries of the branch's record that carry a call's label, newest first, as "<commit> <text>". */
const ownRecord = (root: string, branch = "main") =>
  git(root, "reflog", "show", "--format=%H %gs", `refs/heads/${branch}`, "--").split("\n").filter((line) => /^[0-9a-f]+ commit \(storybloq [0-9a-f]{16}\)/.test(line));
/** The branch's record has one entry of a call: HEAD's commit, the label, and the commit's subject after it. */
function expectOwnRecord(root: string): void {
  expect(ownRecord(root)).toEqual([expect.stringMatching(/^[0-9a-f]+ commit \(storybloq [0-9a-f]{16}\): /)]);
  expect(ownRecord(root)[0]!.replace(/ commit \(storybloq [0-9a-f]+\): /, " ")).toBe(`${headSha(root)} ${git(root, "log", "-1", "--format=%s").trim()}`);
}
/** What the reply says of a mark that stays beside a commit that is not known. */
function besideMark(root: string, known: string, fix?: string) {
  const look = `git status --short -- ${REL}`;
  const reason = `${known}, and the index still holds a mark for adding (git add -N, no content staged) at ${REL}. Look first, in ${root}: ${look}${fix === undefined ? "" : `. Then: ${fix}`}`;
  return { marks: [REL], reason, look, ...(fix === undefined ? {} : { fix }) };
}
const GONE = "the file is gone, and a tracked empty file that was deleted reads the same";
const UNDER = "the index holds entries under this path that are marked for adding, and whose they are is not known";
const STAGED = "another writer staged content where a mark for adding (git add -N) was, and it stays as it is";
/** A hook that writes down what it finds staged, in the index that git gives it and in the repository's own, and refuses. */
const SEES = [
  "git diff --cached --name-only > .git/given",
  'GIT_INDEX_FILE="$(git rev-parse --git-dir)/index" git diff --cached --name-only > .git/own',
  REFUSE,
].join("\n");
const seen = (root: string) => ["given", "own"].map((name) => readFileSync(join(root, ".git", name), "utf-8"));
/** Runs the command that a reply line ends with, copied from the line as it is printed. */
function runPrinted(root: string, lines: readonly string[]): void {
  const command = lines.map((line) => /(?: Then| in step with HEAD): (.+)$/.exec(line)?.[1]).find((c) => c !== undefined);
  execSync(command!, { cwd: root, stdio: "pipe" });
}

describe("git refuses the commit: the index is as it was, and no content was ever staged", () => {
  onEveryGit(() => {
    it("a tracked file: the index file is byte for byte the one before", async () => {
      const { root } = await makeProjectRepo();
      commitFile(root, REL, "old\n");
      installHook(root, "pre-commit", SEES);
      const index = readFileSync(join(root, ".git", "index"));
      const report = await writeAndCommit({ [join(root, REL)]: "new\n" });
      expect(readFileSync(join(root, ".git", "index")).equals(index)).toBe(true);
      expect(seen(root)).toEqual([`${REL}\n`, ""]);
      expect(verbs()).toEqual(["commit"]);
      expect(porcelain(root, REL)).toEqual([` M ${REL}`]);
      expect(onDisk(root)).toBe("new\n");
      expect(report.lines).toEqual([`Git: ${REL} modified`, "Git: commit skipped (commit failed: no)", CLEAN]);
    });

    it.each([true, false])("a new file, beside one that another hand staged: untracked again, and theirs as it was (a first commit: %s)", async (commit) => {
      const { root } = await makeProjectRepo({ commit });
      stage(root, "theirs.txt", "theirs\n");
      const before = indexEntries(root);
      installHook(root, "pre-commit", SEES);
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      expect(seen(root)).toEqual([`${REL}\n`, "theirs.txt\n"]);
      expect(verbs()).toEqual(["add", "commit", "apply"]);
      expect(indexEntries(root)).toEqual(before);
      expect(porcelain(root, REL)).toEqual([`?? ${REL}`]);
      expect(onDisk(root)).toBe("one\n");
      expect(report.lines).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: no)", CLEAN]);
    });
  });

  it("a changed, a new and a deleted file in one write: each is as it was, and the next write commits all three", async () => {
    const { root } = await makeProjectRepo();
    const gone = ".story/issues/ISS-003.json";
    commitFile(root, REL, "old\n");
    commitFile(root, gone, "gone\n");
    const before = indexEntries(root);
    installHook(root, "pre-commit", REFUSE);
    const files = { [join(root, REL)]: "new\n", [join(root, OTHER)]: "two\n", [join(root, gone)]: null };
    const report = await writeAndCommit(files);
    expect(report.lines.slice(-2)).toEqual(["Git: commit skipped (commit failed: no)", CLEAN]);
    expect(indexEntries(root)).toEqual(before);
    expect(porcelain(root)).toEqual([` M ${REL}`, ` D ${gone}`, `?? ${OTHER}`]);
    installHook(root, "pre-commit", "exit 0");
    writeFileSync(join(root, gone), "there again, for the second write to delete\n");
    expect((await writeAndCommit(files)).gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL, OTHER, gone] }]);
    expect(git(root, "show", "--format=", "--name-status", "--no-renames", "HEAD").split("\n").filter(Boolean)).toEqual([`M\t${REL}`, `A\t${OTHER}`, `D\t${gone}`]);
    expect(porcelain(root)).toEqual([]);
  });

  it.each([true, false])("a file that somebody marked for adding before the call (the hook refuses: %s): committed, or their mark stays and is not claimed", async (refuses) => {
    const { root } = await makeProjectRepo();
    writeFileSync(join(root, REL), "draft\n");
    git(root, "add", "-N", REL);
    const before = indexEntries(root);
    if (refuses) installHook(root, "pre-commit", REFUSE);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(verbs()).toEqual(["commit"]);
    if (refuses) {
      expect(indexEntries(root)).toEqual(before);
      expect(report.gitCommit).toEqual(skipped(root, "commit failed: no"));
      expect(report.lines).toEqual([`Git: ${REL} marked for adding`, "Git: commit skipped (commit failed: no)", CLEAN]);
    } else {
      expect(git(root, "show", `HEAD:${REL}`)).toBe("one\n");
      expect(report.lines).toEqual([`Git: ${REL} committed`, `Git: committed ${headSha(root)}`]);
    }
  });
});

describe("before the commit", () => {
  it.each([
    ["with the same content", "ours\n"],
    ["with other content", "theirs\n"],
  ])("another writer stages the new file %s, right before it is marked: their entry stays, and no commit starts", async (_, theirs) => {
    const { root } = await makeProjectRepo();
    let before: string[] = [];
    stubs.meanwhile = [{ command: "add -N", before: () => { stage(root, REL, theirs); before = indexEntries(root); } }];
    const report = await writeAndCommit({ [join(root, REL)]: "ours\n" });
    expect(report.gitCommit).toEqual(skipped(root, `${REL} already staged by another change`));
    expect(report.lines.at(-1)).toBe(CLEAN);
    expect(verbs()).toEqual(["add"]);
    expect(indexEntries(root)).toEqual(before);
    expect(before.join()).toContain(REL);
  });

  it("another writer takes the mark away again, in a folder that git does not know yet: the reply says that it could not be marked", async () => {
    const { root } = await makeProjectRepo();
    expect(git(root, "ls-files", ".story/issues"), "a new folder").toBe("");
    // Here git status lists such a file only when it is asked to.
    git(root, "config", "status.showUntrackedFiles", "no");
    stubs.meanwhile = [{ command: "add -N", after: () => void git(root, "rm", "-q", "--cached", REL) }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(report.gitCommit).toEqual(skipped(root, `${REL} could not be marked`));
    expect(verbs()).toEqual(["add"]);
  });

  it.each<readonly [string, string | null, (abs: string, root: string) => void, string]>([
    ["puts HEAD's content back", "new\n", (abs) => writeFileSync(abs, "old\n"), `${REL} no longer differs from HEAD`],
    ["stages the file", "new\n", (_, root) => void git(root, "add", REL), `${REL} already staged by another change`],
    ["deletes the file", "new\n", (abs) => rmSync(abs), `${REL} is gone`],
    ["puts a link in its place", "new\n", (abs) => { rmSync(abs); symlinkSync("elsewhere", abs); }, `${REL} is a link`],
    ["writes the file that the call deleted", null, (abs) => writeFileSync(abs, "back\n"), `${REL} changed while the commit was prepared (git status shows " M")`],
  ])("another writer %s right before the last look: the reply says so, and no commit starts", async (_, ours, theirs, reason) => {
    const { root } = await makeProjectRepo();
    commitFile(root, REL, "old\n");
    let before: string[] = [];
    stubs.meanwhile = [{ command: LAST_LOOK, before: () => { theirs(join(root, REL), root); before = indexEntries(root); } }];
    const report = await writeAndCommit({ [join(root, REL)]: ours });
    expect(report.gitCommit).toEqual(skipped(root, reason));
    expect(verbs()).toEqual([]);
    expect(indexEntries(root)).toEqual(before);
  });

  it("a limit: what another writer stages at our file after the last look is replaced by the commit", async () => {
    const { root } = await makeProjectRepo();
    commitFile(root, REL, "old\n");
    stubs.meanwhile = [{ command: COMMIT, before: () => void stage(root, REL, "theirs\n") }];
    const report = await writeAndCommit({ [join(root, REL)]: "ours\n" });
    expect(report.lines).toEqual([`Git: ${REL} committed`, `Git: committed ${headSha(root)}`]);
    expect([git(root, "show", `HEAD:${REL}`), git(root, "show", `:${REL}`)]).toEqual(["ours\n", "ours\n"]);
  });

  it.each([false, true])("a deleted file and a new one with the same content are two files to git's answers, never a rename (marked for adding before the call: %s)", async (markedBefore) => {
    const { root } = await makeProjectRepo();
    const text = "one content for both, long enough for git to see a rename in it\n".repeat(4);
    commitFile(root, OTHER, text);
    if (markedBefore) {
      writeFileSync(join(root, REL), text);
      git(root, "add", "-N", REL);
    }
    const report = await writeAndCommit({ [join(root, OTHER)]: null, [join(root, REL)]: text });
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [OTHER, REL] }]);
    expect(headFiles(root)).toEqual([REL, OTHER]);
    expect(porcelain(root)).toEqual([]);
  });

  it("git refuses the mark in another language: its words are passed on as they are", async () => {
    const { root } = await makeProjectRepo();
    const words = "Schwerwiegend: der Index ist gesperrt";
    stubs.list = [{ command: "add -N", code: 128, stderr: `${words}\n` }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(report.gitCommit).toEqual(skipped(root, `commit failed: ${words}`));
    expect(report.lines).toEqual([`Git: ${REL} untracked`, `Git: commit skipped (commit failed: ${words})`, CLEAN]);
  });

  it("another writer puts a folder in the file's place right before the mark, so git marks what is in it: the reply says so, and that mark stays", async () => {
    const { root } = await makeProjectRepo();
    const theirs = `${REL}/theirs`;
    stubs.meanwhile = [{
      command: "add -N",
      before: () => {
        rmSync(join(root, REL));
        mkdirSync(join(root, REL));
        writeFileSync(join(root, theirs), "theirs\n");
      },
    }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const look = `git status --short -- ${REL}`;
    expect(report.gitCommit).toEqual([{ ...skipped(root, `${REL} is not a regular file`)[0], index: { unknown: [REL], reason: UNDER, look } }]);
    expect(verbs()).toEqual(["add"]);
    expect(marked(root)).toEqual([theirs]);
  });

  it.each(["sha1", "sha256"])("a new file that is deleted after its mark (a %s repository): the mark is told as not known, and not taken back", async (format) => {
    vi.stubEnv("GIT_DEFAULT_HASH", format);
    const { root } = await makeProjectRepo();
    stubs.meanwhile = [{ command: "add -N", after: () => rmSync(join(root, REL)) }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const reason = GONE;
    const look = `git status --short -- ${REL}`;
    expect(report.gitCommit).toEqual([{ ...skipped(root, `${REL} is gone`)[0], index: { unknown: [REL], reason, look } }]);
    expect(report.lines.at(-1)).toBe(`Git: whether a mark for adding (git add -N) is still there is not known for ${REL}: ${reason}. To look, in ${root} run: ${look}`);
    expect(verbs()).toEqual(["add"]);
    expect(entry(root, REL)).toBe(`100644 ${blob(root, "")} 0\t${REL}\n`);
  });

  it.each([
    ["before anything is marked", "rev-parse HEAD"],
    ["after the last look", "reflog show -n 1 "],
  ])("a file that the call deleted is there again %s: skipped, and no commit starts", async (_, command) => {
    const { root } = await makeProjectRepo();
    commitFile(root, REL, "old\n");
    stubs.meanwhile = [{ command, before: () => writeFileSync(join(root, REL), "theirs\n") }];
    const report = await writeAndCommit({ [join(root, REL)]: null });
    expect(report.gitCommit).toEqual(skipped(root, `${REL} is still there`));
    expect(verbs()).toEqual([]);
    expect(onDisk(root)).toBe("theirs\n");
  });

  it.each<readonly [string, Omit<GitStub, "command">, string]>([
    ["fails", { code: 128, stderr: "fatal: index file corrupt\n" }, "commit failed: fatal: index file corrupt"],
    ["is cut", { stdout: (real) => real.slice(0, -1) }, "commit failed: git status: its answer is not whole"],
  ])("the last look %s: no commit starts, and the mark is taken back", async (_, stub, reason) => {
    const { root } = await makeProjectRepo();
    const before = indexEntries(root);
    stubs.list = [{ command: LAST_LOOK, ...stub }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(report.lines).toEqual([`Git: ${REL} untracked`, `Git: commit skipped (${reason})`, CLEAN]);
    expect(verbs()).toEqual(["add", "apply"]);
    expect(indexEntries(root)).toEqual(before);
  });

  it("a written path that is a link: skipped before anything is marked", async () => {
    const { root } = await makeProjectRepo();
    writeFileSync(join(root, "elsewhere"), "one\n");
    symlinkSync("../../elsewhere", join(root, REL));
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(report.gitCommit).toEqual(skipped(root, `${REL} is a link`));
    expect(verbs()).toEqual([]);
  });

  it.each<readonly [string, Omit<GitStub, "command">, string]>([
    ["fails", { code: 128, stderr: "fatal: index file corrupt\n" }, `${REL} is unknown (fatal: index file corrupt)`],
    ["times out", { hang: "until asked" }, `${REL} is unknown (timed out)`],
    ["is cut in its last record", { stdout: (real) => real.slice(0, -1) }, `${OTHER} is unknown (no status row)`],
    ["prints more than is kept", { stdout: (real) => real + "x".repeat(2 ** 20) }, `${REL} is unknown (its output was cut)`],
  ])("the first look at a changed and a new file %s: the whole commit is skipped, not the new file alone", async (_, stub, reason) => {
    const { root } = await makeProjectRepo();
    commitFile(root, REL, "old\n");
    const [head, before] = [headSha(root), indexEntries(root)];
    stubs.list = [{ command: FIRST_LOOK, ...stub, times: 1 }];
    if (stub.hang) shortLimits(2000, FIRST_LOOK);
    const report = await writeAndCommit({ [join(root, REL)]: "new\n", [join(root, OTHER)]: "two\n" });
    expect(report.gitCommit).toEqual(skipped(root, reason, [REL, OTHER]));
    expect(verbs()).toEqual([]);
    expect([headSha(root), indexEntries(root)]).toEqual([head, before]);
  });

  describe("the version of git", () => {
    it.each(["2.34.0", "2.34.1.windows.1", "2.100.0 (Apple Git-200)", "3.0.0"])("%s commits", async (version) => {
      const { root } = await makeProjectRepo();
      stubs.list = [{ command: "version", stdout: `git version ${version}\n` }];
      expect((await writeAndCommit({ [join(root, REL)]: "one\n" })).gitCommit![0]!.outcome).toBe("committed");
    });

    it.each<readonly [string, Omit<GitStub, "command">, string]>([
      ["below the lowest one", { stdout: "git version 2.33.9\n" }, "git 2.34 or newer is needed for the commit option; this is 2.33.9"],
      ["of an older major", { stdout: "git version 1.99.0\n" }, "git 2.34 or newer is needed for the commit option; this is 1.99.0"],
      ["in an unknown form", { stdout: "git, of today\n" }, "the version of git could not be read (git, of today)"],
      ["that git does not tell", { code: 1, stderr: "no\n" }, "the version of git could not be read (no)"],
    ])("a version %s: the file is written, and no git command touches the index", async (_, stub, reason) => {
      const { root } = await makeProjectRepo();
      const before = indexEntries(root);
      stubs.list = [{ command: "version", ...stub }];
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      expect(report.gitCommit).toEqual(skipped(root, reason));
      expect(verbs()).toEqual([]);
      expect(indexEntries(root)).toEqual(before);
      expect(onDisk(root)).toBe("one\n");
    });

    it("is asked at every write: the next one can find another git on its PATH", async () => {
      const { root } = await makeProjectRepo();
      const bin = tempDir("bin");
      const real = execFileSync("/usr/bin/which", ["git"], { encoding: "utf-8" }).trim();
      writeFileSync(join(bin, "git"), `#!/bin/sh\nfor word; do [ "$word" = version ] && { echo git version 2.20.0; exit 0; }; done\nexec "${real}" "$@"\n`);
      chmodSync(join(bin, "git"), 0o755);
      vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? dirname(real)}`);
      expect((await writeAndCommit({ [join(root, REL)]: "one\n" })).gitCommit).toEqual(skipped(root, "git 2.34 or newer is needed for the commit option; this is 2.20.0"));
      vi.unstubAllEnvs();
      expect((await writeAndCommit({ [join(root, REL)]: "two\n" })).gitCommit![0]!.outcome).toBe("committed");
    });
  });

  it.each<readonly [string, string, string]>([
    ["the commit command: the mark is taken back", "hash-object", COMMIT],
    ["the mark: there is none to take back", "rev-parse HEAD", "add -N"],
  ])("git is not found any more for %s", async (_, last, lost) => {
    const { root } = await makeProjectRepo();
    const before = indexEntries(root);
    const path = process.env.PATH;
    stubs.meanwhile = [
      { command: last, after: () => { process.env.PATH = "/nowhere"; } },
      { command: lost, before: () => { process.env.PATH = path; } },
    ];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(report.lines).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: git unavailable)", CLEAN]);
    expect(indexEntries(root)).toEqual(before);
  });

  it.each<readonly [string, string, boolean]>([
    ["the mark on: nothing was marked", "rev-parse HEAD", false],
    ["the commit command on: there is no commit, and whether the mark is still there is not known", "hash-object", true],
  ])("git is not found any more from %s", async (_, last, unknown) => {
    const { root } = await makeProjectRepo();
    const before = headSha(root);
    stubs.meanwhile = [{ command: last, after: () => void vi.stubEnv("PATH", "/nowhere") }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    vi.unstubAllEnvs();
    const look = `git status --short -- ${REL}`;
    const index = { unknown: [REL], reason: "the index could not be read (git unavailable)", look };
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: "commit failed: git unavailable", paths: [REL], ...(unknown ? { index } : {}) }]);
    expect(report.lines.slice(1)).toEqual(["Git: commit skipped (commit failed: git unavailable)",
      unknown ? `Git: whether a mark for adding (git add -N) is still there is not known for ${REL}: ${index.reason}. To look, in ${root} run: ${look}` : CLEAN]);
    expect([headSha(root), marked(root)]).toEqual([before, unknown ? [REL] : []]);
  });

  it.each<readonly [string, Omit<GitStub, "command">, string]>([
    ["fails", { code: 128, stderr: "fatal: no\n" }, "fatal: no"],
    ["is cut", { stdout: (real) => real.slice(0, -5) }, "its answer is not whole"],
    ["is empty", {}, "its answer is not whole"],
  ])("what is to be committed cannot be recorded (hash-object %s): no commit starts, and the mark is taken back", async (_, stub, detail) => {
    const { root } = await makeProjectRepo();
    const before = indexEntries(root);
    stubs.list = [{ command: "hash-object", ...stub }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(report.lines).toEqual([`Git: ${REL} untracked`, `Git: commit skipped (what is to be committed could not be recorded (${detail}))`, CLEAN]);
    expect(verbs()).toEqual(["add", "apply"]);
    expect(indexEntries(root)).toEqual(before);
  });
});

describe("a refusal takes the mark back, and nothing that holds content", () => {
  onEveryGit(() => {
    it("another writer stages the file itself right before that: git refuses, and their entry stays, byte for byte", async () => {
      const { root } = await makeProjectRepo();
      installHook(root, "pre-commit", REFUSE);
      let theirs = "";
      stubs.meanwhile = [{ command: "apply --cached", before: () => { git(root, "add", REL); theirs = entry(root, REL); } }];
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      expect(verbs()).toEqual(["add", "commit", "apply"]);
      expect(theirs).toContain(blob(root, "one\n"));
      expect(entry(root, REL)).toBe(theirs);
      expect(report.gitCommit).toEqual(skipped(root, "commit failed: no"));
      expect(report.lines).toEqual([`Git: ${REL} staged`, "Git: commit skipped (commit failed: no)", CLEAN]);
    });
  });

  it("another writer stages a real empty file there before the look at the marks: it stays, and no command writes the index", async () => {
    const { root } = await makeProjectRepo();
    installHook(root, "pre-commit", REFUSE);
    stubs.meanwhile = [{ command: COMMIT, after: () => void stage(root, REL, "") }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(verbs()).toEqual(["add", "commit"]);
    expect(entry(root, REL)).toBe(`100644 ${EMPTY_BLOB} 0\t${REL}\n`);
    expect(staged(root)).toEqual([REL]);
    expect(report.lines).toEqual([`Git: ${REL} staged, modified`, "Git: commit skipped (commit failed: no)", CLEAN]);
  });

  it("another writer puts a folder in the file's place, with a marked file of theirs in it: their mark stays", async () => {
    const { root } = await makeProjectRepo();
    installHook(root, "pre-commit", REFUSE);
    stubs.meanwhile = [{
      command: COMMIT,
      after: () => {
        rmSync(join(root, REL));
        mkdirSync(join(root, REL));
        writeFileSync(join(root, REL, "theirs"), "theirs\n");
        git(root, "add", "-N", `${REL}/theirs`);
      },
    }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const look = `git status --short -- ${REL}`;
    expect(report.gitCommit).toEqual([{ ...skipped(root, "commit failed: no")[0], index: { unknown: [REL], reason: UNDER, look } }]);
    expect(report.lines.at(-1)).toBe(`Git: whether a mark for adding (git add -N) is still there is not known for ${REL}: ${UNDER}. To look, in ${root} run: ${look}`);
    expect(verbs()).toEqual(["add", "commit"]);
    expect(marked(root)).toEqual([`${REL}/theirs`]);
  });

  onEveryGit(() => {
    const ONE_GONE = `the index holds ${REL}/a without content, and whether that is a mark for adding or a tracked empty file is not known`;
    it.each<readonly [string, string[], string[], string, string]>([
      ["its file is", ["a"], [], ONE_GONE, "is not a regular file"],
      ["two of its three files are", ["a", "b"], ["c"], `${UNDER}; the index holds ${REL}/a and 1 more without content, and whether these are marks for adding or tracked empty files is not known`, "is not a regular file"],
      ["the whole folder is", ["", "a"], [], ONE_GONE, "no longer differs from HEAD"],
    ])("a folder comes to the file's place before git add -N, and %s gone right after it: the entries stay, and the reply says what the index holds, and nobody can say whose", async (_, gone, there, reason, now) => {
      const { root } = await makeProjectRepo();
      const names = [...gone, ...there].filter((name) => name !== "").map((name) => `${REL}/${name}`);
      stubs.meanwhile = [{
        command: "add -N",
        before: () => {
          rmSync(join(root, REL));
          mkdirSync(join(root, REL));
          for (const name of names) writeFileSync(join(root, name), "theirs\n");
        },
        after: () => { for (const name of gone) rmSync(join(root, REL, name), { recursive: true, force: true }); },
      }];
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      const look = `git status --short -- ${REL}`;
      expect(report.gitCommit).toEqual([{ ...skipped(root, `${REL} ${now}`)[0], index: { unknown: [REL], reason, look } }]);
      expect(report.lines.at(-1)).toBe(`Git: whether a mark for adding (git add -N) is still there is not known for ${REL}: ${reason}. To look, in ${root} run: ${look}`);
      expect(verbs()).toEqual(["add"]);
      expect(entry(root, REL)).toBe(names.map((name) => `100644 ${EMPTY_BLOB} 0\t${name}\n`).join(""));
    });

    it("git marks one file, and fails on the next: the first mark was set, and is taken back", async () => {
      const { root } = await makeProjectRepo();
      const before = indexEntries(root);
      // Git does not mark a path outside a sparse checkout; it marks the others, and fails.
      const outside = ".story/notes/N-001.json";
      git(root, "config", "core.sparseCheckout", "true");
      mkdirSync(join(root, ".git", "info"), { recursive: true });
      writeFileSync(join(root, ".git", "info", "sparse-checkout"), "/*\n!/.story/notes/\n");
      let between: unknown;
      stubs.meanwhile = [{ command: "add -N", after: () => { between = [marked(root), staged(root)]; } }];
      const report = await writeAndCommit({ [join(root, REL)]: "one\n", [join(root, outside)]: "two\n" });
      expect(between, "what git add -N left when it failed").toEqual([[REL], []]);
      expect(verbs()).toEqual(["add", "apply"]);
      expect(report.gitCommit).toEqual(skipped(root, "commit failed: The following paths and/or pathspecs matched paths that exist", [REL, outside]));
      expect(report.lines.slice(2)).toEqual([expect.stringMatching(/^Git: commit skipped /), CLEAN]);
      expect(indexEntries(root)).toEqual(before);
    });
  });

  describe("the last read of a take-back: whether HEAD holds a file that the index holds no content for", () => {
    const look = `git status --short -- ${REL}`;
    const NOT_APPLIED: GitStub = { command: "apply --cached", code: 1, stderr: "error: no\n" };

    it.each<readonly [string, GitStub, string]>([
      ["HEAD cannot be read", { command: AGAIN, code: 128, stderr: "fatal: bad object HEAD\n", skip: 1 }, "HEAD could not be read (fatal: bad object HEAD)"],
      ["the index cannot be compared with HEAD", { command: "diff-index --cached --raw", code: 128, stderr: "fatal: no\n" }, "the index could not be compared with HEAD (fatal: no)"],
      ["that comparison times out", { command: "diff-index --cached --raw", hang: "until asked" }, "the index could not be compared with HEAD (timed out)"],
      ["that comparison is cut", { command: "diff-index --cached --raw", stdout: ":000000 100644 0000" }, "the index could not be compared with HEAD (its answer is not whole)"],
    ])("%s: the mark is gone, and the reply says what is not known", async (_, stub, reason) => {
      const { root } = await makeProjectRepo();
      const before = indexEntries(root);
      installHook(root, "pre-commit", REFUSE);
      stubs.list = [stub];
      if (stub.hang) shortLimits(2000, stub.command);
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      expect(report.gitCommit).toEqual([{ ...skipped(root, "commit failed: no")[0], index: { unknown: [REL], reason, look } }]);
      expect(report.lines).toEqual([
        `Git: ${REL} untracked`, "Git: commit skipped (commit failed: no)",
        `Git: whether HEAD holds ${REL} now and the index does not is not known: ${reason}. To look, in ${root} run: ${look}`,
      ]);
      expect(indexEntries(root)).toEqual(before);
    });

    onEveryGit(() => {
      it.each<readonly [string, (root: string) => void]>([
        ["the same file", (root) => installHook(root, "pre-commit", `(${theirCommit(REL)})\n${REFUSE}`)],
        // Git's comparison does not show a mark at a path whose committed file is empty.
        ["an empty file there", (root) => {
          installHook(root, "pre-commit", REFUSE);
          stubs.meanwhile = [{ command: COMMIT, after: () => void commitTheirs(root, REL, "") }];
        }],
      ])("another writer committed %s, and the mark cannot be taken back: one notice, that of the staged deletion, and its command leaves nothing staged", async (_, step) => {
        const { root } = await makeProjectRepo();
        step(root);
        stubs.list = [NOT_APPLIED];
        const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
        const fix = `git restore --staged -- ${REL}`;
        const reason = `HEAD is now ${headSha(root)} and holds ${REL}. The index holds no content there, so a plain git commit would delete what HEAD holds. Look first, in ${root}: ${look}. Then: ${fix}`;
        expect(marked(root)).toEqual([REL]);
        expect(report.gitCommit).toEqual([{ ...skipped(root, "commit failed: no")[0], index: { notInStep: [REL], reason, fix, look } }]);
        expect(report.lines).toEqual([`Git: ${REL} staged deletion, marked for adding`, "Git: commit skipped (commit failed: no)", `Git: ${reason}`]);
        runPrinted(root, report.lines);
        expect([staged(root), porcelain(root, REL)]).toEqual([[], [` M ${REL}`]]);
      });
    });

    onEveryGit(() => {
      /** What HEAD holds at the path by then, which decides how git's comparison shows a mark: as a change, not at all, or as an addition. */
      const HEADS: readonly (readonly [string, (root: string) => void])[] = [
        ["another writer's file", (root) => void commitTheirs(root, REL, "theirs\n")],
        ["another writer's empty file", (root) => void commitTheirs(root, REL, "")],
        ["no file", () => {}],
      ];
      /** The commit is refused, HEAD holds that, the mark is not taken back, and another writer does this between the look at the mark and the comparison with HEAD. */
      async function between(holds: (root: string) => void, theirs: (root: string) => void) {
        const { root } = await makeProjectRepo();
        installHook(root, "pre-commit", REFUSE);
        let left: string[] = [];
        stubs.list = [NOT_APPLIED];
        stubs.meanwhile = [
          { command: COMMIT, after: () => holds(root) },
          { command: "diff-index --cached --raw", before: () => { expect(marked(root)).toEqual([REL]); theirs(root); left = indexEntries(root); } },
        ];
        const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
        expect(indexEntries(root), "the index as they left it").toEqual(left);
        return { root, report };
      }

      it.each(HEADS)("another writer stages content after the look at the mark, and HEAD holds %s: it is theirs, and the reply has no command that would unstage it", async (_, holds) => {
        const { root, report } = await between(holds, (at) => void stage(at, REL, "staged\n"));
        expect(git(root, "show", `:${REL}`)).toBe("staged\n");
        expect(report.gitCommit).toEqual([{ ...skipped(root, "commit failed: no")[0], index: { unknown: [REL], reason: STAGED, look } }]);
        expect(report.lines.slice(1)).toEqual(["Git: commit skipped (commit failed: no)", `Git: ${REL}: ${STAGED}. To look, in ${root} run: ${look}`]);
      });

      it.each<readonly [string, (root: string) => void]>([
        ["puts the entry in step with HEAD", HEADS[0]![1]],
        ["takes the mark away, and HEAD holds no file there", HEADS[2]![1]],
      ])("another writer %s after the look at the mark: nothing is left, and nothing is told as a deletion", async (_, holds) => {
        const { root, report } = await between(holds, (at) => void git(at, "reset", "-q", "--", REL));
        expect(staged(root)).toEqual([]);
        expect(report.gitCommit).toEqual(skipped(root, "commit failed: no"));
        expect(report.lines.slice(1)).toEqual(["Git: commit skipped (commit failed: no)", CLEAN]);
      });
    });

    it("the mark is beside an empty file of HEAD, and what HEAD holds there cannot be read: told as the mark that was seen", async () => {
      const { root } = await makeProjectRepo();
      installHook(root, "pre-commit", REFUSE);
      stubs.meanwhile = [{ command: COMMIT, after: () => void commitTheirs(root, REL, "") }];
      stubs.list = [NOT_APPLIED, { command: "ls-tree", code: 128, stderr: "fatal: no\n" }];
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      const index = { marks: [REL], reason: "taking the mark back failed (error: no)", fix: `git restore --staged -- ${REL}`, look };
      expect(report.gitCommit).toEqual([{ ...skipped(root, "commit failed: no")[0], index }]);
      expect(marked(root)).toEqual([REL]);
    });

    onEveryGit(() => {
      it("what the comparison has shown stays shown when what HEAD holds cannot be read: only the path without a row is told as the mark that was seen", async () => {
        const { root } = await makeProjectRepo();
        const third = ".story/issues/ISS-003.json";
        installHook(root, "pre-commit", REFUSE);
        stubs.meanwhile = [
          { command: COMMIT, after: () => { commitTheirs(root, OTHER, ""); commitTheirs(root, third, "theirs\n"); } },
          { command: "diff-index --cached --raw", before: () => void stage(root, REL, "staged\n") },
        ];
        stubs.list = [NOT_APPLIED, { command: "ls-tree", code: 128, stderr: "fatal: no\n" }];
        const report = await writeAndCommit({ [join(root, REL)]: "one\n", [join(root, OTHER)]: "two\n", [join(root, third)]: "three\n" });
        const [stays, fix] = ["taking the mark back failed (error: no)", `git restore --staged -- ${third} ${OTHER}`];
        const deletion = `HEAD is now ${headSha(root)} and holds ${third}. The index holds no content there, so a plain git commit would delete what HEAD holds. Look first, in ${root}: git status --short -- ${third}. Then: git restore --staged -- ${third}`;
        expect(report.gitCommit).toEqual([{
          ...skipped(root, "commit failed: no", [REL, OTHER, third])[0],
          index: { marks: [OTHER], unknown: [REL], notInStep: [third], reason: `${deletion}; ${stays}; ${STAGED}`, fix, look: `git status --short -- ${third} ${OTHER} ${REL}` },
        }]);
        expect(report.lines.slice(-2)).toEqual([
          `Git: still marked for adding (git add -N, no content staged): ${OTHER}; ${stays}. While a mark is there, git stash fails and git commit -a takes the file. Look first, in ${root}: git status --short -- ${OTHER}. Then: git restore --staged -- ${OTHER}`,
          `Git: ${REL}: ${STAGED}. To look, in ${root} run: ${look}`,
        ]);
        expect(report.lines.filter((line) => line.includes("Then:") && line.includes(REL)), "no command is printed for what they staged").toEqual([]);
        execSync(fix, { cwd: root });
        expect([staged(root), git(root, "show", `:${REL}`)]).toEqual([[REL], "staged\n"]);
      });
    });

    it("another writer committed one of two files, and no mark can be taken back: two notices, both reasons, one look and one command for both", async () => {
      const { root } = await makeProjectRepo();
      installHook(root, "pre-commit", `(${theirCommit(REL)})\n${REFUSE}`);
      stubs.list = [NOT_APPLIED];
      const report = await writeAndCommit({ [join(root, REL)]: "one\n", [join(root, OTHER)]: "two\n" });
      const fix = `git restore --staged -- ${REL} ${OTHER}`;
      const deletion = `HEAD is now ${headSha(root)} and holds ${REL}. The index holds no content there, so a plain git commit would delete what HEAD holds. Look first, in ${root}: ${look}. Then: git restore --staged -- ${REL}`;
      const stays = "taking the mark back failed (error: no)";
      expect(report.gitCommit).toEqual([{
        ...skipped(root, "commit failed: no", [REL, OTHER])[0],
        index: { marks: [OTHER], notInStep: [REL], reason: `${deletion}; ${stays}`, fix, look: `git status --short -- ${REL} ${OTHER}` },
      }]);
      expect(report.lines.slice(2)).toEqual([
        "Git: commit skipped (commit failed: no)",
        `Git: ${deletion}`,
        `Git: still marked for adding (git add -N, no content staged): ${OTHER}; ${stays}. While a mark is there, git stash fails and git commit -a takes the file. Look first, in ${root}: git status --short -- ${OTHER}. Then: git restore --staged -- ${OTHER}`,
      ]);
      execSync(fix, { cwd: root });
      expect([staged(root), porcelain(root, REL, OTHER)]).toEqual([[], [` M ${REL}`, `?? ${OTHER}`]]);
    });

    it("a mark stays in a repository that had no first commit, and HEAD cannot be read: the look alone, and no command", async () => {
      const { root } = await makeProjectRepo({ commit: false });
      installHook(root, "pre-commit", REFUSE);
      stubs.list = [NOT_APPLIED, { command: AGAIN, code: 128, stderr: "fatal: bad object HEAD\n", skip: 2 }];
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      const reason = "taking the mark back failed (error: no)";
      expect(report.gitCommit).toEqual([{ ...skipped(root, "commit failed: no")[0], index: { marks: [REL], reason, look } }]);
      expect(report.lines.at(-1)).toBe(
        `Git: still marked for adding (git add -N, no content staged): ${REL}; ${reason}. While a mark is there, git stash fails and git commit -a takes the file. Look first, in ${root}: ${look}`);
    });
  });

  it("one mark is taken back, and the other file is gone: the reply names the one that nobody can say", async () => {
    const { root } = await makeProjectRepo();
    installHook(root, "pre-commit", REFUSE);
    stubs.meanwhile = [{ command: COMMIT, after: () => rmSync(join(root, OTHER)) }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n", [join(root, OTHER)]: "two\n" });
    expect(report.gitCommit![0]!.index).toEqual({ unknown: [OTHER], reason: GONE, look: `git status --short -- ${OTHER}` });
    expect(entry(root, REL)).toBe("");
  });

  it("one mark cannot be taken back, and the other file is gone: one reply names both, with both reasons, one look, and a command for the mark alone", async () => {
    const { root } = await makeProjectRepo();
    installHook(root, "pre-commit", REFUSE);
    stubs.meanwhile = [{ command: COMMIT, after: () => rmSync(join(root, OTHER)) }];
    stubs.list = [{ command: "apply --cached", code: 1, stderr: "error: no\n" }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n", [join(root, OTHER)]: "two\n" });
    const stays = "taking the mark back failed (error: no)";
    const [fix, look] = [`git restore --staged -- ${REL}`, `git status --short -- ${REL} ${OTHER}`];
    const index = { marks: [REL], unknown: [OTHER], reason: `${stays}; ${GONE}`, fix, look };
    expect(report.gitCommit).toEqual([{ ...skipped(root, "commit failed: no", [REL, OTHER])[0], index }]);
    expect(report.lines.slice(-2)).toEqual([
      `Git: still marked for adding (git add -N, no content staged): ${REL}; ${stays}. While a mark is there, git stash fails and git commit -a takes the file. Look first, in ${root}: git status --short -- ${REL}. Then: ${fix}`,
      `Git: whether a mark for adding (git add -N) is still there is not known for ${OTHER}: ${GONE}. To look, in ${root} run: git status --short -- ${OTHER}`,
    ]);
  });

  it("a mark cannot be taken back, and the look after that fails: what the first look said of the other file stays", async () => {
    const { root } = await makeProjectRepo();
    installHook(root, "pre-commit", REFUSE);
    stubs.meanwhile = [{ command: COMMIT, after: () => rmSync(join(root, OTHER)) }];
    stubs.list = [{ command: "apply --cached", code: 1, stderr: "error: no\n" }, { command: "diff-files --raw", code: 128, stderr: "fatal: no\n", skip: 1 }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n", [join(root, OTHER)]: "two\n" });
    const index = { unknown: [REL, OTHER], reason: `the index could not be read (fatal: no); ${GONE}`, look: `git status --short -- ${REL} ${OTHER}` };
    expect(report.gitCommit).toEqual([{ ...skipped(root, "commit failed: no", [REL, OTHER])[0], index }]);
    expect(marked(root)).toEqual([REL]);
  });

  it.each<readonly [string, string, (root: string) => void, readonly [string[], string[]]]>([
    ["a real empty file that another writer stages between that look and the take-back", "apply --cached", (root) => void stage(root, REL, ""), [[], [REL]]],
    ["a mark that another writer set before ours", "add -N", (root) => void git(root, "add", "-N", REL), [[REL], []]],
  ])("a limit, because an entry without content has no owner: %s goes too", async (_, command, theirs, theirEntry) => {
    const { root } = await makeProjectRepo();
    const before = indexEntries(root);
    installHook(root, "pre-commit", REFUSE);
    let found: unknown;
    stubs.meanwhile = [{ command, before: () => { theirs(root); found = [marked(root), staged(root)]; } }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(found, "what their command left in the index: marks, and what is staged").toEqual(theirEntry);
    expect(report.lines).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: no)", CLEAN]);
    expect(indexEntries(root)).toEqual(before);
  });

  it.each<readonly [string, boolean, string, string[]]>([
    ["git add -N", true, "timed out", ["add", "apply"]],
    ["the take-back", false, "no", ["add", "commit", "apply"]],
  ])("%s hangs in a hook after it wrote the index, and is ended: the mark is gone", async (_, atOnce, failed, commands) => {
    const { root } = await makeProjectRepo();
    const before = indexEntries(root);
    installHook(root, "pre-commit", `: > .git/armed\n${REFUSE}`);
    installHook(root, "post-index-change", `[ -e .git/armed ] && [ ! -e .git/ran ] || exit 0\n${HANG}`);
    if (atOnce) writeFileSync(join(root, ".git", "armed"), "");
    limitWhenHookHangs(root, 5000);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(runs(root)).toBe(1);
    expect(verbs()).toEqual(commands);
    expect(report.lines).toEqual([`Git: ${REL} untracked`, `Git: commit skipped (commit failed: ${failed})`, CLEAN]);
    expect(indexEntries(root)).toEqual(before);
  });

  it.each([
    ["a space", "a b.json"],
    ["a double quote", 'a"b.json'],
    ["a backslash", "a\\b.json"],
    ["letters outside ASCII", "\u00e9\u6f22.json"],
    ["a tab and a newline", "a\tb\nc.json"],
    ["a dash in front", "-a.json"],
    ["a star, and reads as a pattern", "a*.json"],
  ])("a name with %s: its own mark goes, and the one that another hand set on a second file stays", async (_, name) => {
    const { root } = await makeProjectRepo();
    const [ours, theirs] = [`.story/issues/${name}`, ".story/issues/ab.json"];
    writeFileSync(join(root, theirs), "theirs\n");
    git(root, "add", "-N", theirs);
    installHook(root, "pre-commit", REFUSE);
    const report = await writeAndCommit({ [join(root, ours)]: "one\n" });
    expect(verbs()).toEqual(["add", "commit", "apply"]);
    expect(report.lines.at(-1)).toBe(CLEAN);
    expect(marked(root)).toEqual([theirs]);
    expect(git(root, "status", "--porcelain=v1", "-z", "-uall").split("\0")).toContain(`?? ${ours}`);
  });

  it.each<readonly [string, { readonly env?: readonly [string, string]; readonly nested?: string; readonly name?: string; readonly before?: (root: string, abs: string) => void }]>([
    ["a SHA-256 repository", { env: ["GIT_DEFAULT_HASH", "sha256"], before: (root) => expect(headSha(root)).toHaveLength(64) }],
    ["a project in a folder with a dash in front", { nested: "-project" }],
    ["an executable file", { before: (_, abs) => { writeFileSync(abs, ""); chmodSync(abs, 0o755); } }],
    ["a file with the binary attribute", { before: (root) => writeFileSync(join(root, ".gitattributes"), "*.json binary\n") }],
    ["core.quotePath=false, and a name outside ASCII", { name: "\u00e9.json", before: (root) => void git(root, "config", "core.quotePath", "false") }],
    ["apply.whitespace=fix", { before: (root) => void git(root, "config", "apply.whitespace", "fix") }],
  ])("%s: the mark goes with the refusal, and the next write commits", async (_, { env, nested, name = "ISS-001.json", before }) => {
    if (env) vi.stubEnv(...env);
    const { top, root } = await makeProjectRepo(nested === undefined ? {} : { nested });
    const abs = join(root, ".story", "issues", name);
    before?.(root, abs);
    const index = indexEntries(top);
    installHook(top, "pre-commit", REFUSE);
    const report = await writeAndCommit({ [abs]: "one\n" });
    expect(verbs()).toEqual(["add", "commit", "apply"]);
    expect(report.lines.at(-1)).toBe(CLEAN);
    expect(indexEntries(top)).toEqual(index);
    installHook(top, "pre-commit", "exit 0");
    const next = await writeAndCommit({ [abs]: "two\n" });
    expect(next.gitCommit).toEqual([{ repo: top, outcome: "committed", sha: headSha(top), paths: [`${nested === undefined ? "" : `${nested}/`}.story/issues/${name}`] }]);
    expect(git(root, "show", `HEAD:./.story/issues/${name}`)).toBe("two\n");
  });
});

describe("a git that had to be ended by force", () => {
  it.each(["new", "changed"])("it made the commit, and cannot be ended (a %s file): committed, with the note, and no command writes the index after it", async (kind) => {
    const { root } = await makeProjectRepo();
    if (kind === "changed") commitFile(root, REL, "old\n");
    stubs.list = [{ command: COMMIT, really: true, hang: "for good" }];
    shortLimits(50, COMMIT);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const sha = headSha(root);
    const [note, reason, look] = ["the commit is there, and git commit was not seen to end", "git commit was not seen to end", `git status --short -- ${REL}`];
    const index = kind === "new" ? { index: { unknown: [REL], reason, look } } : {};
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha, paths: [REL], note, ...index }]);
    expect(report.lines).toEqual([
      `Git: ${REL} committed`, `Git: committed ${sha}`, `Git: ${note}`,
      ...(kind === "new" ? [`Git: whether a mark for adding (git add -N) is still there is not known for ${REL}: ${reason}. To look, in ${root} run: ${look}`] : []),
    ]);
    expect(report.lines.join("\n"), "nobody saw how git ended").not.toContain("failed");
    expect(verbs().at(-1)).toBe("commit");
  });

  it("it made a commit that holds another file too, and cannot be ended: not verified, and the note says that git was not seen to end", async () => {
    const { root } = await makeProjectRepo();
    commitFile(root, REL, "old\n");
    installHook(root, "pre-commit", "echo made > made.txt\ngit add made.txt");
    stubs.list = [{ command: COMMIT, really: true, hang: "for good" }];
    shortLimits(50, COMMIT);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const reason = `commit ${headSha(root)} changed ${REL}, made.txt`;
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha: headSha(root), reason, paths: [REL], note: "git commit was not seen to end" }]);
    expect(report.lines.slice(1)).toEqual([`Git: commit verification failed (${reason})`, "Git: git commit was not seen to end"]);
  });

  it.each(["new", "changed"])("it cannot be ended, and an index lock is there (a %s file): the reply names the lock, and says not to remove it now", async (kind) => {
    const { root } = await makeProjectRepo();
    if (kind === "changed") commitFile(root, REL, "old\n");
    const lock = join(root, ".git", "index.lock");
    stubs.meanwhile = [{ command: "hash-object", after: () => writeFileSync(lock, "") }];
    stubs.list = [{ command: COMMIT, hang: "for good" }];
    shortLimits(50, COMMIT);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const unknown = kind === "new" ? { unknown: [REL], reason: "git commit was not seen to end" } : {};
    expect(report.gitCommit![0]!.index).toEqual({ ...unknown, look: `git status --short -- ${REL}`, lock });
    expect(report.lines.at(-1)).toBe(`Git: an index lock is there: ${lock}. A git command of this call may still run and hold it, so do not remove it now`);
  });

  it("whether it left a lock cannot be read: the reply says so", async () => {
    const { root } = await makeProjectRepo();
    installHook(root, "pre-commit", HANG);
    limitWhenHookHangs(root);
    stubs.list = [{ command: "rev-parse --git-path", code: 128, stderr: "fatal: no\n" }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(report.lines).toEqual([
      `Git: ${REL} untracked`, "Git: commit skipped (commit failed: timed out)", CLEAN, "Git: whether an index lock was left behind could not be read (fatal: no)",
    ]);
  });

  it("in a linked worktree: the record is that of its own branch, and the lock that is named is its own", async () => {
    const { root } = await makeProjectRepo();
    const tree = join(tempDir("tree"), "side");
    git(root, "worktree", "add", "-q", "-b", "side", tree);
    mkdirSync(join(tree, ".story", "issues"), { recursive: true });
    const marker = join(root, ".git", "ran");
    // A stopped process cannot act on the request to end, so it is killed and its lock stays.
    installHook(root, "pre-commit", `kill -STOP $PPID\necho ran >> "${marker}"\nexec sleep 6`);
    limitWhenHookHangs(root);
    const report = await writeAndCommit({ [join(tree, REL)]: "one\n" });
    const lock = join(root, ".git", "worktrees", "side", "index.lock");
    expect(existsSync(lock)).toBe(true);
    expect(report.gitCommit![0]).toMatchObject({ repo: tree, outcome: "skipped", reason: "commit failed: timed out", index: { marks: [REL], lock } });
    expect(report.lines.at(-1)).toContain(`Git: an index lock is there: ${lock}. `);
    rmSync(lock);
    installHook(root, "pre-commit", "exit 0");
    const next = await writeAndCommit({ [join(tree, REL)]: "two\n" });
    expect(next.gitCommit).toEqual([{ repo: tree, outcome: "committed", sha: headSha(tree), paths: [REL] }]);
    expect([ownRecord(tree, "side").length, ownRecord(root).length]).toEqual([1, 0]);
  });
});

describe("git's record of the branch says what the commit command did", () => {
  /** Once only: the hook's own commit runs the hook again. */
  const ONCE = "[ -e .git/ran ] && exit 0\necho ran > .git/ran";
  const MOVED = "hooks of this repository moved the branch 1 more time during the commit";

  onEveryGit(() => {
    it.each([true, false])("a commit: its entry has the call's label before the subject, and the reply has the commit alone (a first commit: %s)", async (commit) => {
      const { root } = await makeProjectRepo({ commit });
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      const sha = headSha(root);
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha, paths: [REL] }]);
      expect(report.lines).toEqual([`Git: ${REL} committed`, `Git: committed ${sha}`]);
      expectOwnRecord(root);
    });

    it.each<readonly [string, string, string | null]>([
      ["amends the message", "git commit -q --amend -m other", null],
      // Drops the commit before ours.
      ["rebases the branch", "git rebase -q --onto HEAD~2 HEAD~1 main", null],
      ["amends the content", `echo hook > ${REL}\ngit add ${REL}\ngit commit -q --amend --no-edit`, `: the commit holds other content than this call recorded at ${REL}`],
      ["commits another file", "echo hook > made.txt\ngit add made.txt\ngit commit -q -m made", ": commit <sha> changed made.txt"],
      ["merges a branch", "git checkout -q -b side HEAD~1\necho side > side.txt\ngit add side.txt\ngit commit -q -m side\ngit checkout -q main\ngit merge -q --no-edit side", ": the commit is a merge"],
      ["moves the branch back", "git reset -q --soft HEAD~1", ", where it was before this call"],
    ])("a hook that runs after the commit %s: the reply names the commit that the branch ends at", async (_, hook, wrong) => {
      const { root } = await makeProjectRepo();
      commitFile(root, OTHER, "the commit before ours\n");
      installHook(root, "post-commit", `${ONCE}\n${hook}`);
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      const sha = headSha(root);
      expect(ownRecord(root)).toHaveLength(2);
      expect(ownRecord(root)[0]).toContain(sha);
      if (wrong === null) {
        expect(git(root, "show", `HEAD:${REL}`)).toBe("one\n");
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha, paths: [REL], note: MOVED }]);
        expect(report.lines).toEqual([`Git: ${REL} committed`, `Git: committed ${sha}`, `Git: ${MOVED}`]);
      } else {
        const reason = `the branch ended at ${sha}${wrong.replace("<sha>", sha)}`;
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha, reason, paths: [REL] }]);
        expect(report.lines.slice(1)).toEqual([`Git: commit verification failed (${reason})`]);
      }
    });
  });

  onEveryGit(() => {
    it("a hook amends the content after the commit, and the record is not read back to the entry from before: not verified, and the note says what is not known", async () => {
      const { root } = await makeProjectRepo();
      installHook(root, "post-commit", `${ONCE}\necho hook > ${REL}\ngit add ${REL}\ngit commit -q --amend --no-edit`);
      stubs.list = [{ command: RECORD_AFTER, stdout: (real) => `${real.split("\0")[0]!}\0` }];
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      const sha = headSha(root);
      const reason = `the branch ended at ${sha}: the commit holds other content than this call recorded at ${REL}`;
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha, reason, paths: [REL], note: HOOKS_UNKNOWN }]);
      expect(report.lines.slice(1)).toEqual([`Git: commit verification failed (${reason})`, `Git: ${HOOKS_UNKNOWN}`]);
    });

    it("a hook amends the message twice, and two of the three entries are read: committed, and the note says at least one more time", async () => {
      const { root } = await makeProjectRepo();
      installHook(root, "post-commit", `${ONCE}\ngit commit -q --amend -m other\ngit commit -q --amend -m another`);
      stubs.list = [{ command: RECORD_AFTER, stdout: (real) => real.split("\0").slice(0, 2).map((record) => `${record}\0`).join("") }];
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      expect(ownRecord(root)).toHaveLength(3);
      const note = "hooks of this repository moved the branch at least 1 more time during the commit";
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL], note }]);
    });
  });

  it("every commit command has a label of its own", async () => {
    const { root } = await makeProjectRepo();
    for (const text of ["one\n", "two\n"]) await writeAndCommit({ [join(root, REL)]: text });
    expect(new Set(ownRecord(root).map((line) => / \(storybloq ([0-9a-f]+)\)/.exec(line)![1])).size).toBe(2);
  });

  it("signed commits, and a git that shows signatures in its logs: the record is read all the same", async () => {
    const { root } = await makeProjectRepo();
    const key = join(tempDir("key"), "key");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "scratch", "-f", key]);
    for (const [name, value] of [["gpg.format", "ssh"], ["user.signingkey", `${key}.pub`], ["commit.gpgsign", "true"], ["log.showSignature", "true"]] as const) git(root, "config", name, value);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(git(root, "cat-file", "commit", "HEAD")).toContain("-----BEGIN SSH SIGNATURE-----");
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL] }]);
  });

  it("the caller has a GIT_REFLOG_ACTION of its own: the commit's entry has this call's label, and the variable is as it was", async () => {
    const { root } = await makeProjectRepo();
    vi.stubEnv("GIT_REFLOG_ACTION", "theirs");
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL] }]);
    expect(ownRecord(root)).toHaveLength(1);
    expect(process.env.GIT_REFLOG_ACTION).toBe("theirs");
    expect(stubs.calls.filter((c) => c.env.GIT_REFLOG_ACTION !== "theirs").map((c) => c.command.split(" ")[0])).toEqual(["commit"]);
  });

  it("a caller that gives its git commands an environment: the commit has it too", async () => {
    const { root } = await makeProjectRepo();
    const { context } = await runWithBoardWriteContext("storybloq_issue_create", true, async () => {
      writeFileSync(join(root, REL), "one\n");
      recordBoardTarget(join(root, REL), "write");
    }, { gitEnv: { ...process.env, GIT_AUTHOR_NAME: "Given" } });
    const report = await reportBoardWrite(context);
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL] }]);
    expect(git(root, "log", "-1", "--format=%an").trim()).toBe("Given");
  });

  it("another writer commits another file right before our commit command: ours follows on theirs", async () => {
    const { root } = await makeProjectRepo();
    let theirs = "";
    stubs.meanwhile = [{ command: COMMIT, before: () => { theirs = commitTheirs(root, OTHER, "theirs\n"); } }];
    const report = await writeAndCommit({ [join(root, REL)]: "ours\n" });
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL] }]);
    expect(git(root, "rev-parse", "HEAD~1").trim()).toBe(theirs);
    expect(git(root, "show", `HEAD:${OTHER}`)).toBe("theirs\n");
  });

  it.each([
    ["another file", OTHER],
    ["the same file", REL],
  ])("another writer commits %s right after ours: the reply names ours", async (_, rel) => {
    const { root } = await makeProjectRepo();
    let theirs = "";
    stubs.meanwhile = [{ command: COMMIT, after: () => { theirs = commitTheirs(root, rel, "theirs\n"); } }];
    const report = await writeAndCommit({ [join(root, REL)]: "ours\n" });
    expect(headSha(root)).toBe(theirs);
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: git(root, "rev-parse", "HEAD~1").trim(), paths: [REL] }]);
    expect(git(root, "show", `HEAD~1:${REL}`)).toBe("ours\n");
    // A known limit (ISS-1567): they committed by an index of their own, so in this one their change reads as undone, and the reply does not say it.
    expect(git(root, "diff", "--cached", "--name-status", "--no-renames").trim()).toBe(rel === REL ? `M\t${REL}` : `D\t${OTHER}`);
  });

  it("a hook puts another file into the commit, and another writer commits right after it: the reason names our commit, not HEAD", async () => {
    const { root } = await makeProjectRepo();
    commitFile(root, REL, "old\n");
    installHook(root, "pre-commit", "echo made > made.txt\ngit add made.txt");
    stubs.meanwhile = [{ command: COMMIT, after: () => void commitTheirs(root, OTHER, "theirs\n") }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const ours = git(root, "rev-parse", "HEAD~1").trim();
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha: ours, reason: `commit ${ours} changed ${REL}, made.txt`, paths: [REL] }]);
  });

  it.skipIf(!gitAtLeast(2, 45))("a repository that keeps its refs in a reftable: a refusal leaves the index as it was, and a commit is found in its record", async () => {
    vi.stubEnv("GIT_DEFAULT_REF_FORMAT", "reftable");
    const { root } = await makeProjectRepo();
    expect(existsSync(join(root, ".git", "reftable"))).toBe(true);
    commitFile(root, REL, "old\n");
    installHook(root, "pre-commit", SEES);
    const index = readFileSync(join(root, ".git", "index"));
    expect((await writeAndCommit({ [join(root, REL)]: "new\n" })).gitCommit).toEqual(skipped(root, "commit failed: no"));
    expect(seen(root), "staged for the commit alone, and never in the repository's own index").toEqual([`${REL}\n`, ""]);
    expect(readFileSync(join(root, ".git", "index")).equals(index)).toBe(true);
    installHook(root, "pre-commit", "exit 0");
    expect((await writeAndCommit({ [join(root, REL)]: "new\n" })).gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL] }]);
    expectOwnRecord(root);
  });

  it("git reports a commit, and the record has none of this call: not verified, and the mark is told with the command for it", async () => {
    const { root } = await makeProjectRepo();
    stubs.list = [{ command: COMMIT }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const reason = "git reported a commit, and the branch's record shows none of this call";
    const index = besideMark(root, "the branch does not hold a commit of this call", `git restore --staged -- ${REL}`);
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason, paths: [REL], index }]);
    expect(report.lines).toEqual([`Git: ${REL} marked for adding`, `Git: commit verification failed (${reason})`, `Git: ${index.reason}`]);
    runPrinted(root, report.lines);
    expect(porcelain(root, REL)).toEqual([`?? ${REL}`]);
  });

  it.each<readonly [string, Omit<GitStub, "command">, string]>([
    ["fails", { code: 128, stderr: "fatal: no\n" }, "fatal: no"],
    ["times out", { hang: "until asked" }, "timed out"],
  ])("git makes the commit and fails after it, and the comparison of the index with it %s: the same notice, which says that it is not known", async (_, stub, detail) => {
    const { root } = await makeProjectRepo();
    installHook(root, "pre-commit", NO_LOCK);
    stubs.list = [{ command: "diff-index", ...stub }];
    if (stub.hang) shortLimits(2000, "diff-index");
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const sha = headSha(root);
    const [look, fix] = [`git status --short -- ${REL}`, `git restore --staged -- ${REL}`];
    const reason = `git made commit ${sha} and then failed. Whether the index matches that commit could not be read (${detail}) for one or more of ${REL}: it may still hold the state from before the commit, `
      + `and a plain git commit would then undo the commit for them. Look first, in ${root}: ${look}. If nothing was staged there on purpose, this puts the entries in step with HEAD: ${fix}`;
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha, paths: [REL], note: failedAfter(FAILED), index: { unknown: [REL], reason, fix, look } }]);
    expect(report.lines.at(-1)).toBe(`Git: ${reason}`);
  });

  it("git makes the commit of an empty file and fails after it: git's comparison does not see the mark that stays, and the reply has it all the same", async () => {
    const { root } = await makeProjectRepo();
    installHook(root, "pre-commit", NO_LOCK);
    const report = await writeAndCommit({ [join(root, REL)]: "" });
    const fix = `git restore --staged -- ${REL}`;
    expect(git(root, "ls-tree", "HEAD", "--", REL)).toContain(EMPTY_BLOB);
    expect(porcelain(root, REL)).toEqual([`DA ${REL}`]);
    expect(report.gitCommit![0]).toMatchObject({ outcome: "committed", sha: headSha(root), index: { notInStep: [REL], fix } });
    expect(report.lines).not.toContain(CLEAN);
    execSync(fix, { cwd: root });
    expect(porcelain(root, REL)).toEqual([]);
  });

  describe("git makes the commit and fails after it, and HEAD moves on", () => {
    /** Another writer commits newer content at the same file, as anybody does. */
    const newer = (root: string) => {
      installHook(root, "pre-commit", "exit 0");
      commitFile(root, REL, "newer\n");
    };
    const right = (theirs: () => void) => { stubs.meanwhile = [{ command: "diff-index --cached --quiet", before: theirs }]; };

    onEveryGit(() => {
      it.each<readonly [string, (root: string) => void, (root: string) => string]>([
        ["another writer commits right before the index is compared", (root) => right(() => newer(root)), (root) => `HEAD is now ${headSha(root)} and no longer this call's commit`],
        ["another writer deletes the branch right before that", (root) => right(() => void git(root, "update-ref", "-d", "refs/heads/main")), () => "HEAD names no commit now"],
        ["HEAD cannot be read after that", () => { stubs.list = [{ command: AGAIN, code: 128, stderr: "fatal: bad object HEAD\n", skip: 1 }]; }, () => "HEAD could not be read (fatal: bad object HEAD)"],
      ])("%s: whether the index is in step is not known, and no command is offered", async (_, step, head) => {
        const { root } = await makeProjectRepo();
        installHook(root, "pre-commit", NO_LOCK);
        step(root);
        const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
        const { sha } = report.gitCommit![0]!;
        expect(git(root, "show", `${sha}:${REL}`), "it is our commit").toBe("one\n");
        const look = `git status --short -- ${REL}`;
        const reason = `git made commit ${sha} and then failed. ${head(root)}, so whether the index is in step for ${REL} is not known. To look, in ${root} run: ${look}`;
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha, paths: [REL], note: failedAfter(FAILED), index: { unknown: [REL], reason, look } }]);
        expect(report.lines.at(-1)).toBe(`Git: ${reason}`);
      });

      it("another writer commits after the reply: the printed command puts the index in step with HEAD as it is then, and stages nothing of the older commit", async () => {
        const { root } = await makeProjectRepo();
        installHook(root, "pre-commit", NO_LOCK);
        const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
        newer(root);
        runPrinted(root, report.lines);
        expect([staged(root), git(root, "show", `:${REL}`)]).toEqual([[], "newer\n"]);
      });
    });
  });

  describe("git makes the commit and fails after it, and the branch may not hold it", () => {
    it.each<readonly [string, boolean, (sha: string) => string, string]>([
      ["another writer moved the branch back", true, (sha) => `git's record names commit ${sha} for this call, and the branch does not hold it`, "the branch does not hold a commit of this call"],
      ["git cannot say whether it does", false, (sha) => `git's record names commit ${sha} for this call, and whether the branch holds it could not be read (fatal: no)`, "whether the branch holds this call's commit is not known"],
    ])("%s: not verified, and the mark is told with the command for it", async (_, moved, why, known) => {
      const { root } = await makeProjectRepo();
      const parent = headSha(root);
      installHook(root, "pre-commit", NO_LOCK);
      if (moved) stubs.meanwhile = [{ command: COMMIT, after: () => void git(root, "update-ref", "refs/heads/main", parent) }];
      else stubs.list = [{ command: "merge-base", code: 128, stderr: "fatal: no\n" }];
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      const reason = why(ownRecord(root)[0]!.split(" ")[0]!);
      const index = besideMark(root, known, `git restore --staged -- ${REL}`);
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason, paths: [REL], index }]);
      runPrinted(root, report.lines);
      expect(porcelain(root, REL)).toEqual(moved ? [`?? ${REL}`] : []);
    });
  });
});

describe("the branch's record cannot be used", () => {
  const NO_RECORD: GitStub = { command: RECORD_AFTER, code: 128, stderr: "fatal: no\n" };
  /** One entry, and it is another writer's: the one from before the command is not among those that were read. */
  const foreign = (real: string) => `${real.split("\0")[0]!.replace(/commit \(storybloq [0-9a-f]+\)/, "commit")}\0`;
  /** The same commits, from another time: no entry is the one from before the command. */
  const otherTime = (real: string) => real.replace(/@\{\d+/g, "@{1");
  /** Entries that do not say when they were written: none of them can be found again by its record. */
  const noPlace = (real: string) => real.replace(/\x1f[^\x1f]*\x1f/g, "\x1f\x1f");
  const byNumber = (real: string) => real.replace(/@\{[^}]*\}/g, "@{0}");

  it.each<readonly [string, Omit<GitStub, "command">]>([
    ["fails", { code: 128, stderr: "fatal: no\n" }],
    ["times out", { hang: "until asked" }],
    ["is cut in a record", { stdout: (real) => real.slice(0, -20) }],
    ["is empty", {}],
    ["has only an entry of somebody else", { stdout: foreign }],
    ["names no place for its entries", { stdout: noPlace }],
    ["names its entries by number", { stdout: byNumber }],
  ])("git reported the commit, and the read of the record %s: HEAD holds exactly what was written, so committed, and the note says where that is from", async (_, stub) => {
    const { root } = await makeProjectRepo();
    stubs.list = [{ command: RECORD_AFTER, ...stub }];
    if (stub.hang) shortLimits(2000, RECORD_AFTER);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const sha = headSha(root);
    expect(git(root, "show", `HEAD:${REL}`)).toBe("one\n");
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha, paths: [REL], note: FALLBACK }]);
    expect(report.lines).toEqual([`Git: ${REL} committed`, `Git: committed ${sha}`, `Git: ${FALLBACK}`]);
  });

  it.each<readonly [string, (root: string) => void, string]>([
    ["holds other content", (root) => installHook(root, "pre-commit", `echo hook > ${REL}\ngit add ${REL}`), `the commit holds other content than this call recorded at ${REL}`],
    ["follows on another writer's commit", (root) => { stubs.meanwhile = [{ command: COMMIT, before: () => void commitTheirs(root, OTHER, "theirs\n") }]; }, "its first parent is not the commit that was there before"],
    ["is another writer's commit", (root) => { stubs.meanwhile = [{ command: COMMIT, after: () => void commitTheirs(root, OTHER, "theirs\n") }]; }, `its first parent is not the commit that was there before, commit <sha> changed ${OTHER}`],
  ])("git reported the commit, and HEAD %s: not verified, and no commit is called this call's", async (_, step, why) => {
    const { root } = await makeProjectRepo();
    step(root);
    stubs.list = [NO_RECORD];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const reason = `git reported a commit, and it was not seen: the branch's record could not be used, and HEAD, now ${headSha(root)}, is not seen to be it (${why.replace("<sha>", headSha(root))})`;
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason, paths: [REL] }]);
  });

  it.each<readonly [string, GitStub, (sha: string) => string]>([
    ["HEAD cannot be read either", { command: AGAIN, code: 128, stderr: "fatal: bad object HEAD\n", skip: 1 }, () => "HEAD could not be read (fatal: bad object HEAD)"],
    ["what HEAD holds cannot be read", { command: "diff-tree", code: 128, stderr: "fatal: no\n" }, (sha) => `what commit ${sha} holds could not be read (fatal: no)`],
  ])("git reported the commit, and %s: not verified, never skipped, and nothing is written", async (_, stub, why) => {
    const { root } = await makeProjectRepo();
    stubs.list = [NO_RECORD, stub];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const reason = `git reported a commit, and it was not seen: the branch's record could not be used, and ${why(headSha(root))}`;
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason, paths: [REL] }]);
    expect(verbs()).toEqual(["add", "commit"]);
  });

  it.each([false, true])("the read of the record before the commit fails (git refuses, and another writer moved the branch: %s): a commit is known by its label, what hooks did is not known, and the absence of a label proves nothing", async (refused) => {
    const { root } = await makeProjectRepo();
    if (refused) installHook(root, "pre-commit", `(${theirCommit("theirs.txt")})\n${REFUSE}`);
    stubs.list = [{ command: "reflog show -n 1 ", code: 128, stderr: "fatal: no\n" }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    if (refused) expect(report.gitCommit![0]!.outcome).toBe("verification_failed");
    else expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL], note: HOOKS_UNKNOWN }]);
  });

  it("a branch without an entry before the call, and as many as are read after it: its start was not seen, so nothing is called skipped", async () => {
    const { root } = await makeProjectRepo({ commit: false });
    installHook(root, "pre-commit", `(${theirCommit("theirs.txt", true)})\n${REFUSE}`);
    stubs.list = [{ command: RECORD_AFTER, stdout: (real) => foreign(real).repeat(512) }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const reason = `whether git made a commit is not known: git commit failed (no), the branch's record could not be used, and HEAD is now ${headSha(root)}`;
    expect(report.gitCommit![0]).toMatchObject({ outcome: "verification_failed", reason });
  });

  it("git refused, and HEAD is where it was: skipped, and the mark is taken back", async () => {
    const { root } = await makeProjectRepo();
    const before = indexEntries(root);
    installHook(root, "pre-commit", REFUSE);
    stubs.list = [NO_RECORD];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(report.lines).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: no)", CLEAN]);
    expect(indexEntries(root)).toEqual(before);
  });

  onEveryGit(() => {
    const unclear = (root: string, failed: string) =>
      `whether git made a commit is not known: git commit failed (${failed}), the branch's record could not be used, and HEAD is now ${headSha(root)}`;
    const index = (root: string) => besideMark(root, "whether git made a commit is not known", `git restore --staged -- ${REL}`);

    it("another writer marked the file right before this call did, git refused, and they moved the branch: a mark is named, and nobody is said to have set it", async () => {
      const { root } = await makeProjectRepo();
      installHook(root, "pre-commit", `(${theirCommit("theirs.txt")})\n${REFUSE}`);
      stubs.meanwhile = [{ command: "add -N", before: () => void git(root, "add", "-N", REL) }];
      stubs.list = [NO_RECORD];
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason: unclear(root, "no"), paths: [REL], index: index(root) }]);
      expect(report.lines.join("\n")).not.toContain("this call's mark");
    });

    it.each<readonly [string, (real: string) => string]>([
      ["names no place for the entries", noPlace],
      ["names the entries by number", byNumber],
    ])("git refused, another writer moved the branch, and git %s in both reads: none can be found again by that, so it is not called skipped", async (_, stdout) => {
      const { root } = await makeProjectRepo();
      installHook(root, "pre-commit", `(${theirCommit("theirs.txt")})\n${REFUSE}`);
      stubs.list = [{ command: "reflog show -n 1 ", stdout }, { command: RECORD_AFTER, stdout }];
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason: unclear(root, "no"), paths: [REL], index: index(root) }]);
    });

    it.each<readonly [string, GitStub]>([
      ["it cannot be read", NO_RECORD],
      ["the entry from before is not in it", { command: RECORD_AFTER, stdout: foreign }],
      ["the entry from before is not in it, though another one names the same commit", { command: RECORD_AFTER, stdout: otherTime }],
    ])("git refused, and another writer moved the branch (%s): not called skipped, and the printed command leaves no entry for a file that HEAD does not hold", async (_, stub) => {
      const { root } = await makeProjectRepo();
      const before = indexEntries(root);
      installHook(root, "pre-commit", `(${theirCommit("theirs.txt")})\n${REFUSE}`);
      stubs.list = [stub];
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      const reason = unclear(root, "no");
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason, paths: [REL], index: index(root) }]);
      expect(report.lines).toEqual([`Git: ${REL} marked for adding`, `Git: commit verification failed (${reason})`, `Git: ${index(root).reason}`]);
      expect(verbs()).toEqual(["add", "commit"]);
      runPrinted(root, report.lines);
      expect(indexEntries(root)).toEqual(before);
      expect(porcelain(root, REL)).toEqual([`?? ${REL}`]);
    });

    it("git refused, and a hook deleted the branch: the printed command works without a commit, and takes the mark away", async () => {
      const { root } = await makeProjectRepo();
      installHook(root, "pre-commit", `git update-ref -d refs/heads/main\n${REFUSE}`);
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      const reason = "whether git made a commit is not known: git commit failed (no), the branch's record could not be used, and HEAD is now gone";
      const beside = besideMark(root, "whether git made a commit is not known", `git rm --cached -q -- ${REL}`);
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason, paths: [REL], index: beside }]);
      runPrinted(root, report.lines);
      expect(porcelain(root, REL)).toEqual([`?? ${REL}`]);
    });

    it("git made the commit and failed after it: the printed command puts HEAD's entry into the index, and nothing is staged", async () => {
      const { root } = await makeProjectRepo();
      installHook(root, "pre-commit", NO_LOCK);
      stubs.list = [NO_RECORD];
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      expect(git(root, "show", `HEAD:${REL}`)).toBe("one\n");
      const reason = unclear(root, FAILED);
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason, paths: [REL], index: index(root) }]);
      expect(report.lines).toEqual([`Git: ${REL} staged deletion, marked for adding`, `Git: commit verification failed (${reason})`, `Git: ${index(root).reason}`]);
      runPrinted(root, report.lines);
      expect(entry(root, REL)).toBe(`100644 ${blob(root, "one\n")} 0\t${REL}\n`);
      expect(porcelain(root, REL)).toEqual([]);
    });
  });

  describe("another writer takes HEAD elsewhere while a hook of the commit runs", () => {
    /** Two commands that git lets through although our commit holds the index locked, and the branch that HEAD names after each. */
    const LEAVES = [["git switch -c", "git switch -q -c new", "refs/heads/new"], ["git switch --detach", "git switch -q --detach", ""]] as const;
    /** A pre-commit hook in which another writer runs a command, without what git gives its hooks, and then these lines. */
    const switchesThen = (root: string, command: string, ...lines: string[]) =>
      installHook(root, "pre-commit", [`env -u GIT_INDEX_FILE -u GIT_REFLOG_ACTION ${command} || exit 9`, ...lines].join("\n"));
    const headNames = (root: string) => git(root, "rev-parse", "--symbolic-full-name", "HEAD").trim().replace(/^HEAD$/, "");
    const unclear = (sha: string) => `whether git made a commit is not known: git commit failed (${FAILED}), the branch's record could not be used, and HEAD is now ${sha}`;

    onEveryGit(() => {
      it.each(LEAVES)("%s, and git reports the commit: committed, for HEAD holds exactly what was written, and the note says where that is from", async (_, command, ref) => {
        const { root } = await makeProjectRepo();
        const main = headSha(root);
        switchesThen(root, command);
        const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
        const sha = headSha(root);
        expect([headNames(root), git(root, "rev-parse", "refs/heads/main", "HEAD~1").split("\n").filter(Boolean)]).toEqual([ref, [main, main]]);
        expect(git(root, "show", `HEAD:${REL}`)).toBe("one\n");
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha, paths: [REL], note: FALLBACK }]);
        expect(report.lines).toEqual([`Git: ${REL} committed`, `Git: committed ${sha}`, `Git: ${FALLBACK}`]);
      });

      it.each(LEAVES)("%s, and git makes the commit and fails after it: not called skipped, nothing is written, and after the printed command the next commit keeps the file", async (_, command, ref) => {
        const { root } = await makeProjectRepo();
        switchesThen(root, command, NO_LOCK);
        const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
        const index = besideMark(root, "whether git made a commit is not known", `git restore --staged -- ${REL}`);
        expect(headNames(root)).toBe(ref);
        expect(git(root, "show", `HEAD:${REL}`)).toBe("one\n");
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason: unclear(headSha(root)), paths: [REL], index }]);
        expect(verbs()).toEqual(["add", "commit"]);
        runPrinted(root, report.lines);
        installHook(root, "pre-commit", "exit 0");
        git(root, "commit", "-q", "--allow-empty", "-m", "the next one");
        expect(headFiles(root)).toEqual([]);
        expect(git(root, "show", `HEAD:${REL}`)).toBe("one\n");
      });

      it.each(LEAVES)("%s, and git refuses the commit: skipped, and the mark is taken back", async (_, command, ref) => {
        const { root } = await makeProjectRepo();
        const before = indexEntries(root);
        switchesThen(root, command, REFUSE);
        const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
        expect(headNames(root)).toBe(ref);
        expect(report.lines).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: no)", CLEAN]);
        expect(indexEntries(root)).toEqual(before);
      });

      it("which branch HEAD names cannot be read, and git made the commit there and failed after it: not called skipped, and nothing is written", async () => {
        const { root } = await makeProjectRepo();
        switchesThen(root, "git switch -q -c new", NO_LOCK);
        stubs.list = [{ command: "symbolic-ref", code: 128, stderr: "fatal: no\n", skip: 1 }];
        const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
        expect(report.gitCommit![0]).toMatchObject({ outcome: "verification_failed", reason: unclear(headSha(root)) });
        expect(verbs()).toEqual(["add", "commit"]);
      });
    });
  });

  it.each([
    ["there is none", false, "HEAD names no commit"],
    ["nobody can say whether there is one", true, "HEAD could not be read (fatal: bad object HEAD)"],
  ])("a branch that had no first commit, and %s now: the command is one that works there, or the look alone", async (_, unreadable, why) => {
    const { root } = await makeProjectRepo({ commit: false });
    stubs.list = [{ command: COMMIT }, NO_RECORD, ...(unreadable ? [{ command: AGAIN, code: 128, stderr: "fatal: bad object HEAD\n", skip: 1 }] : [])];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const reason = `git reported a commit, and it was not seen: the branch's record could not be used, and ${why}`;
    const index = besideMark(root, "whether git made a commit is not known", unreadable ? undefined : `git rm --cached -q -- ${REL}`);
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason, paths: [REL], index }]);
    expect(report.lines).toEqual([`Git: ${REL} marked for adding`, `Git: commit verification failed (${reason})`, `Git: ${index.reason}`]);
    if (unreadable) return;
    runPrinted(root, report.lines);
    expect(porcelain(root, REL)).toEqual([`?? ${REL}`]);
  });

  it("a repository that keeps no reflog: a commit is told with the note, and a refusal is a refusal", async () => {
    const { root } = await makeProjectRepo({ commit: false });
    git(root, "config", "core.logAllRefUpdates", "false");
    const committed = () => [{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL], note: FALLBACK }];
    expect((await writeAndCommit({ [join(root, REL)]: "one\n" })).gitCommit).toEqual(committed());
    installHook(root, "pre-commit", REFUSE);
    expect((await writeAndCommit({ [join(root, REL)]: "two\n" })).lines).toEqual([`Git: ${REL} modified`, "Git: commit skipped (commit failed: no)", CLEAN]);
    installHook(root, "pre-commit", "exit 0");
    expect((await writeAndCommit({ [join(root, REL)]: "two\n" })).gitCommit).toEqual(committed());
    expect(existsSync(join(root, ".git", "logs", "refs", "heads", "main"))).toBe(false);
  });

  it("the read of the record hangs for its whole limit: there is time left to ask HEAD", async () => {
    const { root } = await makeProjectRepo();
    const [now, later] = [Date.now.bind(Date), globalThis.setTimeout];
    let waited = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now() + waited);
    // The limit comes after 50 ms, and the clock then says that all of it went by.
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms = 0) =>
      ms > 2000 && stubs.log.at(-1)?.startsWith(RECORD_AFTER) ? later(() => { waited += ms; fn(); }, 50) : later(fn, ms)) as typeof setTimeout);
    stubs.list = [{ command: RECORD_AFTER, hang: "until asked" }];
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(waited).toBeGreaterThan(2000);
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL], note: FALLBACK }]);
  });

  it("the ten seconds for the reads that judge the commit and the index are over: no further one of them starts, and the reply claims nothing about the index", async () => {
    const { root } = await makeProjectRepo();
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + (stubs.log.some((command) => command.startsWith(RECORD_AFTER)) ? 10_000 : 0));
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const [sha, look] = [headSha(root), `git status --short -- ${REL}`];
    const [reason, unread] = [`what commit ${sha} holds could not be read (timed out)`, "the index could not be read (timed out)"];
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha, reason, paths: [REL], index: { unknown: [REL], reason: unread, look } }]);
    const from = stubs.log.findIndex((command) => command.startsWith(RECORD_AFTER));
    expect(stubs.log.slice(from + 1), "the report's own last look is not one of them, and has its own limit").toEqual([`${FIRST_LOOK} -- ${REL}`, `cat-file -e HEAD:${REL}`]);
    expect(report.lines).not.toContain(CLEAN);
  });
});

describe("what the commit holds", () => {
  const OTHER_CONTENT = `the commit holds other content than this call recorded at ${REL}`;

  it.each<readonly [string, string, string | null]>([
    ["rewrites the file, as a formatter does", `echo formatted > ${REL}\ngit add ${REL}`, null],
    // The blob of a link is its target as text, so the id is the one that was recorded.
    ["puts a link in its place", `git update-index --cacheinfo "120000,$(git hash-object ${REL}),${REL}"`, `${REL} is not a regular file there`],
  ])("a hook that runs before the commit %s: the reply says what the commit holds", async (_, hook, wrong) => {
    const { root } = await makeProjectRepo();
    commitFile(root, REL, "old\n");
    installHook(root, "pre-commit", hook);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const sha = headSha(root);
    if (wrong === null) {
      expect(git(root, "show", `HEAD:${REL}`)).toBe("formatted\n");
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha, paths: [REL], differs: [REL] }]);
      expect(report.lines.slice(1)).toEqual([`Git: committed ${sha}`, `Git: ${OTHER_CONTENT}`]);
    } else {
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha, reason: wrong, paths: [REL] }]);
      expect(report.lines.slice(1)).toEqual([`Git: commit verification failed (${wrong})`]);
    }
  });

  it.each<readonly [string, string | null, (abs: string) => void, string | null]>([
    ["is replaced", "ours\n", (abs) => writeFileSync(abs, "theirs\n"), null],
    ["is deleted", "ours\n", (abs) => rmSync(abs), `${REL} is deleted there`],
    ["becomes a link", "ours\n", (abs) => { rmSync(abs); symlinkSync("elsewhere", abs); }, `${REL} is not a regular file there`],
    ["that the call deleted is written again", null, (abs) => writeFileSync(abs, "theirs\n"), `${REL} is still there`],
  ])("a file %s right before the commit command: the commit holds it as it then is, and the reply says so", async (_, ours, theirs, wrong) => {
    const { root } = await makeProjectRepo();
    commitFile(root, REL, "old\n");
    const parent = headSha(root);
    stubs.meanwhile = [{ command: COMMIT, before: () => theirs(join(root, REL)) }];
    const report = await writeAndCommit({ [join(root, REL)]: ours });
    const sha = headSha(root);
    expect(git(root, "rev-parse", "HEAD~1").trim()).toBe(parent);
    expect(report.gitCommit).toEqual([wrong === null
      ? { repo: root, outcome: "committed", sha, paths: [REL], differs: [REL] }
      : { repo: root, outcome: "verification_failed", sha, reason: wrong, paths: [REL] }]);
  });

  it("git fails after a commit that lacks a required file: incomplete, and what there is to say about the commit and the index stays", async () => {
    const { root } = await makeProjectRepo();
    writeFileSync(join(root, ".gitignore"), "docs/\n");
    git(root, "add", ".gitignore");
    git(root, "commit", "-q", "-m", "ignore docs");
    mkdirSync(join(root, "docs"));
    installHook(root, "pre-commit", NO_LOCK);
    const { context } = await runWithBoardWriteContext("checkpoint evidence", true, async () => {
      writeFileSync(join(root, REL), "one\n");
      recordBoardTarget(join(root, REL), "write");
      writeFileSync(join(root, "docs", "proof.txt"), "proof\n");
      recordRequiredCommitTarget(join(root, "docs", "proof.txt"));
    });
    const report = await reportBoardWrite(context);
    const sha = headSha(root);
    const [note, missing] = [failedAfter(FAILED), "docs/proof.txt (ignored) not committed"];
    const { index, ...outcome } = report.gitCommit![0]!;
    expect(outcome).toEqual({ repo: root, outcome: "incomplete", sha, reason: missing, paths: [REL], note });
    expect(index).toMatchObject({ notInStep: [REL], fix: `git restore --staged -- ${REL}` });
    expect(report.lines.slice(2)).toEqual([`Git: committed ${sha}`, `Git: ${note}`, `Git: ${index!.reason}`, `Git: commit incomplete (${missing})`]);
  });

  it("a regular file where HEAD holds a link: committed", async () => {
    const { root } = await makeProjectRepo();
    symlinkSync("elsewhere", join(root, REL));
    git(root, "add", REL);
    git(root, "commit", "-q", "-m", "a link");
    rmSync(join(root, REL));
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL] }]);
    expect(git(root, "ls-tree", "HEAD", "--", REL)).toMatch(/^100644 blob /);
  });

  it("a limit: a file whose committed version holds carriage returns is named as other content where git converts line endings", async () => {
    const { root } = await makeProjectRepo();
    commitFile(root, REL, "old\r\n");
    git(root, "config", "core.autocrlf", "true");
    const report = await writeAndCommit({ [join(root, REL)]: "one\r\n" });
    expect(git(root, "show", `HEAD:${REL}`)).toBe("one\r\n");
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL], differs: [REL] }]);
  });

  it.each([
    ["and ends", "", false],
    ["and hangs", `\n${HANG}`, true],
  ])("a hook stages other content at the path after the commit %s: its entry stays, byte for byte", async (_, end, hangs) => {
    const { root } = await makeProjectRepo();
    installHook(root, "post-commit", `git update-index --cacheinfo "100644,$(echo hook | git hash-object -w --stdin),${REL}"\ngit ls-files -s -- ${REL} > .git/theirs${end}`);
    limitWhenHookHangs(root);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(entry(root, REL)).toBe(readFileSync(join(root, ".git", "theirs"), "utf-8"));
    expect(git(root, "show", `:${REL}`)).toBe("hook\n");
    const { outcome, index } = report.gitCommit![0]!;
    expect([outcome, index?.notInStep]).toEqual(["committed", hangs ? [REL] : undefined]);
    expect(report.lines).not.toContain(CLEAN);
    expect(verbs()).toEqual(["add", "commit"]);
  });
});

/** ISS-1561: what one commit must hold together is compared in that commit, also at a file that it does not change. */
describe("files that are only right together", () => {
  /** A write of files that are only right together, with the commit option. */
  async function writeTogether(root: string, files: Record<string, string | Buffer>) {
    const { context } = await runWithBoardWriteContext("checkpoint enable", true, async () => {
      for (const [rel, text] of Object.entries(files)) writeFileSync(join(root, rel), text);
      recordCommittedTogether(Object.keys(files).map((rel) => join(root, rel)));
    });
    return reportBoardWrite(context);
  }
  /** Right before the commit command, or before another one, another writer commits a change of the index at the other file. */
  const theirs = (root: string, change: readonly string[], command = COMMIT) => {
    stubs.meanwhile = [{
      command,
      before: () => {
        const env = { ...process.env, GIT_INDEX_FILE: join(root, ".git", "their-index") };
        const run = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf-8" }).trim();
        run("read-tree", "HEAD");
        run("update-index", ...change);
        run("update-ref", "refs/heads/main", run("commit-tree", "-p", "HEAD", "-m", "theirs", run("write-tree")));
      },
    }];
  };
  const [ONE, TWO, THEIRS] = ["one\n", "two\n", "theirs\n"];
  const OTHER_CONTENT = `the commit holds other content than this call recorded at ${OTHER}`;
  /** One of the two files is in HEAD as the call writes it, so the commit changes the first alone. */
  async function board() {
    const { root } = await makeProjectRepo();
    commitFile(root, REL, "old\n");
    commitFile(root, OTHER, TWO);
    return root;
  }

  onEveryGit(() => {
    it.each<readonly [string, (root: string) => string[], string]>([
      ["other content", (root) => ["--cacheinfo", `100644,${blob(root, THEIRS)},${OTHER}`], OTHER_CONTENT],
      ["its deletion", () => ["--force-remove", OTHER], `${OTHER} is missing there`],
      // The blob of a link is its target as text, so the id is the right one.
      ["a link in its place", (root) => ["--cacheinfo", `120000,${blob(root, TWO)},${OTHER}`], `${OTHER} is not a regular file there`],
    ])("another writer commits %s at the file that this commit does not change: the commit is there, and the reply says what it does not hold", async (_, change, wrong) => {
      const root = await board();
      theirs(root, change(root));
      const report = await writeTogether(root, { [REL]: ONE, [OTHER]: TWO });
      expect(git(root, "log", "-2", "--format=%s", "HEAD~1").split("\n")[0]).toBe("theirs");
      expect(headFiles(root)).toEqual([REL]);
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha: headSha(root), reason: wrong, paths: [REL] }]);
      expect(report.lines).toContain(`Git: commit verification failed (${wrong})`);
    });

    it("the same where the branch's record cannot be used and HEAD is asked", async () => {
      const root = await board();
      // After this call has seen that the file is as HEAD holds it, and before it reads which commit HEAD is.
      theirs(root, ["--cacheinfo", `100644,${blob(root, THEIRS)},${OTHER}`], "diff --cached --quiet");
      stubs.list = [{ command: RECORD_AFTER, code: 128, stderr: "fatal: no\n" }];
      const report = await writeTogether(root, { [REL]: ONE, [OTHER]: TWO });
      const why = `git reported a commit, and it was not seen: the branch's record could not be used, and HEAD, now ${headSha(root)}, is not seen to be it (${OTHER_CONTENT})`;
      expect(report.gitCommit).toMatchObject([{ repo: root, outcome: "verification_failed", reason: why, paths: [REL] }]);
    });

    it.each<readonly [string, Omit<GitStub, "command">, string]>([
      ["fails", { code: 128, stderr: "fatal: bad tree\n" }, "fatal: bad tree"],
      ["is cut", { stdout: (real) => real.slice(0, -1) }, "its answer is not whole"],
    ])("the look into the commit %s: not verified, with the commit's id", async (_, stub, detail) => {
      const root = await board();
      stubs.list = [{ command: "ls-tree", ...stub }];
      const report = await writeTogether(root, { [REL]: ONE, [OTHER]: TWO });
      const sha = headSha(root);
      expect(git(root, "show", `HEAD:${REL}`)).toBe(ONE);
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha, reason: `what commit ${sha} holds could not be read (${detail})`, paths: [REL] }]);
    });

    it("a hook commits other content at one file, and the look into the commit fails: the reply says both", async () => {
      const root = await board();
      installHook(root, "pre-commit", `git update-index --cacheinfo "100644,$(echo hook | git hash-object -w --stdin),${REL}"`);
      stubs.list = [{ command: "ls-tree", code: 128, stderr: "fatal: bad tree\n" }];
      const report = await writeTogether(root, { [REL]: ONE, [OTHER]: TWO });
      const sha = headSha(root);
      expect(git(root, "show", `HEAD:${REL}`)).toBe("hook\n");
      const reason = `the commit holds other content than this call recorded at ${REL}, and what commit ${sha} holds could not be read (fatal: bad tree)`;
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha, reason, paths: [REL] }]);
    });

    it("a file is changed on disk while the commit runs: the commit holds what was written, and the reply says so", async () => {
      const root = await board();
      installHook(root, "pre-commit", `echo later >> ${REL}\necho later >> ${OTHER}`);
      const report = await writeTogether(root, { [REL]: ONE, [OTHER]: TWO });
      expect([git(root, "show", `HEAD:${REL}`), git(root, "show", `HEAD:${OTHER}`)]).toEqual([ONE, TWO]);
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL] }]);
      expect(report.lines).toEqual(expect.arrayContaining([`Git: ${REL} modified`, `Git: ${OTHER} modified`]));
    });

    it.each<readonly [string, (root: string) => void, string]>([
      ["a hook amends the commit", (root) => installHook(root, "post-commit", "[ -e .git/ran ] && exit 0\necho ran > .git/ran\ngit commit -q --amend -m other"), "hooks of this repository moved the branch 1 more time during the commit"],
      ["the branch's record cannot be used", () => { stubs.list = [{ command: RECORD_AFTER, code: 128, stderr: "fatal: no\n" }]; }, FALLBACK],
    ])("git stores a file as it is, for HEAD's version of it holds carriage returns too, and %s: committed", async (_, change, note) => {
      const { root } = await makeProjectRepo();
      commitFile(root, OTHER, "a\r\n");
      git(root, "config", "core.autocrlf", "true");
      change(root);
      const report = await writeTogether(root, { [REL]: ONE, [OTHER]: "a\r\nb\r\n" });
      expect(git(root, "show", `HEAD:${OTHER}`)).toBe("a\r\nb\r\n");
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL, OTHER], note }]);
    });

    it("one was staged by another hand and is on disk as HEAD holds it: the other is committed, and their entry stays", async () => {
      const root = await board();
      stage(root, OTHER, THEIRS);
      const before = entry(root, OTHER);
      const report = await writeTogether(root, { [REL]: ONE, [OTHER]: TWO });
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL] }]);
      expect(headFiles(root)).toEqual([REL]);
      expect(entry(root, OTHER)).toBe(before);
    });

    it("the same, and that hand commits it while this commit is made: the reply says what the commit does not hold", async () => {
      const root = await board();
      stage(root, OTHER, THEIRS);
      theirs(root, ["--cacheinfo", `100644,${blob(root, THEIRS)},${OTHER}`]);
      const report = await writeTogether(root, { [REL]: ONE, [OTHER]: TWO });
      expect(git(root, "show", `HEAD:${OTHER}`)).toBe(THEIRS);
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha: headSha(root), reason: OTHER_CONTENT, paths: [REL] }]);
    });

    it("one was staged by another hand, and what HEAD holds of it cannot be read: skipped, and nothing is written", async () => {
      const root = await board();
      stage(root, OTHER, THEIRS);
      // The entries and not the bytes: `git diff` itself brings the time stamps in the index up to date for a file that is on disk as HEAD holds it.
      const before = [headSha(root), git(root, "ls-files", "-s")];
      stubs.list = [{ command: `rev-parse --verify -q HEAD:${OTHER}`, code: 128, stderr: "fatal: no\n" }];
      const report = await writeTogether(root, { [REL]: ONE, [OTHER]: TWO });
      expect([headSha(root), git(root, "ls-files", "-s")]).toEqual(before);
      expect(verbs()).toEqual([]);
      expect(report.gitCommit![0]).toMatchObject({ outcome: "skipped", paths: [REL] });
      expect(report.gitCommit![0]!.reason).toContain(`${OTHER} could not be compared with HEAD (fatal: no)`);
    });

    it.each([[REL, 2], [OTHER, 4]] as const)("another writer replaces %s between the two hashes of what the commit is to hold: it holds theirs, and is not called right", async (rel, nth) => {
      const { root } = await makeProjectRepo();
      const hashes = () => stubs.log.filter((command) => command.startsWith("hash-object"));
      let when: string[] = [];
      stubs.meanwhile = [{ command: "hash-object", before: () => { if (hashes().length === nth) { when = hashes().slice(-2); writeFileSync(join(root, rel), THEIRS); } } }];
      const report = await writeTogether(root, { [REL]: ONE, [OTHER]: TWO });
      expect(when, "the hash before it, and the one it came before").toEqual([`hash-object --path ${rel} --stdin`, "hash-object --no-filters --stdin"]);
      expect(git(root, "show", `HEAD:${rel}`)).toBe(THEIRS);
      const reason = `the commit holds other content than this call recorded at ${rel}`;
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha: headSha(root), reason, paths: [REL, OTHER] }]);
      expect(report.lines).toContain(`Git: commit verification failed (${reason})`);
    });

    it.each<readonly [string, Buffer]>([
      ["is empty", Buffer.alloc(0)],
      ["holds bytes that are no text", Buffer.from([0xe4, 0x00, 0xff, 0x0a])],
    ])("one %s: committed as it is", async (_, bytes) => {
      const { root } = await makeProjectRepo();
      const report = await writeTogether(root, { [REL]: ONE, [OTHER]: bytes });
      expect(execFileSync("git", ["cat-file", "blob", `HEAD:${OTHER}`], { cwd: root }).equals(bytes)).toBe(true);
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL, OTHER] }]);
    });

    it.skipIf(process.getuid?.() === 0)("one cannot be read right before what the commit is to hold is recorded: no commit starts", async () => {
      const root = await board();
      const before = headSha(root);
      stubs.meanwhile = [{ command: "reflog show -n 1 ", before: () => chmodSync(join(root, OTHER), 0o000) }];
      const report = await writeTogether(root, { [REL]: ONE, [OTHER]: THEIRS });
      expect([headSha(root), verbs(), staged(root)]).toEqual([before, [], []]);
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: expect.stringMatching(/^what is to be committed could not be recorded \(.*ISS-002\.json/), paths: [REL, OTHER] }]);
    });

    it("a second record of the files, without git's filters, fails: no commit starts, and the marks are taken back", async () => {
      const { root } = await makeProjectRepo();
      stubs.list = [{ command: "hash-object --no-filters", code: 128, stderr: "fatal: no\n" }];
      const report = await writeTogether(root, { [REL]: ONE, [OTHER]: TWO });
      expect(report.gitCommit).toEqual(skipped(root, "what is to be committed could not be recorded (fatal: no)", [REL, OTHER]));
      expect(marked(root)).toEqual([]);
      expect(verbs()).toEqual(["add", "apply"]);
    });

    it("the first commit of a repository holds them both", async () => {
      const { root } = await makeProjectRepo({ commit: false });
      const report = await writeTogether(root, { [REL]: ONE, [OTHER]: TWO });
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha: headSha(root), paths: [REL, OTHER] }]);
      expect(headFiles(root)).toEqual([REL, OTHER]);
    });
  });
});
