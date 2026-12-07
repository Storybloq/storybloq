/**
 * T-577 commit A: `node register` (two existing operations in sequence, not
 * atomic), the link step's new refusals, and the `node list` link marker.
 * Every board is a temp directory with its own git repository; nothing under
 * the real home is read or written.
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E2ECliFixture, runE2ECli } from "../../helpers/e2e-cli.js";
import { git as fixtureGit } from "../../helpers/git-fixture.js";
import { initProject } from "../../../src/core/init.js";
import { handleNodeLink, handleNodeList, handleNodeRegister } from "../../../src/cli/commands/node.js";
import { checkBoard, observeRelationship, registerNode, shellQuote } from "../../../src/core/node-register.js";
import { writeOrchestratorPointer } from "../../../src/core/orchestrator-link.js";
import { runWithBoardWriteContext } from "../../../src/core/board-write-recorder.js";
import { loadProject, withProjectLock, writeConfigUnlocked } from "../../../src/core/project-loader.js";
import { ExitCode } from "../../../src/core/output-formatter.js";
import type { Config } from "../../../src/models/config.js";

const dirs: string[] = [];
const locked: string[] = [];
const fixtures: E2ECliFixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.cleanup();
  for (const p of locked.splice(0)) {
    try {
      chmodSync(p, 0o644);
    } catch {
      /* already gone */
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** W1: repository setup through the git fixture isolation (scrubbed env, sandboxed config, ceiling). */
function git(cwd: string, ...args: string[]): string {
  return fixtureGit(cwd, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
}

function tmp(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

async function board(dir: string, type: "orchestrator" | "npm", name: string, opts: { gitInit?: boolean } = {}): Promise<string> {
  mkdirSync(dir, { recursive: true });
  if (opts.gitInit !== false) git(dir, "init", "-q");
  await initProject(dir, { name, type });
  if (opts.gitInit !== false) {
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "init");
  }
  return realpathSync(dir);
}

const cfg = (b: string) => JSON.parse(readFileSync(join(b, ".story", "config.json"), "utf-8")) as Record<string, unknown>;
const raw = (b: string) => readFileSync(join(b, ".story", "config.json"), "utf-8");
const setKey = (b: string, key: string, value: unknown) => {
  const c = cfg(b);
  c[key] = value;
  writeFileSync(join(b, ".story", "config.json"), JSON.stringify(c, null, 2) + "\n");
};

async function pair(): Promise<{ root: string; node: string; base: string }> {
  const base = tmp("t577-");
  const root = await board(join(base, "root"), "orchestrator", "root");
  const node = await board(join(base, "app"), "npm", "app");
  return { root, node, base };
}

async function register(root: string, path: string, as?: string) {
  const r = await handleNodeRegister({ path, ...(as ? { as } : {}) }, "json", root);
  return { exit: r.exitCode ?? ExitCode.OK, data: JSON.parse(r.output).data ?? JSON.parse(r.output) };
}

describe("node register: the state table (3.2)", () => {
  it("row 1: neither side, both written, exit 0, two-writes note on success", async () => {
    const { root, node } = await pair();
    const { exit, data } = await register(root, node);
    expect(exit).toBe(ExitCode.OK);
    expect(data).toMatchObject({
      name: "app", node, root, state: "registered", partial: false,
      steps: { root: { outcome: "added" }, node: { outcome: "linked" } },
      observed: { relationship: "linked" }, membership: { state: "listed" },
      nodeFilesWritten: [join(node, ".story", "config.json")],
    });
    expect(data.note).toMatch(/two separate writes to two boards.*not atomic.*partial state/);
    expect((cfg(root).nodes as Record<string, { path: string }>).app?.path).toBe(node);
    expect(cfg(node).orchestrator).toBe(root);
    const md = await handleNodeRegister({ path: node }, "md", root);
    expect(md.output).toMatch(/two separate writes to two boards/);
  });

  it("row 2: root-only is completed", async () => {
    const { root, node } = await pair();
    const nodes = { app: { path: node } };
    await withProjectLock(root, { strict: false }, async ({ state }) => writeConfigUnlocked({ ...state.config, nodes } as unknown as Config, root));
    const { exit, data } = await register(root, node);
    expect(exit).toBe(0);
    expect(data.steps).toEqual({ root: { outcome: "present" }, node: { outcome: "linked" } });
  });

  it("row 3: already registered writes nothing", async () => {
    const { root, node } = await pair();
    await register(root, node);
    const [r0, n0] = [raw(root), raw(node)];
    const { exit, data } = await register(root, node);
    expect(exit).toBe(0);
    expect(data.steps).toEqual({ root: { outcome: "present" }, node: { outcome: "already-linked" } });
    expect(data.nodeFilesWritten).toEqual([]);
    expect([raw(root), raw(node)]).toEqual([r0, n0]);
  });

  it("row 4: node-only (the node already points here) adds the root entry", async () => {
    const { root, node } = await pair();
    setKey(node, "orchestrator", root);
    const { exit, data } = await register(root, node);
    expect(exit).toBe(0);
    expect(data.steps).toEqual({ root: { outcome: "added" }, node: { outcome: "already-linked" } });
  });

  it("row 5: the node belongs to another root: root-only reported, non-zero, finish and undo named; two roots racing", async () => {
    const { root, node, base } = await pair();
    const other = await board(join(base, "other"), "orchestrator", "other");
    expect((await register(other, node)).exit).toBe(0);
    const { exit, data } = await register(root, node);
    expect(exit).toBe(ExitCode.USER_ERROR);
    expect(data).toMatchObject({
      state: "root-only", partial: true,
      steps: { root: { outcome: "added" }, node: { outcome: "refused", reason: expect.stringMatching(/already belongs to the orchestrator/) } },
      observed: { relationship: "another-root", detail: other },
      undo: [expect.stringMatching(/^storybloq node remove app/)],
    });
    expect(data.finish).toEqual([`storybloq node link --force ${root}   (from ${node})`]);
    expect(data.remaining).toMatch(/belongs to the orchestrator at/);
    expect(cfg(node).orchestrator).toBe(other);
    const md = await handleNodeRegister({ path: node }, "md", root);
    expect(md.output).toMatch(/NOT complete[\s\S]*root-only[\s\S]*To finish:[\s\S]*To undo:/);
  });

  it("row 6: the same path under another name is refused, nothing written", async () => {
    const { root, node } = await pair();
    await register(root, node, "first");
    const r0 = raw(root);
    const r = await handleNodeRegister({ path: node, as: "second" }, "json", root);
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.output).toMatch(/already registered as \\"first\\"/);
    expect(raw(root)).toBe(r0);
  });

  it("row 7: a name taken by another path is refused", async () => {
    const { root, node, base } = await pair();
    const other = await board(join(base, "app2"), "npm", "app2");
    await register(root, other, "app");
    const n0 = raw(node);
    const r = await handleNodeRegister({ path: node }, "json", root);
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.output).toMatch(/taken by another path/);
    expect(raw(node)).toBe(n0);
  });

  it("refuses on a non-orchestrator root", async () => {
    const { node, base } = await pair();
    const plain = await board(join(base, "plain"), "npm", "plain");
    const r = await handleNodeRegister({ path: node }, "json", plain);
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.output).toMatch(/not a federation root/);
  });
});

