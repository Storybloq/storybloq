import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handleConflictsShow, handleResolve } from "../../../src/cli/commands/conflicts.js";
import { handleTicketUpdate } from "../../../src/cli/commands/ticket.js";
import { threeWayMerge } from "../../../src/core/merge-driver.js";
import { resolutionEntryId } from "../../../src/core/append-only-merge.js";
import { canonicalJson } from "../../../src/core/canonical-json.js";
import { receipt } from "../../core/receipt-fixture.js";
import { withConflictResolutionLock, writeTicketUnlocked } from "../../../src/core/project-loader.js";
import { APPEND_ONLY_UNION_AUTHORITY } from "../../../src/core/receipt-resolve.js";

/**
 * T-576: a CLI older than the append-only rule (1.16.0, the newest published)
 * merges receipts, landings and receiptResolutions as plain fields: it keeps
 * the base value and records base, ours and theirs whole in one `field`
 * conflict. `resolve --field <field> --keep both` settles it with the union
 * this build's own driver would have produced; a one-sided choice is refused.
 */

type Json = Record<string, unknown>;

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "append-field-resolve-"));
  made.push(dir);
  for (const sub of ["tickets", "issues", "notes", "lessons", "handovers"]) mkdirSync(join(dir, ".story", sub), { recursive: true });
  writeFileSync(join(dir, ".story", "config.json"), JSON.stringify({
    version: 2, project: "test", type: "npm", language: "ts",
    features: { tickets: true, issues: true, handovers: true, roadmap: true, reviews: true },
  }, null, 2) + "\n");
  writeFileSync(join(dir, ".story", "roadmap.json"), JSON.stringify({
    title: "test", date: "2026-01-01", phases: [{ id: "p1", label: "P1", name: "Alpha", description: "First." }], blockers: [],
  }, null, 2) + "\n");
  return dir;
}

const T: Json = {
  id: "T-001", title: "Ticket", description: "", type: "task", status: "open", phase: "p1", order: 10,
  createdDate: "2026-01-01", completedDate: null, blockedBy: [], parentTicket: null,
};
const PATH = (dir: string) => join(dir, ".story", "tickets", "T-001.json");
const readTicket = (dir: string): Json => JSON.parse(readFileSync(PATH(dir), "utf-8")) as Json;

/** What 1.16.0's merge driver writes: the base value, and one field conflict holding the three versions whole. */
function oldDriverTicket(dir: string, field: string, base: unknown[], ours: unknown[], theirs: unknown[]): string {
  const text = JSON.stringify({ ...T, [field]: base, _conflicts: [{ fieldPath: `/${field}`, field, kind: "field", base, ours, theirs }] }, null, 2) + "\n";
  writeFileSync(PATH(dir), text);
  return text;
}

const landing = (n: string, landedAt: string) => ({
  sha: n.repeat(40), remote: "origin", remoteUrl: "https://example.test/r.git", branch: "main", priorTip: "0".repeat(40), landedAt,
  steps: [{ step: "preflight", outcome: "passed" }],
});
const resolution = (conflictId: string) => {
  const entry: Json = { kind: "receipt", field: "receipts", conflictId, keep: "both", bodies: { base: [], ours: [], theirs: [] }, by: "t", at: "2026-01-01T00:00:00.000Z" };
  return { id: resolutionEntryId(entry), ...entry };
};

const SAMPLES: Record<string, { base: unknown[]; ours: unknown[]; theirs: unknown[] }> = {
  receipts: {
    base: [receipt({ id: "rc-1111111111111111" })],
    ours: [receipt({ id: "rc-1111111111111111" }), receipt({ id: "rc-aaaaaaaaaaaaaaaa" })],
    theirs: [receipt({ id: "rc-1111111111111111" }), receipt({ id: "rc-bbbbbbbbbbbbbbbb" })],
  },
  landings: {
    base: [landing("1", "2026-11-09T12:00:00.000Z")],
    ours: [landing("1", "2026-11-09T12:00:00.000Z"), landing("a", "2026-11-11T12:00:00.000Z")],
    theirs: [landing("1", "2026-11-09T12:00:00.000Z"), landing("b", "2026-11-12T12:00:00.000Z")],
  },
  receiptResolutions: {
    base: [resolution("rc-1111111111111111")],
    ours: [resolution("rc-1111111111111111"), resolution("rc-aaaaaaaaaaaaaaaa")],
    theirs: [resolution("rc-1111111111111111"), resolution("rc-bbbbbbbbbbbbbbbb")],
  },
};

