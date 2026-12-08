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
  checkExpectation, cliRefusal, expectedFence, expectedTeamSetupGitattributes, journeyMergeProblem, rulingPayloadDigest, rulingProblem, inventoryDiff, mcpRefusal, MERGE_DRIVER_VERSION, parseGitMergeConfig, rowUpgradeSteps, sb1160Identity, takeInventory, teamConfigProblem, type Inventory, type Step,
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

describe("change A review (A1, A3, A7, A8, A2)", () => {
  const scenario = () => {
    const sc = createScenario("upgrade-a");
    scenarios.push(sc);
    return sc;
  };

  it("A7: an expected field absent before AND after is still checked (a no-op write missing the new field fails)", () => {
    const b = board();
    const before = takeInventory(b, noGit);
    const exp = { changes: [{ file: ".story/config.json", fields: { journeyMinCliVersion: "1.20.0" } }] };
    expect(checkExpectation(before, takeInventory(b, noGit), exp, () => null)).toEqual(['.story/config.json: journeyMinCliVersion is undefined, expected "1.20.0"']);
  });

  it("A7: an expected change file missing from both inventories is a problem", () => {
    const b = board();
    const before = takeInventory(b, noGit);
    const exp = { changes: [{ file: ".story/journeys/j-0000000000000001.json", fields: { notes: "x" } }] };
    expect(checkExpectation(before, takeInventory(b, noGit), exp, () => null)).toEqual([".story/journeys/j-0000000000000001.json is expected to change but is not a JSON object before and after"]);
  });

  it("A8: a symlink is recorded by its target and its target is NEVER read; type and target are compared; a symlinked .story root throws", () => {
    const b = board();
    const outside = tmp();
    writeFileSync(join(outside, "secret.json"), '{"secret": true}');
    symlinkSync(join(outside, "secret.json"), join(b, ".story", "notes", "link.json"));
    const before = takeInventory(b, noGit);
    expect(before.files[".story/notes/link.json"]).toEqual({ type: "symlink", sha256: `link:${join(outside, "secret.json")}` });
    rmSync(join(outside, "secret.json"));
    expect(takeInventory(b, noGit).files[".story/notes/link.json"]).toEqual(before.files[".story/notes/link.json"]);
    // a regular file replaced by a symlink to identical bytes is a type change
    writeFileSync(join(outside, "same.json"), readFileSync(join(b, ".story", "notes", "N-001.json")));
    rmSync(join(b, ".story", "notes", "N-001.json"));
    symlinkSync(join(outside, "same.json"), join(b, ".story", "notes", "N-001.json"));
    expect(inventoryDiff(before, takeInventory(b, noGit))).toContain(".story/notes/N-001.json changed from a file to a symlink");
    // a new link is never an acceptable create
    symlinkSync(join(outside, "same.json"), join(b, ".story", "notes", "n-new.json"));
    expect(checkExpectation(before, takeInventory(b, noGit), { creates: [{ dir: ".story/notes", count: 1, check: () => null }] }, () => null)).toContain(".story/notes/n-new.json is a new symlink");
    const r2 = tmp();
    symlinkSync(join(b, ".story"), join(r2, ".story"));
    expect(() => takeInventory(r2, noGit)).toThrow(/the \.story root is a symlink/);
  });

  it("A2: only the enumerated paths are left out; ignore rules are inventoried", () => {
    const b = board();
    put(b, ".story/cache/decisions-projection.json", { v: 1 });
    put(b, ".story/cache/other.json", { v: 1 });
    put(b, ".gitignore", ".story/cache/\n");
    const inv = takeInventory(b, noGit, new Set([".story/cache/decisions-projection.json"]));
    expect(Object.keys(inv.files)).toContain(".story/cache/other.json");
    expect(Object.keys(inv.files)).not.toContain(".story/cache/decisions-projection.json");
    expect(Object.keys(inv.files)).toContain(".gitignore");
    put(b, ".gitignore", ".story/\n");
    expect(inventoryDiff(inv, takeInventory(b, noGit, new Set([".story/cache/decisions-projection.json"])))).toEqual([".gitignore changed, and no change to it is expected"]);
  });

  it("A3: team setup's exact values: the driver version, and the fence the loop leaves (kept, raised, lowered or malformed)", () => {
    expect(MERGE_DRIVER_VERSION).toBe(1);
    expect(expectedFence("1.16.0", "1.20.0")).toBe("1.16.0");
    expect(expectedFence("1.18.0", "1.20.0")).toBe("1.18.0");
    expect(expectedFence(undefined, "1.20.0")).toBe("1.20.0");
    expect(expectedFence("1.8.0", "1.20.0")).toBe("1.16.0");
    expect(expectedFence("not-a-version", "1.20.0")).toBe("1.16.0");
    expect(expectedFence(undefined, "1.15.0")).toBeUndefined();
    const before = { enabled: true, minCliVersion: "1.16.0", claimStalenessHours: 5 };
    expect(teamConfigProblem(before, { ...before, mergeDriverVersion: 1 }, "1.20.0")).toBeNull();
    expect(teamConfigProblem(before, { ...before, mergeDriverVersion: 1, minCliVersion: "1.8.0" }, "1.20.0")).toMatch(/minCliVersion is "1\.8\.0", expected "1\.16\.0"/);
    expect(teamConfigProblem(before, { ...before, mergeDriverVersion: 1, minCliVersion: "1.16" }, "1.20.0")).toMatch(/minCliVersion is "1\.16"/);
    expect(teamConfigProblem(before, { ...before, mergeDriverVersion: 2 }, "1.20.0")).toMatch(/mergeDriverVersion is 2, expected 1/);
    expect(teamConfigProblem(before, { ...before, mergeDriverVersion: 1, claimStalenessHours: 6 }, "1.20.0")).toMatch(/other than/);
  });

  it("A1: writeShim refuses an outside directory, a sibling prefix, a traversal name and a symlink destination, creating nothing", () => {
    const sc = scenario();
    const log = join(sc.root, "log.jsonl");
    const t = join(sc.root, "t.mjs");
    const outside = tmp();
    expect(() => writeShim(sc, join(outside, "made"), "x", t, log)).toThrow(/not inside the scenario/);
    expect(existsSync(join(outside, "made"))).toBe(false);
    const sibling = `${sc.root}-sibling`;
    dirs.push(sibling);
    expect(() => writeShim(sc, join(sibling, "d"), "x", t, log)).toThrow(/not inside the scenario/);
    expect(existsSync(sibling)).toBe(false);
    expect(() => writeShim(sc, join(sc.root, "shim"), "x", t, `${sc.root}-sibling/log`)).toThrow(/not inside the scenario/);
    for (const name of ["../escape", "a/b", "..", "", "."]) expect(() => writeShim(sc, join(sc.root, "shim"), name, t, log)).toThrow(/not a single filename/);
    mkdirSync(join(sc.root, "shim2"));
    symlinkSync(join(outside, "target"), join(sc.root, "shim2", "x"));
    expect(() => writeShim(sc, join(sc.root, "shim2"), "x", t, log)).toThrow(/existing symlink/);
    symlinkSync(join(outside, "log"), join(sc.root, "linklog"));
    expect(() => writeShim(sc, join(sc.root, "shim3"), "x", t, join(sc.root, "linklog"))).toThrow(/not inside the scenario|existing symlink/);
    symlinkSync(outside, join(sc.root, "escape"));
    expect(() => writeShim(sc, join(sc.root, "escape", "d"), "x", t, log)).toThrow(/not inside the scenario/);
    expect(existsSync(join(outside, "d"))).toBe(false);
  });
});

