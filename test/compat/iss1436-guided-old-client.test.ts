/**
 * ISS-1436 H2: the published 1.16.0, the last CLI without checkpoint
 * guidance, meets checkpoints this build stamped guided. Its change, resolve
 * and evidence-add refuse with nothing written, so it can never store a digest
 * that leaves the guidance out (the divergence the H2 note found: 1.16.0
 * changed then answered a guided checkpoint and released its dependent while
 * this build still read it as pending). Its unrelated ticket update, retire
 * and reopen go through and leave a record this build still verifies.
 *
 * The CLI is the 1.16.0 pin in old-dists.json, read from the prefix
 * `npm run compat:fetch` installs (sha256-checked, under
 * ~/.cache/storybloq/old-dists or $STORYBLOQ_OLD_DIST_DIR; never the global
 * install, never the network at test time): skipped without it, a failure in
 * required mode. Each 1.16.0 run gets a scratch HOME.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { loadProject } from "../../src/core/project-loader.js";
import { threeWayMerge } from "../../src/core/merge-driver.js";
import {
  createCheckpoint,
  resolveCheckpoint,
  retireCheckpoint,
  type CheckpointContentInput,
  type ExpectedCheckpoint,
} from "../../src/core/checkpoint-lifecycle.js";
import { EVIDENCE_MODE_FIELD, checkpointDigest, checkpointState, parseOwnerCheckpoint, type OwnerCheckpoint } from "../../src/core/owner-checkpoint.js";
import { checkpointSummary } from "../../src/core/checkpoint-display.js";
import { handleResolve } from "../../src/cli/commands/conflicts.js";
import { handleRulingCreate } from "../../src/cli/commands/ruling.js";
import { handleTicketCreate } from "../../src/cli/commands/ticket.js";
import { CHECKPOINT_SCHEMA_VERSION, IMMUTABLE_EVIDENCE_SCHEMA_VERSION } from "../../src/core/errors.js";
import { requireOldDists } from "./old-dists.js";

/** The last published CLI without checkpoint guidance. */
const WITHOUT_GUIDANCE = "1.16.0";
const { dists, skip } = requireOldDists([WITHOUT_GUIDANCE]);
const bin = dists[0] ? dirname(dists[0].bin) : "";

const ACTOR = "owner@example.test";
const UNKNOWN = (verb: string, mode: string) => `Cannot ${verb} T-001: its checkpoint evidence mode (${JSON.stringify(mode)}) is one this CLI does not know`;
const GUIDED: CheckpointContentInput = { kind: "decision", question: "Ship it?", evidenceRefs: [], recommendation: "Yes", defaultOnSilence: "Yes", dueAt: "2099-01-01T00:00:00Z" };

