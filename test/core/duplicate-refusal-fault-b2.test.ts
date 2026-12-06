/**
 * ISS-1509 B2, commit 3: a fault in the locked pre-check never blocks filing.
 * Its own file because the matcher module is mocked here.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../../src/core/issue-match.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/core/issue-match.js")>();
  return { ...real, precheckPossibleDuplicates: () => { throw new Error("matcher fault"); } };
});
const { initProject } = await import("../../src/core/init.js");
const { handleIssueCreate } = await import("../../src/cli/commands/issue.js");

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); dirs.length = 0; });

describe("ISS-1509 B2: a pre-check fault", () => {
  it("files the create under refuse, with no refusal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "iss1509b2f-"));
    dirs.push(dir);
    await initProject(dir, { name: "t" });
    const args = { title: "Ledger cache drops records", severity: "low", impact: "drops records", components: ["core"], relatedTickets: [], location: ["src/a.ts"] };
    await handleIssueCreate(args as never, "json", dir);
    const p = join(dir, ".story", "config.json");
    const raw = JSON.parse(await readFile(p, "utf-8"));
    raw.recipeOverrides = { duplicatePolicy: "refuse" };
    await writeFile(p, JSON.stringify(raw, null, 2) + "\n");
    expect(JSON.parse((await handleIssueCreate(args as never, "json", dir)).output).data.id).toBe("ISS-002");
  });
});
