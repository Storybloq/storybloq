/**
 * ISS-1560: a board commit that did not happen leaves the index as it was.
 * Storybloq stages the files it wrote before it commits; when git refuses or
 * the commit times out, exactly those files are taken out of the index again,
 * so the next write with the commit option does not meet its own leftover.
 * Not when git made the commit and failed after it, and not when nobody can
 * say who staged them: then they stay, and the reply says so. Real hooks in
 * real repositories; what needs another writer between two git commands is in
 * board-git-failures.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  captureTools, cleanupTempDirs, git, gitLines, headFiles, headSha, indexEntries, installHook, isolateGit, makeProjectRepo, porcelain, tempDir,
} from "../mcp/board-git-fixtures.js";
import { runWithBoardWriteContext, recordBoardTarget } from "../../src/core/board-write-recorder.js";
import { reportBoardWrite } from "../../src/core/board-git-state.js";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { vi.restoreAllMocks(); restoreGit(); cleanupTempDirs(); });

const REL = ".story/issues/ISS-001.json";
const OTHER = ".story/issues/ISS-002.json";
/** A name that reads as a pattern, and one that the pattern matches. */
const GLOB = ".story/issues/a*.json";
const MATCHED = ".story/issues/ab.json";
const CLEAN = "Git: this call left nothing staged";
const REFUSE = "echo no >&2\nexit 1";
/** A hook that hangs, and says when it does. */
const HANG = "echo ran > .git/ran\nexec sleep 6";

const staged = (root: string) => git(root, "diff", "--cached", "--name-only").split("\n").filter(Boolean);
const removeHook = (root: string) => rmSync(join(root, ".git", "hooks", "pre-commit"));

/** Writes (null: deletes) the files of a board and reports them with the commit option. */
async function writeAndCommit(files: Record<string, string | null>) {
  const { context } = await runWithBoardWriteContext("issue update", true, async () => {
    for (const [abs, text] of Object.entries(files)) {
      if (text === null) rmSync(abs); else writeFileSync(abs, text);
      recordBoardTarget(abs, text === null ? "delete" : "write");
    }
  });
  const report = await reportBoardWrite(context);
  // A file outside .story/ is not reported at all, and a row about one would prove nothing.
  expect(report.git, "every file written is reported").toHaveLength(Object.keys(files).length);
  return report;
}

