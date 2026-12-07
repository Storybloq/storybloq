/**
 * ISS-1432 and T-576: the shape every land JSON report has, shared by the land
 * e2e files. A close's receipt is in-closing-commit and names the closing
 * commit, which the report also carries at its top level.
 */
import { expect } from "vitest";

export interface Run { status: number | null; stdout: string; stderr: string }

export type Data = Record<string, unknown> & {
  status: string; sha: string; repo: string | null; boardRoot: string | null; remote: string; remoteUrl: string | null;
  branch: string; priorTip: string | null; steps: { step: string; number: number; outcome: string; detail?: string }[];
  held?: { step: string; number: number; reason: string; outcomeUnknown: boolean };
  receipt: { status: string; item?: string; reason?: string; error?: string; entry?: Record<string, unknown> };
  git?: { path: string; state: string }[]; gitCommit?: unknown; gitUnavailable?: { reason: string };
};

export function data(run: Run): Data {
  return (JSON.parse(run.stdout) as { data: Data }).data;
}

export function expectTyped(d: Data): void {
  expect(["landed", "held"]).toContain(d.status);
  expect(typeof d.sha).toBe("string");
  expect(typeof d.remote).toBe("string");
  expect(typeof d.branch).toBe("string");
  expect(d.repo === null || typeof d.repo === "string").toBe(true);
  expect(d.boardRoot === null || typeof d.boardRoot === "string").toBe(true);
  expect(d.remoteUrl === null || typeof d.remoteUrl === "string").toBe(true);
  expect(d.priorTip === null || typeof d.priorTip === "string").toBe(true);
  for (const s of d.steps) {
    expect(typeof s.step).toBe("string");
    expect(typeof s.number).toBe("number");
    expect(["passed", "skipped", "held"]).toContain(s.outcome);
  }
  if (d.status === "held") {
    expect(typeof d.held?.reason).toBe("string");
    expect(typeof d.held?.outcomeUnknown).toBe("boolean");
  } else {
    expect(d.held).toBeUndefined();
  }
  expect(["not-requested", "not-attempted", "written", "failed", "in-closing-commit"]).toContain(d.receipt.status);
  if (d.receipt.status === "in-closing-commit") {
    expect(typeof d.receipt.item).toBe("string");
    expect((d.receipt as { closingCommit?: unknown }).closingCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(d.closingCommit).toBe((d.receipt as { closingCommit?: unknown }).closingCommit);
  }
}
