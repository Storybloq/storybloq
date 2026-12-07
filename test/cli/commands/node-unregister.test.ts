/**
 * T-577 commit B: `node unregister` (eligibility first, unlink, then the
 * root removal bound to the captured entry) and `node unlink`. Every board is
 * a temp directory with its own git repository set up through the git
 * fixture; nothing spawns the CLI and nothing under the real home is touched.
 */
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git as fixtureGit } from "../../helpers/git-fixture.js";
import { initProject } from "../../../src/core/init.js";
import { handleNodeRemove, handleNodeUnlink, handleNodeUnregister } from "../../../src/cli/commands/node.js";
import { registerNode, unregisterNode } from "../../../src/core/node-register.js";
import { clearOrchestratorPointer } from "../../../src/core/orchestrator-link.js";
import { resolveOrchestratorRoot } from "../../../src/federation/resolver.js";
import { withProjectLock, writeConfigUnlocked } from "../../../src/core/project-loader.js";
import { runWithBoardWriteContext } from "../../../src/core/board-write-recorder.js";
import { ExitCode } from "../../../src/core/output-formatter.js";
import type { Config } from "../../../src/models/config.js";

const dirs: string[] = [];
const locked: string[] = [];
afterEach(() => {
  for (const p of locked.splice(0)) {
    try {
      chmodSync(p, 0o755);
    } catch {
      /* gone */
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return fixtureGit(cwd, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
}
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "t577b-")));
  dirs.push(d);
  return d;
}
async function board(dir: string, type: "orchestrator" | "npm", name: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  await initProject(dir, { name, type });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return realpathSync(dir);
}
const cfg = (b: string) => JSON.parse(readFileSync(join(b, ".story", "config.json"), "utf-8")) as Record<string, unknown>;
const nodesOf = (b: string) => (cfg(b).nodes ?? {}) as Record<string, Record<string, unknown>>;
const setKey = (b: string, key: string, value: unknown) => {
  const c = cfg(b);
  c[key] = value;
  writeFileSync(join(b, ".story", "config.json"), JSON.stringify(c, null, 2) + "\n");
};
const setNodes = (root: string, nodes: Record<string, unknown>) =>
  withProjectLock(root, { strict: false }, async ({ state }) => writeConfigUnlocked({ ...state.config, nodes } as unknown as Config, root));

async function registered(): Promise<{ root: string; node: string; base: string }> {
  const base = tmp();
  const root = await board(join(base, "root"), "orchestrator", "root");
  const node = await board(join(base, "app"), "npm", "app");
  const r = await registerNode(root, node);
  if (!("steps" in r) || !r.ok) throw new Error("setup: register failed");
  return { root, node, base };
}
async function unregister(root: string, name: string, opts: { force?: boolean; prune?: boolean; rootOnly?: boolean } = {}) {
  const r = await handleNodeUnregister(name, opts, "json", root);
  const parsed = JSON.parse(r.output);
  return { exit: r.exitCode ?? ExitCode.OK, data: parsed.data ?? parsed, raw: r.output };
}

