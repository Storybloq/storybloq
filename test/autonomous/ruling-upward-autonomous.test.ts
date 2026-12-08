/**
 * ISS-1429 commit 1, Codex M2 follow-up: the three autonomous instructions
 * that carry an item's cited rulings (plan-mode start in the guide, ISSUE_FIX,
 * and the issue sweep) resolve a node item's cited ROOT ruling, never "not
 * found". pick-ticket's row lives in test/cli/commands/ruling-upward.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { E2ECliFixture } from "../helpers/e2e-cli.js";
import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { handleAutonomousGuide } from "../../src/autonomous/guide.js";
import { IssueFixStage } from "../../src/autonomous/stages/issue-fix.js";
import { IssueSweepStage } from "../../src/autonomous/stages/issue-sweep.js";
import { StageContext } from "../../src/autonomous/stages/types.js";
import { loadProject } from "../../src/core/project-loader.js";
import { killSidecarsInRoot } from "./_sidecar-cleanup.js";

vi.setConfig({ testTimeout: 60_000 });
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
// T-577 B: every child of the built CLI runs under this file's isolated fixture (its own HOME, CODEX_HOME,
// STORYBLOQ_GLOBAL_DIR and XDG config, git escape variables removed), so the CLI's housekeeping can never reach a
// real user directory.
let fx: E2ECliFixture;
beforeAll(async () => { fx = await E2ECliFixture.create(); });
afterAll(async () => { await fx.cleanup(); });

const RULING_TEXT = "Use the shared cache for both apps.";
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) {
    killSidecarsInRoot(d);
    await rm(d, { recursive: true, force: true });
  }
});

const ok = (cwd: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf-8", env: fx.env({ STORYBLOQ_CLIENT_TASK_ID: "iss1429" }) });
  if (r.status !== 0) throw new Error(`${args.join(" ")}: ${r.stdout}${r.stderr}`);
  return r.stdout;
};
const git = (cwd: string, ...a: string[]) => spawnSync("git", ["-c", "user.email=t@t.t", "-c", "user.name=t", ...a], { cwd, encoding: "utf-8" });

/** An orchestrator, a node linked to it in a git repo, and a root ruling the node's T-001 and ISS-001 cite. */
async function federation(): Promise<{ node: string; rid: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "iss1429a-root-")));
  const node = await realpath(await mkdtemp(join(tmpdir(), "iss1429a-node-")));
  dirs.push(root, node);
  ok(root, "init", "--name", "root", "--type", "orchestrator");
  ok(node, "init", "--name", "health");
  ok(root, "node", "add", "health", "--path", node);
  ok(node, "node", "link", root);
  const rid = JSON.parse(ok(root, "ruling", "create", "--text", RULING_TEXT, "--context", "Which cache should the health app use?",
    "--attribution", "owner-direct", "--date", "2026-12-06", "--client-task-id", "iss1429", "--format", "json")).data.id as string;
  ok(node, "ticket", "create", "--title", "Wire the cache", "--type", "task", "--description", "x", "--cites-ruling", rid);
  ok(node, "issue", "create", "--title", "Cache misses on wake", "--severity", "low", "--impact", "x", "--cites-ruling", rid);
  git(node, "init", "-q", "-b", "main");
  git(node, "add", "-A");
  git(node, "commit", "-qm", "fixture");
  return { node, rid };
}

function sessionState(extra: Record<string, unknown>) {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1, sessionId: "00000000-0000-0000-0000-000000001429", recipe: "coding", revision: 1, status: "active",
    reviews: { plan: [], code: [] }, completedTickets: [], finalizeCheckpoint: null,
    git: { branch: "main", mergeBase: "abc123", expectedHead: "abc123" },
    lease: { workspaceId: "test", lastHeartbeat: now, expiresAt: now },
    contextPressure: { level: "low", guideCallCount: 0, ticketsCompleted: 0, compactionCount: 0, eventsLogBytes: 0 },
    pendingProjectMutation: null, resumeFromRevision: null, preCompactState: null, compactPending: false, compactPreparedAt: null,
    resumeBlocked: false, terminationReason: null, waitingForRetry: false, lastGuideCall: now, startedAt: now, guideCallCount: 1,
    config: { maxTicketsPerSession: 0, compactThreshold: "high", reviewBackends: ["codex", "agent"] },
    filedDeferrals: [], pendingDeferrals: [], deferralsUnfiled: false,
    ...extra,
  };
}
const RECIPE = {
  id: "coding", pipeline: ["PICK_TICKET", "PLAN", "PLAN_REVIEW", "IMPLEMENT", "CODE_REVIEW", "FINALIZE", "COMPLETE"],
  postComplete: [], stages: {}, dirtyFileHandling: "block",
  defaults: { maxTicketsPerSession: 0, compactThreshold: "high", reviewBackends: ["codex", "agent"] },
};

function expectResolved(text: string, rid: string): void {
  expect(text).toContain(rid);
  expect(text).toContain(RULING_TEXT);
  expect(text).not.toContain("not found");
}

describe("ISS-1429: autonomous instructions on a node carry a cited root ruling", () => {
  it("the guide's plan-mode start (guide.ts, the PLAN instruction at session start)", async () => {
    const { node, rid } = await federation();
    const result = await handleAutonomousGuide(node, { action: "start", sessionId: null, mode: "plan", ticketId: "T-001" });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    expectResolved(JSON.stringify(result.content), rid);
  });

  it("ISSUE_FIX's instruction (stages/issue-fix.ts)", async () => {
    const { node, rid } = await federation();
    const state = sessionState({ state: "ISSUE_FIX", currentIssue: { id: "ISS-001", title: "Cache misses on wake", severity: "low" } });
    const ctx = new StageContext(node, join(node, ".story", "sessions", "s"), state as never, RECIPE as never);
    const entered = await new IssueFixStage().enter(ctx);
    expectResolved(JSON.stringify(entered), rid);
  });

  it("the issue sweep's instruction (stages/issue-sweep.ts instructionFor)", async () => {
    const { node, rid } = await federation();
    const { state } = await loadProject(node);
    const issue = state.issues.find((i) => i.citesRulings?.includes(rid))!;
    const stage = new IssueSweepStage() as unknown as { instructionFor(issue: unknown, n: number, root: string): string };
    expectResolved(stage.instructionFor(issue, 1, node), rid);
  });
});
