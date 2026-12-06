/**
 * ISS-1430 commit 1: the loader records bounded, sanitised exclusions for
 * ticket and issue files, and their LoadWarning messages use the same
 * formatter. Nothing a record holds leaks unless it is a validated id or a
 * member of the safe vocabulary.
 */
import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { loadProject } from "../../src/core/project-loader.js";
import { boundedField, boundedList, EXCLUDED_DETAIL_CHARS, fileIdentityOf, receivedSummary } from "../../src/core/record-diagnostics.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) {
    await chmod(join(d, ".story", "issues", "ISS-009.json"), 0o644).catch(() => {});
    await rm(d, { recursive: true, force: true });
  }
});

const HASH_T = "t-0123456789abcdef";
const SECRET = "hunter2Token9";
const API_KEY = "sk-live-ABC123secretvalue";
const HOME = "/Users/someone/private/notes.txt";
const BIG = "z".repeat(10_240);

function ticket(over: Record<string, unknown>): string {
  return JSON.stringify({
    id: "T-001", title: "t", type: "task", status: "open", phase: null, order: 10,
    description: "", createdDate: "2026-11-01", completedDate: null, blockedBy: [], ...over,
  }, null, 2);
}

function issue(over: Record<string, unknown>): string {
  return JSON.stringify({
    id: "ISS-001", title: "i", status: "open", severity: "low", components: [], impact: "x",
    resolution: null, location: [], discoveredDate: "2026-11-01", resolvedDate: null, relatedTickets: [], ...over,
  }, null, 2);
}

async function board(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "iss1430-excluded-"));
  dirs.push(root);
  await initProject(root, { name: "excluded" });
  const t = (f: string, body: string) => writeFile(join(root, ".story", "tickets", f), body);
  const i = (f: string, body: string) => writeFile(join(root, ".story", "issues", f), body);
  await t("T-001.json", ticket({}));
  await t("T-003.json", ticket({ id: "T-003", status: "in_progress" }));
  await t(`${HASH_T}.json`, ticket({ id: HASH_T, displayId: "T-004", status: SECRET }));
  await t("T-005.json", ticket({ id: "T-005", status: HOME }));
  await t("T-006.json", ticket({ id: "T-006", status: `a\u0000b\nc` }));
  await t("T-007.json", ticket({ id: "T-007", status: BIG }));
  await t("T-008.json", ticket({ id: "T-008", status: { nested: SECRET } }));
  await t("T-010.json", ticket({ id: "../../etc/passwd", displayId: "not an id", status: 7 }));
  await i("ISS-001.json", issue({}));
  await i("ISS-002.json", `{ "id": "ISS-002", "apiKey": "${API_KEY}", `);
  await i("ISS-003.json", issue({ id: "ISS-003", severity: SECRET }));
  return root;
}

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

