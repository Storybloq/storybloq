/**
 * ISS-1430 commit 2: get and meta get name an excluded record with
 * invalid_record instead of not_found, through the handlers and through a
 * real MCP server, where the reply is an isError tool error.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { initProject } from "../../../src/core/init.js";
import { loadProject } from "../../../src/core/project-loader.js";
import { registerAllTools } from "../../../src/mcp/tools.js";
import { handleTicketGet, handleTicketMetaGet } from "../../../src/cli/commands/ticket.js";
import { handleIssueGet, handleIssueMetaGet } from "../../../src/cli/commands/issue.js";
import type { CommandContext } from "../../../src/cli/types.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const T_HASH = "t-0123456789abcdef";
const T_HASH2 = "t-1123456789abcdef";
const T_STALE = "t-2123456789abcdef";
const I_HASH = "i-0123456789abcdef";

function ticket(over: Record<string, unknown>): string {
  return JSON.stringify({
    id: "T-001", title: "t", type: "task", status: "open", phase: null, order: 10,
    description: "", createdDate: "2026-11-01", completedDate: null, blockedBy: [], ...over,
  }, null, 2);
}

function issue(over: Record<string, unknown>): string {
  return JSON.stringify({
    id: "ISS-001", title: "i", status: "open", severity: "low", components: [], impact: "x",
    resolution: null, location: [], discoveredDate: "2026-11-01", resolvedDate: null, relatedTickets: [], ...over,
  }, null, 2);
}

async function board(opts: { unidentified?: boolean } = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "iss1430-invalid-"));
  dirs.push(root);
  await initProject(root, { name: "invalid" });
  const t = (f: string, b: string) => writeFile(join(root, ".story", "tickets", f), b);
  const i = (f: string, b: string) => writeFile(join(root, ".story", "issues", f), b);
  await t("T-001.json", ticket({}));
  await t("T-003.json", ticket({ id: "T-003", status: "in_progress" }));
  await t(`${T_HASH}.json`, ticket({ id: T_HASH, displayId: "T-004", status: "in_progress" }));
  await t("T-005.json", ticket({ id: "T-005", status: "in_progress" }));
  await t(`${T_HASH2}.json`, ticket({ id: T_HASH2, displayId: "T-005", status: "in_progress" }));
  await t("T-006.json", ticket({ id: "T-006" }));
  await t(`${T_STALE}.json`, ticket({ id: T_STALE, displayId: "T-006", status: "in_progress" }));
  await i("ISS-001.json", issue({}));
  await i("ISS-003.json", issue({ id: "ISS-003", status: "in_progress" }));
  await i(`${I_HASH}.json`, issue({ id: I_HASH, displayId: "ISS-004", status: "in_progress" }));
  if (opts.unidentified) {
    await t("t-garbage.json", "{ not json");
    await i("i-garbage.json", "{ not json");
  }
  return root;
}

async function ctx(root: string, format: "json" | "md" = "json"): Promise<CommandContext> {
  const { state, warnings } = await loadProject(root);
  return { state, warnings, root, handoversDir: join(root, ".story", "handovers"), format };
}

function err(output: string): { code: string; message: string } {
  return (JSON.parse(output) as { error: { code: string; message: string } }).error;
}

describe("ISS-1430 commit 2: get and meta get", () => {
  it("tickets: both ref forms against both filename forms give invalid_record naming the file", async () => {
    const c = await ctx(await board());
    expect(err(handleTicketGet("T-003", c).output)).toEqual({
      code: "invalid_record",
      message: "Ticket T-003 exists but could not be loaded: .story/tickets/T-003.json fails the ticket schema, at status, expected one of open, inprogress, complete, received in_progress; run storybloq validate",
    });
    for (const ref of ["T-004", T_HASH]) {
      const r = handleTicketGet(ref, c);
      expect(r.errorCode, ref).toBe("invalid_record");
      expect(err(r.output).message, ref).toContain(`.story/tickets/${T_HASH}.json`);
    }
  });

  it("issues: both ref forms against both filename forms give invalid_record", async () => {
    const c = await ctx(await board());
    expect(err(handleIssueGet("ISS-003", c).output).code).toBe("invalid_record");
    for (const ref of ["ISS-004", I_HASH]) expect(err(handleIssueGet(ref, c).output).message, ref).toContain(`.story/issues/${I_HASH}.json`);
  });

  it("two excluded files claiming one id are both listed; a loaded record wins over a stale excluded copy", async () => {
    const c = await ctx(await board());
    const m = err(handleTicketGet("T-005", c).output).message;
    expect(m).toContain(".story/tickets/T-005.json");
    expect(m).toContain(`.story/tickets/${T_HASH2}.json`);
    const ok = JSON.parse(handleTicketGet("T-006", c).output) as { data: { id: string } };
    expect(ok.data.id).toBe("T-006");
  });

  it("an absent id is plain not_found; with unidentifiable files the message names them", async () => {
    expect(err(handleTicketGet("T-099", await ctx(await board())).output)).toEqual({ code: "not_found", message: "Ticket T-099 not found" });
    const c = await ctx(await board({ unidentified: true }));
    expect(err(handleTicketGet("T-099", c).output).message).toBe("Ticket T-099 not found. 1 record file(s) on this board could not be identified: .story/tickets/t-garbage.json; run storybloq validate");
    expect(err(handleIssueGet("ISS-099", c).output).message).toBe("Issue ISS-099 not found. 1 record file(s) on this board could not be identified: .story/issues/i-garbage.json; run storybloq validate");
  });

  it("1,500 unidentifiable files: the count, three names, the rest counted, a bounded message, the guidance kept", async () => {
    const root = await board();
    for (let n = 0; n < 1500; n++) await writeFile(join(root, ".story", "tickets", `t-junk${String(n).padStart(4, "0")}${"x".repeat(180)}.json`), "{");
    const m = err(handleTicketGet("T-099", await ctx(root)).output).message;
    expect(m).toMatch(/^Ticket T-099 not found\. 1500 record file\(s\) on this board could not be identified: /);
    expect(m).toContain("t-junk0000");
    expect(m).toContain("t-junk0002");
    expect(m).not.toContain("t-junk0003");
    expect(m).toContain(", and 1497 more; run storybloq validate");
    expect(m.length).toBeLessThan(1500);
  });

  it("five excluded files claiming one id: the count, three described, the rest counted", async () => {
    const root = await board();
    for (let n = 0; n < 4; n++) {
      const h = `t-${n}923456789abcdef`;
      await writeFile(join(root, ".story", "tickets", `${h}.json`), ticket({ id: h, displayId: "T-005", status: "in_progress" }));
    }
    const m = err(handleTicketGet("T-005", await ctx(root)).output).message;
    expect(m).toMatch(/^Ticket T-005 exists but could not be loaded: 6 files claim it: /);
    expect(m).toContain("; and 3 more; run storybloq validate");
    expect(m.split("fails the ticket schema").length - 1).toBe(3);
  });

  it("meta get gives the same answers", async () => {
    const c = await ctx(await board({ unidentified: true }));
    expect(handleTicketMetaGet("T-003", undefined, c).errorCode).toBe("invalid_record");
    expect(handleIssueMetaGet("ISS-004", undefined, c).errorCode).toBe("invalid_record");
    expect(err(handleTicketMetaGet("T-099", undefined, c).output).message).toContain("could not be identified: .story/tickets/t-garbage.json");
  });
});

describe("ISS-1430 commit 2: through a real MCP server", () => {
  async function call(root: string, name: string, args: Record<string, unknown>) {
    const server = new McpServer({ name: "t", version: "0" });
    registerAllTools(server, root);
    const client = new Client({ name: "t", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const r = await client.callTool({ name, arguments: args });
    await client.close();
    return { isError: r.isError === true, text: (r.content as Array<{ text: string }>)[0]!.text };
  }

  it.each([
    ["storybloq_ticket_get", { id: "T-003" }],
    ["storybloq_issue_get", { id: "ISS-004" }],
  ])("%s on an excluded id is an isError tool error with the invalid_record envelope", async (name, args) => {
    const r = await call(await board(), name, { ...args, format: "json" });
    expect(r.isError).toBe(true);
    const env = JSON.parse(r.text) as { version: number; error: { code: string } };
    expect(env.version).toBe(1);
    expect(env.error.code).toBe("invalid_record");
  });

  // The meta_get tools take no format; their replies are Markdown.
  it.each([
    ["storybloq_ticket_meta_get", { id: T_HASH }, `Ticket ${T_HASH} exists but could not be loaded`],
    ["storybloq_issue_meta_get", { id: "ISS-003" }, "Issue ISS-003 exists but could not be loaded"],
  ])("%s on an excluded id is an isError tool error naming invalid_record", async (name, args, says) => {
    const r = await call(await board(), name, args);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("invalid_record");
    expect(r.text).toContain(says);
  });

  it("an absent id keeps today's classification: a successful call carrying not_found", async () => {
    const r = await call(await board(), "storybloq_ticket_get", { id: "T-099", format: "json" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("not_found");
  });
});
