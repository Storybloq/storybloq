/**
 * ISS-1429 commit 1: a linked node reads root rulings. `ruling get` falls back
 * to the root board, `ruling list` appends the root's rulings labelled, every
 * item read renders a cited root ruling resolved, and the plan-pin guard keeps
 * refusing when the root cannot be followed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerAllTools } from "../../../src/mcp/tools.js";
import { guardPlanNamesCitedRulings } from "../../../src/autonomous/plan-pin-guard.js";

vi.setConfig({ testTimeout: 60_000 });
const CLI = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) {
    await chmod(join(d, ".story", "tickets"), 0o755).catch(() => {});
    await rm(d, { recursive: true, force: true });
  }
});

const cli = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf-8", env: { ...process.env, STORYBLOQ_CLIENT_TASK_ID: "iss1429" } });
const ok = (cwd: string, ...args: string[]) => {
  const r = cli(cwd, ...args);
  if (r.status !== 0) throw new Error(`${args.join(" ")}: ${r.stdout}${r.stderr}`);
  return r.stdout;
};
const json = (cwd: string, ...args: string[]) => JSON.parse(cli(cwd, ...args, "--format", "json").stdout);

async function dir(prefix: string): Promise<string> {
  const d = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

/** An orchestrator and one node linked back to it; a root ruling the node's T-001 and ISS-001 cite. */
async function federation(): Promise<{ root: string; node: string; rid: string }> {
  const root = await dir("iss1429-root-");
  const node = await dir("iss1429-node-");
  ok(root, "init", "--name", "root", "--type", "orchestrator");
  ok(node, "init", "--name", "health");
  ok(root, "node", "add", "health", "--path", node);
  ok(node, "node", "link", root);
  const rid = json(root, "ruling", "create", "--text", "Use the shared cache for both apps.", "--context", "Which cache should the health app use?",
    "--attribution", "owner-direct", "--date", "2026-12-06", "--client-task-id", "iss1429").data.id as string;
  ok(node, "ticket", "create", "--title", "Wire the cache", "--type", "task", "--description", "x", "--cites-ruling", rid);
  ok(node, "issue", "create", "--title", "Cache misses on wake", "--severity", "low", "--impact", "x", "--cites-ruling", rid);
  return { root, node, rid };
}

async function mcp(root: string): Promise<Client> {
  const server = new McpServer({ name: "t", version: "0" });
  registerAllTools(server, root);
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}
const text = (r: { content: unknown }) => (r.content as Array<{ text: string }>).map((c) => c.text).join("\n");

describe("ISS-1429 commit 1: ruling get and list from a linked node", () => {
  it("get falls back to the root board and says so, on the CLI and over MCP", async () => {
    const { root, node, rid } = await federation();
    const got = json(node, "ruling", "get", rid);
    expect([got.data.id, got.data.servedBy, got.data.servedFrom]).toEqual([rid, "root", root]);
    expect(ok(node, "ruling", "get", rid).startsWith(`Board: root (${root})\n`)).toBe(true);
    const c = await mcp(node);
    const r = await c.callTool({ name: "storybloq_ruling_get", arguments: { id: rid } });
    await c.close();
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain(`Board: root (${root})`);
    // On the root itself nothing changes: no board line.
    expect(ok(root, "ruling", "get", rid)).not.toContain("Board: root");
  });

  it("an id on neither board is not_found naming both; a recorded root that moved is io_error naming it, never not_found", async () => {
    const { root, node, rid } = await federation();
    const missing = json(node, "ruling", "get", "r-0000000000000000");
    expect(missing.error.code).toBe("not_found");
    expect(missing.error.message).toContain(root);
    await rename(root, `${root}-moved`);
    dirs.push(`${root}-moved`);
    const moved = json(node, "ruling", "get", rid);
    expect(moved.error.code).toBe("io_error");
    expect(moved.error.message).toContain(`root rulings unavailable: path does not exist (recorded root: ${root})`);
  });

  it("list appends the root's rulings labelled; an unlinked board lists exactly as before", async () => {
    const { root, node, rid } = await federation();
    const listed = json(node, "ruling", "list");
    expect(listed.data.map((r: { id: string; board: string }) => [r.id, r.board])).toEqual([[rid, "root"]]);
    expect(ok(node, "ruling", "list")).toContain(`## Root board (${root})`);
    const plain = await dir("iss1429-plain-");
    ok(plain, "init", "--name", "plain");
    expect(ok(plain, "ruling", "list")).toBe("No rulings found.\n");
    expect(json(plain, "ruling", "list").data).toEqual([]);
    const own = json(root, "ruling", "list").data as Array<Record<string, unknown>>;
    expect(own.map((r) => r.board)).toEqual([undefined]);
  });

  it("from a worktree of the node, get still reaches the root", async () => {
    const { root, node, rid } = await federation();
    const git = (cwd: string, ...a: string[]) => spawnSync("git", ["-c", "user.email=t@t.t", "-c", "user.name=t", ...a], { cwd, encoding: "utf-8" });
    git(node, "init", "-q");
    git(node, "add", "-A");
    git(node, "commit", "-qm", "init");
    const wt = `${node}-wt`;
    dirs.push(wt);
    expect(git(node, "worktree", "add", "-q", "--detach", wt).status).toBe(0);
    expect(json(wt, "ruling", "get", rid).data.servedFrom).toBe(root);
  });
});

