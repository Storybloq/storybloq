/**
 * ISS-1436 commit 3: a ruling that answers a checkpoint resolves it in the
 * same transaction, by `answers` or by a typed checkpoint-answer citation
 * (which also cites it). The ruling text is the response and its id the
 * rulingId; any refusal of the checkpoint part refuses the whole ruling and
 * writes nothing. A plain citation resolves nothing. I3: a dependent
 * unblocks through the update handler.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdtemp, rm, readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { loadProject } from "../../src/core/project-loader.js";
import { createCheckpoint, retireCheckpoint, resolveCheckpoint, type CheckpointContentInput, type ExpectedCheckpoint } from "../../src/core/checkpoint-lifecycle.js";
import { checkpointState, parseOwnerCheckpoint, type OwnerCheckpoint } from "../../src/core/owner-checkpoint.js";
import { handleTicketCreate, handleTicketUpdate } from "../../src/cli/commands/ticket.js";
import { handleRulingCreate, handleRulingPropose, handleRulingAccept } from "../../src/cli/commands/ruling.js";
import yargs from "yargs";
import { registerRulingCommand } from "../../src/cli/register.js";
import { registerAllTools } from "../../src/mcp/tools.js";
import { CHECKPOINT_SCHEMA_VERSION } from "../../src/core/errors.js";
import type { Ticket } from "../../src/models/ticket.js";

const ACTOR = "owner@example.test";
const saved: Record<string, string | undefined> = {};
let scratchHome: string;

beforeAll(async () => {
  scratchHome = await mkdtemp(join(tmpdir(), "iss1436-home-"));
  for (const k of ["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) saved[k] = process.env[k];
  process.env.HOME = scratchHome;
  process.env.GIT_CONFIG_GLOBAL = join(scratchHome, "gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(scratchHome, { recursive: true, force: true });
});

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function project(schema = CHECKPOINT_SCHEMA_VERSION): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "iss1436-"));
  dirs.push(dir);
  await initProject(dir, { name: "iss1436" });
  const path = join(dir, ".story", "config.json");
  const config = JSON.parse(await readFile(path, "utf-8"));
  config.schemaVersion = schema;
  await writeFile(path, JSON.stringify(config, null, 2) + "\n");
  return dir;
}

async function ticketOnDisk(dir: string, id: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(dir, ".story", "tickets", `${id}.json`), "utf-8"));
}

function checkpointOf(t: object): OwnerCheckpoint {
  const p = parseOwnerCheckpoint(t);
  if (p.kind !== "ok") throw new Error(`not a readable checkpoint: ${p.kind}`);
  return p.checkpoint;
}

const expectedOf = (t: object): ExpectedCheckpoint => {
  const cp = checkpointOf(t);
  return { generation: cp.generation, revision: cp.revision, digest: cp.digest };
};

const FUTURE = "2099-06-30T09:00:00-07:00";
const FUTURE_UTC = "2099-06-30T16:00:00.000Z";
const DECISION = { kind: "decision" as const, question: "Ship the new onboarding?", evidenceRefs: ["plan.md"] };
const GUIDED: CheckpointContentInput = { ...DECISION, recommendation: "Ship it behind a flag", defaultOnSilence: "Ship behind the flag", dueAt: FUTURE };

async function newCheckpoint(dir: string, content: CheckpointContentInput = GUIDED, evidenceMode?: "immutable"): Promise<Ticket> {
  return createCheckpoint(dir, { title: "Owner decision", description: "", phase: "p0", owner: "owner", content, actor: ACTOR, ...(evidenceMode ? { evidenceMode } : {}) });
}


const PEN = "pen-task-1436";
const DECIDE: CheckpointContentInput = { kind: "decision", question: "Ship it?", evidenceRefs: [] };
const RULE = { text: "Ship it behind the flag", attribution: "owner-direct", date: "2026-12-06", scopeTags: [] as string[], clientTaskId: PEN, actor: ACTOR };

async function cpIn(dir: string, content: CheckpointContentInput = DECIDE): Promise<Ticket> {
  return createCheckpoint(dir, { title: "Owner decision", description: "", phase: "p0", owner: "owner", content, actor: ACTOR });
}
const answerOf = (t: object, artifactRef?: string) => ({ id: (t as Ticket).id, ...expectedOf(t), ...(artifactRef ? { artifactRef } : {}) });
const rulingFiles = async (dir: string) => (existsSync(join(dir, ".story", "rulings")) ? (await readdir(join(dir, ".story", "rulings"))).sort() : []);
const disk = async (dir: string, id: string) => JSON.parse(await readFile(join(dir, ".story", "tickets", `${id}.json`), "utf-8")) as Record<string, unknown>;
const loaded = async (dir: string, id: string) => (await loadProject(dir)).state.tickets.find((t) => t.id === id)!;
const createdId = (out: string) => (JSON.parse(out) as { data: { id: string } }).data.id;

describe("a ruling that answers a checkpoint", () => {
  it("R1: --answers resolves it in one transaction: the ruling text is the response and its id the rulingId", async () => {
    const dir = await project();
    const t = await cpIn(dir);
    const out = await handleRulingCreate({ ...RULE, answers: answerOf(t) }, "json", dir);
    const rid = createdId(out.output);
    const cp = checkpointOf(await disk(dir, t.id));
    expect(cp.resolution).toMatchObject({ response: RULE.text, rulingId: rid, respondedBy: ACTOR });
    expect(cp.resolution?.appliedByDefault).toBeUndefined();
    expect(checkpointState(await loaded(dir, t.id))).toBe("approved");
    expect(await rulingFiles(dir)).toHaveLength(1);
    expect((await disk(dir, t.id)).citesRulings ?? []).toEqual([]);
  });

  it("R2: a typed checkpoint-answer cite resolves it AND cites it, in one write of the ticket", async () => {
    const dir = await project();
    const t = await cpIn(dir);
    const out = await handleRulingCreate({ ...RULE, citesAnswers: [answerOf(t)] }, "json", dir);
    const rid = createdId(out.output);
    const raw = await disk(dir, t.id);
    expect(checkpointOf(raw).resolution).toMatchObject({ response: RULE.text, rulingId: rid });
    expect(raw.citesRulings).toEqual([rid]);
  });

  it("R3: a stale triple refuses the whole ruling: no ruling file, no ticket change, other cites untouched", async () => {
    const dir = await project();
    const t = await cpIn(dir);
    const other = JSON.parse((await handleTicketCreate({ title: "Other", type: "task", phase: "p0", description: "", blockedBy: [], parentTicket: null }, "json", dir)).output).data.id as string;
    const stale = { ...answerOf(t), revision: expectedOf(t).revision + 5 };
    const before = [await disk(dir, t.id), await disk(dir, other)];
    await expect(handleRulingCreate({ ...RULE, answers: stale, cites: [other] }, "json", dir)).rejects.toThrow();
    expect(await rulingFiles(dir)).toEqual([]);
    expect([await disk(dir, t.id), await disk(dir, other)]).toEqual(before);
  });

  it("R4: an answered or retired checkpoint is not_pending, and nothing is written", async () => {
    const dir = await project();
    const t = await cpIn(dir);
    const { ticket: answered } = await resolveCheckpoint(dir, t.id, expectedOf(t), { response: "yes", actor: ACTOR });
    await expect(handleRulingCreate({ ...RULE, answers: answerOf(answered) }, "json", dir)).rejects.toThrow(/^not_pending: .*already answered/);
    const r = await cpIn(dir);
    const retired = await retireCheckpoint(dir, r.id, expectedOf(r), "dropped", ACTOR);
    await expect(handleRulingCreate({ ...RULE, answers: answerOf(retired) }, "json", dir)).rejects.toThrow(/^not_pending: .*retired/);
    expect(await rulingFiles(dir)).toEqual([]);
  });

  it("R5: an acceptance answered without its artifact is refused; with it, it resolves carrying the artifact", async () => {
    const dir = await project();
    const t = await cpIn(dir, { kind: "acceptance", criteria: "Screens match", evidenceRefs: ["s.png"] });
    await expect(handleRulingCreate({ ...RULE, answers: answerOf(t) }, "json", dir)).rejects.toThrow(/name the reviewed artifact/);
    expect(await rulingFiles(dir)).toEqual([]);
    await handleRulingCreate({ ...RULE, answers: answerOf(t, "s.png") }, "json", dir);
    expect(checkpointOf(await disk(dir, t.id)).resolution).toMatchObject({ artifactRef: "s.png" });
  });

  it("R6: two answers on one checkpoint are refused, same triple or different, and nothing is written", async () => {
    const dir = await project();
    const t = await cpIn(dir);
    await expect(handleRulingCreate({ ...RULE, answers: answerOf(t), citesAnswers: [answerOf(t)] }, "json", dir)).rejects.toThrow(/^answers_duplicate: /);
    await expect(handleRulingCreate({ ...RULE, citesAnswers: [answerOf(t), { ...answerOf(t), revision: 99 }] }, "json", dir)).rejects.toThrow(/^answers_duplicate: /);
    expect(await rulingFiles(dir)).toEqual([]);
    expect(checkpointOf(await disk(dir, t.id)).resolution).toBeUndefined();
  });

  it("R7: a plain cite of a checkpoint resolves nothing", async () => {
    const dir = await project();
    const t = await cpIn(dir);
    const out = await handleRulingCreate({ ...RULE, cites: [t.id] }, "json", dir);
    const raw = await disk(dir, t.id);
    expect(raw.citesRulings).toEqual([createdId(out.output)]);
    expect(checkpointOf(raw).resolution).toBeUndefined();
    expect(checkpointState(await loaded(dir, t.id))).toBe("pending");
  });

  it("I3: a dependent is refused before, and completes after a ruling answers its checkpoint", async () => {
    const dir = await project();
    const t = await cpIn(dir);
    const dep = JSON.parse((await handleTicketCreate({ title: "Dependent", type: "task", phase: "p0", description: "", blockedBy: [t.id], parentTicket: null }, "json", dir)).output).data.id as string;
    await expect(handleTicketUpdate(dep, { status: "complete" }, "json", dir)).rejects.toThrow(new RegExp(t.id));
    await handleRulingCreate({ ...RULE, answers: answerOf(t) }, "json", dir);
    await handleTicketUpdate(dep, { status: "complete" }, "json", dir);
    expect((await loaded(dir, dep)).status).toBe("complete");
  });
});

describe("a proposal that answers a checkpoint", () => {
  const BASE = { attribution: "owner-direct", date: "2026-12-06", scopeTags: [] as string[], clientTaskId: PEN };
  const accept = (dir: string, p: { id: string; revision: string }) =>
    handleRulingAccept(p.id, { revision: p.revision, attribution: "owner-direct", date: "2026-12-07", clientTaskId: PEN }, "json", dir);

  it("R8a: proposing resolves nothing; the accept resolves it with the proposal's text, and cites it", async () => {
    const dir = await project();
    const t = await cpIn(dir);
    const p = JSON.parse((await handleRulingPropose({ ...BASE, text: "Ship it", citesAnswers: [answerOf(t)] }, "json", dir)).output).data;
    expect(checkpointOf(await disk(dir, t.id)).resolution).toBeUndefined();
    expect(p.proposedAnswers).toEqual([answerOf(t)]);
    await accept(dir, p);
    const raw = await disk(dir, t.id);
    expect(checkpointOf(raw).resolution).toMatchObject({ response: "Ship it", rulingId: p.id });
    expect(raw.citesRulings).toEqual([p.id]);
  });

  it("R8b: a triple stale at accept refuses the accept; the proposal stays proposed and nothing is written", async () => {
    const dir = await project();
    const t = await cpIn(dir);
    const p = JSON.parse((await handleRulingPropose({ ...BASE, text: "Ship it", citesAnswers: [answerOf(t)] }, "json", dir)).output).data;
    await resolveCheckpoint(dir, t.id, expectedOf(t), { response: "answered directly", actor: ACTOR });
    const before = [await disk(dir, t.id), await readFile(join(dir, ".story", "rulings", `${p.id}.json`), "utf-8")];
    await expect(accept(dir, p)).rejects.toThrow(/changed since you read it/);
    expect([await disk(dir, t.id), await readFile(join(dir, ".story", "rulings", `${p.id}.json`), "utf-8")]).toEqual(before);
  });

  it("R8c: an unannotated proposal for a checkpoint resolves nothing at accept", async () => {
    const dir = await project();
    const t = await cpIn(dir);
    const p = JSON.parse((await handleRulingPropose({ ...BASE, text: "Ship it", proposedFor: [t.id] }, "json", dir)).output).data;
    await accept(dir, p);
    const raw = await disk(dir, t.id);
    expect(raw.citesRulings).toEqual([p.id]);
    expect(checkpointOf(raw).resolution).toBeUndefined();
  });

  it("R8d: the answers are part of the revision, and a proposal stale when proposed is refused", async () => {
    const dir = await project();
    const t = await cpIn(dir);
    const plain = JSON.parse((await handleRulingPropose({ ...BASE, text: "Ship it", proposedFor: [t.id] }, "json", dir)).output).data;
    const typed = JSON.parse((await handleRulingPropose({ ...BASE, text: "Ship it", citesAnswers: [answerOf(t)] }, "json", dir)).output).data;
    expect(typed.revision).not.toBe(plain.revision);
    await expect(handleRulingPropose({ ...BASE, text: "Ship it", citesAnswers: [{ ...answerOf(t), revision: 9 }] }, "json", dir)).rejects.toThrow();
  });
});

async function runRulingCli(root: string, args: string[]): Promise<string> {
  const chunks: string[] = [];
  const origWrite = process.stdout.write;
  const origCwd = process.cwd();
  const origExit = process.exitCode;
  (process.stdout.write as unknown) = (chunk: string | Uint8Array) => { chunks.push(String(chunk)); return true; };
  try {
    process.chdir(root);
    process.exitCode = undefined;
    await registerRulingCommand(yargs(args)).exitProcess(false).fail(false).parseAsync();
  } finally {
    process.stdout.write = origWrite;
    process.chdir(origCwd);
    process.exitCode = origExit;
  }
  return chunks.join("");
}
type McpHandler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
function mcpTool(root: string, name: string): McpHandler {
  const tools = new Map<string, McpHandler>();
  registerAllTools({ registerTool: (n: string, _s: unknown, h: McpHandler) => { tools.set(n, h); } } as never, root);
  return tools.get(name)!;
}
const cliTriple = (a: ReturnType<typeof answerOf>) => ["--answers", a.id, "--answers-generation", String(a.generation), "--answers-revision", String(a.revision), "--answers-digest", a.digest];
const ACCEPTANCE: CheckpointContentInput = { kind: "acceptance", criteria: "Screens match", evidenceRefs: ["s.png"] };

describe("CLI and MCP parity (R9)", () => {
  const head = ["ruling", "create", "--text", "Ship it", "--attribution", "owner-direct", "--date", "2026-12-06", "--client-task-id", PEN, "--format", "json"];

  it("R9a: CLI --answers with --answers-artifact and MCP answers with artifactRef record the same resolution", async () => {
    const dir = await project();
    const a = await cpIn(dir, ACCEPTANCE);
    const b = await cpIn(dir, ACCEPTANCE);
    const cliOut = JSON.parse(await runRulingCli(dir, [...head, ...cliTriple(answerOf(a)), "--answers-artifact", "s.png"])).data.id as string;
    const res = await mcpTool(dir, "storybloq_ruling_create")({ text: "Ship it", attribution: "owner-direct", date: "2026-12-06", clientTaskId: PEN, answers: answerOf(b, "s.png") });
    const mcpOut = /r-[0-9a-z]{16}/.exec(res.content[0]!.text)![0];
    const shape = (raw: Record<string, unknown>) => { const r = checkpointOf(raw).resolution!; return { response: r.response, artifactRef: r.artifactRef, kind: typeof r.rulingId }; };
    expect(checkpointOf(await disk(dir, a.id)).resolution?.rulingId).toBe(cliOut);
    expect(checkpointOf(await disk(dir, b.id)).resolution?.rulingId).toBe(mcpOut);
    expect(shape(await disk(dir, a.id))).toEqual(shape(await disk(dir, b.id)));
    expect(shape(await disk(dir, a.id))).toEqual({ response: "Ship it", artifactRef: "s.png", kind: "string" });
  });

  it("R9b: CLI --cites-answer and an MCP checkpoint-answer cite both answer and cite; an artifact path may hold a colon", async () => {
    const dir = await project();
    const a = await cpIn(dir, { kind: "acceptance", criteria: "c", evidenceRefs: ["d:/s.png"] });
    const b = await cpIn(dir);
    const ea = answerOf(a);
    const cliId = JSON.parse(await runRulingCli(dir, [...head, "--cites-answer", `${ea.id}:${ea.generation}:${ea.revision}:${ea.digest}:d:/s.png`])).data.id as string;
    const eb = answerOf(b);
    const res = await mcpTool(dir, "storybloq_ruling_create")({ text: "Ship it", attribution: "owner-direct", date: "2026-12-06", clientTaskId: PEN, cites: [{ ref: eb.id, kind: "checkpoint-answer", generation: eb.generation, revision: eb.revision, digest: eb.digest }] });
    const mcpId = /r-[0-9a-z]{16}/.exec(res.content[0]!.text)![0];
    expect(checkpointOf(await disk(dir, a.id)).resolution).toMatchObject({ rulingId: cliId, artifactRef: "d:/s.png" });
    expect((await disk(dir, a.id)).citesRulings).toEqual([cliId]);
    expect(checkpointOf(await disk(dir, b.id)).resolution).toMatchObject({ rulingId: mcpId });
    expect((await disk(dir, b.id)).citesRulings).toEqual([mcpId]);
  });

  it("R9c: --answers without its state flags, or a state flag without --answers, or a malformed --cites-answer, is refused by name and writes nothing", async () => {
    const dir = await project();
    const t = await cpIn(dir);
    const e = answerOf(t);
    expect(await runRulingCli(dir, [...head, "--answers", e.id])).toMatch(/--answers needs --answers-generation/);
    expect(await runRulingCli(dir, [...head, "--answers-digest", e.digest])).toMatch(/go with --answers/);
    expect(await runRulingCli(dir, [...head, "--cites-answer", `${e.id}:x:1:${e.digest}`])).toMatch(/--cites-answer .*expected <id>:<generation>/);
    expect(await rulingFiles(dir)).toEqual([]);
  });

  it("R9d: CLI propose --cites-answer stores the answer; accept resolves it", async () => {
    const dir = await project();
    const t = await cpIn(dir);
    const e = answerOf(t);
    const p = JSON.parse(await runRulingCli(dir, ["ruling", "propose", "--text", "Ship it", "--attribution", "owner-direct", "--date", "2026-12-06", "--client-task-id", PEN, "--format", "json", "--cites-answer", `${e.id}:${e.generation}:${e.revision}:${e.digest}`])).data;
    expect(p.proposedAnswers).toEqual([e]);
    await handleRulingAccept(p.id, { revision: p.revision, attribution: "owner-direct", date: "2026-12-07", clientTaskId: PEN }, "json", dir);
    expect(checkpointOf(await disk(dir, t.id)).resolution).toMatchObject({ rulingId: p.id });
  });
});
