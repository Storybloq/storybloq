/** ISS-1484 (a): the node registry checked against the filesystem, as advice. */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveNodePath } from "../../src/federation/resolver.js";
import {
  defaultNodeRegistryDeps,
  nodeRegistryFindings,
  NODE_REGISTRY_BUDGET,
  type NodeRegistryDeps,
} from "../../src/core/node-registry-check.js";
import { checkNodeRegistry, runDoctor } from "../../src/core/team-doctor.js";
import { initProject } from "../../src/core/init.js";
import { loadProject } from "../../src/core/project-loader.js";
import { handleValidate } from "../../src/cli/commands/validate.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const spied = {
    ...actual,
    openSync: vi.fn(actual.openSync),
    readFileSync: vi.fn(actual.readFileSync),
    realpathSync: vi.fn(actual.realpathSync),
    statSync: vi.fn(actual.statSync),
    lstatSync: vi.fn(actual.lstatSync),
  };
  return { ...spied, default: spied };
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = fs.mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return fs.realpathSync(d);
};

/** A git checkout (a .git directory) with a .story/config.json regular file. */
function goodNode(base: string, name: string): string {
  const root = join(base, name);
  fs.mkdirSync(join(root, ".git"), { recursive: true });
  fs.mkdirSync(join(root, ".story"));
  fs.writeFileSync(join(root, ".story", "config.json"), "{}");
  return root;
}
const orch = (nodes: unknown) => ({ type: "orchestrator", nodes });
const codes = (f: { code: string }[]) => f.map((x) => x.code);