describe("ISS-1430 commit 1: bounded exclusions", () => {
  it("records each excluded ticket with its validated identity, field, expected values and received policy", async () => {
    const { state } = await loadProject(await board());
    const by = new Map(state.excludedTickets.map((r) => [r.file, r]));
    expect(state.tickets.map((t) => t.id)).toEqual(["T-001"]);
    expect(by.get(".story/tickets/T-003.json")).toEqual({
      kind: "ticket", file: ".story/tickets/T-003.json", reason: "schema", fileIdentity: "T-003", id: "T-003",
      field: "status", expected: ["open", "inprogress", "complete"], received: "in_progress",
    });
    expect(by.get(`.story/tickets/${HASH_T}.json`)).toMatchObject({ fileIdentity: HASH_T, id: HASH_T, displayId: "T-004", received: `string (${SECRET.length} chars)` });
    expect(by.get(".story/tickets/T-005.json")!.received).toBe(`string (${HOME.length} chars)`);
    expect(by.get(".story/tickets/T-007.json")!.received).toBe("string (10240 chars)");
    expect(by.get(".story/tickets/T-008.json")!.received).toBe("object");
    const forged = by.get(".story/tickets/T-010.json")!;
    expect(forged).toMatchObject({ fileIdentity: "T-010", field: "id", received: "string (16 chars)" });
    expect(forged.id).toBeUndefined();
    expect(forged.displayId).toBeUndefined();
  });

  it("issues: malformed JSON, a schema failure and an unreadable file are recorded without their contents", async () => {
    const { state } = await loadProject(await board());
    const by = new Map(state.excludedIssues.map((r) => [r.file, r]));
    expect(state.issues.map((i) => i.id)).toEqual(["ISS-001"]);
    expect(by.get(".story/issues/ISS-002.json")).toEqual({ kind: "issue", file: ".story/issues/ISS-002.json", reason: "parse", fileIdentity: "ISS-002" });
    expect(by.get(".story/issues/ISS-003.json")).toMatchObject({ reason: "schema", id: "ISS-003", field: "severity", received: `string (${SECRET.length} chars)` });
  });

  it.skipIf(isRoot)("an unreadable file is recorded as a read failure with its errno only (skipped as root, where chmod 000 still reads)", async () => {
    const root = await board();
    await writeFile(join(root, ".story", "issues", "ISS-009.json"), issue({ id: "ISS-009" }));
    await chmod(join(root, ".story", "issues", "ISS-009.json"), 0o000);
    const { state, warnings } = await loadProject(root);
    expect(state.excludedIssues.find((r) => r.file === ".story/issues/ISS-009.json")).toEqual({ kind: "issue", file: ".story/issues/ISS-009.json", reason: "read", fileIdentity: "ISS-009", errno: "EACCES" });
    expect(warnings.find((w) => w.file === ".story/issues/ISS-009.json")!.message).toBe(".story/issues/ISS-009.json could not be read (EACCES)");
  });

  it("the filename identity comes from the directory entry name, never a parsed path", async () => {
    expect(fileIdentityOf("ticket", "T-003.json")).toBe("T-003");
    expect(fileIdentityOf("issue", "ISS-003.json")).toBe("ISS-003");
    expect(fileIdentityOf("ticket", `${HASH_T}.json`)).toBe(HASH_T);
    expect(fileIdentityOf("issue", "unrelated\\ISS-003.json")).toBeUndefined();
    expect(fileIdentityOf("issue", ".story/issues/ISS-003.json")).toBeUndefined();
    if (process.platform !== "win32") {
      // On POSIX a backslash is a legal filename character: this file is not ISS-003.
      const root = await board();
      await writeFile(join(root, ".story", "issues", "unrelated\\ISS-003.json"), "{ not json");
      const { state } = await loadProject(root);
      const odd = state.excludedIssues.find((r) => r.file === ".story/issues/unrelated\\ISS-003.json")!;
      expect(odd).toEqual({ kind: "issue", file: ".story/issues/unrelated\\ISS-003.json", reason: "parse" });
      expect(state.excludedIssues.find((r) => r.file === ".story/issues/ISS-003.json")!.fileIdentity).toBe("ISS-003");
      expect(state.excludedTickets.find((r) => r.file === ".story/tickets/T-003.json")!.fileIdentity).toBe("T-003");
    }
  });

  it("neither the records nor the LoadWarning messages carry a secret, a path, a control character, a big value or parser text", async () => {
    const { state, warnings } = await loadProject(await board());
    const text = JSON.stringify([state.excludedTickets, state.excludedIssues, warnings]);
    for (const leak of [SECRET, API_KEY, "sk-live", HOME, "/Users/", "\\u0000", "a\\nc", BIG.slice(0, 64), "nested", "Unexpected", "JSON at position", "Invalid enum value", "EACCES: permission denied", "../../etc"]) {
      expect(text, leak).not.toContain(leak);
    }
    const msg = (f: string) => warnings.find((w) => w.file === f)!.message;
    expect(msg(".story/tickets/T-003.json")).toBe(".story/tickets/T-003.json fails the ticket schema, at status, expected one of open, inprogress, complete, received in_progress");
    expect(msg(".story/issues/ISS-002.json")).toBe(".story/issues/ISS-002.json is not valid JSON");
  });

  it("the received policy: the safe vocabulary verbatim, everything else by type", () => {
    expect(receivedSummary("In Progress")).toBe("In Progress");
    expect(receivedSummary("done", ["open"])).toBe("string (4 chars)");
    expect(receivedSummary("open", ["open"])).toBe("open");
    expect(receivedSummary("")).toBe("");
    expect(receivedSummary(null)).toBe("null");
    expect(receivedSummary(false)).toBe("false");
    expect(receivedSummary([1, 2, 3])).toBe("array (3)");
    expect(receivedSummary("abc123")).toBe("string (6 chars)");
  });

  it("the character limit cuts a long list without splitting a surrogate pair", () => {
    const item = `${"a".repeat(EXCLUDED_DETAIL_CHARS - 4)}\u{1F600}${"b".repeat(10)}`;
    const out = boundedList([item], ", ");
    expect(out.length).toBeLessThanOrEqual(EXCLUDED_DETAIL_CHARS);
    expect(out.endsWith("...")).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out)).toBe(false);
    expect(out).toBe(`${"a".repeat(EXCLUDED_DETAIL_CHARS - 4)}...`);
  });

  it("a field key with a dot or a newline renders as <key>; at most five segments", () => {
    expect(boundedField(["meta", "a.b", 2, "x\ny"])).toBe("meta.<key>.2.<key>");
    expect(boundedField(["a", "b", "c", "d", "e", "f"])).toBe("a.b.c.d.e");
  });
});
