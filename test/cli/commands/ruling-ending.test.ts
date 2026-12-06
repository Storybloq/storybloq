import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  handleRulingList, handleRulingGet, handleRulingCreate, handleRulingPropose, handleRulingWithdraw,
  handleRulingSupersede, handleRulingComplete, handleRulingExpire,
} from "../../../src/cli/commands/ruling.js";
import { loadRulingsSafe } from "../../../src/core/ruling-loader.js";
import { validateProject } from "../../../src/core/validation.js";
import { todayUtc } from "../../../src/core/ruling-lifecycle.js";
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
    // F7: the date-expired row says how to record it; the recorded one does not.
    expect(md).toContain(`Record it with \`storybloq ruling expire ${b.expired} --reason ...\`.`);
    expect(md).not.toContain(`storybloq ruling expire ${b.spent} --reason`);
  });
});

/** A accepted, then B superseding A, then B's own claim made unverifiable. */
async function claimedOver(how: "quarantined" | "conflicted"): Promise<{ root: string; a: string; b: string }> {
  const root = await newProject();
  const a = await create(root, "Freeze the public API surface until the migration has shipped", "a");
  const sup = await handleRulingSupersede(a, { ...BASE, text: "Freeze the public API surface until the second migration wave ships", scopeTags: ["a"] }, "json", root);
  const b = JSON.parse(sup.output).data.id as string;
  if (how === "quarantined") await patch(root, b, { text: "Freeze the public API surface, edited after its acceptance was recorded" });
  else await patch(root, b, { _conflicts: [{ field: "text", ours: "x", theirs: "y" }] });
  return { root, a, b };
}

describe("T-567 F1 (round 1): `current` needs a verified chain", () => {
  it("an unreadable ruling file empties `current` and warns, rather than trusting lifecycles", async () => {
    const b = await board();
    await writeFile(join(b.root, ".story", "rulings", "r-zzzzzzzzzzzzzzzz.json"), "{ not json");
    const out = handleRulingList({ status: "current" }, await ctxFor(b.root));
    expect((JSON.parse(out.output).data as unknown[]).length).toBe(0);
    expect(out.warnings?.join("\n")).toMatch(/cannot be verified/);
  });

  for (const how of ["quarantined", "conflicted"] as const) {
    it(`an unverifiable (${how}) successor claim keeps its target out of \`current\``, async () => {
      const c = await claimedOver(how);
      expect(loadRulingsSafe(c.root).lifecycleById.get(c.a)).toBe("accepted");
      const out = handleRulingList({ status: "current" }, await ctxFor(c.root));
      expect((JSON.parse(out.output).data as { id: string }[]).map((r) => r.id)).toEqual([]);
      expect(out.warnings?.join("\n")).toContain(c.a);
    });
  }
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

  it("X3: reads leave every ruling file byte-identical, a 1.15 record with no status included", async () => {
    const b = await board();
    const legacy = await create(b.root, "Every log line names the subsystem that wrote it, in brackets", "d");
    const file = join(b.root, ".story", "rulings", `${legacy}.json`);
    const { status: _s, acceptance: _a, ...rest } = JSON.parse(await readFile(file, "utf-8"));
    await writeFile(file, JSON.stringify(rest, null, 2) + "\n");
    const before = await bytes(b.root);
    handleRulingList({ status: "all" }, await ctxFor(b.root));
    handleRulingList({}, await ctxFor(b.root, "md"));
    handleRulingGet(b.expired, await ctxFor(b.root));
    handleRulingGet(b.spent, await ctxFor(b.root, "md"));
    handleRulingGet(legacy, await ctxFor(b.root));
    expect(await bytes(b.root)).toEqual(before);
  });
});

const TASK = "test-session-1";

async function propose(root: string, text: string): Promise<string> {
  const r = await handleRulingPropose({ ...BASE, text, scopeTags: ["p"] }, "json", root);
  return JSON.parse(r.output).data.id as string;
}

async function rulingFile(root: string, id: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(root, ".story", "rulings", `${id}.json`), "utf-8"));
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(CliValidationError); return (e as Error).message; }
  throw new Error("expected a refusal");
}

