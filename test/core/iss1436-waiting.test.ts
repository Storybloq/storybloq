/**
 * ISS-1436 commit 4: the waiting view and counts extend the one checkpoint
 * summary, never replace it. Every real output path shows the guidance:
 * checkpoint list (text, JSON), status (text, JSON), waiting (text, JSON).
 * An unrecognized checkpoint renders as before; waiting is oldest first and
 * carries the notice of a checkpoint that cannot be approved as stored.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { loadProject } from "../../src/core/project-loader.js";
import { createCheckpoint, resolveCheckpoint, type CheckpointContentInput } from "../../src/core/checkpoint-lifecycle.js";
import { EVIDENCE_MODE_FIELD, parseOwnerCheckpoint } from "../../src/core/owner-checkpoint.js";
import { checkpointCounts, checkpointSummary, waitingSummaries } from "../../src/core/checkpoint-display.js";
import { formatStatus } from "../../src/core/output-formatter.js";
import { handleCheckpointList, handleWaiting } from "../../src/cli/commands/checkpoint.js";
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

const GUIDED: CheckpointContentInput = { kind: "decision", question: "Ship it?", evidenceRefs: [], recommendation: "Yes, behind the flag", defaultOnSilence: "Ship behind the flag", dueAt: "2026-06-01T00:00:00.000Z" };
const PLAIN: CheckpointContentInput = { kind: "acceptance", criteria: "Screens match", evidenceRefs: [] };

afterEach(() => { vi.useRealTimers(); });

async function at(iso: string, fn: () => Promise<Ticket>): Promise<Ticket> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
  try { return await fn(); } finally { vi.useRealTimers(); }
}
const make = (dir: string, title: string, content: CheckpointContentInput) =>
  createCheckpoint(dir, { title, description: "", phase: "p0", owner: "owner", content, actor: ACTOR });
const state = async (dir: string) => (await loadProject(dir)).state;
const ctx = async (dir: string, format: "md" | "json") => ({ state: await state(dir), warnings: [], root: dir, handoversDir: "", format });
const BEFORE = new Date("2026-05-01T00:00:00.000Z");
const AFTER = new Date("2026-07-01T00:00:00.000Z");

/** A guided checkpoint (asked second), a plain acceptance (asked first), an answered one and an unrecognized one. */
async function board(): Promise<{ dir: string; guided: Ticket; plain: Ticket }> {
  const dir = await project();
  const plain = await at("2026-01-01T00:00:00.000Z", () => make(dir, "Accept the screens", PLAIN));
  const guided = await at("2026-02-01T00:00:00.000Z", () => make(dir, "Ship decision", GUIDED));
  const done = await at("2026-01-15T00:00:00.000Z", () => make(dir, "Answered", { kind: "decision", question: "Old?", evidenceRefs: [] }));
  const p = parseOwnerCheckpoint(done);
  if (p.kind !== "ok") throw new Error(p.kind);
  await resolveCheckpoint(dir, done.id, { generation: p.checkpoint.generation, revision: p.checkpoint.revision, digest: p.checkpoint.digest }, { response: "yes", actor: ACTOR });
  const bad = await at("2026-01-20T00:00:00.000Z", () => make(dir, "Garbled", { kind: "decision", question: "?", evidenceRefs: [] }));
  const path = join(dir, ".story", "tickets", `${bad.id}.json`);
  const raw = JSON.parse(await readFile(path, "utf-8"));
  raw.ownerCheckpoint = { kind: "vote" };
  await writeFile(path, JSON.stringify(raw, null, 2) + "\n");
  return { dir, guided, plain };
}

