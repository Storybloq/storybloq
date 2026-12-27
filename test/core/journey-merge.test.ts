/**
 * T-572 C: journey merge protection. The tracked `.story/.gitattributes`
 * marks journeys `merge=binary` in its own block, so a clone without the
 * per-clone override records a conflict; a clone this build set up merges
 * them with protocol 6, which never loads tickets. The published 1.16.0 rows
 * run a packed 1.16.0 when SB1160_CLI names its dist/cli.js (installed in a
 * scratch folder; nothing is sent anywhere), and are skipped otherwise.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E2ECliFixture, CLI_PATH } from "../helpers/e2e-cli.js";
import { git as fixtureGit, gitAllowFailure } from "../helpers/git-fixture.js";
import { initProject } from "../../src/core/init.js";
import {
  JOURNEY_BLOCK_BEGIN, MERGE_DRIVER_V6_NAME, effectiveMergeDriver, hasCheckpointGitattributes, hasJourneyGitattributes,
  teamSetup, writeCheckpointGitattributes, writeJourneyGitattributes,
} from "../../src/core/team-setup.js";
import { mergeJourney, type JourneyMergeOutcome } from "../../src/core/journey-merge.js";
import { handleMergeDriver } from "../../src/cli/commands/merge-driver.js";
import { loadJourneys } from "../../src/core/journeys.js";

type Raw = Record<string, unknown>;
/** The merge outcome, failing the row on a refusal. */
const mj = (b: Raw, o: Raw, t: Raw, opts?: { emptyBase?: boolean }): JourneyMergeOutcome => {
  const r = mergeJourney(b, o, t, opts);
  if ("refused" in r) throw new Error(r.refused);
  return r;
};
const J = (n: number) => `j-${String(n).padStart(16, "0")}`;
const T = (n: number) => `T-${String(n).padStart(3, "0")}`;
const journey = (children: string[], extra: Raw = {}): Raw => ({ id: J(1), title: "Journey 1", scope: "release", children, createdDate: "2026-12-07", ...extra });
// Skipped only when SB1160_CLI is unset; a set path must exist and report 1.16.0 (checked in beforeAll).
const OLD = process.env.SB1160_CLI ?? "";
const old = OLD !== "" ? it : it.skip;

let fixture: E2ECliFixture;
beforeAll(async () => {
  fixture = await E2ECliFixture.create();
  if (OLD !== "") {
    if (!existsSync(OLD)) throw new Error(`SB1160_CLI names ${OLD}, which does not exist`);
    const v = spawnSync(process.execPath, [OLD, "--version"], { encoding: "utf-8", env: fixture.env(), timeout: 60_000 });
    if (v.stdout.trim().split("\n").at(-1) !== "1.16.0") throw new Error(`SB1160_CLI reports ${JSON.stringify(v.stdout.trim())}, not 1.16.0`);
    // The version alone cannot tell the published build from an unbumped checkout: the published 1.16.0 never served protocol 6.
    const p6 = spawnSync(process.execPath, [OLD, "merge-driver", "--protocol", "6", "--capabilities"], { encoding: "utf-8", env: fixture.env(), timeout: 60_000 });
    if (p6.status === 0) throw new Error(`SB1160_CLI (${OLD}) serves protocol 6, so it is not the published 1.16.0`);
  }
});
afterAll(async () => { await fixture.cleanup(); });
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };

