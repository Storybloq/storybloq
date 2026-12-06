/**
 * T-567 commit 5: overlap and relations (plan 5b, 5d, Q1).
 *
 * A new ruling that shares two or more scope tags with a binding ruling, or
 * whose items already cite one, must say how it relates: supersedes, extends
 * or unrelated. The root board (the recorded orchestrator pointer, nothing
 * else) is read too, and a root that cannot be read wholly refuses unless
 * the caller says unrelated. Accept reads the relation back from the record
 * and refuses only overlap that is new since the proposal was reviewed.
 *
 * Every refusal row snapshots the .story bytes of both boards and asserts
 * nothing changed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * F13: every path the bounded reader and the directory scan touch, while
 * `reads.on` is set. A passthrough: behaviour is unchanged.
 */
const reads = vi.hoisted(() => ({ on: false, paths: [] as string[] }));
vi.mock("../../src/core/bounded-read.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/core/bounded-read.js")>();
  return {
    ...real,
    readBoundedFileDetailed: (path: string, maxBytes?: number) => {
      if (reads.on) reads.paths.push(path);
      return real.readBoundedFileDetailed(path, maxBytes);
    },
  };
});
vi.mock("../../src/core/readdir-safe.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/core/readdir-safe.js")>();
  return {
    ...real,
    readdirSafe: (dir: string) => {
      if (reads.on) reads.paths.push(dir);
      return real.readdirSafe(dir);
    },
  };
});
import { mkdtemp, rm } from "node:fs/promises";
import { mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import {
  handleRulingAccept,
  handleRulingComplete,
  handleRulingCreate,
  handleRulingGet,
  handleRulingPropose,
  handleRulingSupersede,
  handleRulingWithdraw,
} from "../../src/cli/commands/ruling.js";
import { handleCheckpointCreate, handleCheckpointEnable, handleCheckpointResolve } from "../../src/cli/commands/checkpoint.js";
import { handleTicketCreate } from "../../src/cli/commands/ticket.js";
import { loadRulingsSafe } from "../../src/core/ruling-loader.js";
import { loadProject } from "../../src/core/project-loader.js";
import { payloadDigest } from "../../src/core/ruling-lifecycle.js";
import { buildCitationResolutionContext } from "../../src/core/ruling.js";
import { checkGraph, relationChoice } from "../../src/core/ruling-gates.js";
import type { Ruling } from "../../src/models/ruling.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

const WHO = { attribution: "owner-direct", date: "2026-11-12", clientTaskId: "t567-overlap" };
const TEXT = "Keep every log line free of customer ids, always";

async function project(name = "t567"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "t567-overlap-"));
  dirs.push(root);
  await initProject(root, { name });
  return root;
}

/** A node board linked to its own root board through the recorded pointer. */
async function linked(): Promise<{ node: string; orch: string }> {
  const base = await mkdtemp(join(tmpdir(), "t567-fed-"));
  dirs.push(base);
  const orch = join(base, "orchestrator");
  const node = join(base, "node");
  mkdirSync(orch);
  mkdirSync(node);
  await initProject(orch, { name: "orch" });
  await initProject(node, { name: "node" });
  const cfgPath = join(node, ".story", "config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf-8")) as Record<string, unknown>;
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, orchestrator: orch }, null, 2));
  return { node, orch };
}

function bytes(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[p.slice(root.length + 1)] = readFileSync(p, "utf-8");
    }
  };
  walk(join(root, ".story"));
  return out;
}

async function create(root: string, extra: Record<string, unknown> = {}): Promise<string> {
  const out = await handleRulingCreate({ ...WHO, text: TEXT, scopeTags: [], ...extra } as Parameters<typeof handleRulingCreate>[0], "json", root);
  return JSON.parse(out.output).data.id as string;
}

async function propose(root: string, extra: Record<string, unknown> = {}): Promise<string> {
  const out = await handleRulingPropose({ ...WHO, text: TEXT, scopeTags: [], ...extra } as Parameters<typeof handleRulingPropose>[0], "json", root);
  return JSON.parse(out.output).data.id as string;
}

function record(root: string, id: string): Ruling {
  const r = loadRulingsSafe(root).rulings.find((x) => x.id === id);
  if (!r) throw new Error(`no ruling ${id}`);
  return r;
}

