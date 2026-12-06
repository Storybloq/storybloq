/**
 * ISS-1475: sortKeysDeep (the ledger's write funnel, serializeJSON) and
 * checkpoint-guard's sameValue copy keys into null-prototype objects, so an
 * own "__proto__" key (JSON.parse makes one) is kept as content instead of
 * being eaten by the prototype setter.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { serializeJSON, sortKeysDeep } from "../../src/core/project-loader.js";
import { sameValue } from "../../src/core/checkpoint-guard.js";
import { IssueSchema } from "../../src/models/issue.js";
import { handleIssueCreate, handleIssueUpdate } from "../../src/cli/commands/issue.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); dirs.length = 0; });

/** The algorithm before ISS-1475, for the byte-identity rows. */
function oldSortKeysDeep(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(oldSortKeysDeep);
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) sorted[key] = oldSortKeysDeep(obj[key]);
  return sorted;
}
const oldSerialize = (obj: unknown) => JSON.stringify(oldSortKeysDeep(obj), null, 2) + "\n";

describe("ISS-1475: an own __proto__ key survives a ledger rewrite", () => {
  it("a nested own __proto__ in a passthrough value survives a real issue update", async () => {
    const dir = await mkdtemp(join(tmpdir(), "iss1475-"));
    dirs.push(dir);
    await initProject(dir, { name: "t" } as never);
    await handleIssueCreate({ title: "Cache drops records", severity: "low", impact: "x", components: [], relatedTickets: [], location: [] } as never, "json", dir);
    const issuesDir = join(dir, ".story", "issues");
    const file = join(issuesDir, (await readdir(issuesDir)).find((f) => f.endsWith(".json"))!);
    const raw = await readFile(file, "utf-8");
    await writeFile(file, raw.replace(/\n}\n$/, `,\n  "custom": {"__proto__": {"z": 1}, "k": 1}\n}\n`));

    await handleIssueUpdate("ISS-001", { title: "Cache drops records again" } as never, "json", dir);

    const after = await readFile(file, "utf-8");
    expect(after).toContain('"title": "Cache drops records again"');
    const parsed = JSON.parse(after) as { custom: Record<string, unknown> };
    expect(Object.prototype.hasOwnProperty.call(parsed.custom, "__proto__")).toBe(true);
    expect(JSON.stringify(parsed.custom)).toBe('{"__proto__":{"z":1},"k":1}');
  });

  it("serializeJSON keeps a top-level and a nested own __proto__, and nothing is inherited", () => {
    const input = JSON.parse('{"b":1,"__proto__":{"polluted":true},"nested":{"__proto__":{"y":2},"a":[{"__proto__":3}]}}');
    expect(serializeJSON(input)).toBe(
      '{\n  "__proto__": {\n    "polluted": true\n  },\n  "b": 1,\n  "nested": {\n    "__proto__": {\n      "y": 2\n    },\n    "a": [\n      {\n        "__proto__": 3\n      }\n    ]\n  }\n}\n',
    );
    const sorted = sortKeysDeep(input) as Record<string, unknown>;
    expect(Object.getPrototypeOf(sorted)).toBeNull();
    expect("polluted" in sorted).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("records without such a key serialize byte-identically to before", () => {
    const issue = {
      id: "ISS-001", title: "t", status: "open", severity: "low", components: ["core"], impact: "x\ny",
      resolution: null, location: ["src/a.ts:1"], discoveredDate: "2026-01-01", resolvedDate: null,
      relatedTickets: [], order: 10, phase: null, addenda: [{ key: "k", at: "2026-01-02", text: "z", locations: [] }],
      meta: { nested: { b: [1, { d: null, c: "q" }], a: true }, empty: {} },
    };
    const ticket = { id: "T-001", title: "x", type: "task", status: "complete", blockedBy: ["T-000"], parentTicket: null, checkpointEvidence: [{ z: 1, a: { y: [], x: "" } }] };
    for (const record of [issue, ticket, [], {}, "s", 5, null]) expect(serializeJSON(record)).toBe(oldSerialize(record));
  });

  it("a null-prototype result works downstream: stringify, zod, structuredClone, hasOwnProperty", () => {
    const record = sortKeysDeep({
      id: "ISS-001", title: "t", status: "open", severity: "low", components: [], impact: "x", resolution: null,
      location: [], discoveredDate: "2026-01-01", resolvedDate: null, relatedTickets: [], order: 10, phase: null,
      custom: { k: 1 },
    }) as Record<string, unknown>;
    expect(JSON.parse(JSON.stringify(record)).id).toBe("ISS-001");
    expect(IssueSchema.safeParse(record).success).toBe(true);
    const cloned = structuredClone(record) as Record<string, unknown>;
    expect(cloned.title).toBe("t");
    expect(Object.prototype.hasOwnProperty.call(record, "custom")).toBe(true);
  });

  it("checkpoint-guard sameValue: equal content stays equal, a differing nested __proto__ is now seen", () => {
    const a = JSON.parse('[{"k":1,"meta":{"__proto__":{"v":1}}}]');
    const sameAsA = JSON.parse('[{"meta":{"__proto__":{"v":1}},"k":1}]');
    const b = JSON.parse('[{"k":1,"meta":{"__proto__":{"v":2}}}]');
    expect(sameValue(a, sameAsA)).toBe(true);
    expect(sameValue(a, b)).toBe(false);
    expect(sameValue({ x: 1, y: [1, 2] }, { y: [1, 2], x: 1 })).toBe(true);
    expect(sameValue({ x: 1 }, { x: 2 })).toBe(false);
  });
});
