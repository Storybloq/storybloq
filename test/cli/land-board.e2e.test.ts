/**
 * ISS-1503: `storybloq land --item` records its receipt only on a board that
 * belongs to the landed repository. The board is discovered from that
 * repository (--repo, or the current directory) with STORYBLOQ_PROJECT_ROOT
 * ignored, and must sit inside the repository's git root; otherwise land holds
 * at preflight before any push. Runs the built CLI, with a git shim that logs
 * every push attempt.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupTempDirs, isolateGit } from "../mcp/board-git-fixtures.js";
import { GIT_BIN_DIR, commit, fixture, g, landingsOf, remoteTip, type Fx } from "../core/land-fixtures.js";
import { E2ECliFixture } from "../helpers/e2e-cli.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "..", "dist", "cli.js");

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


const pushLog = (fx: Fx): string => join(fx.base, "push-attempts.log");
const pushAttempts = (fx: Fx): number =>
  existsSync(pushLog(fx)) ? readFileSync(pushLog(fx), "utf-8").split("\n").filter(Boolean).length : 0;

/** The git shim: logs push attempts; `failTop` makes the board check's rev-parse fail. */
function shim(fx: Fx, failTop = false): void {
  const path = join(fx.fake, "git");
  writeFileSync(path, [
    "#!/bin/sh",
    `for a in "$@"; do [ "$a" = push ] && echo push >> "${pushLog(fx)}"; done`,
    ...(failTop ? [
      "top=; dir=",
      'for a in "$@"; do case "$a" in --show-toplevel) top=1;; --git-dir) dir=1;; esac; done',
      '[ -n "$top" ] && [ -z "$dir" ] && { echo "fatal: shim" >&2; exit 128; }',
    ] : []),
    `exec "${GIT_BIN_DIR}/git" "$@"`,
    "",
  ].join("\n"));
  chmodSync(path, 0o755);
}

interface Out { code: number | null; data: Record<string, unknown> & { status?: string; held?: { step: string; reason: string } } }

