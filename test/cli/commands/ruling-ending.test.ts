import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRulingList, handleRulingGet, handleRulingCreate } from "../../../src/cli/commands/ruling.js";
import { initProject } from "../../../src/core/init.js";
import { loadProject } from "../../../src/core/project-loader.js";
import { CliValidationError } from "../../../src/cli/helpers.js";
import type { CommandContext } from "../../../src/cli/types.js";

/**
 * T-567 commit 1, the read surfaces: `ruling list` filters and `ruling get`
 * on a real project. Fixtures are created through the handler and then given
 * their T-567 fields by hand, which is also the proof that those fields sit
 * outside the acceptance digest (the record stays accepted).
 */
const tmpDirs: string[] = [];
afterEach(async () => {
  for (const d of tmpDirs) await rm(d, { recursive: true, force: true });
  tmpDirs.length = 0;
});

const BY = { client: "claude", id: "aaa3eb21" };
const BASE = {
  attribution: "owner-direct",
  date: "2026-09-21",
  clientTaskId: "test-session-1",
  context: "How should background jobs carry request ids?",
};

async function newProject(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ruling-ending-cli-"));
  tmpDirs.push(dir);
  await initProject(dir, { name: "test" });
  return dir;
}

async function ctxFor(root: string, format: "json" | "md" = "json"): Promise<CommandContext> {
  const { state } = await loadProject(root);
  return { state, warnings: [], root, handoversDir: join(root, ".story", "handovers"), format };
}

async function create(root: string, text: string, tag: string): Promise<string> {
  const r = await handleRulingCreate({ ...BASE, text, scopeTags: [tag] }, "json", root);
  return JSON.parse(r.output).data.id as string;
}

async function patch(root: string, id: string, fields: Record<string, unknown>): Promise<void> {
  const file = join(root, ".story", "rulings", `${id}.json`);
  const raw = JSON.parse(await readFile(file, "utf-8"));
  await writeFile(file, JSON.stringify({ ...raw, ...fields }, null, 2) + "\n");
}

async function listIds(root: string, filters: { status?: string; superseded?: boolean } = {}): Promise<string[]> {
  const out = handleRulingList(filters, await ctxFor(root));
  return (JSON.parse(out.output).data as { id: string }[]).map((r) => r.id).sort();
}

async function bytes(root: string): Promise<Map<string, string>> {
  const dir = join(root, ".story", "rulings");
  const m = new Map<string, string>();
  for (const n of (await readdir(dir)).sort()) m.set(n, await readFile(join(dir, n), "utf-8"));
  return m;
}

/** Three accepted rulings: live, spent (recorded) and expired (by date). */
async function board(): Promise<{ root: string; live: string; spent: string; expired: string }> {
  const root = await newProject();
  const live = await create(root, "Every background job carries the request id of its caller", "a");
  const spent = await create(root, "Freeze the public API surface until the migration has shipped", "b");
  const expired = await create(root, "Hold every dependency upgrade until the release branch is cut", "c");
  await patch(root, spent, { ending: { kind: "spent", reason: "the migration shipped", date: "2026-10-01", recordedBy: BY, createdAt: "2026-10-01T09:00:00.000Z" } });
  await patch(root, expired, { expiresOn: "2026-01-01" });
  return { root, live, spent, expired };
}

describe("T-567 F6: list filters", () => {
  it("F6b: the unfiltered list hides spent and expired rulings", async () => {
    const b = await board();
    expect(await listIds(b.root)).toEqual([b.live]);
  });

  it("F6b: an explicit spent, expired or all shows them", async () => {
    const b = await board();
    expect(await listIds(b.root, { status: "spent" })).toEqual([b.spent]);
    expect(await listIds(b.root, { status: "expired" })).toEqual([b.expired]);
    expect(await listIds(b.root, { status: "all" })).toEqual([b.live, b.spent, b.expired].sort());
  });

  it("F6a: accepted keeps its T-522 meaning and still includes ended rulings; current excludes them", async () => {
    const b = await board();
    expect(await listIds(b.root, { status: "accepted" })).toEqual([b.live, b.spent, b.expired].sort());
    expect(await listIds(b.root, { status: "current" })).toEqual([b.live]);
    expect(await listIds(b.root, { status: "proposed" })).toEqual([]);
  });

  it("F6a: an unknown filter is refused, naming the vocabulary", async () => {
    const b = await board();
    await expect(async () => handleRulingList({ status: "ended" }, await ctxFor(b.root))).rejects.toThrow(CliValidationError);
  });

  it("L1: JSON rows carry the display state and the ending view; lifecycle is unchanged", async () => {
    const b = await board();
    const rows = JSON.parse(handleRulingList({ status: "all" }, await ctxFor(b.root)).output).data as Record<string, unknown>[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(b.expired)).toMatchObject({ lifecycle: "accepted", displayState: "expired", endingView: { source: "date", kind: "expired", expiresOn: "2026-01-01" } });
    expect(byId.get(b.spent)).toMatchObject({ lifecycle: "accepted", displayState: "spent", endingView: { source: "recorded", kind: "spent" } });
    expect(byId.get(b.live)).toMatchObject({ lifecycle: "accepted", displayState: "accepted" });
    expect(byId.get(b.live)).not.toHaveProperty("endingView");
  });

  it("L1: the Markdown list names the ending and the record command for a date expiry", async () => {
    const b = await board();
    const md = handleRulingList({ status: "all" }, await ctxFor(b.root, "md")).output;
    expect(md).toContain(`### ${b.expired} [expired]`);
    expect(md).toContain("ENDED: expired by expiresOn 2026-01-01. It no longer binds.");
    expect(md).toContain(`### ${b.spent} [spent]`);
  });
});

describe("T-567: ruling get", () => {
  it("shows the derived expiry with no invented recorder, and the extendedBy back-link", async () => {
    const b = await board();
    await patch(b.root, b.live, { extends: [b.spent] });
    const expired = JSON.parse(handleRulingGet(b.expired, await ctxFor(b.root)).output).data;
    expect(expired).toMatchObject({ lifecycle: "accepted", displayState: "expired", endingView: { source: "date", kind: "expired", expiresOn: "2026-01-01" } });
    expect(expired.endingView).not.toHaveProperty("reason");
    const spent = JSON.parse(handleRulingGet(b.spent, await ctxFor(b.root)).output).data;
    expect(spent.extendedBy).toEqual([b.live]);
    const md = handleRulingGet(b.expired, await ctxFor(b.root, "md")).output;
    expect(md).toContain(`# Ruling ${b.expired} [expired]`);
    expect(md).toContain(`storybloq ruling expire ${b.expired} --reason`);
  });

  it("X3: reads leave every ruling file byte-identical", async () => {
    const b = await board();
    const before = await bytes(b.root);
    handleRulingList({ status: "all" }, await ctxFor(b.root));
    handleRulingList({}, await ctxFor(b.root, "md"));
    handleRulingGet(b.expired, await ctxFor(b.root));
    handleRulingGet(b.spent, await ctxFor(b.root, "md"));
    expect(await bytes(b.root)).toEqual(before);
  });
});
