/**
 * ISS-1434 commit D2: `storybloq watch` and storybloq_watch, through the real
 * yargs tree and a real MCP client. S1 (the silent seat) through both
 * surfaces, the acceptance fixture, read-only, errors, federation, runtime.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, symlink, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import yargs, { type Argv } from "yargs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { initProject } from "../../src/core/init.js";
import { writeArrangementUnlocked } from "../../src/core/arrangement-loader.js";
import { coordinateDuet } from "../../src/core/duet-coordination.js";
import type { DuetOperation } from "../../src/models/duet.js";
import { WATCH_NOT_SHOWN } from "../../src/core/watch.js";
import { createCheckpoint } from "../../src/core/checkpoint-lifecycle.js";
import { CHECKPOINT_SCHEMA_VERSION } from "../../src/core/errors.js";
import { registerWatchCommand } from "../../src/cli/register.js";
import { registerAllTools } from "../../src/mcp/tools.js";
import { formatWatchMd, mdField, renderWatch, MD_FIELD_MAX } from "../../src/cli/commands/watch.js";
import { git } from "../helpers/git-fixture.js";
import { localDateOf } from "../../src/core/local-date.js";
import { createSession, sessionDir } from "../../src/autonomous/session.js";
import { deriveWorkspaceId } from "../../src/autonomous/session-types.js";
import { readLastMcpCall } from "../../src/autonomous/liveness.js";

vi.setConfig({ testTimeout: 60_000 });

const id = "a-0123456789abcdef";
const pen = { client: "codex" as const, id: "pen-task" };
const worker = { client: "codex" as const, id: "worker-task" };
const dirs: string[] = [];
let root: string;
let home: string;

async function newProject(name: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), `watch-surface-${name}-`));
  dirs.push(d);
  await initProject(d, { name });
  return d;
}

beforeEach(async () => {
  vi.stubEnv("STORYBLOQ_CLIENT", "codex");
  vi.stubEnv("CODEX_THREAD_ID", "");
  home = await mkdtemp(join(tmpdir(), "watch-surface-home-"));
  dirs.push(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(home, "gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  root = await newProject("watch");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tree(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(`${p.slice(dir.length)} ${(await stat(p)).mtimeMs} ${createHash("sha256").update(await readFile(p)).digest("hex")}`);
    }
  };
  await walk(dir);
  return out.sort();
}

/** The real `storybloq watch` yargs tree, in-process from `cwd`. */
async function cli(cwd: string, args: string[]): Promise<{ code: number; stdout: string }> {
  const out: string[] = [];
  const origOut = process.stdout.write;
  const origCwd = process.cwd();
  const origExit = process.exitCode;
  (process.stdout.write as unknown) = (chunk: string | Uint8Array) => { out.push(String(chunk)); return true; };
  try {
    process.chdir(cwd);
    process.exitCode = undefined;
    await (registerWatchCommand(yargs(["watch", ...args]) as Argv)).exitProcess(false).fail(false).parseAsync();
    return { code: (process.exitCode as number | undefined) ?? 0, stdout: out.join("") };
  } finally {
    process.stdout.write = origOut;
    process.chdir(origCwd);
    process.exitCode = origExit;
  }
}

async function mcp(pinned: string, args: Record<string, unknown>, tool = "storybloq_watch"): Promise<{ text: string; isError: boolean }> {
  const server = new McpServer({ name: "storybloq", version: "0.0.0" });
  registerAllTools(server, pinned);
  const client = new Client({ name: "watch-test", version: "0.0.0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  try {
    const r = await client.callTool({ name: tool, arguments: args }) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content[0]!.text, isError: r.isError === true };
  } finally { await client.close(); }
}

