/**
 * T-567 commit 6: ruling_current (F3), rows C1 to C4.
 *
 * C1 heads only: a superseded ruling sits behind its head, spent and expired
 * rulings are absent. C2 newest first. C3 root heads are labelled root. C4
 * every diagnostic, local and root: an incomplete scan, an uncertain
 * successor, a branch, a cycle (the walk ends), a cross-board claim, root not
 * configured and root unreadable. None of them is listed as current.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import {
  handleRulingComplete,
  handleRulingCreate,
  handleRulingCurrent,
  handleRulingExpire,
  handleRulingSupersede,
} from "../../src/cli/commands/ruling.js";
import { loadProject } from "../../src/core/project-loader.js";
import { formatRulingCurrentMd, supersedesChain, type RulingCurrent } from "../../src/core/ruling-current.js";
import { extendedByFor } from "../../src/core/ruling.js";
import { loadRulingsSafe } from "../../src/core/ruling-loader.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

const WHO = { attribution: "owner-direct", date: "2026-11-12", clientTaskId: "t567-current" };
const TEXT = "Keep every log line free of customer ids, always";

async function project(name = "t567c"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "t567-current-"));
  dirs.push(root);
  await initProject(root, { name });
  return root;
}

async function linked(): Promise<{ node: string; orch: string }> {
  const base = await mkdtemp(join(tmpdir(), "t567-cfed-"));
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

async function create(root: string, tags: string[], extra: Record<string, unknown> = {}): Promise<string> {
  const out = await handleRulingCreate({ ...WHO, text: TEXT, scopeTags: tags, unrelated: true, ...extra } as Parameters<typeof handleRulingCreate>[0], "json", root);
  return JSON.parse(out.output).data.id as string;
}

async function supersede(root: string, old: string, tags: string[], extra: Record<string, unknown> = {}): Promise<string> {
  const out = await handleRulingSupersede(old, { ...WHO, text: TEXT, scopeTags: tags, ...extra }, "json", root);
  return JSON.parse(out.output).data.id as string;
}

function rulingPath(root: string, id: string): string {
  return join(root, ".story", "rulings", `${id}.json`);
}

function rewrite(root: string, id: string, edit: (r: Record<string, unknown>) => Record<string, unknown>): void {
  const p = rulingPath(root, id);
  writeFileSync(p, JSON.stringify(edit(JSON.parse(readFileSync(p, "utf-8")) as Record<string, unknown>), null, 2));
}

/** A 1.15-shaped record: no status, no acceptance, so its supersedes edge can be hand-set. */
function legacy(root: string, id: string, supersedes: string | null): void {
  rewrite(root, id, (r) => {
    const { status: _s, acceptance: _a, proposesToSupersede: _p, ...rest } = r;
    return { ...rest, supersedes };
  });
}

function breakFile(root: string): void {
  mkdirSync(join(root, ".story", "rulings"), { recursive: true });
  writeFileSync(join(root, ".story", "rulings", "r-aaaaaaaaaaaaaaaa.json"), "{ broken");
}

async function current(root: string, scope?: string): Promise<RulingCurrent> {
  const loaded = await loadProject(root);
  const out = handleRulingCurrent(scope, { state: loaded.state, warnings: [], root, handoversDir: join(root, ".story", "handovers"), format: "json" });
  return JSON.parse(out.output).data as RulingCurrent;
}

function headIds(r: RulingCurrent): string[] {
  return [...new Set(r.groups.flatMap((g) => g.heads.map((h) => h.id)))].sort();
}

function kinds(r: RulingCurrent): string[] {
  return r.diagnostics.map((d) => `${d.kind}:${d.origin}`).sort();
}

