/**
 * ISS-1431 (plan A, commit 3): issue create reports possible duplicates as an
 * advisory in a successful reply. Never a refusal, never written to the record.
 */
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ throwOnMatch: false, lockHeldAtMatch: [] as boolean[], root: "" }));
vi.mock("../../../src/core/issue-match.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/core/issue-match.js")>();
  return {
    ...actual,
    matchIssues: (...args: Parameters<typeof actual.matchIssues>) => {
      if (hooks.root) hooks.lockHeldAtMatch.push(existsSync(join(hooks.root, ".story", ".lock")));
      if (hooks.throwOnMatch) throw new Error("matcher failed");
      return actual.matchIssues(...args);
    },
  };
});

import { initProject } from "../../../src/core/init.js";
import { handleIssueCreate } from "../../../src/cli/commands/issue.js";

const dirs: string[] = [];
afterEach(async () => {
  hooks.throwOnMatch = false; hooks.lockHeldAtMatch = []; hooks.root = "";
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const TITLE = "Ledger cache drops records after a partial write";
const BASE = { severity: "medium", impact: "A partial write leaves the cache holding stale records.", components: ["core"], relatedTickets: [] as string[], location: ["src/core/cache.ts:40"] };

async function board(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "iss1431-advisory-"));
  dirs.push(root);
  await initProject(root, { name: "advisory" });
  await handleIssueCreate({ ...BASE, title: TITLE }, "json", root);
  return root;
}

async function create(root: string, over: Record<string, unknown>, format = "json") {
  return handleIssueCreate({ ...BASE, title: TITLE, ...over } as Parameters<typeof handleIssueCreate>[0], format, root);
}

describe("ISS-1431 issue create advisory", () => {
  it("a similar finding in the same file is created, and the reply lists the possible duplicate with its evidence", async () => {
    const root = await board();
    const out = JSON.parse((await create(root, { title: "Cache drops records after partial write", location: ["src/core/cache.ts"] })).output);
    expect(out.data.id).toBe("ISS-002");
    expect(out.possibleDuplicates).toHaveLength(1);
    expect(out.possibleDuplicates[0]).toMatchObject({ id: "ISS-001", sharedLocations: ["src/core/cache.ts:40"], sharedComponents: ["core"] });
    const record = JSON.parse(await readFile(join(root, ".story", "issues", "ISS-002.json"), "utf-8"));
    expect(record).not.toHaveProperty("possibleDuplicates");
  });

  it("a disjoint location and component give no key", async () => {
    const root = await board();
    const out = JSON.parse((await create(root, { location: ["web/page.tsx"], components: ["web"] })).output);
    expect(out).not.toHaveProperty("possibleDuplicates");
  });

  it("the same file with a different defect gives no key", async () => {
    const root = await board();
    const out = JSON.parse((await create(root, { title: "Release notes link points at the old domain", impact: "The link 404s.", components: ["docs"] })).output);
    expect(out).not.toHaveProperty("possibleDuplicates");
  });

  it("a create with no location and no component skips the advisory", async () => {
    const root = await board();
    hooks.root = root;
    const out = JSON.parse((await create(root, { location: [], components: [] })).output);
    expect(out).not.toHaveProperty("possibleDuplicates");
    expect(hooks.lockHeldAtMatch).toEqual([]);
  });

  it("a dedupe-key replay returns the existing issue with no advisory", async () => {
    const root = await board();
    await create(root, { dedupeKey: "k1", location: ["web/page.tsx"], components: ["web"] });
    hooks.root = root;
    const replay = JSON.parse((await create(root, { dedupeKey: "k1", location: ["web/page.tsx"], components: ["web"] })).output);
    expect(replay.meta).toEqual({ deduplicated: true });
    expect(replay).not.toHaveProperty("possibleDuplicates");
    expect(hooks.lockHeldAtMatch).toEqual([]);
  });

  it("an advisory that throws leaves a successful create, the record written, and no key", async () => {
    const root = await board();
    hooks.throwOnMatch = true;
    const out = JSON.parse((await create(root, { location: ["src/core/cache.ts"] })).output);
    expect(out.data.id).toBe("ISS-002");
    expect(out).not.toHaveProperty("possibleDuplicates");
    expect(existsSync(join(root, ".story", "issues", "ISS-002.json"))).toBe(true);
  });

  it("the matcher runs after the project lock is released", async () => {
    const root = await board();
    hooks.root = root;
    await create(root, { location: ["src/core/cache.ts"] });
    expect(hooks.lockHeldAtMatch).toEqual([false]);
  });

  it("Markdown names the possible duplicate after the created line", async () => {
    const root = await board();
    const out = (await create(root, { location: ["src/core/cache.ts"] }, "md")).output;
    expect(out).toBe(`Created issue ISS-002: ${TITLE}\nPossible duplicates: ISS-001 (${TITLE}). See storybloq issue search.`);
  });

  it("a candidate title with a newline, heading syntax and a Markdown link stays on one line in Markdown; JSON keeps it", async () => {
    const root = await mkdtemp(join(tmpdir(), "iss1431-advisory-md-"));
    dirs.push(root);
    await initProject(root, { name: "advisory" });
    const nasty = `${TITLE}\n# Owned\n[click](https://example.invalid)`;
    // Written directly: create stores only a title's first line, but a hand-edited or merged record can hold more.
    await writeFile(join(root, ".story", "issues", "ISS-001.json"), JSON.stringify({ id: "ISS-001", title: nasty, status: "open", severity: "medium", components: ["core"], impact: BASE.impact, resolution: null, location: BASE.location, discoveredDate: "2026-11-01", resolvedDate: null, relatedTickets: [] }, null, 2) + "\n");
    const md = (await create(root, { location: ["src/core/cache.ts"] }, "md")).output;
    const lines = md.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(`Possible duplicates: ISS-001 (${TITLE} # Owned [click](https://example.invalid)). See storybloq issue search.`);
    const json = JSON.parse((await create(root, { location: ["src/core/cache.ts"] })).output);
    expect(json.possibleDuplicates.find((m: { id: string }) => m.id === "ISS-001").title).toBe(nasty);
  });

  it("a consumer reading data.id (the review-lenses filing path) is unaffected by the extra key", async () => {
    const root = await board();
    const parsed = JSON.parse((await create(root, { location: ["src/core/cache.ts"] })).output);
    expect(parsed?.data?.id).toBe("ISS-002");
    expect(Object.keys(parsed).sort()).toEqual(["data", "possibleDuplicates", "version"]);
  });
});
