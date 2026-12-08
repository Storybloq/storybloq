/**
 * T-576 commit 3: the published 1.16.0, the newest released CLI, meets a
 * board that `land --item --close` published. The closed record carries
 * `landings` (the in-closing-commit receipt) and `checkpointEvidence` (its
 * released checkpoint). 1.16.0 reads it, rewrites its title and description
 * without losing either field, and its merge driver is characterized on two
 * branches that each appended a landing. If 1.16.0 drops or duplicates a
 * landing, the close is not exposed (close plan v4 section 10).
 *
 * The CLI is the 1.16.0 pin in old-dists.json, read from the prefix
 * `npm run compat:fetch` installs (sha256-checked; never the network at test
 * time): skipped without it, a failure in required mode. Each run gets a
 * scratch HOME.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanupTempDirs, isolateGit, tempDir } from "../mcp/board-git-fixtures.js";
import { handleCheckpointCreate, handleCheckpointEnable } from "../../src/cli/commands/checkpoint.js";
import { handleTicketUpdate } from "../../src/cli/commands/ticket.js";
import { resolveCheckpoint } from "../../src/core/checkpoint-lifecycle.js";
import { threeWayMerge } from "../../src/core/merge-driver.js";
import { MERGE_DRIVER_CMD } from "../../src/core/team-setup.js";
import { loadProject } from "../../src/core/project-loader.js";
import { commit, fixture, g, otherClone, remoteTip, runLand, type Fx } from "../core/land-fixtures.js";
import { requireOldDists } from "./old-dists.js";
import { E2ECliFixture } from "../helpers/e2e-cli.js";

const NEWEST = "1.16.0";
const { dists, skip } = requireOldDists([NEWEST]);
const bin = dists[0] ? dirname(dists[0].bin) : "";
const EMAIL = "owner@example.test";
const idOf = (output: string): string => (JSON.parse(output) as { data: { id: string } }).data.id;

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });

interface Closed { fx: Fx; dir: string; rel: string; display: string }

/** A ticket blocked by an answered checkpoint, closed by `land --item --close`; `dir` is a fresh clone of the remote, the board as published. */
async function closedBoard(): Promise<Closed> {
  const fx = await fixture();
  await handleCheckpointEnable("json", fx.board);
  const cp = idOf((await handleCheckpointCreate({ title: "Pick", owner: "owner", kind: "decision", question: "a or b?", phase: null }, "json", fx.board)).output);
  await handleTicketUpdate(fx.ticket.id, { blockedBy: [cp] }, "json", fx.board);
  const proj = await loadProject(fx.board);
  const oc = proj.state.tickets.find((t) => t.id === cp)!.ownerCheckpoint as { generation: number; revision: number; digest: string };
  await resolveCheckpoint(fx.board, cp, { generation: oc.generation, revision: oc.revision, digest: oc.digest }, { response: "a", actor: EMAIL });
  g(fx.repo, "add", "-A");
  g(fx.repo, "commit", "-q", "-m", "checkpoint");
  g(fx.repo, "push", "-q", "origin", "main");
  fx.T = remoteTip(fx)!;
  const c1 = commit(fx, { "c1.txt": "1\n" }, "c1");
  const run = await runLand(fx, { sha: `${fx.T}..${c1}`, item: fx.ticket.display, close: {} });
  expect(run.result.held?.reason ?? "landed").toBe("landed");
  expect(run.result.receipt.status).toBe("in-closing-commit");
  return { fx, dir: otherClone(fx, "closed"), rel: fx.ticket.path.slice(fx.repo.length + 1), display: fx.ticket.display };
}

const record = (c: Closed): Record<string, unknown> => JSON.parse(readFileSync(join(c.dir, c.rel), "utf-8")) as Record<string, unknown>;

