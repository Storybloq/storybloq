/**
 * T-567 commit 4: the answer-shape gate (plan 5a). A ruling is the owner's
 * answer recorded verbatim, and a bare "yes" or "option B" means nothing to
 * the next reader unless the question it answers sits beside it.
 *
 * Rows A1 to A6 drive the create handler. The checkpoint rows (CK1 to CK9)
 * drive checkpoint resolve with a ruling: a decision checkpoint's question is
 * the ruling's context when the caller gives none, read inside the lock from
 * the checkpoint at the reviewed state, and an explicit context wins. Every
 * refusal row asserts that neither the checkpoint nor a ruling was written.
 * The wiring rows (S1 to S4) prove asQuestion and the checkpoint context
 * reach the handlers from the real CLI and MCP surfaces.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yargs from "yargs";
import { initProject } from "../../src/core/init.js";
import { handleRulingCreate, handleRulingPropose, handleRulingSupersede } from "../../src/cli/commands/ruling.js";
import {
  handleCheckpointChange,
  handleCheckpointCreate,
  handleCheckpointEnable,
  handleCheckpointResolve,
} from "../../src/cli/commands/checkpoint.js";
import { loadRulingsSafe } from "../../src/core/ruling-loader.js";
import { registerAllTools } from "../../src/mcp/tools.js";
import { registerCheckpointCommand, registerRulingCommand } from "../../src/cli/register.js";
import { rulingTextProblem } from "../../src/core/ruling-gates.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

const WHO = { attribution: "owner-direct", date: "2026-11-12", scopeTags: [] as string[], clientTaskId: "t567-shape" };

async function project(checkpoints = false): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "t567-shape-"));
  dirs.push(root);
  await initProject(root, { name: "t567" });
  if (checkpoints) await handleCheckpointEnable("md", root);
  return root;
}

async function rulingFiles(root: string): Promise<string[]> {
  try {
    return (await readdir(join(root, ".story", "rulings"))).filter((f) => f.endsWith(".json")).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

function create(root: string, text: string, extra: Record<string, unknown> = {}) {
  return handleRulingCreate({ ...WHO, text, ...extra }, "json", root);
}

function narrativeOf(root: string, id: string): Record<string, string> | undefined {
  return loadRulingsSafe(root).rulings.find((r) => r.id === id)?.narrative as Record<string, string> | undefined;
}

const POLICY_40 = "Keep every log line free of customer ids";

describe("T-567 A: the answer-shape gate on create", () => {
  it("A1: \"yes.\" with no context is refused with ruling_context_required, naming context", async () => {
    const root = await project();
    await expect(create(root, "yes.")).rejects.toThrow(/^ruling_context_required: .*pass context/);
    expect(await rulingFiles(root)).toEqual([]);
  });

  it("A1b: \"yes\" given as the context counts as no context", async () => {
    const root = await project();
    await expect(create(root, "yes.", { context: "yes" })).rejects.toThrow(/^ruling_context_required/);
    expect(await rulingFiles(root)).toEqual([]);
  });

  it("A2: a short answer with the question as context is accepted, and the context is stored", async () => {
    const root = await project();
    const out = await create(root, "No CocoaPods.", { context: "should we keep CocoaPods for the iOS build?" });
    const id = JSON.parse(out.output).data.id as string;
    expect(narrativeOf(root, id)).toEqual({ context: "should we keep CocoaPods for the iOS build?" });
  });

  it("A3: the 39/40 boundary, with no context", async () => {
    const root = await project();
    expect(POLICY_40.length).toBe(40);
    await expect(create(root, POLICY_40.slice(0, 39))).rejects.toThrow(/^ruling_context_required/);
    await expect(create(root, POLICY_40)).resolves.toBeDefined();
    expect(await rulingFiles(root)).toHaveLength(1);
  });

  it("A3b: 5, 20 and 39 characters of policy with no context are each refused", async () => {
    const root = await project();
    for (const n of [5, 20, 39]) {
      await expect(create(root, POLICY_40.slice(0, n)), String(n)).rejects.toThrow(/^ruling_context_required/);
    }
    expect(await rulingFiles(root)).toEqual([]);
  });

  it("A4: a text pointing at an option needs a context or the alternatives it names", async () => {
    const root = await project();
    const text = "Go with option B for the cache layer, it is simpler to maintain";
    await expect(create(root, text)).rejects.toThrow(/^ruling_option_text_required: .*context or alternatives/);
    expect(await rulingFiles(root)).toEqual([]);
    await expect(create(root, text, { alternatives: "A: redis, B: in-process LRU" })).resolves.toBeDefined();
    expect(await rulingFiles(root)).toHaveLength(1);
  });

  it("A5: question shape, the asQuestion opt-out, and the precedence behind it", async () => {
    const root = await project();
    await expect(create(root, "Why X?")).rejects.toThrow(/^ruling_text_question_shaped: .*asQuestion: false/);
    await expect(create(root, "Why X?", { asQuestion: false })).rejects.toThrow(/^ruling_context_required/);
    const out = await create(root, "Why X?", { asQuestion: false, context: "What do we tell a user who asks about X?" });
    const id = JSON.parse(out.output).data.id as string;
    // asQuestion is never stored.
    const raw = JSON.parse(await readFile(join(root, ".story", "rulings", `${id}.json`), "utf-8")) as Record<string, unknown>;
    expect(JSON.stringify(raw)).not.toContain("asQuestion");
  });

  it("A6: no gate message contains an em dash", () => {
    const inputs = [
      { text: "Why X?" },
      { text: "yes." },
      { text: "Go with option B for the cache layer, it is simpler to maintain" },
    ];
    const messages = inputs.map((i) => rulingTextProblem(i)?.message ?? "");
    expect(messages.every((m) => m.length > 0)).toBe(true);
    for (const m of messages) expect(m).not.toContain("—");
  });

  it("supersede --create and propose run the same gate", async () => {
    const root = await project();
    const base = JSON.parse((await create(root, POLICY_40)).output).data.id as string;
    await expect(handleRulingSupersede(base, { ...WHO, text: "yes." }, "json", root)).rejects.toThrow(/^ruling_context_required/);
    await expect(handleRulingPropose({ ...WHO, text: "yes." }, "json", root)).rejects.toThrow(/^ruling_context_required/);
    await expect(handleRulingPropose({ ...WHO, text: "Why X?" }, "json", root)).rejects.toThrow(/^ruling_text_question_shaped/);
    expect(await rulingFiles(root)).toHaveLength(1);
    await expect(handleRulingPropose({ ...WHO, text: "Why X?", asQuestion: false, context: "What do we tell a user?" }, "json", root)).resolves.toBeDefined();
    await expect(handleRulingSupersede(base, { ...WHO, text: "Why X?", asQuestion: false, context: "What do we tell a user?" }, "json", root)).resolves.toBeDefined();
    expect(await rulingFiles(root)).toHaveLength(3);
  });
});

// --- checkpoint resolve -------------------------------------------------------

type Expected = { generation: number; revision: number; digest: string };

async function checkpoint(root: string, content: Record<string, unknown>): Promise<{ id: string; expected: Expected; path: string }> {
  const r = await handleCheckpointCreate({ title: "Pick", owner: "owner", phase: "p0", evidenceRefs: [], ...content }, "json", root);
  const data = JSON.parse(r.output).data as { id: string; expected: Expected };
  return { id: data.id, expected: data.expected, path: await ticketPath(root, data.id) };
}

/** The ticket's file, whichever naming form it has. */
async function ticketPath(root: string, displayId: string): Promise<string> {
  const dir = join(root, ".story", "tickets");
  for (const f of await readdir(dir)) {
    const t = JSON.parse(await readFile(join(dir, f), "utf-8")) as { id: string; displayId?: string };
    if (t.id === displayId || t.displayId === displayId) return join(dir, f);
  }
  throw new Error(`no ticket file for ${displayId}`);
}

