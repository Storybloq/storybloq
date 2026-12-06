/**
 * T-567 commit 3: a citation whose chain ends at an ended ruling.
 *
 * The walk passes through ended ancestors; only the terminal head decides. An
 * ended head resolves as `ended`, never `resolved`, so no surface renders it
 * as current. The decisions projection maps it to the existing `indeterminate`
 * kind with reason `ended-ruling` and no target, ids or lifecycle, so a shipped
 * Mac decoder reads it (G1); the ruling itself keeps lifecycle `accepted`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { computeDecisionsProjection, type ProjectionDeps } from "../../src/core/decisions-projection.js";
import { loadRulingsSafe } from "../../src/core/ruling-loader.js";
import {
  buildCitationResolutionContext, citationWarningText, renderCitation, resolveCitation, type CitationResolution, type UpwardBoard,
} from "../../src/core/ruling.js";
import { checkCapabilities } from "../../src/core/capability.js";
import { glossaryCatalog } from "../../src/core/glossary.js";
import { capabilityCatalog } from "../../src/cli/commands/capability.js";
import type { Ruling } from "../../src/models/ruling.js";
import { FIXED_HEAD, SYN, buildSyntheticLedger } from "../../scripts/projection-fixtures.js";
import { SWIFT_RESOLUTION_KINDS, SWIFT_RULING_LIFECYCLES } from "./fixtures/swift-enums.js";

vi.setConfig({ testTimeout: 30_000 });

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

const BY = { client: "claude", id: "aaa3eb21" };
const SPENT = { kind: "spent", reason: "the migration shipped", date: "2026-09-20", recordedBy: BY, createdAt: "2026-09-20T09:00:00.000Z" };
const NOW = "2026-09-24";

function ledger(): string {
  const root = mkdtempSync(join(tmpdir(), "ended-citation-"));
  roots.push(root);
  buildSyntheticLedger(root, { pointer: true, unreadable: false });
  return root;
}

function patchRuling(root: string, id: string, fields: Record<string, unknown>): void {
  const file = join(root, ".story", "rulings", `${id}.json`);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf-8")), ...fields }, null, 2) + "\n");
}

const legacyRuling = (id: string, text: string, supersedes: string | null = null, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, text, attribution: "owner-direct", recordedBy: { client: "claude", id: "t" },
  date: "2026-09-10", scopeTags: [], supersedes, createdAt: "2026-09-10T10:00:00.000Z", ...extra,
});

function orchestrator(currentExtra: Record<string, unknown> = {}): UpwardBoard {
  const rulings = [
    legacyRuling(SYN.orchOld, "An orchestrator ruling since replaced"),
    legacyRuling(SYN.orchCurrent, "The orchestrator's current ruling", SYN.orchOld, currentExtra),
  ] as unknown as Ruling[];
  // Built with a far-future operation date: the local board's date must win.
  return { kind: "board", root: "/orchestrator", ctx: buildCitationResolutionContext(rulings, new Set(), "complete", false, "2099-01-01") };
}

function ctxFor(root: string, upward?: UpwardBoard) {
  const scan = loadRulingsSafe(root);
  const local = buildCitationResolutionContext(scan.rulings, scan.unavailableIds, scan.scanCompleteness, scan.hasUnrecoverableEntries, NOW);
  return upward ? { ...local, upward } : local;
}

type Resolution = { kind: string; message: string; board?: string; target?: string; ids?: string[]; lifecycle?: string; reasons?: string[]; reason?: string };
type Projection = {
  rulings: { id: string; lifecycle: string; ending?: Record<string, unknown> }[];
  citations: { citedId: string; resolution: Resolution }[];
};

async function projectionOf(root: string, upward: UpwardBoard = orchestrator()): Promise<Projection> {
  const deps: ProjectionDeps = {
    now: () => new Date(`${NOW}T12:00:00.000Z`),
    cliVersion: "test",
    headCommit: async () => FIXED_HEAD,
    check: (entries, state, options) => checkCapabilities(root, entries, state, { ...options, skipFreshness: true }),
    upwardBoard: () => upward,
  };
  return (await computeDecisionsProjection(root, { capabilities: capabilityCatalog, glossary: glossaryCatalog }, "structural", deps)).projection as unknown as Projection;
}

const resOf = (p: Projection, id: string): Resolution => p.citations.find((c) => c.citedId === id)!.resolution;

function assertSwiftReadable(p: Projection): void {
  for (const c of p.citations) expect(SWIFT_RESOLUTION_KINDS as readonly string[], c.citedId).toContain(c.resolution.kind);
  for (const r of p.rulings) expect(SWIFT_RULING_LIFECYCLES as readonly string[], r.id).toContain(r.lifecycle);
}

function expectEndedProjection(r: Resolution, board?: "orchestrator"): void {
  expect(r).toMatchObject({ kind: "indeterminate", reason: "ended-ruling" });
  expect(r.target).toBeUndefined();
  expect(r.ids).toBeUndefined();
  expect(r.lifecycle).toBeUndefined();
  expect(r.board).toBe(board);
}

describe("T-567 F2: resolveCitation on ended chains", () => {
  it("F2a: a direct citation of an ended ruling is ended, never resolved", () => {
    const root = ledger();
    patchRuling(root, SYN.current, { ending: SPENT });
    const res = resolveCitation(SYN.current, ctxFor(root));
    expect(res).toMatchObject({ status: "ended", citedId: SYN.current, chain: [SYN.current], ending: { source: "recorded", kind: "spent" } });
    expect((res as Extract<CitationResolution, { status: "ended" }>).head.id).toBe(SYN.current);
    expect(citationWarningText(res)).toBe(`ruling ${SYN.current} is spent (the migration shipped, 2026-09-20) and no longer binds`);
    expect(renderCitation(res)).toMatchObject({ status: "ended", warning: citationWarningText(res) });
    expect(renderCitation(res).current).toBeUndefined();
  });

  it("F2b: an ancestor whose head is ended is ended, reached from the cited id", () => {
    const root = ledger();
    patchRuling(root, SYN.staleNew, { ending: SPENT });
    const res = resolveCitation(SYN.staleOld, ctxFor(root));
    expect(res).toMatchObject({ status: "ended", citedId: SYN.staleOld, chain: [SYN.staleOld, SYN.staleNew] });
    expect(citationWarningText(res)).toBe(`ruling ${SYN.staleNew} is spent (the migration shipped, 2026-09-20) and no longer binds (reached from ${SYN.staleOld})`);
  });

  it("F2c: an ended ancestor with a live successor stays resolved and stale", () => {
    const root = ledger();
    patchRuling(root, SYN.staleOld, { ending: SPENT });
    const res = resolveCitation(SYN.staleOld, ctxFor(root));
    expect(res).toMatchObject({ status: "resolved", stale: true, current: { id: SYN.staleNew } });
  });

  it("X1: an expiresOn-only head is ended with source date, no recorder or reason", () => {
    const root = ledger();
    patchRuling(root, SYN.current, { expiresOn: "2026-09-01" });
    const res = resolveCitation(SYN.current, ctxFor(root));
    expect(res).toMatchObject({ status: "ended", ending: { source: "date", kind: "expired", expiresOn: "2026-09-01" } });
    expect((res as Extract<CitationResolution, { status: "ended" }>).ending).not.toHaveProperty("reason");
    expect(citationWarningText(res)).toBe(`ruling ${SYN.current} expired by expiresOn 2026-09-01 and no longer binds`);
  });

  it("X1: expiresOn on the operation date still binds", () => {
    const root = ledger();
    patchRuling(root, SYN.current, { expiresOn: NOW });
    expect(resolveCitation(SYN.current, ctxFor(root)).status).toBe("resolved");
  });

  it("the root board's head is judged on the local operation date, and keeps its board", () => {
    const root = ledger();
    const upward = orchestrator({ expiresOn: "2026-10-01" });
    // The orchestrator context was built for 2099; the local date (NOW) decides.
    expect(resolveCitation(SYN.orchCurrent, ctxFor(root, upward)).status).toBe("resolved");
    const ended = resolveCitation(SYN.orchCurrent, ctxFor(root, orchestrator({ ending: SPENT })));
    expect(ended).toMatchObject({ status: "ended", board: "orchestrator" });
  });

  it("an ended root head still meets the cross-board supersession check", () => {
    const root = ledger();
    // A hand-edited local ruling claiming to supersede a root-board ruling.
    const localId = "r-7777777777777777";
    writeFileSync(join(root, ".story", "rulings", `${localId}.json`), JSON.stringify(legacyRuling(localId, "A local claim over the root's ruling", SYN.orchOld), null, 2) + "\n");
    const res = resolveCitation(SYN.orchOld, ctxFor(root, orchestrator({ ending: SPENT })));
    expect(res).toMatchObject({ status: "indeterminate", reason: "cross-board-supersession" });
  });
});

describe("T-567 P0-P3, X2: the projection stays inside the Swift enums", () => {
  it("P0: the pinned Swift enums equal DecisionsProjection.swift", (ctx) => {
    const swift = resolve(__dirname, "../../../ClaudeStoryModels/Sources/ClaudeStoryModels/DecisionsProjection.swift");
    if (!existsSync(swift)) { ctx.skip("DecisionsProjection.swift is absent (no Swift tree in this checkout)"); return; }
    const src = readFileSync(swift, "utf-8");
    const cases = (name: string): string[] => {
      const body = new RegExp(`enum ${name}: String[^{]*\\{([^}]*)\\}`).exec(src)![1]!;
      return [...body.matchAll(/case\s+(\w+)(?:\s*=\s*"([^"]+)")?/g)].map((m) => m[2] ?? m[1]!);
    };
    expect(cases("RulingLifecycle")).toEqual([...SWIFT_RULING_LIFECYCLES]);
    expect(cases("ResolutionKind")).toEqual([...SWIFT_RESOLUTION_KINDS]);
  });

  it("P1: a direct ended citation projects as indeterminate/ended-ruling; the ruling stays accepted with its ending", async () => {
    const root = ledger();
    patchRuling(root, SYN.current, { ending: SPENT });
    const p = await projectionOf(root);
    assertSwiftReadable(p);
    expectEndedProjection(resOf(p, SYN.current));
    const r = p.rulings.find((x) => x.id === SYN.current)!;
    expect(r.lifecycle).toBe("accepted");
    expect(r.ending).toMatchObject({ source: "recorded", kind: "spent" });
  });

  it("P2: an ancestral ended citation and a root-board ended citation", async () => {
    const root = ledger();
    patchRuling(root, SYN.staleNew, { ending: SPENT });
    const p = await projectionOf(root, orchestrator({ ending: SPENT }));
    assertSwiftReadable(p);
    expectEndedProjection(resOf(p, SYN.staleOld));
    expectEndedProjection(resOf(p, SYN.orchCurrent), "orchestrator");
    // The orchestrator's older ruling walks to the ended head too.
    expectEndedProjection(resOf(p, SYN.orchOld), "orchestrator");
  });

  it("P3, X2: a date-derived ending projects as lifecycle accepted, ending source date, kind indeterminate", async () => {
    const root = ledger();
    patchRuling(root, SYN.current, { expiresOn: "2026-09-01" });
    const p = await projectionOf(root);
    assertSwiftReadable(p);
    expectEndedProjection(resOf(p, SYN.current));
    const r = p.rulings.find((x) => x.id === SYN.current)!;
    expect(r).toMatchObject({ lifecycle: "accepted", ending: { source: "date", kind: "expired", expiresOn: "2026-09-01" } });
    expect(resOf(p, SYN.current).message).toBe(`ruling ${SYN.current} expired by expiresOn 2026-09-01 and no longer binds`);
  });
});
