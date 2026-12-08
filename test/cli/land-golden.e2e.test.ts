/**
 * ISS-1488 commit 1 (plan A v4, F1-golden): `storybloq land` output at the
 * real CLI boundary, through the built binary, for the three shapes the
 * refactor must not change: held at preflight, held at fast-forward, and
 * landed with an item (a receipt written, with the board git report). Each
 * shape is pinned in JSON and in text. The goldens were captured on the
 * pre-refactor code (9e13823a) and must stay byte-identical after it, apart
 * from the per-run values `normalise` replaces (shas, temp paths, times).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupTempDirs, isolateGit } from "../mcp/board-git-fixtures.js";
import { GIT_BIN_DIR, commit, fixture, landingsOf, remoteTip, type Fx } from "../core/land-fixtures.js";
import { E2ECliFixture } from "../helpers/e2e-cli.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "..", "dist", "cli.js");
const GOLDEN = join(HERE, "..", "fixtures", "land-golden");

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


function cli(fx: Fx, args: string[], cwd: string = fx.board): string {
  const env: Record<string, string> = {
    PATH: fx.env.PATH!,
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LANG: "en_US.UTF-8",
    TZ: "UTC",
    CI: "1",
  };
  const r = spawnSync(process.execPath, [CLI, "land", ...args], { cwd, env: e2e.minimalEnv(env), encoding: "utf-8", timeout: 60_000 });
  return `exit ${r.status}\n--- stdout\n${r.stdout}--- stderr\n${r.stderr}`;
}

/** Per-run values only: temp paths, shas (numbered by first appearance), ISO times. */
function normalise(fx: Fx, text: string): string {
  let out = text;
  for (const p of [realpathSync(fx.base), fx.base]) out = out.split(p).join("<BASE>");
  const seen = new Map<string, string>();
  out = out.replace(/\b[0-9a-f]{40}\b/g, (h) => {
    if (!seen.has(h)) seen.set(h, `<SHA${seen.size + 1}>`);
    return seen.get(h)!;
  });
  const short = new Map<string, string>();
  for (const [h, name] of seen) short.set(h.slice(0, 8), name.replace(">", ":8>"));
  out = out.replace(/\b[0-9a-f]{8}\b/g, (h) => short.get(h) ?? h);
  return out.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<TIME>");
}

describe("land output at the CLI boundary (ISS-1488 F1-golden)", () => {
  for (const format of ["json", "md"] as const) {
    it(`held at preflight (${format})`, async () => {
      const fx = await fixture();
      commit(fx, { "b.txt": "b\n" });
      const out = cli(fx, ["HEAD", "--item", "T-999", "--format", format]);
      await expect(normalise(fx, out)).toMatchFileSnapshot(join(GOLDEN, `held-preflight.${format}.txt`));
    }, 60_000);

    it(`held at fast-forward (${format})`, async () => {
      const fx = await fixture();
      const out = cli(fx, [fx.T, "--format", format]);
      await expect(normalise(fx, out)).toMatchFileSnapshot(join(GOLDEN, `held-fast-forward.${format}.txt`));
    }, 60_000);

    it(`held at push, outcome unknown (${format}) (ISS-1504)`, async () => {
      const fx = await fixture();
      // The real push runs; its porcelain output is lost, so land cannot tell what happened.
      const shim = join(fx.fake, "git");
      writeFileSync(shim, [
        "#!/bin/sh",
        'for a in "$@"; do [ "$a" = push ] && { "' + GIT_BIN_DIR + '/git" "$@" > /dev/null; exit $?; }; done',
        `exec "${GIT_BIN_DIR}/git" "$@"`,
        "",
      ].join("\n"));
      chmodSync(shim, 0o755);
      commit(fx, { "b.txt": "b\n" });
      const out = cli(fx, ["HEAD", "--format", format]);
      await expect(normalise(fx, out)).toMatchFileSnapshot(join(GOLDEN, `held-push-unknown.${format}.txt`));
    }, 60_000);

    it(`landed with an item (${format})`, async () => {
      const fx = await fixture();
      commit(fx, { "b.txt": "b\n" });
      const out = cli(fx, ["HEAD", "--item", fx.ticket.display, "--format", format]);
      await expect(normalise(fx, out)).toMatchFileSnapshot(join(GOLDEN, `landed-item.${format}.txt`));
    }, 60_000);
  }
});

describe("the CLI board is the landed repository's (ISS-1488 M10, inverted by ISS-1503)", () => {
  it("with --repo elsewhere, the receipt lands on the --repo board, never the cwd board", async () => {
    const here = await fixture();
    const there = await fixture();
    const sha = commit(there, { "b.txt": "b\n" });
    const hereTicket = readFileSync(here.ticket.path, "utf-8");
    // Both boards hold the same display id, so a board taken from cwd would accept the receipt.
    expect(there.ticket.display).toBe(here.ticket.display);
    const out = cli(there, ["HEAD", "--repo", there.repo, "--item", here.ticket.display, "--format", "json"], here.board);
    expect(out.startsWith("exit 0\n")).toBe(true);
    expect(remoteTip(there)).toBe(sha);
    expect(landingsOf(there.ticket.path)).toHaveLength(1);
    expect(readFileSync(here.ticket.path, "utf-8")).toBe(hereTicket);
  }, 60_000);
});
