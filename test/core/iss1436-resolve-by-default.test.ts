/**
 * ISS-1436 commit 2: `checkpoint resolve --by-default` applies a checkpoint's
 * defaultOnSilence once its dueAt has passed on the tool clock, recorded as
 * the resolution with `appliedByDefault: true`. Only that explicit write
 * resolves; no read does. A dependent unblocks through the update handler
 * (I1); a refused default leaves it blocked (I5). G2: the old expected
 * triple writes nothing twice, a late owner answer goes through reopen or
 * change, and divergent defaults on two branches settle under the atomic
 * checkpoint policy with appliedByDefault and history kept.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { loadProject } from "../../src/core/project-loader.js";
import { threeWayMerge } from "../../src/core/merge-driver.js";
import {
  changeCheckpoint,
  createCheckpoint,
  reopenCheckpoint,
  resolveCheckpoint,
  type CheckpointContentInput,
  type ExpectedCheckpoint,
} from "../../src/core/checkpoint-lifecycle.js";
import { checkpointState, parseOwnerCheckpoint, type OwnerCheckpoint } from "../../src/core/owner-checkpoint.js";
import { handleTicketCreate, handleTicketUpdate } from "../../src/cli/commands/ticket.js";
import { handleCheckpointResolve } from "../../src/cli/commands/checkpoint.js";
import { handleResolve } from "../../src/cli/commands/conflicts.js";
import { CHECKPOINT_SCHEMA_VERSION } from "../../src/core/errors.js";
import type { Ticket } from "../../src/models/ticket.js";

const ACTOR = "owner@example.test";
const saved: Record<string, string | undefined> = {};
let scratchHome: string;

beforeAll(async () => {
  scratchHome = await mkdtemp(join(tmpdir(), "iss1436-home-"));
  for (const k of ["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) saved[k] = process.env[k];
  process.env.HOME = scratchHome;
  process.env.GIT_CONFIG_GLOBAL = join(scratchHome, "gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(scratchHome, { recursive: true, force: true });
});

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function project(schema = CHECKPOINT_SCHEMA_VERSION): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "iss1436-"));
  dirs.push(dir);
  await initProject(dir, { name: "iss1436" });
  const path = join(dir, ".story", "config.json");
  const config = JSON.parse(await readFile(path, "utf-8"));
  config.schemaVersion = schema;
  await writeFile(path, JSON.stringify(config, null, 2) + "\n");
  return dir;
}

async function ticketOnDisk(dir: string, id: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(dir, ".story", "tickets", `${id}.json`), "utf-8"));
}

function checkpointOf(t: object): OwnerCheckpoint {
  const p = parseOwnerCheckpoint(t);
  if (p.kind !== "ok") throw new Error(`not a readable checkpoint: ${p.kind}`);
  return p.checkpoint;
}

const expectedOf = (t: object): ExpectedCheckpoint => {
  const cp = checkpointOf(t);
  return { generation: cp.generation, revision: cp.revision, digest: cp.digest };
};

const FUTURE = "2099-06-30T09:00:00-07:00";
const FUTURE_UTC = "2099-06-30T16:00:00.000Z";
const DECISION = { kind: "decision" as const, question: "Ship the new onboarding?", evidenceRefs: ["plan.md"] };
const GUIDED: CheckpointContentInput = { ...DECISION, recommendation: "Ship it behind a flag", defaultOnSilence: "Ship behind the flag", dueAt: FUTURE };

async function newCheckpoint(dir: string, content: CheckpointContentInput = GUIDED, evidenceMode?: "immutable"): Promise<Ticket> {
  return createCheckpoint(dir, { title: "Owner decision", description: "", phase: "p0", owner: "owner", content, actor: ACTOR, ...(evidenceMode ? { evidenceMode } : {}) });
}


afterEach(() => { vi.useRealTimers(); });

const DUE = "2026-06-01T00:00:00.000Z";
const DUE_CONTENT: CheckpointContentInput = { kind: "decision", question: "Ship it?", evidenceRefs: [], recommendation: "Ship", defaultOnSilence: "Ship behind the flag", dueAt: DUE };

/** A checkpoint created before its due date, which has passed on the real clock. */
async function dueCheckpoint(dir: string, content: CheckpointContentInput = DUE_CONTENT): Promise<Ticket> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  try {
    return await createCheckpoint(dir, { title: "Owner decision", description: "", phase: "p0", owner: "owner", content, actor: ACTOR });
  } finally {
    vi.useRealTimers();
  }
}
const raw = (dir: string, id: string) => readFile(join(dir, ".story", "tickets", `${id}.json`), "utf-8");
const loaded = async (dir: string, id: string) => (await loadProject(dir)).state.tickets.find((t) => t.id === id)!;