describe("mergeJourney (stable ids only, no tickets)", () => {
  it("merges children as a set: both sides' additions kept, a removal by either side wins, sorted", () => {
    const r = mj(journey([T(1), T(2), T(3)]), journey([T(1), T(3), T(5)]), journey([T(1), T(2), T(4)]))!;
    expect(r.result.clean).toBe(true);
    expect(r.result.merged.children).toEqual([T(1), T(4), T(5)]);
  });
  it("records a two-sided disagreement in _conflicts and keeps ours", () => {
    const r = mj(journey([]), journey([], { title: "Ours" }), journey([], { title: "Theirs" }))!;
    expect(r.result.clean).toBe(false);
    expect(r.result.merged.title).toBe("Ours");
    expect(r.result.merged._conflicts).toEqual([{ fieldPath: "title", field: "title", kind: "field", base: "Journey 1", ours: "Ours", theirs: "Theirs" }]);
  });
  it("one-sided edits merge clean; a child that is not a stable id is kept and named", () => {
    const r = mj(journey([]), journey(["T-1 alias"], { notes: "n" }), journey([], { scope: "after" }))!;
    expect(r.result.clean).toBe(true);
    expect(r.result.merged).toMatchObject({ notes: "n", scope: "after", children: ["T-1 alias"] });
    expect(r.invalidChildren).toEqual(["T-1 alias"]);
  });
  it("refuses children that are not a list of strings", () => {
    expect(mergeJourney(journey([]), journey([]), { ...journey([]), children: "T-001" })).toMatchObject({ refused: expect.stringContaining("theirs") });
    expect(mergeJourney(journey([]), journey([]), { ...journey([]), children: [1] })).toMatchObject({ refused: expect.stringContaining("theirs") });
  });
  it("C2: a missing children field on either descendant or an existing base is refused, never read as removing every child", () => {
    const { children: _drop, ...bare } = journey([T(1)]);
    expect(mergeJourney(journey([T(1)]), bare, journey([T(1), T(2)]))).toMatchObject({ refused: expect.stringContaining("ours") });
    expect(mergeJourney(journey([T(1)]), journey([T(1), T(2)]), bare)).toMatchObject({ refused: expect.stringContaining("theirs") });
    expect(mergeJourney(bare, journey([T(1)]), journey([T(1)]))).toMatchObject({ refused: expect.stringContaining("base") });
    // An empty object is the add/add ancestor only when the driver says so.
    expect(mergeJourney({}, journey([T(1)]), journey([T(2)]))).toMatchObject({ refused: expect.stringContaining("base") });
    expect(mj({}, journey([T(1)]), journey([T(2)]), { emptyBase: true }).result.merged.children).toEqual([T(1), T(2)]);
  });
  it("C1: any side carrying unresolved conflicts is refused; an empty _conflicts list is not a conflict", () => {
    const held = journey([T(1)], { _conflicts: [{ fieldPath: "title", field: "title", kind: "field", base: "a", ours: "b", theirs: "c" }] });
    for (const [b, o, t, side] of [[held, journey([T(1)]), journey([T(1)]), "base"], [journey([T(1)]), held, journey([T(1), T(2)]), "ours"], [journey([T(1)]), journey([T(1)]), held, "theirs"]] as const) {
      expect(mergeJourney(b, o, t)).toMatchObject({ refused: expect.stringContaining(`${side} carries unresolved merge conflicts`) });
    }
    expect(mj(journey([]), journey([], { _conflicts: [] }), journey([T(2)])).result.clean).toBe(true);
  });
});

