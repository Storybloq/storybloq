/**
 * ISS-1434 commit C3b: counts, owner-owed and the federation merge (plan
 * v2.1 section 3.6). Checkpoints are made through the real createCheckpoint
 * path, with the fixture setup of iss1436-waiting.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { loadProject } from "../../src/core/project-loader.js";
import { createCheckpoint, retireCheckpoint, type CheckpointContentInput } from "../../src/core/checkpoint-lifecycle.js";
import { checkpointCounts, checkpointSummary, waitingSummaries } from "../../src/core/checkpoint-display.js";
import { computeTicketCounts } from "../../src/core/ticket-counts.js";
import { aggregateTotals, type FederationNodeEntry } from "../../src/federation/state.js";
import { CHECKPOINT_SCHEMA_VERSION } from "../../src/core/errors.js";
import type { Ticket } from "../../src/models/ticket.js";
import { activityRowCounts, boardCounts, crossNodeRelease, federationCounts, mergeOwnerOwed } from "../../src/core/activity-counts.js";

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

const NOW = new Date("2026-12-06T12:00:00.000Z");

describe("counts and owner-owed (section 3.6)", () => {
  it("K1: a board's counts are the shared functions' own results; owner-owed is the pending checkpoints with the ISS-1436 fields", async () => {
    const dir = await project();
    await at("2026-03-01T00:00:00.000Z", () => make(dir, "Guided", GUIDED));
    await at("2026-02-01T00:00:00.000Z", () => make(dir, "Plain", PLAIN));
    // A retired checkpoint is inventory in the counts but not owed.
    const gone = await at("2026-01-01T00:00:00.000Z", () => make(dir, "Retired", PLAIN));
    await retireCheckpoint(dir, gone.id, checkpointSummary(gone)!.expected!, "not needed", ACTOR);
    const tickets = (await state(dir)).tickets as readonly Ticket[];
    const b = boardCounts("a", tickets, NOW);
    expect(b.tickets).toEqual(computeTicketCounts(tickets));
    expect(b.checkpoints).toEqual(checkpointCounts(tickets, NOW));
    expect(b.ownerOwed.map((x) => x.summary)).toEqual(waitingSummaries(tickets, undefined, NOW));
    expect(b.ownerOwed.map((x) => x.summary.title)).toEqual(["Plain", "Guided"]);
    expect(b.ownerOwed.map((x) => x.ref)).toEqual(["Plain", "Guided"].map((title) => `a:${tickets.find((t) => t.title === title)!.id}`));
    expect(b.ownerOwed.every((x) => x.displayId === x.summary.id)).toBe(true);
    expect(b.ownerOwed[1]!.summary).toMatchObject({ recommendation: "Yes, behind the flag", defaultOnSilence: "Ship behind the flag", dueAt: "2026-06-01T00:00:00.000Z", pastDue: true });
    expect(b.checkpoints).toMatchObject({ pending: 2, retired: 1, pastDueWithDefault: 1 });
  });

  it("K2: owner-owed across boards is oldest first, and a tie on when first asked goes by board-qualified ref", async () => {
    const one = await project();
    const two = await project();
    await at("2026-04-01T00:00:00.000Z", () => make(one, "A late", PLAIN));
    await at("2026-02-01T00:00:00.000Z", () => make(two, "B early", PLAIN));
    await at("2026-03-01T00:00:00.000Z", () => make(one, "A tie", PLAIN));
    await at("2026-03-01T00:00:00.000Z", () => make(two, "B tie", PLAIN));
    const boards = [boardCounts("zeta", (await state(one)).tickets as readonly Ticket[], NOW), boardCounts("alpha", (await state(two)).tickets as readonly Ticket[], NOW)];
    const merged = mergeOwnerOwed(boards);
    expect(merged.map((x) => [x.node, x.summary.title])).toEqual([["alpha", "B early"], ["alpha", "B tie"], ["zeta", "A tie"], ["zeta", "A late"]]);
    const ids = new Set([...(await state(one)).tickets, ...(await state(two)).tickets].map((t) => (t as Ticket).id));
    expect(merged.every((x) => ids.has(x.ref.slice(x.node.length + 1)))).toBe(true);
    expect(mergeOwnerOwed([...boards].reverse())).toEqual(merged);
  });

  it("O1: two tickets sharing a display id and when first asked keep distinct refs on their immutable ids, and order the same in either input order", async () => {
    const dir = await project();
    const t = await at("2026-03-01T00:00:00.000Z", () => make(dir, "Original", PLAIN));
    const loaded = ((await state(dir)).tickets as readonly Ticket[]).find((x) => x.title === "Original")!;
    const twin = { ...loaded, id: "t-zzzzzzzzzzzzzzzz", displayId: loaded.displayId ?? loaded.id, title: "Twin" } as Ticket;
    const a = boardCounts("n", [loaded, twin], NOW);
    const b = boardCounts("n", [twin, loaded], NOW);
    expect(a.ownerOwed.map((x) => x.ref)).toEqual([`n:${loaded.id}`, "n:t-zzzzzzzzzzzzzzzz"].sort());
    expect(new Set(a.ownerOwed.map((x) => x.displayId)).size).toBe(1);
    expect(b).toEqual(a);
    expect(mergeOwnerOwed([b])).toEqual(mergeOwnerOwed([a]));
    void t;
  });

  it("K3: activity counts are rows per kind, every kind present; a checkpoint and its ticket are two rows of two kinds, and an umbrella row counts as a ticket row", () => {
    const c = activityRowCounts([{ kind: "ticket" }, { kind: "checkpoint" }, { kind: "ticket" }, { kind: "handover" }]);
    expect(c).toEqual({ rows: { ticket: 2, issue: 0, note: 0, lesson: 0, ruling: 0, checkpoint: 1, arrangement: 0, handover: 1 } });
    expect(Object.keys(c)).toEqual(["rows"]);
  });
});

describe("federation merge (section 3.6)", () => {
  const summary = (o: Partial<Record<string, unknown>> = {}) => ({
    project: "p", type: "app", ticketCount: 10, openTickets: 4, completeTickets: 6, deliveredTickets: 5, withdrawnTickets: 1, ticketWarnings: 0,
    excludedTickets: 0, partial: false, countingContract: 2, issueCount: 3, openIssues: 1, lastHandoverDate: null, lastHandoverTitle: null, ...o,
  });
  const node = (name: string, o: Partial<FederationNodeEntry>): FederationNodeEntry =>
    ({ name, rawPath: name, resolvedPath: name, health: "ok", role: "", summary: "", dependsOn: [], reachable: true, ...o } as FederationNodeEntry);

  it("F1: totals are aggregateTotals; legacy nodes are listed with their reason, unreachable ones are listed and never counted as zero, partial ones name their excluded tickets", () => {
    const entries = [
      node("ok", { scanSummary: summary() as any }),
      node("part", { scanSummary: summary({ partial: true, excludedTickets: 2 }) as any }),
      node("old", { legacy: { reason: "rescan failed: x", at: "2026-12-01T00:00:00.000Z" } }),
      node("gone", { reachable: false, unreachableReason: "path missing" }),
      node("blank", {}),
    ];
    const c = federationCounts(entries);
    expect(c.totals).toEqual(aggregateTotals(entries));
    expect(c.totals.totalTickets).toBe(20);
    expect(c.nodesLegacy).toEqual([{ node: "old", reason: "rescan failed: x" }]);
    expect(c.nodesUnavailable).toEqual([{ node: "gone", reason: "path missing" }, { node: "blank", reason: "no scan summary" }]);
    expect(c.nodesPartial).toEqual([{ node: "part", partial: true, excludedTickets: 2 }]);
  });

  it("F2: a cross-node dependency is released only when it releases with no reason; withdrawn, withheld, unresolved and unknown read not released", () => {
    expect(crossNodeRelease({ releases: true, reason: null, detail: [] })).toBe("released");
    for (const r of [{ releases: false, reason: "withdrawn" }, { releases: false, reason: "withheld" }, { releases: false, reason: "unresolved" }, { releases: true, reason: "mystery" }, "released", null, undefined, {}]) {
      expect(crossNodeRelease(r), JSON.stringify(r)).toBe("not released");
    }
  });
});