async function dependent(dir: string, blocker: string): Promise<string> {
  const out = await handleTicketCreate({ title: "Dependent", type: "task", phase: "p0", description: "", blockedBy: [blocker], parentTicket: null }, "json", dir);
  return JSON.parse(out.output).data.id as string;
}

describe("resolve --by-default: when it applies", () => {
  it("D1: past dueAt it records defaultOnSilence as the response, appliedByDefault true, at the next generation", async () => {
    const dir = await project();
    const t = await dueCheckpoint(dir);
    const { ticket } = await resolveCheckpoint(dir, t.id, expectedOf(t), { byDefault: true, actor: ACTOR });
    const cp = checkpointOf(ticket);
    expect(cp.resolution).toMatchObject({ response: "Ship behind the flag", appliedByDefault: true, respondedBy: ACTOR, revision: cp.revision, digest: cp.digest });
    expect(cp.generation).toBe(checkpointOf(t).generation + 1);
    expect(checkpointState(await loaded(dir, t.id))).toBe("approved");
    expect(cp.history.at(-1)).toMatchObject({ event: "resolved" });
  });

  it("D2: exactly at dueAt it applies; one millisecond before, not_due and nothing is written", async () => {
    const dir = await project();
    const t = await dueCheckpoint(dir);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.parse(DUE) - 1));
    const before = await raw(dir, t.id);
    await expect(resolveCheckpoint(dir, t.id, expectedOf(t), { byDefault: true, actor: ACTOR })).rejects.toThrow(/^not_due: .* is due at 2026-06-01T00:00:00\.000Z/);
    expect(await raw(dir, t.id)).toBe(before);
    vi.setSystemTime(new Date(DUE));
    const { ticket } = await resolveCheckpoint(dir, t.id, expectedOf(t), { byDefault: true, actor: ACTOR });
    expect(checkpointOf(ticket).resolution?.appliedByDefault).toBe(true);
  });

  it("D3: each refusal by name, nothing written", async () => {
    const dir = await project();
    const t = await dueCheckpoint(dir);
    const noDefault = await dueCheckpoint(dir, { ...DUE_CONTENT, defaultOnSilence: undefined });
    const noDue = await createCheckpoint(dir, { title: "No due", description: "", phase: "p0", owner: "owner", content: { kind: "decision", question: "Q?", evidenceRefs: [], defaultOnSilence: "D" }, actor: ACTOR });
    const cases: [Ticket, Parameters<typeof resolveCheckpoint>[3], RegExp][] = [
      [t, { byDefault: true, response: "No", actor: ACTOR }, /^by_default_takes_no_response: /],
      [t, { actor: ACTOR }, /^resolve_needs_response_or_default: /],
      [noDefault, { byDefault: true, actor: ACTOR }, /^no_default: /],
      [noDue, { byDefault: true, actor: ACTOR }, /^no_due_date: /],
    ];
    for (const [c, args, re] of cases) {
      const before = await raw(dir, c.id);
      await expect(resolveCheckpoint(dir, c.id, expectedOf(c), args)).rejects.toThrow(re);
      expect(await raw(dir, c.id)).toBe(before);
    }
    await expect(handleCheckpointResolve(t.id, { ...expectedOf(t), byDefault: true, rulingAttribution: "owner" }, "json", dir)).rejects.toThrow(/^by_default_takes_no_response: /);
  });

  it("D4: no read path resolves: a due checkpoint stays pending through load, status and list until the explicit write", async () => {
    const dir = await project();
    const t = await dueCheckpoint(dir);
    const before = await raw(dir, t.id);
    expect(checkpointState(await loaded(dir, t.id))).toBe("pending");
    await loadProject(dir);
    expect(await raw(dir, t.id)).toBe(before);
    expect(checkpointOf(JSON.parse(before)).resolution).toBeUndefined();
  });

  it("D5: an acceptance by default still needs its reviewed artifact", async () => {
    const dir = await project();
    const t = await dueCheckpoint(dir, { kind: "acceptance", criteria: "Screens match", evidenceRefs: ["s.png"], defaultOnSilence: "Accepted", dueAt: DUE });
    await expect(resolveCheckpoint(dir, t.id, expectedOf(t), { byDefault: true, actor: ACTOR })).rejects.toThrow(/name the reviewed artifact/);
    const { ticket } = await resolveCheckpoint(dir, t.id, expectedOf(t), { byDefault: true, artifactRef: "s.png", actor: ACTOR });
    expect(checkpointOf(ticket).resolution).toMatchObject({ response: "Accepted", appliedByDefault: true, artifactRef: "s.png" });
  });
});

