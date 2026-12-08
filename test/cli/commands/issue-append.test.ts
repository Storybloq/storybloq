/**
 * ISS-1509 (B1, commit 3): issue append. Order inside one lock: resolve,
 * board safety, replay, status, limits, write. Replay protection covers only
 * entries the issue still holds (Y3).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { E2ECliFixture } from "../../helpers/e2e-cli.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { handleIssueAppend, handleIssueCreate, handleIssueUpdate } from "../../../src/cli/commands/issue.js";
import { initProject } from "../../../src/core/init.js";
import { todayISO } from "../../../src/cli/helpers.js";
// T-577 B: every child of the built CLI runs under this file's isolated fixture (its own HOME, CODEX_HOME,
// STORYBLOQ_GLOBAL_DIR and XDG config, git escape variables removed), so the CLI's housekeeping can never reach a
// real user directory.
let fx: E2ECliFixture;
beforeAll(async () => { fx = await E2ECliFixture.create(); });
afterAll(async () => { await fx.cleanup(); });

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); dirs.length = 0; });

async function board(): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), "iss1509a-"));
  dirs.push(dir);
  await initProject(dir, { name: "t" });
  await handleIssueCreate({ title: "Cache bug", severity: "high", impact: "broken", components: ["core"], relatedTickets: [], location: ["src/a.ts"] }, "md", dir);
  const issues = join(dir, ".story", "issues");
  return { dir, file: join(issues, (await readdir(issues)).find((f) => f.endsWith(".json"))!) };
}
const rec = async (file: string) => JSON.parse(await readFile(file, "utf-8"));
const patch = async (file: string, f: (r: Record<string, unknown>) => void) => { const r = await rec(file); f(r); await writeFile(file, JSON.stringify(r, null, 2) + "\n"); };
const append = (dir: string, finding: string, extra: Record<string, unknown> = {}) => handleIssueAppend("ISS-001", { finding, ...extra }, "json", dir);
const fill = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `f${i}`, fingerprint: "d".repeat(64), date: "2026-11-01", text: "t" }));

describe("ISS-1509: append", () => {
  it("writes one dated entry, unions the locations once each, and reports the key", async () => {
    const { dir, file } = await board();
    const out = JSON.parse((await append(dir, "partial write", { location: ["./src/a.ts:4", "src/b.ts", "src/b.ts:9"], createdBy: "w16" })).output);
    expect(out.data.appended).toMatchObject({ replayed: false });
    const r = await rec(file);
    expect(r.addenda).toHaveLength(1);
    expect(r.addenda[0]).toMatchObject({ id: out.data.appended.id, date: todayISO(), text: "partial write", location: ["src/a.ts", "src/b.ts"], createdBy: "w16" });
    expect(r.addenda[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(r.location).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("an identical retry is a no-op success; the same key with another request conflicts; neither writes", async () => {
    const { dir, file } = await board();
    await append(dir, "one", { appendKey: "k1" });
    const before = await readFile(file, "utf-8");
    expect(JSON.parse((await append(dir, "one", { appendKey: "k1" })).output).data.appended).toEqual({ id: "k1", replayed: true });
    await expect(append(dir, "two", { appendKey: "k1" })).rejects.toThrow(/k1 was used for a different request/);
    await expect(append(dir, "one", { appendKey: "k1", location: ["src/z.ts"] })).rejects.toThrow(/different request/);
    expect(await readFile(file, "utf-8")).toBe(before);
  });

  it("refuses a resolved target naming reopen and a new issue, writes nothing, but still replays", async () => {
    const { dir, file } = await board();
    await append(dir, "kept", { appendKey: "k1" });
    await handleIssueUpdate("ISS-001", { status: "resolved", resolution: "done" }, "json", dir);
    const before = await readFile(file, "utf-8");
    await expect(append(dir, "new")).rejects.toThrow(/is resolved.*--status open.*issue create --title <title> --severity <severity>/);
    expect(JSON.parse((await append(dir, "kept", { appendKey: "k1" })).output).data.appended.replayed).toBe(true);
    expect(await readFile(file, "utf-8")).toBe(before);
  });

  it("limits: 4,000 characters, 20 locations, 50 entries counting malformed ones; replay at the limit still succeeds", async () => {
    const { dir, file } = await board();
    await expect(append(dir, "x".repeat(4001))).rejects.toThrow(/4001 characters/);
    await expect(append(dir, "x", { location: Array.from({ length: 21 }, (_, i) => `src/f${i}.ts`) })).rejects.toThrow(/21 locations/);
    await patch(file, (r) => { r.addenda = [...fill(48), "junk"]; });
    await append(dir, "forty-ninth to fiftieth", { appendKey: "last" });
    expect((await rec(file)).addenda).toHaveLength(50);
    const before = await readFile(file, "utf-8");
    await expect(append(dir, "over")).rejects.toThrow(/holds 50 addenda/);
    expect(JSON.parse((await append(dir, "forty-ninth to fiftieth", { appendKey: "last" })).output).data.appended.replayed).toBe(true);
    expect(await readFile(file, "utf-8")).toBe(before);
  });

  it("refuses a malformed container naming the repair, and an issue with unresolved conflicts", async () => {
    const { dir, file } = await board();
    await patch(file, (r) => { r.addenda = { broken: true }; });
    await expect(append(dir, "x")).rejects.toThrow(/meta unset ISS-001 addenda/);
    await patch(file, (r) => { r.addenda = []; r._conflicts = [{ fieldPath: "/addenda", field: "addenda", kind: "field", base: [], ours: [], theirs: [] }]; });
    const before = await readFile(file, "utf-8");
    await expect(append(dir, "x")).rejects.toThrow(/unresolved/);
    expect(await readFile(file, "utf-8")).toBe(before);
  });
});

describe("ISS-1509 K1: the constructed entry is validated before the write", () => {
  it("an empty, invalid-character or over-length key writes nothing", async () => {
    const { dir, file } = await board();
    const before = await readFile(file, "utf-8");
    for (const appendKey of ["", "bad key", "k".repeat(129), "a/b"]) {
      await expect(append(dir, "x", { appendKey }), JSON.stringify(appendKey)).rejects.toThrow(/invalid entry/);
    }
    expect(await readFile(file, "utf-8")).toBe(before);
  });

  it("a valid 128-character key appends and then replays", async () => {
    const { dir } = await board();
    const appendKey = "k".repeat(128);
    expect(JSON.parse((await append(dir, "x", { appendKey })).output).data.appended).toEqual({ id: appendKey, replayed: false });
    expect(JSON.parse((await append(dir, "x", { appendKey })).output).data.appended).toEqual({ id: appendKey, replayed: true });
  });

  it("through the built CLI and the MCP tool, a bad key writes nothing; a 128-character key appends then replays", async () => {
    const CLI = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
    const { dir, file } = await board();
    const before = await readFile(file, "utf-8");
    for (const key of ["bad key", "k".repeat(129)]) {
      const r = spawnSync(process.execPath, [CLI, "issue", "append", "ISS-001", "--finding", "x", "--key", key], { cwd: dir, encoding: "utf-8", env: fx.env() });
      expect(r.status, key).not.toBe(0);
    }
    expect(await readFile(file, "utf-8")).toBe(before);
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { registerAllTools } = await import("../../../src/mcp/tools.js");
    const server = new McpServer({ name: "storybloq", version: "0.0.0" });
    registerAllTools(server, dir);
    const client = new Client({ name: "t", version: "0.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      for (const appendKey of ["", "bad key", "k".repeat(129)]) {
        const r = await client.callTool({ name: "storybloq_issue_append", arguments: { id: "ISS-001", finding: "x", appendKey } });
        expect(r.isError, JSON.stringify(appendKey)).toBe(true);
      }
      expect(await readFile(file, "utf-8")).toBe(before);
      const k = "m".repeat(128);
      const one = await client.callTool({ name: "storybloq_issue_append", arguments: { id: "ISS-001", finding: "y", appendKey: k } });
      expect(one.isError ?? false).toBe(false);
      const two = await client.callTool({ name: "storybloq_issue_append", arguments: { id: "ISS-001", finding: "y", appendKey: k } });
      expect(JSON.stringify(two.content)).toContain("Already appended");
      expect((await rec(file)).addenda).toHaveLength(1);
    } finally { await client.close(); }
  });

  it("a lone surrogate in the finding appends and replays, never a raw error", async () => {
    const { dir, file } = await board();
    const first = JSON.parse((await append(dir, "odd \ud800 text")).output).data.appended;
    expect(first.replayed).toBe(false);
    expect(JSON.parse((await append(dir, "odd \ud800 text")).output).data.appended).toEqual({ id: first.id, replayed: true });
    expect((await rec(file)).addenda).toHaveLength(1);
  });
});

describe("ISS-1509 Y3: replay covers retained entries only", () => {
  const discard = (file: string, key: string) => patch(file, (r) => { r.addenda = (r.addenda as Array<{ id: string }>).filter((e) => e.id !== key); });

  it("a retry of an entry a resolution discarded is recreated; a retry of a retained key with another payload conflicts", async () => {
    const { dir, file } = await board();
    await append(dir, "first", { appendKey: "gone" });
    await append(dir, "second", { appendKey: "kept" });
    await discard(file, "gone");
    expect(JSON.parse((await append(dir, "first", { appendKey: "gone" })).output).data.appended).toEqual({ id: "gone", replayed: false });
    expect((await rec(file)).addenda.map((e: { id: string }) => e.id)).toEqual(["kept", "gone"]);
    await expect(append(dir, "other", { appendKey: "kept" })).rejects.toThrow(/different request/);
  });

  it("on a resolved target or at the limit, a discarded retry refuses like any new append", async () => {
    const { dir, file } = await board();
    await append(dir, "first", { appendKey: "gone" });
    await discard(file, "gone");
    await handleIssueUpdate("ISS-001", { status: "resolved", resolution: "done" }, "json", dir);
    await expect(append(dir, "first", { appendKey: "gone" })).rejects.toThrow(/is resolved/);
    const b = await board();
    await append(b.dir, "first", { appendKey: "gone" });
    await patch(b.file, (r) => { r.addenda = fill(50); });
    await expect(append(b.dir, "first", { appendKey: "gone" })).rejects.toThrow(/holds 50 addenda/);
  });
});

describe("ISS-1509: conflicts show --addenda-union outside a project", () => {
  const CLI = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
  it("exits non-zero with stdout empty", () => {
    if (!existsSync(CLI)) throw new Error("run npm run build first");
    const dir = mkdtempSync(join(tmpdir(), "iss1509np-"));
    try {
      const r = spawnSync(process.execPath, [CLI, "conflicts", "show", "ISS-001", "--addenda-union"], { cwd: dir, encoding: "utf-8", env: fx.env() });
      expect(r.status).not.toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("No .story/ project found");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("ISS-1509 B2 commit 1: replay sits between the pre-replay and new-entry checks", () => {
  it("an identical replay at capacity succeeds with no write, even with over-limit input", async () => {
    const { dir, file } = await board();
    const many = Array.from({ length: 21 }, (_, i) => `src/f${i}.ts`);
    await patch(file, (r) => { r.addenda = fill(49); });
    await append(dir, "x".repeat(4000), { appendKey: "cap" });
    const before = await readFile(file, "utf-8");
    expect(JSON.parse((await append(dir, "x".repeat(4000), { appendKey: "cap" })).output).data.appended).toEqual({ id: "cap", replayed: true });
    expect(await readFile(file, "utf-8")).toBe(before);
    await expect(append(dir, "y", { location: many })).rejects.toThrow(/21 locations/);
  });

  it("a resolved target with over-limit input refuses by status, not by limit, and writes nothing", async () => {
    const { dir, file } = await board();
    await handleIssueUpdate("ISS-001", { status: "resolved", resolution: "done" }, "json", dir);
    await patch(file, (r) => { r.addenda = fill(50); });
    const before = await readFile(file, "utf-8");
    await expect(append(dir, "x".repeat(4001), { location: Array.from({ length: 21 }, (_, i) => `src/f${i}.ts`) })).rejects.toThrow(/is resolved/);
    expect(await readFile(file, "utf-8")).toBe(before);
  });
});
