/**
 * ISS-1432: `storybloq land` through the real built binary (dist/cli.js) in a
 * child process with a scratch HOME and a minimal environment. gitleaks is
 * the fixture's fake script, first on PATH.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupTempDirs, git, isolateGit, tempDir } from "../mcp/board-git-fixtures.js";
import { commit, fixture as buildFixture, landingsOf, listFiles, refsAndCount, remoteTip, type Fx } from "../core/land-fixtures.js";
import { data, expectTyped, type Run } from "./land-e2e-shape.js";
import { E2ECliFixture } from "../helpers/e2e-cli.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "cli.js");

let restoreGit: () => void;
beforeAll(() => {
  if (!existsSync(CLI)) throw new Error(`build first: ${CLI} is missing`);
});
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });
// T-577 B: each row's CLI children run under that row's own E2ECliFixture through minimalEnv(): the fixture's
// HOME, CODEX_HOME, STORYBLOQ_GLOBAL_DIR and XDG config plus this file's named variables, nothing inherited.
let e2e: E2ECliFixture;
beforeEach(async () => { e2e = await E2ECliFixture.create(); });
afterEach(async () => { await e2e.cleanup(); });


/**
 * Fixture templates (suite reliability). A land fixture is about ten git spawns plus a board init (0.4 s alone, far
 * more under load) and a copy is about 18 ms. Each board kind is built once, copied out of the tracked temp dirs
 * (afterEach removes those) into an untracked template, and every row gets a copy. The copy's one embedded path, the
 * origin remote URL in .git/config, is set to the copy's own origin with `git remote set-url`; every other path is
 * the Fx's, rebased. Each copy is checked against its template before a row sees it.
 */
type Kind = "repo" | "separate";
const templates = new Map<Kind, { readonly root: string; readonly fx: Fx }>();
let fixtureBuilds = 0;
afterAll(() => {
  for (const { root } of templates.values()) rmSync(root, { recursive: true, force: true });
  templates.clear();
});

/** Every path field of the Fx, with the `from` root replaced by `to`. */
function rebase(fx: Fx, from: string, to: string): Fx {
  const r = (s: string): string => (s.startsWith(from) ? to + s.slice(from.length) : s);
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(fx.env)) env[k] = v === undefined ? v : v.split(from).join(to);
  return {
    ...fx,
    base: r(fx.base), origin: r(fx.origin), repo: r(fx.repo), board: r(fx.board), home: r(fx.home),
    fake: r(fx.fake), gitleaks: r(fx.gitleaks), env,
    ticket: { ...fx.ticket, path: r(fx.ticket.path) }, issue: { ...fx.issue, path: r(fx.issue.path) },
  };
}

/** Files under dir whose bytes name `needle`. */
function filesNaming(dir: string, needle: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name)).filter((f) => readFileSync(f, "latin1").includes(needle));
}

/** What a copy must share with its template: refs, hooks, and the config other than the origin URL. */
function shape(repo: string): { refs: string; hooks: string[]; config: string } {
  return {
    refs: git(repo, "for-each-ref", "--format=%(refname) %(objectname)"),
    hooks: readdirSync(join(repo, ".git", "hooks")).sort(),
    config: git(repo, "config", "--local", "--list").split("\n").filter((l) => !l.startsWith("remote.origin.url=")).join("\n"),
  };
}

async function buildTemplate(kind: Kind): Promise<void> {
  fixtureBuilds++;
  const built = await buildFixture({ board: kind });
  const root = realpathSync(mkdtempSync(join(tmpdir(), `land-e2e-template-${kind}-`)));
  cpSync(built.base, root, { recursive: true });
  const fx = rebase(built, built.base, root);
  git(fx.repo, "remote", "set-url", "origin", fx.origin);
  templates.set(kind, { root, fx });
}
// Setup belongs in beforeAll, with its own budget, not inside the first row's.
// The builds run isolated from the machine's git configuration and identity, as every row is (beforeEach comes later).
beforeAll(async () => {
  const restore = isolateGit();
  try {
    await buildTemplate("repo");
    await buildTemplate("separate");
  } finally {
    restore();
  }
}, 60_000);

