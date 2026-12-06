/**
 * T-567 commit 7, F16: the dry run reads a ruling's context and alternatives
 * from narrative, where every gated write records them. A short ruling with a
 * recorded context and an option-shaped ruling with recorded alternatives are
 * not counted as refusals; the same two rulings with their narrative removed
 * (a 1.15 record) are.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { handleRulingCreate } from "../../src/cli/commands/ruling.js";
import { rulingDryRun } from "../../scripts/t567-ruling-dryrun.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

const WHO = { attribution: "owner-direct", date: "2026-11-12", clientTaskId: "t567-dryrun", unrelated: true };
const SHORT = "Yes.";
const OPTION = "Go with option B for the cache layer, that is final";

async function board(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "t567-dryrun-"));
  dirs.push(root);
  await initProject(root, { name: "t567dry" });
  return root;
}

async function create(root: string, text: string, tags: string[], extra: Record<string, unknown>): Promise<string> {
  const out = await handleRulingCreate({ ...WHO, text, scopeTags: tags, ...extra } as Parameters<typeof handleRulingCreate>[0], "json", root);
  return (JSON.parse(out.output).data as { id: string }).id;
}

async function dropNarrative(root: string, id: string): Promise<void> {
  const p = join(root, ".story", "rulings", `${id}.json`);
  const r = JSON.parse(await readFile(p, "utf-8")) as Record<string, unknown>;
  delete r.narrative;
  await writeFile(p, JSON.stringify(r, null, 2) + "\n");
}

describe("T-567 F16: the dry run reads narrative context and alternatives", () => {
  it("a recorded context or alternatives is not counted; the same rulings without narrative are", async () => {
    const root = await board();
    await create(root, SHORT, ["ship"], { context: "Do we ship the release on Friday?" });
    await create(root, OPTION, ["cache"], { alternatives: "Option A: Redis. Option B: an in-process LRU." });
    const clean = (await rulingDryRun(root, "2026-11-12")).presentDayPotentialConflicts;
    expect(clean).toMatchObject({ rulings: 2, binding: 2, context_required: 0, option_text_required: 0, question_shaped: 0 });

    // A 1.15 record carries no narrative: the same two texts are counted.
    const a = await create(root, SHORT, ["deploy"], { context: "Do we deploy on Monday?" });
    const b = await create(root, OPTION, ["queue"], { alternatives: "Option A: SQS. Option B: a local queue." });
    await dropNarrative(root, a);
    await dropNarrative(root, b);
    const counted = (await rulingDryRun(root, "2026-11-12")).presentDayPotentialConflicts;
    expect(counted).toMatchObject({ rulings: 4, binding: 4, context_required: 1, option_text_required: 1, question_shaped: 0 });
  });
});

describe("T-567 N1: the dry run refuses a pending transaction and writes nothing", () => {
  it("a board with .story/.txn.json is refused before anything is read, and every byte stays, the journal included", async () => {
    const root = await board();
    await create(root, "Keep every log line free of customer ids, always", ["logs"], { context: "What may a log line carry?" });
    const target = join(root, ".story", "notes", "N-900.json");
    const temp = `${target}.999999.tmp`;
    await writeFile(temp, "{}\n");
    await writeFile(join(root, ".story", ".txn.json"), JSON.stringify({ entries: [{ op: "write", target, tempPath: temp }], commitStarted: true }));
    const before = await treeBytes(join(root, ".story"));
    const refused = await rulingDryRun(root, "2026-11-12").then(() => null, (e: unknown) => (e as Error).message);
    expect(refused).toMatch(/pending transaction journal present/);
    // The report is meant to be shareable: the refusal never carries the supplied path.
    expect(refused).not.toContain(root);
    expect(await treeBytes(join(root, ".story"))).toEqual(before);
  });
});

async function treeBytes(dir: string): Promise<Record<string, string>> {
  const { readdir, stat } = await import("node:fs/promises");
  const out: Record<string, string> = {};
  const walk = async (d: string): Promise<void> => {
    for (const name of (await readdir(d)).sort()) {
      const p = join(d, name);
      if ((await stat(p)).isDirectory()) await walk(p);
      else out[p.slice(dir.length)] = await readFile(p, "utf-8");
    }
  };
  await walk(dir);
  return out;
}

describe("T-567 N2: only currently binding rulings are judged", () => {
  it("a superseded predecessor with short text and the successor's tags adds no binding count and no conflict", async () => {
    const root = await board();
    const old = await create(root, SHORT, ["logs", "privacy"], { context: "May a log line carry a customer id?" });
    const { handleRulingSupersede } = await import("../../src/cli/commands/ruling.js");
    await handleRulingSupersede(old, { ...WHO, unrelated: undefined, text: "Keep every log and trace line free of customer ids", scopeTags: ["logs", "privacy"], context: "What may a log or trace line carry?" } as never, "json", root);
    // Without its narrative the predecessor reads as a short, answer-shaped ruling.
    await dropNarrative(root, old);
    const out = (await rulingDryRun(root, "2026-11-12")).presentDayPotentialConflicts;
    expect(out.binding).toBe(1);
    expect(out.context_required).toBe(0);
    expect(out.overlap).toBe(0);
  });
});
