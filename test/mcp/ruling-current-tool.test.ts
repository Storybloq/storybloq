/**
 * T-567 commit 6: storybloq_ruling_current on the real registered MCP tool.
 * A read tool: it lists the head and writes nothing (files, status, index
 * and HEAD unchanged).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { captureTools, cleanupTempDirs, headSha, indexEntries, isolateGit, makeProjectRepo, porcelain } from "./board-git-fixtures.js";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });

const WHO = { attribution: "owner-direct", date: "2026-11-12", clientTaskId: "t567-c" };
const TEXT = "Keep every log line free of customer ids, always";

function snapshot(root: string) {
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else files[p] = readFileSync(p, "utf-8");
    }
  };
  walk(join(root, ".story"));
  return { files, status: porcelain(root), index: indexEntries(root), head: headSha(root) };
}

describe("T-567 storybloq_ruling_current", () => {
  it("lists the head of a chain by tag, scope filters, and writes nothing", async () => {
    const { root } = await makeProjectRepo();
    const tools = captureTools(root);
    const a = await tools.call("storybloq_ruling_create", { ...WHO, text: TEXT, scopeTags: ["logs"], commit: true });
    expect(a.isError, a.text).toBe(false);
    const aId = /(r-[0-9a-z]+)/.exec(a.text)![1]!;
    const b = await tools.call("storybloq_ruling_supersede", { id: aId, ...WHO, text: TEXT, scopeTags: ["logs"], commit: true });
    expect(b.isError, b.text).toBe(false);
    const bId = /(r-[0-9a-z]+)/.exec(b.text.replace(aId, ""))![1]!;
    const before = snapshot(root);
    const out = await tools.call("storybloq_ruling_current", {});
    expect(out.isError, out.text).toBe(false);
    expect(out.text).toContain("## logs");
    expect(out.text).toContain(`- ${bId} (local, 2026-11-12)`);
    expect(out.text).toContain(`replaces ${aId}`);
    expect(out.text).not.toContain(`- ${aId} (`);
    const scoped = await tools.call("storybloq_ruling_current", { scope: "other" });
    expect(scoped.text).toContain("No current rulings for other.");
    expect(snapshot(root)).toEqual(before);
  });
});