const driverUnion = (field: string, s: { base: unknown[]; ours: unknown[]; theirs: unknown[] }) =>
  threeWayMerge({ ...T, [field]: s.base }, { ...T, [field]: s.ours }, { ...T, [field]: s.theirs }, "ticket");

describe("resolve --field <append-only field> --keep both", () => {
  for (const [field, s] of Object.entries(SAMPLES)) {
    it(`F1 ${field}: the union equals this build's driver, nothing is lost, the conflict goes and the ticket is writable`, async () => {
      const dir = makeProject();
      oldDriverTicket(dir, field, s.base, s.ours, s.theirs);
      const r = await handleResolve("T-001", dir, { field, keep: "both", format: "json" });
      expect(r.exitCode ?? 0, r.output).toBe(0);
      const t = readTicket(dir);
      const want = driverUnion(field, s);
      expect(want.clean).toBe(true);
      expect(t[field]).toEqual(want.merged[field]);
      const kept = new Set((t[field] as unknown[]).map((e) => canonicalJson(e)));
      for (const e of [...s.base, ...s.ours, ...s.theirs]) expect(kept.has(canonicalJson(e))).toBe(true);
      expect(t._conflicts).toBeUndefined();
      const upd = await handleTicketUpdate("T-001", { title: "Writable again" }, "json", dir);
      expect(upd.exitCode ?? 0, upd.output).toBe(0);
      expect(readTicket(dir).title).toBe("Writable again");
      expect(readTicket(dir)[field]).toEqual(want.merged[field]);
    });
  }

  it("F2: a union that finds one receipt id with two bodies records the receipt conflict exactly as the driver does", async () => {
    const dir = makeProject();
    const A = receipt({ id: "rc-aaaaaaaaaaaaaaaa" });
    const A2 = receipt({ id: "rc-aaaaaaaaaaaaaaaa", result: "fail", data: { passed: 1, failed: 1 } });
    const s = { base: [], ours: [A], theirs: [A2] };
    oldDriverTicket(dir, "receipts", s.base, s.ours, s.theirs);
    await handleResolve("T-001", dir, { field: "receipts", keep: "both" });
    const t = readTicket(dir);
    const want = driverUnion("receipts", s);
    expect(t.receipts).toEqual(want.merged.receipts);
    expect(t._conflicts).toEqual(want.merged._conflicts);
    expect((t._conflicts as Json[]).map((c) => c.kind)).toEqual(["receipt"]);
  });

  for (const keep of ["ours", "theirs"] as const) {
    it(`F3: --keep ${keep} is refused, naming what it would drop, and nothing is written`, async () => {
      const dir = makeProject();
      const s = SAMPLES.landings!;
      const before = oldDriverTicket(dir, "landings", s.base, s.ours, s.theirs);
      await expect(handleResolve("T-001", dir, { field: "landings", keep })).rejects.toThrow(
        `Cannot keep ${keep} on landings: landings is append-only, and keeping one side would drop 1 element(s) only ${keep === "ours" ? "theirs" : "ours"} holds. Use --keep both, which keeps every element of base, ours and theirs. Nothing was written.`,
      );
      expect(readFileSync(PATH(dir), "utf-8")).toBe(before);
    });
  }

  it("F4: a side that is not an array, or an element that cannot be compared, refuses with nothing written", async () => {
    const dir = makeProject();
    const s = SAMPLES.landings!;
    const before = oldDriverTicket(dir, "landings", s.base, s.ours, s.theirs);
    const raw = JSON.parse(before) as Json;
    (raw._conflicts as Json[])[0]!.theirs = { sha: "b" };
    const notArray = JSON.stringify(raw, null, 2) + "\n";
    writeFileSync(PATH(dir), notArray);
    await expect(handleResolve("T-001", dir, { field: "landings", keep: "both" })).rejects.toThrow(
      "landings is not an array in the conflict's theirs on T-001; repair it by hand into an array holding every element, then resolve again. Nothing was written.",
    );
    expect(readFileSync(PATH(dir), "utf-8")).toBe(notArray);
    // 1e999 parses to Infinity, which has no canonical form.
    const uncomparable = before.split('"steps": [').join('"weight": 1e999, "steps": [');
    writeFileSync(PATH(dir), uncomparable);
    await expect(handleResolve("T-001", dir, { field: "landings", keep: "both" })).rejects.toThrow(/cannot be compared by canonical content/);
    expect(readFileSync(PATH(dir), "utf-8")).toBe(uncomparable);
  });

  it("F5: the hints name what works: the --field refusal, a bulk choice, and conflicts show", async () => {
    const dir = makeProject();
    const s = SAMPLES.landings!;
    const before = oldDriverTicket(dir, "landings", s.base, s.ours, s.theirs);
    const HINT = "A field conflict on landings is resolved with `storybloq resolve <id> --field landings --keep both`, which keeps every element of base, ours and theirs.";
    await expect(handleResolve("T-001", dir, { field: "landings", use: "ours" })).rejects.toThrow(
      `--field "landings" names the append-only field landings, which is never replaced or deleted. ${HINT}`,
    );
    const bulk = JSON.parse((await handleResolve("T-001", dir, { use: "ours", format: "json" })).output) as { data: { remaining: number; messages: string[] } };
    expect(bulk.data.remaining).toBe(1);
    expect(bulk.data.messages).toContain(`The field conflict on landings is left open. ${HINT}`);
    const after = JSON.parse(readFileSync(PATH(dir), "utf-8")) as Json;
    const was = JSON.parse(before) as Json;
    expect(after.landings).toEqual(was.landings);
    expect(after._conflicts).toEqual(was._conflicts);
    const show = await handleConflictsShow("T-001", dir, "md");
    expect(show.output).toContain("Resolve with: storybloq resolve T-001 --field landings --keep both");
  });

  it("F6: --keep with --field naming a field that is not append-only is not this path", async () => {
    const dir = makeProject();
    oldDriverTicket(dir, "landings", [], [landing("a", "2026-11-11T12:00:00.000Z")], []);
    await expect(handleResolve("T-001", dir, { field: "title", keep: "both" })).rejects.toThrow(/--keep applies only to a catalog/);
  });

  it("F7: the guard checks the union itself: under the union authority, a write that drops one side's element, or clears no conflict, is refused", async () => {
    const s = SAMPLES.landings!;
    const union = driverUnion("landings", s).merged.landings as unknown[];
    const attempt = async (next: (t: Json) => Json): Promise<string> => {
      const dir = makeProject();
      const before = oldDriverTicket(dir, "landings", s.base, s.ours, s.theirs);
      let err = "";
      try {
        await withConflictResolutionLock(dir, async () => {
          await writeTicketUnlocked(next(JSON.parse(before) as Json) as never, dir, { touch: false, receiptsAuthority: APPEND_ONLY_UNION_AUTHORITY } as never);
        });
      } catch (e) { err = (e as Error).message; }
      expect(readFileSync(PATH(dir), "utf-8")).toBe(before);
      return err;
    };
    const dropped = await attempt((t) => { const { _conflicts: _c, ...rest } = t; return { ...rest, landings: union.slice(0, -1) }; });
    expect(dropped).toContain("a union resolution writes exactly the union of landings; nothing was written.");
    const valid = (t: Json): Json => { const { _conflicts: _c, ...rest } = t; return { ...rest, landings: union }; };
    for (const [what, change] of [
      ["added", (t: Json) => ({ ...valid(t), extra: "x" })],
      ["deleted", (t: Json) => { const { parentTicket: _p, ...rest } = valid(t); return rest; }],
      ["modified", (t: Json) => ({ ...valid(t), title: "Changed under the union" })],
      ["a displayId other than its id", (t: Json) => ({ ...valid(t), displayId: "T-999" })],
    ] as const) {
      expect(await attempt(change), what).toContain("a union resolution changes only landings and _conflicts; every other field stays as it was; nothing was written.");
    }
    const kept = await attempt((t) => ({ ...t, landings: union }));
    expect(kept).toContain("a union resolution appends exactly the receipt conflicts the union of landings raises; nothing was written.");
  });
});