describe("T-567 L2: complete and expire write an ending", () => {
  it("complete appends a spent ending recorded by the caller, dated today, and the record stays accepted", async () => {
    const root = await newProject();
    const id = await create(root, "Freeze the public API surface until the migration has shipped", "a");
    const out = JSON.parse((await handleRulingComplete(id, { reason: "the migration shipped", clientTaskId: TASK }, "json", root)).output).data;
    expect(out.ending).toMatchObject({ kind: "spent", reason: "the migration shipped", date: todayUtc(), recordedBy: { id: TASK } });
    const { lifecycleById } = loadRulingsSafe(root);
    expect(lifecycleById.get(id)).toBe("accepted");
    expect(await listIds(root, { status: "spent" })).toEqual([id]);
    expect(await listIds(root, { status: "current" })).toEqual([]);
  });

  it("expire takes a past --date and refuses a future one, a malformed one, and --date on complete", async () => {
    const root = await newProject();
    const id = await create(root, "Hold every dependency upgrade until the release branch is cut", "a");
    expect(await refusal(handleRulingExpire(id, { reason: "x", date: "2999-01-01", clientTaskId: TASK }, "json", root))).toMatch(/in the future/);
    expect(await refusal(handleRulingExpire(id, { reason: "x", date: "next week", clientTaskId: TASK }, "json", root))).toMatch(/calendar date/);
    expect(await refusal(handleRulingComplete(id, { reason: "x", date: "2026-10-01", clientTaskId: TASK } as never, "json", root))).toMatch(/--date is for ruling expire only/);
    expect(await refusal(handleRulingExpire(id, { reason: "  ", clientTaskId: TASK }, "json", root))).toMatch(/needs --reason/);
    // An ending dated before the acceptance is refused by the evidence check.
    expect(await refusal(handleRulingExpire(id, { reason: "x", date: "2026-01-01", clientTaskId: TASK }, "json", root))).toMatch(/before it was accepted/);
    expect(await rulingFile(root, id)).not.toHaveProperty("ending");
    const out = JSON.parse((await handleRulingExpire(id, { reason: "the branch was cut", date: "2026-10-01", clientTaskId: TASK }, "json", root)).output).data;
    expect(out.ending).toMatchObject({ kind: "expired", date: "2026-10-01" });
  });

  it("refused on proposed, withdrawn, quarantined, conflicted, superseded and already-ended records, each with no write", async () => {
    const root = await newProject();
    const proposed = await propose(root, "Run the slow suite only on the release branch, never on every push");
    const withdrawn = await propose(root, "Ship the dark theme behind a flag for one release before enabling it");
    await handleRulingWithdraw(withdrawn, { clientTaskId: TASK }, "json", root);
    const quarantined = await create(root, "Every migration ships with a rollback script checked into the repo", "q");
    await patch(root, quarantined, { text: "Every migration ships with a rollback script, edited after acceptance" });
    const conflicted = await create(root, "Every exported function carries a doc comment naming its contract", "c");
    await patch(root, conflicted, { _conflicts: [{ field: "text", ours: "a", theirs: "b" }] });
    const old = await create(root, "Logs go to stderr and never to stdout in every command we ship", "s");
    await handleRulingSupersede(old, { text: "Logs go to stderr; machine output alone goes to stdout in every command", attribution: "owner-direct", date: "2026-09-22", scopeTags: ["s"], clientTaskId: TASK, context: "Where do logs go?" }, "json", root);
    const ended = await create(root, "Freeze the public API surface until the migration has shipped", "e");
    await handleRulingComplete(ended, { reason: "shipped", clientTaskId: TASK }, "json", root);

    const before = await bytes(root);
    const cases: [string, RegExp][] = [
      [proposed, /ruling_not_endable: .* is proposed; only an accepted ruling can end\. Withdraw a proposal instead/],
      [withdrawn, /ruling_not_endable: .* is withdrawn/],
      [quarantined, /ruling_not_endable: .* is quarantined/],
      [conflicted, /ruling_not_endable: .* is conflicted/],
      [old, /ruling_already_superseded/],
      [ended, new RegExp(`ruling_already_ended: .*\\(spent on ${todayUtc()}\\)`)],
    ];
    for (const [id, re] of cases) {
      expect(await refusal(handleRulingComplete(id, { reason: "r", clientTaskId: TASK }, "json", root)), id).toMatch(re);
      expect(await refusal(handleRulingExpire(id, { reason: "r", clientTaskId: TASK }, "json", root)), id).toMatch(re);
    }
    expect(await bytes(root)).toEqual(before);
  });

  it("refused while the ruling ledger is unverifiable, since a successor could be hiding", async () => {
    const root = await newProject();
    const id = await create(root, "Freeze the public API surface until the migration has shipped", "a");
    await writeFile(join(root, ".story", "rulings", "r-zzzzzzzzzzzzzzzz.json"), "{ not json");
    expect(await refusal(handleRulingComplete(id, { reason: "r", clientTaskId: TASK }, "json", root))).toMatch(/unverifiable/);
    expect(await rulingFile(root, id)).not.toHaveProperty("ending");
  });

  it("L2b: expire over a passed expiresOn records the stored evidence; the view source becomes recorded", async () => {
    const root = await newProject();
    const id = await create(root, "Hold every dependency upgrade until the release branch is cut", "a");
    await patch(root, id, { expiresOn: "2026-10-01" });
    const before = JSON.parse(handleRulingGet(id, await ctxFor(root)).output).data;
    expect(before.endingView.source).toBe("date");
    await handleRulingExpire(id, { reason: "the branch was cut", date: "2026-10-02", clientTaskId: TASK }, "json", root);
    const after = JSON.parse(handleRulingGet(id, await ctxFor(root)).output).data;
    expect(after.endingView).toMatchObject({ source: "recorded", kind: "expired", reason: "the branch was cut", date: "2026-10-02" });
    expect(after.expiresOn).toBe("2026-10-01");
  });
});

