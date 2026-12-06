/**
 * ISS-1488 commit 2 (plan A v4, M1 to M8b): `storybloq_land` over MCP,
 * through a real in-memory client against registerAllTools and the
 * bare-origin fixture. Each row names the mutant it kills in the plan.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerAllTools } from "../../src/mcp/tools.js";
import { registerDegradedTools } from "../../src/mcp/index.js";
import { cleanupTempDirs, isolateGit } from "./board-git-fixtures.js";
import { commit, fixture, g, landingsOf, remoteTip, type Fx } from "../core/land-fixtures.js";

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "land-golden");
const SENTINEL = "SENTINEL-1488c2";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); restoreGit(); cleanupTempDirs(); });

async function connect(register: (s: McpServer) => void): Promise<Client> {
  const server = new McpServer({ name: "storybloq", version: "0.0.0" });
  register(server);
  const client = new Client({ name: "land-test", version: "0.0.0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}

/** The fixture's fake gitleaks comes first on PATH, as in the e2e rows. */
function useFixtureEnv(fx: Fx): void {
  vi.stubEnv("PATH", fx.env.PATH!);
  vi.stubEnv("HOME", fx.home);
}

interface Reply { isError: boolean; text: string; data: Record<string, unknown> & { status?: string; held?: { step: string; reason: string }; receipt?: { status: string } } }

async function land(client: Client, args: Record<string, unknown>): Promise<Reply> {
  const r = await client.callTool({ name: "storybloq_land", arguments: args });
  const text = (r.content as { type: string; text: string }[])[0]!.text;
  let data: Reply["data"] = {};
  try { data = (JSON.parse(text) as { data: Reply["data"] }).data; } catch { /* a refusal is plain text */ }
  return { isError: r.isError === true, text, data };
}

function normalise(fx: Fx, text: string): string {
  let out = text;
  for (const p of [realpathSync(fx.base), fx.base]) out = out.split(p).join("<BASE>");
  const seen = new Map<string, string>();
  out = out.replace(/\b[0-9a-f]{40}\b/g, (h) => {
    if (!seen.has(h)) seen.set(h, `<SHA${seen.size + 1}>`);
    return seen.get(h)!;
  });
  const short = new Map<string, string>();
  for (const [h, name] of seen) short.set(h.slice(0, 8), name.replace(">", ":8>"));
  out = out.replace(/\b[0-9a-f]{8}\b/g, (h) => short.get(h) ?? h);
  return out.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<TIME>");
}

