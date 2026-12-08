/**
 * ISS-1429 commit 3: `ruling create --cites` on an orchestrator with nodes.
 * T1: create never writes to a node board; a node-qualified ref is validated
 * read-only and the reply carries the exact command (MCP and CLI) that cites
 * the new ruling there. T2: the commands carry the canonical id, shell-quoted,
 * and running one twice is a no-op. T4: the reply says create is not
 * idempotent and how to find the ruling after a lost reply.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { E2ECliFixture } from "../../helpers/e2e-cli.js";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerAllTools } from "../../../src/mcp/tools.js";

vi.setConfig({ testTimeout: 60_000 });
const CLI = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
// T-577 B: every child of the built CLI runs under this file's isolated fixture (its own HOME, CODEX_HOME,
// STORYBLOQ_GLOBAL_DIR and XDG config, git escape variables removed), so the CLI's housekeeping can never reach a
// real user directory.
let fx: E2ECliFixture;
beforeAll(async () => { fx = await E2ECliFixture.create(); });
afterAll(async () => { await fx.cleanup(); });

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const cli = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf-8", env: fx.env({ STORYBLOQ_CLIENT_TASK_ID: "iss1429" }) });
const ok = (cwd: string, ...args: string[]) => {
  const r = cli(cwd, ...args);
  if (r.status !== 0) throw new Error(`${args.join(" ")}: ${r.stdout}${r.stderr}`);
  return r.stdout;
};
const json = (cwd: string, ...args: string[]) => JSON.parse(cli(cwd, ...args, "--format", "json").stdout);
const RULE = ["--text", "Use the shared cache for both apps.", "--context", "Which cache should the apps use?", "--attribution", "owner-direct", "--date", "2026-12-06", "--client-task-id", "iss1429"];

async function dir(prefix: string): Promise<string> {
  const base = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  dirs.push(base);
  return base;
}

/** An orchestrator with one node "health" (path containing a space), both holding a T-001 and the node an ISS-001. */
async function federation(opts: { link?: boolean } = {}): Promise<{ root: string; node: string }> {
  const root = await dir("iss1429c3-root-");
  const node = join(await dir("iss1429c3-node-"), "health app");
  await mkdir(node);
  ok(root, "init", "--name", "root", "--type", "orchestrator");
  ok(node, "init", "--name", "health");
  ok(root, "node", "add", "health", "--path", node);
  if (opts.link !== false) ok(node, "node", "link", root);
  ok(root, "ticket", "create", "--title", "Root work", "--type", "task", "--description", "x");
  ok(node, "ticket", "create", "--title", "Node work", "--type", "task", "--description", "x");
  ok(node, "ticket", "create", "--title", "Node only", "--type", "task", "--description", "x");
  ok(node, "issue", "create", "--title", "Node issue", "--severity", "low", "--impact", "x");
  return { root, node };
}

const rulingFiles = async (board: string) => (existsSync(join(board, ".story", "rulings")) ? (await readdir(join(board, ".story", "rulings"))).filter((f) => f.endsWith(".json")) : []);
const cites = (board: string, kind: string, ref: string) => (json(board, kind, "get", ref).data.citesRulings ?? []) as string[];
async function snapshotStory(board: string): Promise<string> {
  const out: string[] = [];
  for (const sub of ["tickets", "issues", "rulings"]) {
    const d = join(board, ".story", sub);
    if (!existsSync(d)) continue;
    for (const f of (await readdir(d)).sort()) out.push(`${sub}/${f}:${await readFile(join(d, f), "utf-8")}`);
  }
  return out.join("\n");
}

async function mcp(root: string): Promise<Client> {
  const server = new McpServer({ name: "t", version: "0" });
  registerAllTools(server, root);
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}
const text = (r: unknown) => ((r as { content: unknown }).content as Array<{ text: string }>).map((c) => c.text).join("\n");