describe("path safety (3.3)", () => {
  it("a symlinked node path registers the real path; a symlinked .story is refused", async () => {
    const { root, node, base } = await pair();
    symlinkSync(node, join(base, "alias"));
    expect((await register(root, join(base, "alias"))).data.node).toBe(node);
    const linked = await board(join(base, "linked"), "npm", "linked");
    renameSync(join(linked, ".story"), join(base, "story-elsewhere"));
    symlinkSync(join(base, "story-elsewhere"), join(linked, ".story"));
    expect(checkBoard(linked)).toMatchObject({ ok: false, reason: expect.stringMatching(/not a real directory/) });
  });

  it("a FIFO config is refused without reading it", async () => {
    const { base } = await pair();
    const fifo = await board(join(base, "fifo"), "npm", "fifo");
    rmSync(join(fifo, ".story", "config.json"));
    execFileSync("mkfifo", [join(fifo, ".story", "config.json")]);
    expect(checkBoard(fifo)).toMatchObject({ ok: false, reason: expect.stringMatching(/not a regular file/) });
  });

  it("a board nested in another repository without its own is refused; a separate nested repository is accepted", async () => {
    const { root } = await pair();
    const inner = await board(join(root, "inner"), "npm", "inner", { gitInit: false });
    expect(checkBoard(inner)).toMatchObject({ ok: false, reason: expect.stringMatching(/not the top level/) });
    const own = await board(join(root, "own"), "npm", "own");
    expect(checkBoard(own).ok).toBe(true);
    expect((await register(root, own)).exit).toBe(0);
  });

  it("a directory outside any git repository is refused", async () => {
    const loose = tmp("t577-loose-");
    await initProject(loose, { name: "loose", type: "npm" });
    expect(checkBoard(loose)).toMatchObject({ ok: false, reason: expect.stringMatching(/git rev-parse failed|not the top level/) });
  });
});