function commitFile(root: string, rel: string, text: string): void {
  writeFileSync(join(root, rel), text);
  git(root, "add", "--", rel);
  git(root, "commit", "-q", "-m", `add ${rel}`);
}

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

  it("the index cannot be put back: the reply names the file, the reason and the command, and that command works", async () => {
    const { root } = await makeProjectRepo();
    const abs = join(root, ".story", "issues", "it's one.json");
    const report = await refusedAndStuck(root, abs);
    expect(staged(root)).toHaveLength(1);
    const outcome = report.gitCommit![0]!;
    expect(outcome.outcome).toBe("skipped");
    expect(outcome.leftStaged!.reason).toContain("index.lock");
    expect(outcome.leftStaged!.command).toBe(`git restore --staged -- '.story/issues/it'\\''s one.json'`);
    expect(report.lines).toContain(`Git: could not unstage what this call staged (${outcome.leftStaged!.reason}); nothing was forced. In ${root} run: ${outcome.leftStaged!.command}`);
    expect(report.lines).not.toContain(CLEAN);
    execSync(outcome.leftStaged!.command, { cwd: root });
    expect(staged(root)).toEqual([]);
    expect(readFileSync(abs, "utf-8")).toBe("one\n");
  });

  it.each([true, false])("that command, for a name that reads as a pattern, takes back that file and no other (a first commit: %s)", async (commit) => {
    const { root } = await makeProjectRepo({ commit });
    writeFileSync(join(root, MATCHED), "theirs\n");
    git(root, "add", MATCHED);
    const report = await refusedAndStuck(root, join(root, GLOB));
    expect(staged(root)).toEqual([GLOB, MATCHED]);
    execSync(report.gitCommit![0]!.leftStaged!.command, { cwd: root });
    expect(staged(root)).toEqual([MATCHED]);
  });

  /** The commit's own two minutes, and only those, are over as soon as the hook hangs. */
  function limitWhenHookHangs(root: string) {
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== 120_000) return real(fn, ms);
      const poll = setInterval(() => {
        if (!existsSync(join(root, ".git", "ran"))) return;
        clearInterval(poll);
        fn();
      }, 20);
      return poll;
    }) as typeof setTimeout);
  }

  /** Hook lines in which another writer commits one file, by an index of their own: git holds the real one locked. */
  function theirCommit(rel: string, first = false): string {
    return [
      "export GIT_INDEX_FILE=.git/their-index",
      first ? "git read-tree --empty" : "git read-tree HEAD",
      `git update-index --add --cacheinfo "100644,$(echo theirs | git hash-object -w --stdin),${rel}"`,
      `git update-ref refs/heads/main $(git commit-tree ${first ? "" : "-p HEAD "}-m theirs $(git write-tree))`,
    ].join("\n");
  }

  it("a commit that times out: git lets go of its lock, nothing is staged, and the next write commits", async () => {
    const { root } = await makeProjectRepo();
    installHook(root, "pre-commit", HANG);
    limitWhenHookHangs(root);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    vi.restoreAllMocks();
    expect(existsSync(join(root, ".git", "ran"))).toBe(true);
    expect(report.lines).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: timed out)", CLEAN]);
    expect(existsSync(join(root, ".git", "index.lock"))).toBe(false);
    expect(staged(root)).toEqual([]);
    removeHook(root);
    expect((await writeAndCommit({ [join(root, REL)]: "two\n" })).gitCommit![0]!.outcome).toBe("committed");
  });

  it("git does not let go of its lock after the timeout: the reply says so, and the lock is not removed", async () => {
    const { root } = await makeProjectRepo();
    // A stopped process cannot act on the request to end, so it is killed and its lock stays.
    installHook(root, "pre-commit", `kill -STOP $PPID\n${HANG}`);
    limitWhenHookHangs(root);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    const outcome = report.gitCommit![0]!;
    expect(outcome).toMatchObject({ outcome: "skipped", reason: "commit failed: timed out" });
    expect(outcome.leftStaged).toEqual({ reason: expect.stringContaining("index.lock"), command: `git restore --staged -- ${REL}` });
    expect(report.lines).not.toContain(CLEAN);
    expect(existsSync(join(root, ".git", "index.lock"))).toBe(true);
    expect(staged(root)).toEqual([REL]);
    expect(readFileSync(join(root, REL), "utf-8")).toBe("one\n");
    rmSync(join(root, ".git", "index.lock"));
    execSync(outcome.leftStaged!.command, { cwd: root });
    expect(staged(root)).toEqual([]);
  });

  it.each([true, false])("a hook that hangs after the commit: the reply says committed, and HEAD and the index hold the file (a first commit: %s)", async (commit) => {
    const { root } = await makeProjectRepo({ commit });
    installHook(root, "post-commit", HANG);
    limitWhenHookHangs(root);
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(git(root, "show", `HEAD:${REL}`)).toBe("one\n");
    expect(headFiles(root)).toEqual([REL]);
    expect(staged(root)).toEqual([]);
    expect(porcelain(root, REL)).toEqual([]);
    const sha = headSha(root);
    const note = "the commit is there, but the git command failed (timed out); a hook that runs after a commit may not have run to its end";
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha, paths: [REL], note }]);
    expect(report.lines).toEqual([`Git: ${REL} committed`, `Git: committed ${sha}`, `Git: ${note}`, CLEAN]);
  });

  describe("git makes the commit and then exits with an error: the reply never says that it was skipped", () => {
    /** Without its lock git cannot write the index back, which it does after the commit. */
    const NO_LOCK = "rm .git/index.lock";
    const FAILED = "fatal: repository has been updated, but unable to write";

    it.each([
      ["the hook changes nothing", NO_LOCK, "one\n"],
      ["the hook rewrites the file", `${NO_LOCK}\necho two > ${REL}\ngit add ${REL}`, "two\n"],
    ])("committed, when %s", async (_, hook, content) => {
      const { root } = await makeProjectRepo();
      installHook(root, "pre-commit", hook);
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      expect(git(root, "show", `HEAD:${REL}`)).toBe(content);
      expect(porcelain(root, REL)).toEqual([]);
      const sha = headSha(root);
      const note = `the commit is there, but the git command failed (${FAILED}); a hook that runs after a commit may not have run to its end`;
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "committed", sha, paths: [REL], note }]);
      expect(report.lines).toEqual([`Git: ${REL} committed`, `Git: committed ${sha}`, `Git: ${note}`, CLEAN]);
    });

    it("not verified, when the hook put another file into the commit", async () => {
      const { root } = await makeProjectRepo();
      installHook(root, "pre-commit", `${NO_LOCK}\necho made > made.txt\ngit add made.txt`);
      const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
      expect(headFiles(root)).toEqual([REL, "made.txt"]);
      const reason = `HEAD changed ${REL}, made.txt`;
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha: headSha(root), reason, paths: [REL] }]);
      expect(report.lines).toEqual([`Git: ${REL} committed`, `Git: commit verification failed (${reason})`, CLEAN]);
    });
  });

  it.each([true, false])("another writer commits the same file while our hook runs: git gives up, and the index holds theirs (a first commit: %s)", async (commit) => {
    const { root } = await makeProjectRepo({ commit });
    installHook(root, "pre-commit", theirCommit(REL, !commit));
    const report = await writeAndCommit({ [join(root, REL)]: "ours\n" });
    expect(git(root, "show", `HEAD:${REL}`)).toBe("theirs\n");
    expect(git(root, "show", `:${REL}`)).toBe("theirs\n");
    expect(readFileSync(join(root, REL), "utf-8")).toBe("ours\n");
    expect(report.lines).toEqual([`Git: ${REL} modified`, expect.stringMatching(/^Git: commit skipped \(commit failed: fatal: cannot lock ref 'HEAD': /), CLEAN]);
  });

  it("our hook refuses after another writer committed the same text: a refusal, and not our commit", async () => {
    const { root } = await makeProjectRepo();
    installHook(root, "pre-commit", `(${theirCommit(REL)})\n${REFUSE}`);
    const report = await writeAndCommit({ [join(root, REL)]: "theirs\n" });
    expect(git(root, "show", `HEAD:${REL}`)).toBe("theirs\n");
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: "commit failed: no", paths: [REL] }]);
    expect(report.lines).toEqual([`Git: ${REL} committed`, "Git: commit skipped (commit failed: no)", CLEAN]);
    expect(porcelain(root, REL)).toEqual([]);
  });

  it.each([
    ["another file", "theirs.txt", "HEAD changed theirs.txt", `?? ${REL}`],
    ["the same file", REL, `HEAD moved, and was not seen to hold what this call staged in ${REL}`, ` M ${REL}`],
  ])("a commit that times out after another writer committed %s: not committed, not skipped, and nothing is unstaged", async (_, theirs, reason, unstaged) => {
    const { root } = await makeProjectRepo();
    installHook(root, "pre-commit", `${theirCommit(theirs)}\n${HANG}`);
    limitWhenHookHangs(root);
    const report = await writeAndCommit({ [join(root, REL)]: "ours\n" });
    expect(git(root, "show", `:${REL}`)).toBe("ours\n");
    const outcome = report.gitCommit![0]!;
    const command = `git restore --staged -- ${REL}`;
    expect(outcome).toMatchObject({ outcome: "verification_failed", reason, leftStaged: { reason: `git commit failed, so this call cannot tell who staged ${REL}`, command } });
    expect(report.lines.slice(1)).toEqual([
      `Git: commit verification failed (${reason})`,
      `Git: nothing was unstaged: ${outcome.leftStaged!.reason}. To unstage by hand, in ${root} run: ${command}`,
    ]);
    execSync(command, { cwd: root });
    expect(porcelain(root, REL)).toEqual([unstaged]);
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

  it("an add that fails before it writes the index leaves the index as it was", async () => {
    const { root } = await makeProjectRepo();
    const before = indexEntries(root);
    const lock = join(root, ".git", "index.lock");
    writeFileSync(lock, "");
    const report = await writeAndCommit({ [join(root, REL)]: "one\n" });
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: `commit failed: fatal: Unable to create '${lock}': File exists.`, paths: [REL] }]);
    expect(report.lines.at(-1)).toBe(CLEAN);
    expect(indexEntries(root)).toEqual(before);
  });

  it("an add that fails after it staged some of the files: they stay, the reply says that it cannot tell whose they are, and the command works", async () => {
    const { root } = await makeProjectRepo();
    const before = indexEntries(root);
    // Git does not add a path outside a sparse checkout; it adds the others, and fails.
    const outside = ".story/notes/N-001.json";
    git(root, "config", "core.sparseCheckout", "true");
    writeFileSync(join(root, ".git", "info", "sparse-checkout"), "/*\n!/.story/notes/\n");
    const report = await writeAndCommit({ [join(root, REL)]: "one\n", [join(root, outside)]: "two\n" });
    expect(staged(root)).toEqual([REL]);
    const reason = `git add failed, so this call cannot tell who staged ${REL}`;
    const command = `git restore --staged -- ${REL}`;
    expect(report.gitCommit![0]).toMatchObject({ outcome: "skipped", paths: [REL, outside], leftStaged: { reason, command } });
    expect(report.lines.at(-1)).toBe(`Git: nothing was unstaged: ${reason}. To unstage by hand, in ${root} run: ${command}`);
    execSync(command, { cwd: root });
    expect(indexEntries(root)).toEqual(before);
  });
});