describe("the driver's journey branch", () => {
  function files(base: Raw, ours: Raw, theirs: Raw) {
    const d = temp("t572c-drv-");
    mkdirSync(join(d, ".story", "journeys"), { recursive: true });
    writeFileSync(join(d, ".story", "config.json"), JSON.stringify({ version: 2, schemaVersion: 1, project: "p", type: "x", language: "ts", features: {} }));
    const p = (n: string, v: Raw) => { const f = join(d, n); writeFileSync(f, JSON.stringify(v)); return f; };
    return { d, o: p("o", base), a: p("a", ours), b: p("b", theirs) };
  }
  const run = (f: ReturnType<typeof files>, protocol?: number) => {
    const cwd = process.cwd();
    process.chdir(f.d);
    try { return handleMergeDriver(f.o, f.a, f.b, `.story/journeys/${J(1)}.json`, protocol); } finally { process.chdir(cwd); }
  };
  it.each([undefined, 4, 5])("protocol %s on a journey exits 2 and writes nothing", (protocol) => {
    const f = files(journey([]), journey([T(1)]), journey([T(2)]));
    const before = readFileSync(f.a, "utf-8");
    expect(run(f, protocol)).toBe(2);
    expect(readFileSync(f.a, "utf-8")).toBe(before);
  });
  it("protocol 6 merges into %A; a conflict exits 1 with _conflicts", () => {
    const f = files(journey([]), journey([T(1)]), journey([T(2)]));
    expect(run(f, 6)).toBe(0);
    expect(JSON.parse(readFileSync(f.a, "utf-8")).children).toEqual([T(1), T(2)]);
    const g = files(journey([]), journey([], { title: "A" }), journey([], { title: "B" }));
    expect(run(g, 6)).toBe(1);
    expect(JSON.parse(readFileSync(g.a, "utf-8"))._conflicts).toHaveLength(1);
  });
  it("C1: ours holding a title conflict while theirs only adds a child stays conflicted; ours byte-identical, exit 2", () => {
    const ours = journey([T(1)], { title: "Ours", _conflicts: [{ fieldPath: "title", field: "title", kind: "field", base: "Journey 1", ours: "Ours", theirs: "X" }] });
    const f = files(journey([T(1)]), ours, journey([T(1), T(2)]));
    const before = readFileSync(f.a, "utf-8");
    expect(run(f, 6)).toBe(2);
    expect(readFileSync(f.a, "utf-8")).toBe(before);
  });
  it("C2: children missing on ours or theirs exits 2 with ours unchanged; an empty add/add ancestor still merges", () => {
    const { children: _drop, ...bare } = journey([T(1)]);
    for (const [o, t] of [[bare, journey([T(1), T(2)])], [journey([T(1), T(2)]), bare]] as const) {
      const f = files(journey([T(1)]), o, t);
      const before = readFileSync(f.a, "utf-8");
      expect(run(f, 6)).toBe(2);
      expect(readFileSync(f.a, "utf-8")).toBe(before);
    }
    const g = files(journey([]), journey([T(1)]), journey([T(2)]));
    writeFileSync(g.o, "");
    expect(run(g, 6)).toBe(0);
    expect(JSON.parse(readFileSync(g.a, "utf-8")).children).toEqual([T(1), T(2)]);
  });
  it("protocol 6 refuses an output that would not load (exit 2, nothing written)", () => {
    const f = files(journey([]), journey([], { scope: "never" }), journey([T(2)]));
    const before = readFileSync(f.a, "utf-8");
    expect(run(f, 6)).toBe(2);
    expect(readFileSync(f.a, "utf-8")).toBe(before);
  });
});

