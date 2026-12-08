/**
 * ISS-1429 commit 2: `addCitesRuling` / `--add-cites-ruling` on ticket and
 * issue update ADDS ruling ids to an item's citations. It is the replacing
 * form's twin: the same validation, the same guards and the same stamps, so
 * every row that is not about the union itself compares the two on twin items.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { E2ECliFixture } from "../../helpers/e2e-cli.js";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile, readdir } from "node:fs/promises";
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

const A = "r-aaaaaaaaaaaaaaaa";
const B = "r-bbbbbbbbbbbbbbbb";
const C = "r-cccccccccccccccc";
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

async function board(): Promise<string> {
  const d = await realpath(await mkdtemp(join(tmpdir(), "iss1429-add-")));
  dirs.push(d);
  ok(d, "init", "--name", "board");
  return d;
}
const newTicket = (root: string, ...extra: string[]) =>
  json(root, "ticket", "create", "--title", "T", "--type", "task", "--description", "x", ...extra).data.id as string;
const newIssue = (root: string, ...extra: string[]) =>
  json(root, "issue", "create", "--title", "I", "--severity", "low", "--impact", "x", ...extra).data.id as string;
const cites = (root: string, kind: "ticket" | "issue", id: string) => (json(root, kind, "get", id).data.citesRulings ?? []) as string[];

/** Every file under .story/<dir>, by name, so a write and a no-op can be told apart byte for byte. */
async function snapshot(root: string, dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const f of await readdir(join(root, ".story", dir))) out.set(f, await readFile(join(root, ".story", dir, f), "utf-8"));
  return out;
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

/** The outcome of one update, reduced to what the parity rows compare. */
function outcome(root: string, kind: "ticket" | "issue", id: string, ...args: string[]) {
  const before = json(root, kind, "get", id).data as Record<string, unknown>;
  const r = cli(root, kind, "update", id, ...args, "--format", "json");
  const after = json(root, kind, "get", id).data as Record<string, unknown>;
  const changed = Object.keys({ ...before, ...after }).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).sort();
  let code: string | undefined;
  try { code = JSON.parse(r.stdout).error?.code; } catch { code = "unparsed"; }
  return { status: r.status, code, changed, cites: (after.citesRulings ?? []) as string[] };
}

describe("ISS-1429 commit 2: the union", () => {
  it("adds to the stored list in order without duplicates, on tickets and issues, CLI and MCP", async () => {
    const root = await board();
    const t = newTicket(root, "--cites-ruling", A);
    ok(root, "ticket", "update", t, "--add-cites-ruling", B, C, A);
    expect(cites(root, "ticket", t)).toEqual([A, B, C]);
    const i = newIssue(root);
    ok(root, "issue", "update", i, "--add-cites-ruling", B);
    expect(cites(root, "issue", i)).toEqual([B]);
    const c = await mcp(root);
    const rt = await c.callTool({ name: "storybloq_ticket_update", arguments: { id: t, addCitesRuling: [A, "r-dddddddddddddddd"] } });
    const ri = await c.callTool({ name: "storybloq_issue_update", arguments: { id: i, addCitesRuling: [A] } });
    await c.close();
    expect([rt.isError ?? false, ri.isError ?? false], text(rt) + text(ri)).toEqual([false, false]);
    expect(cites(root, "ticket", t)).toEqual([A, B, C, "r-dddddddddddddddd"]);
    expect(cites(root, "issue", i)).toEqual([B, A]);
  });

  it("a union that adds nothing new changes exactly what the replacing form changes with the same list (stamp parity)", async () => {
    const root = await board();
    const u = newTicket(root, "--cites-ruling", A, B);
    const r = newTicket(root, "--cites-ruling", A, B);
    const viaUnion = outcome(root, "ticket", u, "--add-cites-ruling", B);
    const viaReplace = outcome(root, "ticket", r, "--cites-ruling", A, B);
    expect(viaUnion.status).toBe(0);
    expect(viaUnion.changed).toEqual(viaReplace.changed);
    // And one that does add: the same keys change as for the replacing form.
    const addU = outcome(root, "ticket", u, "--add-cites-ruling", C);
    const addR = outcome(root, "ticket", r, "--cites-ruling", A, B, C);
    expect(addU.changed).toEqual(addR.changed);
    expect(addU.cites).toEqual(addR.cites);
  });

  it("runs combined with a title or status edit, applying both", async () => {
    const root = await board();
    const t = newTicket(root, "--cites-ruling", A);
    ok(root, "ticket", "update", t, "--add-cites-ruling", B, "--title", "Renamed", "--status", "inprogress");
    const got = json(root, "ticket", "get", t).data;
    expect([got.title, got.status, got.citesRulings]).toEqual(["Renamed", "inprogress", [A, B]]);
  });

  it("two concurrent unions on one ticket keep both ids", async () => {
    const root = await board();
    const t = newTicket(root, "--cites-ruling", A);
    const run = (id: string) => new Promise<number>((res) => {
      const p = spawn(process.execPath, [CLI, "ticket", "update", t, "--add-cites-ruling", id], { cwd: root, env: fx.env({ STORYBLOQ_CLIENT_TASK_ID: "iss1429" }), stdio: "ignore" });
      p.on("exit", (code) => res(code ?? -1));
    });
    expect(await Promise.all([run(B), run(C)])).toEqual([0, 0]);
    expect(cites(root, "ticket", t).sort()).toEqual([A, B, C].sort());
  });
});

