/**
 * ISS-1107 round 1: git failures that real repositories rarely produce on
 * demand. A spawn stub answers the named git command with a chosen exit code
 * and stderr; every other git call runs for real against a real repository.
 * ISS-1560: another writer can act right before or right after a real one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { join } from "node:path";

interface Stub {
  readonly command: string;
  readonly code: number;
  readonly stderr: string;
  /** Prints, then runs on: until it is asked to end, until it is killed (and a while longer), or for good, because it cannot be signalled. */
  readonly hang?: "until asked" | "until killed" | "for good";
  /** How many of these commands run for real first. */
  readonly skip?: number;
}
/** What another writer does right before a real git command that starts like this, or right after it has ended. */
interface Meanwhile { readonly command: string; readonly before?: () => void; readonly after?: () => void }
const stubs = vi.hoisted(() => ({ list: [] as Stub[], hits: [] as string[], meanwhile: [] as Meanwhile[], log: [] as string[] }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const fake = ({ command, code, stderr, hang }: Stub) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
      exitCode: null as number | null, signalCode: null as string | null,
      unref: () => {},
      kill: (signal: string): boolean => {
        if (hang === "for good") {
          child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
          return false;
        }
        if (hang === "until killed" && signal !== "SIGKILL") return true;
        setTimeout(() => {
          stubs.log.push(`end of ${command}`);
          child.signalCode = signal;
          child.emit("exit", null, signal);
          child.emit("close", null, signal);
        }, hang === "until killed" ? 100 : 0);
        return true;
      },
    });
    setImmediate(() => {
      if (hang) { child.stderr.write(stderr); return; }
      child.stdout.end();
      child.stderr.end(stderr);
      setTimeout(() => child.emit("close", code), 5);
    });
    return child;
  };
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      if (args[0] === "git") {
        const command = (args[1] as string[]).filter((a) => a !== "--literal-pathspecs").join(" ");
        const stub = stubs.list.find((s) => s.command === command);
        const ran = stubs.log.filter((c) => c === command).length;
        stubs.log.push(command);
        if (stub && ran >= (stub.skip ?? 0)) {
          stubs.hits.push(command);
          return fake(stub) as unknown as ReturnType<typeof actual.spawn>;
        }
        const theirs = stubs.meanwhile.find((m) => command.startsWith(m.command));
        theirs?.before?.();
        const child = actual.spawn(...args);
        // The first listener, so the code under test hears of the end after this.
        if (theirs?.after) child.once("exit", theirs.after);
        return child;
      }
      return actual.spawn(...args);
    }) as typeof actual.spawn,
  };
});

import { boardUncommitted, renderBoardUncommitted, reportBoardWrite } from "../../src/core/board-git-state.js";
import { recordBoardTarget, recordCommittedTogether, runWithBoardWriteContext } from "../../src/core/board-write-recorder.js";
import { cleanupTempDirs, git, headSha, installHook, isolateGit, makeProjectRepo, porcelain } from "../mcp/board-git-fixtures.js";

let restoreGit: () => void;
beforeEach(() => {
  restoreGit = isolateGit();
  stubs.list = [];
  stubs.hits = [];
  stubs.meanwhile = [];
  stubs.log = [];
});
afterEach(() => { stubs.list = []; stubs.meanwhile = []; vi.restoreAllMocks(); restoreGit(); cleanupTempDirs(); });

const REL = ".story/notes/N-001.json";

/** The one commit command of these rows. */
const COMMIT = `commit --only -m docs(story): N-001 created -- ${REL}`;