describe("T-567 C1 to C3: heads", () => {
  it("C1: a superseded ruling sits behind its head; spent and expired rulings are absent", async () => {
    const root = await project();
    const a = await create(root, ["logs"]);
    const b = await supersede(root, a, ["logs"]);
    const spent = await create(root, ["logs"]);
    const expired = await create(root, ["logs"]);
    await handleRulingComplete(spent, { reason: "done", clientTaskId: "t567-current" }, "json", root);
    await handleRulingExpire(expired, { reason: "lapsed", clientTaskId: "t567-current" }, "json", root);
    const r = await current(root);
    expect(headIds(r)).toEqual([b]);
    const head = r.groups.find((g) => g.tag === "logs")!.heads[0]!;
    expect(head.chain).toEqual([a, b]);
    expect(head.origin).toBe("local");
    expect(kinds(r)).toEqual(["root-not-configured:root"]);
  });

  it("C1b: extends links show from both ends; untagged heads group last; --scope keeps one tag", async () => {
    const root = await project();
    const base = await create(root, ["logs", "privacy"]);
    const add = await create(root, ["logs"], { extends: [base], unrelated: undefined });
    const bare = await create(root, []);
    const r = await current(root);
    expect(r.groups.map((g) => g.tag)).toEqual(["logs", "privacy", "(untagged)"]);
    const logs = r.groups[0]!.heads;
    expect(logs.find((h) => h.id === base)!.extendedBy).toEqual([add]);
    expect(logs.find((h) => h.id === add)!.extends).toEqual([base]);
    expect(r.groups[2]!.heads.map((h) => h.id)).toEqual([bare]);
    const scoped = await current(root, "privacy");
    expect(scoped.scope).toBe("privacy");
    expect(scoped.groups.map((g) => g.tag)).toEqual(["privacy"]);
    expect(headIds(scoped)).toEqual([base]);
  });

  it("C2: newest first, by date then createdAt", async () => {
    const root = await project();
    const older = await create(root, ["logs"], { date: "2026-11-01" });
    const newer = await create(root, ["logs"], { date: "2026-11-10" });
    const sameDayA = await create(root, ["logs"], { date: "2026-11-05" });
    const sameDayB = await create(root, ["logs"], { date: "2026-11-05" });
    // The later createdAt goes to the higher id, so an id tie-break alone
    // (lower id first) would order the pair the other way round.
    const [sameDayFirst, sameDaySecond] = [sameDayA, sameDayB].sort() as [string, string];
    rewrite(root, sameDayFirst, (r) => ({ ...r, createdAt: "2026-11-05T01:00:00.000Z" }));
    rewrite(root, sameDaySecond, (r) => ({ ...r, createdAt: "2026-11-05T02:00:00.000Z" }));
    legacy(root, sameDayFirst, null);
    legacy(root, sameDaySecond, null);
    const r = await current(root);
    expect(r.groups[0]!.heads.map((h) => h.id)).toEqual([newer, sameDaySecond, sameDayFirst, older]);
  });

  it("C3: root heads are labelled root beside the local ones", async () => {
    const { node, orch } = await linked();
    const rr = await create(orch, ["logs"]);
    const local = await create(node, ["logs"]);
    const r = await current(node);
    expect(r.root).toBe("board");
    const heads = r.groups[0]!.heads;
    expect(heads.map((h) => [h.id, h.origin]).sort()).toEqual([[local, "local"], [rr, "root"]].sort());
    expect(kinds(r)).toEqual([]);
  });
});

