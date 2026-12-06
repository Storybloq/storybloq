/**
 * ISS-1436 commit 1: owner checkpoints carry three optional guidance fields,
 * `recommendation`, `defaultOnSilence` and `dueAt`. They are part of the
 * reviewed content (in the digest only when present, so every existing
 * checkpoint keeps its digest), they travel through create, attach, change,
 * evidence-add and conflict settlement, and a change keeps an omitted field,
 * clears a null one and replaces a given one.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { withProjectLock } from "../../src/core/project-loader.js";
import { canonicalJson } from "../../src/bus/canonical.js";
import {
  addCheckpointEvidence,
  attachCheckpoint,
  changeCheckpoint,
  createCheckpoint,
  normalizeDueAt,
  resolveCheckpoint,
  settleCheckpointConflict,
  type CheckpointContentInput,
  type ExpectedCheckpoint,
} from "../../src/core/checkpoint-lifecycle.js";
import {
  CHECKPOINT_GUIDANCE_MAX_BYTES,
  OwnerCheckpointSchema,
  checkpointDigest,
  checkpointProjection,
  parseOwnerCheckpoint,
  type OwnerCheckpoint,
} from "../../src/core/owner-checkpoint.js";
import { handleTicketCreate } from "../../src/cli/commands/ticket.js";
import { handleCheckpointChange } from "../../src/cli/commands/checkpoint.js";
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

describe("digest: old checkpoints keep theirs", () => {
  it("G1: three stored digests from the shared vectors are unchanged", async () => {
    const vectors = JSON.parse(await readFile(join(__dirname, "..", "fixtures", "owner-checkpoint-vectors.json"), "utf-8")) as {
      digests: { name: string; content: Parameters<typeof checkpointDigest>[0]; projection: string; digest: string }[];
    };
    const legacy = vectors.digests.slice(0, 3);
    expect(legacy).toHaveLength(3);
    for (const v of legacy) {
      expect(checkpointDigest(v.content), v.name).toBe(v.digest);
      expect(canonicalJson(checkpointProjection(v.content)), v.name).toBe(v.projection);
    }
  });

  it("G2: each guidance field enters the projection only when present, so each one changes the digest", () => {
    const base = { kind: "decision", question: "Q?", evidenceRefs: [] as string[] };
    const plain = checkpointDigest(base);
    expect(checkpointDigest({ ...base, recommendation: null, defaultOnSilence: null, dueAt: null })).toBe(plain);
    const digests = new Set([plain]);
    for (const extra of [{ recommendation: "r" }, { defaultOnSilence: "d" }, { dueAt: FUTURE_UTC }]) {
      const projection = checkpointProjection({ ...base, ...extra });
      expect(projection).toMatchObject(extra);
      digests.add(checkpointDigest({ ...base, ...extra }));
    }
    expect(digests.size).toBe(4);
  });
});

describe("create and attach", () => {
  it("G3: create stores the three fields, dueAt as a UTC instant, in the digest and in the created event", async () => {
    const dir = await project();
    const t = await newCheckpoint(dir);
    const cp = checkpointOf(await ticketOnDisk(dir, t.id));
    expect(cp).toMatchObject({ recommendation: "Ship it behind a flag", defaultOnSilence: "Ship behind the flag", dueAt: FUTURE_UTC });
    expect(cp.digest).toBe(checkpointDigest(cp));
    expect(cp.digest).not.toBe(checkpointDigest(DECISION));
    expect(cp.history[0]).toMatchObject({ event: "created", recommendation: "Ship it behind a flag", defaultOnSilence: "Ship behind the flag", dueAt: FUTURE_UTC });
  });

  it("G3b: attach stores them too; null on create or attach means absent", async () => {
    const dir = await project();
    const out = await handleTicketCreate({ title: "Plain", type: "task", phase: "p0", description: "", blockedBy: [], parentTicket: null }, "json", dir);
    const id = JSON.parse(out.output).data.id as string;
    await attachCheckpoint(dir, id, { owner: "owner", content: { ...DECISION, recommendation: "Yes", defaultOnSilence: null, dueAt: FUTURE }, actor: ACTOR });
    const cp = checkpointOf(await ticketOnDisk(dir, id));
    expect(cp.recommendation).toBe("Yes");
    expect(cp.dueAt).toBe(FUTURE_UTC);
    expect("defaultOnSilence" in cp).toBe(false);
  });

  it("G4: dueAt needs an explicit offset and a real, future date-time", async () => {
    const now = new Date("2026-12-06T00:00:00Z");
    expect(normalizeDueAt("2026-12-31T17:00:00Z", now)).toBe("2026-12-31T17:00:00.000Z");
    expect(normalizeDueAt("2026-12-31T09:00-08:00", now)).toBe("2026-12-31T17:00:00.000Z");
    expect(normalizeDueAt("2026-12-31T17:00:00.123456Z", now)).toBe("2026-12-31T17:00:00.123Z");
    for (const bad of ["2026-12-31", "2026-12-31T17:00:00", "2026-12-31 17:00:00Z", "2027-02-30T00:00:00Z", "2026-12-31T24:00:00Z", "2026-13-01T00:00:00Z", "2026-12-31T17:00:00+25:00", "tomorrow"]) {
      expect(() => normalizeDueAt(bad, now), bad).toThrow(/explicit offset/);
    }
    expect(() => normalizeDueAt("2026-12-05T23:59:59Z", now)).toThrow(/already past/);
    expect(() => normalizeDueAt("2026-12-06T00:00:00Z", now)).toThrow(/already past/);
    const dir = await project();
    await expect(newCheckpoint(dir, { ...DECISION, dueAt: "2020-01-01T00:00:00Z" })).rejects.toThrow(/already past/);
    await expect(newCheckpoint(dir, { ...DECISION, dueAt: "2099-01-01" })).rejects.toThrow(/explicit offset/);
  });

  it("G5: the two texts hold 1 to 4096 bytes of well-formed text", async () => {
    const dir = await project();
    const max = "é".repeat(CHECKPOINT_GUIDANCE_MAX_BYTES / 2);
    expect(Buffer.byteLength(max)).toBe(CHECKPOINT_GUIDANCE_MAX_BYTES);
    await expect(newCheckpoint(dir, { ...DECISION, recommendation: max })).resolves.toBeDefined();
    await expect(newCheckpoint(dir, { ...DECISION, recommendation: max + "a" })).rejects.toThrow(/recommendation must hold 1 to 4096 bytes/);
    await expect(newCheckpoint(dir, { ...DECISION, defaultOnSilence: "" })).rejects.toThrow(/defaultOnSilence must hold 1 to 4096 bytes/);
    await expect(newCheckpoint(dir, { ...DECISION, defaultOnSilence: "bad �" })).rejects.toThrow(/defaultOnSilence holds a lone UTF-16 surrogate or U\+FFFD/);
    await expect(newCheckpoint(dir, { ...DECISION, recommendation: "bad \uD800" })).rejects.toThrow(/recommendation holds a lone UTF-16 surrogate/);
  });

  it("G5b: a stored record whose guidance is out of bounds or whose dueAt is not a UTC instant is unrecognized, never read", async () => {
    const dir = await project();
    const t = await newCheckpoint(dir);
    const raw = await ticketOnDisk(dir, t.id);
    const cp = raw.ownerCheckpoint as Record<string, unknown>;
    for (const bad of [
      { dueAt: "2099-06-30T09:00:00-07:00" }, { dueAt: "2099-06-30" }, { dueAt: "2026-13-01T00:00:00.000Z" }, { dueAt: "2026-12-01T25:00:00.000Z" },
      { dueAt: "2026-02-30T00:00:00.000Z" }, { recommendation: "" }, { defaultOnSilence: "x".repeat(4097) },
    ]) {
      expect(parseOwnerCheckpoint({ ...raw, ownerCheckpoint: { ...cp, ...bad } }).kind, JSON.stringify(bad).slice(0, 40)).toBe("unrecognized");
      // H1: the schema itself reports a failure; an impossible date never throws out of validation.
      let parsed: { success: boolean } | undefined;
      expect(() => { parsed = OwnerCheckpointSchema.safeParse({ ...cp, ...bad }); }).not.toThrow();
      expect(parsed!.success, JSON.stringify(bad).slice(0, 40)).toBe(false);
    }
  });
});

describe("change: omitted keeps, null clears, a value replaces", () => {
  it("G6: a change that omits the fields keeps them; the history snapshot carries them", async () => {
    const dir = await project();
    const t = await newCheckpoint(dir);
    const changed = await changeCheckpoint(dir, t.id, expectedOf(t), { ...DECISION, question: "Ship it in January?" }, ACTOR);
    const cp = checkpointOf(await ticketOnDisk(dir, changed.id));
    expect(cp).toMatchObject({ question: "Ship it in January?", recommendation: "Ship it behind a flag", defaultOnSilence: "Ship behind the flag", dueAt: FUTURE_UTC });
    expect(cp.digest).toBe(checkpointDigest(cp));
    expect(cp.history.at(-1)).toMatchObject({ event: "changed", recommendation: "Ship it behind a flag", defaultOnSilence: "Ship behind the flag", dueAt: FUTURE_UTC });
  });

  it("G6b: a change after the due date has passed keeps the stored dueAt; only a given dueAt is checked against the clock", async () => {
    const dir = await project();
    const soon = new Date(Date.now() + 60_000).toISOString();
    const t = await newCheckpoint(dir, { ...GUIDED, dueAt: soon });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(Date.parse(soon) + 3_600_000));
      const changed = await changeCheckpoint(dir, t.id, expectedOf(t), { ...DECISION, question: "Ship it after all?" }, ACTOR);
      const cp = checkpointOf(await ticketOnDisk(dir, changed.id));
      expect(cp.dueAt).toBe(soon);
      expect(cp.question).toBe("Ship it after all?");
      expect(cp.digest).toBe(checkpointDigest(cp));
      expect(cp.digest).not.toBe(checkpointOf(t).digest);
      expect(cp.history.at(-1)).toMatchObject({ event: "changed", question: "Ship it after all?", dueAt: soon });
      await expect(changeCheckpoint(dir, t.id, expectedOf(changed), { ...DECISION, dueAt: soon }, ACTOR)).rejects.toThrow(/already past/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("G7: clearing each field removes it from the record and the digest; the clear voids an answer like any change", async () => {
    const dir = await project();
    let t = await newCheckpoint(dir);
    ({ ticket: t } = await resolveCheckpoint(dir, t.id, expectedOf(t), { response: "Yes", actor: ACTOR }));
    for (const key of ["recommendation", "defaultOnSilence", "dueAt"] as const) {
      t = await changeCheckpoint(dir, t.id, expectedOf(t), { ...DECISION, [key]: null }, ACTOR);
      const cp = checkpointOf(await ticketOnDisk(dir, t.id));
      expect(key in cp, key).toBe(false);
      expect(cp.digest).toBe(checkpointDigest(cp));
      expect(cp.resolution).toBeUndefined();
    }
    const cp = checkpointOf(await ticketOnDisk(dir, t.id));
    expect(cp.digest).toBe(checkpointDigest(DECISION));
    expect((await ticketOnDisk(dir, t.id)).status).toBe("open");
    expect(cp.history.find((h) => h.event === "changed")!.resolution).toMatchObject({ response: "Yes" });
  });

  it("G8: a new value replaces the old one; only a guidance change still counts as a change", async () => {
    const dir = await project();
    let t = await newCheckpoint(dir);
    const before = checkpointOf(t);
    t = await changeCheckpoint(dir, t.id, expectedOf(t), { ...DECISION, dueAt: "2099-07-01T00:00:00Z" }, ACTOR);
    const cp = checkpointOf(await ticketOnDisk(dir, t.id));
    expect(cp.dueAt).toBe("2099-07-01T00:00:00.000Z");
    expect(cp.recommendation).toBe("Ship it behind a flag");
    expect(cp.revision).toBe(before.revision + 1);
    await expect(changeCheckpoint(dir, t.id, expectedOf(t), { ...DECISION }, ACTOR)).rejects.toThrow(/content is unchanged/);
  });

  it("G9: the shared handler passes MCP nulls through as clears", async () => {
    const dir = await project();
    const t = await newCheckpoint(dir);
    await handleCheckpointChange(t.id, { ...expectedOf(t), ...DECISION, recommendation: null, dueAt: null, actor: ACTOR }, "json", dir);
    const cp = checkpointOf(await ticketOnDisk(dir, t.id));
    expect("recommendation" in cp).toBe(false);
    expect("dueAt" in cp).toBe(false);
    expect(cp.defaultOnSilence).toBe("Ship behind the flag");
  });
});

describe("evidence-add and conflict settlement keep the guidance", () => {
  it("G10: adding an evidence revision keeps all three fields", async () => {
    const dir = await project(IMMUTABLE_EVIDENCE_SCHEMA_VERSION);
    const t = await newCheckpoint(dir, { kind: "acceptance", criteria: "Screens match", evidenceRefs: [], recommendation: "Accept", defaultOnSilence: "Accepted", dueAt: FUTURE }, "immutable");
    const src = join(dir, "demo.txt");
    await writeFile(src, "demo\n");
    const out = await addCheckpointEvidence(dir, t.id, expectedOf(t), { file: src, actor: ACTOR });
    const cp = checkpointOf(await ticketOnDisk(dir, out.ticket.id));
    expect(cp.evidenceRefs).toEqual([out.ref]);
    expect(cp).toMatchObject({ recommendation: "Accept", defaultOnSilence: "Accepted", dueAt: FUTURE_UTC });
    expect(cp.digest).toBe(checkpointDigest(cp));
    expect(cp.history.at(-1)).toMatchObject({ event: "changed", recommendation: "Accept", dueAt: FUTURE_UTC });
  });

  it("G11: settling a conflict keeps the selected side's guidance and its digest", async () => {
    const dir = await project();
    const t = await newCheckpoint(dir);
    const prior = await ticketOnDisk(dir, t.id);
    let settled: Ticket | undefined;
    await withProjectLock(dir, { strict: true }, async () => {
      settled = await settleCheckpointConflict(prior, { ...prior }, { discarded: null, snapshots: [prior], evidenceChoices: [], sidesHadCheckpoint: true, actor: ACTOR }, dir);
    });
    if (!settled) throw new Error("not settled");
    const cp = checkpointOf(await ticketOnDisk(dir, settled.id));
    expect(cp).toMatchObject({ recommendation: "Ship it behind a flag", defaultOnSilence: "Ship behind the flag", dueAt: FUTURE_UTC });
    expect(cp.digest).toBe(checkpointDigest(cp));
    expect(cp.history.at(-1)).toMatchObject({ event: "conflict-resolved", recommendation: "Ship it behind a flag", dueAt: FUTURE_UTC });
  });
});