/** An active duet whose worker was assigned before the window and has said nothing since. Returns the window start. */
async function silentFixture(dir: string): Promise<string> {
  await writeArrangementUnlocked({
    id, lifecycle: "active", bounds: ["ISS-1434"],
    parties: [{ role: "pen", client: pen.client, identityAnchor: pen.id }, { role: "worker", client: worker.client, identityAnchor: worker.id }],
    gates: [{ name: "plan-review", ackRole: "pen" }], unreachability: { onIrreversibleWork: "hold", onReversibleWork: "proceed" },
    createdDate: "2026-09-10", updatedAt: "2026-09-10T00:00:00.000Z",
  } as any, dir);
  const st = { session: randomUUID(), revision: 0 };
  const op = async (body: Record<string, unknown>) => {
    const r = await coordinateDuet(dir, { id, clientTaskId: pen.id, expectedSessionId: st.session, expectedRevision: st.revision, ...body } as DuetOperation) as any;
    st.revision = r.state.revision;
    return r;
  };
  const started = await op({ action: "start", expectedSessionId: null, mode: "native-return", newSessionId: st.session });
  await op({ action: "receipt", receipt: { id: "hello", nonce: started.state.nonce, direction: "worker-to-manager", source: worker, destination: pen, mode: "native-return", senderTool: "sender", collectionTool: null, observedAt: new Date().toISOString() } });
  await op({ action: "assign", assignment: { id: "work-1", scope: "Scope", allowedActions: ["read"], acceptance: ["A1"], nextGate: "pen review" } });
  await new Promise((r) => setTimeout(r, 5));
  return new Date().toISOString();
}

const data = (text: string) => (JSON.parse(text) as { data: any }).data;
const worker1 = (d: any) => d.seats.find((x: any) => x.role === "worker");

