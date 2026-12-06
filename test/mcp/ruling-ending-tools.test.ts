/**
 * T-567 W5: the two ending tools are board writes. `commit: true` commits
 * exactly the ruling file and nothing else in the index or the tree.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  captureTools, cleanupTempDirs, git, gitLines, headFiles, headSha, indexEntries, isolateGit, makeProjectRepo, porcelain,
} from "./board-git-fixtures.js";
import { BOARD_WRITE_TOOLS } from "../../src/mcp/board-write-tools.js";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });

const WHO = { attribution: "owner-direct", date: "2026-09-21", clientTaskId: "mcp-ending", context: "When does the freeze end?" };

describe("T-567 W5: ruling_complete and ruling_expire with commit:true", () => {
  it("both are classified board writes", () => {
    expect(BOARD_WRITE_TOOLS).toContain("storybloq_ruling_complete");
    expect(BOARD_WRITE_TOOLS).toContain("storybloq_ruling_expire");
  });

  for (const tool of ["storybloq_ruling_complete", "storybloq_ruling_expire"] as const) {
    it(`${tool} commits only the ruling file`, async () => {
      const { root } = await makeProjectRepo();
      const tools = captureTools(root);
      const created = await tools.call("storybloq_ruling_create", { ...WHO, text: "Freeze the public API surface until the migration has shipped", commit: true });
      expect(created.isError).toBe(false);
      const path = headFiles(root)[0]!;
      expect(path).toMatch(/^\.story\/rulings\/r-[0-9a-z]+\.json$/);
      const id = path.slice(".story/rulings/".length, -".json".length);

      writeFileSync(join(root, "staged.txt"), "staged\n");
      git(root, "add", "staged.txt");
      writeFileSync(join(root, "loose.txt"), "untracked\n");
      const indexBefore = indexEntries(root);
      const parent = headSha(root);

      const reply = await tools.call(tool, { id, reason: "the migration shipped", clientTaskId: "mcp-ending", commit: true });
      expect(reply.isError, reply.text).toBe(false);
      expect(git(root, "rev-list", "--count", `${parent}..HEAD`).trim()).toBe("1");
      expect(headFiles(root)).toEqual([path]);
      expect(indexEntries(root).filter((e) => !e.endsWith(`\t${path}`))).toEqual(indexBefore.filter((e) => !e.endsWith(`\t${path}`)));
      expect(porcelain(root, "staged.txt", "loose.txt")).toEqual(["A  staged.txt", "?? loose.txt"]);
      expect(gitLines(reply.text)[0]).toBe(`Git: ${path} committed`);
    });
  }

  for (const action of ["complete", "expire"] as const) {
    it(`storybloq_ruling_write action ${action} records the ending and commits only the ruling file`, async () => {
      const { root } = await makeProjectRepo();
      const tools = captureTools(root);
      const created = await tools.call("storybloq_ruling_create", { ...WHO, text: "Freeze the public API surface until the migration has shipped", commit: true });
      expect(created.isError).toBe(false);
      const path = headFiles(root)[0]!;
      const id = path.slice(".story/rulings/".length, -".json".length);
      const parent = headSha(root);
      const reply = await tools.call("storybloq_ruling_write", { action, id, reason: "the migration shipped", clientTaskId: "mcp-ending", commit: true });
      expect(reply.isError, reply.text).toBe(false);
      expect(git(root, "rev-list", "--count", `${parent}..HEAD`).trim()).toBe("1");
      expect(headFiles(root)).toEqual([path]);
      const got = await tools.call("storybloq_ruling_get", { id });
      expect(got.text).toContain(action === "complete" ? "spent" : "expired");
    });
  }
});

async function claimedOver(how: "quarantined" | "conflicted") {
  const { root } = await makeProjectRepo();
  const tools = captureTools(root);
  const created = await tools.call("storybloq_ruling_create", { ...WHO, text: "Freeze the public API surface until the migration has shipped", commit: true });
  expect(created.isError, created.text).toBe(false);
  const aPath = headFiles(root)[0]!;
  const a = aPath.slice(".story/rulings/".length, -".json".length);
  const sup = await tools.call("storybloq_ruling_supersede", { ...WHO, id: a, text: "Freeze the public API surface until the second migration wave ships", commit: true });
  expect(sup.isError, sup.text).toBe(false);
  const bPath = headFiles(root)[0]!;
  const bFile = join(root, bPath);
  const b = JSON.parse(readFileSync(bFile, "utf-8")) as Record<string, unknown>;
  const edited = how === "quarantined"
    ? { ...b, text: "Freeze the public API surface, edited after its acceptance was recorded" }
    : { ...b, _conflicts: [{ field: "text", ours: "x", theirs: "y" }] };
  writeFileSync(bFile, JSON.stringify(edited, null, 2) + "\n");
  return { root, tools, a, aPath };
}

describe("T-567 F8 (round 1): an unverifiable successor claim refuses both tools with no write", () => {
  for (const how of ["quarantined", "conflicted"] as const) {
    it(`a ${how} claim: ruling bytes, index and HEAD unchanged`, async () => {
      const { root, tools, a, aPath } = await claimedOver(how);
      const bytesBefore = readFileSync(join(root, aPath), "utf-8");
      const indexBefore = indexEntries(root);
      const head = headSha(root);
      for (const tool of ["storybloq_ruling_complete", "storybloq_ruling_expire"] as const) {
        const reply = await tools.call(tool, { id: a, reason: "r", clientTaskId: "mcp-ending", commit: true });
        expect(reply.isError, tool).toBe(true);
        expect(reply.text).toMatch(/unverifiable successor/);
      }
      expect(readFileSync(join(root, aPath), "utf-8")).toBe(bytesBefore);
      expect(indexEntries(root)).toEqual(indexBefore);
      expect(headSha(root)).toBe(head);
    });
  }
});

describe("T-567 F9 (round 1): complete and expire racing on one ruling", () => {
  it("exactly one wins; the loser is ruling_already_ended; the stored ending is the winner's alone", async () => {
    const { root } = await makeProjectRepo();
    const tools = captureTools(root);
    const created = await tools.call("storybloq_ruling_create", { ...WHO, text: "Freeze the public API surface until the migration has shipped", commit: true });
    expect(created.isError, created.text).toBe(false);
    const path = headFiles(root)[0]!;
    const id = path.slice(".story/rulings/".length, -".json".length);
    const [c, e] = await Promise.all([
      tools.call("storybloq_ruling_complete", { id, reason: "complete won", clientTaskId: "mcp-ending" }),
      tools.call("storybloq_ruling_expire", { id, reason: "expire won", clientTaskId: "mcp-ending" }),
    ]);
    const winners = [c, e].filter((r) => !r.isError);
    const losers = [c, e].filter((r) => r.isError);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]!.text).toMatch(/ruling_already_ended/);
    const stored = (JSON.parse(readFileSync(join(root, path), "utf-8")) as { ending: Record<string, unknown> }).ending;
    const won = winners[0] === c ? { kind: "spent", reason: "complete won" } : { kind: "expired", reason: "expire won" };
    expect(stored).toMatchObject(won);
    expect(Object.keys(stored).sort()).toEqual(["createdAt", "date", "kind", "reason", "recordedBy"]);
  });
});
