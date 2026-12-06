/**
 * T-567 commit 3 on the CLI surfaces: the `superseded` list filter, validate's
 * citation finding, and the cited-rulings render, each against an ended head.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  handleRulingList, handleRulingCreate, handleRulingSupersede, handleRulingComplete,
} from "../../../src/cli/commands/ruling.js";
import { initProject } from "../../../src/core/init.js";
import { handleTicketCreate } from "../../../src/cli/commands/ticket.js";
import { loadProject } from "../../../src/core/project-loader.js";
import { loadRulingsSafe } from "../../../src/core/ruling-loader.js";
import { buildCitationResolutionContext, resolveCitation } from "../../../src/core/ruling.js";
import { validateProject } from "../../../src/core/validation.js";
import { formatCitedRulingsSectionBounded } from "../../../src/core/output-formatter.js";
import type { CommandContext } from "../../../src/cli/types.js";

const tmpDirs: string[] = [];
afterEach(async () => { for (const d of tmpDirs) await rm(d, { recursive: true, force: true }); tmpDirs.length = 0; });

const TASK = "test-session-1";
const BASE = { attribution: "owner-direct", date: "2026-09-21", clientTaskId: TASK, context: "How long does the API freeze last?" };

async function newProject(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ruling-ended-cli-"));
  tmpDirs.push(dir);
  await initProject(dir, { name: "test" });
  return dir;
}

async function ctxFor(root: string): Promise<CommandContext> {
  const { state } = await loadProject(root);
  return { state, warnings: [], root, handoversDir: join(root, ".story", "handovers"), format: "json" };
}

async function create(root: string, text: string): Promise<string> {
  return JSON.parse((await handleRulingCreate({ ...BASE, text, scopeTags: ["api"] }, "json", root)).output).data.id as string;
}

/** old -> head (ended), plus an unrelated live ruling. */
async function chain(): Promise<{ root: string; old: string; head: string; live: string }> {
  const root = await newProject();
  const old = await create(root, "Freeze the public API surface until the first migration has shipped");
  const head = JSON.parse((await handleRulingSupersede(old, { ...BASE, text: "Freeze the public API surface until the second migration wave has shipped", scopeTags: ["api"] }, "json", root)).output).data.id as string;
  await handleRulingComplete(head, { reason: "the second wave shipped", clientTaskId: TASK }, "json", root);
  const live = await create(root, "Every background job carries the request id of the call that enqueued it");
  return { root, old, head, live };
}

async function cite(root: string, ids: string[]): Promise<void> {
  await handleTicketCreate(
    { title: "Cites rulings", type: "task", phase: "p0", description: "", blockedBy: [], parentTicket: null },
    "md",
    root,
  );
  const file = join(root, ".story", "tickets", "T-001.json");
  const ticket = JSON.parse(await readFile(file, "utf-8"));
  await writeFile(file, JSON.stringify({ ...ticket, citesRulings: ids }, null, 2) + "\n");
}

async function listIds(root: string, superseded: boolean): Promise<string[]> {
  const out = handleRulingList({ superseded, status: "all" }, await ctxFor(root));
  return (JSON.parse(out.output).data as { id: string }[]).map((r) => r.id).sort();
}

describe("T-567 F2: the superseded filter against an ended head", () => {
  it("a ruling whose chain reaches a later, ended head is superseded; the ended head is never current", async () => {
    const c = await chain();
    expect(await listIds(c.root, true)).toEqual([c.old]);
    expect(await listIds(c.root, false)).toEqual([c.live]);
  });
});

describe("T-567 F2: validate and render", () => {
  it("an item citing an ended chain gets ended_ruling_citation, not a superseded or current reading", async () => {
    const c = await chain();
    await cite(c.root, [c.old, c.live]);
    const ctx = await ctxFor(c.root);
    const rl = loadRulingsSafe(c.root);
    expect(ctx.state.tickets.map((t) => t.id)).toEqual(["T-001"]);
    const findings = validateProject(ctx.state, undefined, {
      rulings: rl.rulings, unavailableRulingIds: rl.unavailableIds, rulingScanCompleteness: rl.scanCompleteness, citingEntityLoadComplete: true,
    }).findings;
    expect(findings.some((f) => f.code === "ruling_reachability_unknown")).toBe(false);
    const ended = findings.filter((f) => f.code === "ended_ruling_citation");
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ level: "warning", entity: "T-001" });
    expect(ended[0]!.message).toContain(`ruling ${c.head} is spent (the second wave shipped`);
    expect(ended[0]!.message).toContain(`(reached from ${c.old})`);
    expect(findings.some((f) => f.code === "superseded_ruling_citation")).toBe(false);
    // The ended head is reached by a citation, but is not current, so it is not "uncited" either.
    expect(findings.some((f) => f.code === "unreachable_ruling" && f.entity === c.head)).toBe(false);
  });

  it("the cited-rulings block shows the ended warning and never the head's text", async () => {
    const c = await chain();
    const rl = loadRulingsSafe(c.root);
    const ctx = buildCitationResolutionContext(rl.rulings, rl.unavailableIds, rl.scanCompleteness, rl.hasUnrecoverableEntries);
    const block = formatCitedRulingsSectionBounded([resolveCitation(c.old, ctx)], 10_000).text;
    expect(block).toContain("no longer binds");
    expect(block).not.toContain("second migration wave");
    const headFile = JSON.parse(await readFile(join(c.root, ".story", "rulings", `${c.head}.json`), "utf-8"));
    expect(headFile.status).toBe("accepted");
  });
});
