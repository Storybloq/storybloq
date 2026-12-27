/**
 * ISS-1107 round 1: git failures that real repositories rarely produce on
 * demand. A spawn stub answers the named git command with a chosen exit code
 * and output; every other git call runs for real against a real repository.
 * ISS-1560: another writer can act right before or right after a real one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as FileSystem from "node:fs";

vi.mock("node:child_process", async (actual) => (await import("../helpers/git-stub.js")).withGitStubs(await actual()));
/** While `path` is set, a file with that name is opened for real, and the read of what was opened then fails. */
const reads = vi.hoisted(() => ({ path: null as string | null, fd: null as number | null, failed: 0 }));
vi.mock("node:fs", async (actual) => {
  const real = await actual<typeof FileSystem>();
  const fails = {
    ...real,
    openSync: (...args: Parameters<typeof real.openSync>) => {
      const fd = real.openSync(...args);
      if (args[0] === reads.path) reads.fd = fd;
      return fd;
    },
    readFileSync: (...args: Parameters<typeof real.readFileSync>) => {
      if (args[0] !== reads.fd) return real.readFileSync(...args);
      [reads.path, reads.fd, reads.failed] = [null, null, reads.failed + 1];
      throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
    },
  };
  return { ...fails, default: fails };
});

import { expectStubsUsed, resetGitStubs, shortLimits, stubs, writingCommands, type GitStub } from "../helpers/git-stub.js";
import { CLEAN, limitWhenHookHangs, marked } from "../helpers/board-commit.js";
import { onEveryGit } from "../helpers/git-versions.js";
import { boardUncommitted, filesNotInHead, renderBoardUncommitted, reportBoardWrite, runGitRaw } from "../../src/core/board-git-state.js";
import { recordBoardTarget, recordCommittedTogether, runWithBoardWriteContext } from "../../src/core/board-write-recorder.js";
import { cleanupTempDirs, git, headSha, indexEntries, installHook, isolateGit, makeProjectRepo, porcelain, tempDir } from "../mcp/board-git-fixtures.js";

let restoreGit: () => void;
beforeEach(() => {
  restoreGit = isolateGit();
  // These rows pin what git says, so git says it in one language.
  vi.stubEnv("LC_ALL", "C");
  resetGitStubs();
  [reads.path, reads.fd, reads.failed] = [null, null, 0];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  restoreGit();
  cleanupTempDirs();
  expectStubsUsed();
});

const REL = ".story/notes/N-001.json";

/** The one commit command of these rows. */
const COMMIT = "commit --only";

/** Writes a note and reports it, with `commit` as given. */
async function writeAndReport(root: string, commit: boolean) {
  const abs = join(root, REL);
  const { context } = await runWithBoardWriteContext("storybloq_note_create", commit, async () => {
    writeFileSync(abs, `${JSON.stringify({ id: "N-001" })}\n`);
    recordBoardTarget(abs, "write");
  });
  return reportBoardWrite(context);
}