describe("watch surface (ISS-1434 D2)", () => {
  it("S1 through the CLI: the silent worker, the not-shown statement, json and md, nothing written", async () => {
    const since = await silentFixture(root);
    const before = await tree(root);
    const j = await cli(root, ["--since", since, "--format", "json"]);
    expect(j.code, j.stdout).toBe(0);
    const d = data(j.stdout);
    expect(worker1(d)).toMatchObject({ state: "silent", node: "this" });
    expect(d.notShown).toBe(WATCH_NOT_SHOWN);
    expect(d.completeness).toEqual([{ node: "this", state: "complete", reasons: [], counts: "whole" }]);
    const md = await cli(root, ["--since", since]);
    expect(md.code).toBe(0);
    expect(md.stdout).toContain(WATCH_NOT_SHOWN);
    expect(md.stdout).toMatch(/worker codex:worker-task: silent/);
    expect(await tree(root)).toEqual(before);
  });

  it("S1 through MCP: the same result as the CLI, classified a read, nothing written", async () => {
    const since = await silentFixture(root);
    const before = await tree(root);
    const r = await mcp(root, { since, format: "json" });
    expect(r.isError, r.text).toBe(false);
    const d = data(r.text);
    expect(worker1(d)).toMatchObject({ state: "silent" });
    expect(d.notShown).toBe(WATCH_NOT_SHOWN);
    const viaCli = data((await cli(root, ["--since", since, "--until", d.window.until, "--format", "json"])).stdout);
    expect(viaCli.window.until).toBe(d.window.until);
    expect({ ...d, window: null }).toEqual({ ...viaCli, window: null });
    const md = await mcp(root, { since });
    expect(md.text).toContain(WATCH_NOT_SHOWN);
    expect(await tree(root)).toEqual(before);
  });

  it("Z1: with an active autonomous session, valid and invalid MCP watch calls write nothing, not even the liveness stamp", async () => {
    const since = await silentFixture(root);
    const session = createSession(root, "coding", deriveWorkspaceId(root));
    const before = await tree(root);
    expect((await mcp(root, { since, format: "json" })).isError).toBe(false);
    expect((await mcp(root, { since })).isError).toBe(false);
    expect((await mcp(root, { since: "yesterday" })).isError).toBe(true);
    expect((await mcp(root, { since, node: "nope" })).isError).toBe(true);
    expect(await tree(root)).toEqual(before);
    expect(readLastMcpCall(sessionDir(root, session.sessionId))).toBeNull();
    // Control: the fixture is live, so another read tool does stamp it.
    await mcp(root, {}, "storybloq_recap");
    expect(readLastMcpCall(sessionDir(root, session.sessionId))).not.toBeNull();
  });

  it("V1: stored strings reach Markdown bounded, single-line, escaped and with no absolute path; composed reasons carry none in json either", async () => {
    const now = new Date().toISOString();
    const t = (id: string, displayId: string, extra: Record<string, unknown> = {}) => writeFile(join(root, ".story", "tickets", `${id}.json`), JSON.stringify({
      id, displayId, title: "x", description: "", type: "task", status: "open", phase: null, order: 10,
      createdDate: localDateOf(new Date(now)), createdAt: now, createdBy: "claude:task-a", completedDate: null, blockedBy: [], parentTicket: null, ...extra,
    }, null, 2));
    await t("t-0000000000000001", "D".repeat(5_000));
    await t("t-0000000000000002", "T-9\n# evil [x](y) *b* /Users/alice/secret");
    await t("t-0000000000000003", "T-10", { createdBy: "claude:/Users/alice/x" });
    await t("t-0000000000000004", "T-11", { ownerCheckpoint: { history: [{ event: "resolved\n# owned /Users/alice/x", at: now, by: "claude:task-a" }] } });
    await writeFile(join(root, ".story", "tickets", "T-0099.json"), "{ not json");
    // An arrangement linked to a file outside the board.
    await writeFile(join(home, "outside.json"), "{}");
    await mkdir(join(root, ".story", "arrangements"), { recursive: true });
    await symlink(join(home, "outside.json"), join(root, ".story", "arrangements", "a-1111111111111111.json"));
    // A read error's system message names the file by its absolute path.
    const locked = join(root, ".story", "tickets", "T-0098.json");
    await writeFile(locked, "{}");
    await chmod(locked, 0o000);
    let md: string; let j: any;
    try {
      md = (await cli(root, ["--since", "1d"])).stdout;
      j = data((await cli(root, ["--since", "1d", "--format", "json"])).stdout);
    } finally { await chmod(locked, 0o644); }
    const lines = md.split("\n");
    // Bounded: no line near the 5,000-character id; the cut is visible.
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThan(700);
    expect(md).toContain("... (truncated)");
    // Single line: the injected heading never starts a line, and Markdown is escaped.
    expect(lines.some((l) => /^#+ (evil|owned)/.test(l))).toBe(false);
    expect(md).toContain("T-9 \\# evil \\[x\\](y) \\*b\\*");
    // The unknown event is a fixed label.
    expect(md).toContain("checkpoint event (unrecognised)");
    expect(md).not.toContain("owned");
    // No absolute path anywhere in Markdown: not the stored ones, not the board's own.
    expect(md).not.toContain("/Users/");
    expect(md).not.toContain(root);
    expect(md).toContain("\\<path\\>");
    // json keeps stored strings as stored data ...
    expect(j.activity.writers.items.flatMap((g: any) => g.rows.items).some((x: any) => x.displayId.length === 5_000)).toBe(true);
    // ... but the reasons this code composes are board-relative.
    const reasons: string[] = j.completeness[0].reasons;
    expect(reasons.some((r) => r.startsWith("record not loaded:") && r.includes("T-0099")), JSON.stringify(reasons)).toBe(true);
    expect(reasons.some((r) => r.startsWith("record not loaded:") && r.includes("T-0098")), JSON.stringify(reasons)).toBe(true);
    expect(reasons.some((r) => r.startsWith("arrangement not loaded:") && r.includes("a-1111111111111111")), JSON.stringify(reasons)).toBe(true);
    for (const r of reasons) expect(r).not.toContain(home);
    for (const r of [...reasons, ...j.warnings]) { expect(r).not.toContain(root); expect(r).not.toMatch(/(^|[\s"'(=:])\/(?!\/)\S/); }
  });

  it("P1: each listed path form is redacted through mdField, URLs and relative paths are kept, and redaction runs before the cap", () => {
    const cases: [string, string][] = [
      ["see /Users/alice/x, ok", "see \\<path\\>, ok"],
      ["a,/etc/passwd", "a,\\<path\\>"],
      ["(/opt/x)", "(\\<path\\>)"],
      ["'/srv/y'", "'\\<path\\>'"],
      ["\"/srv/z\"", "\"\\<path\\>\""],
      ["[/srv/q]", "\\[\\<path\\>\\]"],
      ["C:\\Users\\alice\\private", "\\<path\\>"],
      ["at D:/x/y", "at \\<path\\>"],
      ["\\\\host\\share\\x", "\\<path\\>"],
      ["~/private/k", "\\<path\\>"],
      ["https://example.com/a/b", "https://example.com/a/b"],
      ["a/b ./c ../d this:T-001", "a/b ./c ../d this:T-001"],
    ];
    for (const [input, want] of cases) expect(mdField(input), input).toBe(want);
    // A path that crosses the cap: redacted first, so no fragment of it survives the cut.
    const crossing = `${"x".repeat(MD_FIELD_MAX - 10)} /Users/alice/${"s".repeat(50)}`;
    const out = mdField(crossing);
    expect(out).not.toContain("Users");
    expect(out).not.toContain("alice");
    expect(out.endsWith("\\<path\\>")).toBe(true);
  });

  it("P2 and the ruling: every Markdown output position and the error branch, fed a hostile string, stay single-line, capped, escaped and path-free", () => {
    let k = 0;
    const tags: string[] = [];
    // A unique tag per position, so each position is proven rendered; the rest is hostile.
    const H = () => { const tag = `POS${String(++k).padStart(2, "0")}`; tags.push(tag); return `${tag}\n# evil [l](u) *b* /Users/alice/secret C:\\x ${"Z".repeat(400)}`; };
    const t0 = { precision: "instant", field: "f", at: Date.parse("2026-12-07T00:00:00Z") };
    const r: any = {
      window: { since: "2026-12-06T00:00:00.000Z", until: "2026-12-07T00:00:00.000Z" },
      completeness: [{ node: H(), state: "partial", reasons: [H()], counts: "at least" }],
      activity: {
        rowCount: 1, rows: { ticket: 1 }, scans: [],
        writers: { items: [{ node: H(), writer: H(), incomplete: false, count: 1, rows: { items: [{ time: t0, kind: H(), ref: H(), displayId: H(), change: H(), writer: null, unattributed: H() }], shown: 1, total: 1, truncated: false } }], shown: 1, total: 1, truncated: false },
        observations: { items: [{ mtime: t0.at, kind: H(), ref: H(), displayId: H() }], shown: 1, total: 1, truncated: false },
      },
      counts: [{ node: H(), tickets: { leaf: 1, terminal: 0, withdrawn: 0, delivered: 0, active: 1 }, checkpoints: { pending: 0, approved: 0, retired: 0, unrecognized: 0, pastDueWithDefault: 0 }, ownerOwed: [] }],
      seats: [{ node: H(), arrangementRef: H(), role: H(), identity: H(), state: "unknown", reason: H(), evidence: H() }],
      landings: [{ node: H(), key: { sha: H(), repoIdentity: "r" }, label: H(), items: [{ ref: "x", displayId: H() }] }],
      graph: [{ node: H(), state: { status: "unknown", reason: H() }, invalidReceipts: 0 }],
      ownerOwed: [{ node: H(), ref: "x", displayId: H(), summary: { title: H(), pastDue: false } }],
      federation: { asOf: H(), totals: null, nodesUnavailable: [{ node: H(), reason: H() }], nodesLegacy: [{ node: H(), reason: H() }], nodesPartial: [{ node: H(), partial: true, excludedTickets: 1 }] },
      warnings: [H()],
      notShown: WATCH_NOT_SHOWN,
    };
    const md = formatWatchMd(r);
    const err = renderWatch({ ok: false, code: "not_found", message: H() }, "md").text;
    for (const [label, text] of [["formatWatchMd", md], ["error branch", err]] as const) {
      const lines = text.split("\n");
      expect(lines.some((l) => /^#+ evil/.test(l)), label).toBe(false);
      expect(text, label).not.toContain("/Users/");
      expect(text, label).not.toContain("C:\\x");
      expect(text, label).not.toContain("[l](u)");
      // Each line holds at most a few capped fields, never the 400-character tail.
      expect(text, label).not.toContain("Z".repeat(MD_FIELD_MAX + 1));
    }
    // Every position is rendered (its tag appears), so none of the checks above passed by omission.
    for (const tag of tags) expect(md + err, `${tag} rendered`).toContain(tag);
  });

  it("P2 through both surfaces: an unknown node that is multi-line, oversized and path-carrying is refused with a safe Markdown message", async () => {
    // On an orchestrator the refusal names the caller's node value.
    const cfgPath = join(root, ".story", "config.json");
    await writeFile(cfgPath, JSON.stringify({ ...JSON.parse(await readFile(cfgPath, "utf-8")), type: "orchestrator", nodes: {} }, null, 2));
    const node = `nope\n# evil /Users/alice/secret ${"Q".repeat(500)}`;
    const c = await cli(root, ["--since", "1d", "--node", node]);
    const m = await mcp(root, { since: "1d", node });
    for (const [label, text] of [["cli", c.stdout.trimEnd()], ["mcp", m.text]] as const) {
      expect(text.split("\n"), `${label}: ${text}`).toHaveLength(1);
      expect(text).not.toContain("/Users/");
      expect(text).not.toContain("Q".repeat(MD_FIELD_MAX + 1));
      expect(text).toContain("... (truncated)");
    }
    expect(c.code).toBe(1);
    expect(m.isError).toBe(true);
    // json carries the message as given.
    const j = await mcp(root, { since: "1d", node, format: "json" });
    expect(JSON.parse(j.text).error.message).toContain(node);
  });

  it("errors: a bad window, an unknown node and --node all off an orchestrator are refused on both surfaces", async () => {
    for (const [args, code] of [[["--since", "yesterday"], "invalid_input"], [["--since", "1d", "--node", "nope"], "not_found"], [["--since", "1d", "--node", "all"], "invalid_input"]] as const) {
      const c = await cli(root, [...args, "--format", "json"]);
      expect(c.code, c.stdout).toBe(1);
      expect(JSON.parse(c.stdout).error.code, c.stdout).toBe(code);
      const m = await mcp(root, { since: args[1], ...(args[3] ? { node: args[3] } : {}), format: "json" });
      expect(m.isError).toBe(true);
      expect(JSON.parse(m.text).error.code).toBe(code);
    }
  });

  it("acceptance: three writers and one landing group by writer, the landing sits under the ticket it names, the silent party and the open checkpoint are listed, and the json keys are stable", async () => {
    const cfgPath = join(root, ".story", "config.json");
    const cfg = JSON.parse(await readFile(cfgPath, "utf-8"));
    await writeFile(cfgPath, JSON.stringify({ ...cfg, schemaVersion: CHECKPOINT_SCHEMA_VERSION, gitState: { ...(cfg.gitState ?? {}), defaultBranch: "main" } }, null, 2));
    const since = await silentFixture(root);
    const now = new Date().toISOString();
    const writers = ["claude:task-a", "claude:task-b", "codex:task-c"];
    for (const [i, w] of writers.entries()) {
      const tid = `T-00${i + 1}`;
      await writeFile(join(root, ".story", "tickets", `${tid}.json`), JSON.stringify({
        id: tid, title: `Ticket ${i + 1}`, description: "", type: "task", status: "open", phase: null, order: 10 * (i + 1),
        createdDate: localDateOf(new Date(now)), createdAt: now, createdBy: w, completedDate: null, blockedBy: [], parentTicket: null,
      }, null, 2));
    }
    const cp = await createCheckpoint(root, { title: "Ship it?", description: "", phase: null as never, owner: "owner", content: { kind: "acceptance", criteria: "Screens match", evidenceRefs: [] }, actor: "owner@example.test" });
    // Commit times are whole seconds: commit in a later second than the window start.
    await new Promise((r) => setTimeout(r, 1_100));
    git(root, ["init", "-q", "-b", "main"]);
    git(root, ["config", "user.email", "t@example.com"]);
    git(root, ["config", "user.name", "T"]);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "T-002 fix the thing"]);
    const sha = git(root, ["rev-parse", "HEAD"]);
    git(root, ["update-ref", "refs/remotes/origin/main", sha]);
    git(root, ["remote", "add", "origin", "https://example.invalid/x/y.git"]);
    const r = await cli(root, ["--since", since, "--format", "json"]);
    expect(r.code, r.stdout).toBe(0);
    const d = data(r.stdout);
    expect(Object.keys(d)).toEqual(["window", "activity", "seats", "landings", "graph", "counts", "completeness", "ownerOwed", "warnings", "notShown"]);
    expect(d.completeness[0], JSON.stringify(d.completeness)).toMatchObject({ state: "complete" });
    const byWriter = Object.fromEntries(d.activity.writers.items.map((g: any) => [g.writer, g.count]));
    for (const w of writers) expect(byWriter[w], JSON.stringify(d.activity.writers.items)).toBe(1);
    const landing = d.landings.find((l: any) => l.key.sha === sha);
    expect(landing, JSON.stringify(d.graph) + JSON.stringify(d.landings)).toMatchObject({ source: "graph", items: [{ ref: "this:T-002", displayId: "T-002" }] });
    expect(worker1(d)).toMatchObject({ state: "silent" });
    expect(d.ownerOwed.map((o: any) => o.ref)).toEqual([`this:${cp.id}`]);
    const md = (await cli(root, ["--since", since])).stdout;
    expect(md).toContain("[T-002]");
    // The records themselves, and the board's counts (Z3).
    expect(md).toMatch(/^  - \S+ ticket this:T-002 \(T-002\) created$/m);
    expect(md).toMatch(/^- this \(whole\): tickets 4 \(active 4, delivered 0, withdrawn 0\); checkpoints pending 1, approved 0, retired 0$/m);
    expect(md).toMatch(/## Owner-owed: 1 pending/);
  });

  it("--node all: this board and every readable node, an unreadable node listed with its reason and counted nowhere", async () => {
    const alpha = await newProject("alpha");
    const cfgPath = join(root, ".story", "config.json");
    const cfg = JSON.parse(await readFile(cfgPath, "utf-8"));
    const node = (path: string) => ({ path, health: "grey", dependsOn: [], stack: "", role: "", summary: "" });
    // broken resolves, but its board cannot be loaded.
    const broken = await newProject("broken");
    await writeFile(join(broken, ".story", "config.json"), "{ not json");
    await writeFile(cfgPath, JSON.stringify({ ...cfg, type: "orchestrator", nodes: { alpha: node(alpha), broken: node(broken), ghost: node(join(home, "missing")) } }, null, 2));
    const since = await silentFixture(alpha);
    const before = [await tree(root), await tree(alpha)];
    const r = await cli(root, ["--since", since, "--node", "all", "--format", "json"]);
    expect(r.code, r.stdout).toBe(0);
    const d = data(r.stdout);
    expect(d.completeness.map((c: any) => c.node)).toEqual(["this", "alpha"]);
    expect(d.seats.find((x: any) => x.role === "worker")).toMatchObject({ node: "alpha", state: "silent" });
    expect(d.federation.nodesUnavailable.map((x: any) => x.node)).toEqual(["broken", "ghost"]);
    expect(d.federation.nodesUnavailable[0].reason).toMatch(/^not read: /);
    for (const x of d.federation.nodesUnavailable) { expect(x.reason).not.toContain(broken); expect(x.reason).not.toContain(home); }
    expect(d.federation.nodesUnavailable[1].reason.length).toBeGreaterThan(0);
    expect(d.federation.totals).toBeNull();
    // One node by name.
    const one = data((await cli(root, ["--since", since, "--node", "alpha", "--format", "json"])).stdout);
    expect(one.completeness.map((c: any) => c.node)).toEqual(["alpha"]);
    expect(worker1(one)).toMatchObject({ node: "alpha", state: "silent" });
    expect([await tree(root), await tree(alpha)]).toEqual(before);
    // With a scan cache: its totals, its timestamp, the cache itself untouched.
    const at = "2026-12-06T01:02:03.000Z";
    const summary = (t: number, o: number, c: number) => ({ reachable: true, countingContract: 2, ticketCount: t, openTickets: o, completeTickets: c, deliveredTickets: c, withdrawnTickets: 0, issueCount: 0, openIssues: 0 });
    await writeFile(join(root, ".story", "federation-cache.json"), JSON.stringify({ lastScanTimestamp: at, nodes: {
      alpha: summary(3, 2, 1),
      // Readable at the last scan, failing now (Z2): none of these may count.
      // A legacy entry (old counting contract) that fails now is unavailable, not legacy.
      broken: { reachable: true, ticketCount: 50, openTickets: 50, completeTickets: 0 },
      ghost: summary(70, 70, 0),
      gone: summary(900, 900, 0),
    } }, null, 2));
    const cached = await tree(root);
    const f = data((await cli(root, ["--since", since, "--node", "all", "--format", "json"])).stdout).federation;
    expect(f.asOf).toBe(at);
    expect(f.totals, JSON.stringify(f)).not.toBeNull();
    expect(f.totals, JSON.stringify(f.totals)).toMatchObject({ totalTickets: 3, totalOpenTickets: 2, totalCompleteTickets: 1 });
    const fmd = (await cli(root, ["--since", since, "--node", "all"])).stdout;
    expect(fmd).toMatch(/^- totals \(readable nodes on the current counting contract\): tickets 3 \(open 2, complete 1, delivered 1, withdrawn 0\); issues 0 \(open 0\)$/m);
    expect(f.nodesUnavailable.map((x: any) => x.node)).toEqual(["broken", "ghost"]);
    expect(f.nodesLegacy).toEqual([]);
    expect(await tree(root)).toEqual(cached);
  });

  it("--node . is this board, on any project", async () => {
    const since = await silentFixture(root);
    const a = data((await cli(root, ["--since", since, "--node", ".", "--format", "json"])).stdout);
    const b = data((await cli(root, ["--since", since, "--until", a.window.until, "--format", "json"])).stdout);
    expect(a.completeness.map((c: any) => c.node)).toEqual(["this"]);
    expect({ ...a, window: null }).toEqual({ ...b, window: null });
  });

  it("runtime: a 1000-record board answers well under the loose bound", async () => {
    const dir = join(root, ".story", "tickets");
    await mkdir(dir, { recursive: true });
    const now = new Date().toISOString();
    for (let i = 1; i <= 1000; i++) {
      await writeFile(join(dir, `T-${String(i).padStart(4, "0")}.json`), JSON.stringify({
        id: `T-${String(i).padStart(4, "0")}`, title: `T ${i}`, description: "", type: "task", status: "open", phase: null, order: i,
        createdDate: localDateOf(new Date(now)), createdAt: now, createdBy: `claude:w${i % 3}`, completedDate: null, blockedBy: [], parentTicket: null,
      }));
    }
    const t0 = performance.now();
    const r = await cli(root, ["--since", "1d", "--format", "json"]);
    const ms = performance.now() - t0;
    expect(r.code).toBe(0);
    expect(data(r.stdout).activity.rows.ticket).toBe(1000);
    expect(data(r.stdout).counts[0].tickets.leaf).toBe(1000);
    console.log(`WATCH_MS ${Math.round(ms)}`);
    // Asserted loosely (the acceptance says one second; a loaded CI box gets slack).
    expect(ms).toBeLessThan(5_000);
  });
});
