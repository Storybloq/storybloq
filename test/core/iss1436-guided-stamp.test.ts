/**
 * ISS-1436 H2 (pen ruling): `checkpointEvidenceMode` carries the evidence
 * mode and a guided stamp. Every write that sets guidance stamps the mode in
 * the same write and clearing all three drops it; guidance and stamp out of
 * step, or guidance an older CLI left out of the digest, is reported plainly
 * and never approved, and the next change repairs it.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { loadProject, withProjectLock } from "../../src/core/project-loader.js";
import {
  addCheckpointEvidence,
  attachCheckpoint,
  changeCheckpoint,
  createCheckpoint,
  resolveCheckpoint,
  settleCheckpointConflict,
  type CheckpointContentInput,
  type ExpectedCheckpoint,
} from "../../src/core/checkpoint-lifecycle.js";
import {
  EVIDENCE_MODE_FIELD,
  GUIDANCE_STAMP_MISMATCH,
  GUIDANCE_STRIPPED,
  checkpointApproved,
  checkpointDigest,
  checkpointState,
  parseEvidenceMode,
  parseOwnerCheckpoint,
  type OwnerCheckpoint,
} from "../../src/core/owner-checkpoint.js";
import { checkpointSummary } from "../../src/core/checkpoint-display.js";
import { validateProject } from "../../src/core/validation.js";
import { getMergeRules } from "../../src/core/field-classification.js";
import { handleTicketCreate } from "../../src/cli/commands/ticket.js";
import { CHECKPOINT_SCHEMA_VERSION, IMMUTABLE_EVIDENCE_SCHEMA_VERSION } from "../../src/core/errors.js";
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


const PLAIN: CheckpointContentInput = { kind: "decision", question: "Ship the new onboarding?", evidenceRefs: ["plan.md"] };
const stampOf = async (dir: string, id: string) => (await ticketOnDisk(dir, id))[EVIDENCE_MODE_FIELD];
async function rewrite(dir: string, id: string, edit: (t: Record<string, unknown>) => void): Promise<void> {
  const t = await ticketOnDisk(dir, id);
  edit(t);
  await writeFile(join(dir, ".story", "tickets", `${id}.json`), JSON.stringify(t, null, 2) + "\n");
}
const findingsOf = async (dir: string) => validateProject((await loadProject(dir)).state).findings;
const loaded = async (dir: string, id: string) => (await loadProject(dir)).state.tickets.find((t) => t.id === id)!;

describe("the guided stamp is written in the same write as the guidance", () => {
  it("S1: create and attach stamp guided; a plain checkpoint carries no field; immutable plus guidance is immutable-guided", async () => {
    const dir = await project();
    const guided = await newCheckpoint(dir);
    expect(await stampOf(dir, guided.id)).toBe("guided");
    expect(parseEvidenceMode(await ticketOnDisk(dir, guided.id))).toEqual({ kind: "legacy", guided: true });
    const plain = await newCheckpoint(dir, PLAIN);
    expect(Object.prototype.hasOwnProperty.call(await ticketOnDisk(dir, plain.id), EVIDENCE_MODE_FIELD)).toBe(false);

    const out = await handleTicketCreate({ title: "Work", type: "task", phase: "p0", description: "", blockedBy: [], parentTicket: null }, "json", dir);
    const work = JSON.parse(out.output).data.id as string;
    await attachCheckpoint(dir, work, { owner: "owner", content: GUIDED, actor: ACTOR });
    expect(await stampOf(dir, work)).toBe("guided");

    const five = await project(IMMUTABLE_EVIDENCE_SCHEMA_VERSION);
    const imm = await newCheckpoint(five, { ...GUIDED, evidenceRefs: [] }, "immutable");
    expect(await stampOf(five, imm.id)).toBe("immutable-guided");
    expect(parseEvidenceMode(await ticketOnDisk(five, imm.id))).toEqual({ kind: "immutable", guided: true });
    const immPlain = await newCheckpoint(five, { ...PLAIN, evidenceRefs: [] }, "immutable");
    expect(await stampOf(five, immPlain.id)).toBe("immutable");
  });

  it("S2: a change that adds guidance stamps; clearing one keeps the stamp; clearing all three drops it back to the base mode", async () => {
    const dir = await project(IMMUTABLE_EVIDENCE_SCHEMA_VERSION);
    let t = await newCheckpoint(dir, { ...PLAIN, evidenceRefs: [] }, "immutable");
    expect(await stampOf(dir, t.id)).toBe("immutable");
    t = await changeCheckpoint(dir, t.id, expectedOf(t), { ...PLAIN, evidenceRefs: [], recommendation: "Yes" }, ACTOR);
    expect(await stampOf(dir, t.id)).toBe("immutable-guided");
    t = await changeCheckpoint(dir, t.id, expectedOf(t), { ...PLAIN, evidenceRefs: [], defaultOnSilence: "Yes", recommendation: null }, ACTOR);
    expect(await stampOf(dir, t.id)).toBe("immutable-guided");
    t = await changeCheckpoint(dir, t.id, expectedOf(t), { ...PLAIN, evidenceRefs: [], defaultOnSilence: null }, ACTOR);
    expect(await stampOf(dir, t.id)).toBe("immutable");

    const legacy = await project();
    let g = await newCheckpoint(legacy);
    g = await changeCheckpoint(legacy, g.id, expectedOf(g), { ...PLAIN, recommendation: null, defaultOnSilence: null, dueAt: null }, ACTOR);
    expect(Object.prototype.hasOwnProperty.call(await ticketOnDisk(legacy, g.id), EVIDENCE_MODE_FIELD)).toBe(false);
    expect(checkpointState(await loaded(legacy, g.id))).toBe("pending");
  });

  it("S3: evidence-add and conflict settlement keep the stamp; settlement restates a selected side that lost it", async () => {
    const dir = await project(IMMUTABLE_EVIDENCE_SCHEMA_VERSION);
    const t = await newCheckpoint(dir, { kind: "acceptance", criteria: "Screens match", evidenceRefs: [], recommendation: "Accept" }, "immutable");
    const src = join(dir, "demo.txt");
    await writeFile(src, "demo\n");
    const out = await addCheckpointEvidence(dir, t.id, expectedOf(t), { file: src, actor: ACTOR });
    expect(await stampOf(dir, out.ticket.id)).toBe("immutable-guided");

    const legacy = await project();
    const g = await newCheckpoint(legacy);
    const prior = await ticketOnDisk(legacy, g.id);
    const selected = { ...prior };
    delete selected[EVIDENCE_MODE_FIELD];
    let settled: Ticket | undefined;
    await withProjectLock(legacy, { strict: true }, async () => {
      settled = await settleCheckpointConflict(prior, selected, { discarded: null, snapshots: [prior], evidenceChoices: [], sidesHadCheckpoint: true, actor: ACTOR }, legacy);
    });
    expect(settled).toBeDefined();
    expect(await stampOf(legacy, g.id)).toBe("guided");
  });

  it("S4: in a merge the stamp travels with the checkpoint record (one coupled group)", () => {
    const rules = getMergeRules("ticket");
    const rule = rules[EVIDENCE_MODE_FIELD];
    expect(rule).toMatchObject({ kind: "coupled", group: "ticket-status" });
    expect(rules.ownerCheckpoint).toMatchObject({ group: "ticket-status" });
    expect((rules.ownerCheckpoint as { members: string[] }).members).toContain(EVIDENCE_MODE_FIELD);
  });
});

describe("guidance and stamp out of step", () => {
  it("S5: guidance without the stamp is never approved, is named by validate and get, and the next change repairs it", async () => {
    const dir = await project();
    let t = await newCheckpoint(dir);
    ({ ticket: t } = await resolveCheckpoint(dir, t.id, expectedOf(t), { response: "Yes", actor: ACTOR }));
    expect(checkpointState(await loaded(dir, t.id))).toBe("approved");
    await rewrite(dir, t.id, (raw) => { delete raw[EVIDENCE_MODE_FIELD]; });

    const bad = await loaded(dir, t.id);
    expect(checkpointApproved(bad)).toBe(false);
    expect(checkpointState(bad)).toBe("pending");
    expect(checkpointSummary(bad)?.notice).toBe(GUIDANCE_STAMP_MISMATCH);
    expect((await findingsOf(dir)).filter((f) => f.code === "checkpoint_guidance_inconsistent")).toEqual([
      expect.objectContaining({ level: "warning", entity: t.id, message: expect.stringContaining(GUIDANCE_STAMP_MISMATCH) }),
    ]);

    const changed = await changeCheckpoint(dir, t.id, expectedOf(bad), { ...GUIDED, question: "Ship it now?" }, ACTOR);
    expect(await stampOf(dir, t.id)).toBe("guided");
    expect((await findingsOf(dir)).filter((f) => f.code === "checkpoint_guidance_inconsistent")).toEqual([]);
    await resolveCheckpoint(dir, t.id, expectedOf(changed), { response: "Yes", actor: ACTOR });
    expect(checkpointState(await loaded(dir, t.id))).toBe("approved");
  });

  it("S6: the stamp without guidance is never approved either, a resolve is refused, and the next change drops it", async () => {
    const dir = await project();
    const t = await newCheckpoint(dir, PLAIN);
    await rewrite(dir, t.id, (raw) => { raw[EVIDENCE_MODE_FIELD] = "guided"; });
    const bad = await loaded(dir, t.id);
    expect(checkpointSummary(bad)?.notice).toBe(GUIDANCE_STAMP_MISMATCH);
    await expect(resolveCheckpoint(dir, t.id, expectedOf(bad), { response: "Yes", actor: ACTOR })).rejects.toThrow(GUIDANCE_STAMP_MISMATCH);
    expect(checkpointOf(await ticketOnDisk(dir, t.id)).resolution).toBeUndefined();

    // Approved on disk by hand (as a merge could leave it): still not approved.
    const resolvedDir = await project();
    let r = await newCheckpoint(resolvedDir, PLAIN);
    ({ ticket: r } = await resolveCheckpoint(resolvedDir, r.id, expectedOf(r), { response: "Yes", actor: ACTOR }));
    await rewrite(resolvedDir, r.id, (raw) => { raw[EVIDENCE_MODE_FIELD] = "guided"; });
    expect(checkpointState(await loaded(resolvedDir, r.id))).toBe("pending");

    await changeCheckpoint(dir, t.id, expectedOf(bad), { ...PLAIN, question: "Ship it now?" }, ACTOR);
    expect(Object.prototype.hasOwnProperty.call(await ticketOnDisk(dir, t.id), EVIDENCE_MODE_FIELD)).toBe(false);
  });
});

describe("J1: restating identical content repairs a stamp out of step", () => {
  for (const [label, content, edit] of [
    ["guidance without the stamp", GUIDED, (raw: Record<string, unknown>) => { delete raw[EVIDENCE_MODE_FIELD]; }],
    ["the stamp without guidance", PLAIN, (raw: Record<string, unknown>) => { raw[EVIDENCE_MODE_FIELD] = "guided"; }],
  ] as const) {
    it(`J1: ${label}: an identical change is accepted, repairs the stamp, advances the counters and clears the prior approval`, async () => {
      const dir = await project();
      let t = await newCheckpoint(dir, content);
      ({ ticket: t } = await resolveCheckpoint(dir, t.id, expectedOf(t), { response: "Yes", actor: ACTOR }));
      await rewrite(dir, t.id, edit);
      const bad = await loaded(dir, t.id);
      expect(checkpointSummary(bad)?.notice).toBe(GUIDANCE_STAMP_MISMATCH);
      expect(GUIDANCE_STAMP_MISMATCH).toContain("restate it with checkpoint change");
      const before = checkpointOf(bad);
      const changed = await changeCheckpoint(dir, t.id, expectedOf(bad), content, ACTOR);
      const cp = checkpointOf(await ticketOnDisk(dir, t.id));
      expect(cp.revision).toBe(before.revision + 1);
      expect(cp.generation).toBe(before.generation + 1);
      expect(cp.resolution).toBeUndefined();
      expect((await ticketOnDisk(dir, t.id)).status).toBe("open");
      expect(checkpointSummary(await loaded(dir, t.id))?.notice).toBeUndefined();
      expect(parseEvidenceMode(await ticketOnDisk(dir, t.id))).toMatchObject({ guided: content === GUIDED });
      await resolveCheckpoint(dir, t.id, expectedOf(changed), { response: "Yes", actor: ACTOR });
      expect(checkpointState(await loaded(dir, t.id))).toBe("approved");
    });
  }

  it("J1: a consistent checkpoint restated identically is still refused as unchanged", async () => {
    const dir = await project();
    const t = await newCheckpoint(dir);
    await expect(changeCheckpoint(dir, t.id, expectedOf(t), GUIDED, ACTOR)).rejects.toThrow("the content is unchanged");
  });
});

describe("option 3: guidance an older CLI left out of the digest", () => {
  /** What 1.16.0's change writes: the fields kept, the digest over the content without them. */
  async function oldChange(dir: string, id: string, question: string): Promise<void> {
    await rewrite(dir, id, (raw) => {
      const cp = raw.ownerCheckpoint as OwnerCheckpoint & Record<string, unknown>;
      cp.question = question;
      cp.revision += 1;
      cp.digest = checkpointDigest({ kind: cp.kind, question, criteria: cp.criteria, evidenceRefs: cp.evidenceRefs });
    });
  }

  it("S7: get, validate and resolve name it, the checkpoint stays pending, and a change restates it", async () => {
    const dir = await project();
    const t = await newCheckpoint(dir);
    await oldChange(dir, t.id, "Ship the old onboarding?");
    const stripped = await loaded(dir, t.id);
    expect(checkpointState(stripped)).toBe("pending");
    expect(checkpointSummary(stripped)?.notice).toBe(GUIDANCE_STRIPPED);
    expect((await findingsOf(dir)).filter((f) => f.code === "checkpoint_guidance_inconsistent").map((f) => f.message)).toEqual([
      `${t.id}: ${GUIDANCE_STRIPPED}.`,
    ]);
    await expect(resolveCheckpoint(dir, t.id, expectedOf(stripped), { response: "Yes", actor: ACTOR })).rejects.toThrow(GUIDANCE_STRIPPED);

    // Answered by the older CLI on its own digest: still pending here.
    await rewrite(dir, t.id, (raw) => {
      const cp = raw.ownerCheckpoint as OwnerCheckpoint;
      (cp as Record<string, unknown>).resolution = { response: "Yes", respondedBy: "old", respondedAt: "2026-12-06T00:00:00.000Z", generation: cp.generation, revision: cp.revision, digest: cp.digest };
      raw.status = "complete";
      raw.completedDate = "2026-12-06";
    });
    expect(checkpointState(await loaded(dir, t.id))).toBe("pending");

    const fresh = await project();
    const f = await newCheckpoint(fresh);
    await oldChange(fresh, f.id, "Ship the old onboarding?");
    expect(GUIDANCE_STRIPPED).toContain("restate it with checkpoint change");
    // An identical restatement of what the checkpoint now holds (the older CLI's question, the kept guidance) repairs it.
    const restated = await changeCheckpoint(fresh, f.id, expectedOf(await loaded(fresh, f.id)), { ...GUIDED, question: "Ship the old onboarding?" }, ACTOR);
    expect(checkpointSummary(await loaded(fresh, f.id))?.notice).toBeUndefined();
    await resolveCheckpoint(fresh, f.id, expectedOf(restated), { response: "Yes", actor: ACTOR });
    expect(checkpointState(await loaded(fresh, f.id))).toBe("approved");
  });

  it("S8: a plain digest mismatch on a checkpoint with no guidance keeps the generic message", async () => {
    const dir = await project();
    const t = await newCheckpoint(dir, PLAIN);
    await rewrite(dir, t.id, (raw) => { (raw.ownerCheckpoint as Record<string, unknown>).question = "Edited by hand?"; });
    const bad = await loaded(dir, t.id);
    expect(checkpointSummary(bad)?.notice).toBeUndefined();
    await expect(resolveCheckpoint(dir, t.id, expectedOf(bad), { response: "Yes", actor: ACTOR })).rejects.toThrow("the stored digest does not match");
  });
});

