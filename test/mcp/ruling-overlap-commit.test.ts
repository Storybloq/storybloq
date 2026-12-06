/**
 * T-567 commit 5, W rows on the real registered MCP tools with commit:true in
 * a scratch git repo. An overlap refusal on create, propose, checkpoint
 * resolve and accept writes nothing: the files, `git status`, the index and
 * HEAD are unchanged (W1 to W3 for this gate). W4: each success commits
 * exactly its own files and leaves the tree clean.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureTools, cleanupTempDirs, git, headFiles, headSha, indexEntries, isolateGit, makeProjectRepo, porcelain } from "./board-git-fixtures.js";
import { handleCheckpointEnable } from "../../src/cli/commands/checkpoint.js";
import { loadRulingsSafe } from "../../src/core/ruling-loader.js";
import { payloadDigest } from "../../src/core/ruling-lifecycle.js";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });

const WHO = { attribution: "owner-direct", date: "2026-11-12", clientTaskId: "t567-w" };
const TEXT = "Keep every log line free of customer ids, always";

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

/** The tracked file for an item, whichever naming form it has. */
function itemFile(root: string, kind: "tickets" | "rulings", id: string): string {
  const dir = join(root, ".story", kind);
  const name = readdirSync(dir).find((f) => {
    const j = JSON.parse(readFileSync(join(dir, f), "utf-8")) as { id: string; displayId?: string };
    return j.id === id || j.displayId === id;
  });
  if (!name) throw new Error(`no ${kind} file for ${id}`);
  return `.story/${kind}/${name}`;
}

async function board() {
  const { root } = await makeProjectRepo();
  await handleCheckpointEnable("md", root);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "enable checkpoints");
  const tools = captureTools(root);
  const ticket = await tools.call("storybloq_ticket_create", { title: "An item", type: "task", phase: "p0", commit: true });
  expect(ticket.isError, ticket.text).toBe(false);
  const seed = await tools.call("storybloq_ruling_create", { ...WHO, text: TEXT, scopeTags: ["logs", "privacy"], commit: true });
  expect(seed.isError, seed.text).toBe(false);
  const seedId = /(r-[0-9a-z]+)/.exec(seed.text)![1]!;
  return { root, tools, seedId };
}

