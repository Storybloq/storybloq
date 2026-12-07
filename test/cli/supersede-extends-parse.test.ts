/**
 * Codex N1 on the 1.20 landing: the end-to-end `ruling supersede --extends x,y`
 * row in array-options.e2e passes even if the value stayed one unsplit string,
 * because the second-relation gate refuses either form. This pins the parser:
 * the real yargs tree hands the supersede handler `extends: [x, y]`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yargs from "yargs";

const seen: Array<Record<string, unknown>> = [];
vi.mock("../../src/cli/commands/ruling.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/cli/commands/ruling.js")>();
  return {
    ...real,
    handleRulingSupersede: async (_id: string, args: Record<string, unknown>) => {
      seen.push(args);
      return { output: "stubbed" };
    },
  };
});

const { registerRulingCommand } = await import("../../src/cli/register.js");
const { initProject } = await import("../../src/core/init.js");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  seen.length = 0;
});

describe("Codex N1: ruling supersede --extends splits before the handler", () => {
  it("a comma list arrives as two ids; repeated flags arrive the same way", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "n1-extends-")));
    dirs.push(root);
    await initProject(root, { name: "n1" });
    const x = "r-aaaaaaaaaaaaaaaa";
    const y = "r-bbbbbbbbbbbbbbbb";
    const origCwd = process.cwd();
    const origOut = process.stdout.write;
    const origExit = process.exitCode;
    (process.stdout.write as unknown) = () => true;
    try {
      process.chdir(root);
      for (const ext of [[`${x},${y}`], [x, y]]) {
        const args = ["ruling", "supersede", "r-cccccccccccccccc", "--text", "Use the new rule.", "--attribution", "owner-direct",
          "--date", "2026-12-06", "--client-task-id", "n1", ...ext.flatMap((e) => ["--extends", e])];
        await registerRulingCommand(yargs(args)).exitProcess(false).fail(false).parseAsync();
      }
    } finally {
      process.stdout.write = origOut;
      process.chdir(origCwd);
      process.exitCode = origExit;
    }
    expect(seen.map((a) => a.extends)).toEqual([[x, y], [x, y]]);
  });
});