describe("change A review round 2 (B1, B2, B3)", () => {
  const want = { text: "T", attribution: "owner-direct", date: "2026-12-08", context: "Q?", recordedBy: { client: "claude", id: "release-gate-fixture" }, createdFrom: 1_000, createdTo: Date.parse("2100-01-01") };
  const good = () => ({
    acceptance: { attribution: "owner-direct", createdAt: "2026-12-08T02:47:36.232Z", date: "2026-12-08", payloadDigest: rulingPayloadDigest({ text: "T", attribution: "owner-direct" }), recordedBy: { client: "claude", id: "release-gate-fixture" } },
    attribution: "owner-direct", date: "2026-12-08", id: "r-w049z3erh0psmqvb", narrative: { context: "Q?" },
    proposesToSupersede: null, recordedBy: { client: "claude", id: "release-gate-fixture" }, scopeTags: [], status: "accepted", supersedes: null, text: "T",
  });
  const file = ".story/rulings/r-w049z3erh0psmqvb.json";

  it("B1: the exact ruling passes; the digest is the real one (1.16.0's create, captured)", () => {
    expect(rulingProblem(good(), file, want)).toBeNull();
    expect(rulingPayloadDigest({ text: "Old text", attribution: "owner-direct" })).toBe("7d2e4ecab9b98d819aea92337218f0b15b826fa5304626e51311dc35e89c454e");
  });

  it("B1: every value corrupted with the key set kept is a problem", () => {
    const cases: [string, (r: ReturnType<typeof good>) => void][] = [
      ["acceptance", (r) => ((r as Record<string, unknown>).acceptance = null)],
      ["acceptance", (r) => (r.acceptance.payloadDigest = "0".repeat(64))],
      ["acceptance", (r) => (r.acceptance.recordedBy.id = "other")],
      ["acceptance", (r) => (r.acceptance.date = "2026-12-07")],
      ["acceptance.createdAt", (r) => (r.acceptance.createdAt = "1970-01-01T00:00:00.000Z")],
      ["recordedBy", (r) => (r.recordedBy.client = "codex")],
      ["recordedBy", (r) => (r.recordedBy.id = "someone-else")],
      ["narrative", (r) => (r.narrative.context = "not asked")],
      ["narrative", (r) => ((r as Record<string, unknown>).narrative = {})],
      ["scopeTags", (r) => ((r as Record<string, unknown>).scopeTags = ["x"])],
      ["supersedes", (r) => ((r as Record<string, unknown>).supersedes = "r-aaaaaaaaaaaaaaaa")],
      ["proposesToSupersede", (r) => ((r as Record<string, unknown>).proposesToSupersede = "r-aaaaaaaaaaaaaaaa")],
      ["status", (r) => (r.status = "proposed")],
      ["attribution", (r) => (r.attribution = "agent")],
      ["text", (r) => (r.text = "U")],
    ];
    for (const [field, corrupt] of cases) {
      const r = good();
      corrupt(r);
      expect(rulingProblem(r, file, want), field).toMatch(new RegExp(field.split(".")[0]!));
    }
    expect(rulingProblem(good(), ".story/rulings/r-0000000000000000.json", want)).toMatch(/does not match/);
    const { narrative: _n, ...noNarrative } = good();
    expect(rulingProblem(noNarrative, file, want)).toMatch(/narrative/);
    expect(rulingProblem(good(), file, { ...want, context: undefined })).toMatch(/narrative/);
  });

  it("B2: the merged journey must be the base plus both edits, every other field by value", () => {
    const base = { id: "j-0000000000000001", title: "Gate", scope: "release", children: [], createdDate: "2026-12-08" };
    const w = { notes: "from A", children: ["t-1"] };
    expect(journeyMergeProblem(base, { ...base, notes: "from A", children: ["t-1"] }, w)).toBeNull();
    expect(journeyMergeProblem(base, { ...base, title: "Changed", notes: "from A", children: ["t-1"] }, w)).toMatch(/at title$/);
    expect(journeyMergeProblem(base, { ...base, scope: "after", notes: "from A", children: ["t-1"] }, w)).toMatch(/at scope$/);
    expect(journeyMergeProblem(base, { ...base, createdDate: "2026-01-01", notes: "from A", children: ["t-1"] }, w)).toMatch(/at createdDate$/);
    expect(journeyMergeProblem(base, { ...base, notes: "from A", children: ["t-1"], extra: 1 }, w)).toMatch(/at extra$/);
    expect(journeyMergeProblem(base, { ...base, children: ["t-1"] }, w)).toMatch(/at notes$/);
    expect(journeyMergeProblem(base, { ...base, notes: "from A" }, w)).toMatch(/at children$/);
  });

  it("the tracked .gitattributes team setup writes, exactly: managed block in place, journey block, checkpoint block last", () => {
    const managed = ["# storybloq-merge-begin", "tickets/*.json merge=storybloq-json", "# storybloq-merge-end"].join("\n");
    const ckpt = ["# storybloq-checkpoint-begin", "tickets/*.json -merge", "# storybloq-checkpoint-end"].join("\n");
    const before = `user-line\n${managed}\n${ckpt}\n`;
    const after = expectedTeamSetupGitattributes(before);
    const lines = after.split("\n");
    expect(lines[0]).toBe("user-line");
    expect(lines[1]).toBe("# storybloq-merge-begin");
    expect(lines.filter((l) => l.endsWith("merge=storybloq-json"))).toHaveLength(10);
    const jb = lines.indexOf("# storybloq-journey-begin");
    expect(lines.slice(jb, jb + 3)).toEqual(["# storybloq-journey-begin", "journeys/*.json merge=binary", "# storybloq-journey-end"]);
    const cb = lines.indexOf("# storybloq-checkpoint-begin");
    expect(cb).toBeGreaterThan(jb);
    expect(lines.slice(cb + 1, cb + 11).every((l) => l.endsWith(" -merge"))).toBe(true);
    expect(lines.at(-2)).toBe("# storybloq-checkpoint-end");
    expect(expectedTeamSetupGitattributes(after)).toBe(after);
    expect(expectedTeamSetupGitattributes(null)).not.toContain("checkpoint");
  });

  it("B3: a new expected text path that is a symlink is refused and readText is never called", () => {
    const b = board();
    const before = takeInventory(b, noGit);
    const outside = tmp();
    writeFileSync(join(outside, "attrs"), "secret\n");
    symlinkSync(join(outside, "attrs"), join(b, ".gitignore"));
    let reads = 0;
    const problems = checkExpectation(before, takeInventory(b, noGit), { text: { ".gitignore": () => null } }, () => {
      reads++;
      return "secret\n";
    });
    expect(reads).toBe(0);
    expect(problems).toEqual([".gitignore is a new symlink, and only a regular file is read"]);
  });
});

export type { Inventory };