/** A fresh copy of the template: two git spawns (the remote URL and a status check) plus a file scan. */
function copyOf(kind: Kind): { readonly fx: Fx; readonly tpl: { readonly root: string; readonly fx: Fx } } {
  const tpl = templates.get(kind);
  if (tpl === undefined) throw new Error(`no ${kind} template: its beforeAll failed`);
  const base = tempDir("land");
  cpSync(tpl.root, base, { recursive: true });
  const fx = rebase(tpl.fx, tpl.root, base);
  git(fx.repo, "remote", "set-url", "origin", fx.origin);
  expect(filesNaming(base, tpl.root), "a copied fixture names its template").toEqual([]);
  expect(git(fx.repo, "status", "--porcelain"), "a copied fixture shows changes").toBe("");
  return { fx, tpl };
}
async function fixture(opts: { board?: Kind } = {}): Promise<Fx> {
  return copyOf(opts.board ?? "repo").fx;
}

afterAll(() => {
  // The regression guard for the templates: one build per board kind, however many rows ran.
  expect(fixtureBuilds).toBeLessThanOrEqual(2);
});

/**
 * CLI runs per row, pinned (suite reliability): one per row, so each row pays one cold CLI start; the rows that only
 * check the fixtures run none. A row that starts spawning more (a cost regression) or none (a dropped scenario) fails.
 */
const NO_CLI_ROWS: ReadonlySet<string> = new Set([
  "the templates were built isolated: every commit in them carries the fixture identity",
  "a copied fixture is its template: refs, hooks, config (but its own origin URL), HEAD and origin main, for each board kind",
]);
let spawns = 0;
afterEach((ctx) => {
  const n = spawns;
  spawns = 0;
  expect(n, `CLI runs in "${ctx.task.name}"`).toBe(NO_CLI_ROWS.has(ctx.task.name) ? 0 : 1);
});

