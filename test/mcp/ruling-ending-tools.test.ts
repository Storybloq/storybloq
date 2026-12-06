/**
 * T-567 W5: the two ending tools are board writes. `commit: true` commits
 * exactly the ruling file and nothing else in the index or the tree.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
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
