/**
 * ISS-1544: when a git hook refuses a board commit, the caller is told what
 * the hook said, and that the board file is written and not committed. The
 * excerpt is the END of the hook's output, bounded, with no terminal codes.
 * Real hooks in real repositories, through the registered tools.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  captureTools, cleanupTempDirs, gitLines, headSha, installHook, isolateGit, makeProjectRepo,
} from "../mcp/board-git-fixtures.js";
import { runWithBoardWriteContext, recordBoardTarget } from "../../src/core/board-write-recorder.js";
import { reportBoardWrite } from "../../src/core/board-git-state.js";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });

const REL = ".story/issues/ISS-001.json";
const MAX_LINES = 20;
const MAX_BYTES = 2048;

/** One issue_create with commit: true, in a repository whose pre-commit hook runs `body` and refuses. */
async function refusedBy(body: string) {
  const { root } = await makeProjectRepo();
  installHook(root, "pre-commit", `${body}\nexit 1`);
  const before = headSha(root);
  const reply = await captureTools(root).call("storybloq_issue_create", { title: "T", severity: "low", impact: "none", commit: true });
  expect(reply.isError).toBe(false);
  expect(existsSync(join(root, REL))).toBe(true);
  expect(headSha(root)).toBe(before);
  return gitLines(reply.text);
}

/** The structured outcome of the same refusal, as every JSON reply carries it. */
async function outcomeOf(body: string) {
  const { root } = await makeProjectRepo();
  installHook(root, "pre-commit", `${body}\nexit 1`);
  const { context } = await runWithBoardWriteContext("issue create", true, async () => {
    const abs = join(root, REL);
    writeFileSync(abs, '{"id":"ISS-001"}\n');
    recordBoardTarget(abs, "write");
  });
  const report = await reportBoardWrite(context);
  return { outcome: report.gitCommit![0]!, lines: report.lines };
}

const SCANNER = "echo 'scanner 9.1' >&2\necho 'scanned 1 file' >&2\necho 'ISS-001.json:4 generic-api-key' >&2";

describe("a hook that refuses a board commit (ISS-1544)", () => {
  it("the reply carries the hook's last line and says the file is written and not committed", async () => {
    expect(await refusedBy(SCANNER)).toEqual([
      `Git: ${REL} staged`,
      "Git: commit skipped (commit failed: scanner 9.1)",
      `Git: ${REL} written and NOT committed; git's output:`,
      "Git:   scanner 9.1",
      "Git:   scanned 1 file",
      "Git:   ISS-001.json:4 generic-api-key",
    ]);
  });

  it("the JSON outcome carries the same excerpt beside the reason", async () => {
    const { outcome } = await outcomeOf(SCANNER);
    expect(outcome).toMatchObject({
      outcome: "skipped",
      reason: "commit failed: scanner 9.1",
      paths: [REL],
      note: `${REL} written and NOT committed; git's output:`,
      output: { lines: ["scanner 9.1", "scanned 1 file", "ISS-001.json:4 generic-api-key"], omittedLines: 0 },
    });
  });

  it("10,000 lines stay within the bound, end with the last line, and say how many were left out", async () => {
    const { outcome, lines } = await outcomeOf("awk 'BEGIN { for (i = 1; i <= 10000; i++) print \"finding \" i }' >&2");
    const output = outcome.output!;
    expect(output.lines).toHaveLength(MAX_LINES);
    expect(output.lines.at(-1)).toBe("finding 10000");
    expect(output.lines[0]).toBe("finding 9981");
    expect(output.omittedLines).toBe(9980);
    expect(lines).toContain(`Git: ${REL} written and NOT committed; git's output, last 20 lines (9980 earlier left out):`);
  });

  it("long lines are capped, and the excerpt stays within its byte bound", async () => {
    const { outcome } = await outcomeOf("awk 'BEGIN { for (i = 1; i <= 30; i++) { s = i \" \"; for (j = 0; j < 500; j++) s = s \"\u00e9\"; print s } }' >&2");
    const output = outcome.output!;
    expect(output.lines.length).toBeGreaterThan(0);
    expect(output.lines.length + output.omittedLines).toBe(30);
    expect(output.lines.at(-1)).toMatch(/^30 \u00e9+\.\.\.$/);
    for (const line of output.lines) expect([...line].length).toBeLessThanOrEqual(200);
    expect(output.lines.reduce((n, l) => n + Buffer.byteLength(l), 0)).toBeLessThanOrEqual(MAX_BYTES);
  });

  it("colour codes, links, cursor moves and carriage returns never reach the reply", async () => {
    const { outcome, lines } = await outcomeOf([
      "printf '\\033[31mFAIL\\033[0m secret found\\r\\n' >&2",
      "printf '\\033]8;;https://example.invalid\\007rule 12\\033]8;;\\007\\n' >&2",
      "printf 'progress 1\\rprogress 2\\033[2K\\n' >&2",
    ].join("\n"));
    expect(outcome.reason).toBe("commit failed: FAIL secret found");
    expect(outcome.output!.lines).toEqual(["FAIL secret found", "rule 12", "progress 1 progress 2"]);
    // eslint-disable-next-line no-control-regex
    expect(JSON.stringify(outcome) + lines.join("")).not.toMatch(/[\u0000-\u001f\u007f-\u009f]|\\u001b|\\r/);
  });

  it("a one-line refusal reads as it always did", async () => {
    const { outcome, lines } = await outcomeOf("echo 'hook says no' >&2");
    expect(outcome).not.toHaveProperty("output");
    expect(outcome).not.toHaveProperty("note");
    expect(lines).toEqual([`Git: ${REL} staged`, "Git: commit skipped (commit failed: hook says no)"]);
  });
});