describe("node unregister: the state table", () => {
  it("both present: unlink then remove, exit 0, the node's file reported", async () => {
    const { root, node } = await registered();
    const { exit, data } = await unregister(root, "app");
    expect(exit).toBe(0);
    expect(data).toMatchObject({ steps: { node: { outcome: "unlinked" }, root: { outcome: "removed" } }, membership: { state: "absent" }, observed: { relationship: "unlinked" }, partial: false, nodeFilesWritten: [join(node, ".story", "config.json")] });
    expect(data.note).toMatch(/two separate writes to two boards.*not atomic/);
    expect(nodesOf(root).app).toBeUndefined();
    expect(cfg(node).orchestrator).toBeUndefined();
  });

  it("root lists, node already unlinked (an interrupted unregister): the retry completes", async () => {
    const { root, node } = await registered();
    expect(await clearOrchestratorPointer(node, { expectedRoot: root })).toEqual({ ok: true, unchanged: false });
    const { exit, data } = await unregister(root, "app");
    expect(exit).toBe(0);
    expect(data.steps).toEqual({ node: { outcome: "not-linked" }, root: { outcome: "removed" } });
  });

  it("node unreachable: refused without --root-only (nothing changed); removed with it, with a warning", async () => {
    const { root, node, base } = await registered();
    renameSync(node, join(base, "moved"));
    const refused = await handleNodeUnregister("app", {}, "json", root);
    expect(refused.exitCode).toBe(ExitCode.USER_ERROR);
    expect(refused.output).toMatch(/cannot be reached.*--root-only/);
    expect(nodesOf(root).app).toBeDefined();
    const { exit, data } = await unregister(root, "app", { rootOnly: true });
    expect(exit).toBe(0);
    expect(data).toMatchObject({ steps: { node: { outcome: "skipped" }, root: { outcome: "removed" } }, warnings: [expect.stringMatching(/node unlink/)] });
  });

  it("the node belongs to another root: refused; --root-only removes this root's entry only", async () => {
    const { root, node, base } = await registered();
    const other = await board(join(base, "other"), "orchestrator", "other");
    setKey(node, "orchestrator", other);
    const refused = await handleNodeUnregister("app", {}, "json", root);
    expect(refused.output).toMatch(/belongs to the orchestrator at/);
    expect(nodesOf(root).app).toBeDefined();
    const { exit, data } = await unregister(root, "app", { rootOnly: true });
    expect(exit).toBe(0);
    expect(data.steps.node).toMatchObject({ outcome: "skipped" });
    expect(cfg(node).orchestrator).toBe(other);
  });

  it("--root-only on a reachable linked node keeps its pointer and warns", async () => {
    const { root, node } = await registered();
    const { exit, data } = await unregister(root, "app", { rootOnly: true });
    expect(exit).toBe(0);
    expect(data.warnings[0]).toMatch(/still points here/);
    expect(cfg(node).orchestrator).toBe(root);
    expect(resolveOrchestratorRoot(node)).toMatchObject({ ok: true, root });
  });

  it("nothing registered under the name: idempotent success", async () => {
    const { root } = await registered();
    const { exit, data } = await unregister(root, "nope");
    expect(exit).toBe(0);
    expect(data).toMatchObject({ nothingRegistered: true, partial: false });
    expect((await handleNodeUnregister("nope", {}, "md", root)).output).toMatch(/Nothing was registered under "nope"/);
  });

  it("after unregister the node no longer resolves the root upward", async () => {
    const { root, node } = await registered();
    expect(resolveOrchestratorRoot(node)).toMatchObject({ ok: true, root });
    await unregister(root, "app");
    expect(resolveOrchestratorRoot(node)).toMatchObject({ ok: false, code: "no-pointer" });
  });
});

describe("T2: eligibility before the node is touched", () => {
  it("a node with dependents is refused before anything changes; --prune completes and cleans dependsOn", async () => {
    const { root, node, base } = await registered();
    const dep = await board(join(base, "dep"), "npm", "dep");
    await setNodes(root, { ...nodesOf(root), dep: { path: dep, dependsOn: ["app"] } });
    const refused = await handleNodeUnregister("app", {}, "json", root);
    expect(refused.exitCode).toBe(ExitCode.USER_ERROR);
    expect(refused.output).toMatch(/nothing changed: Cannot remove node \\"app\\": Nodes depending on \\"app\\": dep/);
    expect(cfg(node).orchestrator).toBe(root);
    const { exit } = await unregister(root, "app", { prune: true });
    expect(exit).toBe(0);
    expect(nodesOf(root).dep?.dependsOn).toEqual([]);
  });

  it("a dependency added between the steps is reported with its repair options; --prune then completes", async () => {
    const { root, node, base } = await registered();
    const dep = await board(join(base, "dep"), "npm", "dep");
    const r = await unregisterNode(root, "app", {}, { betweenSteps: () => setNodes(root, { ...nodesOf(root), dep: { path: dep, dependsOn: ["app"] } }) });
    if (!("steps" in r)) throw new Error("refused early");
    expect(r).toMatchObject({ ok: false, steps: { node: { outcome: "unlinked" }, root: { outcome: "refused", reason: expect.stringMatching(/Nodes depending on "app": dep.*--prune or --force, or re-link/) } }, membership: { state: "listed" } });
    expect(r.remaining).toMatch(/root-only/);
    expect(cfg(node).orchestrator).toBeUndefined();
    expect((await unregister(root, "app", { prune: true })).exit).toBe(0);
  });
});

