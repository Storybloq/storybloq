/**
 * ISS-1430 commit 4: a bound ref that names an excluded record says so.
 * Cross-node: invalid_record naming the node and the board-relative file,
 * with nothing written. Local: a strict write refuses at load with
 * project_corrupt; the non-strict branch is pinned directly.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleArrangementCreate, resolveBoundRef } from "../../../src/cli/commands/arrangement.js";
import { CliValidationError } from "../../../src/cli/helpers.js";
import { initProject } from "../../../src/core/init.js";
import { loadProject } from "../../../src/core/project-loader.js";

const PARTIES = [
  { role: "pen" as const, client: "claude" as const, identityAnchor: "pen-session" },
  { role: "worker" as const, client: "claude" as const, identityAnchor: "worker-session" },
];

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const BAD_T003 = JSON.stringify({
  id: "T-003", title: "t", type: "task", status: "in_progress", phase: null, order: 10,
  description: "", createdDate: "2026-11-01", completedDate: null, blockedBy: [],
}, null, 2);

async function badBoard(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `iss1430-bound-${name}-`));
  dirs.push(dir);
  await initProject(dir, { name });
  await writeFile(join(dir, ".story", "tickets", "T-003.json"), BAD_T003);
  return dir;
}

async function orchestratorOver(nodeDir: string): Promise<string> {
  const orch = await mkdtemp(join(tmpdir(), "iss1430-bound-orch-"));
  dirs.push(orch);
  await initProject(orch, { name: "orchestrator" });
  const configPath = join(orch, ".story", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf-8"));
  config.type = "orchestrator";
  config.nodes = { engine: { path: nodeDir, health: "grey", dependsOn: [], stack: "", role: "", summary: "" } };
  await writeFile(configPath, JSON.stringify(config));
  return orch;
}

async function snapshot(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(`${p}\n${await readFile(p, "utf-8")}`);
    }
  }
  await walk(join(dir, ".story"));
  return out;
}

describe("ISS-1430 commit 4: bound refs", () => {
  it("cross-node engine:T-003 on a node whose T-003 is excluded gives invalid_record naming the node and file; nothing is written", async () => {
    const node = await badBoard("engine");
    const orch = await orchestratorOver(node);
    const before = [await snapshot(orch), await snapshot(node)];
    let caught: unknown;
    try {
      await handleArrangementCreate({ bounds: ["engine:T-003"], parties: PARTIES, onIrreversibleWork: "hold" }, "json", orch);
    } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(CliValidationError);
    const e = caught as CliValidationError;
    expect(e.code).toBe("invalid_record");
    expect(e.message).toBe('Bound ref "engine:T-003" on node "engine": Ticket T-003 exists but could not be loaded: .story/tickets/T-003.json fails the ticket schema, at status, expected one of open, inprogress, complete, received in_progress; run storybloq validate');
    expect(existsSync(join(orch, ".story", "arrangements"))
      ? (await readdir(join(orch, ".story", "arrangements"))).filter((f) => f.endsWith(".json"))
      : []).toEqual([]);
    expect([await snapshot(orch), await snapshot(node)]).toEqual(before);
  });

  it("a cross-node id absent from the node stays an invalid_input not found", async () => {
    const orch = await orchestratorOver(await badBoard("engine"));
    await expect(handleArrangementCreate({ bounds: ["engine:T-099"], parties: PARTIES, onIrreversibleWork: "hold" }, "json", orch))
      .rejects.toMatchObject({ code: "invalid_input", message: 'Bound ref "engine:T-099" not found on node "engine"' });
  });

  it("local T-003 on the bad board: the strict write refuses with project_corrupt before any lookup", async () => {
    const dir = await badBoard("local");
    await expect(handleArrangementCreate({ bounds: ["T-003"], parties: PARTIES, onIrreversibleWork: "hold" }, "json", dir))
      .rejects.toMatchObject({ code: "project_corrupt" });
  });

  it("the local branch, given a non-strict state, names the excluded record", async () => {
    const dir = await badBoard("direct");
    const { state } = await loadProject(dir);
    await expect(resolveBoundRef("T-003", state, dir)).rejects.toMatchObject({
      code: "invalid_record",
      message: 'Bound ref "T-003": Ticket T-003 exists but could not be loaded: .story/tickets/T-003.json fails the ticket schema, at status, expected one of open, inprogress, complete, received in_progress; run storybloq validate',
    });
    await expect(resolveBoundRef("T-099", state, dir)).rejects.toMatchObject({ code: "invalid_input", message: 'Bound ref "T-099" not found' });
  });
});
