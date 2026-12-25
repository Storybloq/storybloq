/**
 * ISS-1488 commit 2 (plan A v4, M1 to M8b): `storybloq_land` over MCP,
 * through a real in-memory client against registerAllTools and the
 * bare-origin fixture. Each row names the mutant it kills in the plan.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerAllTools } from "../../src/mcp/tools.js";
import { registerDegradedTools } from "../../src/mcp/degraded-tools.js";
import { landToolCall } from "../../src/mcp/land-tool.js";
import { runLand } from "../../src/core/land-run.js";
import { writeLandingReceipt } from "../../src/cli/commands/land.js";
import { cleanupTempDirs, isolateGit } from "./board-git-fixtures.js";
import { GIT_BIN_DIR, commit, fixture, g, landingsOf, remoteTip, type Fx } from "../core/land-fixtures.js";
import { __testing as staleness } from "../../src/autonomous/binary-staleness.js";

// D3: a switch that makes core runLand throw, for the thrown-outcome row.
const boom = vi.hoisted(() => ({ on: false }));
vi.mock("../../src/core/land-run.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/land-run.js")>();
  return {
    ...actual,
    runLand: (async (...a: Parameters<typeof actual.runLand>) => {
      if (boom.on) throw new Error("land exploded");
      return actual.runLand(...a);
    }) as typeof actual.runLand,
  };
});

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "land-golden");
const SENTINEL = "SENTINEL-1488c2";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { boom.on = false; staleness.reset(); vi.unstubAllEnvs(); vi.restoreAllMocks(); restoreGit(); cleanupTempDirs(); });

async function connect(register: (s: McpServer) => void): Promise<Client> {
  const server = new McpServer({ name: "storybloq", version: "0.0.0" });
  register(server);
  const client = new Client({ name: "land-test", version: "0.0.0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}

/**
 * The fixture's fake gitleaks comes first on PATH, as in the e2e rows, and a
 * git shim beside it logs every push attempt before running the real git, so
 * "no push" means no attempt, not only an unchanged remote.
 */
function useFixtureEnv(fx: Fx): void {
  const shim = join(fx.fake, "git");
  writeFileSync(shim, `#!/bin/sh\nfor a in "$@"; do [ "$a" = push ] && echo push >> "${pushLog(fx)}"; done\nexec "${GIT_BIN_DIR}/git" "$@"\n`);
  chmodSync(shim, 0o755);
  vi.stubEnv("PATH", fx.env.PATH!);
  vi.stubEnv("HOME", fx.home);
}

const pushLog = (fx: Fx): string => join(fx.base, "push-attempts.log");
const pushAttempts = (fx: Fx): number =>
  existsSync(pushLog(fx)) ? readFileSync(pushLog(fx), "utf-8").split("\n").filter(Boolean).length : 0;

interface Reply {
  isError: boolean;
  text: string;
  /** Every content block, the JSON envelope first. */
  texts: string[];
  /** The whole callTool result. */
  raw: unknown;
  data: Record<string, unknown> & { status?: string; held?: { step: string; reason: string }; receipt?: { status: string }; git?: { path: string; state: string }[] };
}

