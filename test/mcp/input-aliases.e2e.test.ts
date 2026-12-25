/**
 * ISS-1482 commit 3: the input alias table over MCP, through the real SDK.
 * Pinned texts were captured on the build before this commit (89c1f40a).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { initProject } from "../../src/core/init.js";
import { registerAllTools } from "../../src/mcp/tools.js";
import { attachNotes, readCallArguments, ALIAS_TOOLS } from "../../src/mcp/input-aliases.js";
import { E2ECliFixture } from "../helpers/e2e-cli.js";

vi.setConfig({ testTimeout: 60_000 });
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

const T001 = { id: "T-001", title: "t", type: "task", status: "open", phase: null, order: 10, description: "", createdDate: "2026-11-01", completedDate: null, blockedBy: [] };
const ISS001 = { id: "ISS-001", title: "i", status: "open", severity: "low", components: [], impact: "x", resolution: null, location: [], discoveredDate: "2026-11-01", resolvedDate: null, relatedTickets: [] };

async function board(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "iss1482-mcp-"));
  dirs.push(root);
  await initProject(root, { name: "a" });
  await writeFile(join(root, ".story", "tickets", "T-001.json"), JSON.stringify(T001, null, 2));
  await writeFile(join(root, ".story", "issues", "ISS-001.json"), JSON.stringify(ISS001, null, 2));
  return root;
}
async function connect(root: string): Promise<Client> {
  const server = new McpServer({ name: "t", version: "0" });
  registerAllTools(server, root);
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}
const call = (c: Client, name: string, args: unknown) =>
  c.request({ method: "tools/call", params: { name, arguments: args as Record<string, unknown> } }, CallToolResultSchema);
const texts = (r: { content: unknown }) => (r.content as Array<{ text: string }>).map((c) => c.text);
const stored = async (root: string, dir: string, id: string) => JSON.parse(await readFile(join(root, ".story", dir, `${id}.json`), "utf-8"));

describe("ISS-1482 (P2, P5): what the wrapper leaves to the SDK, byte for byte", () => {
  it("non-string values, an alias key holding a non-string, and a tool outside the table keep the SDK text", async () => {
    const c = await connect(await board());
    const pinned: Array<[string, unknown, string]> = [
      ["storybloq_issue_update", { id: "ISS-001", status: 7 }, "MCP error -32602: Input validation error: Invalid arguments for tool storybloq_issue_update: Expected 'open' | 'inprogress' | 'resolved', received number at status"],
      ["storybloq_issue_update", { id: "ISS-001", status: {} }, "MCP error -32602: Input validation error: Invalid arguments for tool storybloq_issue_update: Expected 'open' | 'inprogress' | 'resolved', received object at status"],
      ["storybloq_issue_create", { title: "z", severity: "low", impact: "x", description: 5 }, "MCP error -32602: Input validation error: Invalid arguments for tool storybloq_issue_create: Unrecognized key(s) in object: 'description'"],
      ["storybloq_capability_update", { id: "CAP-001", status: "done" }, "MCP error -32602: Input validation error: Invalid arguments for tool storybloq_capability_update: Invalid enum value. Expected 'current' | 'review', received 'done' at status"],
    ];
    for (const [name, args, text] of pinned) {
      const r = await call(c, name, args);
      expect([r.isError, texts(r)], name).toEqual([true, [text]]);
    }
    await c.close();
  });

  it("an arguments array is refused by the SDK as before; an omitted enum passes through untouched", async () => {
    const root = await board();
    const c = await connect(root);
    await expect(call(c, "storybloq_issue_update", ["ISS-001"])).rejects.toThrow("Invalid input: expected record, received array");
    const r = await call(c, "storybloq_ticket_update", { id: "T-001", title: "renamed" });
    expect(texts(r)).toEqual(["Updated ticket T-001: renamed\n\nGit: .story/tickets/T-001.json no git (not a repository)"]);
    await c.close();
  });

  it("readCallArguments passes anything it does not own: other tools, non-objects, absent and non-string fields, node", () => {
    expect(readCallArguments("storybloq_capability_update", { status: "wip" })).toEqual({ kind: "pass" });
    expect(readCallArguments("constructor", { status: "wip" })).toEqual({ kind: "pass" });
    for (const args of [null, ["x"], "status", 5, undefined]) expect(readCallArguments("storybloq_issue_update", args)).toEqual({ kind: "pass" });
    expect(readCallArguments("storybloq_issue_update", { id: "ISS-001", status: "open", node: "wip" })).toEqual({ kind: "pass" });
    expect(readCallArguments("storybloq_issue_update", { id: "ISS-001", status: 7, description: 5 })).toEqual({ kind: "pass" });
    expect(readCallArguments("storybloq_issue_update", { id: "ISS-001", node: "engine", status: "wip" })).toEqual({ kind: "rewrite", args: { id: "ISS-001", node: "engine", status: "inprogress" }, notes: ['status "wip" read as "inprogress"'] });
    expect(Object.keys(ALIAS_TOOLS).sort()).toEqual([
      "storybloq_issue_create", "storybloq_issue_list", "storybloq_issue_update", "storybloq_lesson_create", "storybloq_lesson_list", "storybloq_lesson_update",
      "storybloq_note_list", "storybloq_note_update", "storybloq_ticket_create", "storybloq_ticket_list", "storybloq_ticket_update",
    ]);
  });
});

describe("ISS-1482: aliases and refusals over MCP", () => {
  it("terminal and severity aliases store canonical values, with one Markdown note each", async () => {
    const root = await board();
    const c = await connect(root);
    const t = await call(c, "storybloq_ticket_update", { id: "T-001", status: "done" });
    expect(t.isError).toBeFalsy();
    expect(texts(t).join("\n").split('Note: status "done" read as "complete"')).toHaveLength(2);
    expect((await stored(root, "tickets", "T-001")).status).toBe("complete");
    const i = await call(c, "storybloq_issue_update", { id: "ISS-001", severity: "Blocker" });
    expect(texts(i).at(-1)!.endsWith('Note: severity "Blocker" read as "critical"')).toBe(true);
    expect((await stored(root, "issues", "ISS-001")).severity).toBe("critical");
    await c.close();
  });

  it("a string outside the list gets the shared text in the handler-error format (JSON for a JSON list call); inherited names are not aliases", async () => {
    const c = await connect(await board());
    const cases: Array<[string, unknown, string]> = [
      ["storybloq_issue_update", { id: "ISS-001", status: "finished" }, '[invalid_input] Unknown issue status "finished": must be one of open, inprogress, resolved'],
      ["storybloq_issue_update", { id: "ISS-001", severity: "constructor" }, '[invalid_input] Unknown issue severity "constructor": must be one of critical, high, medium, low'],
      ["storybloq_note_list", { status: "Active" }, '[invalid_input] Unknown note status "Active": must be one of active, archived'],
      ["storybloq_lesson_create", { title: "l", content: "c", context: "x", source: "blog" }, '[invalid_input] Unknown lesson source "blog": must be one of review, correction, postmortem, manual'],
      ["storybloq_ticket_list", { type: "bug", format: "json" }, JSON.stringify({ version: 1, error: { code: "invalid_input", message: 'Unknown ticket type "bug": must be one of task, feature, chore' } }, null, 2)],
    ];
    for (const [name, args, text] of cases) {
      const r = await call(c, name, args);
      expect([r.isError, texts(r)], name).toEqual([true, [text]]);
    }
    await c.close();
  });

  it("field aliases: issue description is stored as impact and ticket impact as description, with a note; both together are refused naming both, nothing written", async () => {
    const root = await board();
    const c = await connect(root);
    const before = (await readdir(join(root, ".story", "issues"))).sort();
    const both = await call(c, "storybloq_issue_create", { title: "Cache drops", severity: "low", impact: "a", description: "b" });
    expect([both.isError, texts(both)]).toEqual([true, ["[invalid_input] Both impact and description were given; issues store the text in impact, so send only impact."]]);
    expect((await readdir(join(root, ".story", "issues"))).sort()).toEqual(before);
    const ok = await call(c, "storybloq_issue_update", { id: "ISS-001", description: "new impact" });
    expect(ok.isError).toBeFalsy();
    expect(texts(ok).at(-1)!.endsWith("Note: description read as impact")).toBe(true);
    expect((await stored(root, "issues", "ISS-001")).impact).toBe("new impact");
    const t = await call(c, "storybloq_ticket_update", { id: "T-001", impact: "why", status: "wip" });
    expect(texts(t).at(-1)!.endsWith("Note: impact read as description\nNote: status \"wip\" read as \"inprogress\"")).toBe(true);
    expect((await stored(root, "tickets", "T-001")).description).toBe("why");
    await c.close();
  });
});

describe("ISS-1482 (P1, N2): notes by the result's own shape", () => {
  it("a JSON list call gains notes and the same data as the canonical call; Markdown ends with the Note line; the canonical call has no notes", async () => {
    const root = await board();
    const c = await connect(root);
    await call(c, "storybloq_issue_update", { id: "ISS-001", status: "inprogress" });
    const aliased = JSON.parse(texts(await call(c, "storybloq_issue_list", { status: "in_progress", format: "json" }))[0]!);
    const canonicalText = texts(await call(c, "storybloq_issue_list", { status: "inprogress", format: "json" }))[0]!;
    const canonical = JSON.parse(canonicalText);
    expect(aliased.notes).toEqual(['status "in_progress" read as "inprogress"']);
    expect(aliased.data).toEqual(canonical.data);
    expect(canonical.notes).toBeUndefined();
    expect(canonicalText).not.toContain("read as");
    const md = texts(await call(c, "storybloq_issue_list", { status: "in_progress", format: "md" }));
    expect(md.at(-1)!.endsWith('Note: status "in_progress" read as "inprogress"')).toBe(true);
    await c.close();
  });

  it("attachNotes: merged into a JSON object keeping warnings and earlier notes; beside non-object JSON as a separate item; Note lines after text; error results untouched", () => {
    const obj = { content: [{ type: "text", text: JSON.stringify({ version: 1, data: [], warnings: ["w"], notes: ["earlier"] }, null, 2) }] };
    const merged = attachNotes(obj, ["n"]) as { content: Array<{ text: string }> };
    expect(JSON.parse(merged.content[0]!.text)).toEqual({ version: 1, data: [], warnings: ["w"], notes: ["earlier", "n"] });
    for (const text of ["[1,2]", "null", "7", '"s"']) {
      expect(attachNotes({ content: [{ type: "text", text }] }, ["n"])).toEqual({ content: [{ type: "text", text }, { type: "text", text: "Note: n" }] });
    }
    expect(attachNotes({ content: [{ type: "text", text: "Updated issue ISS-001" }] }, ["a", "b"])).toEqual({ content: [{ type: "text", text: "Updated issue ISS-001\nNote: a\nNote: b" }] });
    const err = { content: [{ type: "text", text: "[conflict] no" }], isError: true };
    expect(attachNotes(err, ["n"])).toBe(err);
    expect(attachNotes({ content: [] }, ["n"])).toEqual({ content: [{ type: "text", text: "Note: n" }] });
  });
});

describe("ISS-1482 (P2): registration and node routing", () => {
  it("degraded mode passes the call to the SDK's unknown-tool result; after storybloq_init the same server reads the alias", async () => {
    const empty = await mkdtemp(join(tmpdir(), "iss1482-degraded-"));
    dirs.push(empty);
    const e2e = await E2ECliFixture.create();
    dirs.push(e2e.root);
    const c = new Client({ name: "t", version: "0" });
    // Without an environment the SDK gives the server this process's HOME and no TMPDIR.
    const env = e2e.minimalEnv({ PATH: process.env.PATH!, TMPDIR: e2e.root }) as Record<string, string>;
    try {
      await c.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "--mcp"], cwd: empty, env, stderr: "ignore" }));
      const before = await call(c, "storybloq_issue_update", { id: "ISS-001", status: "in_progress" });
      expect([before.isError, texts(before)]).toEqual([true, ["MCP error -32602: Tool storybloq_issue_update not found"]]);
      // An unregistered tool is never read: even a string the table would refuse
      // gets the SDK's unknown-tool result, not the shared refusal.
      const refusedBefore = await call(c, "storybloq_issue_update", { id: "ISS-001", status: "finished" });
      expect([refusedBefore.isError, texts(refusedBefore)]).toEqual([true, ["MCP error -32602: Tool storybloq_issue_update not found"]]);
      const init = await call(c, "storybloq_init", { name: "d" });
      expect(init.isError).toBeFalsy();
      const created = await call(c, "storybloq_issue_create", { title: "Cache drops records", severity: "blocker", impact: "x" });
      expect(texts(created).at(-1)!.endsWith('Note: severity "blocker" read as "critical"')).toBe(true);
      const updated = await call(c, "storybloq_issue_update", { id: "ISS-001", status: "in_progress" });
      expect(texts(updated).at(-1)!.endsWith('Note: status "in_progress" read as "inprogress"')).toBe(true);
    } finally {
      // Before the teardown removes the server's directories, also when a check above throws.
      await c.close();
    }
    const files = (await readdir(join(empty, ".story", "issues"))).filter((f) => f.endsWith(".json"));
    const issue = JSON.parse(await readFile(join(empty, ".story", "issues", files[0]!), "utf-8"));
    expect([issue.severity, issue.status]).toEqual(["critical", "inprogress"]);
  });

  it("a node-targeted call is read the same way and lands on the node's board", async () => {
    const node = await mkdtemp(join(tmpdir(), "iss1482-node-"));
    const orch = await mkdtemp(join(tmpdir(), "iss1482-orch-"));
    dirs.push(node, orch);
    const roadmap = (title: string) => JSON.stringify({ version: 2, title, date: "2026-01-01", phases: [{ id: "p0", label: "Phase 0", name: "Phase 0", description: "" }], blockers: [] });
    for (const [dir, config] of [
      [node, { version: 2, schemaVersion: 2, project: "engine", type: "npm", language: "typescript", features: { tickets: true, issues: true, handovers: true, roadmap: true, reviews: true } }],
      [orch, { version: 2, schemaVersion: 2, project: "orchestrator", type: "orchestrator", language: "typescript", features: { tickets: true, issues: true, handovers: true, roadmap: true, reviews: true }, nodes: { engine: { path: node, health: "grey", dependsOn: [], stack: "", role: "", summary: "" } }, federation: { allowNodeWrites: true } }],
    ] as const) {
      for (const sub of ["tickets", "issues", "handovers", "notes", "lessons"]) await mkdir(join(dir, ".story", sub), { recursive: true });
      await writeFile(join(dir, ".story", "config.json"), JSON.stringify(config));
      await writeFile(join(dir, ".story", "roadmap.json"), roadmap("r"));
    }
    await writeFile(join(node, ".story", "issues", "ISS-001.json"), JSON.stringify(ISS001, null, 2));
    const c = await connect(orch);
    const r = await call(c, "storybloq_issue_update", { node: "engine", id: "ISS-001", status: "wip" });
    expect(r.isError).toBeFalsy();
    expect(texts(r).join("\n").split('Note: status "wip" read as "inprogress"')).toHaveLength(2);
    await c.close();
    expect((await stored(node, "issues", "ISS-001")).status).toBe("inprogress");
    expect(await readdir(join(orch, ".story", "issues"))).toEqual([]);
  });
});