function accept(root: string, id: string) {
  return handleRulingAccept(id, { revision: payloadDigest(record(root, id)), attribution: "owner-direct", date: "2026-11-12", clientTaskId: "t567-overlap" }, "json", root);
}

async function ticket(root: string, title = "An item"): Promise<string> {
  const out = await handleTicketCreate({ title, type: "task", phase: null, description: "", blockedBy: [], parentTicket: null }, "json", root);
  return JSON.parse(out.output).data.id as string;
}

function rulingPath(root: string, id: string): string {
  return join(root, ".story", "rulings", `${id}.json`);
}

function rewrite(root: string, id: string, edit: (r: Record<string, unknown>) => Record<string, unknown>): void {
  const p = rulingPath(root, id);
  writeFileSync(p, JSON.stringify(edit(JSON.parse(readFileSync(p, "utf-8")) as Record<string, unknown>), null, 2));
}

/** Malformed JSON under a valid canonical ruling filename on the root board (pen minor 1). */
function breakRoot(orch: string): string {
  mkdirSync(join(orch, ".story", "rulings"), { recursive: true });
  const p = join(orch, ".story", "rulings", "r-aaaaaaaaaaaaaaaa.json");
  writeFileSync(p, "{ broken");
  return p;
}

/** A binding ruling written straight onto a board, as another tool or CLI version would. */
async function seed(root: string, tags: string[]): Promise<string> {
  return create(root, { scopeTags: tags, unrelated: true });
}

