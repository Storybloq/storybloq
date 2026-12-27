/**
 * ISS-1560: a board commit that did not happen leaves the index as it was, so
 * the next write with the commit option does not meet a leftover of this one.
 * No content is staged for the commit: a file that git does not know yet gets
 * a mark (`git add -N`), and the mark is taken back when git refuses or the
 * commit times out. When git made the commit and failed after it, nothing is
 * taken back and the reply has the command that puts the index in step. Real
 * hooks in real repositories; the rest is in board-commit-only.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  captureTools, cleanupTempDirs, git, gitLines, headFiles, headSha, indexEntries, installHook, isolateGit, makeProjectRepo, porcelain, tempDir,
} from "../mcp/board-git-fixtures.js";
import { CLEAN, commitFile, HANG, limitWhenHookHangs, marked, REFUSE, runs, staged, theirCommit, writeAndCommit } from "../helpers/board-commit.js";
import { onEveryGit } from "../helpers/git-versions.js";

let restoreGit: () => void;
beforeEach(() => {
  restoreGit = isolateGit();
  // These rows pin what git says, so git says it in one language.
  vi.stubEnv("LC_ALL", "C");
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); restoreGit(); cleanupTempDirs(); });

const REL = ".story/issues/ISS-001.json";
const OTHER = ".story/issues/ISS-002.json";
/** A name that reads as a pattern, and one that the pattern matches. */
const GLOB = ".story/issues/a*.json";
const MATCHED = ".story/issues/ab.json";
const removeHook = (root: string) => rmSync(join(root, ".git", "hooks", "pre-commit"));