describe("T1: the removal is bound to the captured entry", () => {
  it("a name repointed to another node between the steps is refused, never removed", async () => {
    const { root, base } = await registered();
    const other = await board(join(base, "decoy"), "npm", "decoy");
    const r = await unregisterNode(root, "app", {}, { betweenSteps: () => setNodes(root, { app: { path: other } }) });
    if (!("steps" in r)) throw new Error("refused early");
    expect(r).toMatchObject({ ok: false, steps: { root: { outcome: "refused", reason: expect.stringMatching(/was replaced/) } }, membership: { state: "redirected" } });
    expect(nodesOf(root).app?.path).toBe(other);
    expect(r.finish).toEqual([]);
  });

  it("a refused unlink (drift) leaves the root entry: the removal never runs", async () => {
    const { root, node } = await registered();
    const r = await unregisterNode(root, "app", {}, { duringUnlink: () => setKey(node, "editedElsewhere", 1) });
    if (!("steps" in r)) throw new Error("refused early");
    expect(r).toMatchObject({ ok: false, steps: { node: { outcome: "refused", reason: expect.stringMatching(/changed while unlinking/) }, root: { outcome: "not-run" } }, membership: { state: "listed" } });
    expect(nodesOf(root).app).toBeDefined();
    expect(cfg(node).orchestrator).toBe(root);
  });

  it("an injected root-write failure after the unlink exits non-zero naming root-only and the retry", async () => {
    const { root, node } = await registered();
    const story = join(root, ".story");
    const r = await unregisterNode(root, "app", {}, { betweenSteps: () => { chmodSync(story, 0o555); locked.push(story); } });
    chmodSync(story, 0o755);
    if (!("steps" in r)) throw new Error("refused early");
    expect(r).toMatchObject({ ok: false, steps: { node: { outcome: "unlinked" }, root: { outcome: "failed" } }, membership: { state: "listed" } });
    expect(r.remaining).toMatch(/root-only/);
    expect(r.finish).toEqual([`storybloq node unregister app   (from ${root})`]);
    expect(cfg(node).orchestrator).toBeUndefined();
    expect((await unregister(root, "app")).exit).toBe(0);
  });

  it("a partial unregister under --commit says nothing was committed (JSON and Markdown)", async () => {
    for (const format of ["json", "md"] as const) {
      const { root, base } = await registered();
      const dep = await board(join(base, "dep"), "npm", "dep");
      const hooks = { betweenSteps: () => setNodes(root, { ...nodesOf(root), dep: { path: dep, dependsOn: ["app"] } }) };
      const { value } = await runWithBoardWriteContext("node unregister", true, () => handleNodeUnregister("app", {}, format, root, hooks));
      expect(value.exitCode).toBe(ExitCode.USER_ERROR);
      if (format === "json") expect(JSON.parse(value.output).data.commit).toEqual({ requested: true, made: false, reason: expect.stringMatching(/nothing was committed/) });
      else expect(value.output).toMatch(/--commit was requested but unregistration is incomplete, so nothing was committed/);
    }
  });
});