describe.skipIf(skip !== null)(`T-576: ${NEWEST} on a board a close published${skip ? ` (${skip})` : ""}`, () => {
  let home: string;
  beforeEach(() => { home = tempDir("t576-old-home"); });
  // T-577 B: the old client and its shell commands run under this row's own E2ECliFixture through minimalEnv(): its
  // HOME, CODEX_HOME, STORYBLOQ_GLOBAL_DIR and XDG config plus the variables in env(); `home` keeps only the git config.
  let e2e: E2ECliFixture;
  beforeEach(async () => { e2e = await E2ECliFixture.create(); });
  afterEach(async () => { await e2e.cleanup(); });
  const env = (): Record<string, string> => ({ PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" });
  const old = (cwd: string, ...args: string[]) => spawnSync(join(bin, "storybloq"), args, { cwd, encoding: "utf-8", timeout: 60_000, env: e2e.minimalEnv(env()) });

  it("X0: is the pinned version", () => {
    expect(execFileSync(join(bin, "storybloq"), ["--version"], { encoding: "utf-8", env: e2e.minimalEnv(env()) }).trim()).toBe(NEWEST);
  });

  it("X1: reads the closed board; the item reads complete", async () => {
    const c = await closedBoard();
    const rec = record(c);
    expect(rec.status).toBe("complete");
    expect(Array.isArray(rec.landings) && (rec.landings as unknown[]).length).toBe(1);
    expect(Array.isArray(rec.checkpointEvidence)).toBe(true);
    const get = old(c.dir, "ticket", "get", c.display, "--format", "json");
    expect(get.status, get.stderr).toBe(0);
    expect((JSON.parse(get.stdout) as { data: { status: string } }).data.status).toBe("complete");
    for (const args of [["ticket", "list"], ["status"], ["validate"]]) {
      const r = old(c.dir, ...args);
      expect(r.status, `${args.join(" ")}: ${r.stdout}${r.stderr}`).toBe(0);
    }
  }, 120_000);

  for (const [row, flag] of [["X2", "--title"], ["X3", "--description"]] as const) {
    it(`${row}: a ${flag} rewrite keeps landings and checkpointEvidence byte-equal, and this build still reads them`, async () => {
      const c = await closedBoard();
      const before = record(c);
      expect(before.landings).toBeDefined();
      expect(before.checkpointEvidence).toBeDefined();
      const r = old(c.dir, "ticket", "update", c.display, flag, "Rewritten by 1.16.0");
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const after = record(c);
      expect(after[flag === "--title" ? "title" : "description"]).toBe("Rewritten by 1.16.0");
      expect(JSON.stringify(after.landings)).toBe(JSON.stringify(before.landings));
      expect(JSON.stringify(after.checkpointEvidence)).toBe(JSON.stringify(before.checkpointEvidence));
      const t = (await loadProject(c.dir)).state.tickets.find((x) => x.id === c.fx.ticket.id)! as unknown as Record<string, unknown>;
      expect(t.landings).toEqual(before.landings);
      expect(t.checkpointEvidence).toEqual(before.checkpointEvidence);
      expect(t.status).toBe("complete");
    }, 120_000);
  }

  it("X4: two branches that each appended a landing: this build's merge unions them; 1.16.0's merge driver records a conflict that keeps both sides whole", async () => {
    const c = await closedBoard();
    const base = record(c);
    const first = (base.landings as Array<Record<string, unknown>>)[0]!;
    const landing = (n: string) => ({ ...first, sha: n.repeat(40), priorTip: first.sha, landedAt: `2026-11-1${n === "a" ? 1 : 2}T12:00:00.000Z` });
    const ours = { ...base, landings: [first, landing("a")] };
    const theirs = { ...base, landings: [first, landing("b")] };
    const shas = (l: unknown) => (l as Array<{ sha: string }>).map((x) => x.sha).sort();
    const want = [first.sha as string, "a".repeat(40), "b".repeat(40)].sort();

    const mine = threeWayMerge(base, ours, theirs, "ticket");
    expect(mine.clean).toBe(true);
    expect(shas(mine.merged.landings)).toEqual(want);

    const dir = join(c.dir, ".merge");
    mkdirSync(dir);
    const side = (name: string, body: object) => { const p = join(dir, `${name}.json`); writeFileSync(p, JSON.stringify(body, null, 2) + "\n"); return p; };
    const [pb, po, pt] = [side("base", base), side("ours", ours), side("theirs", theirs)];
    const q = (p: string) => `'${p.replace(/'/g, "'\\''")}'`;
    const cmd = MERGE_DRIVER_CMD.replace("%O", q(pb)).replace("%A", q(po)).replace("%B", q(pt)).replace("%P", q(c.rel));
    const r = spawnSync("sh", ["-c", cmd], { cwd: c.dir, encoding: "utf-8", timeout: 60_000, env: e2e.minimalEnv(env()) });
    // Characterization: 1.16.0 does not know `landings` is append-only. It merges
    // nothing: the field keeps the base value, both sides are kept whole in a
    // _conflicts entry, and the driver exits 1 so git records a conflict.
    // Neither appended landing is lost or doubled; both wait for a resolve.
    expect(r.status, r.stdout + r.stderr).toBe(1);
    const out = JSON.parse(readFileSync(po, "utf-8")) as Record<string, unknown>;
    expect(shas(out.landings)).toEqual([first.sha as string]);
    const conflicts = out._conflicts as Array<{ field: string; base: unknown; ours: unknown; theirs: unknown }>;
    expect(conflicts.map((x) => x.field)).toEqual(["landings"]);
    expect(conflicts[0]!.base).toEqual(base.landings);
    expect(conflicts[0]!.ours).toEqual(ours.landings);
    expect(conflicts[0]!.theirs).toEqual(theirs.landings);

    // This build's resolve on that record never drops a landing: a one-sided
    // field choice or value is refused as append-only, a bulk side choice
    // leaves the conflict open, and --receipt finds no receipt conflict (the
    // entry is a plain field conflict); only --field landings --keep both settles it. The record's content is unchanged each time (a bulk choice rewrites the file, keys reordered).
    writeFileSync(join(c.dir, c.rel), readFileSync(po, "utf-8"));
    const snap = readFileSync(join(c.dir, c.rel), "utf-8");
    const { handleResolve } = await import("../../src/cli/commands/conflicts.js");
    const attempt = async (opts: Record<string, unknown>): Promise<string> => {
      writeFileSync(join(c.dir, c.rel), snap);
      try { return (await handleResolve(c.display, c.dir, { ...opts, format: "json" } as never)).output; }
      catch (e) { return `THROW ${(e as Error).message}`; }
      finally { expect(JSON.parse(readFileSync(join(c.dir, c.rel), "utf-8"))).toEqual(JSON.parse(snap)); }
    };
    for (const opts of [{ field: "landings", use: "ours" }, { field: "landings", use: "theirs" }, { field: "landings", value: [] }]) {
      expect(await attempt(opts)).toMatch(/^THROW --field "landings" names the append-only field landings, which is never replaced or deleted/);
    }
    for (const use of ["ours", "theirs"]) {
      const out = JSON.parse(await attempt({ use })) as { data: { resolved: string[]; remaining: number; fullyResolved: boolean } };
      expect(out.data).toMatchObject({ resolved: [], remaining: 1, fullyResolved: false });
    }
    for (const sha of [first.sha as string, "a".repeat(40)]) {
      expect(await attempt({ receipt: sha, keep: "both" })).toBe(`THROW No receipt conflict for "${sha}" on ${c.display}.`);
    }
    // The settlement: --field landings --keep both writes exactly this build's union and clears the conflict.
    writeFileSync(join(c.dir, c.rel), snap);
    await handleResolve(c.display, c.dir, { field: "landings", keep: "both" } as never);
    const settled = JSON.parse(readFileSync(join(c.dir, c.rel), "utf-8")) as Record<string, unknown>;
    expect(settled.landings).toEqual(mine.merged.landings);
    expect(settled._conflicts).toBeUndefined();
  }, 120_000);
});