describe("ISS-1429 commit 2: validation", () => {
  it("is exclusive on presence with citesRuling and clearCitesRulings, and never empty (MCP)", async () => {
    const root = await board();
    const t = newTicket(root, "--cites-ruling", A);
    const before = await snapshot(root, "tickets");
    const c = await mcp(root);
    const calls = [
      { addCitesRuling: [B], citesRuling: [C] },
      { addCitesRuling: [B], citesRuling: [] },
      { addCitesRuling: [B], clearCitesRulings: true },
      { addCitesRuling: [] },
    ];
    const replies: string[] = [];
    for (const extra of calls) {
      const r = await c.callTool({ name: "storybloq_ticket_update", arguments: { id: t, ...extra } });
      expect(r.isError, JSON.stringify(extra)).toBe(true);
      replies.push(text(r));
    }
    await c.close();
    expect(replies.slice(0, 3).every((m) => m.includes("cannot be combined with --cites-ruling or --clear-cites-rulings"))).toBe(true);
    expect(replies[3]).toContain("--add-cites-ruling cannot be empty");
    expect(await snapshot(root, "tickets")).toEqual(before);
  });

  it("is exclusive on the CLI too, and refuses nothing written", async () => {
    const root = await board();
    const t = newTicket(root);
    expect(cli(root, "ticket", "update", t, "--add-cites-ruling", A, "--cites-ruling", B).status).not.toBe(0);
    expect(cli(root, "ticket", "update", t, "--add-cites-ruling", A, "--clear-cites-rulings").status).not.toBe(0);
    const i = newIssue(root);
    expect(cli(root, "issue", "update", i, "--add-cites-ruling", A, "--cites-ruling", B).status).not.toBe(0);
    expect(cites(root, "ticket", t)).toEqual([]);
    expect(cites(root, "issue", i)).toEqual([]);
  });

  it("a malformed id is refused exactly as the replacing form refuses it; a forward reference is allowed exactly as there", async () => {
    const root = await board();
    const u = newTicket(root);
    const r = newTicket(root);
    const badU = outcome(root, "ticket", u, "--add-cites-ruling", "R-1");
    const badR = outcome(root, "ticket", r, "--cites-ruling", "R-1");
    expect([badU.status, badU.code, badU.changed]).toEqual([badR.status, badR.code, badR.changed]);
    expect(badU.status).not.toBe(0);
    const fwdU = outcome(root, "ticket", u, "--add-cites-ruling", "r-ffffffffffffffff");
    const fwdR = outcome(root, "ticket", r, "--cites-ruling", "r-ffffffffffffffff");
    expect([fwdU.status, fwdU.cites]).toEqual([fwdR.status, fwdR.cites]);
  });
});

