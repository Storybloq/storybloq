/**
 * ISS-1509 B2, commit 2: the rest of the config.json rewrite inventory keeps
 * recipeOverrides.duplicatePolicy (the simple writers are in
 * duplicate-policy-b2.test.ts). Each row runs the real writer on a board whose
 * policy is "refuse", checks the writer's own change landed, and checks the
 * key survived.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { raiseTeamFence } from "../../src/core/team-setup.js";
import { writeOrchestratorPointer } from "../../src/core/orchestrator-link.js";
import { handleMergeDriver } from "../../src/cli/commands/merge-driver.js";
import { handleResolve } from "../../src/cli/commands/conflicts.js";
import { openContractWindow } from "../../src/core/review-stats-window.js";
import { handleNonCodeAdd } from "../../src/cli/commands/proof.js";
import { enableBusAutoAttach } from "../../src/cli/commands/bus.js";
import { setupApply } from "../../src/core/setup-apply.js";
import { setupVerify } from "../../src/core/setup-verify.js";
import { comp, editTicket, payload, pinEnvironment } from "./t538-s3a2-fixture.js";
import { makeProjectRepo } from "../mcp/board-git-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });
const { folder } = pinEnvironment("iss1509b2w");

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); dirs.length = 0; });

async function board(opts: Record<string, unknown> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "iss1509b2w-"));
  dirs.push(dir);
  await initProject(dir, { name: "t", ...opts } as never);
  return dir;
}
const configPath = (dir: string) => join(dir, ".story", "config.json");
const rawConfig = async (dir: string) => JSON.parse(await readFile(configPath(dir), "utf-8"));
async function editConfig(dir: string, f: (raw: Record<string, any>) => void): Promise<void> {
  const raw = await rawConfig(dir);
  f(raw);
  await writeFile(configPath(dir), JSON.stringify(raw, null, 2) + "\n");
}
const refuse = (raw: Record<string, any>) => { raw.recipeOverrides = { ...(raw.recipeOverrides ?? {}), duplicatePolicy: "refuse" }; };
const storedPolicy = async (dir: string) => (await rawConfig(dir)).recipeOverrides?.duplicatePolicy;

describe("ISS-1509 B2: the remaining config writers keep duplicatePolicy", () => {
  it("team fence raise", async () => {
    const dir = await board();
    await editConfig(dir, (raw) => { raw.team = { enabled: true, minCliVersion: "1.0.0" }; refuse(raw); });
    const saved = process.env.STORYBLOQ_VERSION;
    process.env.STORYBLOQ_VERSION = "9.9.9";
    try {
      await raiseTeamFence(dir, ["1.5.0"]);
    } finally {
      if (saved === undefined) delete process.env.STORYBLOQ_VERSION; else process.env.STORYBLOQ_VERSION = saved;
    }
    expect((await rawConfig(dir)).team.minCliVersion).toBe("1.5.0");
    expect(await storedPolicy(dir)).toBe("refuse");
  });

  it("orchestrator pointer", async () => {
    const orch = await board({ type: "orchestrator" });
    const node = await board();
    await editConfig(node, refuse);
    expect(await writeOrchestratorPointer(node, orch)).toMatchObject({ ok: true, unchanged: false });
    expect((await rawConfig(node)).orchestrator).toBeTruthy();
    expect(await storedPolicy(node)).toBe("refuse");
  });

  it("conflicts resolve on config", async () => {
    const dir = await board();
    await editConfig(dir, (raw) => { refuse(raw); raw._conflicts = [{ fieldPath: "/project", field: "project", kind: "field", base: "a", ours: "b", theirs: "c" }]; });
    await handleResolve("config", dir, { use: "ours" } as never);
    const raw = await rawConfig(dir);
    expect(raw._conflicts).toBeUndefined();
    expect(raw.project).toBe("b");
    expect(raw.recipeOverrides.duplicatePolicy).toBe("refuse");
  });

  it("contract measurement window open (raw)", async () => {
    const dir = await board();
    await editConfig(dir, refuse);
    const opened = await openContractWindow(dir, { roots: [dir], baseline: () => ({ ok: true, hash: "deadbeef" }) } as never);
    expect(opened.ok).toBe(true);
    expect((await rawConfig(dir)).contractMeasurement.baselineHash).toBe("deadbeef");
    expect(await storedPolicy(dir)).toBe("refuse");
  });

  it("merge driver on config.json: a one-sided policy is kept beside the other side's change", async () => {
    const dir = await board();
    const base = await rawConfig(dir);
    const ours = { ...base, recipeOverrides: { ...(base.recipeOverrides ?? {}), duplicatePolicy: "refuse" } };
    const theirs = { ...base, project: "renamed" };
    const scratch = await mkdtemp(join(tmpdir(), "iss1509b2w-merge-"));
    dirs.push(scratch);
    const paths = { base: join(scratch, "base"), ours: join(scratch, "ours"), theirs: join(scratch, "theirs") };
    await writeFile(paths.base, JSON.stringify(base, null, 2) + "\n");
    await writeFile(paths.ours, JSON.stringify(ours, null, 2) + "\n");
    await writeFile(paths.theirs, JSON.stringify(theirs, null, 2) + "\n");
    expect(handleMergeDriver(paths.base, paths.ours, paths.theirs, ".story/config.json")).toBe(0);
    const merged = JSON.parse(await readFile(paths.ours, "utf-8"));
    expect(merged.project).toBe("renamed");
    expect(merged.recipeOverrides.duplicatePolicy).toBe("refuse");
  });

  it("bus auto-attach flag", async () => {
    const dir = await board();
    await editConfig(dir, refuse);
    await enableBusAutoAttach(dir, {} as never, async () => ({ ok: false } as never)).catch(() => undefined);
    expect((await rawConfig(dir)).bus?.autoAttach).toBe(false);
    expect(await storedPolicy(dir)).toBe("refuse");
  });

  it("proof non-code add", async () => {
    const { root } = await makeProjectRepo();
    await editConfig(root, refuse);
    await writeFile(join(root, ".story", "tickets", "T-001.json"), JSON.stringify({ id: "T-001", title: "Ticket", description: "", type: "task", status: "open", phase: "p0", order: 10, createdDate: "2026-01-01", completedDate: null, blockedBy: [], parentTicket: null }, null, 2) + "\n");
    const add = await handleNonCodeAdd(root, "T-001", "docs only", false, "json");
    expect(add.exitCode).toBeUndefined();
    expect(JSON.stringify(await rawConfig(root))).toContain("docs only");
    expect(await storedPolicy(root)).toBe("refuse");
  });

  it("setup-apply on an existing board: the config step and the schema-5 enable", async () => {
    const root = await folder();
    await initProject(root, { name: "demo" });
    await editConfig(root, refuse);
    const result = await setupApply(root, payload({ components: [comp({ command: "sh -c true" })] }) as never);
    expect(result.exitCode).toBe(0);
    const raw = await rawConfig(root);
    expect(raw.recipeOverrides.stages).toBeTruthy();
    expect(raw.recipeOverrides.duplicatePolicy).toBe("refuse");
  });

  it("setup-verify completion", async () => {
    const root = await folder();
    const REPLAY = join(import.meta.dirname, "fixtures", "t538-replay.sh");
    expect((await setupApply(root, payload({ components: [comp({ command: `sh ${REPLAY} vitest-pass`, runner: "vitest" })] }) as never)).exitCode).toBe(0);
    await editTicket(root, "T-001", (r) => { r.status = "complete"; r.completedDate = "2026-10-18"; });
    await editConfig(root, refuse);
    expect((await setupVerify(root, { ticket: "T-002" })).exitCode).toBe(0);
    const raw = await rawConfig(root);
    expect(raw.setupVerification.components[0].test.status).toBe("verified");
    expect(raw.recipeOverrides.duplicatePolicy).toBe("refuse");
  });
});
