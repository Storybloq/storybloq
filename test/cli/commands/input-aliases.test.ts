/**
 * ISS-1482 commit 2: the input alias table, the shared enum refusal text and
 * the CLI. MCP rows are in test/mcp/input-aliases.e2e.test.ts (commit 3).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { E2ECliFixture } from "../../helpers/e2e-cli.js";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { initProject } from "../../../src/core/init.js";
import { ENUM_FIELDS, FIELD_ALIASES } from "../../../src/models/input-aliases.js";
import { applyFieldAliases, checkEnum, enumError, mergeNotesIntoJson, normaliseEnum, withNotes } from "../../../src/core/input-aliases.js";
import { applyHandlerWarnings } from "../../../src/cli/run.js";
import { handleTicketCreate, handleTicketUpdate } from "../../../src/cli/commands/ticket.js";
import { handleIssueCreate, handleIssueUpdate } from "../../../src/cli/commands/issue.js";
import { createCheckpoint } from "../../../src/core/checkpoint-lifecycle.js";
import { CHECKPOINT_SCHEMA_VERSION } from "../../../src/core/errors.js";
import { makeProjectRepo } from "../../mcp/board-git-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });
const CLI = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
// T-577 B: every child of the built CLI runs under this file's isolated fixture (its own HOME, CODEX_HOME,
// STORYBLOQ_GLOBAL_DIR and XDG config, git escape variables removed), so the CLI's housekeeping can never reach a
// real user directory.
let fx: E2ECliFixture;
beforeAll(async () => { fx = await E2ECliFixture.create(); });
afterAll(async () => { await fx.cleanup(); });

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

async function board(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "iss1482-"));
  dirs.push(root);
  await initProject(root, { name: "a" });
  await writeFile(join(root, ".story", "tickets", "T-001.json"), JSON.stringify({ id: "T-001", title: "t", type: "task", status: "open", phase: null, order: 10, description: "", createdDate: "2026-11-01", completedDate: null, blockedBy: [] }, null, 2));
  await writeFile(join(root, ".story", "issues", "ISS-001.json"), JSON.stringify({ id: "ISS-001", title: "i", status: "open", severity: "low", components: [], impact: "x", resolution: null, location: [], discoveredDate: "2026-11-01", resolvedDate: null, relatedTickets: [] }, null, 2));
  return root;
}
async function twin(root: string): Promise<string> {
  const copy = await mkdtemp(join(tmpdir(), "iss1482-twin-"));
  dirs.push(copy);
  await cp(root, copy, { recursive: true });
  return copy;
}
const read = (root: string, rel: string) => readFile(join(root, ".story", rel), "utf-8");
const cli = (root: string, args: string[], input?: string) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf-8", input, env: fx.env() });
async function issueFiles(root: string): Promise<string[]> {
  return (await readdir(join(root, ".story", "issues"))).filter((f) => f.endsWith(".json")).sort();
}

describe("ISS-1482: the table", () => {
  it("every alias lands on its own entity's canonical value", () => {
    for (const [entity, fields] of Object.entries(ENUM_FIELDS)) {
      for (const [field, spec] of Object.entries(fields)) {
        for (const [alias, canonical] of Object.entries(spec.aliases)) {
          expect(spec.values).toContain(canonical);
          expect(normaliseEnum(entity as never, field, alias)).toEqual({ value: canonical, note: `${field} "${alias}" read as "${canonical}"` });
        }
      }
    }
    expect(normaliseEnum("ticket", "status", "done").value).toBe("complete");
    expect(normaliseEnum("issue", "status", "done").value).toBe("resolved");
    expect(normaliseEnum("issue", "status", "complete").value).toBe("resolved");
    expect(normaliseEnum("ticket", "status", "resolved").value).toBe("complete");
    expect(normaliseEnum("issue", "severity", "Blocker").value).toBe("critical");
    expect(Object.keys(ENUM_FIELDS.ticket.status!.aliases).sort()).toEqual(["closed", "done", "in progress", "in-progress", "in_progress", "new", "resolved", "todo", "wip"]);
    expect(Object.keys(ENUM_FIELDS.issue.status!.aliases).sort()).toEqual(["closed", "complete", "done", "in progress", "in-progress", "in_progress", "new", "todo", "wip"]);
    expect(FIELD_ALIASES).toEqual({ issue: { alias: "description", canonical: "impact" }, ticket: { alias: "impact", canonical: "description" } });
  });

  it("case and whitespace fold on tickets and issues; notes and lessons take the shared text only", () => {
    expect(normaliseEnum("ticket", "status", " In_Progress ")).toEqual({ value: "inprogress", note: 'status " In_Progress " read as "inprogress"' });
    expect(normaliseEnum("issue", "status", "Open")).toEqual({ value: "open", note: 'status "Open" read as "open"' });
    expect(normaliseEnum("ticket", "status", "open")).toEqual({ value: "open" });
    expect(normaliseEnum("ticket", "status", 7)).toEqual({ value: 7 });
    expect(normaliseEnum("note", "status", "Active")).toEqual({ value: "Active" });
    expect(() => checkEnum("note", "status", "Active")).toThrow('Unknown note status "Active": must be one of active, archived');
    expect(() => checkEnum("lesson", "source", "blog")).toThrow('Unknown lesson source "blog": must be one of review, correction, postmortem, manual');
    expect(() => checkEnum("ticket", "type", "bug")).toThrow('Unknown ticket type "bug": must be one of task, feature, chore');
    expect(enumError("issue", "severity", "urgent")).toBe('Unknown issue severity "urgent": must be one of critical, high, medium, low');
  });

  it("A1: inherited names are never aliases: constructor and __proto__ stay unchanged, with no note, and the refusal names the original", async () => {
    for (const word of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(normaliseEnum("ticket", "status", word)).toEqual({ value: word });
      expect(normaliseEnum("issue", "severity", word)).toEqual({ value: word });
      expect(() => checkEnum("issue", "severity", word)).toThrow(`Unknown issue severity "${word}": must be one of critical, high, medium, low`);
    }
    const base = { title: "Cache drops records", impact: "x", components: [], relatedTickets: [], location: [] };
    await expect(handleIssueCreate({ ...base, severity: "constructor" } as never, "json", await board())).rejects.toThrow('Unknown issue severity "constructor": must be one of critical, high, medium, low');
  });

  it("field aliases move a string to the canonical field, refuse both, and leave non-strings alone", () => {
    expect(applyFieldAliases("issue", { description: "d", title: "t" })).toEqual({ args: { impact: "d", title: "t" }, notes: ["description read as impact"] });
    expect(() => applyFieldAliases("issue", { description: "d", impact: "i" })).toThrow("Both impact and description were given; issues store the text in impact, so send only impact.");
    expect(applyFieldAliases("ticket", { impact: "d" })).toEqual({ args: { description: "d" }, notes: ["impact read as description"] });
    expect(applyFieldAliases("issue", { description: 5 })).toEqual({ args: { description: 5 }, notes: [] });
    expect(applyFieldAliases("issue", { impact: "i", description: undefined })).toEqual({ args: { impact: "i", description: undefined }, notes: [] });
  });
});

describe("ISS-1482 (N1, N2): notes on a reply", () => {
  it("JSON notes APPEND to existing notes, keep warnings and every other field; a non-list notes value is kept as the first entry", () => {
    const env = JSON.stringify({ version: 1, data: { a: 1 }, notes: ["earlier"], warnings: ["w"] }, null, 2);
    expect(JSON.parse(withNotes(env, "json", ["new"]))).toEqual({ version: 1, data: { a: 1 }, notes: ["earlier", "new"], warnings: ["w"] });
    expect(JSON.parse(withNotes(JSON.stringify({ version: 1, data: {}, notes: "single" }), "json", ["new"])).notes).toEqual(["single", "new"]);
    expect(JSON.parse(withNotes(JSON.stringify({ version: 1, data: {}, notes: { k: 1 } }), "json", ["new"])).notes).toEqual([{ k: 1 }, "new"]);
    expect(withNotes(env, "json", [])).toBe(env);
  });

  it("non-object JSON is reported as such and left unchanged; Markdown gains Note lines", () => {
    for (const text of ["[1,2]", "null", "5", '"s"', "true"]) {
      expect(mergeNotesIntoJson(text, ["n"])).toEqual({ kind: "not-object" });
      expect(withNotes(text, "json", ["n"])).toBe(text);
    }
    expect(mergeNotesIntoJson("Updated ticket T-001: t", ["n"])).toEqual({ kind: "not-json" });
    expect(withNotes("Updated ticket T-001: t", "md", ["a", "b"])).toBe("Updated ticket T-001: t\nNote: a\nNote: b");
  });

  it("the CLI keeps a handler's warnings beside alias notes", () => {
    const out = applyHandlerWarnings(JSON.stringify({ version: 1, data: { a: 1 }, notes: ["n"] }, null, 2), "json", ["w"]);
    expect(JSON.parse(out)).toEqual({ version: 1, data: { a: 1 }, notes: ["n"], warnings: ["w"] });
    expect(applyHandlerWarnings(JSON.stringify({ version: 1, data: {}, other: 1 }), "json", ["w"])).toBe(JSON.stringify({ version: 1, data: {}, other: 1 }));
  });
});

describe("ISS-1482: CLI handlers", () => {
  it("issue update with in_progress stores inprogress with exactly one note, in JSON and Markdown", async () => {
    const root = await board();
    const json = JSON.parse((await handleIssueUpdate("ISS-001", { status: "in_progress" }, "json", root)).output);
    expect(json.data.status).toBe("inprogress");
    expect(json.notes).toEqual(['status "in_progress" read as "inprogress"']);
    const md = (await handleIssueUpdate("ISS-001", { severity: "blocker" }, "md", root)).output;
    expect(md.split("\n").at(-1)).toBe('Note: severity "blocker" read as "critical"');
    expect(JSON.parse(await read(root, "issues/ISS-001.json")).severity).toBe("critical");
  });

  it("an alias and its canonical value write byte-identical files: ticket done vs complete, issue closed vs resolved", async () => {
    const a = await board();
    const b = await twin(a);
    await handleTicketUpdate("T-001", { status: "done" }, "json", a);
    await handleTicketUpdate("T-001", { status: "complete" }, "json", b);
    expect(await read(a, "tickets/T-001.json")).toBe(await read(b, "tickets/T-001.json"));
    await handleIssueUpdate("ISS-001", { status: "closed", resolution: "fixed" }, "json", a);
    await handleIssueUpdate("ISS-001", { status: "resolved", resolution: "fixed" }, "json", b);
    expect(await read(a, "issues/ISS-001.json")).toBe(await read(b, "issues/ISS-001.json"));
  });

  it("free text carrying alias words is stored verbatim", async () => {
    const root = await board();
    await handleIssueUpdate("ISS-001", { status: "wip", title: "done in progress", impact: "todo: wip closed" }, "json", root);
    const stored = JSON.parse(await read(root, "issues/ISS-001.json"));
    expect([stored.status, stored.title, stored.impact]).toEqual(["inprogress", "done in progress", "todo: wip closed"]);
  });

  it("issue create with severity blocker stores critical with a note, and a dedupe retry with the canonical value replays", async () => {
    const root = await board();
    const base = { title: "Cache drops records", impact: "x", components: [], relatedTickets: [], location: [], dedupeKey: "k1" };
    const first = JSON.parse((await handleIssueCreate({ ...base, severity: "blocker" } as never, "json", root)).output);
    expect(first.data.severity).toBe("critical");
    expect(first.notes).toEqual(['severity "blocker" read as "critical"']);
    const again = JSON.parse((await handleIssueCreate({ ...base, severity: "critical" } as never, "json", root)).output);
    expect(again.meta).toEqual({ deduplicated: true });
    expect(await issueFiles(root)).toHaveLength(2);
  });

  it("ticket create with a type outside the table keeps today's text", async () => {
    await expect(handleTicketCreate({ title: "x", type: "bug", description: "", blockedBy: [], parentTicket: null } as never, "json", await board())).rejects.toThrow('Unknown ticket type "bug": must be one of task, feature, chore');
  });
});

describe("ISS-1482 (P6): a terminal alias meets the same guard as the canonical value", () => {
  async function checkpointBoard(): Promise<{ dir: string; id: string }> {
    const dir = await mkdtemp(join(tmpdir(), "iss1482-cp-"));
    dirs.push(dir);
    await initProject(dir, { name: "cp" });
    const path = join(dir, ".story", "config.json");
    const config = JSON.parse(await readFile(path, "utf-8"));
    config.schemaVersion = CHECKPOINT_SCHEMA_VERSION;
    await writeFile(path, JSON.stringify(config, null, 2) + "\n");
    const cpTicket = await createCheckpoint(dir, { title: "Owner decision", description: "", phase: "p0", owner: "owner", content: { kind: "decision", question: "Ship it?", evidenceRefs: ["plan.md"] }, actor: "owner@example.test" } as never);
    return { dir, id: cpTicket.id };
  }

  it("an owner checkpoint refuses done, closed and resolved exactly as it refuses complete, and nothing changes", async () => {
    const { dir, id } = await checkpointBoard();
    const file = join(dir, ".story", "tickets", `${id}.json`);
    const before = await readFile(file, "utf-8");
    const canonical = await handleTicketUpdate(id, { status: "complete" }, "json", dir).then(() => null, (e: { code: string; message: string }) => e);
    expect(canonical).not.toBeNull();
    for (const alias of ["done", "closed", "resolved"]) {
      const err = await handleTicketUpdate(id, { status: alias }, "json", dir).then(() => null, (e: { code: string; message: string }) => e);
      expect([err?.code, err?.message]).toEqual([canonical!.code, canonical!.message]);
      expect(await readFile(file, "utf-8")).toBe(before);
    }
  });

  it("the git completion check refuses done exactly as it refuses complete", async () => {
    const { root } = await makeProjectRepo();
    dirs.push(root);
    const path = join(root, ".story", "config.json");
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf-8")), gitState: { requireCommitOnComplete: true } }, null, 2) + "\n");
    await writeFile(join(root, ".story", "tickets", "T-001.json"), JSON.stringify({ id: "T-001", title: "t", type: "task", status: "inprogress", phase: null, order: 10, description: "", createdDate: "2026-11-01", completedDate: null, blockedBy: [] }, null, 2));
    const before = await read(root, "tickets/T-001.json");
    const canonical = await handleTicketUpdate("T-001", { status: "complete" }, "json", root).then(() => null, (e: { code: string; message: string }) => e);
    expect(canonical?.code).toBe("conflict");
    const alias = await handleTicketUpdate("T-001", { status: "done" }, "json", root).then(() => null, (e: { code: string; message: string }) => e);
    expect([alias?.code, alias?.message]).toEqual([canonical!.code, canonical!.message]);
    expect(await read(root, "tickets/T-001.json")).toBe(before);
  });
});

describe("ISS-1482: the built CLI", () => {
  it("issue create --description stores impact with a note; with --impact too it is refused naming both, nothing written", async () => {
    const root = await board();
    const ok = cli(root, ["issue", "create", "--title", "Cache drops records", "--severity", "low", "--description", "the text", "--format", "json"]);
    expect(ok.status).toBe(0);
    const out = JSON.parse(ok.stdout);
    expect(out.data.impact).toBe("the text");
    expect(out.notes).toEqual(["description read as impact"]);
    const before = await issueFiles(root);
    const both = cli(root, ["issue", "create", "--title", "Other", "--severity", "low", "--description", "a", "--impact", "b"]);
    expect(both.status).not.toBe(0);
    expect(both.stderr + both.stdout).toContain("Both impact and description were given; issues store the text in impact, so send only impact.");
    expect(await issueFiles(root)).toEqual(before);
    const stdinToo = cli(root, ["issue", "create", "--title", "Other", "--severity", "low", "--description", "a", "--stdin"], "b");
    expect(stdinToo.status).not.toBe(0);
    expect(await issueFiles(root)).toEqual(before);
  });

  it("ticket create and update --impact store description with a note; issue update --description likewise", async () => {
    const root = await board();
    const created = cli(root, ["ticket", "create", "--title", "New", "--type", "task", "--impact", "why it matters", "--format", "json"]);
    expect(created.status).toBe(0);
    expect(JSON.parse(created.stdout).data.description).toBe("why it matters");
    expect(JSON.parse(created.stdout).notes).toEqual(["impact read as description"]);
    const updated = cli(root, ["ticket", "update", "T-001", "--impact", "changed", "--status", "wip", "--format", "json"]);
    expect(updated.status).toBe(0);
    expect(JSON.parse(updated.stdout).notes).toEqual(["impact read as description", 'status "wip" read as "inprogress"']);
    const iu = cli(root, ["issue", "update", "ISS-001", "--description", "new impact", "--format", "json"]);
    expect(iu.status).toBe(0);
    expect(JSON.parse(await read(root, "issues/ISS-001.json")).impact).toBe("new impact");
  });

  it("the hidden aliases stay out of --help; lesson refusals use the shared text, not yargs", async () => {
    const root = await board();
    expect(cli(root, ["issue", "create", "--help"]).stdout).not.toContain("--description");
    expect(cli(root, ["ticket", "update", "--help"]).stdout).not.toContain("--impact");
    const lesson = cli(root, ["lesson", "list", "--source", "blog"]);
    expect(lesson.status).not.toBe(0);
    expect(lesson.stderr + lesson.stdout).toContain('Unknown lesson source "blog": must be one of review, correction, postmortem, manual');
    expect(lesson.stderr + lesson.stdout).not.toContain("Invalid values");
  });
});