describe("completion interplay through the update handler (I1, I5)", () => {
  it("I1: a dependent is refused as checkpoint-blocked before, and completes after the default is applied", async () => {
    const dir = await project();
    const t = await dueCheckpoint(dir);
    const dep = await dependent(dir, t.id);
    await expect(handleTicketUpdate(dep, { status: "complete" }, "json", dir)).rejects.toThrow(new RegExp(t.id));
    await resolveCheckpoint(dir, t.id, expectedOf(t), { byDefault: true, actor: ACTOR });
    await handleTicketUpdate(dep, { status: "complete" }, "json", dir);
    expect((await loaded(dir, dep)).status).toBe("complete");
  });

  it("I5: a default refused as not_due leaves the dependent blocked", async () => {
    const dir = await project();
    const t = await createCheckpoint(dir, { title: "Later", description: "", phase: "p0", owner: "owner", content: { ...DUE_CONTENT, dueAt: "2099-01-01T00:00:00Z" }, actor: ACTOR });
    const dep = await dependent(dir, t.id);
    await expect(resolveCheckpoint(dir, t.id, expectedOf(t), { byDefault: true, actor: ACTOR })).rejects.toThrow(/^not_due: /);
    await expect(handleTicketUpdate(dep, { status: "complete" }, "json", dir)).rejects.toThrow(new RegExp(t.id));
    expect((await loaded(dir, dep)).status).toBe("open");
  });
});

