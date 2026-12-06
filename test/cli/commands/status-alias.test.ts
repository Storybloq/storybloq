/**
 * ISS-1430 commit 5: status aliases, as revised by ISS-1482. Through the real
 * MCP SDK and the CLI handlers alike the aliases write and filter as
 * "inprogress" with a note, and the advertised enum is unchanged.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { initProject } from "../../../src/core/init.js";
import { loadProject } from "../../../src/core/project-loader.js";
import { registerAllTools } from "../../../src/mcp/tools.js";
import { handleTicketUpdate, handleTicketList } from "../../../src/cli/commands/ticket.js";
import { handleIssueUpdate } from "../../../src/cli/commands/issue.js";
import { normaliseEnum } from "../../../src/core/input-aliases.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function board(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "iss1430-alias-"));
  dirs.push(root);
  await initProject(root, { name: "alias" });
  await writeFile(join(root, ".story", "tickets", "T-001.json"), JSON.stringify({ id: "T-001", title: "t", type: "task", status: "open", phase: null, order: 10, description: "", createdDate: "2026-11-01", completedDate: null, blockedBy: [] }, null, 2));
  await writeFile(join(root, ".story", "issues", "ISS-001.json"), JSON.stringify({ id: "ISS-001", title: "i", status: "open", severity: "low", components: [], impact: "x", resolution: null, location: [], discoveredDate: "2026-11-01", resolvedDate: null, relatedTickets: [] }, null, 2));
  return root;
}

async function stored(root: string, dir: string, id: string): Promise<string> {
  return (JSON.parse(await readFile(join(root, ".story", dir, `${id}.json`), "utf-8")) as { status: string }).status;
}

async function connect(root: string): Promise<Client> {
  const server = new McpServer({ name: "t", version: "0" });
  registerAllTools(server, root);
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

describe("ISS-1430 commit 5: the alias rule", () => {
  it("ISS-1482: the three in-progress spellings, in any case, still become inprogress; the rule now lives in the one table", () => {
    for (const v of ["in_progress", "in-progress", "in progress", "IN_PROGRESS", "In Progress"]) expect(normaliseEnum("ticket", "status", v).value).toBe("inprogress");
    for (const v of ["inprogress", "progress", "in__progress", 7, undefined]) expect(normaliseEnum("ticket", "status", v).value).toBe(v);
  });
});

describe("ISS-1430 commit 5: through the real MCP SDK", () => {
  it.each(["in_progress", "in-progress", "In Progress"])("ISS-1482: ticket_update and issue_update with %j write the canonical bytes, now with exactly one note each", async (alias) => {
    const root = await board();
    const client = await connect(root);
    const t = await client.callTool({ name: "storybloq_ticket_update", arguments: { id: "T-001", status: alias } });
    const i = await client.callTool({ name: "storybloq_issue_update", arguments: { id: "ISS-001", status: alias } });
    await client.close();
    expect(t.isError).toBeFalsy();
    expect(i.isError).toBeFalsy();
    expect(await stored(root, "tickets", "T-001")).toBe("inprogress");
    expect(await stored(root, "issues", "ISS-001")).toBe("inprogress");
    const raw = await readFile(join(root, ".story", "tickets", "T-001.json"), "utf-8");
    expect(raw).toContain('"status": "inprogress"');
    for (const r of [t, i]) {
      const text = (r.content as Array<{ text: string }>).map((c) => c.text).join("\n");
      expect(text.split(`Note: status "${alias}" read as "inprogress"`)).toHaveLength(2);
    }
  });

  it("list filters accept an alias; canonical input, an omitted status and a non-string value behave as today; a word outside the table is refused with the shared text", async () => {
    const root = await board();
    const client = await connect(root);
    await client.callTool({ name: "storybloq_ticket_update", arguments: { id: "T-001", status: "inprogress" } });
    const listed = await client.callTool({ name: "storybloq_ticket_list", arguments: { status: "in_progress" } });
    expect((listed.content as Array<{ text: string }>)[0]!.text).toContain("T-001");
    const issues = await client.callTool({ name: "storybloq_issue_list", arguments: { status: "in-progress" } });
    expect(issues.isError).toBeFalsy();
    const omitted = await client.callTool({ name: "storybloq_ticket_update", arguments: { id: "T-001", title: "renamed" } });
    expect(omitted.isError).toBeFalsy();
    expect(await stored(root, "tickets", "T-001")).toBe("inprogress");
    const seven = await client.callTool({ name: "storybloq_ticket_update", arguments: { id: "T-001", status: 7 } });
    expect(seven.isError).toBe(true);
    const finished = await client.callTool({ name: "storybloq_issue_update", arguments: { id: "ISS-001", status: "finished" } });
    expect(finished.isError).toBe(true);
    expect((finished.content as Array<{ text: string }>)[0]!.text).toBe('[invalid_input] Unknown issue status "finished": must be one of open, inprogress, resolved');
    await client.close();
  });

  it("the advertised status schema of all four tools is unchanged: a plain string enum", async () => {
    const client = await connect(await board());
    const { tools } = await client.listTools();
    await client.close();
    for (const [name, values] of [
      ["storybloq_ticket_list", ["open", "inprogress", "complete"]],
      ["storybloq_ticket_update", ["open", "inprogress", "complete"]],
      ["storybloq_issue_list", ["open", "inprogress", "resolved"]],
      ["storybloq_issue_update", ["open", "inprogress", "resolved"]],
    ] as const) {
      const props = (tools.find((t) => t.name === name)!.inputSchema as { properties: Record<string, unknown> }).properties;
      expect(props.status, name).toEqual({ type: "string", enum: [...values] });
    }
  });
});

describe("ISS-1430 commit 5: the CLI says what it read", () => {
  it("update with an alias writes canonical and notes it, in JSON and Markdown; canonical input has no note", async () => {
    const root = await board();
    const json = JSON.parse((await handleTicketUpdate("T-001", { status: "in_progress" }, "json", root)).output) as { notes?: string[]; data: { status: string } };
    expect(json.data.status).toBe("inprogress");
    expect(json.notes).toEqual(['status "in_progress" read as "inprogress"']);
    const md = (await handleIssueUpdate("ISS-001", { status: "in progress" }, "md", root)).output;
    expect(md.split("\n").at(-1)).toBe('Note: status "in progress" read as "inprogress"');
    const plain = JSON.parse((await handleTicketUpdate("T-001", { status: "open" }, "json", root)).output) as Record<string, unknown>;
    expect("notes" in plain).toBe(false);
  });

  it("a list filter alias is read and noted", async () => {
    const root = await board();
    await handleTicketUpdate("T-001", { status: "inprogress" }, "json", root);
    const { state, warnings } = await loadProject(root);
    const out = JSON.parse(handleTicketList({ status: "IN-PROGRESS" }, { state, warnings, root, handoversDir: join(root, ".story", "handovers"), format: "json" }).output) as { data: Array<{ id: string }>; notes: string[] };
    expect(out.data.map((t) => t.id)).toEqual(["T-001"]);
    expect(out.notes).toEqual(['status "IN-PROGRESS" read as "inprogress"']);
  });

  it("ISS-1482: done is now read as complete, with a note; a word outside the table is still refused with the allowed values", async () => {
    const root = await board();
    const json = JSON.parse((await handleTicketUpdate("T-001", { status: "done" }, "json", root)).output) as { notes?: string[]; data: { status: string } };
    expect(json.data.status).toBe("complete");
    expect(json.notes).toEqual(['status "done" read as "complete"']);
    await expect(handleTicketUpdate("T-001", { status: "finished" }, "json", root)).rejects.toThrow('Unknown ticket status "finished": must be one of open, inprogress, complete');
  });
});