function land(fx: Fx, args: string[], cwd: string, extra: Record<string, string> = {}): Out {
  const env: Record<string, string> = {
    PATH: fx.env.PATH!,
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LANG: "en_US.UTF-8",
    TZ: "UTC",
    CI: "1",
    ...extra,
  };
  const r = spawnSync(process.execPath, [CLI, "land", ...args, "--format", "json"], { cwd, env: e2e.minimalEnv(env), encoding: "utf-8", timeout: 60_000 });
  let data: Out["data"];
  try {
    data = (JSON.parse(r.stdout) as { data: Out["data"] }).data;
  } catch {
    throw new Error(`unparsable output (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
  }
  return { code: r.status, data };
}

/** A git repository with its own bare remote and no .story/, at `dir`, one commit ahead of its remote. */
function nestedRepo(outer: Fx, dir: string): { origin: string; tip: string } {
  mkdirSync(dir, { recursive: true });
  const origin = join(outer.base, "inner-origin.git");
  g(outer.base, "init", "-q", "--bare", "-b", "main", origin);
  g(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "x.txt"), "x\n");
  g(dir, "add", "-A");
  g(dir, "commit", "-q", "-m", "x");
  g(dir, "remote", "add", "origin", origin);
  g(dir, "push", "-q", "origin", "main");
  writeFileSync(join(dir, "y.txt"), "y\n");
  g(dir, "add", "-A");
  g(dir, "commit", "-q", "-m", "y");
  return { origin, tip: g(origin, "rev-parse", "main").trim() };
}

describe("the CLI's receipt board belongs to the landed repository (ISS-1503)", () => {
  it("N1: from a nested repository with no board, the enclosing project's board is refused before any push", async () => {
    const outer = await fixture();
    shim(outer);
    const inner = join(outer.repo, "vendor", "inner");
    const { origin, tip } = nestedRepo(outer, inner);
    const ticket = readFileSync(outer.ticket.path, "utf-8");
    const r = land(outer, ["HEAD", "--item", outer.ticket.display], inner);
    expect(r.code).not.toBe(0);
    expect(r.data.held?.step).toBe("preflight");
    expect(r.data.held?.reason).toBe(`board could not be discovered: board ${realpathSync(outer.board)} is outside the repository ${realpathSync(inner)}`);
    expect(pushAttempts(outer)).toBe(0);
    expect(g(origin, "rev-parse", "main").trim()).toBe(tip);
    expect(readFileSync(outer.ticket.path, "utf-8")).toBe(ticket);
  }, 60_000);

  it("N2: the same from a subdirectory of the nested repository", async () => {
    const outer = await fixture();
    shim(outer);
    const inner = join(outer.repo, "vendor", "inner");
    const { origin, tip } = nestedRepo(outer, inner);
    const sub = join(inner, "deep", "er");
    mkdirSync(sub, { recursive: true });
    const ticket = readFileSync(outer.ticket.path, "utf-8");
    const r = land(outer, ["HEAD", "--item", outer.ticket.display], sub);
    expect(r.data.held?.step).toBe("preflight");
    expect(r.data.held?.reason).toContain("is outside the repository");
    expect(pushAttempts(outer)).toBe(0);
    expect(g(origin, "rev-parse", "main").trim()).toBe(tip);
    expect(readFileSync(outer.ticket.path, "utf-8")).toBe(ticket);
  }, 60_000);

  it("N3: a repository reached through a symlinked path, as cwd and as --repo, still lands and records on its own board", async () => {
    const fx = await fixture();
    shim(fx);
    const link = join(fx.base, "linked");
    symlinkSync(fx.repo, link);
    const sha = commit(fx, { "b.txt": "b\n" });
    const r = land(fx, ["HEAD", "--item", fx.ticket.display], link);
    expect(r.code).toBe(0);
    expect(r.data.status).toBe("landed");
    expect(remoteTip(fx)).toBe(sha);
    // Named by --repo through the link, from outside it: only realpath on both sides matches.
    const sha2 = commit(fx, { "c.txt": "c\n" });
    const r2 = land(fx, ["HEAD", "--repo", link, "--item", fx.ticket.display], fx.base);
    expect(r2.code).toBe(0);
    expect(remoteTip(fx)).toBe(sha2);
    expect(landingsOf(fx.ticket.path)).toHaveLength(2);
  }, 60_000);

  it("N5: STORYBLOQ_PROJECT_ROOT naming another board is ignored: the receipt goes on the landed repository's board", async () => {
    const fx = await fixture();
    const other = await fixture();
    shim(fx);
    const otherTicket = readFileSync(other.ticket.path, "utf-8");
    expect(other.ticket.display).toBe(fx.ticket.display);
    const sha = commit(fx, { "b.txt": "b\n" });
    const r = land(fx, ["HEAD", "--item", fx.ticket.display], fx.repo, { STORYBLOQ_PROJECT_ROOT: other.board });
    expect(r.code).toBe(0);
    expect(remoteTip(fx)).toBe(sha);
    expect(landingsOf(fx.ticket.path)).toHaveLength(1);
    expect(readFileSync(other.ticket.path, "utf-8")).toBe(otherTicket);
  }, 60_000);

  it("N6: a repository root that git cannot report holds at preflight with no push", async () => {
    const fx = await fixture();
    shim(fx, true);
    commit(fx, { "b.txt": "b\n" });
    const ticket = readFileSync(fx.ticket.path, "utf-8");
    const r = land(fx, ["HEAD", "--item", fx.ticket.display], fx.repo);
    expect(r.data.held?.step).toBe("preflight");
    expect(r.data.held?.reason).toContain("board check: repository root unknown for ");
    expect(pushAttempts(fx)).toBe(0);
    expect(remoteTip(fx)).toBe(fx.T);
    expect(readFileSync(fx.ticket.path, "utf-8")).toBe(ticket);
  }, 60_000);
});