describe("G2: the default within the existing lifecycle", () => {
  it("G2a: retrying with the old expected triple writes nothing (no second default)", async () => {
    const dir = await project();
    const t = await dueCheckpoint(dir);
    const old = expectedOf(t);
    await resolveCheckpoint(dir, t.id, old, { byDefault: true, actor: ACTOR });
    const after = await raw(dir, t.id);
    await expect(resolveCheckpoint(dir, t.id, old, { byDefault: true, actor: ACTOR })).rejects.toThrow();
    await expect(resolveCheckpoint(dir, t.id, expectedOf(JSON.parse(after)), { byDefault: true, actor: ACTOR })).rejects.toThrow();
    expect(await raw(dir, t.id)).toBe(after);
  });

  it("G2b: a late owner answer is refused on its own and goes through reopen; the default stays in history", async () => {
    const dir = await project();
    const t = await dueCheckpoint(dir);
    const old = expectedOf(t);
    const { ticket: applied } = await resolveCheckpoint(dir, t.id, old, { byDefault: true, actor: ACTOR });
    const before = await raw(dir, t.id);
    await expect(resolveCheckpoint(dir, t.id, old, { response: "Do not ship", actor: ACTOR })).rejects.toThrow();
    await expect(resolveCheckpoint(dir, t.id, expectedOf(applied), { response: "Do not ship", actor: ACTOR })).rejects.toThrow();
    expect(await raw(dir, t.id)).toBe(before);
    const reopened = await reopenCheckpoint(dir, t.id, expectedOf(applied), ACTOR, "late answer");
    const { ticket } = await resolveCheckpoint(dir, t.id, expectedOf(reopened), { response: "Do not ship", actor: ACTOR });
    const cp = checkpointOf(ticket);
    expect(cp.resolution).toMatchObject({ response: "Do not ship" });
    expect(cp.resolution?.appliedByDefault).toBeUndefined();
    expect(JSON.stringify(cp.history)).toContain('"appliedByDefault":true');

    // A change voids the default too, and it is kept in history.
    const other = await project();
    const c = await dueCheckpoint(other);
    const { ticket: def } = await resolveCheckpoint(other, c.id, expectedOf(c), { byDefault: true, actor: ACTOR });
    const changed = await changeCheckpoint(other, c.id, expectedOf(def), { ...DUE_CONTENT, question: "Ship it now?", dueAt: "2099-01-01T00:00:00Z" }, ACTOR);
    expect(checkpointOf(changed).resolution).toBeUndefined();
    expect(JSON.stringify(checkpointOf(changed).history)).toContain('"appliedByDefault":true');
  });

  it("G2c: divergent defaults on two branches conflict as one unit; settling keeps appliedByDefault in history", async () => {
    const dir = await project();
    const t = await dueCheckpoint(dir);
    const path = join(dir, ".story", "tickets", `${t.id}.json`);
    const base = await raw(dir, t.id);
    await resolveCheckpoint(dir, t.id, expectedOf(t), { byDefault: true, actor: "a@example.test" });
    const ours = await raw(dir, t.id);
    await writeFile(path, base);
    await new Promise((r) => setTimeout(r, 5));
    await resolveCheckpoint(dir, t.id, expectedOf(t), { byDefault: true, actor: "b@example.test" });
    const theirs = await raw(dir, t.id);
    expect(ours).not.toBe(theirs);
    const merged = threeWayMerge(JSON.parse(base), JSON.parse(ours), JSON.parse(theirs), "ticket");
    expect(merged.clean).toBe(false);
    const m = merged.merged as Record<string, unknown>;
    expect(checkpointOf(m).resolution).toMatchObject({ appliedByDefault: true, respondedBy: "a@example.test" });
    expect(JSON.stringify(m._conflicts)).toContain("ownerCheckpoint");
    await writeFile(path, JSON.stringify(m, null, 2) + "\n");
    await handleResolve(t.id, dir, { use: "theirs", actor: ACTOR, format: "json" });
    const settled = JSON.parse(await raw(dir, t.id));
    expect(settled._conflicts ?? []).toEqual([]);
    const cp = checkpointOf(settled);
    expect(cp.resolution).toBeUndefined();
    // K1: the settled generation passes both sides', so neither side's triple can act on it again.
    const gens = [checkpointOf(JSON.parse(ours)).generation, checkpointOf(JSON.parse(theirs)).generation];
    expect(cp.generation).toBeGreaterThan(Math.max(...gens));
    expect(checkpointState(await loaded(dir, t.id))).toBe("pending");
    const last = cp.history.at(-1) as unknown as Record<string, unknown>;
    expect(last.event).toBe("conflict-resolved");
    expect(JSON.stringify(last)).toContain('"appliedByDefault":true');
    expect(JSON.stringify(last)).toContain("b@example.test");
    expect(JSON.stringify(last.discarded)).toContain("a@example.test");
  });
});