describe("Y1: success needs an affirmative detached observation", () => {
  for (const [label, act] of [
    ["unreadable", (node: string) => { const p = join(node, ".story", "config.json"); chmodSync(p, 0o000); locked.push(p); }],
    ["malformed", (node: string) => writeFileSync(join(node, ".story", "config.json"), "{")],
  ] as const) {
    it(`a node config made ${label} after the unlink: non-zero, unknown kept in the text`, async () => {
      const { root, node } = await registered();
      const r = await unregisterNode(root, "app", {}, { betweenSteps: () => act(node) });
      if (!("steps" in r)) throw new Error("refused early");
      expect(r).toMatchObject({ ok: false, steps: { node: { outcome: "unlinked" }, root: { outcome: "removed" } }, observed: { relationship: "unknown" }, membership: { state: "absent" } });
      expect(r.remaining).toMatch(/could not be confirmed \(node: unknown/);
    });
  }
});

describe("Y2: the root removal is bound to the entry's current target", () => {
  it("a symlinked entry retargeted between the steps is refused, not removed", async () => {
    const { root, node, base } = await registered();
    const link = join(base, "app-link");
    symlinkSync(node, link);
    await setNodes(root, { app: { path: link } });
    const other = await board(join(base, "other-app"), "npm", "other");
    const r = await unregisterNode(root, "app", {}, { betweenSteps: () => { unlinkSync(link); symlinkSync(other, link); } });
    if (!("steps" in r)) throw new Error("refused early");
    expect(r).toMatchObject({ ok: false, steps: { root: { outcome: "refused", reason: expect.stringMatching(/now identifies a different directory/) } } });
    expect(nodesOf(root).app?.path).toBe(link);
  });

  it("a directory replaced at the same path between the steps is refused, not removed", async () => {
    const { root, node, base } = await registered();
    const r = await unregisterNode(root, "app", {}, {
      betweenSteps: async () => {
        renameSync(node, join(base, "app-old"));
        await board(node, "npm", "app");
      },
    });
    if (!("steps" in r)) throw new Error("refused early");
    expect(r).toMatchObject({ ok: false, steps: { root: { outcome: "refused", reason: expect.stringMatching(/different directory/) } } });
    expect(nodesOf(root).app).toBeDefined();
  });
});

describe("node unlink", () => {
  it("clears the pointer; an absent pointer is a no-op saying so", async () => {
    const { node } = await registered();
    expect(JSON.parse((await handleNodeUnlink("json", node)).output).data).toEqual({ unlinked: true, unchanged: false });
    expect(cfg(node).orchestrator).toBeUndefined();
    expect((await handleNodeUnlink("md", node)).output).toMatch(/nothing changed/);
  });

  it("drift: an edit after the snapshot refuses and leaves the file as edited", async () => {
    const { root, node } = await registered();
    const r = await clearOrchestratorPointer(node, { expectedRoot: root, afterSnapshot: () => setKey(node, "editedElsewhere", 1) });
    expect(r).toMatchObject({ ok: false, code: "drift" });
    expect(cfg(node)).toMatchObject({ orchestrator: root, editedElsewhere: 1 });
  });

  it("with an expected root, a pointer to another root is left as it is", async () => {
    const { node, base } = await registered();
    const other = await board(join(base, "other2"), "orchestrator", "other2");
    setKey(node, "orchestrator", other);
    const r = await clearOrchestratorPointer(node, { expectedRoot: join(base, "root") });
    expect(r).toMatchObject({ ok: false, code: "other-root" });
    expect(cfg(node).orchestrator).toBe(other);
  });
});

describe("node remove keeps its behaviour through the shared check", () => {
  it("refuses dependents with the same message, and --prune cleans", async () => {
    const { root, base } = await registered();
    const dep = await board(join(base, "dep"), "npm", "dep");
    await setNodes(root, { ...nodesOf(root), dep: { path: dep, dependsOn: ["app"] } });
    const refused = await handleNodeRemove("app", {}, "md", root);
    expect(refused.output).toMatch(/Cannot remove node "app": Nodes depending on "app": dep\. Use --force to remove anyway, or --prune/);
    expect((await handleNodeRemove("app", { prune: true }, "json", root)).exitCode).toBeUndefined();
    expect(nodesOf(root).dep?.dependsOn).toEqual([]);
  });
});