describe("T-567 G: overlap on create", () => {
  it("G1: two shared tags and no relation is refused, listing the ruling; one shared tag is accepted", async () => {
    const root = await project();
    const a = await seed(root, ["logs", "privacy"]);
    const before = bytes(root);
    await expect(create(root, { scopeTags: ["logs", "privacy", "ios"] })).rejects.toThrow(new RegExp(`^ruling_overlap_unresolved: .*${a} \\(local\\)`));
    expect(bytes(root)).toEqual(before);
    const b = await create(root, { scopeTags: ["logs", "ios"] });
    expect(record(root, b).unrelatedTo).toBeUndefined();
  });

  it("G1b: a spent or superseded ruling is not a candidate", async () => {
    const root = await project();
    const a = await seed(root, ["logs", "privacy"]);
    await handleRulingComplete(a, { reason: "done", clientTaskId: "t567-overlap" }, "json", root);
    await expect(create(root, { scopeTags: ["logs", "privacy"] })).resolves.toMatch(/^r-/);
  });

  it("G2: an item cited by display id and by canonical id is one item, and its ruling is found once", async () => {
    const root = await project();
    const t = await ticket(root);
    const a = await create(root, { cites: [t], unrelated: true });
    const canonical = (await loadProject(root)).state.resolveTicketRef(t);
    if (canonical.kind !== "found") throw new Error("ticket");
    const before = bytes(root);
    const err = await create(root, { cites: [t, canonical.item.id] }).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/^ruling_overlap_unresolved/);
    expect(err!.message.split(a).length - 1).toBe(1);
    expect(bytes(root)).toEqual(before);
    // Both forms name one item, which gains the citation once.
    const b = await create(root, { cites: [t, canonical.item.id], unrelated: true });
    const after = (await loadProject(root)).state.resolveTicketRef(t);
    if (after.kind !== "found") throw new Error("ticket");
    expect(after.item.citesRulings).toEqual([a, b]);
  });

  it("G3: each relation alone passes; any two together are ambiguous, with no write", async () => {
    const root = await project();
    const a = await seed(root, ["x", "y"]);
    const b = await seed(root, ["p", "q"]);
    const ext = await create(root, { scopeTags: ["x", "y"], extends: [a] });
    expect(record(root, ext).extends).toEqual([a]);
    const unr = await create(root, { scopeTags: ["x", "y"], unrelated: true });
    expect(record(root, unr).unrelatedTo).toEqual([a, ext, ].sort());
    const sup = await create(root, { scopeTags: ["p", "q"], supersedes: b });
    expect(record(root, sup)).toMatchObject({ supersedes: b, proposesToSupersede: b, status: "accepted" });
    const before = bytes(root);
    for (const pair of [{ supersedes: a, extends: [a] }, { supersedes: a, unrelated: true }, { extends: [a], unrelated: true }]) {
      await expect(create(root, { scopeTags: ["x", "y"], ...pair })).rejects.toThrow(/^ruling_relation_ambiguous/);
    }
    expect(bytes(root)).toEqual(before);
  });

  it("G4: supersedes on create refuses a dangling target, a branch and an unreadable ledger, with no write", async () => {
    const root = await project();
    const t = await ticket(root);
    const a = await create(root, { cites: [t], unrelated: true });
    await create(root, { supersedes: a });
    let before = bytes(root);
    await expect(create(root, { supersedes: "r-0000000000000000", cites: [t] })).rejects.toThrow(/^ruling_supersedes_invalid: .*does not exist/);
    await expect(create(root, { supersedes: a, cites: [t] })).rejects.toThrow(/^ruling_supersedes_invalid: .*competing successors/);
    expect(bytes(root)).toEqual(before);
    writeFileSync(rulingPath(root, "r-ffffffffffffffff"), "{ not json");
    before = bytes(root);
    await expect(create(root, { supersedes: a, cites: [t] })).rejects.toThrow(/^ruling_scan_incomplete/);
    expect(bytes(root)).toEqual(before);
  });

  it("G4c: an unreadable local ruling refuses a create with no relation; unrelated records what it saw", async () => {
    const root = await project();
    const a = await seed(root, ["x", "y"]);
    writeFileSync(rulingPath(root, "r-ffffffffffffffff"), "{ not json");
    const before = bytes(root);
    await expect(create(root, { scopeTags: ["x", "y"] })).rejects.toThrow(/^ruling_scan_incomplete: .*r-ffffffffffffffff/);
    expect(bytes(root)).toEqual(before);
    const b = await create(root, { scopeTags: ["x", "y"], unrelated: true });
    expect(record(root, b).unrelatedTo).toEqual([a]);
  });

  it("G4b: the graph check refuses a cycle", async () => {
    const root = await project();
    const a = await seed(root, []);
    const b = await create(root, { supersedes: a });
    const scan = loadRulingsSafe(root);
    const ctx = buildCitationResolutionContext(scan.rulings, scan.unavailableIds, scan.scanCompleteness, scan.hasUnrecoverableEntries);
    // a superseding b would close the loop b -> a -> b.
    expect(() => checkGraph(relationChoice({ supersedes: b }), a, ctx, { kind: "none" }, { branch: true })).toThrow(/^ruling_supersedes_invalid: .*cycles/);
  });

  it("G5: extends is readable from both ends; a missing target is refused", async () => {
    const root = await project();
    const a = await seed(root, []);
    const b = await create(root, { extends: [a] });
    const { state } = await loadProject(root);
    const getA = JSON.parse(handleRulingGet(a, { state, warnings: [], root, handoversDir: join(root, ".story", "handovers"), format: "json" }).output);
    expect(getA.data.extendedBy).toEqual([b]);
    expect(record(root, b).extends).toEqual([a]);
    await expect(create(root, { extends: ["r-0000000000000000"] })).rejects.toThrow(/^ruling_extends_invalid: .*does not exist/);
    const p = await propose(root, {});
    await expect(create(root, { extends: [p] })).rejects.toThrow(/^ruling_extends_invalid: .* is proposed, not an accepted ruling/);
  });

  it("G7: a proposal is never its own candidate at accept", async () => {
    const root = await project();
    const p = await propose(root, { scopeTags: ["x", "y"] });
    expect(record(root, p).reviewedCandidates).toEqual([]);
    await expect(accept(root, p)).resolves.toBeDefined();
  });

  it("G8a: an existing-style proposal (proposesToSupersede only) still proposes and accepts", async () => {
    const root = await project();
    const a = await seed(root, []);
    const p = await propose(root, { proposesToSupersede: a });
    await accept(root, p);
    expect(record(root, p)).toMatchObject({ status: "accepted", supersedes: a });
  });

  it("G8b: proposesToSupersede with extends is ambiguous, with no write", async () => {
    const root = await project();
    const a = await seed(root, []);
    const before = bytes(root);
    await expect(propose(root, { proposesToSupersede: a, extends: [a] })).rejects.toThrow(/^ruling_relation_ambiguous/);
    expect(bytes(root)).toEqual(before);
  });

  it("G8c: the target stays current until the proposal is accepted", async () => {
    const root = await project();
    const a = await seed(root, ["x", "y"]);
    const p = await propose(root, { scopeTags: ["x", "y"], proposesToSupersede: a });
    expect(record(root, p).supersedes).toBeNull();
    expect(record(root, p).reviewedCandidates).toEqual([a]);
    // a is still binding, so a fresh overlapping create still sees it.
    await expect(create(root, { scopeTags: ["x", "y"] })).rejects.toThrow(new RegExp(`ruling_overlap_unresolved: .*${a}`));
  });

  it("G8d: accept re-validates; a target that ended between propose and accept is refused, and so is a quarantined or conflicted one", async () => {
    const root = await project();
    const ended = await seed(root, []);
    const p1 = await propose(root, { proposesToSupersede: ended });
    await handleRulingComplete(ended, { reason: "done", clientTaskId: "t567-overlap" }, "json", root);
    const beforeEnded = bytes(root);
    await expect(accept(root, p1)).rejects.toThrow(/has ended \(spent\)/);
    expect(bytes(root)).toEqual(beforeEnded);

    for (const spoil of [
      (r: Record<string, unknown>) => ({ ...r, text: `${r.text as string} (edited)` }),
      (r: Record<string, unknown>) => ({ ...r, _conflicts: [{ field: "text", ours: "a", theirs: "b" }] }),
    ]) {
      const target = await seed(root, []);
      const p = await propose(root, { proposesToSupersede: target });
      rewrite(root, target, spoil);
      const before = bytes(root);
      await expect(accept(root, p)).rejects.toThrow(/not an accepted ruling|nothing can supersede it/);
      expect(bytes(root)).toEqual(before);
    }
  });

  it("G9: checkpoint resolve with an overlapping ruling is refused, and the checkpoint is unchanged", async () => {
    const root = await project();
    await handleCheckpointEnable("md", root);
    await seed(root, ["release", "ios"]);
    const created = JSON.parse((await handleCheckpointCreate({
      title: "Ship it", owner: "owner", kind: "decision", question: "Should the iOS release ship this week?", phase: "p0", evidenceRefs: [],
    } as never, "json", root)).output);
    const id = created.data.id as string;
    const cp = created.data.expected as { generation: number; revision: number; digest: string };
    const before = bytes(root);
    await expect(handleCheckpointResolve(id, {
      generation: cp.generation, revision: cp.revision, digest: cp.digest, response: "Ship the iOS release this Thursday.",
      rulingAttribution: "owner-direct", rulingScopeTags: ["release", "ios"], clientTaskId: "t567-overlap",
    }, "json", root)).rejects.toThrow(/^ruling_overlap_unresolved/);
    expect(bytes(root)).toEqual(before);
    await expect(handleCheckpointResolve(id, {
      generation: cp.generation, revision: cp.revision, digest: cp.digest, response: "Ship the iOS release this Thursday.",
      rulingAttribution: "owner-direct", rulingScopeTags: ["release", "ios"], clientTaskId: "t567-overlap", unrelated: true,
    }, "json", root)).resolves.toBeDefined();
  });

  it("G9b: the checkpoint's own ticket is the item context: a ruling it cites overlaps", async () => {
    const root = await project();
    await handleCheckpointEnable("md", root);
    const a = await seed(root, []);
    const created = JSON.parse((await handleCheckpointCreate({
      title: "Ship it", owner: "owner", kind: "decision", question: "Should the iOS release ship this week?", phase: "p0", evidenceRefs: [],
    } as never, "json", root)).output);
    const id = created.data.id as string;
    const tp = readdirSync(join(root, ".story", "tickets")).map((f) => join(root, ".story", "tickets", f)).find((p) => readFileSync(p, "utf-8").includes(`"${id}"`))!;
    writeFileSync(tp, JSON.stringify({ ...JSON.parse(readFileSync(tp, "utf-8")), citesRulings: [a] }, null, 2));
    const cp = created.data.expected as { generation: number; revision: number; digest: string };
    const before = bytes(root);
    await expect(handleCheckpointResolve(id, {
      generation: cp.generation, revision: cp.revision, digest: cp.digest, response: "Ship the iOS release this Thursday.",
      rulingAttribution: "owner-direct", clientTaskId: "t567-overlap",
    }, "json", root)).rejects.toThrow(new RegExp(`^ruling_overlap_unresolved: .*${a}`));
    expect(bytes(root)).toEqual(before);
  });
});