function resolve(root: string, id: string, expected: Expected, extra: Record<string, unknown>) {
  return handleCheckpointResolve(id, { ...expected, rulingAttribution: "owner-direct", clientTaskId: "t567-shape", ...extra } as never, "json", root);
}

async function refusedWithNoWrite(root: string, path: string, run: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  const before = await readFile(path, "utf-8");
  await expect(run()).rejects.toThrow(pattern);
  expect(await readFile(path, "utf-8")).toBe(before);
  expect(await rulingFiles(root)).toEqual([]);
}

function rulingIdOf(out: { output: string }): string {
  return JSON.parse(out.output).data.rulingId as string;
}

describe("T-567 CK: checkpoint resolve takes the decision's question as the ruling's context", () => {
  it("CK1: a blank question is no context, so a short answer is refused", async () => {
    const root = await project(true);
    const cp = await checkpoint(root, { kind: "decision", question: "   " });
    await refusedWithNoWrite(root, cp.path, () => resolve(root, cp.id, cp.expected, { response: "sqlite" }), /ruling_context_required/);
  });

  it("CK2: an answer-shaped question is no context either", async () => {
    const root = await project(true);
    const cp = await checkpoint(root, { kind: "decision", question: "ok" });
    await refusedWithNoWrite(root, cp.path, () => resolve(root, cp.id, cp.expected, { response: "sqlite" }), /ruling_context_required/);
  });

  it("CK3: an explicit invalid context is judged, never replaced by the question", async () => {
    const root = await project(true);
    const cp = await checkpoint(root, { kind: "decision", question: "sqlite or pg for the event store?" });
    await refusedWithNoWrite(root, cp.path, () => resolve(root, cp.id, cp.expected, { response: "sqlite", context: "yes" }), /ruling_context_required/);
    await refusedWithNoWrite(root, cp.path, () => resolve(root, cp.id, cp.expected, { response: "sqlite", context: "" }), /ruling_context_required/);
  });

  it("CK4: a stale revision is refused before any question is read, and nothing is written", async () => {
    const root = await project(true);
    const cp = await checkpoint(root, { kind: "decision", question: "sqlite or pg for the event store?" });
    await handleCheckpointChange(cp.id, { ...cp.expected, kind: "decision", question: "sqlite or pg for the audit log?", evidenceRefs: [] }, "json", root);
    await refusedWithNoWrite(root, cp.path, () => resolve(root, cp.id, cp.expected, { response: "sqlite" }), /changed since you read it/);
  });

  it("CK5: asQuestion false skips only the question check; the context rule still holds", async () => {
    const root = await project(true);
    const acc = await checkpoint(root, { kind: "acceptance", criteria: "The importer handles the March export" });
    await refusedWithNoWrite(root, acc.path, () => resolve(root, acc.id, acc.expected, { response: "Why not?", artifactRef: "build-42", asQuestion: false }), /ruling_context_required/);
    const dec = await checkpoint(root, { kind: "decision", question: "sqlite or pg for the event store?" });
    await refusedWithNoWrite(root, dec.path, () => resolve(root, dec.id, dec.expected, { response: "Why not pg?" }), /ruling_text_question_shaped/);
    const out = await resolve(root, dec.id, dec.expected, { response: "Why not pg?", asQuestion: false });
    expect(narrativeOf(root, rulingIdOf(out))).toEqual({ context: "sqlite or pg for the event store?" });
  });

  it("CK6: only a decision's question counts; an acceptance's question is not the ruling's context", async () => {
    const root = await project(true);
    const acc = await checkpoint(root, { kind: "acceptance", criteria: "The importer handles the March export", question: "Does the importer pass on the March export?" });
    await refusedWithNoWrite(root, acc.path, () => resolve(root, acc.id, acc.expected, { response: "Approved.", artifactRef: "build-42" }), /ruling_context_required/);
  });

  it("CK7: the stored context is exactly the checkpoint's question", async () => {
    const root = await project(true);
    const question = "  sqlite or pg for the event store?  ";
    const cp = await checkpoint(root, { kind: "decision", question });
    const out = await resolve(root, cp.id, cp.expected, { response: "sqlite" });
    expect(narrativeOf(root, rulingIdOf(out))).toEqual({ context: question });
  });

  it("CK8: an explicit context wins over the question", async () => {
    const root = await project(true);
    const cp = await checkpoint(root, { kind: "decision", question: "sqlite or pg for the event store?" });
    const out = await resolve(root, cp.id, cp.expected, { response: "sqlite", context: "Which store backs the cache?" });
    expect(narrativeOf(root, rulingIdOf(out))).toEqual({ context: "Which store backs the cache?" });
  });

  it("CK9: context or asQuestion without a ruling is refused, not dropped", async () => {
    const root = await project(true);
    const cp = await checkpoint(root, { kind: "decision", question: "sqlite or pg for the event store?" });
    for (const extra of [{ context: "Which store?" }, { asQuestion: false }]) {
      const before = await readFile(cp.path, "utf-8");
      await expect(handleCheckpointResolve(cp.id, { ...cp.expected, response: "sqlite", ...extra }, "json", root)).rejects.toThrow(/apply only to a ruling/);
      expect(await readFile(cp.path, "utf-8")).toBe(before);
    }
  });
});

