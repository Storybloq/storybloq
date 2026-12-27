/**
 * ISS-1560: what the rows on the commit option share: a write that asks for a
 * commit, the hooks, another writer's commit, and what the index shows.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { git } from "../mcp/board-git-fixtures.js";
import { recordBoardTarget, runWithBoardWriteContext } from "../../src/core/board-write-recorder.js";
import { reportBoardWrite } from "../../src/core/board-git-state.js";

export const CLEAN = "Git: this call left nothing staged";
export const REFUSE = "echo no >&2\nexit 1";
/** A hook that hangs, and says when it does. */
export const HANG = "echo ran >> .git/ran\nexec sleep 6";
/** How often the hanging hook ran. */
export const runs = (root: string) => readFileSync(join(root, ".git", "ran"), "utf-8").split("\n").filter(Boolean).length;

export const staged = (root: string) => git(root, "diff", "--cached", "--name-only").split("\n").filter(Boolean);
/** The files that are only marked for adding (`git add -N`): git knows the path and holds no content for it, whether HEAD holds the file or not. */
export const marked = (root: string) =>
  git(root, "status", "--porcelain=v1", "-z", "-uall", "--no-renames").split("\0").filter((row) => /^(?: A|DA) /.test(row)).map((row) => row.slice(3));

/** Writes (null: deletes) the files of a board and reports them with the commit option. */
export async function writeAndCommit(files: Record<string, string | null>) {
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

export function commitFile(root: string, rel: string, text: string): void {
  writeFileSync(join(root, rel), text);
  git(root, "add", "--", rel);
  git(root, "commit", "-q", "-m", `add ${rel}`);
}

/**
 * The limit of one git command (the commit's own two minutes, or `limit`) is
 * over as soon as the hook hangs, once: of the timers of that length that run
 * then, the first is over, and each other one has its own end. So has every
 * timer before that, and after it the real timers are back.
 */
export function limitWhenHookHangs(root: string, limit = 120_000, marker = join(root, ".git", "ran")): void {
  const real = globalThis.setTimeout;
  let over = false;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
    if (ms !== limit || over) return real(fn, ms);
    const end = performance.now() + limit;
    const poll = setInterval(() => {
      const first = !over && existsSync(marker);
      if (!first && performance.now() < end) return;
      over ||= first;
      clearInterval(poll);
      fn();
    }, 20);
    return poll;
  }) as typeof setTimeout);
}

/** Hook lines in which another writer commits one file, by an index of their own: git holds the real one locked. */
export function theirCommit(rel: string, first = false): string {
  return [
    "export GIT_INDEX_FILE=.git/their-index",
    first ? "git read-tree --empty" : "git read-tree HEAD",
    `git update-index --add --cacheinfo "100644,$(echo theirs | git hash-object -w --stdin),${rel}"`,
    `git update-ref refs/heads/main $(git commit-tree ${first ? "" : "-p HEAD "}-m theirs $(git write-tree))`,
  ].join("\n");
}