describe("every reader goes through the parser", () => {
  it("S9: an immutable-guided checkpoint follows the immutable rules: evidence-add works, and an acceptance needs a stored revision", async () => {
    const dir = await project(IMMUTABLE_EVIDENCE_SCHEMA_VERSION);
    const t = await newCheckpoint(dir, { kind: "acceptance", criteria: "Screens match", evidenceRefs: [], dueAt: FUTURE }, "immutable");
    expect(checkpointSummary(await loaded(dir, t.id))).toMatchObject({ evidenceMode: "immutable", guided: true });
    await expect(resolveCheckpoint(dir, t.id, expectedOf(t), { response: "ok", artifactRef: "screens.png", actor: ACTOR })).rejects.toThrow();
    expect(checkpointOf(await ticketOnDisk(dir, t.id)).resolution).toBeUndefined();
    const src = join(dir, "demo.txt");
    await writeFile(src, "demo\n");
    const out = await addCheckpointEvidence(dir, t.id, expectedOf(t), { file: src, actor: ACTOR });
    await resolveCheckpoint(dir, t.id, expectedOf(out.ticket), { response: "ok", artifactRef: out.ref, actor: ACTOR });
    expect(checkpointState(await loaded(dir, t.id))).toBe("approved");

    const legacy = await project();
    const g = await newCheckpoint(legacy, { kind: "acceptance", criteria: "Screens match", evidenceRefs: [], dueAt: FUTURE });
    await expect(addCheckpointEvidence(legacy, g.id, expectedOf(g), { file: src, actor: ACTOR })).rejects.toThrow("does not use immutable evidence");
  });

  it("S10: validate does not call the guided values unknown", async () => {
    const dir = await project();
    await newCheckpoint(dir);
    expect((await findingsOf(dir)).filter((f) => f.code === "checkpoint_evidence_mode_unsupported")).toEqual([]);
  });
});
