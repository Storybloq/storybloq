/**
 * ISS-1560: rows that must hold on more than one version of git. The git on
 * PATH always runs; STORYBLOQ_TEST_GIT names others as paths to git binaries,
 * separated like PATH, and each one is put first on PATH for its rows.
 */
import { execFileSync } from "node:child_process";
import { delimiter, dirname } from "node:path";
import { afterEach, beforeEach, describe, expect } from "vitest";

const versionOf = (binary: string) => execFileSync(binary, ["version"], { encoding: "utf-8" }).trim();
const gits = ["git", ...(process.env.STORYBLOQ_TEST_GIT ?? "").split(delimiter).filter(Boolean)].map((binary) => ({ binary, name: versionOf(binary) }));

/** Whether the git on PATH is this version or a later one. */
export function gitAtLeast(major: number, minor: number): boolean {
  const [, a = "0", b = "0"] = /(\d+)\.(\d+)/.exec(gits[0]!.name) ?? [];
  return Number(a) > major || (Number(a) === major && Number(b) >= minor);
}

/** Declares these rows once for every git. */
export function onEveryGit(rows: () => void): void {
  describe.each(gits)("$name", ({ binary, name }) => {
    const path = process.env.PATH;
    beforeEach(() => {
      if (binary !== "git") process.env.PATH = `${dirname(binary)}${delimiter}${path ?? ""}`;
      expect(versionOf("git"), "the git that this row runs").toBe(name);
    });
    afterEach(() => { process.env.PATH = path; });
    rows();
  });
}
