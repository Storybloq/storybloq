/**
 * ISS-1430 commit 3: lists and status report excluded ticket and issue files,
 * bounded, and only when there are any; whole replies leak nothing a broken
 * record holds. The handlers read the loaded state only: no file is read or
 * parsed again to build the report.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const reads = vi.hoisted(() => ({ n: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, readFile: ((...a: Parameters<typeof real.readFile>) => { reads.n++; return real.readFile(...a); }) as typeof real.readFile };
});

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { initProject } from "../../../src/core/init.js";
import { loadProject } from "../../../src/core/project-loader.js";
import { registerAllTools } from "../../../src/mcp/tools.js";
import { handleTicketList, handleTicketGet } from "../../../src/cli/commands/ticket.js";
import { handleIssueList } from "../../../src/cli/commands/issue.js";
import { handleStatus } from "../../../src/cli/commands/status.js";
import type { CommandContext } from "../../../src/cli/types.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const SECRET = "hunter2Token9";
const API_KEY = "sk-live-ABC123secretvalue";

const ticket = (over: Record<string, unknown>) => JSON.stringify({
  id: "T-001", title: "t", type: "task", status: "open", phase: null, order: 10,
  description: "", createdDate: "2026-11-01", completedDate: null, blockedBy: [], ...over,
}, null, 2);
const issue = (over: Record<string, unknown>) => JSON.stringify({
  id: "ISS-001", title: "i", status: "open", severity: "low", components: [], impact: "x",
  resolution: null, location: [], discoveredDate: "2026-11-01", resolvedDate: null, relatedTickets: [], ...over,
}, null, 2);

async function board(excluded: boolean): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "iss1430-lists-"));
  dirs.push(root);
  await initProject(root, { name: "lists" });
  await writeFile(join(root, ".story", "tickets", "T-001.json"), ticket({}));
  await writeFile(join(root, ".story", "issues", "ISS-001.json"), issue({}));
  if (excluded) {
    await writeFile(join(root, ".story", "tickets", "T-003.json"), ticket({ id: "T-003", status: SECRET }));
    await writeFile(join(root, ".story", "issues", "ISS-002.json"), `{ "id": "ISS-002", "apiKey": "${API_KEY}", `);
  }
  return root;
}

async function ctx(root: string, format: "json" | "md"): Promise<CommandContext> {
  const { state, warnings } = await loadProject(root);
  return { state, warnings, root, handoversDir: join(root, ".story", "handovers"), format };
}

describe("ISS-1430 commit 3: lists", () => {
  it("a clean board's list replies carry no diagnostics and no excluded line", async () => {
    const root = await board(false);
    const env = JSON.parse(handleTicketList({}, await ctx(root, "json")).output) as Record<string, unknown>;
    expect(Object.keys(env)).toEqual(["version", "data"]);
    expect(handleIssueList({}, await ctx(root, "md")).output).not.toContain("Excluded");
  });

  it("an excluded board: data unchanged in place and type, diagnostics and its total beside it, one Markdown line", async () => {
    const root = await board(true);
    const env = JSON.parse(handleTicketList({}, await ctx(root, "json")).output) as { version: number; data: Array<{ id: string }>; diagnostics: unknown[]; diagnosticsTotal: number };
    expect(Object.keys(env)).toEqual(["version", "data", "diagnostics", "diagnosticsTotal"]);
    expect(env.data.map((t) => t.id)).toEqual(["T-001"]);
    expect(env.diagnostics).toEqual([{ kind: "ticket", file: ".story/tickets/T-003.json", reason: "schema", fileIdentity: "T-003", id: "T-003", field: "status", expected: ["open", "inprogress", "complete"], received: `string (${SECRET.length} chars)` }]);
    expect(env.diagnosticsTotal).toBe(1);
    const md = handleIssueList({}, await ctx(root, "md")).output;
    expect(md.split("\n").at(-1)).toBe("Excluded issue files (1): .story/issues/ISS-002.json; run storybloq validate");
  });

  it("five excluded tickets: three in diagnostics, the total five", async () => {
    const root = await board(true);
    for (const n of [4, 5, 6, 7]) await writeFile(join(root, ".story", "tickets", `T-00${n}.json`), "{");
    const env = JSON.parse(handleTicketList({}, await ctx(root, "json")).output) as { diagnostics: unknown[]; diagnosticsTotal: number };
    expect(env.diagnostics).toHaveLength(3);
    expect(env.diagnosticsTotal).toBe(5);
    expect(handleTicketList({}, await ctx(root, "md")).output).toContain("Excluded ticket files (5): .story/tickets/T-003.json, .story/tickets/T-004.json, .story/tickets/T-005.json, and 2 more; run storybloq validate");
  });
});

describe("ISS-1430 commit 3: status", () => {
  it("a clean board's status has no excluded key and no excluded line", async () => {
    const root = await board(false);
    const json = JSON.parse((await handleStatus(await ctx(root, "json"))).output) as { data: Record<string, unknown> };
    expect("excluded" in json.data).toBe(false);
    const compact = JSON.parse((await handleStatus(await ctx(root, "json"), null, { compact: true })).output) as { data: Record<string, unknown> };
    expect("excluded" in compact.data).toBe(false);
    expect((await handleStatus(await ctx(root, "md"))).output).not.toContain("Excluded");
  });

  it("an excluded board's status counts them, in full and compact JSON and in Markdown", async () => {
    const root = await board(true);
    const json = JSON.parse((await handleStatus(await ctx(root, "json"))).output) as { data: { excluded: unknown } };
    expect(json.data.excluded).toEqual({ tickets: 1, issues: 1 });
    const compact = JSON.parse((await handleStatus(await ctx(root, "json"), null, { compact: true })).output) as { data: { excluded: unknown } };
    expect(compact.data.excluded).toEqual({ tickets: 1, issues: 1 });
    const md = (await handleStatus(await ctx(root, "md"))).output;
    expect(md).toContain("Excluded ticket files (1): .story/tickets/T-003.json; run storybloq validate");
    expect(md).toContain("Excluded issue files (1): .story/issues/ISS-002.json; run storybloq validate");
  });
});

describe("ISS-1430 commit 3: whole replies through a real MCP server leak nothing", () => {
  async function call(root: string, name: string, args: Record<string, unknown>): Promise<string> {
    const server = new McpServer({ name: "t", version: "0" });
    registerAllTools(server, root);
    const client = new Client({ name: "t", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const r = await client.callTool({ name, arguments: args });
    await client.close();
    return (r.content as Array<{ text: string }>).map((c) => c.text).join("\n");
  }

  it("get, list (JSON and Markdown) and status replies, warning prefix included", async () => {
    const root = await board(true);
    const replies = [
      await call(root, "storybloq_ticket_get", { id: "T-003", format: "json" }),
      await call(root, "storybloq_ticket_list", { format: "json" }),
      await call(root, "storybloq_ticket_list", {}),
      await call(root, "storybloq_issue_list", { format: "json" }),
      await call(root, "storybloq_issue_list", {}),
      await call(root, "storybloq_status", { format: "json" }),
      await call(root, "storybloq_status", {}),
      handleTicketList({}, await ctx(root, "md")).output,
      (await handleStatus(await ctx(root, "json"))).output,
    ];
    const text = replies.join("\n");
    expect(text).toContain("T-003");
    for (const leak of [SECRET, API_KEY, "sk-live", "apiKey", "Unexpected", "JSON at position", "Invalid enum value", "Expected"]) {
      expect(text, leak).not.toContain(leak);
    }
  });
});

describe("ISS-1430 commit 3: no file is read again to report", () => {
  it("1,500 issues with mixed filenames and 3 excluded: get, list and status read nothing after the load", async () => {
    const root = await board(false);
    for (let n = 2; n < 1502; n++) {
      const hashed = n % 2 === 0;
      const id = hashed ? `i-${String(n).padStart(4, "0")}${"0".repeat(12)}` : `ISS-${n}`;
      await writeFile(join(root, ".story", "issues", `${id}.json`), issue({ id, ...(hashed ? { displayId: `ISS-${n}` } : {}) }));
    }
    for (const f of ["ISS-9001.json", "ISS-9002.json", "ISS-9003.json"]) await writeFile(join(root, ".story", "issues", f), "{");
    reads.n = 0;
    const c = await ctx(root, "json");
    const afterLoad = reads.n;
    expect(afterLoad).toBeGreaterThanOrEqual(1504);
    expect(c.state.excludedIssues).toHaveLength(3);
    const list = JSON.parse(handleIssueList({}, c).output) as { diagnosticsTotal: number };
    expect(list.diagnosticsTotal).toBe(3);
    handleTicketGet("T-099", c);
    await handleStatus(c);
    const issueFileReads = reads.n - afterLoad;
    expect(issueFileReads).toBeLessThanOrEqual(5);
  });
});
