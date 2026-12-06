/**
 * ISS-1431 (plan A, commit 2): `issue search` and the storybloq_issue_list
 * match mode, through the handler and the real MCP server.
 */
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerAllTools } from "../../../src/mcp/tools.js";
import { initProject } from "../../../src/core/init.js";
import { loadProject } from "../../../src/core/project-loader.js";
import { handleIssueSearch, ISSUE_LIST_FILTERS, SEARCH_NEEDS } from "../../../src/cli/commands/issue-search.js";
import type { CommandContext } from "../../../src/cli/types.js";
import { handleReference } from "../../../src/cli/commands/reference.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

const CACHE_TITLE = "Ledger cache drops records after a partial write";

async function board(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "iss1431-search-"));
  dirs.push(root);
  await initProject(root, { name: "search" });
  const issue = (id: string, title: string, location: string[], components: string[]) => ({
    id, title, status: "open", severity: "medium", components, impact: "A partial write leaves stale records.",
    resolution: null, location, discoveredDate: "2026-11-01", resolvedDate: null, relatedTickets: [],
  });
  await writeFile(join(root, ".story", "issues", "ISS-001.json"), JSON.stringify(issue("ISS-001", CACHE_TITLE, ["src/core/cache.ts:40"], ["core"]), null, 2) + "\n");
  await writeFile(join(root, ".story", "issues", "ISS-002.json"), JSON.stringify(issue("ISS-002", "Release notes link points at the old domain", ["src/core/cache.ts"], ["docs"]), null, 2) + "\n");
  return root;
}

async function ctx(root: string, format: "md" | "json"): Promise<CommandContext> {
  const { state, warnings } = await loadProject(root);
  return { state, warnings, root, handoversDir: join(root, ".story", "handovers"), format };
}

async function treeBytes(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string): Promise<void> => {
    for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p); else out[p.slice(dir.length)] = await readFile(p, "utf-8");
    }
  };
  await walk(dir);
  return out;
}

