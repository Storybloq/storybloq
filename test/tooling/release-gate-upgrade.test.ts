/**
 * T-570 slice 2 part A: the R16 engine (inventory, per-operation
 * expectations, refusal integrity, the 1.16.0 identity probe, the verdict)
 * and the scenario environment constructor. Temp directories only.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScenario, disposeScenario, runInScenarioEnv, scenarioEnv, writeShim, type Scenario } from "../../scripts/release-gate/isolate.js";
import {
  checkExpectation, cliRefusal, inventoryDiff, mcpRefusal, parseGitMergeConfig, rowUpgradeSteps, sb1160Identity, takeInventory, type Inventory, type Step,
} from "../../scripts/release-gate/upgrade.js";

const dirs: string[] = [];
const scenarios: Scenario[] = [];
afterEach(() => {
  for (const s of scenarios.splice(0)) disposeScenario(s);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "release-gate-upgrade-"));
  dirs.push(d);
  return d;
};
const put = (board: string, rel: string, content: unknown) => {
  mkdirSync(join(board, rel, ".."), { recursive: true });
  writeFileSync(join(board, rel), typeof content === "string" ? content : JSON.stringify(content, null, 2));
};
const noGit = () => ({});
const board = () => {
  const b = tmp();
  put(b, ".story/config.json", { version: 2, project: "p", "x-gate-unknown": { keep: [1, 2] } });
  put(b, ".story/tickets/T-002.json", { id: "T-002", title: "two", status: "open", "x-gate-field": "kept" });
  put(b, ".story/notes/N-001.json", { id: "N-001", content: "n" });
  put(b, ".story/.gitattributes", "# storybloq-checkpoint-begin\n.story/checkpoints/*.json merge=x\n# storybloq-checkpoint-end\n");
  return b;
};
const ok = (s = "") => ({ status: 0, stdout: s, stderr: "" });

describe("inventory and expectations (U1)", () => {
  it("an untouched board is equal; a change to an unlisted file is named", () => {
    const b = board();
    const before = takeInventory(b, noGit);
    expect(inventoryDiff(before, takeInventory(b, noGit))).toEqual([]);
    put(b, ".story/notes/N-001.json", { id: "N-001", content: "changed" });
    expect(inventoryDiff(before, takeInventory(b, noGit))).toEqual([".story/notes/N-001.json changed, and no change to it is expected"]);
  });

  it("a listed change: exactly the permitted fields to their values; another field or a dropped unknown key is a problem", () => {
    const b = board();
    const before = takeInventory(b, noGit);
    const exp = { changes: [{ file: ".story/tickets/T-002.json", fields: { status: "inprogress", updatedDate: (v: unknown) => v === "2026-12-08" } }] };
    put(b, ".story/tickets/T-002.json", { id: "T-002", title: "two", status: "inprogress", "x-gate-field": "kept", updatedDate: "2026-12-08" });
    expect(checkExpectation(before, takeInventory(b, noGit), exp, () => null)).toEqual([]);
    put(b, ".story/tickets/T-002.json", { id: "T-002", title: "renamed", status: "inprogress", updatedDate: "2026-12-08" });
    const p = checkExpectation(before, takeInventory(b, noGit), exp, () => null);
    expect(p).toContain('.story/tickets/T-002.json: title changed ("two" -> "renamed"), and only status, updatedDate may');
    expect(p).toContain('.story/tickets/T-002.json: x-gate-field changed ("kept" -> undefined), and only status, updatedDate may');
    put(b, ".story/tickets/T-002.json", { id: "T-002", title: "two", status: "complete", "x-gate-field": "kept", updatedDate: "2026-12-08" });
    expect(checkExpectation(before, takeInventory(b, noGit), exp, () => null)).toEqual(['.story/tickets/T-002.json: status is "complete", expected "inprogress"']);
  });

  it("creates: exactly the expected count, each checked; an unexpected new file or a removal is a problem", () => {
    const b = board();
    const before = takeInventory(b, noGit);
    const exp = { creates: [{ dir: ".story/notes", count: 1, check: (j: unknown) => ((j as { content?: string }).content === "hello" ? null : "wrong content") }] };
    put(b, ".story/notes/n-abc.json", { id: "n-abc", content: "hello" });
    expect(checkExpectation(before, takeInventory(b, noGit), exp, () => null)).toEqual([]);
    put(b, ".story/notes/n-def.json", { id: "n-def", content: "again" });
    expect(checkExpectation(before, takeInventory(b, noGit), exp, () => null)).toEqual([".story/notes: 2 new file(s), expected 1", ".story/notes/n-def.json: wrong content"]);
    put(b, ".story/issues/i-x.json", {});
    rmSync(join(b, ".story/notes/N-001.json"));
    const p = checkExpectation(before, takeInventory(b, noGit), exp, () => null);
    expect(p).toContain(".story/notes/N-001.json was removed");
    expect(p).toContain(".story/issues/i-x.json was created, and no create there is expected");
  });

  it("text and git-config expectations: the listed keys to their values, every other key unchanged", () => {
    const b = board();
    let git: Record<string, string> = { "merge.storybloq.driver": "v5" };
    const before = takeInventory(b, () => git);
    git = { "merge.storybloq.driver": "v5", "merge.storybloq-journeys.driver": "storybloq merge-driver --protocol 6 %O %A %B %P" };
    const exp = { gitConfig: { "merge.storybloq-journeys.driver": "storybloq merge-driver --protocol 6 %O %A %B %P" } };
    expect(checkExpectation(before, takeInventory(b, () => git), exp, () => null)).toEqual([]);
    git = { "merge.storybloq.driver": "v4" };
    expect(checkExpectation(before, takeInventory(b, () => git), exp, () => null)).toEqual([
      'git config merge.storybloq.driver changed ("v5" -> "v4")',
      'git config merge.storybloq-journeys.driver is missing, expected "storybloq merge-driver --protocol 6 %O %A %B %P"',
    ]);
    put(b, ".story/.gitattributes", "changed\n");
    const textExp = { text: { ".story/.gitattributes": (_b: string | null, a: string) => (a.includes("# storybloq-journey-begin") ? null : "no journey block") } };
    expect(checkExpectation(before, takeInventory(b, () => ({ "merge.storybloq.driver": "v5" })), textExp, (rel) => readFileSync(join(b, rel), "utf-8"))).toEqual(["no journey block"]);
  });

  it("git merge config: a missing section is empty, a no-exit or other error is unreadable (null)", () => {
    expect(parseGitMergeConfig(ok("merge.a.driver x y\nmerge.a.name n\n"))).toEqual({ "merge.a.driver": "x y", "merge.a.name": "n" });
    expect(parseGitMergeConfig({ status: 1, stdout: "", stderr: "" })).toEqual({});
    expect(parseGitMergeConfig({ status: 128, stdout: "", stderr: "fatal" })).toBeNull();
    expect(parseGitMergeConfig({ status: null, stdout: "", stderr: "", error: "ETIMEDOUT: x" })).toBeNull();
  });
});

describe("refusal integrity (U2) and the 1.16.0 probe (U7)", () => {
  const P = /journey writes are not ready on this team board/;
  it("a CLI refusal must complete, not succeed, and carry the text; a timeout is INCOMPLETE", () => {
    expect(cliRefusal({ status: 1, stdout: "", stderr: "Error: journey writes are not ready on this team board: x" }, P)).toBeNull();
    expect(cliRefusal(ok(), P)).toMatchObject({ status: "FAIL", reason: expect.stringMatching(/SUCCEEDED/) });
    expect(cliRefusal({ status: 1, stdout: "", stderr: "Error: something else" }, P)).toMatchObject({ status: "FAIL" });
    expect(cliRefusal({ status: 143, stdout: "", stderr: "", error: "ETIMEDOUT: x" }, P)).toMatchObject({ status: "INCOMPLETE" });
    expect(cliRefusal({ status: null, stdout: "", stderr: "" }, P)).toMatchObject({ status: "INCOMPLETE" });
  });

  it("an MCP refusal is a completed isError response with the text; a transport failure is INCOMPLETE", () => {
    expect(mcpRefusal({ kind: "response", isError: true, text: "journey writes are not ready on this team board: y" }, P)).toBeNull();
    expect(mcpRefusal({ kind: "response", isError: false, text: "ok" }, P)).toMatchObject({ status: "FAIL" });
    expect(mcpRefusal({ kind: "response", isError: true, text: "other" }, P)).toMatchObject({ status: "FAIL" });
    expect(mcpRefusal({ kind: "transport", reason: "closed" }, P)).toMatchObject({ status: "INCOMPLETE" });
  });

  it("the 1.16.0 identity: version 1.16.0 AND a completed exit 2 with the protocol 6 message", () => {
    const p6 = { status: 2, stdout: "", stderr: "storybloq merge-driver: merge-driver protocol 6 is not supported by this build (supports 4 and 5); update storybloq" };
    expect(sb1160Identity(ok("1.16.0\n"), p6)).toBeNull();
    expect(sb1160Identity(ok("1.20.0\n"), p6)).toMatch(/not 1\.16\.0/);
    expect(sb1160Identity(ok("1.16.0\n"), { ...p6, status: 1 })).toMatch(/exited 1, not 2/);
    expect(sb1160Identity(ok("1.16.0\n"), { ...p6, stderr: "unknown command" })).toMatch(/without the 'protocol 6 is not supported'/);
    expect(sb1160Identity(ok("1.16.0\n"), { status: null, stdout: "", stderr: "", error: "ETIMEDOUT: x" })).toMatch(/did not complete/);
    expect(sb1160Identity({ status: null, stdout: "", stderr: "" }, p6)).toMatch(/did not complete/);
  });
});

describe("the verdict", () => {
  const pass = (name: string, kind: Step["kind"] = "candidate"): Step => ({ name, kind, run: () => ({ ok: true, detail: "ok" }) });
  it("all steps pass: PASS with a line each; a prerequisite problem is INCOMPLETE and runs nothing", async () => {
    expect(await rowUpgradeSteps(null, [pass("a", "fixture"), pass("b")])).toEqual({ id: "R16", status: "PASS", detail: ["a: ok", "b: ok"] });
    let ran = 0;
    const r = await rowUpgradeSteps("no --sb1160", [{ name: "x", kind: "fixture", run: () => (ran++, { ok: true, detail: "" }) }]);
    expect(r).toEqual({ id: "R16", status: "INCOMPLETE", detail: ["prerequisite: no --sb1160"] });
    expect(ran).toBe(0);
  });

  it("a fixture step failing is INCOMPLETE even when it says FAIL; a candidate failure FAILs and stops; a throw is INCOMPLETE", async () => {
    const bad = (kind: Step["kind"], status: "FAIL" | "INCOMPLETE"): Step => ({ name: "s", kind, run: () => ({ ok: false, status, detail: "d" }) });
    expect((await rowUpgradeSteps(null, [bad("fixture", "FAIL")])).status).toBe("INCOMPLETE");
    let after = 0;
    const r = await rowUpgradeSteps(null, [bad("candidate", "FAIL"), { name: "later", kind: "candidate", run: () => (after++, { ok: true, detail: "" }) }]);
    expect(r).toEqual({ id: "R16", status: "FAIL", detail: ["FAIL s: d"] });
    expect(after).toBe(0);
    expect((await rowUpgradeSteps(null, [bad("candidate", "INCOMPLETE")])).status).toBe("INCOMPLETE");
    expect(await rowUpgradeSteps(null, [{ name: "t", kind: "candidate", run: () => { throw new Error("boom"); } }])).toMatchObject({ status: "INCOMPLETE", detail: ["t: threw: boom"] });
  });
});

describe("the scenario environment (U4)", () => {
  const scenario = () => {
    const s = createScenario("upgrade");
    scenarios.push(s);
    return s;
  };

  it("PATH and CODEX_HOME point inside the scenario; a directory outside (or a link out) is refused; the env is frozen", () => {
    const s = scenario();
    const shim = join(s.root, "shim");
    const home = join(s.root, "codex-home");
    mkdirSync(shim);
    mkdirSync(home);
    const env = scenarioEnv(s, { shimDir: shim, clientHome: home });
    expect(env.PATH!.split(":")).toEqual([expect.stringMatching(/\/shim$/), "/usr/bin", "/bin"]);
    expect(env.CODEX_HOME).toMatch(/\/codex-home$/);
    expect(Object.isFrozen(env)).toBe(true);
    const outside = tmp();
    expect(() => scenarioEnv(s, { shimDir: outside })).toThrow(/not inside the scenario/);
    symlinkSync(outside, join(s.root, "escape"));
    expect(() => scenarioEnv(s, { shimDir: join(s.root, "escape") })).toThrow(/not inside the scenario/);
    expect(() => scenarioEnv(s, { shimDir: s.root })).toThrow(/not inside the scenario/);
  });

  it("only a branded environment of THIS scenario runs; redirecting extras are refused", () => {
    const s = scenario();
    const other = scenario();
    mkdirSync(join(s.root, "shim"));
    const env = scenarioEnv(s, { shimDir: join(s.root, "shim") });
    expect(() => runInScenarioEnv(s, { ...env }, "/bin/echo", [], { cwd: s.root, node: false })).toThrow(/not made by scenarioEnv/);
    expect(() => runInScenarioEnv(other, env, "/bin/echo", [], { cwd: s.root, node: false })).toThrow(/not made by scenarioEnv/);
    for (const k of ["PATH", "HOME", "CODEX_HOME", "GIT_DIR", "XDG_CONFIG_HOME", "NODE_OPTIONS"]) {
      expect(() => runInScenarioEnv(s, env, "/bin/echo", [], { cwd: s.root, node: false, extraEnv: { [k]: "/x" } })).toThrow(/may not set/);
    }
    const r = runInScenarioEnv(s, env, "/usr/bin/env", [], { cwd: s.root, node: false });
    expect(r.stdout).toContain(`HOME=${s.home}`);
  });

  it("a shim runs its target under the absolute node and logs each call; a missing command does not fall through to a real one", () => {
    const s = scenario();
    const shim = join(s.root, "shim");
    const target = join(s.root, "target.mjs");
    writeFileSync(target, "process.stdout.write('ran ' + process.argv.slice(2).join(' '));");
    const log = join(s.root, "shim-log.jsonl");
    writeShim(s, shim, "fake", target, log);
    const env = scenarioEnv(s, { shimDir: shim });
    const r = runInScenarioEnv(s, env, "/bin/sh", ["-c", "fake a b"], { cwd: s.root, node: false });
    expect(r.stdout).toBe("ran a b");
    expect(readFileSync(log, "utf-8").trim().split("\n").map((l) => JSON.parse(l))).toEqual([{ name: "fake", target, argv: ["a", "b"], cwd: expect.any(String) }]);
    expect(existsSync("/usr/bin/codex")).toBe(false);
    const missing = runInScenarioEnv(s, env, "/bin/sh", ["-c", "codex --version"], { cwd: s.root, node: false });
    expect(missing.status).toBe(127);
  });
});

export type { Inventory };
