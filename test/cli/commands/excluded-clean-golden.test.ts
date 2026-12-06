/**
 * ISS-1430 (Codex minor on commit 3): on a clean board, the ticket and issue
 * list replies (JSON and Markdown) and the full and compact status replies,
 * through a real MCP server (storybloq_ticket_list takes no format, so its
 * JSON reply is captured through the CLI handler), are byte-identical to the replies captured at
 * 162e9482, before commit 3. Volatile status values are frozen first.
 * W16_WRITE_GOLDEN=<path> writes the capture instead of comparing.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { initProject } from "../../../src/core/init.js";
import { registerAllTools } from "../../../src/mcp/tools.js";
import { loadProject } from "../../../src/core/project-loader.js";
import { handleTicketListWithGit } from "../../../src/cli/commands/ticket.js";

const GOLDEN = join(__dirname, "..", "..", "fixtures", "iss1430-clean-golden.json");
const dirs: string[] = [];
afterAll(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); });

const CALLS: Array<[string, string, Record<string, unknown>]> = [
  ["ticket list md", "storybloq_ticket_list", {}],
  ["issue list json", "storybloq_issue_list", { format: "json" }],
  ["issue list md", "storybloq_issue_list", {}],
  ["status json", "storybloq_status", { format: "json" }],
  ["status compact", "storybloq_status", { format: "json", compact: true }],
  ["status md", "storybloq_status", {}],
];

/** Freezes what varies between runs: the board path, dates and times, durations, pids and session ids. */
function freeze(text: string, root: string): string {
  return text
    .split(root).join("<root>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<time>")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, "<date>")
    .replace(/"(pid|ageMs|ageSeconds|uptimeMs|elapsedMs|durationMs)": \d+/g, '"$1": 0')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>");
}

async function capture(): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "iss1430-golden-"));
  dirs.push(root);
  await initProject(root, { name: "golden" });
  await writeFile(join(root, ".story", "tickets", "T-001.json"), JSON.stringify({ id: "T-001", title: "t", type: "task", status: "open", phase: null, order: 10, description: "", createdDate: "2026-11-01", completedDate: null, blockedBy: [] }, null, 2));
  await writeFile(join(root, ".story", "issues", "ISS-001.json"), JSON.stringify({ id: "ISS-001", title: "i", status: "open", severity: "low", components: [], impact: "x", resolution: null, location: [], discoveredDate: "2026-11-01", resolvedDate: null, relatedTickets: [] }, null, 2));
  const out: Record<string, string> = {};
  const { state, warnings } = await loadProject(root);
  const cli = await handleTicketListWithGit({}, { state, warnings, root, handoversDir: join(root, ".story", "handovers"), format: "json" });
  out["ticket list json (CLI)"] = freeze(cli.output, root);
  for (const [label, name, args] of CALLS) {
    const server = new McpServer({ name: "t", version: "0" });
    registerAllTools(server, root);
    const client = new Client({ name: "t", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const r = await client.callTool({ name, arguments: args });
    await client.close();
    // Every capture here is meant to succeed: an SDK validation error must never become a golden.
    if (r.isError === true) throw new Error(`${label}: the call failed`);
    out[label] = freeze((r.content as Array<{ text: string }>).map((c) => c.text).join("\n"), root);
  }
  return out;
}

describe("ISS-1430: clean-board replies are byte-identical to the pre-commit-3 capture", () => {
  it("ticket and issue lists (JSON, Markdown) and full and compact status, through MCP", async () => {
    const now = await capture();
    if (process.env.W16_WRITE_GOLDEN) {
      await writeFile(process.env.W16_WRITE_GOLDEN, JSON.stringify(now, null, 2) + "\n");
      return;
    }
    const golden = JSON.parse(await readFile(GOLDEN, "utf-8")) as Record<string, string>;
    expect(Object.keys(now)).toEqual(Object.keys(golden));
    for (const k of Object.keys(golden)) expect(now[k], k).toBe(golden[k]);
  });
});