describe("T-567 G3a, G3b, G6, H1: the root board", () => {
  it("G3a: a local item citing a root ruling surfaces that ruling as a root candidate", async () => {
    const { node, orch } = await linked();
    const rr = await seed(orch, []);
    const t = await ticket(node);
    const tp = readdirSync(join(node, ".story", "tickets")).map((f) => join(node, ".story", "tickets", f)).find((p) => readFileSync(p, "utf-8").includes(`"${t}"`))!;
    writeFileSync(tp, JSON.stringify({ ...JSON.parse(readFileSync(tp, "utf-8")), citesRulings: [rr] }, null, 2));
    const before = [bytes(node), bytes(orch)];
    await expect(create(node, { cites: [t] })).rejects.toThrow(new RegExp(`${rr} \\(root\\): .*lives on the root board; supersede or extend it there`));
    expect([bytes(node), bytes(orch)]).toEqual(before);
    await expect(create(node, { cites: [t], supersedes: rr })).rejects.toThrow(/^ruling_supersedes_invalid: .*supersedes is local-only/);
    await expect(create(node, { cites: [t], extends: [rr] })).rejects.toThrow(/^ruling_extends_invalid: .*extends is local-only/);
    await expect(propose(node, { proposedFor: [t], proposesToSupersede: rr })).rejects.toThrow(/^ruling_supersedes_invalid: .*supersedes is local-only/);
    expect([bytes(node), bytes(orch)]).toEqual(before);
  });

  it("G3b: the same display id on both boards: only the local item's citations count", async () => {
    const { node, orch } = await linked();
    const rr = await seed(orch, []);
    const rootTicket = await ticket(orch, "Root item");
    await create(orch, { cites: [rootTicket], extends: [rr] });
    const localTicket = await ticket(node, "Local item");
    expect(localTicket).toBe(rootTicket);
    await expect(create(node, { cites: [localTicket] })).resolves.toMatch(/^r-/);
  });

  it("G6: a root candidate by tags is labelled root; a sibling board that is not the root is never read", async () => {
    const { node, orch } = await linked();
    const rr = await seed(orch, ["a", "b"]);
    const sibling = join(orch, "..", "sibling");
    mkdirSync(sibling);
    await initProject(sibling, { name: "sibling" });
    await seed(sibling, ["c", "d"]);
    reads.paths = [];
    reads.on = true;
    try {
      await expect(create(node, { scopeTags: ["a", "b"] })).rejects.toThrow(new RegExp(`${rr} \\(root\\)`));
      await expect(create(node, { scopeTags: ["c", "d"] })).resolves.toMatch(/^r-/);
    } finally {
      reads.on = false;
    }
    // Only the local board and the configured root are read; the sibling, a
    // board one guessed path away, never is, not even to be discarded.
    // The root is read through its resolved path (/private/var on macOS).
    const under = (dir: string) => (p: string) => p.startsWith(join(dir, ".story")) || p.startsWith(join(realpathSync(dir), ".story"));
    expect(reads.paths.filter(under(node))).not.toEqual([]);
    expect(reads.paths.filter(under(orch))).not.toEqual([]);
    expect(reads.paths.filter((p) => !under(node)(p) && !under(orch)(p))).toEqual([]);
  });

  it("H1a: a configured root that cannot be read refuses, with no write", async () => {
    const { node, orch } = await linked();
    rmSync(orch, { recursive: true, force: true });
    const before = bytes(node);
    await expect(create(node, {})).rejects.toThrow(/^ruling_root_scan_incomplete: the root board cannot be read/);
    expect(bytes(node)).toEqual(before);
  });

  it("H1b: a root with malformed JSON under a valid ruling filename refuses, with no write", async () => {
    const { node, orch } = await linked();
    await seed(orch, []);
    breakRoot(orch);
    const before = [bytes(node), bytes(orch)];
    await expect(create(node, {})).rejects.toThrow(/^ruling_root_scan_incomplete: .*unreadable entries/);
    expect([bytes(node), bytes(orch)]).toEqual(before);
  });

  it("H1c: unrelated overrides an unreadable root and records only what it saw", async () => {
    const { node, orch } = await linked();
    const local = await seed(node, ["a", "b"]);
    breakRoot(orch);
    const id = await create(node, { scopeTags: ["a", "b"], unrelated: true });
    expect(record(node, id).unrelatedTo).toEqual([local]);
    rmSync(orch, { recursive: true, force: true });
    const id2 = await create(node, { scopeTags: ["q", "r"], unrelated: true });
    expect(record(node, id2).unrelatedTo).toEqual([]);
  });

  it("F12: supersede --text with an unreadable configured root refuses like create --supersedes, with no write", async () => {
    const { node, orch } = await linked();
    const old = await seed(node, []);
    breakRoot(orch);
    const before = [bytes(node), bytes(orch)];
    await expect(create(node, { supersedes: old })).rejects.toThrow(/^ruling_root_scan_incomplete/);
    await expect(handleRulingSupersede(old, { ...WHO, text: TEXT, scopeTags: [] }, "json", node)).rejects.toThrow(/^ruling_root_scan_incomplete: .*unreadable entries/);
    expect([bytes(node), bytes(orch)]).toEqual(before);
    rmSync(orch, { recursive: true, force: true });
    const gone = bytes(node);
    await expect(handleRulingSupersede(old, { ...WHO, text: TEXT, scopeTags: [] }, "json", node)).rejects.toThrow(/^ruling_root_scan_incomplete: the root board cannot be read/);
    expect(bytes(node)).toEqual(gone);
  });

  it("F12b: supersede --text with a readable root still succeeds, and a root candidate never blocks it", async () => {
    const { node, orch } = await linked();
    await seed(orch, ["a", "b"]);
    const old = await seed(node, []);
    const out = await handleRulingSupersede(old, { ...WHO, text: TEXT, scopeTags: ["a", "b"] }, "json", node);
    expect(record(node, JSON.parse(out.output).data.id as string).supersedes).toBe(old);
  });

  it("H1d: unrelated with supersede --create is ambiguous before anything is read, dangling or not, with no write", async () => {
    const root = await project();
    const a = await seed(root, []);
    const before = bytes(root);
    for (const target of ["r-0000000000000000", a]) {
      await expect(handleRulingSupersede(target, { ...WHO, text: TEXT, unrelated: true }, "json", root)).rejects.toThrow(/^ruling_relation_ambiguous/);
      await expect(handleRulingSupersede(target, { ...WHO, text: TEXT, extends: [a] }, "json", root)).rejects.toThrow(/^ruling_relation_ambiguous/);
    }
    expect(bytes(root)).toEqual(before);
  });

  it("H1e: no root configured is not a refusal", async () => {
    const root = await project();
    await expect(create(root, {})).resolves.toMatch(/^r-/);
  });
});

