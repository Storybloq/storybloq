/**
 * T-567 W1 to W3: the answer-shape gate refuses before any write, on the real
 * registered MCP tools with commit:true in a scratch git repo. Create,
 * propose and checkpoint resolve are each refused, and the files, the cited
 * item, the checkpoint, `git status`, the index and HEAD are all unchanged.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { captureTools, cleanupTempDirs, git, headSha, indexEntries, isolateGit, makeProjectRepo, porcelain } from "./board-git-fixtures.js";
import { handleCheckpointEnable } from "../../src/cli/commands/checkpoint.js";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });

const WHO = { attribution: "owner-direct", date: "2026-11-12", clientTaskId: "t567-w" };

/** Every file under .story with its bytes, so any write shows. */
function storyBytes(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[p.slice(root.length + 1)] = readFileSync(p, "utf-8");
    }
  };
  walk(join(root, ".story"));
  return out;
}

function snapshot(root: string) {
  return { files: storyBytes(root), status: porcelain(root), index: indexEntries(root), head: headSha(root) };
}

async function board() {
  const { root } = await makeProjectRepo();
  await handleCheckpointEnable("md", root);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "enable checkpoints");
  const tools = captureTools(root);
  const ticket = await tools.call("storybloq_ticket_create", { title: "Cites the ruling", type: "task", phase: "p0", commit: true });
  expect(ticket.isError, ticket.text).toBe(false);
  return { root, tools };
}

describe("T-567 W1 to W3: a gate refusal writes nothing, with commit:true", () => {
  it("W1: create citing an item", async () => {
    const { root, tools } = await board();
    const before = snapshot(root);
    const reply = await tools.call("storybloq_ruling_create", { ...WHO, text: "yes.", cites: ["T-001"], commit: true });
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/ruling_context_required/);
    expect(snapshot(root)).toEqual(before);
  });

  it("W2: propose for an item", async () => {
    const { root, tools } = await board();
    const before = snapshot(root);
    const reply = await tools.call("storybloq_ruling_propose", { ...WHO, text: "Why X?", proposedFor: ["T-001"], commit: true });
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/ruling_text_question_shaped/);
    expect(snapshot(root)).toEqual(before);
  });

  it("W3: checkpoint resolve with a ruling on a checkpoint with no question", async () => {
    const { root, tools } = await board();
    const created = await tools.call("storybloq_checkpoint_create", {
      title: "Accept the importer", owner: "owner", kind: "acceptance", criteria: "Handles the March export", evidenceRefs: [], phase: "p0", commit: true,
    });
    expect(created.isError, created.text).toBe(false);
    const id = /(T-\d+)/.exec(created.text)![1]!;
    const ticket = JSON.parse(readFileSync(join(root, ".story", "tickets", readdirSync(join(root, ".story", "tickets")).find((f) => readFileSync(join(root, ".story", "tickets", f), "utf-8").includes(`"${id}"`))!), "utf-8")) as {
      ownerCheckpoint: { generation: number; revision: number; digest: string };
    };
    const before = snapshot(root);
    const reply = await tools.call("storybloq_checkpoint_resolve", {
      id, generation: ticket.ownerCheckpoint.generation, revision: ticket.ownerCheckpoint.revision, digest: ticket.ownerCheckpoint.digest,
      response: "Approved.", artifactRef: "build-42", rulingAttribution: "owner-direct", clientTaskId: "t567-w", commit: true,
    });
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/ruling_context_required/);
    expect(snapshot(root)).toEqual(before);
  });
});