describe("ISS-1429 commit 3: a node-qualified cite is validated, never written", () => {
  it("creates the root ruling, leaves the node untouched, and prints both exact commands; each run verbatim cites it, and twice is a no-op", async () => {
    const { root, node } = await federation();
    const nodeBefore = await snapshotStory(node);
    const res = json(root, "ruling", "create", ...RULE, "--cites", "health:T-001");
    const rid = res.data.id as string;
    expect(await rulingFiles(root)).toHaveLength(1);
    expect(await snapshotStory(node)).toBe(nodeBefore);
    expect(cites(root, "ticket", "T-001")).toEqual([]);
    const [entry] = res.data.toCite as Array<{ node: string; id: string; displayId: string; mcp: string; cli: string; linked: boolean }>;
    const nodeTicketId = json(node, "ticket", "get", "T-001").data.id as string;
    expect([entry!.node, entry!.id, entry!.displayId, entry!.linked]).toEqual(["health", nodeTicketId, "T-001", true]);
    expect(entry!.cli).toBe(`cd '${node}' && storybloq ticket update ${nodeTicketId} --add-cites-ruling ${rid}`);
    expect(res.data.note).toContain("not idempotent");
    expect(res.data.note).toContain("storybloq ruling list");

    // The CLI form, run verbatim through a shell (storybloq on PATH is this build).
    const bin = await dir("iss1429c3-bin-");
    await writeFile(join(bin, "storybloq"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
    const sh = (cmd: string) => spawnSync("/bin/sh", ["-c", cmd], { encoding: "utf-8", env: fx.env({ STORYBLOQ_CLIENT_TASK_ID: "iss1429", PATH: `${bin}:${process.env.PATH}` }) });
    expect(sh(entry!.cli).status).toBe(0);
    expect(cites(node, "ticket", "T-001")).toEqual([rid]);
    const once = await snapshotStory(node);
    expect(sh(entry!.cli).status).toBe(0);
    expect(cites(node, "ticket", "T-001")).toEqual([rid]);
    expect(await snapshotStory(node)).toBe(once);
  });

  it("the MCP form, run verbatim against the root with node writes on, cites it; twice is a no-op", async () => {
    const { root, node } = await federation();
    const cfgPath = join(root, ".story", "config.json");
    const cfg = JSON.parse(await readFile(cfgPath, "utf-8"));
    cfg.federation = { ...(cfg.federation ?? {}), allowNodeWrites: true };
    await writeFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
    const res = json(root, "ruling", "create", ...RULE, "--cites", "health:ISS-001");
    const rid = res.data.id as string;
    const { mcp: command } = (res.data.toCite as Array<{ mcp: string }>)[0]!;
    const space = command.indexOf(" ");
    const [tool, args] = [command.slice(0, space), JSON.parse(command.slice(space + 1))];
    expect(tool).toBe("storybloq_issue_update");
    const c = await mcp(root);
    for (let i = 0; i < 2; i += 1) {
      const r = await c.callTool({ name: tool, arguments: args });
      expect(r.isError ?? false, text(r)).toBe(false);
    }
    await c.close();
    expect(cites(node, "issue", "ISS-001")).toEqual([rid]);
  });

  it("Markdown: the reply names each node item with both commands and the not-idempotent note; a plain create is unchanged", async () => {
    const { root } = await federation();
    const out = ok(root, "ruling", "create", ...RULE, "--cites", "health:T-002");
    expect(out).toMatch(/^Created ruling r-[0-9a-z]+\.\n\nNot yet cited on its node/);
    expect(out).toContain("- health:T-002\n  MCP: storybloq_ticket_update {\"node\":\"health\"");
    expect(out).toContain("  CLI: cd '");
    expect(out).toContain("Do not repeat this create");
    const plain = await dir("iss1429c3-plain-");
    ok(plain, "init", "--name", "plain");
    const plainOut = ok(plain, "ruling", "create", ...RULE);
    expect(plainOut).toMatch(/^Created ruling r-[0-9a-z]+\./);
    expect(plainOut).not.toContain("Not yet cited");
    expect(plainOut).not.toContain("Do not repeat this create");
  });

  it("a node whose pointer does not name this root: the command is still printed, with the link warning", async () => {
    const { root } = await federation({ link: false });
    const res = json(root, "ruling", "create", ...RULE, "--cites", "health:T-001");
    expect((res.data.toCite as Array<{ linked: boolean }>)[0]!.linked).toBe(false);
    const md = ok(root, "ruling", "create", ...RULE, "--cites", "health:T-001");
    expect(md).toContain("Warning: health is not linked to this root");
    expect(md).toContain("storybloq node link <root>");
  });

  it("a node item named by a previous display id resolves; the commands name the record, never the typed ref", async () => {
    const { root, node } = await federation();
    const path = join(node, ".story", "tickets", "T-002.json");
    const rec = JSON.parse(await readFile(path, "utf-8"));
    await writeFile(path, JSON.stringify({ ...rec, previousDisplayIds: ["T-090"] }, null, 2) + "\n");
    const res = json(root, "ruling", "create", ...RULE, "--cites", "health:T-090");
    const [entry] = res.data.toCite as Array<{ id: string; mcp: string; cli: string }>;
    expect(entry!.id).toBe("T-002");
    expect(entry!.cli).toContain(" ticket update T-002 --add-cites-ruling ");
    expect(entry!.mcp).toContain('"id":"T-002"');
    expect(entry!.mcp + entry!.cli).not.toContain("T-090");
  });

  it("the same node item named twice prints one entry", async () => {
    const { root, node } = await federation();
    const canonical = json(node, "ticket", "get", "T-001").data.id as string;
    const res = json(root, "ruling", "create", ...RULE, "--cites", "health:T-001", "--cites", `health:${canonical}`);
    expect((res.data.toCite as unknown[]).length).toBe(1);
  });
});

describe("ISS-1429 commit 3: the bare-ref rule (R3) and the refusals, each writing nothing", () => {
  it("a bare ref on both boards is refused naming both", async () => {
    const { root, node } = await federation();
    const [r0, n0] = [await snapshotStory(root), await snapshotStory(node)];
    const res = json(root, "ruling", "create", ...RULE, "--cites", "T-001");
    expect(res.error.code).toBe("conflict");
    expect(res.error.message).toContain(".:T-001, health:T-001");
    expect([await snapshotStory(root), await snapshotStory(node)]).toEqual([r0, n0]);
  });

  it("a bare ref only on the root, with every node readable, cites as before", async () => {
    const { root } = await federation();
    for (let i = 0; i < 2; i += 1) ok(root, "ticket", "create", "--title", `Root ${i}`, "--type", "task", "--description", "x");
    const res = json(root, "ruling", "create", ...RULE, "--cites", "T-003");
    expect(res.data.toCite).toBeUndefined();
    expect(cites(root, "ticket", "T-003")).toEqual([res.data.id]);
  });

  it("a bare ref only on a node is refused naming the qualified form", async () => {
    const { root } = await federation();
    const res = json(root, "ruling", "create", ...RULE, "--cites", "T-002");
    expect(res.error.code).toBe("conflict");
    expect(res.error.message).toContain("health:T-002");
    expect(await rulingFiles(root)).toEqual([]);
  });

  it("an unreadable node makes a bare ref unverifiable; .:ref then cites the root's own item", async () => {
    const { root, node } = await federation();
    await rename(node, `${node}-moved`);
    const res = json(root, "ruling", "create", ...RULE, "--cites", "T-001");
    expect(res.error.code).toBe("conflict");
    expect(res.error.message).toContain("unverifiable");
    expect(res.error.message).toContain("health (");
    expect(res.error.message).toContain("cite .:T-001");
    expect(await rulingFiles(root)).toEqual([]);
    const rid = json(root, "ruling", "create", ...RULE, "--cites", ".:T-001").data.id as string;
    expect(cites(root, "ticket", "T-001")).toEqual([rid]);
  });

  it(".:ref cites the root only, and reads no node", async () => {
    const { root, node } = await federation();
    const n0 = await snapshotStory(node);
    const res = json(root, "ruling", "create", ...RULE, "--cites", ".:T-001");
    expect(res.data.toCite).toBeUndefined();
    expect(cites(root, "ticket", "T-001")).toEqual([res.data.id]);
    expect(await snapshotStory(node)).toBe(n0);
  });

  it("an unregistered node is not_found naming the registered ones; a missing node item is not_found", async () => {
    const { root } = await federation();
    const res = json(root, "ruling", "create", ...RULE, "--cites", "engine:T-001");
    expect(res.error.code).toBe("not_found");
    expect(res.error.message).toContain("registered: health");
    expect(json(root, "ruling", "create", ...RULE, "--cites", "health:T-099").error.code).toBe("not_found");
    expect(await rulingFiles(root)).toEqual([]);
  });

  it("a qualified ref on a board that is not an orchestrator is refused", async () => {
    const { node } = await federation();
    const res = json(node, "ruling", "create", ...RULE, "--cites", "health:T-001");
    expect(res.error.code).toBe("invalid_input");
    expect(res.error.message).toContain("needs an orchestrator");
  });

  it("a registered node that cannot be read refuses its qualified ref as io_error", async () => {
    const { root, node } = await federation();
    await rename(node, `${node}-moved`);
    const res = json(root, "ruling", "create", ...RULE, "--cites", "health:T-001");
    expect(res.error.code).toBe("io_error");
    expect(await rulingFiles(root)).toEqual([]);
  });
});

describe("ISS-1429 commit 3: the root's own items", () => {
  it(".:ref works on a board that is not an orchestrator too", async () => {
    const plain = await dir("iss1429c3-dot-");
    ok(plain, "init", "--name", "plain");
    ok(plain, "ticket", "create", "--title", "T", "--type", "task", "--description", "x");
    const rid = json(plain, "ruling", "create", ...RULE, "--cites", ".:T-001").data.id as string;
    expect(cites(plain, "ticket", "T-001")).toEqual([rid]);
  });

  it("a checkpoint answered on the root is cited even when a node holds an item with the same display id", async () => {
    const { root, node } = await federation();
    ok(root, "checkpoint", "enable");
    const cp = json(root, "checkpoint", "create", "--kind", "decision", "--question", "Ship it?", "--title", "Decide", "--owner", "owner").data;
    expect(cp.id).toBe("T-002");
    expect(json(node, "ticket", "get", "T-002").data.id).toBe("T-002");
    const e = cp.expected as { generation: number; revision: number; digest: string };
    const res = json(root, "ruling", "create", ...RULE, "--cites-answer", `T-002:${e.generation}:${e.revision}:${e.digest}`);
    expect(res.error, JSON.stringify(res.error)).toBeUndefined();
    expect(cites(root, "ticket", "T-002")).toEqual([res.data.id]);
    expect(cites(node, "ticket", "T-002")).toEqual([]);
  });
});

describe("Codex Z1: a record the lenient load excluded is never read as absent", () => {
  const corrupt = (board: string, kind: string, file: string) => writeFile(join(board, ".story", kind, file), "{ not json");

  it("a valid root item and a malformed same-named node item: the bare ref is unverifiable, .:ref still cites the root", async () => {
    const { root, node } = await federation();
    await corrupt(node, "tickets", "T-001.json");
    const res = json(root, "ruling", "create", ...RULE, "--cites", "T-001");
    expect(res.error?.code).toBe("conflict");
    expect(res.error.message).toContain("unverifiable");
    expect(res.error.message).toContain("health (1 ticket record file(s) there could not be loaded");
    expect(res.error.message).toContain("cite .:T-001");
    expect(await rulingFiles(root)).toEqual([]);
    const rid = json(root, "ruling", "create", ...RULE, "--cites", ".:T-001").data.id as string;
    expect(cites(root, "ticket", "T-001")).toEqual([rid]);
  });

  it("an excluded record of the other kind does not block a bare ref", async () => {
    const { root, node } = await federation();
    await corrupt(node, "issues", "ISS-001.json");
    for (let i = 0; i < 2; i += 1) ok(root, "ticket", "create", "--title", `Root ${i}`, "--type", "task", "--description", "x");
    const res = json(root, "ruling", "create", ...RULE, "--cites", "T-003");
    expect(res.error, JSON.stringify(res.error)).toBeUndefined();
    expect(cites(root, "ticket", "T-003")).toEqual([res.data.id]);
  });

  it("a qualified ref resolves when its own item loaded; it is invalid_record when its target is the excluded one", async () => {
    const { root, node } = await federation();
    await corrupt(node, "tickets", "T-001.json");
    expect(json(root, "ruling", "create", ...RULE, "--cites", "health:T-002").data.toCite[0].displayId).toBe("T-002");
    const bad = json(root, "ruling", "create", ...RULE, "--cites", "health:T-001");
    expect(bad.error.code).toBe("invalid_record");
    expect(bad.error.message).toContain("T-001 exists but could not be loaded");
    expect(await rulingFiles(root)).toHaveLength(1);
  });

  it("a qualified miss on a node holding an unidentifiable excluded record is refused, not called absent", async () => {
    const { root, node } = await federation();
    await corrupt(node, "tickets", "scratch.json");
    const res = json(root, "ruling", "create", ...RULE, "--cites", "health:T-077");
    expect(res.error.code).toBe("conflict");
    expect(res.error.message).toContain("cannot be told apart");
    expect(res.error.message).toContain(".story/tickets/scratch.json");
  });

  it("the root's own inventory is not lenient: create refuses a root with an excluded record before any cite is judged", async () => {
    const { root } = await federation();
    await corrupt(root, "tickets", "T-005.json");
    const res = json(root, "ruling", "create", ...RULE, "--cites", "T-005");
    expect(res.error.code).toBe("project_corrupt");
    expect(await rulingFiles(root)).toEqual([]);
  });
});

describe("ISS-1429 commit 3: MCP parity", () => {
  it("storybloq_ruling_write create with a qualified cite returns toCite; a bare ref on both boards is refused", async () => {
    const { root, node } = await federation();
    const c = await mcp(root);
    const base = { action: "create", text: "Use the shared cache for both apps.", context: "Which cache should the apps use?", attribution: "owner-direct", date: "2026-12-06", clientTaskId: "iss1429" };
    const good = await c.callTool({ name: "storybloq_ruling_write", arguments: { ...base, cites: ["health:T-001"] } });
    const bad = await c.callTool({ name: "storybloq_ruling_write", arguments: { ...base, cites: ["T-001"] } });
    await c.close();
    expect(good.isError ?? false, text(good)).toBe(false);
    expect(text(good)).toContain("- health:T-001\n  MCP: storybloq_ticket_update");
    expect(cites(node, "ticket", "T-001")).toEqual([]);
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain(".:T-001, health:T-001");
  });
});

describe("ISS-1429 T5: issue update --node on the CLI", () => {
  it("targets the node's issue from the root", async () => {
    const { root, node } = await federation();
    const cfgPath = join(root, ".story", "config.json");
    const cfg = JSON.parse(await readFile(cfgPath, "utf-8"));
    cfg.federation = { ...(cfg.federation ?? {}), allowNodeWrites: true };
    await writeFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
    ok(root, "issue", "update", "ISS-001", "--node", "health", "--add-cites-ruling", "r-aaaaaaaaaaaaaaaa");
    expect(cites(node, "issue", "ISS-001")).toEqual(["r-aaaaaaaaaaaaaaaa"]);
  });
});

describe("ISS-1429 commit 4: an explicit node on create is a single-board write under allowNodeWrites", () => {
  const allowNodeWrites = async (root: string) => {
    const cfgPath = join(root, ".story", "config.json");
    const cfg = JSON.parse(await readFile(cfgPath, "utf-8"));
    cfg.federation = { ...(cfg.federation ?? {}), allowNodeWrites: true };
    await writeFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
  };

  it("CLI --node writes the ruling into the node's board only, and a bare cite there names the node's item", async () => {
    const { root, node } = await federation();
    await allowNodeWrites(root);
    const res = json(root, "ruling", "create", ...RULE, "--node", "health", "--cites", "T-002");
    expect(res.error, JSON.stringify(res.error)).toBeUndefined();
    expect(await rulingFiles(node)).toHaveLength(1);
    expect(await rulingFiles(root)).toEqual([]);
    expect(cites(node, "ticket", "T-002")).toEqual([res.data.id]);
    expect(res.data.toCite).toBeUndefined();
  });

  it("CLI --node is refused while node writes are disabled, and nothing is written on either board", async () => {
    const { root, node } = await federation();
    const res = json(root, "ruling", "create", ...RULE, "--node", "health");
    expect(res.error.message).toContain("Node writes are disabled");
    expect([await rulingFiles(root), await rulingFiles(node)]).toEqual([[], []]);
  });

  it("CLI --node is refused on a board that is not an orchestrator; --node . is the orchestrator's own board", async () => {
    const { root, node } = await federation();
    const onNode = json(node, "ruling", "create", ...RULE, "--node", "health");
    expect(onNode.error).toBeDefined();
    expect(await rulingFiles(node)).toEqual([]);
    expect(json(root, "ruling", "create", ...RULE, "--node", ".").error).toBeUndefined();
    expect(await rulingFiles(root)).toHaveLength(1);
  });

  it("MCP node on storybloq_ruling_write create writes on the node; refused while node writes are disabled", async () => {
    const { root, node } = await federation();
    const base = { action: "create", text: "Use the shared cache for both apps.", context: "Which cache should the apps use?", attribution: "owner-direct", date: "2026-12-06", clientTaskId: "iss1429", node: "health" };
    const c1 = await mcp(root);
    const refused = await c1.callTool({ name: "storybloq_ruling_write", arguments: base });
    await c1.close();
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("Node writes disabled");
    expect(await rulingFiles(node)).toEqual([]);
    await allowNodeWrites(root);
    const c2 = await mcp(root);
    const done = await c2.callTool({ name: "storybloq_ruling_write", arguments: base });
    await c2.close();
    expect(done.isError ?? false, text(done)).toBe(false);
    expect(await rulingFiles(node)).toHaveLength(1);
    expect(await rulingFiles(root)).toEqual([]);
  });
});