describe("T-567 H2: accept revalidates from the stored record", () => {
  it("H2a: a question-shaped proposal recorded with asQuestion:false accepts", async () => {
    const root = await project();
    const p = await propose(root, { text: "Why not ship?", asQuestion: false, context: "the owner asked this back as the ruling" });
    await expect(accept(root, p)).resolves.toBeDefined();
  });

  it("H2b: a legacy short proposal with no reviewedCandidates accepts, with no overlap check", async () => {
    const root = await project();
    await seed(root, ["x", "y"]);
    const p = await propose(root, { unrelated: true });
    rewrite(root, p, (r) => {
      const { reviewedCandidates: _rc, unrelatedTo: _u, narrative: _n, ...rest } = r;
      return { ...rest, text: "yes.", scopeTags: ["x", "y"] };
    });
    await expect(accept(root, p)).resolves.toBeDefined();
    expect(record(root, p).status).toBe("accepted");
  });

  it("H2c: an unrelated proposal accepts when its candidates are unchanged", async () => {
    const root = await project();
    const a = await seed(root, ["x", "y"]);
    const p = await propose(root, { scopeTags: ["x", "y"], unrelated: true });
    expect(record(root, p)).toMatchObject({ unrelatedTo: [a], reviewedCandidates: [a] });
    await expect(accept(root, p)).resolves.toBeDefined();
  });

  it("H2d: a candidate added after propose refuses accept with ruling_overlap_changed; withdraw and re-propose succeeds", async () => {
    const root = await project();
    const p = await propose(root, { scopeTags: ["x", "y"] });
    const late = await seed(root, ["x", "y"]);
    const before = bytes(root);
    await expect(accept(root, p)).rejects.toThrow(new RegExp(`^ruling_overlap_changed: ${late} now overlaps ${p}; withdraw ${p} and propose again`));
    expect(bytes(root)).toEqual(before);
    await handleRulingWithdraw(p, { clientTaskId: "t567-overlap" }, "json", root);
    const again = await propose(root, { scopeTags: ["x", "y"], extends: [late] });
    await expect(accept(root, again)).resolves.toBeDefined();
  });

  it("H2e: an extends target that stopped being accepted refuses accept; an ended one does not", async () => {
    const root = await project();
    const ended = await seed(root, []);
    const p1 = await propose(root, { extends: [ended] });
    await handleRulingComplete(ended, { reason: "done", clientTaskId: "t567-overlap" }, "json", root);
    await expect(accept(root, p1)).resolves.toBeDefined();

    for (const spoil of [
      (r: Record<string, unknown>) => { const { acceptance: _a, ...rest } = r; return { ...rest, status: "withdrawn" }; },
      (r: Record<string, unknown>) => ({ ...r, text: `${r.text as string} (edited)` }),
      (r: Record<string, unknown>) => ({ ...r, _conflicts: [{ field: "text", ours: "a", theirs: "b" }] }),
    ]) {
      const target = await seed(root, []);
      const p = await propose(root, { extends: [target] });
      rewrite(root, target, spoil);
      const before = bytes(root);
      await expect(accept(root, p)).rejects.toThrow(/^ruling_extends_invalid: .* is (withdrawn|quarantined|conflicted), not an accepted ruling/);
      expect(bytes(root)).toEqual(before);
    }
  });

  it("minor 2: an unrelated proposal with no candidates persists unrelatedTo: [] and accepts while the root is unreadable", async () => {
    const { node, orch } = await linked();
    breakRoot(orch);
    const p = await propose(node, { scopeTags: ["a", "b"], unrelated: true });
    expect(record(node, p)).toMatchObject({ unrelatedTo: [], reviewedCandidates: [] });
    await expect(accept(node, p)).resolves.toBeDefined();
  });

  it("minor 2: once the root is readable, a root candidate the proposal never saw refuses accept", async () => {
    const { node, orch } = await linked();
    const broken = breakRoot(orch);
    const p = await propose(node, { scopeTags: ["a", "b"], unrelated: true });
    rmSync(broken);
    const rr = await seed(orch, ["a", "b"]);
    expect(existsSync(broken)).toBe(false);
    const before = bytes(node);
    await expect(accept(node, p)).rejects.toThrow(new RegExp(`^ruling_overlap_changed: ${rr}`));
    expect(bytes(node)).toEqual(before);
  });

  it("a gated proposal refuses accept while the root is unreadable, unless it chose unrelated", async () => {
    const { node, orch } = await linked();
    const p = await propose(node, { scopeTags: ["a", "b"] });
    breakRoot(orch);
    await expect(accept(node, p)).rejects.toThrow(/^ruling_root_scan_incomplete/);
  });
});

describe("T-567 R1: --with cannot repoint", () => {
  it("R1: a ruling that already supersedes one cannot be linked to supersede another", async () => {
    const root = await project();
    const a = await seed(root, []);
    const b = await seed(root, []);
    const s = await create(root, { supersedes: a });
    const before = bytes(root);
    await expect(handleRulingSupersede(b, { withId: s, clientTaskId: "t567-overlap" }, "json", root)).rejects.toThrow(
      new RegExp(`^ruling_successor_already_linked: Ruling ${s} already supersedes ${a}`),
    );
    expect(bytes(root)).toEqual(before);
  });
});
