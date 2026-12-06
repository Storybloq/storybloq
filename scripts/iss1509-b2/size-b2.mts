import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
async function size(shape: Record<string, z.ZodTypeAny>) {
  const server = new McpServer({ name: "s", version: "0" });
  server.registerTool("t", { description: "d", inputSchema: shape }, async () => ({ content: [] }));
  const client = new Client({ name: "c", version: "0" }); const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]); const r = await client.listTools(); await client.close();
  return Buffer.byteLength(JSON.stringify(r.tools), "utf8");
}
const base = { title: z.string() };
const add = async (name: string, extra: Record<string, z.ZodTypeAny>) => console.log(name, (await size({ ...base, ...extra })) - (await size(base)));
await add("create forceNew", { forceNew: z.boolean().optional().describe("File even when an open issue is a likely duplicate") });
await add("list possibleDuplicates", { possibleDuplicates: z.boolean().optional().describe("Only issues filed beside possible duplicates") });
await add("update clearPossibleDuplicates", { clearPossibleDuplicates: z.boolean().optional().describe("Mark the possible duplicates reviewed") });