describe("board git failures (ISS-1107 round 1)", () => {
  it("F1: an untracked symlink to a FIFO reads as its stem, marks the scan partial, and does not block", async () => {
    const { root } = await makeProjectRepo();
    const fifo = join(root, "pipe");
    execFileSync("mkfifo", [fifo]);
    symlinkSync(fifo, join(root, ".story", "notes", "N-777.json"));
    const started = Date.now();
    const state = await boardUncommitted(root, { deadlineMs: 2000 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(state.available).toBe(true);
    if (!state.available) return;
    expect(state.untracked.ids).toEqual(["N-777"]);
    expect(state.partial).toEqual(["ids"]);
    expect(renderBoardUncommitted(state)).toContain("Partial scan: ids");
  });

  it("F1: a regular file still yields its display id", async () => {
    const { root } = await makeProjectRepo();
    mkdirSync(join(root, ".story", "issues"), { recursive: true });
    writeFileSync(join(root, ".story", "issues", "i-abc.json"), `${JSON.stringify({ id: "i-abc", displayId: "ISS-042" })}\n`);
    const state = await boardUncommitted(root);
    expect(state.available && state.untracked.ids).toEqual(["ISS-042"]);
    expect(state.available && state.partial).toBeUndefined();
  });

  it("F2: a HEAD lookup failing for any reason but 'no such ref' skips before staging", async () => {
    const { root } = await makeProjectRepo();
    const before = headSha(root);
    stubs.list = [{ command: "rev-parse --verify -q HEAD", code: 128, stderr: "fatal: bad object HEAD\n" }];
    const report = await writeAndReport(root, true);
    expect(stubs.hits).toContain("rev-parse --verify -q HEAD");
    expect(headSha(root)).toBe(before);
    expect(porcelain(root, REL)).toEqual([`?? ${REL}`]);
    expect(report.lines).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: fatal: bad object HEAD)"]);
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: "commit failed: fatal: bad object HEAD", paths: [REL] }]);
  });

  it("F2: a failed parent lookup skips before staging", async () => {
    const { root } = await makeProjectRepo();
    const before = headSha(root);
    stubs.list = [{ command: "rev-parse HEAD", code: 128, stderr: "fatal: unable to read HEAD\n" }];
    const report = await writeAndReport(root, true);
    expect(stubs.hits).toContain("rev-parse HEAD");
    expect(headSha(root)).toBe(before);
    expect(porcelain(root, REL)).toEqual([`?? ${REL}`]);
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: "commit failed: fatal: unable to read HEAD", paths: [REL] }]);
  });

  describe("F2: git cannot say what the commit holds: a verification failure, never skipped (ISS-1560)", () => {
    const NOT_WHOLE = "its answer is not whole";
    const failures: ReadonlyArray<readonly [string, Omit<GitStub, "command">, string]> = [
      ["fails", { code: 128, stderr: "fatal: short lookup failed\n" }, "fatal: short lookup failed"],
      ["times out", { hang: "until asked" }, "timed out"],
      ["is cut", { stdout: (real) => real.slice(0, 30) }, NOT_WHOLE],
    ];
    it.each([
      ...failures.map((row) => ["rev-list --parents", ...row] as const),
      ["rev-list --parents", "is empty", {}, NOT_WHOLE] as const,
      ...failures.map((row) => ["diff-tree", ...row] as const),
      ["diff-tree", "is empty", {}, null] as const,
    ])("%s %s", async (command, _, stub, detail) => {
      const { root } = await makeProjectRepo();
      const before = headSha(root);
      stubs.list = [{ command, ...stub }];
      // Only where no answer comes: a real git can need longer than a shortened limit.
      if ("hang" in stub) shortLimits(2000, command);
      const report = await writeAndReport(root, true);
      // The commit happened: HEAD advanced by one and took exactly the note.
      const sha = headSha(root);
      expect(git(root, "rev-parse", "HEAD~1").trim()).toBe(before);
      expect(git(root, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").trim()).toBe(REL);
      const reason = detail === null ? `commit ${sha} changed no file` : `what commit ${sha} holds could not be read (${detail})`;
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha, reason, paths: [REL] }]);
      expect(report.lines).toEqual([`Git: ${REL} committed`, `Git: commit verification failed (${reason})`]);
      const text = report.lines.join("\n");
      expect(text).not.toContain("skipped");
      expect(text).not.toContain("commit failed");
    });
  });

  it("a commit that times out says so, whatever its hook had printed by then (ISS-1544)", async () => {
    const { root } = await makeProjectRepo();
    const before = headSha(root);
    stubs.list = [{ command: COMMIT, stderr: "scanning\nstill scanning\n", hang: "until asked" }];
    shortLimits(2000, COMMIT);
    const report = await writeAndReport(root, true);
    expect(stubs.hits).toEqual([`commit --only -m docs(story): N-001 created -- ${REL}`]);
    expect(headSha(root)).toBe(before);
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: "commit failed: timed out", paths: [REL] }]);
    expect(report.lines).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: timed out)", "Git: this call left nothing staged"]);
  });

  describe("the index after a failure, when something happens between two git commands (ISS-1560)", () => {
    const CLEAN = "Git: this call left nothing staged";
    const REFUSE = "echo no >&2\nexit 1";
    const entry = (root: string, rel: string) => git(root, "ls-files", "-s", "--", rel);
    const staged = (root: string) => git(root, "diff", "--cached", "--name-only").split("\n").filter(Boolean);

    const look = `git status --short -- ${REL}`;

    it("git that had to be killed: the next git command waits until it has ended", async () => {
      const { root } = await makeProjectRepo();
      stubs.list = [{ command: COMMIT, hang: "until killed" }];
      shortLimits(500, COMMIT);
      const report = await writeAndReport(root, true);
      const from = stubs.log.findIndex((c) => c.startsWith(COMMIT));
      expect(stubs.log[from + 1]).toBe(`end of ${stubs.log[from]}`);
      expect(report.lines).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: timed out)", CLEAN]);
      expect(staged(root)).toEqual([]);
    });

    describe("a git command that writes the index cannot be ended: only reading commands follow, and what it then does late makes nothing false", () => {
      /** The reply says that nobody can know whether the mark is there, and has a command that only looks. */
      const unknown = (root: string, reason: string) => ({
        index: { unknown: [REL], reason, look },
        line: `Git: whether a mark for adding (git add -N) is still there is not known for ${REL}: ${reason}. To look, in ${root} run: ${look}`,
      });
      const late = (command: string) => stubs.calls.find((c) => c.command.startsWith(command))!.late();
      const seen = (root: string) => execSync(look, { cwd: root, encoding: "utf-8" });

      it("git add -N: the mark appears after the reply", async () => {
        const { root } = await makeProjectRepo();
        stubs.list = [{ command: "add -N", hang: "for good" }];
        shortLimits(50, "add -N");
        const report = await writeAndReport(root, true);
        const { index, line } = unknown(root, "git add -N was not seen to end, a mark may still appear");
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: "commit failed: timed out", paths: [REL], index }]);
        expect(report.lines).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: timed out)", line]);
        expect(writingCommands()).toEqual([`add -N -- ${REL}`]);
        expect(seen(root)).toBe(`?? ${REL}\n`);
        late("add -N");
        expect(seen(root)).toBe(` A ${REL}\n`);
      });

      it("the take-back: the mark goes after the reply", async () => {
        const { root } = await makeProjectRepo();
        installHook(root, "pre-commit", REFUSE);
        stubs.list = [{ command: "apply --cached", hang: "for good" }];
        shortLimits(50, "apply --cached");
        const report = await writeAndReport(root, true);
        const { index, line } = unknown(root, "the take-back was not seen to end");
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: "commit failed: no", paths: [REL], index }]);
        expect(report.lines).toEqual([`Git: ${REL} marked for adding`, "Git: commit skipped (commit failed: no)", line]);
        expect(writingCommands().map((c) => c.split(" ")[0])).toEqual(["add", "commit", "apply"]);
        expect(seen(root)).toBe(` A ${REL}\n`);
        late("apply --cached");
        expect(seen(root)).toBe(`?? ${REL}\n`);
      });

      it("git commit, without a word of it in the branch's record: not called skipped, and the commit lands after the reply", async () => {
        const { root } = await makeProjectRepo();
        const before = headSha(root);
        stubs.list = [{ command: COMMIT, hang: "for good" }];
        shortLimits(50, COMMIT);
        const report = await writeAndReport(root, true);
        const { index, line } = unknown(root, "git commit was not seen to end");
        const reason = "whether a commit comes is not known: git commit was not seen to end after its limit";
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason, paths: [REL], index }]);
        expect(report.lines).toEqual([`Git: ${REL} marked for adding`, `Git: commit verification failed (${reason})`, line]);
        expect(writingCommands().map((c) => c.split(" ")[0])).toEqual(["add", "commit"]);
        expect(headSha(root)).toBe(before);
        late(COMMIT);
        expect(git(root, "rev-parse", "HEAD~1").trim()).toBe(before);
        expect(seen(root)).toBe("");
      });
    });

    describe("neither the branch's record nor HEAD can be read after a commit that may have been made: the reply does not say that it was skipped", () => {
      const why = (failed: string) => `git commit failed (${failed}), and whether it made the commit is not known: HEAD could not be read (fatal: bad object HEAD)`;
      const FATAL = "fatal: repository has been updated, but unable to write";
      it.each<readonly [string, Omit<GitStub, "command">, string]>([
        ["timed out", { hang: "until asked" }, "timed out"],
        ["ended with an error of its own", { code: 128, stderr: `${FATAL}\n` }, FATAL],
      ])("the commit %s: the mark is told, with the command for it, and nothing is written", async (_, stub, failed) => {
        const { root } = await makeProjectRepo();
        stubs.list = [
          { command: COMMIT, ...stub },
          { command: "reflog show -n 512", code: 128, stderr: "fatal: no\n" },
          { command: "rev-parse --verify -q HEAD", code: 128, stderr: "fatal: bad object HEAD\n", skip: 1 },
        ];
        shortLimits(2000, COMMIT);
        const report = await writeAndReport(root, true);
        const reason = why(failed);
        const fix = `git restore --staged -- ${REL}`;
        const mark = `whether git made a commit is not known, and the index still holds a mark for adding (git add -N, no content staged) at ${REL}. Look first, in ${root}: ${look}. Then: ${fix}`;
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason, paths: [REL], index: { marks: [REL], reason: mark, fix, look } }]);
        expect(report.lines).toEqual([`Git: ${REL} marked for adding`, `Git: commit verification failed (${reason})`, `Git: ${mark}`]);
        expect(writingCommands().map((c) => c.split(" ")[0])).toEqual(["add", "commit"]);
        execSync(fix, { cwd: root });
        expect(porcelain(root, REL)).toEqual([`?? ${REL}`]);
      });
    });

    it("another writer stages the same file, and our mark fails on the lock: their entry stays, byte for byte, and nothing is taken back", async () => {
      const { root } = await makeProjectRepo();
      const lock = join(root, ".git", "index.lock");
      let theirs = "";
      stubs.meanwhile = [{
        command: "add -N",
        before: () => {
          writeFileSync(join(root, REL), "theirs\n");
          git(root, "add", REL);
          theirs = entry(root, REL);
          writeFileSync(lock, "");
        },
        after: () => rmSync(lock),
      }];
      const report = await writeAndReport(root, true);
      expect(theirs).toContain(REL);
      expect(entry(root, REL)).toBe(theirs);
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: `commit failed: fatal: Unable to create '${lock}': File exists.`, paths: [REL] }]);
      expect(report.lines.at(-1)).toBe(CLEAN);
      expect(writingCommands()).toEqual([`add -N -- ${REL}`]);
    });

    it("another writer stages another file before the clean-up: their entry stays, byte for byte", async () => {
      const { root } = await makeProjectRepo();
      installHook(root, "pre-commit", REFUSE);
      let theirs = "";
      stubs.meanwhile = [{
        command: COMMIT,
        after: () => {
          writeFileSync(join(root, "theirs.txt"), "theirs\n");
          git(root, "add", "theirs.txt");
          theirs = entry(root, "theirs.txt");
        },
      }];
      const report = await writeAndReport(root, true);
      expect(report.lines.at(-1)).toBe(CLEAN);
      expect(staged(root)).toEqual(["theirs.txt"]);
      expect(entry(root, "theirs.txt")).toBe(theirs);
    });

    describe("two new files, and the hook refuses", () => {
      const SECOND = ".story/notes/N-002.json";

      async function refusedForTwo(root: string) {
        installHook(root, "pre-commit", REFUSE);
        const { context } = await runWithBoardWriteContext("storybloq_note_update", true, async () => {
          for (const rel of [REL, SECOND]) {
            writeFileSync(join(root, rel), "new\n");
            recordBoardTarget(join(root, rel), "write");
          }
        });
        return reportBoardWrite(context);
      }

      it.each<readonly [string, Omit<GitStub, "command">, string]>([
        ["fails", { code: 128, stderr: "fatal: index file corrupt\n" }, "fatal: index file corrupt"],
        ["is cut", { stdout: (real) => real.slice(0, -1) }, "its answer is not whole"],
      ])("git cannot say what is marked (diff-files %s): nothing is written, and both are named as not known", async (_, stub, detail) => {
        const { root } = await makeProjectRepo();
        stubs.list = [{ command: "diff-files", ...stub }];
        const report = await refusedForTwo(root);
        const reason = `the index could not be read (${detail})`;
        const lookAtBoth = `git status --short -- ${REL} ${SECOND}`;
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: "commit failed: no", paths: [REL, SECOND], index: { unknown: [REL, SECOND], reason, look: lookAtBoth } }]);
        expect(report.lines.at(-1)).toBe(`Git: whether a mark for adding (git add -N) is still there is not known for ${REL}, ${SECOND}: ${reason}. To look, in ${root} run: ${lookAtBoth}`);
        expect([marked(root), staged(root)], "both marks are still there").toEqual([[REL, SECOND], []]);
        expect([REL, SECOND].map((rel) => readFileSync(join(root, rel), "utf-8"))).toEqual(["new\n", "new\n"]);
        expect(writingCommands().map((c) => c.split(" ")[0])).toEqual(["add", "commit"]);
      });

      onEveryGit(() => {
        it.each<readonly [string, string]>([[REL, SECOND], [SECOND, REL]])("another writer stages %s right before the take-back: git refuses it whole, their entry stays, and the command takes away the other mark", async (byThem, ours) => {
          const { root } = await makeProjectRepo();
          let theirs = "";
          stubs.meanwhile = [{ command: "apply --cached", before: () => { git(root, "add", byThem); theirs = entry(root, byThem); } }];
          const report = await refusedForTwo(root);
          const { index, ...outcome } = report.gitCommit![0]!;
          expect(outcome).toEqual({ repo: root, outcome: "skipped", reason: "commit failed: no", paths: [REL, SECOND] });
          expect(index).toEqual({
            marks: [ours], reason: expect.stringMatching(/^taking the mark back failed \(error: /), fix: `git restore --staged -- ${ours}`, look: `git status --short -- ${ours}`,
          });
          expect(report.lines.at(-1)).toBe(
            `Git: still marked for adding (git add -N, no content staged): ${ours}; ${index!.reason}. While a mark is there, git stash fails and git commit -a takes the file. Look first, in ${root}: ${index!.look}. Then: ${index!.fix}`);
          expect(writingCommands().map((c) => c.split(" ")[0])).toEqual(["add", "commit", "apply"]);
          expect(porcelain(root, REL, SECOND)).toEqual([REL, SECOND].map((rel) => `${rel === ours ? " A" : "A "} ${rel}`));
          execSync(index!.fix!, { cwd: root });
          expect(porcelain(root, REL, SECOND)).toEqual([`A  ${byThem}`, `?? ${ours}`]);
          expect(entry(root, byThem)).toBe(theirs);
        });
      });
    });
  });

  it("F2: an unborn branch (exit 1, nothing else) still commits as the root commit", async () => {
    const { root } = await makeProjectRepo({ commit: false });
    const report = await writeAndReport(root, true);
    expect(report.gitCommit?.[0]?.outcome).toBe("committed");
    expect(git(root, "rev-list", "--count", "HEAD").trim()).toBe("1");
  });

  it("F3: dubious ownership is unavailable, not 'not a repository', on the write side", async () => {
    const { root } = await makeProjectRepo();
    const stderr = `fatal: detected dubious ownership in repository at '${root}'\nTo add an exception for this directory, call:\n`;
    stubs.list = [{ command: "rev-parse --show-toplevel", code: 128, stderr }];
    const report = await writeAndReport(root, false);
    const detail = `fatal: detected dubious ownership in repository at '${root}'`;
    expect(report.lines).toEqual([`Git: ${REL} unavailable (${detail})`]);
    expect(report.git).toEqual([{ path: REL, state: `unavailable (${detail})` }]);
    expect(report.gitUnavailable).toEqual({ reason: `unavailable: ${detail}` });
  });

  it("F3: permission denied is unavailable on the read side, and renders", async () => {
    const { root } = await makeProjectRepo();
    stubs.list = [{ command: "rev-parse --show-toplevel --show-prefix", code: 128, stderr: "fatal: cannot change to '.git': Permission denied\n" }];
    const state = await boardUncommitted(root);
    expect(state).toEqual({ available: false, reason: "unavailable: fatal: cannot change to '.git': Permission denied" });
    expect(renderBoardUncommitted(state)).toBe("## Board not committed\n\nBoard git state unavailable: fatal: cannot change to '.git': Permission denied");
  });

  it("F3: a real non-repository is still 'not a repository' on both sides", async () => {
    const { root } = await makeProjectRepo();
    stubs.list = [
      { command: "rev-parse --show-toplevel", code: 128, stderr: "fatal: not a git repository (or any of the parent directories): .git\n" },
      { command: "rev-parse --show-toplevel --show-prefix", code: 128, stderr: "fatal: not a git repository (or any of the parent directories): .git\n" },
    ];
    const report = await writeAndReport(root, false);
    expect(report.lines).toEqual([`Git: ${REL} no git (not a repository)`]);
    expect(await boardUncommitted(root)).toEqual({ available: false, reason: "not a repository" });
  });
});

