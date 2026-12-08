/**
 * ISS-1509 B2, commit 2: the project duplicate policy and the recorded
 * possible duplicates. The policy key is declared so every config writer keeps
 * it; the stored field loads whatever its shape and is read defensively.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { E2ECliFixture } from "../helpers/e2e-cli.js";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { initProject } from "../../src/core/init.js";
import { loadProject, writeConfig } from "../../src/core/project-loader.js";
import { ConfigSchema } from "../../src/models/config.js";
import { duplicatePolicyOf, DUPLICATE_POLICY_STATUS_LINE } from "../../src/core/duplicate-policy.js";
import { readPossibleDuplicates } from "../../src/core/possible-duplicates.js";
import { handleIssueCreate, handleIssueGet, handleIssueList, handleIssueMetaSet, handleIssueMetaUnset, handleIssueUpdate } from "../../src/cli/commands/issue.js";
import { handleStatus } from "../../src/cli/commands/status.js";
import { handleValidate } from "../../src/cli/commands/validate.js";
import { refuseMatchWithFilters } from "../../src/cli/commands/issue-search.js";
import { handleConfigSetOverrides, handleConfigSetFederation } from "../../src/cli/commands/config-update.js";
import { handleTeamConfigSet } from "../../src/cli/commands/team-config.js";
import { handleTeamInit } from "../../src/cli/commands/team-init.js";
import { enableCheckpoints } from "../../src/core/checkpoint-enable.js";
import { mergeDriverCapabilities } from "../../src/cli/commands/merge-driver.js";
import { handleNodeAdd, handleNodeRemove, handleNodeUpdate } from "../../src/cli/commands/node.js";
import { handleBoardIdInit } from "../../src/cli/commands/board-id.js";
import { handleMigrate } from "../../src/cli/commands/migrate.js";
import { initializeBus } from "../../src/bus/admin.js";
import type { CommandContext } from "../../src/cli/run.js";
import { fileURLToPath } from "node:url";
import { captureTools } from "../mcp/board-git-fixtures.js";
// T-577 B: every child of the built CLI runs under this file's isolated fixture (its own HOME, CODEX_HOME,
// STORYBLOQ_GLOBAL_DIR and XDG config, git escape variables removed), so the CLI's housekeeping can never reach a
// real user directory.
let fx: E2ECliFixture;
beforeAll(async () => { fx = await E2ECliFixture.create(); });
afterAll(async () => { await fx.cleanup(); });

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); dirs.length = 0; });

async function board(opts: { type?: string } = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "iss1509b2-"));
  dirs.push(dir);
  await initProject(dir, { name: "t", ...(opts.type ? { type: opts.type } : {}) } as never);
  return dir;
}
const configPath = (dir: string) => join(dir, ".story", "config.json");
const rawConfig = async (dir: string) => JSON.parse(await readFile(configPath(dir), "utf-8"));
async function setPolicy(dir: string, value: unknown): Promise<void> {
  const raw = await rawConfig(dir);
  raw.recipeOverrides = { ...(raw.recipeOverrides ?? {}), duplicatePolicy: value };
  await writeFile(configPath(dir), JSON.stringify(raw, null, 2) + "\n");
}
const storedPolicy = async (dir: string) => (await rawConfig(dir)).recipeOverrides?.duplicatePolicy;
async function ctx(dir: string, format: "md" | "json" = "md"): Promise<CommandContext> {
  const { state, warnings } = await loadProject(dir);
  return { state, warnings, root: dir, handoversDir: join(dir, ".story", "handovers"), format } as CommandContext;
}
async function issueFile(dir: string, n: number): Promise<string> {
  const idir = join(dir, ".story", "issues");
  for (const f of await readdir(idir)) {
    const rec = JSON.parse(await readFile(join(idir, f), "utf-8"));
    if ((rec.displayId ?? rec.id) === `ISS-${String(n).padStart(3, "0")}`) return join(idir, f);
  }
  throw new Error(`ISS-${n} not found`);
}
async function patchIssue(dir: string, n: number, f: (r: Record<string, unknown>) => void): Promise<void> {
  const p = await issueFile(dir, n);
  const r = JSON.parse(await readFile(p, "utf-8"));
  f(r);
  await writeFile(p, JSON.stringify(r, null, 2) + "\n");
}
const create = (dir: string, title: string) =>
  handleIssueCreate({ title, severity: "low", impact: "x", components: ["core"], relatedTickets: [], location: [] }, "json", dir);

describe("ISS-1509 B2: duplicatePolicyOf", () => {
  it("absent is advise, refuse is refuse, advise is advise, anything else is advise with a note", () => {
    expect(duplicatePolicyOf({})).toEqual({ policy: "advise" });
    expect(duplicatePolicyOf({ recipeOverrides: {} })).toEqual({ policy: "advise" });
    expect(duplicatePolicyOf({ recipeOverrides: { duplicatePolicy: "refuse" } })).toEqual({ policy: "refuse" });
    expect(duplicatePolicyOf({ recipeOverrides: { duplicatePolicy: "advise" } })).toEqual({ policy: "advise" });
    for (const bad of ["bogus", "REFUSE", true, 1, null, ["refuse"], { v: "refuse" }]) {
      const r = duplicatePolicyOf({ recipeOverrides: { duplicatePolicy: bad } });
      expect(r.policy).toBe("advise");
      expect(r.note).toMatch(/ignored/);
    }
    expect(duplicatePolicyOf(null)).toEqual({ policy: "advise" });
    expect(duplicatePolicyOf({ recipeOverrides: "x" })).toEqual({ policy: "advise" });
  });

  it("a bad value loads, reads as advise, and validate warns", async () => {
    const dir = await board();
    await setPolicy(dir, { nested: true });
    const { state } = await loadProject(dir);
    expect(duplicatePolicyOf(state.config).policy).toBe("advise");
    const out = JSON.parse((await handleValidate(await ctx(dir, "json"))).output);
    expect(JSON.stringify(out)).toContain("duplicate_policy_ignored");
  });

  it("the declared key survives ConfigSchema.parse; an older schema without it strips it", async () => {
    const dir = await board();
    await setPolicy(dir, "refuse");
    const raw = await rawConfig(dir);
    expect((ConfigSchema.parse(raw) as { recipeOverrides?: { duplicatePolicy?: unknown } }).recipeOverrides?.duplicatePolicy).toBe("refuse");
    // An older client: recipeOverrides as a plain object without the key.
    const older = z.object({ recipeOverrides: z.object({ maxTicketsPerSession: z.number().optional() }).optional() }).passthrough();
    const stripped = older.parse(raw);
    expect(duplicatePolicyOf(stripped).policy).toBe("advise");
  });
});

describe("ISS-1509 B2: status shows the policy only when refuse", () => {
  it("md line and JSON field appear under refuse and vanish when the key is stripped", async () => {
    const dir = await board();
    const md0 = (await handleStatus(await ctx(dir))).output;
    expect(md0).not.toContain("Duplicate policy");
    expect(JSON.parse((await handleStatus(await ctx(dir, "json"))).output).data.duplicatePolicy).toBeUndefined();
    await setPolicy(dir, "refuse");
    expect((await handleStatus(await ctx(dir))).output).toContain(DUPLICATE_POLICY_STATUS_LINE);
    expect(JSON.parse((await handleStatus(await ctx(dir, "json"))).output).data.duplicatePolicy).toBe("refuse");
    // An older client's rewrite strips the key: the line is gone, which is how it is noticed.
    const raw = await rawConfig(dir);
    delete raw.recipeOverrides.duplicatePolicy;
    await writeFile(configPath(dir), JSON.stringify(raw, null, 2) + "\n");
    expect((await handleStatus(await ctx(dir))).output).not.toContain("Duplicate policy");
  });
});

describe("ISS-1509 B2: every config.json rewrite path keeps duplicatePolicy", () => {
  it("the parse funnel: writeConfig", async () => {
    const dir = await board();
    await setPolicy(dir, "refuse");
    const { state } = await loadProject(dir);
    await writeConfig({ ...state.config, project: "renamed" }, dir);
    expect(await storedPolicy(dir)).toBe("refuse");
    expect((await rawConfig(dir)).project).toBe("renamed");
  });

  it("an invalid value is kept as written by a parsed writer", async () => {
    const dir = await board();
    await setPolicy(dir, { odd: [1] });
    const { state } = await loadProject(dir);
    await writeConfig(state.config, dir);
    expect(await storedPolicy(dir)).toEqual({ odd: [1] });
  });

  it("config set-overrides (raw) keeps it and can set it", async () => {
    const dir = await board();
    await handleConfigSetOverrides(dir, "json", { json: JSON.stringify({ duplicatePolicy: "refuse" }) } as never);
    expect(await storedPolicy(dir)).toBe("refuse");
    await handleConfigSetOverrides(dir, "json", { json: JSON.stringify({ maxTicketsPerSession: 3 }) } as never);
    expect(await storedPolicy(dir)).toBe("refuse");
  });

  it("config set-federation (raw)", async () => {
    const dir = await board({ type: "orchestrator" });
    await setPolicy(dir, "refuse");
    await handleConfigSetFederation(dir, "md", { allowNodeWrites: true });
    expect(await storedPolicy(dir)).toBe("refuse");
    expect((await rawConfig(dir)).federation.allowNodeWrites).toBe(true);
  });

  it("team config set (builds from state.config, parses)", async () => {
    const dir = await board();
    const raw = await rawConfig(dir);
    raw.team = { enabled: true };
    raw.recipeOverrides = { duplicatePolicy: "refuse" };
    await writeFile(configPath(dir), JSON.stringify(raw, null, 2) + "\n");
    await handleTeamConfigSet(dir, "requiredFeatures", "[\"merge-driver\"]", "json");
    expect(await storedPolicy(dir)).toBe("refuse");
    expect((await rawConfig(dir)).team.requiredFeatures).toEqual(["merge-driver"]);
  });

  it("team init", async () => {
    const dir = await board();
    expect(spawnSync("git", ["init", "-q"], { cwd: dir }).status).toBe(0);
    await setPolicy(dir, "refuse");
    await handleTeamInit(dir, { format: "md" } as never);
    expect((await rawConfig(dir)).team?.enabled).toBe(true);
    expect(await storedPolicy(dir)).toBe("refuse");
  });

  it("checkpoint enable", async () => {
    const dir = await board();
    const raw = await rawConfig(dir);
    raw.schemaVersion = 2;
    raw.recipeOverrides = { duplicatePolicy: "refuse" };
    await writeFile(configPath(dir), JSON.stringify(raw, null, 2) + "\n");
    expect(await enableCheckpoints(dir, { capabilities: async (_r, p) => mergeDriverCapabilities(p) }, { immutableEvidence: true })).toMatchObject({ status: "enabled" });
    expect(await storedPolicy(dir)).toBe("refuse");
  });

  it("node add, update and remove", async () => {
    const dir = await board({ type: "orchestrator" });
    const node = await mkdtemp(join(tmpdir(), "iss1509b2-node-"));
    dirs.push(node);
    await setPolicy(dir, "refuse");
    await handleNodeAdd({ name: "engine", path: node } as never, "md", dir);
    expect(await storedPolicy(dir)).toBe("refuse");
    await handleNodeUpdate("engine", { role: "r2" } as never, "md", dir);
    expect(await storedPolicy(dir)).toBe("refuse");
    await handleNodeRemove("engine", {} as never, "md", dir);
    expect(await storedPolicy(dir)).toBe("refuse");
    expect((await rawConfig(dir)).nodes).toEqual({});
  });

  it("board-id init", async () => {
    const dir = await board();
    const raw = await rawConfig(dir);
    delete raw.boardId;
    raw.recipeOverrides = { duplicatePolicy: "refuse" };
    await writeFile(configPath(dir), JSON.stringify(raw, null, 2) + "\n");
    await handleBoardIdInit(dir, "json");
    expect((await rawConfig(dir)).boardId).toBeTruthy();
    expect(await storedPolicy(dir)).toBe("refuse");
  });

  it("migrate (raw)", async () => {
    const dir = await board();
    const raw = await rawConfig(dir);
    raw.schemaVersion = 1;
    raw.recipeOverrides = { duplicatePolicy: "refuse" };
    await writeFile(configPath(dir), JSON.stringify(raw, null, 2) + "\n");
    expect((await handleMigrate(dir, "md", { dryRun: false } as never)).output).toContain("Migrated");
    expect((await rawConfig(dir)).schemaVersion).toBe(2);
    expect(await storedPolicy(dir)).toBe("refuse");
  });

  it("bus initialise", async () => {
    const dir = await board();
    await setPolicy(dir, "refuse");
    await initializeBus(dir);
    expect((await rawConfig(dir)).features.bus).toBe(true);
    expect(await storedPolicy(dir)).toBe("refuse");
  });
});

describe("ISS-1509 B2: the recorded possibleDuplicates field", () => {
  async function twoIssues(): Promise<string> {
    const dir = await board();
    await create(dir, "First cache bug");
    await create(dir, "Second cache bug");
    return dir;
  }

  it("reader: absent, malformed container, malformed elements, missing, deleted, found; never throws", async () => {
    const dir = await twoIssues();
    const { state } = await loadProject(dir);
    const first = state.issues.find((i) => (i.displayId ?? i.id) === "ISS-001")!;
    expect(readPossibleDuplicates({}, state.issues)).toEqual({ container: "absent", entries: [], malformed: [] });
    expect(readPossibleDuplicates({ possibleDuplicates: "ISS-001" }, state.issues).container).toBe("malformed");
    expect(readPossibleDuplicates({ possibleDuplicates: null }, state.issues).container).toBe("malformed");
    const v = readPossibleDuplicates({ possibleDuplicates: [null, "", "  ", 42, first.id, "ISS-001", "ISS-999"] }, state.issues);
    expect(v.malformed).toEqual([0, 1, 2, 3]);
    expect(v.entries.map((e) => e.state)).toEqual(["found", "found", "missing"]);
    expect(readPossibleDuplicates({ possibleDuplicates: ["x"] }, [{ ...first, id: "x", deletedAt: "2026-12-01" } as never]).entries[0]!.state).toBe("deleted");
  });

  it("get shows the recorded ids with their status, counts malformed entries, and escapes hostile text", async () => {
    const dir = await twoIssues();
    const hostile = `ISS-9\n# Forged heading\n${"y".repeat(500)}`;
    await patchIssue(dir, 2, (r) => { r.possibleDuplicates = ["ISS-001", hostile, null, 42, "ISS-404"]; });
    const md = (await handleIssueGet("ISS-002", await ctx(dir))).output as string;
    const line = md.split("\n").find((l) => l.startsWith("Possible duplicates recorded at filing:"))!;
    expect(line).toMatch(/ISS-001 \(open\)/);
    expect(line).toMatch(/ISS-404 \(missing\)/);
    expect(line).not.toContain("y".repeat(70));
    expect(md).not.toMatch(/^# Forged heading/m);
    expect(md).toContain("Possible duplicates: 2 malformed entries skipped");
    const json = JSON.parse((await handleIssueGet("ISS-002", await ctx(dir, "json"))).output as string);
    expect(json.data.possibleDuplicates).toEqual(["ISS-001", hostile, null, 42, "ISS-404"]);
  });

  it("a non-array value loads, get says it is ignored, list and status skip it, validate warns", async () => {
    const dir = await twoIssues();
    await patchIssue(dir, 2, (r) => { r.possibleDuplicates = { a: 1 }; });
    expect((await handleIssueGet("ISS-002", await ctx(dir))).output).toContain("the stored value is not a list and is ignored");
    expect(JSON.parse((handleIssueList({ possibleDuplicates: true }, await ctx(dir, "json"))).output).data).toEqual([]);
    expect((await handleStatus(await ctx(dir))).output).not.toContain("filed beside possible duplicates");
    expect(JSON.stringify(JSON.parse((await handleValidate(await ctx(dir, "json"))).output))).toContain("malformed_possible_duplicates");
  });

  it("list --possible-duplicates keeps open issues with at least one string entry; status counts them", async () => {
    const dir = await twoIssues();
    await create(dir, "Third");
    await create(dir, "Fourth");
    await patchIssue(dir, 2, (r) => { r.possibleDuplicates = ["ISS-001"]; });
    await patchIssue(dir, 3, (r) => { r.possibleDuplicates = [null, 42]; });
    await patchIssue(dir, 4, (r) => { r.possibleDuplicates = ["ISS-001"]; });
    await handleIssueUpdate("ISS-004", { status: "resolved", resolution: "done" } as never, "json", dir);
    const listed = (await ctx(dir, "json"));
    const ids = JSON.parse(handleIssueList({ possibleDuplicates: true }, listed).output).data.map((i: { displayId?: string; id: string }) => i.displayId ?? i.id);
    expect(ids).toEqual(["ISS-002"]);
    const rest = JSON.parse(handleIssueList({ possibleDuplicates: false }, listed).output).data.map((i: { displayId?: string; id: string }) => i.displayId ?? i.id);
    expect(rest).not.toContain("ISS-002");
    expect(rest).toContain("ISS-001");
    expect((await handleStatus(await ctx(dir))).output).toContain("1 open issue filed beside possible duplicates: storybloq issue list --possible-duplicates");
    expect(JSON.parse((await handleStatus(await ctx(dir, "json"))).output).data.possibleDuplicateIssues).toBe(1);
    expect(() => refuseMatchWithFilters({ possibleDuplicates: true })).toThrow(/possibleDuplicates/);
  });

  it("an empty array reads as cleared: not listed, not counted, no get line", async () => {
    const dir = await twoIssues();
    await patchIssue(dir, 2, (r) => { r.possibleDuplicates = []; });
    expect(JSON.parse(handleIssueList({ possibleDuplicates: true }, await ctx(dir, "json")).output).data).toEqual([]);
    expect(JSON.parse((await handleStatus(await ctx(dir, "json"))).output).data.possibleDuplicateIssues).toBeUndefined();
    expect((await handleIssueGet("ISS-002", await ctx(dir))).output).not.toContain("Possible duplicates recorded");
  });

  it("meta unset clears it, any shape; unset when absent refuses; meta set and create metadata refuse", async () => {
    const dir = await twoIssues();
    for (const value of [["ISS-001"], { a: 1 }]) {
      await patchIssue(dir, 2, (r) => { r.possibleDuplicates = value; });
      await handleIssueMetaUnset("ISS-002", "possibleDuplicates", "json", dir);
      expect(JSON.parse(await readFile(await issueFile(dir, 2), "utf-8")).possibleDuplicates).toBeUndefined();
    }
    await expect(handleIssueMetaUnset("ISS-002", "possibleDuplicates", "json", dir)).rejects.toThrow();
    await expect(handleIssueMetaSet("ISS-002", "possibleDuplicates", "[\"ISS-001\"]", "json", dir)).rejects.toThrow();
    const before = (await readdir(join(dir, ".story", "issues"))).length;
    await expect(handleIssueCreate({ title: "x", severity: "low", impact: "x", components: [], relatedTickets: [], location: [], metadata: { possibleDuplicates: ["ISS-001"] } } as never, "json", dir))
      .rejects.toThrow(/possibleDuplicates is recorded by storybloq/);
    expect((await readdir(join(dir, ".story", "issues"))).length).toBe(before);
  });

  it("the built CLI and the MCP tools: list filter, match refusal, and clear", async () => {
    const dir = await twoIssues();
    await patchIssue(dir, 2, (r) => { r.possibleDuplicates = ["ISS-001"]; });
    const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
    const cli = spawnSync(process.execPath, [CLI, "issue", "list", "--possible-duplicates", "--format", "json"], { cwd: dir, encoding: "utf-8", env: fx.env() });
    expect(cli.status).toBe(0);
    expect(JSON.parse(cli.stdout).data.map((i: { displayId?: string; id: string }) => i.displayId ?? i.id)).toEqual(["ISS-002"]);
    const tools = captureTools(dir);
    const listed = JSON.parse((await tools.call("storybloq_issue_list", { possibleDuplicates: true, format: "json" })).text);
    expect(listed.data.map((i: { displayId?: string; id: string }) => i.displayId ?? i.id)).toEqual(["ISS-002"]);
    const refused = await tools.call("storybloq_issue_list", { possibleDuplicates: true, match: { title: "cache bug", components: ["core"] } });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("possibleDuplicates");
    expect((await tools.call("storybloq_issue_meta_unset", { id: "ISS-002", path: "possibleDuplicates" })).isError).toBe(false);
    expect(JSON.parse(await readFile(await issueFile(dir, 2), "utf-8")).possibleDuplicates).toBeUndefined();
    expect((await tools.call("storybloq_issue_meta_set", { id: "ISS-002", path: "possibleDuplicates", value: ["ISS-001"] })).isError).toBe(true);
  });

  it("compact status (the payload /story loads) carries both fields through the CLI and MCP; an advise board with nothing recorded keeps T-320's keys exactly", async () => {
    const T320_KEYS = [
      "project", "totalTickets", "completeTickets", "openTickets", "blockedTickets", "openIssues", "issueFlow",
      "activeNotes", "activeLessons", "handovers", "isEmptyScaffold", "setupInProgress", "phases", "activeSessions", "resumableSessions",
      "expiredLeaseSessions", "arrangements", "arrangementWarnings",
    ];
    const dir = await twoIssues();
    const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
    const compactCli = () => {
      const r = spawnSync(process.execPath, [CLI, "status", "--compact", "--format", "json"], { cwd: dir, encoding: "utf-8", env: fx.env() });
      expect(r.status).toBe(0);
      return JSON.parse(r.stdout).data as Record<string, unknown>;
    };
    const tools = captureTools(dir);
    const compactMcp = async () => JSON.parse((await tools.call("storybloq_status", { compact: true, format: "json" })).text).data as Record<string, unknown>;
    // Advise, nothing recorded: exactly today's keys, on both transports.
    const quiet = await compactMcp();
    expect(Object.keys(quiet).filter((k) => k !== "sessionDiagnostics" && k !== "bus")).toEqual(T320_KEYS);
    expect(Object.keys(compactCli()).filter((k) => k !== "sessionDiagnostics" && k !== "bus")).toEqual(T320_KEYS);
    // Refuse, one issue recorded: both fields appear, after the pinned keys.
    await setPolicy(dir, "refuse");
    await patchIssue(dir, 2, (r) => { r.possibleDuplicates = ["ISS-001"]; });
    for (const data of [await compactMcp(), compactCli()]) {
      expect(data.duplicatePolicy).toBe("refuse");
      expect(data.possibleDuplicateIssues).toBe(1);
      expect(Object.keys(data).filter((k) => k !== "sessionDiagnostics" && k !== "bus")).toEqual([...T320_KEYS, "duplicatePolicy", "possibleDuplicateIssues"]);
    }
  });
});