describe("ISS-1429 commit 2: parity with the replacing form on guarded items", () => {
  it("a complete ticket and a resolved issue", async () => {
    const root = await board();
    const tu = newTicket(root, "--cites-ruling", A);
    const tr = newTicket(root, "--cites-ruling", A);
    for (const t of [tu, tr]) ok(root, "ticket", "update", t, "--status", "complete", "--no-git-check");
    const u = outcome(root, "ticket", tu, "--add-cites-ruling", B);
    const r = outcome(root, "ticket", tr, "--cites-ruling", A, B);
    expect([u.status, u.code, u.changed, u.cites]).toEqual([r.status, r.code, r.changed, r.cites]);
    const iu = newIssue(root, "--cites-ruling", A);
    const ir = newIssue(root, "--cites-ruling", A);
    for (const i of [iu, ir]) ok(root, "issue", "update", i, "--status", "resolved", "--resolution", "done");
    const ui = outcome(root, "issue", iu, "--add-cites-ruling", B);
    const ri = outcome(root, "issue", ir, "--cites-ruling", A, B);
    expect([ui.status, ui.code, ui.changed, ui.cites]).toEqual([ri.status, ri.code, ri.changed, ri.cites]);
  });

  it("a ticket another session has claimed", async () => {
    const root = await board();
    const tu = newTicket(root, "--cites-ruling", A);
    const tr = newTicket(root, "--cites-ruling", A);
    for (const f of await readdir(join(root, ".story", "tickets"))) {
      const p = join(root, ".story", "tickets", f);
      const rec = JSON.parse(await readFile(p, "utf-8"));
      rec.claim = { user: "someone-else@example.test", branch: "other", since: "2026-12-06T00:00:00.000Z" };
      await writeFile(p, JSON.stringify(rec, null, 2) + "\n");
    }
    const u = outcome(root, "ticket", tu, "--add-cites-ruling", B);
    const r = outcome(root, "ticket", tr, "--cites-ruling", A, B);
    expect([u.status, u.code, u.changed, u.cites]).toEqual([r.status, r.code, r.changed, r.cites]);
  });

  it("an owner checkpoint ticket", async () => {
    const root = await board();
    ok(root, "checkpoint", "enable");
    const mk = () => json(root, "checkpoint", "create", "--kind", "decision", "--question", "Ship it?", "--title", "Decide", "--owner", "owner").data.id as string;
    const [cu, cr] = [mk(), mk()];
    const u = outcome(root, "ticket", cu, "--add-cites-ruling", B);
    const r = outcome(root, "ticket", cr, "--cites-ruling", B);
    expect([u.status, u.code, u.changed, u.cites]).toEqual([r.status, r.code, r.changed, r.cites]);
  });

  it("a team board behind its version fence refuses both, writing nothing", async () => {
    const root = await board();
    const tu = newTicket(root);
    const tr = newTicket(root);
    const path = join(root, ".story", "config.json");
    const config = JSON.parse(await readFile(path, "utf-8"));
    config.team = { enabled: true, minCliVersion: "99.0.0", mergeDriverVersion: 1 };
    await writeFile(path, JSON.stringify(config, null, 2) + "\n");
    const before = await snapshot(root, "tickets");
    const u = cli(root, "ticket", "update", tu, "--add-cites-ruling", B, "--format", "json");
    const r = cli(root, "ticket", "update", tr, "--cites-ruling", B, "--format", "json");
    expect(u.status).not.toBe(0);
    expect([u.status, JSON.parse(u.stdout).error?.code]).toEqual([r.status, JSON.parse(r.stdout).error?.code]);
    expect(await snapshot(root, "tickets")).toEqual(before);
  });
});