describe("T-567 W1 to W3 (overlap): a refusal writes nothing, with commit:true", () => {
  it("W1: create overlapping a binding ruling", async () => {
    const { root, tools, seedId } = await board();
    const before = snapshot(root);
    const reply = await tools.call("storybloq_ruling_create", { ...WHO, text: TEXT, scopeTags: ["logs", "privacy"], cites: ["T-001"], commit: true });
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(new RegExp(`ruling_overlap_unresolved.*${seedId}`));
    expect(snapshot(root)).toEqual(before);
  });

  it("W2: propose with two relations, and propose overlapping with none", async () => {
    const { root, tools, seedId } = await board();
    const before = snapshot(root);
    const twice = await tools.call("storybloq_ruling_propose", { ...WHO, text: TEXT, extends: [seedId], unrelated: true, commit: true });
    expect(twice.text).toMatch(/ruling_relation_ambiguous/);
    const none = await tools.call("storybloq_ruling_propose", { ...WHO, text: TEXT, scopeTags: ["logs", "privacy"], proposedFor: ["T-001"], commit: true });
    expect(none.text).toMatch(/ruling_overlap_unresolved/);
    expect(snapshot(root)).toEqual(before);
  });

  it("W3: checkpoint resolve with an overlapping ruling", async () => {
    const { root, tools } = await board();
    const created = await tools.call("storybloq_checkpoint_create", {
      title: "Logging", owner: "owner", kind: "decision", question: "Which logging rule holds for the iOS app?", evidenceRefs: [], phase: "p0", commit: true,
    });
    expect(created.isError, created.text).toBe(false);
    const id = /(T-\d+)/.exec(created.text)![1]!;
    const t = JSON.parse(readFileSync(join(root, itemFile(root, "tickets", id)), "utf-8")) as { ownerCheckpoint: { generation: number; revision: number; digest: string } };
    const before = snapshot(root);
    const reply = await tools.call("storybloq_checkpoint_resolve", {
      id, generation: t.ownerCheckpoint.generation, revision: t.ownerCheckpoint.revision, digest: t.ownerCheckpoint.digest,
      response: "Strip customer ids from every log line.", rulingAttribution: "owner-direct", rulingScopeTags: ["logs", "privacy"], clientTaskId: "t567-w", commit: true,
    });
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/ruling_overlap_unresolved/);
    expect(snapshot(root)).toEqual(before);
  });

  it("W5 (F12): supersede with new text refuses while the configured root is unreadable", async () => {
    const { root, tools, seedId } = await board();
    const cfgPath = join(root, ".story", "config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf-8")) as Record<string, unknown>;
    writeFileSync(cfgPath, JSON.stringify({ ...cfg, orchestrator: join(root, "..", "no-such-root") }, null, 2));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "point at a root that is not there");
    const before = snapshot(root);
    const reply = await tools.call("storybloq_ruling_supersede", { id: seedId, ...WHO, text: TEXT, scopeTags: ["logs"], commit: true });
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/ruling_root_scan_incomplete/);
    expect(snapshot(root)).toEqual(before);
  });

  it("W3b: accept refused for overlap that is new since the proposal", async () => {
    const { root, tools } = await board();
    const p = await tools.call("storybloq_ruling_propose", { ...WHO, text: TEXT, scopeTags: ["ios", "build"], proposedFor: ["T-001"], commit: true });
    expect(p.isError, p.text).toBe(false);
    const pid = /(r-[0-9a-z]+)/.exec(p.text)![1]!;
    const late = await tools.call("storybloq_ruling_create", { ...WHO, text: TEXT, scopeTags: ["ios", "build"], unrelated: true, commit: true });
    expect(late.isError, late.text).toBe(false);
    const before = snapshot(root);
    const revision = payloadDigest(loadRulingsSafe(root).rulings.find((r) => r.id === pid)!);
    const reply = await tools.call("storybloq_ruling_accept", { id: pid, revision, ...WHO, commit: true });
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/ruling_overlap_changed/);
    expect(snapshot(root)).toEqual(before);
  });
});

describe("T-567 W4: each success commits exactly its own files", () => {
  it("W4: create with cites, propose, then accept", async () => {
    const { root, tools, seedId } = await board();
    const ticketFile = itemFile(root, "tickets", "T-001");

    const c = await tools.call("storybloq_ruling_create", { ...WHO, text: TEXT, scopeTags: ["logs", "privacy"], cites: ["T-001"], extends: [seedId], commit: true });
    expect(c.isError, c.text).toBe(false);
    const cid = /(r-[0-9a-z]+)/.exec(c.text)![1]!;
    expect(headFiles(root)).toEqual([itemFile(root, "rulings", cid), ticketFile].sort());
    expect(porcelain(root)).toEqual([]);

    const p = await tools.call("storybloq_ruling_propose", { ...WHO, text: TEXT, scopeTags: ["ios", "build"], proposedFor: ["T-001"], unrelated: true, commit: true });
    expect(p.isError, p.text).toBe(false);
    const pid = /(r-[0-9a-z]+)/.exec(p.text)![1]!;
    expect(headFiles(root)).toEqual([itemFile(root, "rulings", pid)]);
    expect(porcelain(root)).toEqual([]);

    const revision = payloadDigest(loadRulingsSafe(root).rulings.find((r) => r.id === pid)!);
    const a = await tools.call("storybloq_ruling_accept", { id: pid, revision, ...WHO, commit: true });
    expect(a.isError, a.text).toBe(false);
    expect(headFiles(root)).toEqual([itemFile(root, "rulings", pid), ticketFile].sort());
    expect(porcelain(root)).toEqual([]);
  });
});