describe("T1: the steps are bound to the captured entry", () => {
  it("the root lock is released before the node step (the hook takes it)", async () => {
    const { root, node } = await pair();
    let took = false;
    const r = await registerNode(root, node, {}, { betweenSteps: () => withProjectLock(root, { strict: false }, async () => { took = true; }) });
    expect(took).toBe(true);
    expect(r).toMatchObject({ ok: true, state: "registered" });
  });

  it("the root entry removed between the steps is reported, not completion", async () => {
    const { root, node } = await pair();
    const r = await registerNode(root, node, {}, {
      betweenSteps: () => withProjectLock(root, { strict: false }, async ({ state }) => writeConfigUnlocked({ ...state.config, nodes: {} } as unknown as Config, root)),
    });
    expect(r).toMatchObject({ ok: false, state: "node-only", membership: { state: "absent" }, steps: { node: { outcome: "linked" } } });
  });

  it("W2: the root replaced between the steps is refused inside the node lock; identity reported", async () => {
    const { root, node, base } = await pair();
    const r = await registerNode(root, node, {}, {
      betweenSteps: async () => {
        renameSync(root, join(base, "root-old"));
        await board(root, "orchestrator", "root");
      },
    });
    expect(r).toMatchObject({ ok: false, state: "unknown", identity: { root: "changed", node: "same" }, steps: { node: { outcome: "refused", reason: expect.stringMatching(/root's directory was replaced/) } } });
    expect(cfg(node).orchestrator).toBeUndefined();
  });

  it("W3: after a redirect, no command removes the other entry", async () => {
    const { root, node, base } = await pair();
    const other = await board(join(base, "decoy"), "npm", "decoy");
    const r = await registerNode(root, node, {}, {
      betweenSteps: () => withProjectLock(root, { strict: false }, async ({ state }) => writeConfigUnlocked({ ...state.config, nodes: { app: { path: other } } } as unknown as Config, root)),
    });
    if (!("steps" in r)) throw new Error("refused");
    expect(r.finish).toEqual([]);
    expect(r.undo).toEqual([]);
    expect(r.remaining).toMatch(/do NOT run node remove app/);
  });

  it("the name redirected between the steps is reported", async () => {
    const { root, node, base } = await pair();
    const other = await board(join(base, "decoy"), "npm", "decoy");
    const r = await registerNode(root, node, {}, {
      betweenSteps: () => withProjectLock(root, { strict: false }, async ({ state }) => writeConfigUnlocked({ ...state.config, nodes: { app: { path: other } } } as unknown as Config, root)),
    });
    expect(r).toMatchObject({ ok: false, membership: { state: "redirected", detail: other } });
  });

  it("the node directory replaced between the steps is refused inside the node lock", async () => {
    const { root, node, base } = await pair();
    const r = await registerNode(root, node, {}, {
      betweenSteps: async () => {
        renameSync(node, join(base, "app-old"));
        await board(node, "npm", "app");
      },
    });
    expect(r).toMatchObject({ ok: false, state: "unknown", identity: { node: "changed" }, steps: { node: { outcome: "refused", reason: expect.stringMatching(/replaced/) } }, finish: [], undo: [] });
    expect(cfg(node).orchestrator).toBeUndefined();
  });
});

describe("W3: recovery commands keep --as and quote paths", () => {
  it("root-only after a refused link keeps the name and quotes a path with a space", async () => {
    const { root, base } = await pair();
    const spaced = await board(join(base, "my app"), "npm", "spaced");
    const r = await registerNode(root, spaced, { as: "custom" }, { duringLink: () => setKey(spaced, "unrelated", 1) });
    if (!("steps" in r)) throw new Error("refused");
    expect(r.state).toBe("root-only");
    expect(r.finish[0]).toBe(`storybloq node register '${spaced}' --as custom   (from ${root})`);
    expect(r.undo).toEqual([`storybloq node remove custom   (from ${root})`]);
    expect(shellQuote("a'b c")).toBe(`'a'\\''b c'`);
  });
});

describe("W4: malformed root config after the node write", () => {
  for (const [label, body] of [["null", "null"], ["an array", "[]"], ["nodes as an array", JSON.stringify({ nodes: [] })], ["not JSON", "{"]] as const) {
    it(`${label}: unknown, with the step outcomes and node file report kept`, async () => {
      const { root, node } = await pair();
      const r = await registerNode(root, node, {}, { afterSteps: () => writeFileSync(join(root, ".story", "config.json"), body) });
      expect(r).toMatchObject({ ok: false, state: "unknown", membership: { state: "unknown" }, steps: { root: { outcome: "added" }, node: { outcome: "linked" } }, nodeFilesWritten: [join(node, ".story", "config.json")] });
    });
  }
});

describe("T3: the observed relationship, never inferred from a failed write", () => {
  it("a failed node step on a config that became linked observes linked", async () => {
    const { root, node } = await pair();
    const r = await registerNode(root, node, {}, { duringLink: () => setKey(node, "orchestrator", root) });
    expect(r).toMatchObject({ steps: { node: { outcome: "refused", reason: expect.stringMatching(/changed while linking/) } }, observed: { relationship: "linked" }, state: "registered", ok: true });
  });

  it("a failed node step on a config that became unreadable observes unknown", async () => {
    const { root, node } = await pair();
    const path = join(node, ".story", "config.json");
    const r = await registerNode(root, node, {}, { duringLink: () => { chmodSync(path, 0o000); locked.push(path); } });
    expect(r).toMatchObject({ ok: false, state: "unknown", observed: { relationship: "unknown" }, steps: { node: { outcome: "refused" } } });
  });
});

describe("the link step (node link)", () => {
  it("refuses a different existing pointer without --force, replaces it with --force", async () => {
    const { node, base } = await pair();
    const a = await board(join(base, "a"), "orchestrator", "a");
    const b = await board(join(base, "b"), "orchestrator", "b");
    expect((await handleNodeLink({ orchestrator: a }, "json", node)).exitCode).toBeUndefined();
    const refused = await handleNodeLink({ orchestrator: b }, "json", node);
    expect(refused.exitCode).toBe(ExitCode.USER_ERROR);
    expect(cfg(node).orchestrator).toBe(a);
    expect((await handleNodeLink({ orchestrator: b, force: true }, "json", node)).exitCode).toBeUndefined();
    expect(cfg(node).orchestrator).toBe(b);
  });

  it("a pointer spelled through a symlink counts as the same root", async () => {
    const { root, node, base } = await pair();
    symlinkSync(root, join(base, "root-alias"));
    setKey(node, "orchestrator", join(base, "root-alias"));
    const r = await writeOrchestratorPointer(node, root, { refuseOther: true });
    expect(r).toMatchObject({ ok: true, unchanged: true });
  });

  it("drift: an unrelated-key edit after the snapshot refuses and leaves the file as edited", async () => {
    const { root, node } = await pair();
    const r = await writeOrchestratorPointer(node, root, { refuseOther: true, afterSnapshot: () => setKey(node, "editedElsewhere", true) });
    expect(r).toMatchObject({ ok: false, code: "drift" });
    expect(cfg(node)).toMatchObject({ editedElsewhere: true });
    expect(cfg(node).orchestrator).toBeUndefined();
  });

  it("unknown top-level keys present in the snapshot survive the link write", async () => {
    const { root, node } = await pair();
    setKey(node, "someFutureKey", { keep: 1 });
    await register(root, node);
    expect(cfg(node)).toMatchObject({ someFutureKey: { keep: 1 }, orchestrator: root });
  });
});

describe("node list: the link marker", () => {
  it("shows linked, listed-but-unlinked, another-root and unknown", async () => {
    const { root, node, base } = await pair();
    await register(root, node);
    const loose = await board(join(base, "loose"), "npm", "loose");
    const elsewhere = await board(join(base, "elsewhere"), "npm", "elsewhere");
    const other = await board(join(base, "other"), "orchestrator", "other");
    setKey(elsewhere, "orchestrator", other);
    const gone = await board(join(base, "gone"), "npm", "gone");
    const nodes = { ...(cfg(root).nodes as object), loose: { path: loose }, elsewhere: { path: elsewhere }, gone: { path: gone } };
    await withProjectLock(root, { strict: false }, async ({ state }) => writeConfigUnlocked({ ...state.config, nodes } as unknown as Config, root));
    rmSync(gone, { recursive: true, force: true });
    const { state } = await loadProject(root);
    const out = JSON.parse(handleNodeList({ state, warnings: [], root, handoversDir: "", format: "json" } as never).output).data.nodes as Array<{ name: string; link: string }>;
    expect(Object.fromEntries(out.map((n) => [n.name, n.link]))).toEqual({ app: "linked", loose: "listed-but-unlinked", elsewhere: "another-root", gone: "unknown" });
    const md = handleNodeList({ state, warnings: [], root, handoversDir: "", format: "md" } as never).output;
    expect(md).toMatch(/\| Link \|/);
    expect(md).toMatch(/listed-but-unlinked/);
  });

  it("a pointer that cannot be resolved is unknown, never linked", async () => {
    const { root, node, base } = await pair();
    setKey(node, "orchestrator", join(base, "no-such-root"));
    expect(observeRelationship(node, root)).toMatchObject({ relationship: "unknown", detail: expect.stringMatching(/cannot be resolved/) });
  });

  it("observeRelationship never reads an unreadable config as linked", async () => {
    const { root, node } = await pair();
    await register(root, node);
    const path = join(node, ".story", "config.json");
    chmodSync(path, 0o000);
    locked.push(path);
    expect(observeRelationship(node, root).relationship).toBe("unknown");
  });
});

describe("--commit commits the root only (3.5)", () => {
  it("the recorder sees only the root's config; the node file is reported for its owner", async () => {
    const { root, node } = await pair();
    const { context, value } = await runWithBoardWriteContext("node register", true, () => handleNodeRegister({ path: node }, "json", root));
    expect([...context.targets.keys()]).toEqual([join(root, ".story", "config.json")]);
    expect(JSON.parse(value.output).data.nodeFilesWritten).toEqual([join(node, ".story", "config.json")]);
  });

  it("W5: a partial registration with --commit says the root change was left uncommitted", async () => {
    const { root, node, base } = await pair();
    const other = await board(join(base, "other"), "orchestrator", "other");
    await register(other, node);
    const json = await runWithBoardWriteContext("node register", true, () => handleNodeRegister({ path: node }, "json", root));
    expect(JSON.parse(json.value.output).data.commit).toEqual({ requested: true, made: false, reason: expect.stringMatching(/left uncommitted/) });
    const root2 = await board(join(base, "root2"), "orchestrator", "root2");
    const md = await runWithBoardWriteContext("node register", true, () => handleNodeRegister({ path: node }, "md", root2));
    expect(md.value.output).toMatch(/nothing was committed: the root's registry change is left uncommitted/);
    const root3 = await board(join(base, "root3"), "orchestrator", "root3");
    const noCommit = await runWithBoardWriteContext("node register", false, () => handleNodeRegister({ path: node }, "json", root3));
    expect(JSON.parse(noCommit.value.output).data.commit).toBeUndefined();
  });

  it("W1: through the CLI in an isolated fixture: the root's HEAD moves, the node's index and HEAD do not", async () => {
    const { root, node } = await pair();
    const fixture = await E2ECliFixture.create();
    fixtures.push(fixture);
    const [rootHead, nodeHead] = [git(root, "rev-parse", "HEAD"), git(node, "rev-parse", "HEAD")];
    const env = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", STORYBLOQ_CLIENT_TASK_ID: "t577" };
    const r = runE2ECli(fixture, ["node", "register", node, "--commit", "--format", "json"], { cwd: root, env });
    fixture.recordResult(r);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    fixture.assertNoHousekeepingNotices();
    expect(git(root, "rev-parse", "HEAD")).not.toBe(rootHead);
    expect(git(node, "rev-parse", "HEAD")).toBe(nodeHead);
    expect(git(node, "diff", "--cached", "--name-only")).toBe("");
    expect(git(node, "status", "--porcelain")).toMatch(/\.story\/config\.json/);
  });
});
