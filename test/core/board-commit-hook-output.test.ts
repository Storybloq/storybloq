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
async function outcomeOf(body: string, bytes?: Buffer) {
  const { root } = await makeProjectRepo();
  if (bytes) writeFileSync(join(root, ".git", "said"), bytes);
  installHook(root, "pre-commit", `${body}\nexit 1`);
  const { context } = await runWithBoardWriteContext("issue create", true, async () => {
    const abs = join(root, REL);
    writeFileSync(abs, '{"id":"ISS-001"}\n');
    recordBoardTarget(abs, "write");
  });
  const report = await reportBoardWrite(context);
  return { outcome: report.gitCommit![0]!, lines: report.lines };
}

/** The outcome when the hook's output is exactly these bytes. */
const outcomeOfBytes = (...parts: Array<string | Buffer>) =>
  outcomeOf("cat .git/said >&2", Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p) : p))));

/** What is kept of a hook's output: its first and its last 64 KiB. */
const KEPT = 64 * 1024;
const FINDING = "ISS-001.json:4 generic-api-key";
const NOTE_CUT = (last: string) => `${REL} written and NOT committed; git's output, last ${last} (earlier output left out):`;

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

  it("1,000 lines stay within the bound, end with the last line, and say how many were left out", async () => {
    const { outcome, lines } = await outcomeOf("awk 'BEGIN { for (i = 1; i <= 1000; i++) print \"finding \" i }' >&2");
    const output = outcome.output!;
    expect(output.lines).toHaveLength(MAX_LINES);
    expect(output.lines.at(-1)).toBe("finding 1000");
    expect(output.lines[0]).toBe("finding 981");
    expect(output.omittedLines).toBe(980);
    expect(lines).toContain(`Git: ${REL} written and NOT committed; git's output, last 20 lines (980 earlier left out):`);
  });

  it("long lines are capped, and the excerpt stays within its byte bound", async () => {
    const { outcome } = await outcomeOf("awk 'BEGIN { for (i = 1; i <= 30; i++) { s = i \" \"; for (j = 0; j < 500; j++) s = s \"\u00e9\"; print s } }' >&2");
    const output = outcome.output!;
    expect(output.lines.length).toBeGreaterThan(0);
    expect(output.omittedLines).toBe(30 - output.lines.length);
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

  it("output too long to keep whole ends with its last lines and never claims a count", async () => {
    const { outcome, lines } = await outcomeOf("awk 'BEGIN { for (i = 1; i <= 100000; i++) print \"finding \" i }' >&2");
    const output = outcome.output!;
    expect(outcome.reason).toBe("commit failed: finding 1");
    expect(output.lines).toEqual(Array.from({ length: MAX_LINES }, (_, i) => `finding ${99981 + i}`));
    expect(output.omittedLines).toBeNull();
    expect(lines).toContain(`Git: ${NOTE_CUT("20 lines")}`);
  });

  describe("output too long to keep whole", () => {
    /** `line` and blank lines, `size` bytes together. */
    const padded = (line: string, size: number) => `${line}\n${`${" ".repeat(99)}\n`.repeat(1000)}`.slice(0, size - 1) + "\n";

    it("a finding that starts exactly where the kept end starts is kept whole", async () => {
      const { outcome } = await outcomeOfBytes("scanner 9.1\n", padded(FINDING, KEPT));
      expect(outcome.output).toEqual({ lines: [FINDING], omittedLines: null });
      expect(outcome.note).toBe(NOTE_CUT("line"));
    });

    it("a finding that starts just before it is shown as a cut line, never dropped", async () => {
      const { outcome } = await outcomeOfBytes("scanner 9.1\n", padded(FINDING, KEPT + 9));
      expect(outcome.output).toEqual({ lines: [`...${FINDING.slice(8)}`], omittedLines: null });
    });

    it("a line whose start is gone is left out when whole lines follow it", async () => {
      const { outcome } = await outcomeOfBytes("scanner 9.1\n", "x".repeat(KEPT), `\n${FINDING}\n`);
      expect(outcome.reason).toBe("commit failed: scanner 9.1");
      expect(outcome.output).toEqual({ lines: [FINDING], omittedLines: null });
    });

    for (const [name, end] of [["with", "\n"], ["without", ""]] as const) {
      it(`one last line longer than what is kept, ${name} a newline, shows its end`, async () => {
        const { outcome } = await outcomeOfBytes("scanner 9.1\n", "x".repeat(KEPT * 2), FINDING, end);
        expect(outcome.reason).toBe("commit failed: scanner 9.1");
        expect(outcome.output!.lines).toHaveLength(1);
        expect(outcome.output!.lines[0]).toMatch(/^\.\.\.x+ISS-001\.json:4 generic-api-key$/);
        expect([...outcome.output!.lines[0]!]).toHaveLength(200);
      });
    }

    it("a character split where the kept end starts leaves no broken character behind", async () => {
      // 4 bytes each: with one byte more, every split of the first one is met by one of these.
      for (const shift of [0, 1, 2, 3]) {
        const { outcome } = await outcomeOfBytes("scanner 9.1\n", "\u{1F600}".repeat(40), " ".repeat(KEPT - 100 + shift));
        expect(outcome.output!.lines).toHaveLength(1);
        expect(outcome.output!.lines[0]).toMatch(/^\.\.\.(\u{1F600})+$/u);
      }
    });

    it("an oversized banner stays out of the reason and of the reply", async () => {
      const { outcome, lines } = await outcomeOfBytes("b".repeat(60 * 1024), `\n${FINDING}\n`);
      expect(outcome.reason).toBe(`commit failed: ${"b".repeat(197)}...`);
      expect(outcome.output).toEqual({ lines: [`${"b".repeat(197)}...`, FINDING], omittedLines: 0 });
      expect(lines).toContain(`Git:   ${FINDING}`);
      expect(lines.join("\n").length).toBeLessThan(1024);
    });

    const INVISIBLE = "\x1b[2K\x1b[0m\r\n\u00a0\u2003\u200b\r\n".repeat(6000);

    it("lines with nothing to see on them are no lines, whatever they are made of", async () => {
      const { outcome } = await outcomeOfBytes("scanner 9.1\r\n", INVISIBLE, FINDING);
      expect(outcome.reason).toBe("commit failed: scanner 9.1");
      expect(outcome.output).toEqual({ lines: [FINDING], omittedLines: null });
    });

    it("one line to see among them is a one-line refusal", async () => {
      const { outcome, lines } = await outcomeOfBytes(INVISIBLE, "hook says no");
      expect(outcome).not.toHaveProperty("output");
      expect(outcome).not.toHaveProperty("note");
      expect(lines).toEqual([`Git: ${REL} staged`, "Git: commit skipped (commit failed: hook says no)"]);
    });
  });

  it("a one-line refusal reads as it always did, however long", async () => {
    const long = "n".repeat(5000);
    expect((await outcomeOf(`echo '${long}' >&2`)).lines).toEqual([`Git: ${REL} staged`, `Git: commit skipped (commit failed: ${long})`]);
    const { outcome, lines } = await outcomeOf("echo 'hook says no' >&2");
    expect(outcome).not.toHaveProperty("output");
    expect(outcome).not.toHaveProperty("note");
    expect(lines).toEqual([`Git: ${REL} staged`, "Git: commit skipped (commit failed: hook says no)"]);
  });
});