describe("the helpers of the rows on the commit option (ISS-1560)", () => {
  it("a real command that fails beneath a stub fails the row, with git's words, unless the row wants it so", async () => {
    const { root } = await makeProjectRepo();
    const ask = () => runGitRaw(root, ["cat-file", "-e", "no-such-object"]);
    stubs.list = [{ command: "cat-file", stdout: (real) => real }];
    await ask();
    expect(stubs.failed).toEqual([expect.stringMatching(/^git cat-file -e no-such-object: .*no-such-object/)]);
    expect(expectStubsUsed).toThrow("real commands that failed beneath a stub");
    stubs.failed = [];
    stubs.list = [{ command: "cat-file", stdout: (real) => real, code: 128, reallyFails: 128 }];
    expect((await ask()).code).toBe(128);
  });

  it("that a real command is to fail with a status excuses that status alone: not another one, not a signal, not a git that did not start", async () => {
    const { root } = await makeProjectRepo();
    stubs.list = [{ command: "", stdout: (real) => real, code: 1, reallyFails: 1 }];
    await runGitRaw(root, ["cat-file", "-e", "no-such-object"]);
    await runGitRaw(root, ["-c", "alias.end=!kill -9 $PPID", "end"]);
    await runGitRaw(root, ["version"]);
    await runGitRaw(join(root, "gone"), ["version"]);
    expect(stubs.failed).toEqual([
      expect.stringMatching(/^git cat-file .*no-such-object/), expect.stringMatching(/ended with SIGKILL$/),
      "git version: ended with 0", expect.stringMatching(/^git version: .*ENOENT/),
    ]);
    stubs.failed = [];
  });

  it("the limit of a command whose hook hangs is over once: before that a timer has its own end, and after it every timer has", async () => {
    const { root } = await makeProjectRepo();
    const [limit, real] = [1000, globalThis.setTimeout];
    limitWhenHookHangs(root, limit);
    /** When a timer of that length comes. */
    const comes = () => new Promise<string>((done) => {
      const start = performance.now();
      const never = real(() => { clearTimeout(own); done("never"); }, 10 * limit);
      const own = setTimeout(() => { clearTimeout(never); done(performance.now() - start < limit / 2 ? "at once" : "at its own end"); }, limit);
    });
    expect(await comes(), "no hook hangs").toBe("at its own end");
    writeFileSync(join(root, ".git", "ran"), "");
    expect([await comes(), await comes()], "the hook hangs, and the next command").toEqual(["at once", "at its own end"]);
  }, 30_000);

  it("two such timers run when the hook hangs: the limit of one is over, and the other has its own end", async () => {
    const { root } = await makeProjectRepo();
    const limit = 1000;
    limitWhenHookHangs(root, limit);
    const start = performance.now();
    const comes = () => new Promise<string>((done) => { setTimeout(() => done(performance.now() - start < limit / 2 ? "at once" : "at its own end"), limit); });
    const both = Promise.all([comes(), comes()]);
    writeFileSync(join(root, ".git", "ran"), "");
    expect(await both).toEqual(["at once", "at its own end"]);
  });
});