// --- surfaces -----------------------------------------------------------------

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;

function mcp(root: string): (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }> {
  const tools = new Map<string, Handler>();
  const server = { registerTool: (name: string, _c: unknown, h: Handler) => tools.set(name, h) };
  registerAllTools(server as never, root);
  return async (name, args) => {
    const r = await tools.get(name)!(args);
    return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
  };
}

async function cli(root: string, register: (y: ReturnType<typeof yargs>) => unknown, args: string[]): Promise<string> {
  const chunks: string[] = [];
  const origWrite = process.stdout.write;
  const origCwd = process.cwd();
  const origExit = process.exitCode;
  (process.stdout.write as unknown) = (chunk: string | Uint8Array) => { chunks.push(String(chunk)); return true; };
  try {
    process.chdir(root);
    process.exitCode = undefined;
    const parser = (register(yargs(args)) as ReturnType<typeof yargs>).exitProcess(false).fail(false);
    await parser.parseAsync();
  } finally {
    process.stdout.write = origWrite;
    process.chdir(origCwd);
    process.exitCode = origExit;
  }
  return chunks.join("");
}

const MCP_WHO = { attribution: "owner-direct", date: "2026-11-12", clientTaskId: "t567-shape" };

describe("T-567 S: asQuestion and the checkpoint context reach the handlers", () => {
  it("S5: the MCP schemas declare the new fields, so a real client's arguments are not stripped", () => {
    const shapes = new Map<string, Record<string, unknown>>();
    // An inputSchema is either a raw shape or a zod object carrying one.
    const shapeOf = (s: unknown): Record<string, unknown> => ((s as { shape?: Record<string, unknown> })?.shape ?? (s as Record<string, unknown>) ?? {});
    const server = { registerTool: (name: string, c: { inputSchema?: unknown }) => shapes.set(name, shapeOf(c.inputSchema)) };
    registerAllTools(server as never, process.cwd());
    for (const tool of ["storybloq_ruling_create", "storybloq_ruling_supersede", "storybloq_ruling_propose", "storybloq_checkpoint_resolve"]) {
      expect(Object.keys(shapes.get(tool)!), tool).toContain("asQuestion");
      expect(Object.keys(shapes.get(tool)!), tool).toContain("context");
    }
  });

  it("S1: MCP create, supersede and propose pass asQuestion through", async () => {
    const root = await project();
    const call = mcp(root);
    const ctx = { context: "What do we tell a user who asks about X?" };
    expect((await call("storybloq_ruling_create", { ...MCP_WHO, text: "Why X?", ...ctx })).isError).toBe(true);
    const created = await call("storybloq_ruling_create", { ...MCP_WHO, text: "Why X?", ...ctx, asQuestion: false });
    expect(created.isError, created.text).toBe(false);
    const id = /Created ruling (r-[0-9a-z]+)\./.exec(created.text)![1]!;
    expect((await call("storybloq_ruling_supersede", { ...MCP_WHO, id, text: "Why Y?", ...ctx })).isError).toBe(true);
    const sup = await call("storybloq_ruling_supersede", { ...MCP_WHO, id, text: "Why Y?", ...ctx, asQuestion: false });
    expect(sup.isError, sup.text).toBe(false);
    expect((await call("storybloq_ruling_propose", { ...MCP_WHO, text: "Why Z?", ...ctx })).isError).toBe(true);
    const prop = await call("storybloq_ruling_propose", { ...MCP_WHO, text: "Why Z?", ...ctx, asQuestion: false });
    expect(prop.isError, prop.text).toBe(false);
    expect(await rulingFiles(root)).toHaveLength(3);
  });

  it("S2: MCP checkpoint resolve passes context and asQuestion through", async () => {
    const root = await project(true);
    const call = mcp(root);
    const cp = await checkpoint(root, { kind: "decision", question: "sqlite or pg for the event store?" });
    const base = { id: cp.id, ...cp.expected, rulingAttribution: "owner-direct", clientTaskId: "t567-shape" };
    expect((await call("storybloq_checkpoint_resolve", { ...base, response: "Why not pg?" })).isError).toBe(true);
    const out = await call("storybloq_checkpoint_resolve", { ...base, response: "Why not pg?", asQuestion: false, context: "Which store backs the cache?" });
    expect(out.isError, out.text).toBe(false);
    const [file] = await rulingFiles(root);
    const stored = JSON.parse(await readFile(join(root, ".story", "rulings", file!), "utf-8")) as { narrative?: unknown };
    expect(stored.narrative).toEqual({ context: "Which store backs the cache?" });
  });

  it("S3: CLI ruling create, supersede and propose take --no-as-question", async () => {
    const root = await project();
    const ctx = ["--context", "What do we tell a user who asks about X?"];
    const who = ["--attribution", "owner-direct", "--date", "2026-11-12", "--client-task-id", "t567-shape", "--format", "json", ...ctx];
    expect(await cli(root, registerRulingCommand as never, ["ruling", "create", "--text", "Why X?", ...who])).toMatch(/ruling_text_question_shaped/);
    const created = JSON.parse(await cli(root, registerRulingCommand as never, ["ruling", "create", "--text", "Why X?", "--no-as-question", ...who])).data.id as string;
    await cli(root, registerRulingCommand as never, ["ruling", "supersede", created, "--text", "Why Y?", "--no-as-question", ...who]);
    await cli(root, registerRulingCommand as never, ["ruling", "propose", "--text", "Why Z?", "--no-as-question", ...who]);
    expect(await rulingFiles(root)).toHaveLength(3);
  });

  it("S4: CLI checkpoint resolve takes --context and --no-as-question", async () => {
    const root = await project(true);
    const cp = await checkpoint(root, { kind: "decision", question: "sqlite or pg for the event store?" });
    const args = [
      "checkpoint", "resolve", cp.id, "--generation", String(cp.expected.generation), "--revision", String(cp.expected.revision),
      "--digest", cp.expected.digest, "--response", "Why not pg?", "--ruling", "owner-direct", "--client-task-id", "t567-shape", "--format", "json",
    ];
    expect(await cli(root, registerCheckpointCommand as never, args)).toMatch(/ruling_text_question_shaped/);
    const out = await cli(root, registerCheckpointCommand as never, [...args, "--no-as-question", "--context", "Which store backs the cache?"]);
    const rulingId = JSON.parse(out).data.rulingId as string;
    expect(narrativeOf(root, rulingId)).toEqual({ context: "Which store backs the cache?" });
  });
});