const saved: Record<string, string | undefined> = {};
let scratch: string;
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "iss1436-old-"));
  for (const k of ["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) saved[k] = process.env[k];
  process.env.HOME = join(scratch, "new-home");
  process.env.GIT_CONFIG_GLOBAL = join(scratch, "gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(scratch, { recursive: true, force: true });
});
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function board(schema = CHECKPOINT_SCHEMA_VERSION): Promise<string> {
  const dir = await mkdtemp(join(scratch, "board-"));
  dirs.push(dir);
  await initProject(dir, { name: "iss1436" });
  const path = join(dir, ".story", "config.json");
  const config = JSON.parse(await readFile(path, "utf-8"));
  config.schemaVersion = schema;
  await writeFile(path, JSON.stringify(config, null, 2) + "\n");
  return dir;
}

const ticketPath = (dir: string) => join(dir, ".story", "tickets", "T-001.json");
const raw = async (dir: string) => JSON.parse(await readFile(ticketPath(dir), "utf-8")) as Record<string, unknown>;
const tickets = async (dir: string) => {
  const names = (await readdir(join(dir, ".story", "tickets"))).sort();
  return Promise.all(names.map(async (n) => [n, await readFile(join(dir, ".story", "tickets", n), "utf-8")]));
};
const cpOf = (t: object): OwnerCheckpoint => {
  const p = parseOwnerCheckpoint(t);
  if (p.kind !== "ok") throw new Error(p.kind);
  return p.checkpoint;
};
const expectedOf = (t: object): ExpectedCheckpoint => {
  const cp = cpOf(t);
  return { generation: cp.generation, revision: cp.revision, digest: cp.digest };
};
const at = (t: object) => {
  const e = expectedOf(t);
  return ["--generation", String(e.generation), "--revision", String(e.revision), "--digest", e.digest];
};
const loaded = async (dir: string) => (await loadProject(dir)).state.tickets.find((t) => t.id === "T-001")!;

function old(dir: string, args: string[]) {
  const home = join(scratch, `old-home-${Math.random().toString(36).slice(2)}`);
  const run = spawnSync(join(bin, "storybloq"), args, {
    cwd: dir,
    encoding: "utf-8",
    timeout: 60_000,
    env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, CI: "1", NO_UPDATE_NOTIFIER: "1", GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" },
  });
  return { status: run.status, out: run.stdout + run.stderr };
}

async function guided(dir: string, content: CheckpointContentInput = GUIDED, evidenceMode?: "immutable") {
  return createCheckpoint(dir, { title: "Pick", description: "", phase: "p0", owner: "owner", content, actor: ACTOR, ...(evidenceMode ? { evidenceMode } : {}) });
}

describe.skipIf(skip !== null)(`a CLI without guidance (${WITHOUT_GUIDANCE}) on a guided checkpoint${skip ? ` (${skip})` : ""}`, () => {
  it("O0: is the pinned version", () => {
    expect(old(scratch, ["--version"]).out.trim()).toBe(WITHOUT_GUIDANCE);
  });

  it("O1: change is refused and nothing is written", async () => {
    const dir = await board();
    await guided(dir);
    const before = await tickets(dir);
    const r = old(dir, ["checkpoint", "change", "T-001", ...at(await raw(dir)), "--kind", "decision", "--question", "Ship it later?"]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(UNKNOWN("change", "guided"));
    expect(await tickets(dir)).toEqual(before);
  });

  it("O2: resolve is refused and nothing is written", async () => {
    const dir = await board();
    await guided(dir);
    const before = await tickets(dir);
    const r = old(dir, ["checkpoint", "resolve", "T-001", ...at(await raw(dir)), "--response", "No"]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(UNKNOWN("resolve", "guided"));
    expect(await tickets(dir)).toEqual(before);
  });

  it("O3: evidence-add on an immutable-guided acceptance is refused and nothing is written", async () => {
    const dir = await board(IMMUTABLE_EVIDENCE_SCHEMA_VERSION);
    await guided(dir, { kind: "acceptance", criteria: "Screens match", evidenceRefs: [], recommendation: "Accept" }, "immutable");
    expect((await raw(dir))[EVIDENCE_MODE_FIELD]).toBe("immutable-guided");
    await writeFile(join(dir, "demo.txt"), "demo\n");
    const before = await tickets(dir);
    const r = old(dir, ["checkpoint", "evidence", "T-001", ...at(await raw(dir)), "--file", "demo.txt"]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(UNKNOWN("add evidence to", "immutable-guided"));
    expect(await tickets(dir)).toEqual(before);
  });

  it("O4: an unrelated ticket update goes through and leaves the checkpoint, its stamp and its digest as they were", async () => {
    const dir = await board();
    await guided(dir);
    const before = await raw(dir);
    const r = old(dir, ["ticket", "update", "T-001", "--description", "context", "--format", "json"]);
    expect(r.status, r.out).toBe(0);
    const after = await raw(dir);
    expect(after.description).toBe("context");
    expect(after.ownerCheckpoint).toEqual(before.ownerCheckpoint);
    expect(after[EVIDENCE_MODE_FIELD]).toBe("guided");
    await resolveCheckpoint(dir, "T-001", expectedOf(after), { response: "Yes", actor: ACTOR });
    expect(checkpointState(await loaded(dir))).toBe("approved");
  });

  it("O5: retire goes through; the record still verifies and this build reads it retired", async () => {
    const dir = await board();
    await guided(dir);
    const r = old(dir, ["checkpoint", "retire", "T-001", ...at(await raw(dir)), "--reason", "dropped", "--format", "json"]);
    expect(r.status, r.out).toBe(0);
    const after = await raw(dir);
    const cp = cpOf(after);
    expect(cp.digest).toBe(checkpointDigest(cp));
    expect(cp).toMatchObject({ recommendation: "Yes", defaultOnSilence: "Yes" });
    expect(after[EVIDENCE_MODE_FIELD]).toBe("guided");
    const t = await loaded(dir);
    expect(checkpointState(t)).toBe("retired");
    expect(checkpointSummary(t)?.notice).toBeUndefined();
  });

  it("O6: reopen goes through; the checkpoint is pending again here and can be answered", async () => {
    const dir = await board();
    const t = await guided(dir);
    await resolveCheckpoint(dir, t.id, expectedOf(t), { response: "Yes", actor: ACTOR });
    const r = old(dir, ["checkpoint", "reopen", "T-001", ...at(await raw(dir)), "--format", "json"]);
    expect(r.status, r.out).toBe(0);
    const after = await raw(dir);
    expect(after[EVIDENCE_MODE_FIELD]).toBe("guided");
    expect(checkpointState(await loaded(dir))).toBe("pending");
    expect(checkpointSummary(await loaded(dir))?.notice).toBeUndefined();
    await resolveCheckpoint(dir, "T-001", expectedOf(after), { response: "Yes", actor: ACTOR });
    expect(checkpointState(await loaded(dir))).toBe("approved");
  });

  it("O7: resolving a conflict on a guided checkpoint is refused with nothing written; this build then settles it and keeps the stamp", async () => {
    const dir = await board();
    const t = await guided(dir);
    const base = await raw(dir);
    await resolveCheckpoint(dir, t.id, expectedOf(base), { response: "Yes", actor: ACTOR });
    const approved = await raw(dir);
    await writeFile(ticketPath(dir), JSON.stringify(base, null, 2) + "\n");
    await retireCheckpoint(dir, t.id, expectedOf(base), "dropped", ACTOR);
    const retired = await raw(dir);
    const merged = threeWayMerge(base, approved, retired, "ticket");
    expect(merged.clean).toBe(false);
    await writeFile(ticketPath(dir), JSON.stringify(merged.merged, null, 2) + "\n");

    const before = await tickets(dir);
    const r = old(dir, ["resolve", "T-001", "--use", "theirs", "--format", "json"]);
    expect(r.status).not.toBe(0);
    // 1.16.0's settlement recomputes the digest without the guidance, so its own digest check refuses (the stamp is not what stops it here).
    expect(r.out).toContain("Cannot resolve T-001 this way: the selected checkpoint's digest does not match its content.");
    expect(await tickets(dir)).toEqual(before);

    await handleResolve("T-001", dir, { use: "theirs", actor: ACTOR, format: "json" });
    const settled = await raw(dir);
    expect(settled._conflicts ?? []).toEqual([]);
    expect(settled[EVIDENCE_MODE_FIELD]).toBe("guided");
    expect(checkpointState(await loaded(dir))).toBe("retired");
  });

  it("O8: a plain checkpoint answered by ruling create reads as approved and releases its dependent under 1.16.0; validate is clean", async () => {
    const dir = await board();
    const t = await guided(dir, { kind: "decision", question: "Ship it?", evidenceRefs: [] });
    await handleTicketCreate({ title: "Dependent", type: "task", phase: "p0", description: "", blockedBy: [t.id], parentTicket: null }, "json", dir);
    const out = await handleRulingCreate(
      { text: "Ship it", attribution: "owner-direct", date: "2026-12-06", scopeTags: [], clientTaskId: "pen-o8", actor: ACTOR, answers: { id: t.id, ...expectedOf(t) } },
      "json",
      dir,
    );
    const rid = (JSON.parse(out.output) as { data: { id: string } }).data.id;
    expect(cpOf(await raw(dir)).resolution).toMatchObject({ rulingId: rid, response: "Ship it" });
    expect((await raw(dir))[EVIDENCE_MODE_FIELD]).toBeUndefined();
    const list = old(dir, ["checkpoint", "list", "--format", "json"]);
    expect(list.status, list.out).toBe(0);
    expect(list.out).toContain('"approved"');
    const v = old(dir, ["validate", "--format", "json"]);
    expect(v.status, v.out).toBe(0);
    const upd = old(dir, ["ticket", "update", "T-002", "--status", "complete"]);
    expect(upd.status, upd.out).toBe(0);
    expect((await loadProject(dir)).state.tickets.find((x) => x.id === "T-002")!.status).toBe("complete");
  });

});