describe("T-567 F5 (round 1): a superseded ruling's ending asserts no order", () => {
  it("superseded first, expiresOn later: the derived expiry reads as ending information, not as ended-before", async () => {
    const root = await newProject();
    const old = await create(root, "Hold every dependency upgrade until the release branch is cut", "a");
    await handleRulingSupersede(old, { ...BASE, text: "Hold every dependency upgrade until the second release branch is cut", scopeTags: ["a"] }, "json", root);
    // The expiry date falls after the supersession (which happened today, on a
    // ruling dated 2026-09-21), and has since passed.
    await patch(root, old, { expiresOn: "2026-09-30" });
    const get = handleRulingGet(old, await ctxFor(root, "md")).output;
    const list = handleRulingList({ status: "all" }, await ctxFor(root, "md")).output;
    for (const md of [get, list]) {
      expect(md).toContain("Ending information: expired by expiresOn 2026-09-30.");
      expect(md).not.toContain("Ended before it was superseded");
    }
  });
});

describe("T-567 F8 (round 1): an ending write refuses an unverifiable successor claim", () => {
  for (const how of ["quarantined", "conflicted"] as const) {
    it(`a ${how} claim over the target: both verbs refuse with no write`, async () => {
      const c = await claimedOver(how);
      const before = await bytes(c.root);
      for (const end of [handleRulingComplete, handleRulingExpire]) {
        expect(await refusal(end(c.a, { reason: "r", clientTaskId: TASK }, "json", c.root))).toMatch(/unverifiable successor/);
      }
      expect(await bytes(c.root)).toEqual(before);
    });
  }

  it("an expiresOn-only head still records its ending", async () => {
    const root = await newProject();
    const id = await create(root, "Hold every dependency upgrade until the release branch is cut", "a");
    await patch(root, id, { expiresOn: "2026-10-01" });
    await handleRulingExpire(id, { reason: "the branch was cut", date: "2026-10-02", clientTaskId: TASK }, "json", root);
    expect((await rulingFile(root, id)).ending).toMatchObject({ kind: "expired" });
  });
});

describe("T-567 E1/E2: an ending survives a later supersede", () => {
  for (const verb of ["complete", "expire"] as const) {
    it(`${verb === "complete" ? "E1" : "E2"}: ${verb} then supersede keeps the evidence, resolves to the successor, and validates clean`, async () => {
      const root = await newProject();
      const old = await create(root, "Freeze the public API surface until the migration has shipped", "a");
      const end = verb === "complete" ? handleRulingComplete : handleRulingExpire;
      await end(old, { reason: "the migration shipped", clientTaskId: TASK }, "json", root);
      const ending = (await rulingFile(root, old)).ending;
      const sup = JSON.parse((await handleRulingSupersede(old, { text: "Freeze the public API surface again for the second migration wave", attribution: "owner-direct", date: todayUtc(), scopeTags: ["a"], clientTaskId: TASK, context: "Do we freeze again?" }, "json", root)).output).data;
      expect((await rulingFile(root, old)).ending).toEqual(ending);
      const { lifecycleById } = loadRulingsSafe(root);
      expect(lifecycleById.get(old)).toBe("superseded");
      expect(lifecycleById.get(sup.id)).toBe("accepted");
      const md = handleRulingGet(old, await ctxFor(root, "md")).output;
      expect(md).toContain("Ending information: ");
      expect(md).not.toContain("Ended before it was superseded");
      const ctx = await ctxFor(root);
      const rl = loadRulingsSafe(root);
      const findings = validateProject(ctx.state, undefined, { rulings: rl.rulings, unavailableRulingIds: rl.unavailableIds, rulingScanCompleteness: rl.scanCompleteness }).findings;
      expect(findings.filter((f) => f.code === "ruling_ending_invalid")).toEqual([]);
    });
  }
});