describe("the index after a board commit that did not happen (ISS-1560)", () => {
  it("the next write with the commit option commits, and the commit holds both writes", async () => {
    const { root } = await makeProjectRepo();
    installHook(root, "pre-commit", REFUSE);
    const tools = captureTools(root);
    const first = await tools.call("storybloq_issue_create", { title: "First title", severity: "low", impact: "none", commit: true });
    expect(gitLines(first.text)).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: no)", CLEAN]);

    removeHook(root);
    const second = await tools.call("storybloq_issue_update", { id: "ISS-001", severity: "high", commit: true });
    expect(gitLines(second.text)).toEqual([`Git: ${REL} committed`, `Git: committed ${headSha(root)}`]);
    expect(JSON.parse(git(root, "show", `HEAD:${REL}`))).toMatchObject({ title: "First title", severity: "high" });
  });

  it("a tracked file goes back to HEAD's entry in the index, and keeps what was written on disk", async () => {
    const { root } = await makeProjectRepo();
    commitFile(root, REL, "old\n");
    installHook(root, "pre-commit", REFUSE);
    const report = await writeAndCommit({ [join(root, REL)]: "new\n" });
    expect(staged(root)).toEqual([]);
    expect(git(root, "show", `:${REL}`)).toBe("old\n");
    expect(readFileSync(join(root, REL), "utf-8")).toBe("new\n");
    expect(report.git).toEqual([{ path: REL, state: "modified" }]);
    expect(report.gitCommit![0]).toEqual({ repo: root, outcome: "skipped", reason: "commit failed: no", paths: [REL] });
  });

  it("a new file is untracked again, not deleted; a deleted file is back in the index and still gone from disk", async () => {
    const { root } = await makeProjectRepo();
    commitFile(root, OTHER, "two\n");
    installHook(root, "pre-commit", REFUSE);
    await writeAndCommit({ [join(root, REL)]: "one\n", [join(root, OTHER)]: null });
    expect(porcelain(root, REL, OTHER)).toEqual([` D ${OTHER}`, `?? ${REL}`]);
    expect(readFileSync(join(root, REL), "utf-8")).toBe("one\n");
    expect(existsSync(join(root, OTHER))).toBe(false);
  });

  it("what another hand staged in other files stays staged, byte for byte", async () => {
    const { root } = await makeProjectRepo();
    writeFileSync(join(root, "theirs.txt"), "staged\n");
    git(root, "add", "theirs.txt");
    writeFileSync(join(root, "theirs.txt"), "staged, then edited\n");
    const entry = git(root, "ls-files", "-s", "theirs.txt");
    installHook(root, "pre-commit", REFUSE);
    await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(staged(root)).toEqual(["theirs.txt"]);
    expect(git(root, "ls-files", "-s", "theirs.txt")).toBe(entry);
    expect(readFileSync(join(root, "theirs.txt"), "utf-8")).toBe("staged, then edited\n");
  });

  it("a name with glob characters unstages itself and nothing it would match", async () => {
    const { root } = await makeProjectRepo();
    writeFileSync(join(root, MATCHED), "theirs\n");
    git(root, "add", MATCHED);
    installHook(root, "pre-commit", REFUSE);
    const report = await writeAndCommit({ [join(root, GLOB)]: "ours\n" });
    expect(report.lines).toEqual([`Git: ${GLOB} untracked`, "Git: commit skipped (commit failed: no)", CLEAN]);
    expect(staged(root)).toEqual([MATCHED]);
  });

  it("a repository without a first commit: the new file is untracked again", async () => {
    const { root } = await makeProjectRepo({ commit: false });
    writeFileSync(join(root, "theirs.txt"), "staged\n");
    git(root, "add", "theirs.txt");
    installHook(root, "pre-commit", REFUSE);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(report.lines).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: no)", CLEAN]);
    expect(staged(root)).toEqual(["theirs.txt"]);
    expect(readFileSync(join(root, REL), "utf-8")).toBe("one\n");
  });

  it("two repositories: the one that refused is clean, the one that did not has its commit", async () => {
    const { root } = await makeProjectRepo();
    const other = tempDir("board-unstage-");
    git(other, "init", "-q", "-b", "main");
    writeFileSync(join(other, "seed"), "x");
    git(other, "add", "seed");
    git(other, "commit", "-q", "-m", "seed");
    mkdirSync(join(other, ".story"), { recursive: true });
    installHook(root, "pre-commit", REFUSE);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n", [join(other, ".story", "N-001.json")]: "note\n" });
    expect(report.gitCommit!.map((c) => c.outcome)).toEqual(["skipped", "committed"]);
    expect(staged(root)).toEqual([]);
    expect(staged(other)).toEqual([]);
    expect(headFiles(other)).toEqual([".story/N-001.json"]);
  });

  it("a hook that stages files itself before it refuses leaves nothing staged either", async () => {
    const { root } = await makeProjectRepo();
    installHook(root, "pre-commit", `echo made > made.txt\ngit add made.txt\ngit ls-files --cached made.txt > .git/hook-staged\n${REFUSE}`);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(readFileSync(join(root, ".git", "hook-staged"), "utf-8"), "the hook saw its own file staged").toBe("made.txt\n");
    expect(readFileSync(join(root, "made.txt"), "utf-8")).toBe("made\n");
    expect(staged(root)).toEqual([]);
    expect(report.lines).toContain(CLEAN);
  });

  /** A write whose commit is refused while the index can no longer be written, so what it staged stays. */
  async function refusedAndStuck(root: string, abs: string) {
    const probe = "if (echo > .git/probe) 2>/dev/null; then echo written > probe; else echo refused > probe; fi";
    installHook(root, "pre-commit", `chmod a-w .git\n${probe}\n${REFUSE}`);
    try {
      const report = await writeAndCommit({ [abs]: "one\n" });
      expect(readFileSync(join(root, "probe"), "utf-8"), "a folder without write permission does not stop this user (root?), so this row proves nothing").toBe("refused\n");
      return report;
    } finally {
      chmodSync(join(root, ".git"), 0o755);
      // Git could not remove its own lock while the folder was read-only.
      rmSync(join(root, ".git", "index.lock"), { force: true });
    }
  }

  it("the mark cannot be taken back: the reply names the file, the reason and the command, and that command works", async () => {
    const { root } = await makeProjectRepo();
    const rel = ".story/issues/it's one.json";
    const report = await refusedAndStuck(root, join(root, rel));
    expect(marked(root)).toEqual([rel]);
    expect(staged(root)).toEqual([]);
    const { outcome, index } = report.gitCommit![0]!;
    expect(outcome).toBe("skipped");
    const word = `'.story/issues/it'\\''s one.json'`;
    expect(index).toEqual({
      marks: [rel], reason: expect.stringMatching(/^taking the mark back failed \(.*index\.lock/), fix: `git restore --staged -- ${word}`, look: `git status --short -- ${word}`,
    });
    // What the hook printed comes after it.
    expect(report.lines[2]).toBe(
      `Git: still marked for adding (git add -N, no content staged): ${rel}; ${index!.reason}. While a mark is there, git stash fails and git commit -a takes the file. Look first, in ${root}: ${index!.look}. Then: ${index!.fix}`);
    expect(report.lines).not.toContain(CLEAN);
    execSync(index!.fix!, { cwd: root });
    expect(porcelain(root, rel)).toEqual([`?? "${rel}"`]);
    expect(readFileSync(join(root, rel), "utf-8")).toBe("one\n");
  });

  it.each([true, false])("that command, for a name that reads as a pattern, takes back that file and no other (a first commit: %s)", async (commit) => {
    const { root } = await makeProjectRepo({ commit });
    writeFileSync(join(root, MATCHED), "theirs\n");
    git(root, "add", MATCHED);
    const theirs = git(root, "ls-files", "-s", "--", MATCHED);
    const report = await refusedAndStuck(root, join(root, GLOB));
    expect([marked(root), staged(root)]).toEqual([[GLOB], [MATCHED]]);
    const { fix } = report.gitCommit![0]!.index!;
    // `git restore` needs a first commit.
    expect(fix).toBe(`git --literal-pathspecs ${commit ? "restore --staged" : "rm --cached -q"} -- '${GLOB}'`);
    execSync(fix!, { cwd: root });
    expect([marked(root), staged(root)]).toEqual([[], [MATCHED]]);
    expect(git(root, "ls-files", "-s", "--", MATCHED), "their entry, byte for byte").toBe(theirs);
    expect(git(root, "status", "--porcelain=v1", "-z", "-uall").split("\0")).toContain(`?? ${GLOB}`);
    expect([GLOB, MATCHED].map((rel) => readFileSync(join(root, rel), "utf-8"))).toEqual(["one\n", "theirs\n"]);
  });

  it("a commit that times out: git lets go of its lock, nothing is staged, and the next write commits", async () => {
    const { root } = await makeProjectRepo();
    installHook(root, "pre-commit", HANG);
    limitWhenHookHangs(root);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    vi.restoreAllMocks();
    expect(runs(root)).toBe(1);
    expect(report.lines).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: timed out)", CLEAN]);
    expect(existsSync(join(root, ".git", "index.lock"))).toBe(false);
    expect(staged(root)).toEqual([]);
    removeHook(root);
    expect((await writeAndCommit({ [join(root, REL)]: "two\n" })).gitCommit![0]!.outcome).toBe("committed");
  });

  it("git does not let go of its lock after the timeout: the reply says so, the lock is not removed, and the command works after it", async () => {
    const { root } = await makeProjectRepo();
    // A stopped process cannot act on the request to end, so it is killed and its lock stays.
    installHook(root, "pre-commit", `kill -STOP $PPID\n${HANG}`);
    limitWhenHookHangs(root);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const lock = join(root, ".git", "index.lock");
    const { index, ...outcome } = report.gitCommit![0]!;
    expect(outcome).toEqual({ repo: root, outcome: "skipped", reason: "commit failed: timed out", paths: [REL] });
    expect(index).toEqual({
      marks: [REL], reason: expect.stringMatching(/^taking the mark back failed \(.*index\.lock/), fix: `git restore --staged -- ${REL}`, look: `git status --short -- ${REL}`, lock,
    });
    expect(report.lines).toEqual([
      `Git: ${REL} marked for adding`, "Git: commit skipped (commit failed: timed out)",
      expect.stringContaining(`Git: still marked for adding (git add -N, no content staged): ${REL}; `),
      `Git: an index lock is there: ${lock}. Git commands that write the index fail until it is gone. Before you remove it, make sure that no git process still runs in ${root} and that it is not another writer's`,
    ]);
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(root, REL), "utf-8")).toBe("one\n");
    rmSync(lock);
    expect([marked(root), staged(root)]).toEqual([[REL], []]);
    execSync(index!.fix!, { cwd: root });
    expect(porcelain(root, REL)).toEqual([`?? ${REL}`]);
  });

  it.each([true, false])("a hook that hangs after the commit: the reply says committed, and HEAD and the index hold the file (a first commit: %s)", async (commit) => {
    const { root } = await makeProjectRepo({ commit });
    installHook(root, "post-commit", HANG);
    limitWhenHookHangs(root);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(runs(root)).toBe(1);
    expect(git(root, "show", `HEAD:${REL}`)).toBe("one\n");
    expect(headFiles(root)).toEqual([REL]);
    expect(staged(root)).toEqual([]);
    expect(porcelain(root, REL)).toEqual([]);
    const sha = headSha(root);
    const note = "the commit is there, but the git command failed (timed out); a hook that runs after a commit may not have run to its end";
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha, paths: [REL], note }]);
    expect(report.lines).toEqual([`Git: ${REL} committed`, `Git: committed ${sha}`, `Git: ${note}`, CLEAN]);
  });

  onEveryGit(() => {
    describe("git makes the commit and then exits with an error: the reply never says that it was skipped, and has the command that puts the index in step", () => {
      /** Without its lock git cannot write the index back, which it does after the commit. */
      const NO_LOCK = "rm .git/index.lock";
      const FAILED = "fatal: repository has been updated, but unable to write";

      /** The notice, word for word: what is known, the look first, and one command. */
      const outOfStep = (root: string, sha: string) => ({
        notInStep: [REL], look: `git status --short -- ${REL}`, fix: `git restore --staged -- ${REL}`,
        reason: `git made commit ${sha} and then failed. Its index does not match that commit for one or more of ${REL}: it may still hold the state from before the commit, and a plain git commit would then undo the commit for them. `
          + `Look first, in ${root}: git status --short -- ${REL}. If nothing was staged there on purpose, this puts the entries in step with HEAD: git restore --staged -- ${REL}`,
      });

      it.each([
        ["the hook changes nothing", NO_LOCK, "one\n"],
        ["the hook rewrites the file", `${NO_LOCK}\necho two > ${REL}\ngit add ${REL}`, "two\n"],
      ])("committed, when %s", async (_, hook, content) => {
        const { root } = await makeProjectRepo();
        installHook(root, "pre-commit", hook);
        const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
        expect(git(root, "show", `HEAD:${REL}`)).toBe(content);
        const sha = headSha(root);
        const note = `the commit is there, but the git command failed (${FAILED}); a hook that runs after a commit may not have run to its end`;
        const index = outOfStep(root, sha);
        const rewritten = content !== "one\n";
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha, paths: [REL], note, ...(rewritten ? { differs: [REL] } : {}), index }]);
        expect(report.lines).toEqual([
          `Git: ${REL} staged deletion, marked for adding`, `Git: committed ${sha}`, `Git: ${note}`,
          ...(rewritten ? [`Git: the commit holds other content than this call recorded at ${REL}`] : []),
          `Git: ${index.reason}`,
        ]);
        execSync(index.fix, { cwd: root });
        expect(porcelain(root, REL)).toEqual([]);
        expect(git(root, "show", `HEAD:${REL}`)).toBe(content);
      });

      it("not verified, when the hook put another file into the commit", async () => {
        const { root } = await makeProjectRepo();
        installHook(root, "pre-commit", `${NO_LOCK}\necho made > made.txt\ngit add made.txt`);
        const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
        expect(headFiles(root)).toEqual([REL, "made.txt"]);
        const reason = `commit ${headSha(root)} changed ${REL}, made.txt`;
        const index = outOfStep(root, headSha(root));
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha: headSha(root), reason, paths: [REL], index }]);
        expect(report.lines).toEqual([`Git: ${REL} staged deletion, marked for adding`, `Git: commit verification failed (${reason})`, `Git: ${index.reason}`]);
      });
    });

    /** What the reply has when another writer committed the file and the index holds no entry for it. */
    const deletion = (root: string) => {
      const [look, fix] = [`git status --short -- ${REL}`, `git restore --staged -- ${REL}`];
      const reason = `HEAD is now ${headSha(root)} and holds ${REL}. The index holds no content there, so a plain git commit would delete what HEAD holds. Look first, in ${root}: ${look}. Then: ${fix}`;
      return { notInStep: [REL], reason, fix, look };
    };
    /** A plain commit would delete what they committed; after the command of the reply it does not. */
    function expectKept(root: string, fix: string): void {
      expect(git(root, "diff", "--cached", "--name-status").trim()).toBe(`D\t${REL}`);
      execSync(fix, { cwd: root });
      removeHook(root);
      git(root, "commit", "-q", "--allow-empty", "-m", "the next one");
      expect(git(root, "show", `HEAD:${REL}`)).toBe("theirs\n");
    }

    it.each([true, false])("another writer commits the same file while our hook runs: git gives up, the index is as it was, and their commit is not called ours (a first commit: %s)", async (commit) => {
      const { root } = await makeProjectRepo({ commit });
      const before = indexEntries(root);
      installHook(root, "pre-commit", theirCommit(REL, !commit));
      const report = await writeAndCommit({ [join(root, REL)]: "ours\n" });
      expect(git(root, "show", `HEAD:${REL}`)).toBe("theirs\n");
      expect(indexEntries(root)).toEqual(before);
      expect(readFileSync(join(root, REL), "utf-8")).toBe("ours\n");
      const index = deletion(root);
      expect(report.gitCommit![0]!.index).toEqual(index);
      expect(report.lines).toEqual([`Git: ${REL} staged deletion, untracked`, expect.stringMatching(/^Git: commit skipped \(commit failed: fatal: cannot lock ref 'HEAD': /), `Git: ${index.reason}`]);
      expectKept(root, index.fix);
    });

    it("our hook refuses after another writer committed the same text: a refusal, and not our commit", async () => {
      const { root } = await makeProjectRepo();
      const before = indexEntries(root);
      installHook(root, "pre-commit", `(${theirCommit(REL)})\n${REFUSE}`);
      const report = await writeAndCommit({ [join(root, REL)]: "theirs\n" });
      expect(git(root, "show", `HEAD:${REL}`)).toBe("theirs\n");
      const index = deletion(root);
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: "commit failed: no", paths: [REL], index }]);
      expect(report.lines).toEqual([`Git: ${REL} staged deletion, untracked`, "Git: commit skipped (commit failed: no)", `Git: ${index.reason}`]);
      expect(indexEntries(root)).toEqual(before);
      expectKept(root, index.fix);
    });

    it.each([
      ["another file", "theirs.txt"],
      ["the same file", REL],
    ])("a commit that times out after another writer committed %s: skipped, because git's record of the branch has no word of this call", async (_, theirs) => {
      const { root } = await makeProjectRepo();
      const [before, parent] = [indexEntries(root), headSha(root)];
      installHook(root, "pre-commit", `${theirCommit(theirs)}\n${HANG}`);
      limitWhenHookHangs(root);
      const report = await writeAndCommit({ [join(root, REL)]: "ours\n" });
      expect(git(root, "rev-parse", "HEAD^").trim(), "they committed").toBe(parent);
      const index = theirs === REL ? deletion(root) : undefined;
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: "commit failed: timed out", paths: [REL], ...(index ? { index } : {}) }]);
      expect(report.lines).toEqual([
        `Git: ${REL} ${index ? "staged deletion, untracked" : "untracked"}`, "Git: commit skipped (commit failed: timed out)", index ? `Git: ${index.reason}` : CLEAN,
      ]);
      expect(indexEntries(root)).toEqual(before);
      expect(readFileSync(join(root, REL), "utf-8")).toBe("ours\n");
      if (index) expectKept(root, index.fix);
    });
  });

  it("a hook leaves a job behind that holds git's output: git has ended, so its own answer counts", async () => {
    const { root } = await makeProjectRepo();
    // The job waits until git is gone, and hangs then.
    installHook(root, "post-commit", `git=$PPID\n(while kill -0 $git 2>/dev/null; do sleep 0.1; done\n${HANG}) &\necho $! > .git/job`);
    limitWhenHookHangs(root);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    execSync("kill $(cat .git/job)", { cwd: root });
    expect(report.lines).toEqual([`Git: ${REL} committed`, `Git: committed ${headSha(root)}`]);
  });

  it("a mark that git cannot set, because the index is locked: skipped, and the index and their lock are as they were", async () => {
    const { root } = await makeProjectRepo();
    const before = indexEntries(root);
    const lock = join(root, ".git", "index.lock");
    writeFileSync(lock, "");
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: `commit failed: fatal: Unable to create '${lock}': File exists.`, paths: [REL] }]);
    expect(report.lines.at(-1)).toBe(CLEAN);
    expect(indexEntries(root)).toEqual(before);
    expect(existsSync(lock)).toBe(true);
  });
});