describe("ISS-1484 (a): node registry against the filesystem", () => {
  it("R1: a git checkout with a .story/config.json file gives no finding", () => {
    const base = tmp("nr-ok-");
    expect(nodeRegistryFindings(base, orch({ engine: { path: goodNode(base, "engine") } }))).toEqual([]);
  });

  it("R2/R3: an invalid entry is advice with no filesystem call for it", () => {
    const base = tmp("nr-entry-");
    const resolve = vi.fn(resolveNodePath);
    const lstat = vi.fn(defaultNodeRegistryDeps.lstat);
    const f = nodeRegistryFindings(base, orch({ a: null, b: "x", c: { path: 7 }, d: { path: "" }, e: [] }), { resolve, lstat });
    expect(codes(f)).toEqual(Array(5).fill("node_entry_invalid"));
    expect(resolve).not.toHaveBeenCalled();
    expect(lstat).not.toHaveBeenCalled();
    expect(f[0]!.fix).toContain("by hand");
  });

  it("R4: a missing path gives a placeholder fix and never suggests removing the node", () => {
    const base = tmp("nr-missing-");
    const [f] = nodeRegistryFindings(base, orch({ engine: { path: join(base, "gone") } }));
    expect(f!.code).toBe("node_path_missing");
    expect(f!.level).toBe("warning");
    expect(f!.fix).toBe("restore the checkout, or correct the path: 'storybloq' 'node' 'update' 'engine' '--path' <new path>");
    expect(JSON.stringify(f)).not.toMatch(/remove/);
  });

  it("R5: no .git is not a checkout; a gitfile counts", () => {
    const base = tmp("nr-git-");
    const plain = goodNode(base, "plain");
    fs.rmSync(join(plain, ".git"), { recursive: true });
    const wt = goodNode(base, "wt");
    fs.rmSync(join(wt, ".git"), { recursive: true });
    fs.writeFileSync(join(wt, ".git"), "gitdir: /elsewhere\n");
    expect(codes(nodeRegistryFindings(base, orch({ plain: { path: plain }, wt: { path: wt } })))).toEqual(["node_not_git"]);
  });

  it("R6/J3: the REAL resolver on a checkout lacking config.json gives node_config_absent with init, not unreadable", () => {
    const base = tmp("nr-absent-");
    const noCfg = goodNode(base, "nocfg");
    fs.rmSync(join(noCfg, ".story", "config.json"));
    const noStory = goodNode(base, "nostory");
    fs.rmSync(join(noStory, ".story"), { recursive: true });
    const f = nodeRegistryFindings(base, orch({ nocfg: { path: noCfg }, nostory: { path: noStory } }));
    expect(codes(f)).toEqual(["node_config_absent", "node_config_absent"]);
    expect(f[0]!.fix).toContain("storybloq init");
  });

  it("malformed .story or config.json: the final component is not followed, and init is never offered", () => {
    const base = tmp("nr-malformed-");
    const outside = tmp("nr-outside-");
    fs.writeFileSync(join(outside, "config.json"), "{}");
    const dangling = goodNode(base, "dangling");
    fs.rmSync(join(dangling, ".story", "config.json"));
    fs.symlinkSync(join(base, "nowhere.json"), join(dangling, ".story", "config.json"));
    const linkedCfg = goodNode(base, "linkedcfg");
    fs.rmSync(join(linkedCfg, ".story", "config.json"));
    fs.symlinkSync(join(outside, "config.json"), join(linkedCfg, ".story", "config.json"));
    const storyLink = goodNode(base, "storylink");
    fs.rmSync(join(storyLink, ".story"), { recursive: true });
    fs.symlinkSync(outside, join(storyLink, ".story"));
    const storyFile = goodNode(base, "storyfile");
    fs.rmSync(join(storyFile, ".story"), { recursive: true });
    fs.writeFileSync(join(storyFile, ".story"), "x");
    const cfgDir = goodNode(base, "cfgdir");
    fs.rmSync(join(cfgDir, ".story", "config.json"));
    fs.mkdirSync(join(cfgDir, ".story", "config.json"));
    const nodes = { dangling: { path: dangling }, linkedcfg: { path: linkedCfg }, storylink: { path: storyLink }, storyfile: { path: storyFile }, cfgdir: { path: cfgDir } };
    const f = nodeRegistryFindings(base, orch(nodes));
    expect(codes(f)).toEqual(Array(5).fill("node_config_malformed"));
    for (const x of f) {
      expect(x.fix).not.toContain("init");
      expect(x.fix).toContain("by hand");
    }
  });

  it("a FIFO at config.json is malformed and returns at once (lstat does not open it)", () => {
    const base = tmp("nr-fifo-");
    const n = goodNode(base, "fifo");
    fs.rmSync(join(n, ".story", "config.json"));
    execFileSync("mkfifo", [join(n, ".story", "config.json")]);
    const t0 = Date.now();
    expect(codes(nodeRegistryFindings(base, orch({ fifo: { path: n } })))).toEqual(["node_config_malformed"]);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("an lstat error is unreadable, with no init", () => {
    const base = tmp("nr-eacces-");
    const n = goodNode(base, "n");
    const lstat: NodeRegistryDeps["lstat"] = (p) => (p.endsWith("config.json") ? { kind: { error: "EACCES" }, id: null } : defaultNodeRegistryDeps.lstat(p));
    const [f] = nodeRegistryFindings(base, orch({ n: { path: n } }), { resolve: resolveNodePath, lstat });
    expect(f!.code).toBe("node_config_unreadable");
    expect(f!.message).toContain("EACCES");
    expect(f!.fix).not.toContain("init");
  });

  it("a real permission error from lstat is unreadable, not absent, with no init", () => {
    const base = tmp("nr-perm-");
    const n = goodNode(base, "n");
    fs.chmodSync(join(n, ".story"), 0o000);
    try {
      const [f] = nodeRegistryFindings(base, orch({ n: { path: n } }));
      expect(f!.code).toBe("node_config_unreadable");
      expect(f!.fix).not.toContain("init");
    } finally {
      fs.chmodSync(join(n, ".story"), 0o755);
    }
  });

  it("R11: a key with shell metacharacters gets no command; a valid key's command is quoted", () => {
    const base = tmp("nr-key-");
    const bad = "x$(touch p);'";
    const f = nodeRegistryFindings(base, orch({ [bad]: { path: join(base, "gone") }, ok: { path: join(base, "gone2") } }));
    expect(f[0]!.command).toBeNull();
    expect(f[0]!.fix).toBe("edit `nodes` in .story/config.json by hand (this key is not a valid node name)");
    expect(f[0]!.fix).not.toContain("touch");
    expect(f[1]!.command).toEqual(["storybloq", "node", "update", "ok", "--path"]);
  });

  it("R12: past the budget, one info line and the rest untouched", () => {
    const base = tmp("nr-budget-");
    const nodes: Record<string, unknown> = {};
    for (let i = 0; i <= NODE_REGISTRY_BUDGET; i++) nodes[`n${i}`] = { path: join(base, `gone${i}`) };
    const resolve = vi.fn(resolveNodePath);
    const f = nodeRegistryFindings(base, orch(nodes), { resolve, lstat: defaultNodeRegistryDeps.lstat });
    expect(resolve).toHaveBeenCalledTimes(NODE_REGISTRY_BUDGET);
    expect(f.at(-1)).toMatchObject({ code: "node_scan_incomplete", level: "info" });
    expect(f).toHaveLength(NODE_REGISTRY_BUDGET + 1);
  });

  it("R13: no file in a node is opened, read, realpath-ed or stat-ed after the resolver; lstat only .git, .story, .story/config.json", () => {
    const base = tmp("nr-fence-");
    const n = goodNode(base, "n");
    fs.mkdirSync(join(n, ".story", "tickets"));
    const spies = [fs.openSync, fs.readFileSync, fs.realpathSync, fs.statSync, fs.lstatSync].map((f) => vi.mocked(f));
    const resolve: NodeRegistryDeps["resolve"] = (p, r) => {
      const out = resolveNodePath(p, r);
      for (const s of spies) s.mockClear();
      return out;
    };
    nodeRegistryFindings(base, orch({ n: { path: n } }), { resolve, lstat: defaultNodeRegistryDeps.lstat });
    const under = (s: (typeof spies)[number]) => s.mock.calls.map((c) => String(c[0])).filter((p) => p.startsWith(n));
    for (const s of spies.slice(0, 4)) expect(under(s)).toEqual([]);
    expect([...new Set(under(spies[4]!))].sort()).toEqual([join(n, ".git"), join(n, ".story"), join(n, ".story", "config.json")].sort());
  });

  it("R14: a non-orchestrator config or a non-object nodes gives nothing", () => {
    const resolve = vi.fn(resolveNodePath);
    const deps = { resolve, lstat: defaultNodeRegistryDeps.lstat };
    expect(nodeRegistryFindings("/x", { type: "generic", nodes: { a: { path: "/nope" } } }, deps)).toEqual([]);
    expect(nodeRegistryFindings("/x", orch([{ path: "/nope" }]), deps)).toEqual([]);
    expect(nodeRegistryFindings("/x", orch(null), deps)).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("R15: one node that throws is isolated; the next is still checked", () => {
    const base = tmp("nr-throw-");
    const resolve: NodeRegistryDeps["resolve"] = (p, r) => {
      if (p.endsWith("boom")) throw Object.assign(new Error("x"), { code: "EIO" });
      return resolveNodePath(p, r);
    };
    const f = nodeRegistryFindings(base, orch({ a: { path: join(base, "boom") }, b: { path: join(base, "gone") } }), { resolve, lstat: defaultNodeRegistryDeps.lstat });
    expect(codes(f)).toEqual(["node_check_failed", "node_path_missing"]);
    expect(f[0]!.message).toContain("EIO");
  });

  it("R16: validate lists the advice and stays valid; team doctor lists it as warnings with no errors", async () => {
    const root = tmp("nr-orch-");
    await initProject(root, { name: "o" });
    const cfgPath = join(root, ".story", "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
    const absent = goodNode(root, "absent");
    fs.rmSync(join(absent, ".story"), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, type: "orchestrator", nodes: { gone: { path: join(root, "gone") }, absent: { path: absent } } }, null, 2));
    const loaded = await loadProject(root);
    const v = handleValidate({ state: loaded.state, warnings: loaded.warnings, root, handoversDir: join(root, ".story", "handovers"), format: "json" });
    expect(v.exitCode ?? 0).toBe(0);
    expect(v.output).toContain("node_path_missing");
    expect(v.output).toContain("node_config_absent");
    expect(v.output).toContain("Fix: restore the checkout");
    const d = await runDoctor(loaded.state, { root, cliVersion: null, isTeamMode: true, loadWarnings: [] }, [checkNodeRegistry]);
    expect(d.errorCount).toBe(0);
    expect(d.warningCount).toBe(2);
    expect(d.findings[0]!.repair).toEqual({ manualSteps: [expect.stringContaining("<new path>")] });
  });

  it("L1: .git must be a directory or a regular file; anything else is malformed, an lstat error unreadable", () => {
    const base = tmp("nr-gitkind-");
    const link = goodNode(base, "link");
    fs.rmSync(join(link, ".git"), { recursive: true });
    fs.symlinkSync(join(base, "elsewhere"), join(link, ".git"));
    const fifo = goodNode(base, "fifo");
    fs.rmSync(join(fifo, ".git"), { recursive: true });
    execFileSync("mkfifo", [join(fifo, ".git")]);
    const acc = goodNode(base, "acc");
    const lstat: NodeRegistryDeps["lstat"] = (p) => (p === join(acc, ".git") ? { kind: { error: "EACCES" }, id: null } : defaultNodeRegistryDeps.lstat(p));
    const f = nodeRegistryFindings(base, orch({ link: { path: link }, fifo: { path: fifo }, acc: { path: acc } }), { resolve: resolveNodePath, lstat });
    expect(codes(f)).toEqual(["node_git_malformed", "node_git_malformed", "node_git_unreadable"]);
    for (const x of f) expect(x.fix).toContain("by hand");
    expect(f[2]!.message).toContain("EACCES");
  });

  it("L2: .story whose identity changes between the two lstats is unreadable, never ok and never init", () => {
    const base = tmp("nr-swap-");
    const n = goodNode(base, "n");
    let calls = 0;
    const swapId: NodeRegistryDeps["lstat"] = (p) => {
      const real = defaultNodeRegistryDeps.lstat(p);
      if (p !== join(n, ".story")) return real;
      calls++;
      return calls === 1 ? real : { kind: "dir", id: "999:999" };
    };
    const [f] = nodeRegistryFindings(base, orch({ n: { path: n } }), { resolve: resolveNodePath, lstat: swapId });
    expect(f!.code).toBe("node_config_unreadable");
    expect(f!.message).toContain("changed during the check");
    expect(f!.fix).not.toContain("init");
    calls = 0;
    const absentAfterSwap: NodeRegistryDeps["lstat"] = (p) => {
      if (p === join(n, ".story", "config.json")) return { kind: "absent", id: null };
      if (p === join(n, ".story")) return ++calls === 1 ? defaultNodeRegistryDeps.lstat(p) : { kind: "dir", id: "999:999" };
      return defaultNodeRegistryDeps.lstat(p);
    };
    const [g] = nodeRegistryFindings(base, orch({ n: { path: n } }), { resolve: resolveNodePath, lstat: absentAfterSwap });
    expect(g!.code).toBe("node_config_unreadable");
    expect(g!.fix).not.toContain("init");
  });
});