describe("ISS-1429 commit 1: item reads on a node render a cited root ruling resolved", () => {
  it("ticket get, issue get, the lists, phase tickets, blocked and next", async () => {
    const { node, rid } = await federation();
    const reads: string[][] = [
      ["ticket", "get", "T-001"], ["issue", "get", "ISS-001"], ["ticket", "list"], ["issue", "list"], ["ticket", "next"],
    ];
    for (const args of reads) {
      const out = ok(node, ...args);
      expect(out, args.join(" ")).toContain(rid);
      expect(out, args.join(" ")).not.toContain("not found");
    }
    const t = json(node, "ticket", "get", "T-001").data;
    expect(JSON.stringify(t)).toContain('"status":"resolved"');
  });
});

describe("ISS-1429 commit 1: the plan-pin guard still fails closed for a node item citing a root ruling", () => {
  it("resolved root: a plan naming the id passes and one that does not is refused", async () => {
    const { node, rid } = await federation();
    expect((await guardPlanNamesCitedRulings(node, "T-001", `plan honours ${rid}`)).ok).toBe(true);
    expect((await guardPlanNamesCitedRulings(node, "T-001", "plan")).ok).toBe(false);
  });

  it("root unreadable (moved): refused as unreadable-orchestrator", async () => {
    const { root, node, rid } = await federation();
    await rename(root, `${root}-moved`);
    dirs.push(`${root}-moved`);
    const v = await guardPlanNamesCitedRulings(node, "T-001", `plan honours ${rid}`);
    expect(v.ok).toBe(false);
    expect((v as { instruction: string }).instruction).toContain(`${rid} could not be resolved to a current ruling (unreadable-orchestrator)`);
  });

  it("no pointer: refused as missing", async () => {
    const { node, rid } = await federation();
    const path = join(node, ".story", "config.json");
    const config = JSON.parse(await readFile(path, "utf-8"));
    delete config.orchestrator;
    await writeFile(path, JSON.stringify(config, null, 2) + "\n");
    const v = await guardPlanNamesCitedRulings(node, "T-001", `plan honours ${rid}`);
    expect(v.ok).toBe(false);
    expect((v as { instruction: string }).instruction).toContain(`${rid} is cited but missing from the ledger`);
  });

  it("the node ledger unreadable: refused, escalate", async () => {
    const { node, rid } = await federation();
    await chmod(join(node, ".story", "tickets"), 0o000);
    const v = await guardPlanNamesCitedRulings(node, "T-001", `plan honours ${rid}`);
    expect(v.ok).toBe(false);
    expect((v as { instruction: string }).instruction).toContain("Escalate");
  });
});
