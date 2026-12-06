/**
 * ISS-1430 commit 6: a strict write on a board with an excluded ticket or
 * issue refuses with project_corrupt, keeping the "Strict mode: <file>: "
 * prefix Mac parity rows match on, naming the file once, through the
 * sanitised formatter, with the guidance; no ledger byte changes and nothing
 * a broken record holds leaks.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { initProject } from "../../src/core/init.js";
import { loadProject } from "../../src/core/project-loader.js";
import { registerAllTools } from "../../src/mcp/tools.js";
import { handleTicketUpdate } from "../../src/cli/commands/ticket.js";
import { handleIssueUpdate } from "../../src/cli/commands/issue.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const SECRET = "hunter2Token9";
const API_KEY = "sk-live-ABC123secretvalue";
const LEAKS = [SECRET, API_KEY, "sk-live", "apiKey", "Unexpected", "JSON at position", "Invalid enum value", "Expected"];

const ticket = (over: Record<string, unknown>) => JSON.stringify({
  id: "T-001", title: "t", type: "task", status: "open", phase: null, order: 10,
  description: "", createdDate: "2026-11-01", completedDate: null, blockedBy: [], ...over,
}, null, 2);
const issue = (over: Record<string, unknown>) => JSON.stringify({
  id: "ISS-001", title: "i", status: "open", severity: "low", components: [], impact: "x",
  resolution: null, location: [], discoveredDate: "2026-11-01", resolvedDate: null, relatedTickets: [], ...over,
}, null, 2);

async function board(bad: "secret" | "apikey" | "alias"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "iss1430-strict-"));
  dirs.push(root);
  await initProject(root, { name: "strict" });
  await writeFile(join(root, ".story", "tickets", "T-001.json"), ticket({}));
  await writeFile(join(root, ".story", "issues", "ISS-001.json"), issue({}));
  if (bad === "secret") await writeFile(join(root, ".story", "tickets", "T-003.json"), ticket({ id: "T-003", status: SECRET }));
  if (bad === "alias") await writeFile(join(root, ".story", "issues", "ISS-003.json"), issue({ id: "ISS-003", status: "in_progress" }));
  if (bad === "apikey") await writeFile(join(root, ".story", "issues", "ISS-002.json"), `{ "id": "ISS-002", "apiKey": "${API_KEY}", `);
  return root;
}

async function snapshot(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(`${p}\n${await readFile(p, "utf-8")}`);
    }
  }
  await walk(join(root, ".story"));
  return out;
}

describe("ISS-1430 commit 6: the strict refusal names the record", () => {
  it.each([
    ["secret", ".story/tickets/T-003.json: fails the ticket schema, at status, expected one of open, inprogress, complete, received string (13 chars)"],
    ["alias", ".story/issues/ISS-003.json: fails the issue schema, at status, expected one of open, inprogress, resolved, received in_progress"],
    ["apikey", ".story/issues/ISS-002.json: not valid JSON"],
  ] as const)("the strict load on the %s board gives the exact message", async (bad, described) => {
    await expect(loadProject(await board(bad), { strict: true })).rejects.toMatchObject({
      code: "project_corrupt",
      message: `Strict mode: ${described}; run storybloq validate`,
    });
  });

  it("a CLI update refuses with that text and changes no ledger byte", async () => {
    const root = await board("secret");
    const before = await snapshot(root);
    await expect(handleTicketUpdate("T-001", { title: "x" }, "json", root)).rejects.toMatchObject({
      code: "project_corrupt",
      message: "Strict mode: .story/tickets/T-003.json: fails the ticket schema, at status, expected one of open, inprogress, complete, received string (13 chars); run storybloq validate",
    });
    expect(await snapshot(root)).toEqual(before);
  });

  it("whole MCP and CLI refusals carry no secret, key or parser text", async () => {
    const texts: string[] = [];
    for (const bad of ["secret", "apikey"] as const) {
      const root = await board(bad);
      const before = await snapshot(root);
      const server = new McpServer({ name: "t", version: "0" });
      registerAllTools(server, root);
      const client = new Client({ name: "t", version: "0" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(b), client.connect(a)]);
      const r = await client.callTool({ name: "storybloq_ticket_update", arguments: { id: "T-001", title: "x" } });
      await client.close();
      expect(r.isError, bad).toBe(true);
      const text = (r.content as Array<{ text: string }>).map((c) => c.text).join("\n");
      expect(text, bad).toContain("project_corrupt");
      expect(text, bad).toContain("run storybloq validate");
      texts.push(text);
      try { await handleIssueUpdate("ISS-001", { title: "x" }, "json", root); } catch (e) { texts.push(String((e as Error).message)); }
      expect(await snapshot(root), bad).toEqual(before);
    }
    const all = texts.join("\n");
    for (const leak of LEAKS) expect(all, leak).not.toContain(leak);
  });
});
