/**
 * ISS-1538: a board commit's subject says what the command did. A command that
 * writes several files names the record it acted on with its verb and counts
 * the rest; it never gives that verb to a file it only touched on the way.
 * Every row reads the subject of a real commit in a real repository.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { chmodSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  captureTools, cleanupTempDirs, git, headFiles, isolateGit, makeProjectRepo, type CapturedTools,
} from "../mcp/board-git-fixtures.js";
import { recordBoardTarget, recordPrimaryTarget, runWithBoardWriteContext } from "../../src/core/board-write-recorder.js";
import { reportBoardWrite } from "../../src/core/board-git-state.js";
import { handlePhaseCreate, handlePhaseDelete } from "../../src/cli/commands/phase.js";
import { handleLessonCreate } from "../../src/cli/commands/lesson.js";
import { handleTicketMove } from "../../src/cli/commands/move.js";
import { writeArrangementUnlocked } from "../../src/core/arrangement-loader.js";
import { coordinateDuet, rebindArrangement, rotateArrangement } from "../../src/core/duet-coordination.js";
import { createJourney, JOURNEY_MIN_CLI_VERSION } from "../../src/core/journey-write.js";
import { teamSetup } from "../../src/core/team-setup.js";
import type { DuetOperation } from "../../src/models/duet.js";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { vi.unstubAllEnvs(); restoreGit(); cleanupTempDirs(); });

const WHO = { attribution: "owner-direct", date: "2026-12-25", clientTaskId: "iss1538" };
const subject = (cwd: string) => git(cwd, "log", "-1", "--format=%s").trim();

function commitAll(root: string, message: string): void {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
}

async function ok(tools: CapturedTools, name: string, args: Record<string, unknown>): Promise<string> {
  const reply = await tools.call(name, args);
  expect(reply.isError, reply.text).toBe(false);
  return reply.text;
}

/** The sole ruling record on the board. */
function rulingId(root: string): string {
  const files = readdirSync(join(root, ".story", "rulings"));
  expect(files).toHaveLength(1);
  return files[0]!.replace(/\.json$/, "");
}

async function withIssue() {
  const { root } = await makeProjectRepo();
  const tools = captureTools(root);
  await ok(tools, "storybloq_issue_create", { title: "Cited", severity: "low", impact: "none", commit: true });
  return { root, tools };
}

/** Runs one command as the CLI does, with --commit, and returns its report. */
async function committed(tool: string, run: () => Promise<unknown>) {
  const { context } = await runWithBoardWriteContext(tool, true, run);
  const report = await reportBoardWrite(context);
  return report.gitCommit ?? [];
}

