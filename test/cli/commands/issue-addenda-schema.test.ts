/**
 * ISS-1509 (B1, commit 2 part A): addenda load in any shape, are protected
 * from generic metadata edits (with the malformed-container repair), merge as
 * an ordinary hard-conflict field, and render in get, export and validate.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  handleIssueCreate, handleIssueGet, handleIssueMetaSet, handleIssueMetaUnset, handleIssueUpdate,
} from "../../../src/cli/commands/issue.js";
import { initProject } from "../../../src/core/init.js";
import { loadProject } from "../../../src/core/project-loader.js";
import { validateProject } from "../../../src/core/validation.js";
import { formatExport } from "../../../src/core/output-formatter.js";
import { threeWayMerge } from "../../../src/core/merge-driver.js";
import { getMergeRules } from "../../../src/core/field-classification.js";
import type { CommandContext } from "../../../src/cli/run.js";
import OLD from "../../fixtures/iss1509-merge-driver-1.16.0.json";

const FP = "b".repeat(64);
const entry = (id: string, date: string, text: string, location?: string[]) => ({ id, fingerprint: FP, date, text, ...(location ? { location } : {}) });

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); dirs.length = 0; });

async function board(addenda?: unknown): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), "iss1509-"));
  dirs.push(dir);
  await initProject(dir, { name: "t" });
  await handleIssueCreate({ title: "Cache bug", severity: "high", impact: "broken", components: ["core"], relatedTickets: [], location: [] }, "md", dir);
  const issuesDir = join(dir, ".story", "issues");
  const file = join(issuesDir, (await readdir(issuesDir)).find((f) => f.endsWith(".json"))!);
  if (addenda !== undefined) {
    const rec = JSON.parse(await readFile(file, "utf-8"));
    rec.addenda = addenda;
    await writeFile(file, JSON.stringify(rec, null, 2) + "\n", "utf-8");
  }
  return { dir, file };
}

async function ctx(dir: string, format: "md" | "json"): Promise<CommandContext> {
  const { state, warnings } = await loadProject(dir);
  return { state, warnings, root: dir, handoversDir: join(dir, ".story", "handovers"), format };
}

// The writer sorts object keys, as for every field, so preservation is compared by value.
const storedAddenda = async (file: string) => JSON.parse(await readFile(file, "utf-8")).addenda as unknown;

describe("ISS-1509: load and preservation", () => {
  it.each([
    ["null", null], ["a string", "x"], ["an object", { a: 1 }], ["a number", 7],
    ["an array with malformed elements", [entry("k1", "2026-12-01", "ok"), "junk", { id: "bad id" }]],
  ])("an issue whose addenda is %s loads, is not excluded, and survives an unrelated update unchanged", async (_label, value) => {
    const { dir, file } = await board(value);
    const before = await storedAddenda(file);
    const { state } = await loadProject(dir);
    expect(state.issues).toHaveLength(1);
    await handleIssueUpdate("ISS-001", { severity: "low" }, "json", dir);
    expect(await storedAddenda(file)).toEqual(value);
    expect(before).toEqual(value);
    expect(JSON.parse(await readFile(file, "utf-8")).severity).toBe("low");
  });
});

describe("ISS-1509: metadata protection and the repair", () => {
  it("meta set addenda always refuses; meta unset refuses on a valid array and on an absent value", async () => {
    const { dir, file } = await board([entry("k1", "2026-12-01", "ok")]);
    await expect(handleIssueMetaSet("ISS-001", "addenda", "[]", "json", dir)).rejects.toThrow();
    await expect(handleIssueMetaSet("ISS-001", "addenda.0", "x", "json", dir)).rejects.toThrow();
    await expect(handleIssueMetaUnset("ISS-001", "addenda", "json", dir)).rejects.toThrow();
    expect(await storedAddenda(file)).toEqual([entry("k1", "2026-12-01", "ok")]);
    const absent = await board();
    await expect(handleIssueMetaUnset("ISS-001", "addenda", "json", absent.dir)).rejects.toThrow();
  });

  it("meta unset addenda removes a malformed container and nothing else", async () => {
    const { dir, file } = await board({ not: "an array" });
    const before = JSON.parse(await readFile(file, "utf-8"));
    await handleIssueMetaUnset("ISS-001", "addenda", "json", dir);
    const after = JSON.parse(await readFile(file, "utf-8"));
    expect(after.addenda).toBeUndefined();
    // Every write stamps updatedDate and projects displayId.
    for (const k of ["addenda", "updatedDate", "displayId"]) { delete before[k]; delete after[k]; }
    expect(after).toEqual(before);
  });
});

describe("ISS-1509: validate", () => {
  it("names a malformed container by shape, each malformed element by index and member, and an array over the limit", async () => {
    const shape = await board("secret text");
    const v1 = validateProject((await loadProject(shape.dir)).state).findings.filter((f) => f.code === "malformed_addenda");
    expect(v1).toHaveLength(1);
    expect(v1[0]!.message).toContain("addenda is string");
    expect(v1[0]!.message).not.toContain("secret text");
    expect(v1[0]!.message).toContain("meta unset");

    const els = await board([entry("k1", "2026-12-01", "ok"), "junk", { ...entry("k2", "2026-12-01", "x"), fingerprint: "short" }]);
    const v2 = validateProject((await loadProject(els.dir)).state).findings.filter((f) => f.code === "malformed_addendum");
    expect(v2.map((f) => f.message)).toEqual([
      expect.stringContaining("addenda[1]"),
      expect.stringMatching(/addenda\[2\].*fingerprint/),
    ]);

    const many = await board(Array.from({ length: 51 }, (_, i) => entry(`k${i}`, "2026-12-01", "t")));
    const v3 = validateProject((await loadProject(many.dir)).state).findings.filter((f) => f.code === "addenda_over_limit");
    expect(v3).toHaveLength(1);
    const fifty = await board(Array.from({ length: 50 }, (_, i) => entry(`k${i}`, "2026-12-01", "t")));
    expect(validateProject((await loadProject(fifty.dir)).state).findings.filter((f) => f.code === "addenda_over_limit")).toHaveLength(0);
    // The limit counts every element, malformed ones included.
    const fiftyOneWithJunk = await board([...Array.from({ length: 50 }, (_, i) => entry(`k${i}`, "2026-12-01", "t")), "junk"]);
    expect(validateProject((await loadProject(fiftyOneWithJunk.dir)).state).findings.filter((f) => f.code === "addenda_over_limit")).toHaveLength(1);
  });
});

describe("ISS-1509: get and export", () => {
  it("get renders parsable entries after the impact, oldest first, and counts the malformed; JSON keeps the stored value", async () => {
    const stored = [entry("k2", "2026-12-03", "second finding", ["src/a.ts:4"]), "junk", entry("k1", "2026-12-01", "first finding")];
    const { dir } = await board(stored);
    const md = handleIssueGet("ISS-001", await ctx(dir, "md")).output;
    const impact = md.indexOf("## Impact");
    const add = md.indexOf("## Addenda");
    expect(impact).toBeGreaterThan(-1);
    expect(add).toBeGreaterThan(impact);
    expect(md.indexOf("first finding")).toBeGreaterThan(add);
    expect(md.indexOf("second finding")).toBeGreaterThan(md.indexOf("first finding"));
    expect(md).toContain("### 2026-12-03 k2 (src/a.ts:4)");
    expect(md).toContain("1 malformed entry skipped");
    expect(md).not.toContain("junk");
    const json = JSON.parse(handleIssueGet("ISS-001", await ctx(dir, "json")).output);
    expect(json.data.addenda).toEqual(stored);
  });

  it("a lone surrogate in an entry's text or a passthrough member never breaks get or matching", async () => {
    const odd = [
      ...Array.from({ length: 11 }, (_, i) => entry(`k${i}`, "2026-12-01", `plain ${i}`)),
      entry("s1", "2026-11-01", "lone \ud800 surrogate"),
      { ...entry("s2", "2026-11-02", "member"), note: "\udc00" },
    ];
    const { dir, file } = await board();
    // Written as escaped JSON text, as a valid file holds it.
    const rec = JSON.parse(await readFile(file, "utf-8"));
    rec.addenda = odd;
    rec.location = ["src/core/cache.ts"];
    await writeFile(file, JSON.stringify(rec, null, 2) + "\n", "utf-8");
    const md = handleIssueGet("ISS-001", await ctx(dir, "md")).output;
    expect(md).toContain("### 2026-11-01 s1");
    expect(md).toContain("### 2026-11-02 s2");
    const { state } = await loadProject(dir);
    const { matchIssues } = await import("../../../src/core/issue-match.js");
    expect(() => matchIssues(state.issues, { title: "plain words", locations: ["src/core/cache.ts"] }, "2026-12-06")).not.toThrow();
  });

  it("get on a malformed container names it; on no addenda adds nothing", async () => {
    const bad = await board(42);
    expect(handleIssueGet("ISS-001", await ctx(bad.dir, "md")).output).toContain("not an array");
    const none = await board();
    expect(handleIssueGet("ISS-001", await ctx(none.dir, "md")).output).not.toContain("## Addenda");
  });

  it("export names the count of appended findings and of malformed ones", async () => {
    const { dir } = await board([entry("k1", "2026-12-01", "a"), entry("k2", "2026-12-02", "b"), "junk"]);
    const md = formatExport((await loadProject(dir)).state, "all", null, "md");
    expect(md).toContain("(+2 addenda, 1 malformed)");
    const bad = await board("x");
    expect(formatExport((await loadProject(bad.dir)).state, "all", null, "md")).toContain("(addenda: malformed)");
  });
});

describe("ISS-1509: merge as an ordinary hard-conflict field", () => {
  const base = { id: "ISS-001", title: "t", addenda: [entry("k0", "2026-11-30", "base")] };

  it("the issue table classifies addenda explicitly as hard-conflict", () => {
    expect(getMergeRules("issue").addenda).toEqual({ kind: "hard-conflict" });
  });

  it("a one-sided append is taken; two-sided appends record a field conflict carrying base, ours and theirs", () => {
    const ours = { ...base, addenda: [...base.addenda, entry("k1", "2026-12-01", "ours")] };
    const theirs = { ...base, addenda: [...base.addenda, entry("k2", "2026-12-01", "theirs")] };
    const one = threeWayMerge(base, ours, base, "issue");
    expect(one.conflicts).toEqual([]);
    expect(one.merged.addenda).toEqual(ours.addenda);
    const two = threeWayMerge(base, ours, theirs, "issue");
    const c = two.conflicts.filter((x) => x.fieldPath === "/addenda");
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ kind: "field", base: base.addenda, ours: ours.addenda, theirs: theirs.addenda });
  });

  it("the 1.16.0 merge driver (recorded fixture) and this one record the same addenda conflict and keep the same value", () => {
    const now = threeWayMerge(OLD.base, OLD.ours, OLD.theirs, "issue");
    const mine = now.conflicts.filter((x) => x.fieldPath === "/addenda");
    expect(mine).toEqual(OLD.output._conflicts);
    expect(now.merged.addenda).toEqual(OLD.output.addenda);
  });
});
