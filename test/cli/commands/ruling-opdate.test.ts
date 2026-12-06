/**
 * T-567 round-1 F2 to F4: one operation date per handler.
 *
 * The helper rows (L1c) hand endingOf a date, so they pass even while a
 * handler samples the clock twice. These rows drive the HANDLERS with a clock
 * that crosses UTC midnight after its first reading: the first todayUtc()
 * call returns the expiry day itself (the ruling still binds), every later
 * call returns the next day (it has expired). A handler that captures one
 * date gives one consistent answer; a handler that samples again mixes them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const clock = vi.hoisted(() => ({ calls: 0, first: "2026-10-01", later: "2026-10-02" }));

vi.mock("../../../src/core/ruling-lifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/core/ruling-lifecycle.js")>();
  return {
    ...actual,
    todayUtc: (now?: Date): string => {
      if (now !== undefined) return actual.todayUtc(now);
      clock.calls += 1;
      return clock.calls === 1 ? clock.first : clock.later;
    },
  };
});

const { handleRulingCreate, handleRulingGet, handleRulingList } = await import("../../../src/cli/commands/ruling.js");
const { handleExport } = await import("../../../src/cli/commands/export.js");
const { handleTicketCreate } = await import("../../../src/cli/commands/ticket.js");
const { initProject } = await import("../../../src/core/init.js");
const { loadProject } = await import("../../../src/core/project-loader.js");
type CommandContext = import("../../../src/cli/types.js").CommandContext;

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
beforeEach(() => { clock.calls = 0; });

async function ctxFor(root: string, format: "md" | "json"): Promise<CommandContext> {
  const { state, warnings } = await loadProject(root);
  return { state, warnings, root, handoversDir: join(root, ".story", "handovers"), format };
}

/** A phase-p0 ticket citing one accepted ruling whose expiresOn is the clock's first day. */
async function board(): Promise<{ root: string; id: string }> {
  const root = await mkdtemp(join(tmpdir(), "ruling-opdate-"));
  dirs.push(root);
  await initProject(root, { name: "test" });
  await handleTicketCreate({ title: "Cites the freeze", type: "task", phase: "p0", description: "", blockedBy: [], parentTicket: null }, "md", root);
  const created = await handleRulingCreate({
    text: "Hold every dependency upgrade until the release branch is cut",
    attribution: "owner-direct", date: "2026-09-21", scopeTags: ["deps"], cites: ["T-001"],
    clientTaskId: "opdate-test", context: "When may dependency upgrades land?",
  }, "json", root);
  const id = JSON.parse(created.output).data.id as string;
  const file = join(root, ".story", "rulings", `${id}.json`);
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf-8")), expiresOn: clock.first }, null, 2) + "\n");
  return { root, id };
}

describe("T-567 F4: handlers read one date across UTC midnight", () => {
  it("list: a status filter combined with the superseded boolean agree on the ending", async () => {
    const { root, id } = await board();
    const ctx = await ctxFor(root, "json");
    clock.calls = 0;
    const out = handleRulingList({ status: "current", superseded: false }, ctx);
    // On the first reading the expiry day has not passed: the ruling binds,
    // so both filters keep it.
    const rows = JSON.parse(out.output).data as { id: string; displayState?: string; endingView?: unknown }[];
    expect(rows.map((r) => r.id)).toEqual([id]);
    // And the row it lists shows the same reading: still accepted, no ending.
    expect(rows[0]!.displayState).toBe("accepted");
    expect(rows[0]!.endingView ?? null).toBeNull();
  });

  it("get: the citation state and the ending read the same date", async () => {
    const { root, id } = await board();
    const ctx = await ctxFor(root, "json");
    clock.calls = 0;
    const data = JSON.parse(handleRulingGet(id, ctx).output).data as Record<string, unknown>;
    const chain = data.chainStatus as { status: string };
    // On the first reading the ruling still binds: the chain resolves and no
    // ending is shown. A second reading would report one without the other.
    expect(chain.status).toBe("resolved");
    expect(data.endingView ?? null).toBeNull();
    expect(data.displayState).toBe("accepted");
  });

  it("phase export: the citation diagnostics and the rendered endings agree", async () => {
    const { root, id } = await board();
    const ctx = await ctxFor(root, "md");
    clock.calls = 0;
    const md = handleExport(ctx, "phase", "p0").output;
    const renderedEnded = md.includes(`### ${id} [expired]`);
    const diagnosedEnded = md.includes(`cites ${id}: ruling ${id} expired by expiresOn`);
    expect(renderedEnded).toBe(diagnosedEnded);
    // And it is the first reading that counts: the ruling still binds.
    expect(md).toContain(`### ${id} [accepted]`);
  });
});