describe("ISS-1436 commit 4: one summary, extended", () => {
  it("W1: the summary carries the guidance, pastDue by the injected clock, askedAt; unrecognized gains none of them", async () => {
    const { dir, guided } = await board();
    const s = await state(dir);
    const t = s.tickets.find((x) => x.id === guided.id)!;
    expect(checkpointSummary(t, undefined, BEFORE)).toMatchObject({ recommendation: GUIDED.recommendation, defaultOnSilence: GUIDED.defaultOnSilence, dueAt: GUIDED.dueAt, askedAt: "2026-02-01T00:00:00.000Z" });
    expect(checkpointSummary(t, undefined, BEFORE)!.pastDue).toBeUndefined();
    expect(checkpointSummary(t, undefined, AFTER)!.pastDue).toBe(true);
    const bad = s.tickets.find((x) => x.title === "Garbled")!;
    expect(Object.keys(checkpointSummary(bad, undefined, AFTER)!).sort()).toEqual(["id", "reason", "state", "title"]);
  });

  it("W2: counts keep every key and add pastDueWithDefault; status prints the line only when it is above zero, and JSON carries it", async () => {
    const { dir } = await board();
    const s = await state(dir);
    expect(checkpointCounts(s.tickets, BEFORE)).toEqual({ pending: 2, approved: 1, retired: 0, unrecognized: 1, pastDueWithDefault: 0 });
    expect(checkpointCounts(s.tickets, AFTER)).toEqual({ pending: 2, approved: 1, retired: 0, unrecognized: 1, pastDueWithDefault: 1 });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BEFORE);
    expect(formatStatus(s, "md")).not.toContain("past due with a default");
    vi.setSystemTime(AFTER);
    const md = formatStatus(s, "md");
    vi.useRealTimers();
    expect(md).toContain("Checkpoints: 2 pending, 1 approved, 0 retired, 1 unrecognized");
    expect(md).toContain("1 checkpoint past due with a default");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(AFTER);
    const json = JSON.parse(formatStatus(s, "json"));
    vi.useRealTimers();
    expect(json.data.checkpoints).toEqual({ pending: 2, approved: 1, retired: 0, unrecognized: 1, pastDueWithDefault: 1 });
  });

  it("W3: checkpoint list shows the guidance in text and JSON; the unrecognized line is as before", async () => {
    const { dir, guided } = await board();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(AFTER);
    const text = (await handleCheckpointList("md", dir)).output;
    const json = JSON.parse((await handleCheckpointList("json", dir)).output);
    vi.useRealTimers();
    const line = text.split("\n").find((l) => l.includes("Ship decision"))!;
    expect(line).toContain("Recommended: Yes, behind the flag | If no answer: Ship behind the flag | Due: 2026-06-01T00:00:00.000Z (past due)");
    const bad = text.split("\n").find((l) => l.includes("Garbled"))!;
    expect(bad).toMatch(/\[checkpoint unrecognized\] \| Garbled \| unrecognized: /);
    expect(bad).not.toMatch(/Recommended|If no answer|Due:/);
    const g = (json.data as Array<Record<string, unknown>>).find((x) => x.title === "Ship decision")!;
    expect(g).toMatchObject({ recommendation: GUIDED.recommendation, defaultOnSilence: GUIDED.defaultOnSilence, dueAt: GUIDED.dueAt, pastDue: true });
    expect(guided.id).toBeTruthy();
  });

  it("W4: waiting lists pending only, oldest first, in owner language, with a notice where one applies; JSON is the same summaries in the same order", async () => {
    const { dir, guided } = await board();
    // A stamp out of step: the plain acceptance claims to be guided.
    const s0 = await state(dir);
    const plainT = s0.tickets.find((x) => x.title === "Accept the screens")!;
    const path = join(dir, ".story", "tickets", `${plainT.id}.json`);
    const raw = JSON.parse(await readFile(path, "utf-8"));
    raw[EVIDENCE_MODE_FIELD] = "guided";
    await writeFile(path, JSON.stringify(raw, null, 2) + "\n");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(AFTER);
    const text = handleWaiting(await ctx(dir, "md")).output;
    const json = JSON.parse(handleWaiting(await ctx(dir, "json")).output);
    vi.useRealTimers();
    expect(text.split("\n")).toEqual([
      "Waiting on the owner (2), oldest first:",
      "",
      "- Accept the screens",
      "  Criteria: Screens match",
      expect.stringMatching(/^  Note: its guidance and its checkpointEvidenceMode disagree/),
      `  [${plainT.id}]`,
      "- Ship decision",
      "  Question: Ship it?",
      "  Recommended: Yes, behind the flag",
      "  If no answer: Ship behind the flag",
      "  Due: 2026-06-01T00:00:00.000Z (past due)",
      `  [${guided.id}]`,
    ]);
    expect((json.data.waiting as Array<{ id: string }>).map((w) => w.id)).toEqual([plainT.id, guided.id]);
    expect(waitingSummaries((await state(dir)).tickets, undefined, AFTER).map((w) => w.id)).toEqual([plainT.id, guided.id]);
  });

  it("W5: with nothing pending, waiting says so", async () => {
    const dir = await project();
    expect(handleWaiting(await ctx(dir, "md")).output).toBe("Nothing is waiting on the owner.");
    expect(JSON.parse(handleWaiting(await ctx(dir, "json")).output).data).toEqual({ waiting: [] });
  });
});