describe("the commit subject names the record the command acted on (ISS-1538)", () => {
  it("ruling create that cites an issue: the ruling is created, the issue is only counted", async () => {
    const { root, tools } = await withIssue();
    await ok(tools, "storybloq_ruling_create", { ...WHO, text: "Ship it behind the flag", context: "How does the import screen ship?", cites: ["ISS-001"], commit: true });
    const id = rulingId(root);
    expect(headFiles(root)).toEqual([".story/issues/ISS-001.json", `.story/rulings/${id}.json`]);
    expect(subject(root)).toBe(`docs(story): ${id} created; 1 other file changed`);
    expect(subject(root)).not.toContain("ISS-001");
  });

  it("ruling create that cites two items counts both", async () => {
    const { root, tools } = await withIssue();
    await ok(tools, "storybloq_ticket_create", { title: "Also cited", type: "task", phase: "p0", commit: true });
    await ok(tools, "storybloq_ruling_create", { ...WHO, text: "Ship it behind the flag", context: "How does the import screen ship?", cites: ["ISS-001", "T-001"], commit: true });
    expect(subject(root)).toBe(`docs(story): ${rulingId(root)} created; 2 other files changed`);
  });

  it("a command that writes one file keeps its subject", async () => {
    const { root, tools } = await withIssue();
    expect(subject(root)).toBe("docs(story): ISS-001 created");
    await ok(tools, "storybloq_ruling_create", { ...WHO, text: "Ship it behind the flag", context: "How does the import screen ship?", commit: true });
    expect(subject(root)).toBe(`docs(story): ${rulingId(root)} created`);
  });

  it("ruling accept: the ruling is accepted, the item it was proposed for is counted", async () => {
    const { root, tools } = await withIssue();
    await ok(tools, "storybloq_ruling_propose", { ...WHO, text: "Ship it behind the flag", context: "How does the import screen ship?", proposedFor: ["ISS-001"], commit: true });
    const id = rulingId(root);
    expect(subject(root)).toBe(`docs(story): ${id} proposed`);
    const shown = await ok(tools, "storybloq_ruling_get", { id });
    const revision = /[0-9a-f]{64}/.exec(shown)?.[0];
    expect(revision, shown).toBeDefined();
    await ok(tools, "storybloq_ruling_accept", { id, revision, attribution: WHO.attribution, date: WHO.date, clientTaskId: WHO.clientTaskId, commit: true });
    expect(subject(root)).toBe(`docs(story): ${id} accepted; 1 other file changed`);
  });

  describe("checkpoints", () => {
    async function checkpoint(extra: Record<string, unknown>) {
      const { root } = await makeProjectRepo();
      const path = join(root, ".story", "config.json");
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf-8")), schemaVersion: 5 }, null, 2) + "\n");
      commitAll(root, "checkpoints on");
      const tools = captureTools(root);
      await ok(tools, "storybloq_checkpoint_create", { title: "Owner call", owner: "owner", evidenceRefs: [], phase: "p0", commit: true, ...extra });
      const ticket = JSON.parse(readFileSync(join(root, ".story", "tickets", "T-001.json"), "utf-8")) as {
        ownerCheckpoint: { generation: number; revision: number; digest: string };
      };
      const { generation, revision, digest } = ticket.ownerCheckpoint;
      return { root, tools, expected: { id: "T-001", generation, revision, digest } };
    }

    it("resolve that also records a ruling: the checkpoint is resolved, the ruling is counted", async () => {
      const { root, tools, expected } = await checkpoint({ kind: "decision", question: "Ship it?" });
      await ok(tools, "storybloq_checkpoint_resolve", {
        ...expected, response: "Ship it behind the flag", rulingAttribution: "owner-direct", clientTaskId: WHO.clientTaskId, commit: true,
      });
      expect(headFiles(root)).toHaveLength(2);
      expect(subject(root)).toBe("docs(story): T-001 resolved; 1 other file changed");
    });

    it("evidence: the checkpoint takes the verb, the copied file is counted", async () => {
      const { root, tools, expected } = await checkpoint({ kind: "acceptance", criteria: "The demo prints the greeting", evidenceMode: "immutable" });
      writeFileSync(join(root, "demo.txt"), "shown\n");
      await ok(tools, "storybloq_checkpoint_evidence", { ...expected, file: "demo.txt", commit: true });
      expect(headFiles(root)).toHaveLength(2);
      expect(subject(root)).toBe("docs(story): T-001 evidence added; 1 other file changed");
    });
  });

  describe("phase delete --reassign", () => {
    async function board() {
      const { root } = await makeProjectRepo();
      await handlePhaseCreate({ id: "p1", name: "P1", label: "P1", description: "d", after: "p0", atStart: false }, "md", root);
      await ok(captureTools(root), "storybloq_ticket_create", { title: "Moves", type: "task", phase: "p1" });
      commitAll(root, "setup");
      return root;
    }

    it("never says the moved ticket was deleted", async () => {
      const root = await board();
      await committed("phase delete", () => handlePhaseDelete("p1", "p0", "md", root));
      expect(headFiles(root)).toEqual([".story/roadmap.json", ".story/tickets/T-001.json"]);
      expect(subject(root)).toBe("docs(story): roadmap deleted; 1 other file changed");
    });

    it("a repository that holds only the moved ticket says it changed", async () => {
      const root = await board();
      const tickets = join(root, ".story", "tickets");
      git(tickets, "init", "-q", "-b", "main");
      commitAll(tickets, "tickets");
      const outcomes = await committed("phase delete", () => handlePhaseDelete("p1", "p0", "md", root));
      expect(outcomes.map((o) => o.outcome)).toEqual(["committed", "committed"]);
      expect(subject(tickets)).toBe("docs(story): T-001 changed");
      expect(subject(root)).toBe("docs(story): roadmap deleted");
    });
  });

  describe("arrangements", () => {
    const id = "a-0123456789abcdef";
    const pen = { client: "codex" as const, id: "pen-task" };
    const worker = { client: "codex" as const, id: "worker-task" };

    async function arranged() {
      vi.stubEnv("STORYBLOQ_CLIENT", "codex");
      vi.stubEnv("CODEX_THREAD_ID", "");
      const { root } = await makeProjectRepo();
      await writeArrangementUnlocked({
        id, lifecycle: "active", bounds: ["ISS-001"],
        parties: [
          { role: "pen", client: pen.client, identityAnchor: pen.id },
          { role: "worker", client: worker.client, identityAnchor: worker.id },
        ],
        gates: [], unreachability: { onIrreversibleWork: "hold" },
        createdDate: "2026-12-25", updatedAt: "2026-12-25T00:00:00.000Z",
      } as never, root);
      commitAll(root, "arrangement");
      return root;
    }

    async function coordinated() {
      const root = await arranged();
      const session = randomUUID();
      let revision = 0;
      let nonce = "";
      const call = async (op: Record<string, unknown>) => {
        const result = await coordinateDuet(root, { id, clientTaskId: pen.id, expectedSessionId: session, expectedRevision: revision, ...op } as DuetOperation) as { state: { revision: number; nonce: string } };
        revision = result.state.revision;
        nonce = result.state.nonce;
      };
      await call({ action: "start", expectedSessionId: null, newSessionId: session, mode: "native-return" });
      await call({
        action: "receipt",
        receipt: { id: "hello", nonce, direction: "worker-to-manager", source: worker, destination: pen, mode: "native-return", senderTool: "sender", collectionTool: null, observedAt: new Date().toISOString() },
      });
      await call({ action: "assign", assignment: { id: "work-1", scope: "Scope", allowedActions: ["read"], acceptance: ["Done"], nextGate: "pen review" } });
      commitAll(root, "coordinated");
      return root;
    }

    it("rotate: the arrangement that ended is rotated, its successor is counted", async () => {
      const root = await coordinated();
      const outcomes = await committed("arrangement rotate", () => rotateArrangement(root, id, pen.id));
      expect(outcomes.map((o) => o.outcome)).toEqual(["committed"]);
      expect(headFiles(root)).toHaveLength(2);
      expect(subject(root)).toBe(`docs(story): ${id} rotated; 1 other file changed`);
    });

    it("rebind: the arrangement that was rebound takes the verb, its successor is counted", async () => {
      const root = await arranged();
      const outcomes = await committed("arrangement rebind", () => rebindArrangement(root, id, {
        role: "pen", to: "new-pen", evidence: "The owner ruled the pen task gone", clientTaskId: "new-pen",
      } as never));
      expect(outcomes.map((o) => o.outcome)).toEqual(["committed"]);
      expect(headFiles(root)).toHaveLength(2);
      expect(subject(root)).toBe(`docs(story): ${id} rebound; 1 other file changed`);
    });

    it("coordinate commits only the arrangement, under its own id", async () => {
      const root = await arranged();
      const session = randomUUID();
      await committed("arrangement coordinate", () => coordinateDuet(root, {
        id, clientTaskId: pen.id, expectedSessionId: null, expectedRevision: 0, action: "start", newSessionId: session, mode: "native-return",
      } as DuetOperation));
      expect(headFiles(root)).toEqual([`.story/arrangements/${id}.json`]);
      expect(subject(root)).toBe(`docs(story): ${id} coordinated`);
    });

    it("close: the arrangement is updated, the released item is counted", async () => {
      const root = await arranged();
      const tools = captureTools(root);
      await ok(tools, "storybloq_issue_create", { title: "Earmarked", severity: "low", impact: "none" });
      const path = join(root, ".story", "issues", "ISS-001.json");
      const earmark = { stage: "reserved", reservedBy: pen, arrangementId: id, since: new Date().toISOString(), holderRole: "worker", holderSession: null };
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf-8")), earmark }, null, 2) + "\n");
      commitAll(root, "earmark");
      await ok(tools, "storybloq_arrangement_update", { id, lifecycle: "closed", commit: true });
      expect(headFiles(root)).toEqual([`.story/arrangements/${id}.json`, ".story/issues/ISS-001.json"]);
      expect(subject(root)).toBe(`docs(story): ${id} updated; 1 other file changed`);
    });
  });

  it("journey create in a team board: the journey is created, whatever else is published with it", async () => {
    const { root } = await makeProjectRepo();
    const path = join(root, ".story", "config.json");
    const edit = (extra: Record<string, unknown>) =>
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf-8")), ...extra }, null, 2) + "\n");
    edit({ team: { enabled: true } });
    await teamSetup(root);
    edit({ journeyMinCliVersion: JOURNEY_MIN_CLI_VERSION });
    // Set up again by a build that knows journeys: their block in the tracked
    // attributes file is on disk, and not committed yet.
    const attributes = join(root, ".story", ".gitattributes");
    const current = readFileSync(attributes, "utf-8");
    writeFileSync(attributes, current.split("\n").filter((l) => !/journey/i.test(l)).join("\n"));
    commitAll(root, "team");
    writeFileSync(attributes, current);
    let id = "";
    await committed("journey create", async () => { id = (await createJourney(root, { title: "Sign in works", scope: "release" }, { running: "1.20.0" })).id; });
    expect(headFiles(root)).toEqual([".story/.gitattributes", `.story/journeys/${id}.json`]);
    expect(subject(root)).toBe(`docs(story): ${id} created; 1 other file changed`);
  });

  describe("a record that is not in the commit never lends its verb to one that is", () => {
    it("ruling create with ignored rulings: the cited issue changed, it was not created", async () => {
      const { root, tools } = await withIssue();
      writeFileSync(join(root, ".gitignore"), ".story/rulings/\n");
      commitAll(root, "rulings stay local");
      await ok(tools, "storybloq_ruling_create", { ...WHO, text: "Ship it behind the flag", context: "How does the import screen ship?", cites: ["ISS-001"], commit: true });
      expect(headFiles(root)).toEqual([".story/issues/ISS-001.json"]);
      expect(subject(root)).toBe("docs(story): ISS-001 changed");
    });

    /** A command that acts on one issue and touches others, with the primary's bytes chosen by the row. */
    async function touching(primary: { rewritten: boolean; recorded: boolean }) {
      const { root, tools } = await withIssue();
      await ok(tools, "storybloq_issue_create", { title: "Second", severity: "low", impact: "none", commit: true });
      await ok(tools, "storybloq_issue_create", { title: "Third", severity: "low", impact: "none", commit: true });
      const file = (id: string) => join(root, ".story", "issues", `${id}.json`);
      const rewrite = (id: string) => writeFileSync(file(id), JSON.stringify({ ...JSON.parse(readFileSync(file(id), "utf-8")), impact: "more" }, null, 2) + "\n");
      const outcomes = await committed("ruling create", async () => {
        recordPrimaryTarget(file("ISS-001"));
        if (primary.rewritten) rewrite("ISS-001");
        if (primary.recorded) recordBoardTarget(file("ISS-001"), "write");
        for (const id of ["ISS-002", "ISS-003"]) { rewrite(id); recordBoardTarget(file(id), "write"); }
      });
      expect(outcomes.map((o) => o.outcome)).toEqual(["committed"]);
      return root;
    }

    it("a primary written with the bytes it already had: the files that changed say so, and only they are counted", async () => {
      const root = await touching({ rewritten: false, recorded: true });
      expect(headFiles(root)).toEqual([".story/issues/ISS-002.json", ".story/issues/ISS-003.json"]);
      expect(subject(root)).toBe("docs(story): ISS-002 changed; 1 other file changed");
    });

    it("a primary that was named and never recorded: the recorded files changed", async () => {
      const root = await touching({ rewritten: true, recorded: false });
      expect(headFiles(root)).toEqual([".story/issues/ISS-002.json", ".story/issues/ISS-003.json"]);
      expect(subject(root)).toBe("docs(story): ISS-002 changed; 1 other file changed");
    });

    it("the primary's repository refuses and the other one commits: only the neutral verb is written", async () => {
      const { root } = await makeProjectRepo();
      await handlePhaseCreate({ id: "p1", name: "P1", label: "P1", description: "d", after: "p0", atStart: false }, "md", root);
      await ok(captureTools(root), "storybloq_ticket_create", { title: "Moves", type: "task", phase: "p1" });
      commitAll(root, "setup");
      const tickets = join(root, ".story", "tickets");
      git(tickets, "init", "-q", "-b", "main");
      commitAll(tickets, "tickets");
      const hook = join(root, ".git", "hooks", "pre-commit");
      writeFileSync(hook, "#!/bin/sh\necho 'not today' >&2\nexit 1\n");
      chmodSync(hook, 0o755);
      const outcomes = await committed("phase delete", () => handlePhaseDelete("p1", "p0", "md", root));
      expect(outcomes.map((o) => o.outcome).sort()).toEqual(["committed", "skipped"]);
      expect(subject(root)).toBe("setup");
      expect(subject(tickets)).toBe("docs(story): T-001 changed");
    });
  });

  describe("lesson create that supersedes another", () => {
    const lesson = { title: "Second", content: "What we know now", context: "How we learned it", source: "manual" };

    async function withLesson() {
      const { root } = await makeProjectRepo();
      const tools = captureTools(root);
      await ok(tools, "storybloq_lesson_create", { ...lesson, title: "First", commit: true });
      expect(subject(root)).toBe("docs(story): L-001 created");
      return { root, tools };
    }

    it("the new lesson is created, the one it replaces is counted", async () => {
      const { root, tools } = await withLesson();
      await ok(tools, "storybloq_lesson_create", { ...lesson, supersedes: "L-001", commit: true });
      expect(headFiles(root)).toEqual([".story/lessons/L-001.json", ".story/lessons/L-002.json"]);
      expect(subject(root)).toBe("docs(story): L-002 created; 1 other file changed");
    });

    it("only the replaced lesson can be committed: it changed, it was not created", async () => {
      const { root } = await withLesson();
      writeFileSync(join(root, ".gitignore"), ".story/lessons/L-002.json\n");
      commitAll(root, "the next lesson stays local");
      await committed("lesson create", () => handleLessonCreate({ ...lesson, supersedes: "L-001" }, "md", root));
      expect(headFiles(root)).toEqual([".story/lessons/L-001.json"]);
      expect(subject(root)).toBe("docs(story): L-001 changed");
    });
  });

  it("ticket move that first ranks the other tickets: the moved ticket takes the verb", async () => {
    const { root } = await makeProjectRepo();
    const tools = captureTools(root);
    for (const title of ["One", "Two", "Three"]) await ok(tools, "storybloq_ticket_create", { title, type: "task", phase: "p0" });
    commitAll(root, "tickets");
    await committed("ticket move", () => handleTicketMove("T-003", root, { before: "T-001" }));
    expect(headFiles(root)).toEqual([".story/tickets/T-001.json", ".story/tickets/T-002.json", ".story/tickets/T-003.json"]);
    expect(subject(root)).toBe("docs(story): T-003 moved; 2 other files changed");
  });
});