describe("files that are only right together, when git fails or a file changes on the way (ISS-1561)", () => {
  const CONFIG = ".story/config.json";
  const ATTRIBUTES = ".story/.gitattributes";

  /** A repository that holds both files. */
  async function board(): Promise<string> {
    const { root } = await makeProjectRepo();
    writeFileSync(join(root, ATTRIBUTES), "rules\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "attributes");
    return root;
  }
  /** Such a repository, and a call that changes the first file and leaves the second as HEAD has it. */
  async function writeTogether(also: Record<string, string> = {}) {
    const root = await board();
    const files = { [CONFIG]: "{}\n", ...also };
    const { context } = await runWithBoardWriteContext("checkpoint enable", true, async () => {
      for (const [rel, text] of Object.entries(files)) writeFileSync(join(root, rel), text);
      recordCommittedTogether([CONFIG, ATTRIBUTES].map((rel) => join(root, rel)));
    });
    return { root, before: headSha(root), context };
  }

  it.each([
    `rev-parse --verify -q HEAD:${ATTRIBUTES}`,
    `hash-object --no-filters -- ${ATTRIBUTES}`,
  ])("a file cannot be compared with HEAD (%s fails): nothing is committed", async (command) => {
    const { root, before, context } = await writeTogether();
    stubs.list = [{ command, code: 128, stderr: "fatal: no\n" }];
    const report = await reportBoardWrite(context);
    expect(headSha(root)).toBe(before);
    const reason = `${ATTRIBUTES} could not be compared with HEAD (fatal: no), though git reports no change (a file marked assume-unchanged or skip-worktree reads so)`;
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "incomplete", reason, paths: [CONFIG, ATTRIBUTES] }]);
    expect(report.lines.at(-1)).toBe(`Git: commit incomplete (${reason}; nothing committed)`);
  });

  it("a new file is opened to record it, and its read fails: no commit starts, and the marks are taken back", async () => {
    const { root } = await makeProjectRepo();
    const before = [headSha(root), indexEntries(root)];
    const { context } = await runWithBoardWriteContext("checkpoint enable", true, async () => {
      for (const rel of [REL, ATTRIBUTES]) writeFileSync(join(root, rel), "one\n");
      recordCommittedTogether([REL, ATTRIBUTES].map((rel) => join(root, rel)));
    });
    // The last git command before the files are read.
    stubs.meanwhile = [{ command: "reflog show -n 1 ", before: () => { expect(marked(root)).toHaveLength(2); reads.path = join(root, ATTRIBUTES); } }];
    const report = await reportBoardWrite(context);
    expect(reads.failed, "reads that failed after the file was opened").toBe(1);
    const reason = `what is to be committed could not be recorded (${ATTRIBUTES}: EIO: i/o error, read)`;
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason, paths: expect.arrayContaining([REL, ATTRIBUTES]) }]);
    expect(report.lines.slice(-2)).toEqual([`Git: commit skipped (${reason})`, CLEAN]);
    expect(writingCommands().map((command) => command.split(" ")[0])).toEqual(["add", "apply"]);
    expect([headSha(root), indexEntries(root)]).toEqual(before);
  });

  it("a file is deleted after it was looked at: the commit holds the deletion, and the reply does not call it committed", async () => {
    const { root, before, context } = await writeTogether({ [ATTRIBUTES]: "new rules\n" });
    stubs.meanwhile = [{ command: COMMIT, before: () => rmSync(join(root, ATTRIBUTES)) }];
    const report = await reportBoardWrite(context);
    expect(git(root, "rev-parse", "HEAD^").trim()).toBe(before);
    expect(git(root, "ls-tree", "--name-only", "HEAD", "--", ATTRIBUTES)).toBe("");
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha: headSha(root), reason: `${ATTRIBUTES} is deleted there`, paths: [CONFIG, ATTRIBUTES] }]);
    expect(report.lines.at(-1)).toBe(`Git: commit verification failed (${ATTRIBUTES} is deleted there)`);
  });

  describe("a later call that wrote neither asks whether HEAD holds them", () => {
    const ask = (root: string) => filesNotInHead(join(root, ".story"), ["config.json", ".gitattributes"], "docs(story): config enabled", new Set());

    it.each<readonly [string, string, (root: string) => void]>([
      ["what another hand staged at a file that is on disk as HEAD has it, and a command would take the file on disk", ATTRIBUTES, (root) => {
        const held = readFileSync(join(root, CONFIG), "utf-8");
        writeFileSync(join(root, CONFIG), "{}\n");
        git(root, "add", "--", CONFIG);
        writeFileSync(join(root, CONFIG), held);
        writeFileSync(join(root, ATTRIBUTES), "new rules\n");
      }],
      ["the change of the file itself, which git then seems to pass over", CONFIG, (root) => writeFileSync(join(root, CONFIG), "{}\n")],
    ])("git status ends well, but its last record is cut, the one that shows %s: no command", async (_, differs, change) => {
      const root = await board();
      change(root);
      const index = git(root, "ls-files", "-s");
      stubs.list = [{ command: "status --porcelain=v1 -z --no-renames", stdout: (real) => real.slice(0, -1) }];
      expect(await ask(root)).toEqual({
        repo: root,
        files: [{ path: differs, reason: "differs from HEAD" }],
        blocked: "git status could not be read (its answer is not whole)",
        inspect: `git status --short -- ${CONFIG} ${ATTRIBUTES}`,
      });
      expect(git(root, "ls-files", "-s")).toBe(index);
    });

    /** A board's folder in no repository, where git ends like this. */
    async function askNowhere(code: number, stderr: string) {
      const dir = tempDir("plain");
      mkdirSync(join(dir, ".story"));
      stubs.list = [{ command: "rev-parse --show-toplevel", code, stderr }];
      return ask(dir);
    }

    it("no repository, and git says so in another language: there is nothing to say", async () => {
      expect(await askNowhere(128, "fatal: Kein Git-Repository (oder irgendeines der Elternverzeichnisse): .git\n")).toBeNull();
    });

    it("no repository, but git ended otherwise than for that: it could not be checked", async () => {
      expect(await askNowhere(1, "fatal: no\n")).toEqual({ notChecked: `could not check whether HEAD holds ${CONFIG}, ${ATTRIBUTES}: fatal: no` });
    });
  });
});