describe("journeys through git", () => {
  /** A team ledger with one journey committed on main. */
  async function repo() {
    const repo = temp("t572c-");
    const g = (...args: string[]) => fixtureGit(repo, ["-c", "user.name=t", "-c", "user.email=t@t.t", "-c", "commit.gpgsign=false", ...args], { env: { GIT_MERGE_AUTOEDIT: "no" } });
    g("init", "-q", "-b", "main");
    await initProject(repo, { name: "t572c" });
    const cfg = join(repo, ".story", "config.json");
    writeFileSync(cfg, JSON.stringify({ ...JSON.parse(readFileSync(cfg, "utf-8")), team: { enabled: true } }, null, 2) + "\n");
    mkdirSync(join(repo, ".story", "journeys"), { recursive: true });
    const path = join(repo, ".story", "journeys", `${J(1)}.json`);
    const put = (v: Raw) => writeFileSync(path, JSON.stringify(v, null, 2) + "\n");
    put(journey([T(1)]));
    return { repo, g, path, put };
  }
  type R = Awaited<ReturnType<typeof repo>>;
  /** Commit what is there on main, then diverge and merge theirs into ours through `cli`. */
  function diverge(r: R, ours: Raw, theirs: Raw, cli: string = CLI_PATH) {
    const shim = temp("t572c-bin-");
    writeFileSync(join(shim, "storybloq"), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 });
    r.g("add", "-A");
    r.g("commit", "-q", "-m", "base");
    r.g("checkout", "-q", "-b", "theirs");
    r.put(theirs);
    r.g("commit", "-q", "-am", "theirs");
    r.g("checkout", "-q", "main");
    r.g("checkout", "-q", "-b", "ours");
    r.put(ours);
    r.g("commit", "-q", "-am", "ours");
    return gitAllowFailure(r.repo, ["-c", "user.name=t", "-c", "user.email=t@t.t", "merge", "--no-edit", "theirs"], {
      // T-577 A: the driver git runs inherits the fixture's isolated environment, not only its HOME.
      baseEnv: fixture.env(), env: { GIT_MERGE_AUTOEDIT: "no", PATH: `${shim}:${process.env.PATH ?? ""}` },
    });
  }
  const conflicted = (r: R) => r.g("ls-files", "-u").includes(`journeys/${J(1)}.json`);
  const rel = `.story/journeys/${J(1)}.json`;

  it("no registration (only the tracked block): divergent edits record a conflict, the file is never text-merged", async () => {
    const r = await repo();
    await writeJourneyGitattributes(join(r.repo, ".story"));
    expect(effectiveMergeDriver(r.repo, rel)).toBe("binary");
    const m = diverge(r, journey([T(1), T(2)]), journey([T(1), T(3)]));
    expect(m.status).not.toBe(0);
    expect(conflicted(r)).toBe(true);
    expect(readFileSync(r.path, "utf-8")).not.toContain("<<<<<<<");
  });

  it("this build's setup: the tracked block plus a per-clone v6 line; divergent child edits merge clean, never loading tickets", async () => {
    const r = await repo();
    await teamSetup(r.repo);
    expect(hasJourneyGitattributes(join(r.repo, ".story"))).toBe(true);
    expect(effectiveMergeDriver(r.repo, rel)).toBe(MERGE_DRIVER_V6_NAME);
    // A ticket file no loader could read: the journey merge must not care.
    mkdirSync(join(r.repo, ".story", "tickets"), { recursive: true });
    writeFileSync(join(r.repo, ".story", "tickets", "T-001.json"), "{ not json");
    const m = diverge(r, journey([T(1), T(2)]), journey([T(3)]));
    expect(m.status, m.stderr).toBe(0);
    expect(JSON.parse(readFileSync(r.path, "utf-8")).children).toEqual([T(2), T(3)]);
  });

  it("this build's setup: a two-sided title edit exits nonzero with _conflicts, and the loader does not read the journey as clean", async () => {
    const r = await repo();
    await teamSetup(r.repo);
    const m = diverge(r, journey([T(1)], { title: "Ours" }), journey([T(1)], { title: "Theirs" }));
    expect(m.status).not.toBe(0);
    expect(JSON.parse(readFileSync(r.path, "utf-8"))._conflicts).toHaveLength(1);
    const load = loadJourneys(r.repo);
    expect(load.journeys).toEqual([]);
    expect(load.warnings).toEqual([expect.objectContaining({ reason: "conflict" })]);
  });

  it("setup keeps the checkpoint block last and the journey block whole, however often it runs", async () => {
    const r = await repo();
    await writeCheckpointGitattributes(join(r.repo, ".story"));
    await teamSetup(r.repo);
    await teamSetup(r.repo);
    const story = join(r.repo, ".story");
    expect(hasCheckpointGitattributes(story)).toBe(true);
    expect(hasJourneyGitattributes(story)).toBe(true);
    expect(readFileSync(join(story, ".gitattributes"), "utf-8").split(JOURNEY_BLOCK_BEGIN)).toHaveLength(2);
  });

  const runOld = (root: string, ...args: string[]) => spawnSync(process.execPath, [OLD, ...args], { cwd: root, encoding: "utf-8", env: fixture.env(), timeout: 120_000 });

  old("published 1.16.0 setup keeps the tracked journey block, and its clone records a conflict on divergent journeys", async () => {
    const r = await repo();
    await writeJourneyGitattributes(join(r.repo, ".story"));
    const s = runOld(r.repo, "team", "setup");
    expect(s.status, s.stderr + s.stdout).toBe(0);
    expect(hasJourneyGitattributes(join(r.repo, ".story"))).toBe(true);
    expect(effectiveMergeDriver(r.repo, rel)).toBe("binary");
    const m = diverge(r, journey([T(1), T(2)]), journey([T(1), T(3)]), OLD);
    expect(m.status).not.toBe(0);
    expect(conflicted(r)).toBe(true);
  });

  old("1.16.0 setup run after this build's setup drops back to a conflict, never a wrong merge", async () => {
    const r = await repo();
    await teamSetup(r.repo);
    const s = runOld(r.repo, "team", "setup");
    expect(s.status, s.stderr + s.stdout).toBe(0);
    expect(hasJourneyGitattributes(join(r.repo, ".story"))).toBe(true);
    expect(effectiveMergeDriver(r.repo, rel)).toBe("binary");
    const m = diverge(r, journey([T(1), T(2)]), journey([T(1), T(3)]), OLD);
    expect(m.status).not.toBe(0);
    expect(conflicted(r)).toBe(true);
  });
});