/** Shortens the waits for git's end, and the limit of one command, which is set right after that command was started. Nothing else. */
function shortLimits(endWait: number, command = COMMIT): void {
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
    real(fn, ms === 2000 ? endWait : ms !== undefined && ms >= 5000 && stubs.log.at(-1) === command ? 50 : ms)) as typeof setTimeout);
}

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

  describe("F2: a SHA lookup failing after the commit is a verification failure, never skipped", () => {
    for (const [label, stub, detail] of [
      ["a failed lookup", { code: 128, stderr: "fatal: short lookup failed\n" }, "fatal: short lookup failed"],
      ["an empty lookup", { code: 0, stderr: "" }, "empty output"],
    ] as const) {
      it(label, async () => {
        const { root } = await makeProjectRepo();
        const before = headSha(root);
        stubs.list = [{ command: "rev-parse --verify HEAD^{commit}", ...stub }];
        const report = await writeAndReport(root, true);
        expect(stubs.hits).toContain("rev-parse --verify HEAD^{commit}");
        // The commit happened: HEAD advanced by one and took exactly the note.
        expect(git(root, "rev-parse", "HEAD~1").trim()).toBe(before);
        expect(git(root, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").trim()).toBe(REL);
        const reason = `commit created; SHA lookup failed: ${detail}`;
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason, paths: [REL] }]);
        expect(report.gitCommit?.[0]).not.toHaveProperty("sha");
        expect(report.lines).toEqual([`Git: ${REL} committed`, `Git: commit verification failed (${reason})`]);
        const text = report.lines.join("\n");
        expect(text).not.toContain("skipped");
        expect(text).not.toContain("commit failed");
      });
    }
  });

  it("a commit that times out says so, whatever its hook had printed by then (ISS-1544)", async () => {
    const { root } = await makeProjectRepo();
    const before = headSha(root);
    stubs.list = [{ command: COMMIT, code: 1, stderr: "scanning\nstill scanning\n", hang: "until asked" }];
    shortLimits(2000);
    const report = await writeAndReport(root, true);
    expect(stubs.hits).toHaveLength(1);
    expect(headSha(root)).toBe(before);
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: "commit failed: timed out", paths: [REL] }]);
    expect(report.lines).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: timed out)", "Git: this call left nothing staged"]);
  });

  describe("the index after a failure, when something happens between two git commands (ISS-1560)", () => {
    const CLEAN = "Git: this call left nothing staged";
    const REFUSE = "echo no >&2\nexit 1";
    const entry = (root: string, rel: string) => git(root, "ls-files", "-s", "--", rel);
    const staged = (root: string) => git(root, "diff", "--cached", "--name-only").split("\n").filter(Boolean);

    it("git that had to be killed: the next git command waits until it has ended", async () => {
      const { root } = await makeProjectRepo();
      stubs.list = [{ command: COMMIT, code: 1, stderr: "", hang: "until killed" }];
      shortLimits(500);
      const report = await writeAndReport(root, true);
      const from = stubs.log.indexOf(COMMIT);
      expect(stubs.log[from + 1]).toBe(`end of ${COMMIT}`);
      expect(report.lines).toEqual([`Git: ${REL} untracked`, "Git: commit skipped (commit failed: timed out)", CLEAN]);
      expect(staged(root)).toEqual([]);
    });

    it.each([
      ["git add", `add -- ${REL}`, "timed out"],
      ["git commit", COMMIT, "timed out"],
      ["git reset", `reset -q -- ${REL}`, "no"],
    ])("%s cannot be ended: the reply says that the index is uncertain, and only reading commands follow", async (name, stuck, why) => {
      const { root } = await makeProjectRepo();
      installHook(root, "pre-commit", REFUSE);
      stubs.list = [{ command: stuck, code: 1, stderr: "", hang: "for good" }];
      shortLimits(50, stuck);
      const report = await writeAndReport(root, true);
      const reason = `${name} did not end after it was killed, so what is staged is uncertain`;
      const command = `git restore --staged -- ${REL}`;
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: `commit failed: ${why}`, paths: [REL], leftStaged: { reason, command } }]);
      expect(report.lines.at(-1)).toBe(name === "git reset"
        ? `Git: could not unstage what this call staged (${reason}); nothing was forced. In ${root} run: ${command}`
        : `Git: nothing was unstaged: ${reason}. To unstage by hand, in ${root} run: ${command}`);
      const verbs = stubs.log.slice(stubs.log.indexOf(stuck) + 1).map((c) => c.split(" ")[0]!);
      expect(verbs.filter((verb) => !["rev-parse", "diff", "status"].includes(verb))).toEqual([]);
      // What the reply warns of: the add that nobody could end does its work after all.
      if (name === "git add") git(root, "add", REL);
      expect(staged(root)).toEqual([REL]);
      execSync(command, { cwd: root });
      expect(staged(root)).toEqual([]);
    });

    describe("HEAD cannot be read after a commit that may have been made: the reply does not say that it was skipped", () => {
      const why = (failed: string) => `git commit failed (${failed}), and whether it made the commit is not known: HEAD could not be read (fatal: bad object HEAD)`;
      const unreadable = { command: "rev-parse --verify -q HEAD", code: 128, stderr: "fatal: bad object HEAD\n", skip: 1 };

      it("the commit timed out: nothing is unstaged", async () => {
        const { root } = await makeProjectRepo();
        stubs.list = [{ command: COMMIT, code: 1, stderr: "", hang: "until asked" }, unreadable];
        shortLimits(2000);
        const report = await writeAndReport(root, true);
        const reason = why("timed out");
        const leftStaged = { reason: `git commit failed, so this call cannot tell who staged ${REL}`, command: `git restore --staged -- ${REL}` };
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason, paths: [REL], leftStaged }]);
        expect(report.lines[1]).toBe(`Git: commit verification failed (${reason})`);
        expect(staged(root)).toEqual([REL]);
        execSync(leftStaged.command, { cwd: root });
        expect(staged(root)).toEqual([]);
      });

      it("the commit ended with an error of its own: what this call staged is unstaged", async () => {
        const { root } = await makeProjectRepo();
        const fatal = "fatal: repository has been updated, but unable to write";
        stubs.list = [{ command: COMMIT, code: 128, stderr: `${fatal}\n` }, unreadable];
        const report = await writeAndReport(root, true);
        const reason = why(fatal);
        expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", reason, paths: [REL] }]);
        expect(report.lines.slice(1)).toEqual([`Git: commit verification failed (${reason})`, CLEAN]);
        expect(staged(root)).toEqual([]);
      });
    });

    it("another writer stages the same file, and our add fails on the lock: their entry stays, byte for byte", async () => {
      const { root } = await makeProjectRepo();
      const lock = join(root, ".git", "index.lock");
      let theirs = "";
      stubs.meanwhile = [{
        command: `add -- ${REL}`,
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
      const reason = `git add failed, so this call cannot tell who staged ${REL}`;
      const command = `git restore --staged -- ${REL}`;
      expect(report.gitCommit).toEqual([{ repo: root, outcome: "skipped", reason: `commit failed: fatal: Unable to create '${lock}': File exists.`, paths: [REL], leftStaged: { reason, command } }]);
      expect(report.lines.at(-1)).toBe(`Git: nothing was unstaged: ${reason}. To unstage by hand, in ${root} run: ${command}`);
      execSync(command, { cwd: root });
      expect(staged(root)).toEqual([]);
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

    describe("git cannot say for all files at once which are staged: one is tracked, one is new and out of the index by then", () => {
      const TRACKED = ".story/notes/N-000.json";

      /** Both are written, the hook refuses, and another hand takes the new one out before the clean-up. */
      async function refusedHalfOut(root: string, meanwhile: () => void = () => {}) {
        writeFileSync(join(root, TRACKED), "old\n");
        git(root, "add", TRACKED);
        git(root, "commit", "-q", "-m", "a tracked note");
        installHook(root, "pre-commit", REFUSE);
        stubs.list = [{ command: `diff --cached --name-only -z --no-renames -- ${TRACKED} ${REL}`, code: 128, stderr: "fatal: unable to read tree\n" }];
        stubs.meanwhile = [{ command: "commit --only", after: () => { git(root, "rm", "--cached", "-q", REL); meanwhile(); } }];
        const { context } = await runWithBoardWriteContext("storybloq_note_update", true, async () => {
          for (const rel of [TRACKED, REL]) {
            writeFileSync(join(root, rel), "new\n");
            recordBoardTarget(join(root, rel), "write");
          }
        });
        return reportBoardWrite(context);
      }

      it("the clean-up works for both", async () => {
        const { root } = await makeProjectRepo();
        const report = await refusedHalfOut(root);
        expect(report.lines.at(-1)).toBe(CLEAN);
        expect(porcelain(root, TRACKED, REL)).toEqual([` M ${TRACKED}`, `?? ${REL}`]);
      });

      it("the clean-up fails: the command names the file that still needs it, and works", async () => {
        const { root } = await makeProjectRepo();
        const lock = join(root, ".git", "index.lock");
        const report = await refusedHalfOut(root, () => writeFileSync(lock, ""));
        rmSync(lock);
        expect(stubs.hits).toHaveLength(1);
        expect(staged(root)).toEqual([TRACKED]);
        const { reason, command } = report.gitCommit![0]!.leftStaged!;
        expect(command).toBe(`git restore --staged -- ${TRACKED}`);
        expect(report.lines.at(-1)).toBe(`Git: could not unstage what this call staged (${reason}); nothing was forced. In ${root} run: ${command}`);
        execSync(command, { cwd: root });
        expect(porcelain(root, TRACKED, REL)).toEqual([` M ${TRACKED}`, `?? ${REL}`]);
        expect(readFileSync(join(root, TRACKED), "utf-8")).toBe("new\n");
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

describe("files that are only right together, when git fails or a file changes on the way (ISS-1561)", () => {
  const CONFIG = ".story/config.json";
  const ATTRIBUTES = ".story/.gitattributes";

  /** A repository that holds both files, and a call that changes the first and leaves the second as HEAD has it. */
  async function writeTogether(also: Record<string, string> = {}) {
    const { root } = await makeProjectRepo();
    writeFileSync(join(root, ATTRIBUTES), "rules\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "attributes");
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

  it("a file is deleted after it was looked at: the commit holds the deletion, and the reply does not call it committed", async () => {
    const { root, before, context } = await writeTogether({ [ATTRIBUTES]: "new rules\n" });
    stubs.meanwhile = [{ command: "add --", before: () => rmSync(join(root, ATTRIBUTES)) }];
    const report = await reportBoardWrite(context);
    expect(git(root, "rev-parse", "HEAD^").trim()).toBe(before);
    expect(git(root, "ls-tree", "--name-only", "HEAD", "--", ATTRIBUTES)).toBe("");
    expect(report.gitCommit).toEqual([{ repo: root, outcome: "verification_failed", sha: headSha(root), reason: `${ATTRIBUTES} is missing`, paths: [CONFIG, ATTRIBUTES] }]);
    expect(report.lines.at(-1)).toBe(`Git: commit verification failed (${ATTRIBUTES} is missing)`);
  });
});