describe("storybloq_land (ISS-1488 commit 2)", () => {
  it("M1: a landing with an item returns the CLI's JSON data (F1-golden), with the receipt written", async () => {
    const fx = await fixture();
    useFixtureEnv(fx);
    commit(fx, { "b.txt": "b\n" });
    const client = await connect((s) => registerAllTools(s, fx.board));
    const r = await land(client, { sha: "HEAD", item: fx.ticket.display });
    expect(r.isError).toBe(false);
    expect(r.data.status).toBe("landed");
    expect(landingsOf(fx.ticket.path)).toHaveLength(1);
    const golden = readFileSync(join(GOLDEN, "landed-item.json.txt"), "utf-8");
    const cliJson = golden.slice(golden.indexOf("--- stdout\n") + 11, golden.indexOf("--- stderr"));
    expect(JSON.parse(normalise(fx, r.text))).toEqual(JSON.parse(cliJson));
  }, 60_000);

  it("M2: a sha behind origin is held at fast-forward with no network push", async () => {
    const fx = await fixture();
    useFixtureEnv(fx);
    const before = g(fx.origin, "rev-parse", "main");
    // Server-side receive log: a hold before the push must leave it empty.
    const log = join(fx.base, "receives.log");
    writeFileSync(join(fx.origin, "hooks", "pre-receive"), `#!/bin/sh\necho receive >> "${log}"\nexit 0\n`);
    chmodSync(join(fx.origin, "hooks", "pre-receive"), 0o755);
    const client = await connect((s) => registerAllTools(s, fx.board));
    const r = await land(client, { sha: fx.T });
    expect(r.data.status).toBe("held");
    expect(r.data.held?.step).toBe("fast-forward");
    expect(g(fx.origin, "rev-parse", "main")).toBe(before);
    expect(existsSync(log)).toBe(false);
  }, 60_000);

  it("M3: a credential-bearing remote is held at preflight and the credential appears nowhere in the reply", async () => {
    const fx = await fixture();
    useFixtureEnv(fx);
    commit(fx, { "b.txt": "b\n" });
    g(fx.repo, "remote", "set-url", "origin", `https://user:${SENTINEL}@127.0.0.1:9/x.git`);
    const client = await connect((s) => registerAllTools(s, fx.board));
    const r = await land(client, { sha: "HEAD", item: fx.ticket.display });
    expect(r.data.held?.step).toBe("preflight");
    expect(r.text).not.toContain(SENTINEL);
  }, 60_000);

  it("M4: an unknown key is refused, and there is no commit argument", async () => {
    const fx = await fixture();
    const client = await connect((s) => registerAllTools(s, fx.board));
    const tool = (await client.listTools()).tools.find((t) => t.name === "storybloq_land");
    expect(tool).toBeDefined();
    expect(Object.keys((tool!.inputSchema as { properties: object }).properties)).not.toContain("commit");
    const r = await land(client, { sha: "HEAD", bogus: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("bogus");
  }, 60_000);

  it("M5: the degraded server does not list storybloq_land", async () => {
    const client = await connect((s) => registerDegradedTools(s));
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("storybloq_land");
  });

  it("M6: with repo omitted it lands from the server's project, never the server's cwd", async () => {
    const fx = await fixture();
    const other = await fixture();
    useFixtureEnv(fx);
    const sha = commit(fx, { "b.txt": "b\n" });
    commit(other, { "c.txt": "c\n" });
    const otherTip = remoteTip(other);
    vi.spyOn(process, "cwd").mockReturnValue(other.repo);
    const client = await connect((s) => registerAllTools(s, fx.board));
    const r = await land(client, { sha: "HEAD" });
    expect(r.data.status).toBe("landed");
    expect(r.data.repo).toBe(fx.repo);
    expect(remoteTip(fx)).toBe(sha);
    expect(remoteTip(other)).toBe(otherTip);
  }, 60_000);

  it("M7: an empty pattern reaches core and is refused by name", async () => {
    const fx = await fixture();
    useFixtureEnv(fx);
    commit(fx, { "b.txt": "b\n" });
    const client = await connect((s) => registerAllTools(s, fx.board));
    const r = await land(client, { sha: "HEAD", trailerPatterns: [""] });
    expect(r.data.held?.step).toBe("preflight");
    expect(r.data.held?.reason).toBe("invalid pattern trailer-pattern 1: empty");
  }, 60_000);

  for (const envOverride of [false, true]) {
    it(`M8${envOverride ? "b" : ""}: an explicit repo lands there and records on its own board only${envOverride ? ", whatever STORYBLOQ_PROJECT_ROOT says" : ""}`, async () => {
      const server = await fixture();
      const cwd = await fixture();
      const selected = await fixture();
      useFixtureEnv(selected);
      if (envOverride) vi.stubEnv("STORYBLOQ_PROJECT_ROOT", server.board);
      const sha = commit(selected, { "b.txt": "b\n" });
      const tips = [remoteTip(server), remoteTip(cwd)];
      const tickets = [readFileSync(server.ticket.path, "utf-8"), readFileSync(cwd.ticket.path, "utf-8")];
      vi.spyOn(process, "cwd").mockReturnValue(cwd.repo);
      const client = await connect((s) => registerAllTools(s, server.board));
      const r = await land(client, { sha: "HEAD", repo: selected.repo, item: selected.ticket.display });
      expect(r.data.status).toBe("landed");
      expect(r.data.boardRoot).toBe(selected.board);
      expect(remoteTip(selected)).toBe(sha);
      expect(landingsOf(selected.ticket.path)).toHaveLength(1);
      expect([remoteTip(server), remoteTip(cwd)]).toEqual(tips);
      expect([readFileSync(server.ticket.path, "utf-8"), readFileSync(cwd.ticket.path, "utf-8")]).toEqual(tickets);
    }, 90_000);
  }
});