async function connect(root: string): Promise<Client> {
  const server = new McpServer({ name: "storybloq-test", version: "0.0.0" });
  registerAllTools(server, root);
  const client = new Client({ name: "iss1431-test", version: "0.0.0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}

async function list(client: Client, args: Record<string, unknown>): Promise<{ isError?: boolean; text: string }> {
  const r = await client.callTool({ name: "storybloq_issue_list", arguments: args });
  return { isError: r.isError as boolean | undefined, text: (r.content as { text: string }[])[0]!.text };
}

describe("ISS-1431 issue search (handler)", () => {
  it("JSON lists the possible duplicate with its evidence; the unrelated same-file issue is not listed; with no pending transaction the .story bytes are unchanged", async () => {
    const root = await board();
    const before = await treeBytes(join(root, ".story"));
    const out = handleIssueSearch({ title: "Cache drops records after partial write", location: ["src/core/cache.ts"] }, await ctx(root, "json"));
    const data = JSON.parse(out.output).data as Array<Record<string, unknown>>;
    expect(data.map((m) => m.id)).toEqual(["ISS-001"]);
    expect(data[0]).toMatchObject({ sharedLocations: ["src/core/cache.ts:40"] });
    expect(Number.isFinite(data[0]!.score)).toBe(true);
    expect(await treeBytes(join(root, ".story"))).toEqual(before);
  });

  it("Markdown is one line per match, or says there are none", async () => {
    const root = await board();
    const hit = handleIssueSearch({ title: CACHE_TITLE, location: ["src/core/cache.ts"] }, await ctx(root, "md")).output;
    expect(hit.split("\n")).toHaveLength(2);
    expect(hit).toMatch(/^- ISS-001 \(open\) score [\d.]+: shared src\/core\/cache\.ts:40;/m);
    expect(handleIssueSearch({ title: CACHE_TITLE, location: ["web/page.tsx"] }, await ctx(root, "md")).output).toBe("No possible duplicates.");
  });

  it("the documented skill example, run literally, finds the duplicate", async () => {
    const root = await board();
    // orchestrator-mode.md and duet-mode.md: storybloq issue search --title "<title>" --location <path>
    const out = handleIssueSearch({ title: CACHE_TITLE, location: ["src/core/cache.ts"] }, await ctx(root, "json"));
    expect((JSON.parse(out.output).data as Array<{ id: string }>)[0]!.id).toBe("ISS-001");
  });

  it("a location-only search, a stop-words title and a words-only search are refused, never reported clean", async () => {
    const root = await board();
    const c = await ctx(root, "json");
    expect(() => handleIssueSearch({ location: ["src/core/cache.ts"] }, c)).toThrow(SEARCH_NEEDS);
    expect(() => handleIssueSearch({ title: "the and of", location: ["src/core/cache.ts"] }, c)).toThrow(SEARCH_NEEDS);
    expect(() => handleIssueSearch({ title: CACHE_TITLE }, c)).toThrow(SEARCH_NEEDS);
  });
});

describe("ISS-1431 issue search: the reference entry and the one-line Markdown", () => {
  it("the generated reference renders the command with optional flags and says what to pass", () => {
    expect(handleReference("md")).toContain("- **issue search** (--title?, --finding?, --location?, --components?, --format?) - Possible duplicates: --title or --finding, and --location or --components\n");
  });

  it("stored titles, locations and components with Markdown syntax and line breaks stay on one line; JSON keeps them", async () => {
    const root = await board();
    const nasty = { id: "ISS-003", title: "# Heading\n- fake row about ledger cache drops records", status: "open", severity: "medium", components: ["core\n## x"], impact: "", resolution: null, location: ["src/core/cache.ts\n- injected"], discoveredDate: "2026-11-01", resolvedDate: null, relatedTickets: [] };
    await writeFile(join(root, ".story", "issues", "ISS-003.json"), JSON.stringify(nasty, null, 2) + "\n");
    const md = handleIssueSearch({ title: "ledger cache drops records", location: ["src/core/cache.ts"], components: ["core\n## x"] }, await ctx(root, "md")).output;
    const lines = md.split("\n");
    expect(lines[0]).toBe("Possible duplicates:");
    expect(lines.slice(1).every((l) => l.startsWith("- ISS-"))).toBe(true);
    expect(md).toContain("# Heading - fake row");
    const json = JSON.parse(handleIssueSearch({ title: "ledger cache drops records", location: ["src/core/cache.ts"], components: ["core\n## x"] }, await ctx(root, "json")).output);
    expect(json.data.find((m: { id: string }) => m.id === "ISS-003").title).toBe(nasty.title);
  });
});

describe("ISS-1431 storybloq_issue_list match mode (real MCP server)", () => {
  const MATCH = { title: CACHE_TITLE, location: ["src/core/cache.ts"] };

  it("match returns the possible duplicates; format and node are allowed", async () => {
    const root = await board();
    const client = await connect(root);
    const r = await list(client, { match: MATCH, format: "json" });
    expect(r.isError).toBeFalsy();
    expect((JSON.parse(r.text).data as Array<{ id: string; score: number }>).map((m) => m.id)).toEqual(["ISS-001"]);
  });

  it("component-only and location-only queries serialise finite scores", async () => {
    const root = await board();
    const client = await connect(root);
    for (const match of [{ title: CACHE_TITLE, components: ["core"] }, { title: CACHE_TITLE, location: ["src/core/cache.ts"] }]) {
      const data = JSON.parse((await list(client, { match, format: "json" })).text).data as Array<{ score: unknown }>;
      expect(data.length).toBe(1);
      expect(typeof data[0]!.score).toBe("number");
    }
  });

  const FILTER_VALUES: Record<(typeof ISSUE_LIST_FILTERS)[number], unknown> = {
    status: "open", severity: "high", component: "core", phase: "no-such-phase", disposition: "none",
    actionable: false, resolutionKind: "fixed", priority: "p1", waitingOn: "owner",
    possibleDuplicates: true,
  };
  it.each(ISSUE_LIST_FILTERS.map((f) => [f]))("match with the %s filter is refused by name, before the ordinary validation", async (filter) => {
    const root = await board();
    const client = await connect(root);
    const r = await list(client, { match: MATCH, [filter]: FILTER_VALUES[filter] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`match cannot be combined with list filters: ${filter}`);
  });

  // U5: the complete ordinary replies, captured at 20069e72 (before commit 2) on this board.
  const GOLDEN_JSON = {
  "version": 1,
  "data": [
    {
      "id": "ISS-001",
      "title": "Ledger cache drops records after a partial write",
      "status": "open",
      "severity": "medium",
      "components": [
        "core"
      ],
      "impact": "A partial write leaves stale records.",
      "resolution": null,
      "location": [
        "src/core/cache.ts:40"
      ],
      "discoveredDate": "2026-11-01",
      "resolvedDate": null,
      "relatedTickets": [],
      "displayId": "ISS-001",
      "citedRulings": [],
      "effective": {
        "resolutionKind": null,
        "resolutionKindState": "absent",
        "dispositionEvidence": null,
        "dispositionEvidenceState": "absent"
      }
    },
    {
      "id": "ISS-002",
      "title": "Release notes link points at the old domain",
      "status": "open",
      "severity": "medium",
      "components": [
        "docs"
      ],
      "impact": "A partial write leaves stale records.",
      "resolution": null,
      "location": [
        "src/core/cache.ts"
      ],
      "discoveredDate": "2026-11-01",
      "resolvedDate": null,
      "relatedTickets": [],
      "displayId": "ISS-002",
      "citedRulings": [],
      "effective": {
        "resolutionKind": null,
        "resolutionKindState": "absent",
        "dispositionEvidence": null,
        "dispositionEvidenceState": "absent"
      }
    }
  ]
};
  const GOLDEN_MD = "[ ] ISS-001 [medium]: Ledger cache drops records after a partial write (none)\n[ ] ISS-002 [medium]: Release notes link points at the old domain (none)";
  it("an ordinary list reply, JSON and Markdown, is byte-for-byte the pre-change reply", async () => {
    const root = await board();
    const client = await connect(root);
    const json = await list(client, { format: "json" });
    expect(json.isError).toBeFalsy();
    expect(json.text).toBe(JSON.stringify(GOLDEN_JSON, null, 2));
    const md = await list(client, { format: "md" });
    expect(md.text).toBe(GOLDEN_MD);
  });

  it("with a pending transaction journal, match mode and the ordinary list load the board the same way (both recover)", async () => {
    const a = await board();
    const b = await mkdtemp(join(tmpdir(), "iss1431-search-b-"));
    dirs.push(b);
    await cp(a, b, { recursive: true });
    for (const root of [a, b]) {
      const target = join(root, ".story", "notes", "N-900.json");
      await writeFile(`${target}.999999.tmp`, "{}\n");
      await writeFile(join(root, ".story", ".txn.json"), JSON.stringify({ entries: [{ op: "write", target, tempPath: `${target}.999999.tmp` }], commitStarted: true }));
    }
    await list(await connect(a), { format: "json" });
    await list(await connect(b), { match: MATCH, format: "json" });
    // Documented behaviour (pen ruling on U1/U2): every read path recovers a pending journal.
    expect(existsSync(join(a, ".story", ".txn.json"))).toBe(false);
    expect(existsSync(join(b, ".story", ".txn.json"))).toBe(false);
    expect(await treeBytes(join(b, ".story"))).toEqual(await treeBytes(join(a, ".story")));
  });
});