function cli(fx: Fx, cwd: string, args: string[], extraEnv: Record<string, string> = {}): Run {
  const env: Record<string, string> = {
    PATH: fx.env.PATH!,
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LANG: "en_US.UTF-8",
    TZ: "UTC",
    CI: "1",
    ...extraEnv,
  };
  spawns++;
  const result = spawnSync(process.execPath, [CLI, "land", ...args], { cwd, env: e2e.minimalEnv(env), encoding: "utf-8", timeout: 60_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}


type Setup = (fx: Fx) => string[] | Promise<string[]>;
/**
 * Declares the same scenario as two rows, "<name> (text)" and "<name> (json)", each on its own fixture copy with
 * one CLI run (suite reliability: one cold CLI start per row). Each half holds that format's assertions.
 */
function bothRows(name: string, setup: Setup, check: {
  readonly text: (run: Run, fx: Fx) => void;
  readonly json: (run: Run, fx: Fx) => void;
}): void {
  it(`${name} (text)`, async () => {
    const fx = await fixture();
    check.text(cli(fx, fx.repo, await setup(fx)), fx);
  });
  it(`${name} (json)`, async () => {
    const fx = await fixture();
    check.json(cli(fx, fx.repo, [...(await setup(fx)), "--format", "json"]), fx);
  });
}

describe("storybloq land on the CLI (ISS-1432)", () => {
  it("the templates were built isolated: every commit in them carries the fixture identity", () => {
    for (const kind of ["repo", "separate"] as const) {
      const tpl = templates.get(kind)!;
      const ids = new Set(git(tpl.fx.repo, "log", "--all", "--format=%an <%ae> %cn <%ce>").trim().split("\n"));
      expect([...ids]).toEqual(["Fixture <fixture@example.invalid> Fixture <fixture@example.invalid>"]);
    }
  });

  it("a copied fixture is its template: refs, hooks, config (but its own origin URL), HEAD and origin main, for each board kind", () => {
    for (const kind of ["repo", "separate"] as const) {
      const { fx, tpl } = copyOf(kind);
      expect(shape(fx.repo)).toEqual(shape(tpl.fx.repo));
      expect(git(fx.repo, "rev-parse", "HEAD").trim()).toBe(tpl.fx.T);
      expect(git(fx.origin, "rev-parse", "refs/heads/main").trim()).toBe(tpl.fx.T);
      expect(git(fx.repo, "remote", "get-url", "origin").trim()).toBe(fx.origin);
    }
  });

  bothRows("X1: landed, exit 0", (fx) => [commit(fx, { "b.txt": "b\n" })], {
    text: (text) => {
      expect(text.status).toBe(0);
      expect(text.stdout).toMatch(/^land: repo /);
      expect(text.stdout).toMatch(/LANDED [0-9a-f]{40}/);
    },
    json: (json, fxJson) => {
      expect(json.status).toBe(0);
      const d = data(json);
      expectTyped(d);
      expect(d.status).toBe("landed");
      expect(d.receipt.status).toBe("not-requested");
      expect(remoteTip(fxJson)).toBe(d.sha);
    },
  });

  bothRows("X1: preflight HELD with --item, exit 1, receipt not-attempted", (fx) => [commit(fx, { "b.txt": "b\n" }), "--item", fx.ticket.display, "--branch", "a..b"], {
    text: (text) => {
      expect(text.status).toBe(1);
      expect(text.stdout).toContain("HELD 0 preflight: invalid branch name a..b");
    },
    json: (json) => {
      expect(json.status).toBe(1);
      const d = data(json);
      expectTyped(d);
      expect(d.held).toEqual({ step: "preflight", number: 0, reason: "invalid branch name a..b", outcomeUnknown: false });
      expect(d.receipt).toEqual({ status: "not-attempted", item: expect.any(String), reason: "held at step 0 preflight" });
    },
  });

  // X7: split on the comma, x{1 and 3}y would each be refused as invalid patterns at step 0.
  bothRows("X7: a pattern with a comma reaches land whole (arrayOption, comma literal)", (fx) => [commit(fx, { "b.txt": "xxy\n" }), "--hygiene-pattern", "q=x{1,3}y"], {
    text: (text) => {
      expect(text.status).toBe(1);
      expect(text.stdout).toContain("HELD 3 hygiene: b.txt:1 q");
    },
    json: (json) => {
      const d = data(json);
      expectTyped(d);
      expect(d.held).toEqual({ step: "hygiene", number: 3, reason: "b.txt:1 q", outcomeUnknown: false });
    },
  });

  bothRows("X8: an empty trailer pattern is kept and refused by name, not dropped", (fx) => [commit(fx, { "b.txt": "b\n" }), "--trailer-pattern", ""], {
    text: (text) => {
      expect(text.status).toBe(1);
      expect(text.stdout).toContain("HELD 0 preflight: invalid pattern trailer-pattern 1: empty");
    },
    json: (json) => {
      expect(data(json).held).toEqual({ step: "preflight", number: 0, reason: "invalid pattern trailer-pattern 1: empty", outcomeUnknown: false });
    },
  });

  bothRows("X8: an empty hygiene pattern is kept and refused by name, not dropped", (fx) => [commit(fx, { "b.txt": "b\n" }), "--hygiene-pattern", "a=AAA", "--hygiene-pattern", ""], {
    text: (text) => {
      expect(text.status).toBe(1);
    },
    json: (json) => {
      expect(data(json).held).toEqual({ step: "preflight", number: 0, reason: "invalid pattern hygiene-pattern 2: empty", outcomeUnknown: false });
    },
  });

  const deny = (fx: Fx) => {
    const hook = join(fx.origin, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho denied >&2\nexit 1\n");
    spawnSync("chmod", ["755", hook]);
    return [commit(fx, { "b.txt": "b\n" }), "--item", fx.ticket.display];
  };
  bothRows("X1: post-push HELD with --item, exit 1, receipt not-attempted", deny, {
    text: (text) => {
      expect(text.status).toBe(1);
      expect(text.stdout).toMatch(/HELD 5 push: rejected .*denied/);
    },
    json: (json, fxJson) => {
      expect(json.status).toBe(1);
      const d = data(json);
      expectTyped(d);
      expect(d.held?.number).toBe(5);
      expect(d.receipt.status).toBe("not-attempted");
      expect(landingsOf(fxJson.ticket.path)).toBeUndefined();
    },
  });

  bothRows("X1: skipped scan, exit 0", (fx) => [commit(fx, { "b.txt": "b\n" }), "--no-secrets-scan"], {
    text: (text) => {
      expect(text.status).toBe(0);
      expect(text.stdout).toContain("4 secrets skipped: --no-secrets-scan");
    },
    json: (json) => {
      const d = data(json);
      expectTyped(d);
      expect(d.steps.find((s) => s.step === "secrets")?.outcome).toBe("skipped");
    },
  });

  const poison = (fx: Fx) => {
    const raw = JSON.parse(readFileSync(fx.ticket.path, "utf-8")) as Record<string, unknown>;
    writeFileSync(fx.ticket.path, JSON.stringify({ ...raw, landings: "x" }, null, 2));
    return [commit(fx, { "b.txt": "b\n" }), "--item", fx.ticket.display];
  };
  bothRows("X1: partial receipt failure, exit 3", poison, {
    text: (text) => {
      expect(text.status).toBe(3);
      expect(text.stdout).toMatch(/LANDED [0-9a-f]{40} \(receipt not written: existing landings is not an array\)/);
    },
    json: (json) => {
      expect(json.status).toBe(3);
      const d = data(json);
      expectTyped(d);
      expect(d.status).toBe("landed");
      expect(d.receipt).toEqual({ status: "failed", item: expect.any(String), error: "existing landings is not an array" });
    },
  });

  bothRows("X1: unresolved remote, exit 1", (fx) => [commit(fx, { "b.txt": "b\n" }), "--remote", "nosuch"], {
    text: (text) => {
      expect(text.status).toBe(1);
      expect(text.stdout).toContain("remote nosuch unresolved");
    },
    json: (json) => {
      const d = data(json);
      expectTyped(d);
      expect(d.remoteUrl).toBeNull();
      expect(d.held?.reason).toBe("remote nosuch not found");
    },
  });

  it("X4: GIT_DIR in the CLI env steers neither land nor the report", async () => {
    const fx = await fixture();
    // The decoy repository lives inside this row's E2ECliFixture root: minimalEnv accepts GIT_DIR only there (ruling A).
    const second = join(e2e.root, "second");
    mkdirSync(second);
    git(second, "init", "-q", "-b", "main");
    writeFileSync(join(second, "s.txt"), "s\n");
    git(second, "add", "-A");
    git(second, "commit", "-q", "-m", "s");
    const before = refsAndCount(second);
    const sha = commit(fx, { "b.txt": "b\n" });
    const run = cli(fx, fx.repo, [sha, "--item", fx.ticket.display], {
      GIT_DIR: join(second, ".git"),
      GIT_OBJECT_DIRECTORY: join(second, ".git", "objects"),
    });
    expect(run.status).toBe(0);
    expect(remoteTip(fx)).toBe(sha);
    const rel = relative(fx.repo, fx.ticket.path);
    expect(run.stdout.split("\n")).toContain(`Git: ${rel} modified`);
    expect(refsAndCount(second)).toBe(before);
  });

  it("X5: the receipt-success JSON envelope", async () => {
    const fx = await fixture();
    const sha = commit(fx, { "b.txt": "b\n" });
    const run = cli(fx, fx.repo, [sha, "--item", fx.ticket.display, "--format", "json"]);
    expect(run.status).toBe(0);
    const d = data(run);
    expectTyped(d);
    expect(d.receipt.status).toBe("written");
    expect(Array.isArray(d.git)).toBe(true);
    expect(d.git!.length).toBeGreaterThan(0);
    for (const e of d.git!) {
      expect(typeof e.path).toBe("string");
      expect(typeof e.state).toBe("string");
    }
    expect("gitCommit" in d).toBe(false);
    expect("gitUnavailable" in d).toBe(false);
  });

  it("X6: a board beside the repository (outside its git root) is not used for the receipt: HELD 0 with no push (ISS-1503; was the gitUnavailable row, whose report is covered in board-git-failures)", async () => {
    const fx = await fixture({ board: "separate" });
    const sha = commit(fx, { "b.txt": "b\n" });
    const ticket = readFileSync(fx.ticket.path, "utf-8");
    const run = cli(fx, fx.board, [sha, "--repo", fx.repo, "--item", fx.ticket.display, "--format", "json"]);
    expect(run.status).toBe(1);
    const d = data(run);
    expect(d.held?.step).toBe("preflight");
    expect(d.held?.reason).toBe("no storybloq project found for --item");
    expect(remoteTip(fx)).toBe(fx.T);
    expect(readFileSync(fx.ticket.path, "utf-8")).toBe(ticket);
  });

  /** X9 setup: a separate board, an unreadable .story in the landed repository, one commit. */
  async function x9(): Promise<{ fx: Fx; cwd: string; sha: string; restore: () => void }> {
    // ISS-1503: the board is discovered from the landed repository, so the unreadable .story sits there.
    const fx = await fixture({ board: "separate" });
    const cwd = fx.repo;
    mkdirSync(join(cwd, ".story"), { recursive: true });
    chmodSync(join(cwd, ".story"), 0o000);
    const restore = (): void => chmodSync(join(cwd, ".story"), 0o755);
    try {
      return { fx, cwd, sha: commit(fx, { "b.txt": "b\n" }), restore };
    } catch (e) {
      restore(); // a setup error must not leave .story unreadable for teardown
      throw e;
    }
  }

  it("X9a: an unreadable board in the landed repository is HELD 0 with --item, and nothing is pushed", async () => {
    const { fx, cwd, sha, restore } = await x9();
    try {
      const held = cli(fx, cwd, [sha, "--repo", fx.repo, "--item", fx.ticket.display, "--format", "json"]);
      expect(held.status, held.stdout + held.stderr).toBe(1);
      const h = data(held);
      expectTyped(h);
      expect(h.held?.step).toBe("preflight");
      expect(h.held?.number).toBe(0);
      expect(h.held?.reason).toMatch(/^board could not be discovered: /);
      expect(remoteTip(fx)).toBe(fx.T);
    } finally {
      restore();
    }
  });

  it("X9b: an unreadable board in the landed repository does not stop land without --item", async () => {
    const { fx, cwd, sha, restore } = await x9();
    try {
      const landed = cli(fx, cwd, [sha, "--repo", fx.repo, "--format", "json"]);
      expect(landed.status, landed.stdout + landed.stderr).toBe(0);
      const d = data(landed);
      expectTyped(d);
      expect(d.status).toBe("landed");
      expect(remoteTip(fx)).toBe(sha);
    } finally {
      restore();
    }
  });

  for (const [row, extra] of [["X10a", []], ["X10b", ["--format", "json"]]] as const) {
    it(`${row}: a credential in the remote URL is HELD 0 and appears in no ${extra.length ? "JSON" : "text"} output and no board file`, async () => {
      const fx = await fixture();
      git(fx.repo, "config", "remote.origin.url", "https://user:SENTINEL-c4f1e9@127.0.0.1:9/x.git");
      const sha = commit(fx, { "b.txt": "b\n" });
      const run = cli(fx, fx.repo, [sha, "--item", fx.ticket.display, ...extra]);
      expect(run.status).toBe(1);
      expect(run.stdout).toContain("remote origin URL carries credentials; use a credential helper");
      expect(run.stdout + run.stderr).not.toContain("SENTINEL");
      for (const f of listFiles(join(fx.board, ".story"))) {
        expect(readFileSync(join(fx.board, ".story", f), "utf-8")).not.toContain("SENTINEL");
      }
    });
  }
});
