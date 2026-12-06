/**
 * T-567 port, H1 (Codex, group 3): a proposal to supersede ruling R cannot be
 * accepted once R has ended (spent, or expired by date) between propose and
 * accept. The explicit supersede of an ended ruling stays permitted.
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  handleRulingCreate, handleRulingPropose, handleRulingAccept, handleRulingComplete, handleRulingExpire, handleRulingSupersede,
} from "../../../src/cli/commands/ruling.js";
import { loadRulingsSafe } from "../../../src/core/ruling-loader.js";
import { payloadDigest } from "../../../src/core/ruling-lifecycle.js";
import { initProject } from "../../../src/core/init.js";
import { CliValidationError } from "../../../src/cli/helpers.js";

const tmpDirs: string[] = [];
afterEach(async () => {
  for (const d of tmpDirs) await rm(d, { recursive: true, force: true });
  tmpDirs.length = 0;
});

const TASK = "test-session-1";
const BASE = { attribution: "owner-direct", date: "2026-09-21", clientTaskId: TASK, context: "How should background jobs carry request ids?" };

async function setup(): Promise<{ root: string; target: string; proposal: string }> {
  const root = await mkdtemp(join(tmpdir(), "ruling-accept-ended-"));
  tmpDirs.push(root);
  await initProject(root, { name: "test" });
  const c = await handleRulingCreate({ ...BASE, text: "Background jobs carry the request id of the call that queued them", scopeTags: ["jobs"] }, "json", root);
  const target = JSON.parse(c.output).data.id as string;
  const p = await handleRulingPropose({ ...BASE, text: "Background jobs carry a fresh trace id linked to the queuing call", scopeTags: ["jobs"], proposesToSupersede: target }, "json", root);
  const proposal = JSON.parse(p.output).data.id as string;
  return { root, target, proposal };
}

async function snapshot(root: string): Promise<string> {
  const dir = join(root, ".story", "rulings");
  const names = (await readdir(dir)).sort();
  return (await Promise.all(names.map(async (n) => `${n}\n${await readFile(join(dir, n), "utf-8")}`))).join("\n--\n");
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf-8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
}

/** The ledger bytes, the index and HEAD: everything a refused accept must leave alone. */
async function state(root: string): Promise<string> {
  return [await snapshot(root), git(root, "rev-parse", "HEAD"), git(root, "ls-files", "--stage"), git(root, "status", "--porcelain")].join("\n==\n");
}

async function committed(root: string): Promise<void> {
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "fixture");
}

async function patch(root: string, id: string, fields: Record<string, unknown>): Promise<void> {
  const p = join(root, ".story", "rulings", `${id}.json`);
  await writeFile(p, JSON.stringify({ ...JSON.parse(await readFile(p, "utf-8")), ...fields }, null, 2) + "\n");
}

async function accept(root: string, id: string) {
  const revision = payloadDigest(loadRulingsSafe(root).rulings.find((r) => r.id === id)!);
  return handleRulingAccept(id, { revision, attribution: "owner-direct", date: "2026-09-22", clientTaskId: TASK }, "json", root);
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(CliValidationError); return (e as Error).message; }
  throw new Error("expected a refusal");
}

describe("H1: accepting a proposal whose supersedes target has ended", () => {
  it("refuses when the target was completed (spent) between propose and accept, and writes nothing", async () => {
    const { root, target, proposal } = await setup();
    await handleRulingComplete(target, { reason: "the migration shipped", clientTaskId: TASK }, "json", root);
    await committed(root);
    const before = await state(root);
    expect(await refusal(accept(root, proposal))).toContain(target);
    expect(await state(root)).toBe(before);
  });

  it("refuses when the target was expired between propose and accept, and writes nothing", async () => {
    const { root, target, proposal } = await setup();
    await handleRulingExpire(target, { reason: "the window closed", clientTaskId: TASK }, "json", root);
    await committed(root);
    const before = await state(root);
    expect(await refusal(accept(root, proposal))).toContain(target);
    expect(await state(root)).toBe(before);
  });

  it("refuses when the target's expiresOn passed between propose and accept (expired by date, no recorded ending), and writes nothing", async () => {
    const { root, target, proposal } = await setup();
    await patch(root, target, { expiresOn: "2026-01-01" });
    await committed(root);
    const before = await state(root);
    expect(await refusal(accept(root, proposal))).toContain(target);
    expect(await state(root)).toBe(before);
  });

  it("still lets an ended ruling be superseded explicitly", async () => {
    const { root, target } = await setup();
    await handleRulingComplete(target, { reason: "the migration shipped", clientTaskId: TASK }, "json", root);
    const sup = await handleRulingSupersede(target, { ...BASE, text: "Background jobs carry a fresh trace id that links back to the queuing call", scopeTags: ["jobs"] }, "json", root);
    expect(JSON.parse(sup.output).data.supersedes ?? JSON.parse(sup.output).data.id).toBeTruthy();
    expect(loadRulingsSafe(root).rulings.some((r) => r.supersedes === target)).toBe(true);
  });

  it("still accepts when the target is live", async () => {
    const { root, proposal } = await setup();
    const out = JSON.parse((await accept(root, proposal)).output).data;
    expect(out.status ?? out.ruling?.status).toBe("accepted");
  });
});