async function land(client: Client, args: Record<string, unknown>): Promise<Reply> {
  const r = await client.callTool({ name: "storybloq_land", arguments: args });
  const texts = (r.content as { type: string; text: string }[]).map((c) => c.text);
  let data: Reply["data"] = {};
  try { data = (JSON.parse(texts[0]!) as { data: Reply["data"] }).data; } catch { /* a refusal is plain text */ }
  return { isError: r.isError === true, text: texts[0]!, texts, raw: r, data };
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
    expect(r.texts).toHaveLength(1);
    expect(r.data.status).toBe("landed");
    expect(landingsOf(fx.ticket.path)).toHaveLength(1);
    expect(pushAttempts(fx)).toBe(1);
    // D5: the recorded receipt write reaches the reply's git report.
    expect(r.data.git).toEqual([{ path: fx.ticket.path.slice(fx.board.length + 1), state: "modified" }]);
    const golden = readFileSync(join(GOLDEN, "landed-item.json.txt"), "utf-8");
    const cliJson = golden.slice(golden.indexOf("--- stdout\n") + 11, golden.indexOf("--- stderr"));
    expect(JSON.parse(normalise(fx, r.text))).toEqual(JSON.parse(cliJson));
  }, 60_000);

  it("M2: a sha behind origin is held at fast-forward with no push attempt, as an MCP error with the full result", async () => {
    const fx = await fixture();
    useFixtureEnv(fx);
    const behind = g(fx.repo, "rev-parse", `${fx.T}^`).trim();
    const client = await connect((s) => registerAllTools(s, fx.board));
    const r = await land(client, { sha: behind });
    expect(r.isError).toBe(true);
    expect(r.data.status).toBe("held");
    expect(r.data.held?.step).toBe("fast-forward");
    expect(pushAttempts(fx)).toBe(0);
    expect(remoteTip(fx)).toBe(fx.T);
  }, 60_000);

  it("M2b: a sha already at the remote tip is held at fast-forward with no push attempt", async () => {
    const fx = await fixture();
    useFixtureEnv(fx);
    const client = await connect((s) => registerAllTools(s, fx.board));
    const r = await land(client, { sha: fx.T });
    expect(r.isError).toBe(true);
    expect(r.data.held?.step).toBe("fast-forward");
    expect(pushAttempts(fx)).toBe(0);
    expect(remoteTip(fx)).toBe(fx.T);
  }, 60_000);

  it("D1: a landing whose receipt failed is an MCP error that still says landed", async () => {
    const fx = await fixture();
    useFixtureEnv(fx);
    const raw = JSON.parse(readFileSync(fx.ticket.path, "utf-8")) as Record<string, unknown>;
    writeFileSync(fx.ticket.path, JSON.stringify({ ...raw, landings: "x" }, null, 2));
    const sha = commit(fx, { "b.txt": "b\n" });
    const client = await connect((s) => registerAllTools(s, fx.board));
    const r = await land(client, { sha: "HEAD", item: fx.ticket.display });
    expect(r.isError).toBe(true);
    expect(r.data.status).toBe("landed");
    expect(r.data.receipt?.status).toBe("failed");
    expect(remoteTip(fx)).toBe(sha);
  }, 60_000);

  it("D2: a nested repo with no board of its own never borrows the enclosing project's board", async () => {
    const outer = await fixture();
    useFixtureEnv(outer);
    // A second repository inside the outer project's tree, with its own remote and no .story/.
    const inner = join(outer.board, "vendor", "inner");
    mkdirSync(inner, { recursive: true });
    const innerOrigin = join(outer.base, "inner-origin.git");
    g(outer.base, "init", "-q", "--bare", "-b", "main", innerOrigin);
    g(inner, "init", "-q", "-b", "main");
    writeFileSync(join(inner, "x.txt"), "x\n");
    g(inner, "add", "-A");
    g(inner, "commit", "-q", "-m", "x");
    g(inner, "remote", "add", "origin", innerOrigin);
    g(inner, "push", "-q", "origin", "main");
    const tip = g(innerOrigin, "rev-parse", "main").trim();
    writeFileSync(join(inner, "y.txt"), "y\n");
    g(inner, "add", "-A");
    g(inner, "commit", "-q", "-m", "y");
    const ticket = readFileSync(outer.ticket.path, "utf-8");
    const before = pushAttempts(outer);
    const client = await connect((s) => registerAllTools(s, outer.board));
    const r = await land(client, { sha: "HEAD", repo: inner, item: outer.ticket.display });
    expect(r.isError).toBe(true);
    expect(r.data.held?.step).toBe("preflight");
    expect(r.data.held?.reason).toContain("outside the repository");
    expect(pushAttempts(outer)).toBe(before);
    expect(g(innerOrigin, "rev-parse", "main").trim()).toBe(tip);
    expect(readFileSync(outer.ticket.path, "utf-8")).toBe(ticket);
  }, 60_000);

  it("D3: a stale server binary adds its notice as a separate block on landed, held and thrown outcomes", async () => {
    staleness.setStartupFingerprint({ sha256: "old" });
    staleness.setStatProbe(() => null);
    staleness.setDiskProbe(() => ({ sha256: "new" }));
    const note = "Server binary is stale (fingerprint mismatch); restart the client.";
    const fx = await fixture();
    useFixtureEnv(fx);
    commit(fx, { "b.txt": "b\n" });
    const client = await connect((s) => registerAllTools(s, fx.board));
    const held = await land(client, { sha: fx.T });
    expect(held.isError).toBe(true);
    expect(held.data.status).toBe("held");
    expect(held.texts).toEqual([held.text, note]);
    const landed = await land(client, { sha: "HEAD" });
    expect(landed.isError).toBe(false);
    expect(landed.data.status).toBe("landed");
    expect(landed.texts).toEqual([landed.text, note]);
    boom.on = true;
    const thrown = await land(client, { sha: "HEAD" });
    expect(thrown.isError).toBe(true);
    expect(JSON.parse(thrown.text)).toEqual({ version: 1, error: { code: "io_error", message: "land exploded" } });
    expect(thrown.texts).toEqual([thrown.text, note]);
  }, 90_000);

  it("E1: a stalled board discovery times out into a preflight hold without blocking the event loop", async () => {
    const fx = await fixture();
    useFixtureEnv(fx);
    commit(fx, { "b.txt": "b\n" });
    const ticket = readFileSync(fx.ticket.path, "utf-8");
    // Only the board check asks for --show-toplevel without --git-dir; land's own discovery adds it.
    const shim = join(fx.fake, "git");
    // The replacement keeps useFixtureEnv's push logging first, so the zero-attempt assertion below can fail.
    writeFileSync(shim, [
      "#!/bin/sh",
      `for a in "$@"; do [ "$a" = push ] && echo push >> "${pushLog(fx)}"; done`,
      "top=; dir=",
      'for a in "$@"; do case "$a" in --show-toplevel) top=1;; --git-dir) dir=1;; esac; done',
      '[ -n "$top" ] && [ -z "$dir" ] && sleep 3',
      `exec "${GIT_BIN_DIR}/git" "$@"`,
      "",
    ].join("\n"));
    chmodSync(shim, 0o755);
    // Another request's work: a 50 ms timer must fire on time while discovery stalls.
    const started = Date.now();
    let tickAt = 0;
    const tick = new Promise<void>((r) => setTimeout(() => { tickAt = Date.now(); r(); }, 50));
    const pending = Promise.resolve(landToolCall(fx.board, { sha: "HEAD", item: fx.ticket.display }, { discoveryTimeoutMs: 500 }));
    await tick;
    expect(tickAt - started).toBeLessThan(400);
    const call = await pending;
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(call.opts.boardRoot).toBeNull();
    expect(call.opts.boardError).toContain("timed out");
    const run = await runLand(call.opts, { tool: "storybloq_land", gitEnv: call.gitEnv, writeReceipt: writeLandingReceipt });
    expect(run.result.status).toBe("held");
    expect(run.result.held?.step).toBe("preflight");
    expect(pushAttempts(fx)).toBe(0);
    expect(readFileSync(fx.ticket.path, "utf-8")).toBe(ticket);
  }, 60_000);

  it("M3: a credential-bearing remote is held at preflight and the credential appears nowhere in the reply", async () => {
    const fx = await fixture();
    useFixtureEnv(fx);
    commit(fx, { "b.txt": "b\n" });
    g(fx.repo, "remote", "set-url", "origin", `https://user:${SENTINEL}@127.0.0.1:9/x.git`);
    const client = await connect((s) => registerAllTools(s, fx.board));
    const r = await land(client, { sha: "HEAD", item: fx.ticket.display });
    expect(r.data.held?.step).toBe("preflight");
    expect(JSON.stringify(r.raw)).not.toContain(SENTINEL);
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