describe("T-567 C4: diagnostics, never a current head", () => {
  it("incomplete scan, local: nothing is listed and the unreadable file is named", async () => {
    const root = await project();
    await create(root, ["logs"]);
    breakFile(root);
    const r = await current(root);
    expect(headIds(r)).toEqual([]);
    const d = r.diagnostics.find((x) => x.kind === "incomplete-scan")!;
    expect(d.origin).toBe("local");
    expect(d.ids).toEqual(["r-aaaaaaaaaaaaaaaa"]);
  });

  it("incomplete scan, local, with a readable root: the root's rulings are held back too", async () => {
    const { node, orch } = await linked();
    await create(orch, ["logs"]);
    breakFile(node);
    const r = await current(node);
    expect(headIds(r)).toEqual([]);
    expect(kinds(r)).toEqual(["incomplete-scan:local"]);
  });

  it("incomplete scan, root: neither board's rulings are listed", async () => {
    const { node, orch } = await linked();
    await create(orch, ["logs"]);
    await create(node, ["logs"]);
    breakFile(orch);
    const r = await current(node);
    expect(headIds(r)).toEqual([]);
    expect(kinds(r)).toEqual(["incomplete-scan:root"]);
  });

  it("uncertain successor, local and root: the target and its successor are held back", async () => {
    for (const where of ["local", "root"] as const) {
      const { node, orch } = await linked();
      const board = where === "local" ? node : orch;
      const a = await create(board, ["logs"]);
      const b = await supersede(board, a, ["logs"]);
      rewrite(board, b, (r) => ({ ...r, text: `${TEXT}, edited after acceptance` }));
      const r = await current(node);
      expect(headIds(r)).not.toContain(a);
      expect(headIds(r)).not.toContain(b);
      const d = r.diagnostics.find((x) => x.kind === "uncertain-successor")!;
      expect(d.origin).toBe(where);
      expect(d.ids).toEqual([a, b].sort());
    }
  });

  it("branch, local and root: neither successor is listed", async () => {
    for (const where of ["local", "root"] as const) {
      const { node, orch } = await linked();
      const board = where === "local" ? node : orch;
      const a = await create(board, ["logs"]);
      const b = await supersede(board, a, ["logs"]);
      const c = await supersede(board, a, ["logs"], { branch: true });
      const other = await create(board, ["other"]);
      const r = await current(node);
      expect(headIds(r)).toEqual([other]);
      const d = r.diagnostics.find((x) => x.kind === "branch")!;
      expect(d.origin).toBe(where);
      expect(d.ids).toEqual([a, b, c].sort());
    }
  });

  it("cycle, local and root: the walk ends and nothing on the loop is listed", async () => {
    for (const where of ["local", "root"] as const) {
      const { node, orch } = await linked();
      const board = where === "local" ? node : orch;
      const x = await create(board, ["logs"]);
      const y = await create(board, ["logs"]);
      legacy(board, x, y);
      legacy(board, y, x);
      const r = await current(node);
      expect(headIds(r)).toEqual([]);
      const d = r.diagnostics.find((k) => k.kind === "cycle")!;
      expect(d.origin).toBe(where);
      expect(d.ids).toEqual([x, y].sort());
    }
  });

  it("cross-board, both directions: the target, the claimant and its successor are held back; an unrelated ruling stays", async () => {
    // Local claim on a root ruling: rr <- l <- l2 (l and l2 on the node).
    {
      const { node, orch } = await linked();
      const rr = await create(orch, ["logs"]);
      const l = await create(node, ["logs"]);
      const l2 = await create(node, ["logs"]);
      const u = await create(node, ["logs"]);
      legacy(node, l, rr);
      legacy(node, l2, l);
      const r = await current(node);
      expect(headIds(r)).toEqual([u]);
      const ds = r.diagnostics.filter((k) => k.kind === "cross-board");
      expect(ds.map((d) => `${d.origin}:${d.ids.join(",")}`).sort()).toEqual([`local:${l}`, `root:${rr}`]);
    }
    // Root claim on a local ruling: ln <- r1 <- r2 (r1 and r2 on the root).
    {
      const { node, orch } = await linked();
      const ln = await create(node, ["logs"]);
      const r1 = await create(orch, ["logs"]);
      const r2 = await create(orch, ["logs"]);
      const u = await create(node, ["logs"]);
      legacy(orch, r1, ln);
      legacy(orch, r2, r1);
      const r = await current(node);
      expect(headIds(r)).toEqual([u]);
      const ds = r.diagnostics.filter((k) => k.kind === "cross-board");
      expect(ds.map((d) => `${d.origin}:${d.ids.join(",")}`).sort()).toEqual([`local:${ln}`, `root:${r1}`]);
    }
    // An uncertain local claim on a root ruling: a claimant edited after
    // acceptance still holds back its successor.
    {
      const { node, orch } = await linked();
      const rr = await create(orch, ["logs"]);
      const l = await create(node, ["logs"]);
      const l2 = await create(node, ["logs"]);
      const u = await create(node, ["logs"]);
      rewrite(node, l, (r) => ({ ...r, supersedes: rr }));
      legacy(node, l2, l);
      const r = await current(node);
      expect(headIds(r)).toEqual([u]);
      expect(r.diagnostics.some((d) => d.kind === "cross-board" && d.origin === "local" && d.ids.includes(l))).toBe(true);
    }
  });

  it("root not configured is a diagnostic beside the heads; root unreadable lists nothing", async () => {
    const plain = await project();
    const a = await create(plain, ["logs"]);
    const r1 = await current(plain);
    expect(headIds(r1)).toEqual([a]);
    expect(r1.root).toBe("none");
    expect(kinds(r1)).toEqual(["root-not-configured:root"]);

    const { node, orch } = await linked();
    await create(node, ["logs"]);
    rmSync(orch, { recursive: true, force: true });
    const r2 = await current(node);
    expect(r2.root).toBe("unreadable");
    expect(headIds(r2)).toEqual([]);
    expect(kinds(r2)).toEqual(["root-unreadable:root"]);
  });

  it("the Markdown view lists heads by tag and diagnostics apart", async () => {
    const root = await project();
    const a = await create(root, ["logs"]);
    const loaded = await loadProject(root);
    const out = handleRulingCurrent(undefined, { state: loaded.state, warnings: [], root, handoversDir: join(root, ".story", "handovers"), format: "md" });
    expect(out.output).toContain("## logs");
    expect(out.output).toContain(`- ${a} (local, 2026-11-12)`);
    expect(out.output).toMatch(/## Diagnostics\n- root-not-configured \(root\)/);
  });
});

describe("T-567 Codex minors on ruling current (m1, m2)", () => {
  it("m1: a head whose scope tags repeat a tag is filed once in that group, in JSON and Markdown", async () => {
    const root = await project();
    const id = await create(root, ["logs"]);
    rewrite(root, id, (r) => ({ ...r, scopeTags: ["logs", "logs"] }));
    const r = await current(root);
    const logs = r.groups.find((g) => g.tag === "logs");
    expect(logs?.heads.map((h) => h.id)).toEqual([id]);
    const md = formatRulingCurrentMd(r);
    expect(md.split(id).length - 1).toBe(1);
  });

  it("m2: on a shared chain, chains and extendedBy are exactly what a full scan gives", async () => {
    const root = await project();
    const a = await create(root, ["logs"]);
    const b = await supersede(root, a, ["logs"]);
    const c = await supersede(root, b, ["logs"]);
    const d = await create(root, ["audit"]);
    const x = await create(root, ["logs"], { extends: [c, d], unrelated: undefined });
    const y = await create(root, ["logs"], { extends: [c], unrelated: undefined });
    const r = await current(root);
    const heads = new Map(r.groups.flatMap((g) => g.heads).map((h) => [h.id, h]));
    expect(heads.get(c)?.chain).toEqual([a, b, c]);
    expect(heads.get(c)?.extendedBy).toEqual([x, y].sort());
    expect(heads.get(d)?.extendedBy).toEqual([x]);
    expect(heads.get(x)?.extendedBy).toEqual([]);
    // Equal to the per-head full scan the index replaced.
    const all = loadRulingsSafe(root).rulings;
    for (const h of heads.values()) expect(h.extendedBy).toEqual(extendedByFor(all, h.id));
  });
});

describe("T-567 N3: the chain walk", () => {
  it("returns the chain oldest first, and stops at a supersedes loop instead of spinning", () => {
    const r = (id: string, supersedes: string | null) => [id, { id, supersedes }] as const;
    const line = new Map([r("a", null), r("b", "a"), r("c", "b")]) as never;
    expect(supersedesChain({ rulingsById: line }, "c")).toEqual(["a", "b", "c"]);
    const loop = new Map([r("x", "z"), r("y", "x"), r("z", "y")]) as never;
    expect(supersedesChain({ rulingsById: loop }, "z")).toEqual(["x", "y", "z"]);
  });
});
