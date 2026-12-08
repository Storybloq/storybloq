/**
 * ISS-1481: a write-time hygiene warning on prose writes. Pen ruling on
 * Codex G1 to G4: bounded scan and report; the report sits in the JSON
 * envelope beside `version` and `data`, never inside `data`; entries carry
 * field, line and kind only, never the matched text; the decoration is a
 * best-effort step of its own that never touches the write.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { E2ECliFixture } from "../../helpers/e2e-cli.js";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerAllTools } from "../../../src/mcp/tools.js";
import {
  DEFAULT_HYGIENE_PATTERNS, PROSE_HYGIENE_MAX_ENTRIES, PROSE_HYGIENE_SCAN_CHARS, proseHygieneIo, decorateProseHygiene, proseHygieneFormatSeams,
  proseHygieneSeams, scanProseHygiene,
} from "../../../src/core/command-hygiene.js";
import { DEFAULT_HYGIENE_PATTERNS as LAND_PATTERNS } from "../../../src/core/land.js";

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
  proseHygieneSeams.beforeScan = null;
  proseHygieneFormatSeams.beforeFormat = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function board(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "iss1481-")));
  dirs.push(root);
  cli(root, [], "init", "--name", "h");
  return root;
}
function cli(cwd: string, input: string | [], ...args: string[]): { status: number | null; stdout: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf-8", env: fx.env({ STORYBLOQ_CLIENT_TASK_ID: "iss1481", CLAUDE_CODE_SESSION_ID: "" }), maxBuffer: 64 * 1024 * 1024, ...(typeof input === "string" ? { input } : {}) });
  // Codex J2: a spawn that never ran (E2BIG and the like) is a failure, never an empty reply.
  if (r.error) throw new Error(`${args.slice(0, 3).join(" ")}: ${r.error.message}`);
  return { status: r.status, stdout: r.stdout };
}
const json = (cwd: string, ...args: string[]) => JSON.parse(cli(cwd, [], ...args, "--format", "json").stdout) as Record<string, any>;
async function mcp(root: string): Promise<Client> {
  const server = new McpServer({ name: "t", version: "0" });
  registerAllTools(server, root);
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}
const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content).map((c) => c.text).join("\n");
const HOME = "/Users/alice/x";

describe("ISS-1481: the warning on a prose write", () => {
  it("a handover with a home path succeeds, keeps its bytes, and the reply names field, line and kind only", async () => {
    const root = await board();
    const body = `# H\n\nSee ${HOME} and 192.168.1.7.\n`;
    const r = cli(root, body, "handover", "create", "--stdin", "--slug", "h", "--format", "json");
    expect(r.status).toBe(0);
    const env = JSON.parse(r.stdout);
    expect(env.hygiene).toEqual({ entries: [{ field: "content", line: 3, kind: "home-path" }, { field: "content", line: 3, kind: "private-ip" }], complete: true });
    expect(env.data.hygiene).toBeUndefined();
    const [file] = (await readdir(join(root, ".story", "handovers"))).filter((f) => f.endsWith(".md"));
    expect(await readFile(join(root, ".story", "handovers", file!), "utf-8")).toBe(body);
    // G3: the added diagnostics hold none of the matched input.
    const added = JSON.stringify(env.hygiene);
    for (const s of ["alice", "/Users", "192.168", "x"]) expect(added).not.toContain(s);
    const md = cli(root, body, "handover", "create", "--stdin", "--slug", "h2").stdout;
    const line = md.split("\n").find((l) => l.startsWith("Hygiene: "))!;
    expect(line).toBe("Hygiene: content line 3 holds a home path; content line 3 holds a private IPv4 address. The write succeeded; a relative path or ~ keeps these out of a shared ledger.");
  });

  it("each surface names its field; a clean write has no hygiene key and no Hygiene line", async () => {
    const root = await board();
    expect(json(root, "ticket", "create", "--title", "t", "--type", "task", "--description", `a\n${HOME}`).hygiene.entries).toEqual([{ field: "description", line: 2, kind: "home-path" }]);
    expect(json(root, "issue", "create", "--title", "i", "--severity", "low", "--impact", "/tmp/x.sock").hygiene.entries).toEqual([{ field: "impact", line: 1, kind: "socket-path" }]);
    expect(json(root, "note", "create", "--content", `10.0.0.1`).hygiene.entries).toEqual([{ field: "content", line: 1, kind: "private-ip" }]);
    expect(json(root, "lesson", "create", "--title", "l", "--content", "c", "--context", HOME, "--source", "review").hygiene.entries).toEqual([{ field: "context", line: 1, kind: "home-path" }]);
    expect(json(root, "ruling", "create", "--text", "Use it.", "--context", HOME, "--attribution", "owner-direct", "--date", "2026-12-06", "--client-task-id", "x").hygiene.entries).toEqual([{ field: "context", line: 1, kind: "home-path" }]);
    const clean = json(root, "ticket", "create", "--title", "t2", "--type", "task", "--description", "10.200.300.1 is a version");
    expect("hygiene" in clean).toBe(false);
    expect(cli(root, [], "ticket", "create", "--title", "t3", "--type", "task", "--description", "ok").stdout).not.toContain("Hygiene:");
  });

  it("an update scans only the fields it sends", async () => {
    const root = await board();
    cli(root, [], "ticket", "create", "--title", "t", "--type", "task", "--description", HOME);
    expect("hygiene" in json(root, "ticket", "update", "T-001", "--title", "renamed")).toBe(false);
    expect(json(root, "ticket", "update", "T-001", "--description", HOME).hygiene.entries).toEqual([{ field: "description", line: 1, kind: "home-path" }]);
  });

  it("a stored custom field named hygiene is never overwritten in the reply (G2)", async () => {
    const root = await board();
    cli(root, [], "ticket", "create", "--title", "t", "--type", "task", "--description", "ok");
    expect(cli(root, [], "ticket", "meta", "set", "T-001", "hygiene", '"mine"').status).toBe(0);
    const clean = json(root, "ticket", "update", "T-001", "--title", "t2");
    const flagged = json(root, "ticket", "update", "T-001", "--description", HOME);
    for (const env of [clean, flagged]) expect(JSON.stringify(env.data)).toContain('"hygiene":"mine"');
    expect("hygiene" in clean).toBe(false);
    expect(flagged.hygiene.entries).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(flagged))).toEqual(flagged);
  });
});

describe("ISS-1481 (G1): the scan and the report are bounded, and the write persists", () => {
  it("an oversized single line and oversized multiline input: bounded entries, the cut named, the bytes on disk whole", async () => {
    const root = await board();
    const single = `${HOME} `.repeat(200_000);
    const ran1 = cli(root, single, "note", "create", "--stdin", "--format", "json");
    expect(ran1.status).toBe(0);
    const r1 = JSON.parse(ran1.stdout);
    expect(r1.hygiene.entries.length).toBeLessThanOrEqual(PROSE_HYGIENE_MAX_ENTRIES);
    expect(r1.hygiene.complete).toBe(false);
    const multi = Array.from({ length: 50_000 }, (_, i) => `line ${i} ${HOME}`).join("\n");
    const r2 = cli(root, multi, "note", "create", "--stdin");
    expect(r2.status).toBe(0);
    const hy = r2.stdout.split("\n").find((l) => l.startsWith("Hygiene: "))!;
    expect(hy.split(" holds ").length - 1).toBe(PROSE_HYGIENE_MAX_ENTRIES);
    expect(hy).toContain("The scan stopped early, so later text may hold more.");
    expect(hy).not.toMatch(/\d+ more/);
    const notes = await readdir(join(root, ".story", "notes"));
    const stored = await Promise.all(notes.map((f) => readFile(join(root, ".story", "notes", f), "utf-8")));
    expect(stored.some((s) => JSON.parse(s).content === multi)).toBe(true);
  });

  it("the scanner keeps no array of all lines: a 2 MB line is scanned only to the budget, its line end never looked for past it", () => {
    proseHygieneIo.examined = 0;
    const report = scanProseHygiene({ content: `${"x".repeat(2_000_000)}${HOME}\nmore` });
    expect(report).toEqual({ entries: [], complete: false });
    expect(proseHygieneIo.examined).toBeLessThanOrEqual(PROSE_HYGIENE_SCAN_CHARS);
    proseHygieneIo.examined = 0;
    expect(scanProseHygiene({ a: "x".repeat(PROSE_HYGIENE_SCAN_CHARS + 5), b: HOME })).toEqual({ entries: [], complete: false });
    expect(proseHygieneIo.examined).toBeLessThanOrEqual(PROSE_HYGIENE_SCAN_CHARS);
  });
});

describe("ISS-1481 (G4): best-effort and independent of the write and the git report", () => {
  it("non-git board, legacy and family MCP calls carry the line", async () => {
    const root = await board();
    const c = await mcp(root);
    const legacy = await c.callTool({ name: "storybloq_note_create", arguments: { content: HOME } });
    const family = await c.callTool({ name: "storybloq_ruling_write", arguments: { action: "create", text: "Use it.", context: HOME, attribution: "owner-direct", date: "2026-12-06", clientTaskId: "x" } });
    await c.close();
    for (const r of [legacy, family]) {
      expect(r.isError ?? false, text(r)).toBe(false);
      expect(text(r)).toContain("holds a home path");
      expect(text(r)).not.toContain("alice");
    }
  });

  it("an injected scanner failure and an injected formatting failure leave a successful reply intact", async () => {
    const root = await board();
    const c = await mcp(root);
    proseHygieneSeams.beforeScan = () => { throw new Error("scan boom"); };
    const a = await c.callTool({ name: "storybloq_note_create", arguments: { content: HOME } });
    proseHygieneSeams.beforeScan = null;
    proseHygieneFormatSeams.beforeFormat = () => { throw new Error("format boom"); };
    const b = await c.callTool({ name: "storybloq_note_create", arguments: { content: HOME } });
    await c.close();
    for (const r of [a, b]) {
      expect(r.isError ?? false, text(r)).toBe(false);
      expect(text(r)).toContain("Created note");
      expect(text(r)).not.toContain("Hygiene:");
    }
    expect((await readdir(join(root, ".story", "notes"))).filter((f) => f.endsWith(".json"))).toHaveLength(2);
    const out = '{"version":1,"data":{}}';
    expect(decorateProseHygiene(out, "json", { entries: [{ field: "x", line: 1, kind: "home-path" }], complete: true })).toBe(out);
  });

  it("a write that recorded no file (no git report at all) still carries the line", async () => {
    const { runBoardWrite } = await import("../../../src/cli/run.js");
    const report = scanProseHygiene({ content: HOME });
    const md = await runBoardWrite({ _: ["note", "create"] }, "md", async () => ({ output: "Created note N-001.", hygiene: report }));
    expect(md.output).toContain("Hygiene: content line 1 holds a home path");
    const js = await runBoardWrite({ _: ["note", "create"] }, "json", async () => ({ output: '{"version":1,"data":{"id":"N-001"}}', hygiene: report }));
    expect(JSON.parse(js.output).hygiene.entries).toEqual([{ field: "content", line: 1, kind: "home-path" }]);
  });

  it("one copy of every pattern: the prose scan reports exactly what the land patterns test, per line", () => {
    expect(LAND_PATTERNS).toBe(DEFAULT_HYGIENE_PATTERNS);
    const corpus = ["10.200.300.1", "172.15.0.1", "172.16.0.1", "192.168.1.1", "/home/runner/x", "a.sock", "/tmp/x.sock", "/Users/a", "plain", "8.8.8.8"];
    for (const line of corpus) {
      const got = (scanProseHygiene({ f: line })?.entries ?? []).map((e) => e.kind);
      const want = DEFAULT_HYGIENE_PATTERNS.filter((p) => p.test(line)).map((p) => p.name);
      expect(got.length, line).toBe(want.length);
    }
  });
});
