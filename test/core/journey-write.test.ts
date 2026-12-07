/**
 * T-572 B: journey writes, the journey write guard, the top-level fence key,
 * and journeys in `conflicts` / `resolve`. Team rows run in temp repos with
 * git isolated; the published 1.16.0 rows run only when SB1160_CLI is set
 * (and fail when it is set to anything but the published 1.16.0).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDirs, isolateGit, makeProjectRepo } from "../mcp/board-git-fixtures.js";
import { E2ECliFixture } from "../helpers/e2e-cli.js";
import { git as fixtureGit } from "../helpers/git-fixture.js";
import { loadProject } from "../../src/core/project-loader.js";
import { ConfigSchema } from "../../src/models/config.js";
import { JOURNEY_BLOCK_BEGIN, JOURNEY_BLOCK_END, MERGE_DRIVER_V6_NAME, teamSetup } from "../../src/core/team-setup.js";
import { JOURNEY_MIN_CLI_VERSION, assertJourneyWrite, createJourney, journeyFenceProblem, updateJourney } from "../../src/core/journey-write.js";
import { loadJourneys } from "../../src/core/journeys.js";
import { mergeConfig } from "../../src/core/merge-driver.js";
import { handleJourneyCreate } from "../../src/cli/commands/journey.js";
import { handleTeamConfigSet, handleTeamConfigShow } from "../../src/cli/commands/team-config.js";
import { handleConflictsList, handleResolve } from "../../src/cli/commands/conflicts.js";
import { runBoardWrite } from "../../src/cli/run.js";

type Raw = Record<string, unknown>;
const RUN = { running: "1.20.0" } as const;
const H = (n: number) => `t-${String(n).padStart(16, "0")}`;
const ticket = (id: string, extra: Raw = {}): Raw => ({
  id, title: `Ticket ${id}`, description: "", type: "task", status: "open", phase: null,
  order: 10, createdDate: "2026-01-01", completedDate: null, blockedBy: [], parentTicket: null, ...extra,
});
const readJson = (p: string) => JSON.parse(readFileSync(p, "utf-8")) as Raw;
const journeyFile = (root: string, id: string) => join(root, ".story", "journeys", `${id}.json`);
const configOf = (root: string) => readJson(join(root, ".story", "config.json"));
const writeConfig = (root: string, c: Raw) => writeFileSync(join(root, ".story", "config.json"), JSON.stringify(c, null, 2) + "\n");

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });

/** A plain (non-team) board with a legacy ticket, a hash ticket shown as T-010, and two tickets sharing display id T-020. */
async function plain(): Promise<string> {
  const { root } = await makeProjectRepo({ commit: false });
  const put = (t: Raw) => writeFileSync(join(root, ".story", "tickets", `${t.id}.json`), JSON.stringify(t, null, 2));
  put(ticket("T-001"));
  put(ticket(H(10), { displayId: "T-010", previousDisplayIds: ["T-009"] }));
  put(ticket(H(20), { displayId: "T-020" }));
  put(ticket(H(21), { displayId: "T-020" }));
  return root;
}

/** A team board set up by this build, its fence set, everything committed. */
/** `NONE` leaves the fence unset. */
const NONE = Symbol("none");
async function team(fence: unknown = JOURNEY_MIN_CLI_VERSION): Promise<{ root: string; top: string }> {
  const { root, top } = await makeProjectRepo({ commit: false });
  writeFileSync(join(root, ".story", "tickets", "T-001.json"), JSON.stringify(ticket("T-001"), null, 2));
  writeConfig(root, { ...configOf(root), team: { enabled: true } });
  await teamSetup(root);
  if (fence !== NONE) writeConfig(root, { ...configOf(root), journeyMinCliVersion: fence });
  fixtureGit(top, ["add", "-A"]);
  fixtureGit(top, ["commit", "-q", "-m", "team"]);
  return { root, top };
}

describe("journey create and update (no team: the guard does not apply)", () => {
  it("create stores children as stable ids (display id, previous display id, legacy id), deduplicated and sorted; title trimmed", async () => {
    const root = await plain();
    const j = await createJourney(root, { title: "  Sign in works  ", scope: "release", children: ["T-010", "T-001", "T-009", H(10)] }, { running: "1.0.0" });
    expect(j.title).toBe("Sign in works");
    expect(j.children).toEqual(["T-001", H(10)]);
    expect(j.id).toMatch(/^j-[0-9a-z]{16}$/);
    expect(readJson(journeyFile(root, j.id))).toMatchObject({ id: j.id, children: ["T-001", H(10)], scope: "release" });
  });

  it("refuses by name: unknown child, ambiguous display id, unusable title, duplicate active title, bad scope, long notes; nothing written", async () => {
    const root = await plain();
    const first = await createJourney(root, { title: "Checkout", scope: "release" });
    const cases: [Raw, RegExp][] = [
      [{ title: "A", scope: "release", children: ["T-404"] }, /"T-404" is not exactly one ticket/],
      [{ title: "A", scope: "release", children: ["T-020"] }, /"T-020" is not exactly one ticket/],
      [{ title: "Uses T-001 inside", scope: "release" }, /item reference/],
      [{ title: "A — B", scope: "release" }, /em dash/],
      [{ title: "  checkout ", scope: "release" }, new RegExp(`already has this title \\(${first.id}\\)`)],
      [{ title: "A", scope: "soon" }, /scope must be one of/],
      [{ title: "A", scope: "release", notes: "x".repeat(2001) }, /notes are over 2000 bytes/],
    ];
    for (const [input, msg] of cases) await expect(createJourney(root, input as never)).rejects.toThrow(msg);
    expect(loadJourneys(root).journeys.map((j) => j.id)).toEqual([first.id]);
  });

  it("update: add resolves to the stable id; remove takes the exact STORED id, even when the ticket is gone; a display id is not a stored id", async () => {
    const root = await plain();
    const j = await createJourney(root, { title: "Search", scope: "after", children: ["T-001"] });
    const u = await updateJourney(root, j.id, { addChildren: ["T-010"] });
    expect(u.children).toEqual(["T-001", H(10)]);
    await expect(updateJourney(root, j.id, { removeChildren: ["T-010"] })).rejects.toThrow(/not a stored child/);
    const { rmSync } = await import("node:fs");
    rmSync(join(root, ".story", "tickets", "T-001.json"));
    const v = await updateJourney(root, "search", { removeChildren: ["T-001"], scope: "release" });
    expect(v.children).toEqual([H(10)]);
    expect(v.scope).toBe("release");
  });

  it("update: a title clash is refused; archiving frees the title; reactivating into a clash is refused", async () => {
    const root = await plain();
    const a = await createJourney(root, { title: "Alpha", scope: "release" });
    const b = await createJourney(root, { title: "Beta", scope: "release" });
    await expect(updateJourney(root, b.id, { title: "ALPHA" })).rejects.toThrow(/already has this title/);
    await updateJourney(root, a.id, { lifecycle: "archived" });
    await updateJourney(root, b.id, { title: "Alpha" });
    await expect(updateJourney(root, a.id, { lifecycle: "active" })).rejects.toThrow(/already has this title/);
  });

  it("a journey with recorded merge conflicts is refused for update, naming storybloq resolve", async () => {
    const root = await plain();
    const j = await createJourney(root, { title: "Gamma", scope: "release" });
    writeFileSync(journeyFile(root, j.id), JSON.stringify({ ...readJson(journeyFile(root, j.id)), _conflicts: [{ fieldPath: "/title", field: "title", kind: "field", base: "Gamma", ours: "Gamma", theirs: "G" }] }));
    await expect(updateJourney(root, j.id, { scope: "after" })).rejects.toThrow(new RegExp(`run storybloq resolve ${j.id} first`));
  });

  it("the CLI handler carries the prose hygiene report (a home path in the notes)", async () => {
    const root = await plain();
    const r = await handleJourneyCreate(root, { title: "Delta", scope: "release", notes: "see /Users/someone/secret.txt" }, "md");
    expect(r.hygiene).not.toBeNull();
    expect(r.output).toMatch(/^Created journey j-/);
  });
});

describe("the journey write guard on a team board", () => {
  it("passes with the fence, the tracked block and the v6 registration; the first write publishes the tracked attributes file with --commit", async () => {
    const { root, top } = await team();
    // The tracked block is changed but not committed (as after a fresh team setup).
    writeFileSync(join(root, ".story", ".gitattributes"), readFileSync(join(root, ".story", ".gitattributes"), "utf-8") + "\n");
    const r = await runBoardWrite({ _: ["journey", "create"], commit: true } as never, "md", () => handleJourneyCreate(root, { title: "Epsilon", scope: "release", child: ["T-001"] }, "md", RUN));
    expect(r.exitCode ?? 0).toBe(0);
    const files = fixtureGit(top, ["show", "--name-only", "--format=", "HEAD"]).split("\n").filter(Boolean).sort();
    expect(files).toEqual([".story/.gitattributes", expect.stringMatching(/^\.story\/journeys\/j-.*\.json$/)]);
  });

  it("a clean, committed attributes file is not re-published", async () => {
    const { root, top } = await team();
    const r = await runBoardWrite({ _: ["journey", "create"], commit: true } as never, "md", () => handleJourneyCreate(root, { title: "Zeta", scope: "release" }, "md", RUN));
    expect(r.output).toMatch(/Git: /);
    expect(r.output).not.toContain(".gitattributes");
    expect(fixtureGit(top, ["show", "--name-only", "--format=", "HEAD"]).split("\n").filter(Boolean)).toEqual([expect.stringMatching(/^\.story\/journeys\//)]);
  });

  it.each([
    ["missing", NONE, RUN.running, /journeyMinCliVersion is not set .*team config set journeyMinCliVersion/],
    ["malformed (number)", 120, RUN.running, /journeyMinCliVersion is malformed/],
    ["malformed (text)", "soon", RUN.running, /journeyMinCliVersion is malformed/],
    ["below the release minimum", "1.19.9", RUN.running, /below 1\.20\.0/],
    ["a future minimum", "1.21.0", RUN.running, /this storybloq \(1\.20\.0\) is older than journeyMinCliVersion 1\.21\.0/],
    ["this build's own version (1.16.0) before the bump", "1.20.0", "1.16.0", /this storybloq \(1\.16\.0\) is older/],
  ])("refuses a %s fence, naming the fix; nothing written", async (_name, fence, running, msg) => {
    const { root } = await team(fence);
    await expect(createJourney(root, { title: "Eta", scope: "release" }, { running })).rejects.toThrow(msg);
    expect(loadJourneys(root).journeys).toEqual([]);
  });

  it("one location only: a nested team.journeyMinCliVersion is not read", async () => {
    const { root } = await team(NONE);
    writeConfig(root, { ...configOf(root), team: { ...(configOf(root).team as Raw), journeyMinCliVersion: "1.20.0" } });
    await expect(createJourney(root, { title: "Theta", scope: "release" }, RUN)).rejects.toThrow(/journeyMinCliVersion is not set/);
  });

  it("refuses a wrong driver command, a missing tracked block, and a missing per-clone override, each named", async () => {
    const { root, top } = await team();
    fixtureGit(top, ["config", "--local", `merge.${MERGE_DRIVER_V6_NAME}.driver`, "storybloq merge-driver --protocol 5 %O %A %B %P"]);
    await expect(createJourney(root, { title: "Iota", scope: "release" }, RUN)).rejects.toThrow(/merge\.storybloq-json-v6\.driver/);
    await teamSetup(root);
    const attrs = join(root, ".story", ".gitattributes");
    const text = readFileSync(attrs, "utf-8");
    writeFileSync(attrs, text.slice(0, text.indexOf(JOURNEY_BLOCK_BEGIN)) + text.slice(text.indexOf(JOURNEY_BLOCK_END) + JOURNEY_BLOCK_END.length));
    await expect(createJourney(root, { title: "Iota", scope: "release" }, RUN)).rejects.toThrow(/tracked \.story\/\.gitattributes has no journey block/);
    await teamSetup(root);
    const info = join(top, fixtureGit(top, ["rev-parse", "--git-path", "info/attributes"]));
    writeFileSync(info, readFileSync(info, "utf-8").split("\n").filter((l) => !l.includes(MERGE_DRIVER_V6_NAME)).join("\n"));
    await expect(createJourney(root, { title: "Iota", scope: "release" }, RUN)).rejects.toThrow(/git merges \.story\/journeys\/probe\.json with binary/);
    expect(loadJourneys(root).journeys).toEqual([]);
  });

  it("the guard reads nothing off team mode", () => {
    expect(() => assertJourneyWrite("/nonexistent", { version: 2, project: "p", type: "x", language: "ts", features: {} } as never, { running: "0.0.1" })).not.toThrow();
  });
});

describe("the top-level journeyMinCliVersion fence", () => {
  it("team config set routes it to the top level with a range check; never touches team, minCliVersion or requiredFeatures; show lists it", async () => {
    const { root } = await team(NONE);
    const before = configOf(root).team;
    await expect(handleTeamConfigSet(root, "journeyMinCliVersion", "1.19.0", "md", RUN)).rejects.toThrow(/below 1\.20\.0/);
    await expect(handleTeamConfigSet(root, "journeyMinCliVersion", "1.21.0", "md", RUN)).rejects.toThrow(/older than journeyMinCliVersion 1\.21\.0/);
    expect(configOf(root).journeyMinCliVersion).toBeUndefined();
    const r = await handleTeamConfigSet(root, "journeyMinCliVersion", "1.20.0", "md", RUN);
    expect(r.output).toMatch(/top level/);
    expect(configOf(root).journeyMinCliVersion).toBe("1.20.0");
    expect(configOf(root).team).toEqual(before);
    expect(handleTeamConfigShow(root, "md").output).toContain('journeyMinCliVersion (top level): "1.20.0"');
    expect(JSON.parse(handleTeamConfigShow(root, "json").output).data.journeyMinCliVersion).toBe("1.20.0");
  });

  it("every config writer in this build keeps it: the schema choke point, team setup's fence raise, and a set of another key", async () => {
    const { root } = await team();
    expect(ConfigSchema.parse(configOf(root)).journeyMinCliVersion).toBe("1.20.0");
    // A malformed value never breaks the config load; the guard validates it.
    expect(ConfigSchema.safeParse({ ...configOf(root), journeyMinCliVersion: { x: 1 } }).success).toBe(true);
    await teamSetup(root);
    await handleTeamConfigSet(root, "claimStalenessHours", "5", "md");
    const { state } = await loadProject(root);
    expect((state.config as Raw).journeyMinCliVersion).toBe("1.20.0");
    expect(configOf(root).journeyMinCliVersion).toBe("1.20.0");
  });

  it("config.json merge: a top-level scalar edited differently on two sides is a recorded conflict, never a silent pick", () => {
    const base = { version: 2, journeyMinCliVersion: "1.20.0" };
    const r = mergeConfig(base, { ...base, journeyMinCliVersion: "1.20.1" }, { ...base, journeyMinCliVersion: "1.21.0" });
    expect(r.clean).toBe(false);
    expect(r.conflicts).toEqual([expect.objectContaining({ field: "journeyMinCliVersion", ours: "1.20.1", theirs: "1.21.0" })]);
  });
});

describe("published 1.16.0 and the top-level key", () => {
  const OLD = process.env.SB1160_CLI ?? "";
  const old = OLD !== "" ? it : it.skip;
  let fixture: E2ECliFixture | undefined;
  beforeAll(async () => {
    if (OLD === "") return;
    fixture = await E2ECliFixture.create();
    if (!existsSync(OLD)) throw new Error(`SB1160_CLI names ${OLD}, which does not exist`);
    const v = spawnSync(process.execPath, [OLD, "--version"], { encoding: "utf-8", env: fixture.env(), timeout: 60_000 });
    if (v.stdout.trim().split("\n").at(-1) !== "1.16.0") throw new Error(`SB1160_CLI reports ${JSON.stringify(v.stdout.trim())}, not 1.16.0`);
    const p6 = spawnSync(process.execPath, [OLD, "merge-driver", "--protocol", "6", "--capabilities"], { encoding: "utf-8", env: fixture.env(), timeout: 60_000 });
    if (p6.status === 0) throw new Error(`SB1160_CLI (${OLD}) serves protocol 6, so it is not the published 1.16.0`);
  });
  const run = (root: string, ...args: string[]) => spawnSync(process.execPath, [OLD, ...args], { cwd: root, encoding: "utf-8", env: { ...fixture!.env(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, timeout: 120_000 });

  old("the key survives a 1.16.0 config write and a 1.16.0 team setup, and 1.16.0 still reads and writes the board", async () => {
    const { root } = await team();
    const a = run(root, "team", "config", "set", "claimStalenessHours", "5");
    expect(a.status, a.stderr + a.stdout).toBe(0);
    expect(configOf(root)).toMatchObject({ journeyMinCliVersion: "1.20.0", team: expect.objectContaining({ claimStalenessHours: 5 }) });
    const b = run(root, "team", "setup");
    expect(b.status, b.stderr + b.stdout).toBe(0);
    expect(configOf(root).journeyMinCliVersion).toBe("1.20.0");
    const c = run(root, "ticket", "create", "--title", "From 1.16.0", "--type", "task");
    expect(c.status, c.stderr + c.stdout).toBe(0);
    const d = run(root, "status");
    expect(d.status, d.stderr + d.stdout).toBe(0);
    expect(configOf(root).journeyMinCliVersion).toBe("1.20.0");
    // 1.16.0's setup rewrote this clone's override without the v6 line (commit C): journeys refuse until this build's setup runs again.
    await expect(createJourney(root, { title: "After 1.16.0", scope: "release" }, RUN)).rejects.toThrow(/with binary, not storybloq-json-v6/);
    await teamSetup(root);
    expect(configOf(root).journeyMinCliVersion).toBe("1.20.0");
    await expect(createJourney(root, { title: "After 1.16.0", scope: "release" }, RUN)).resolves.toMatchObject({ title: "After 1.16.0" });
  });

  old("1.16.0 erases a nested team.journeyMinCliVersion (why the key is top level)", async () => {
    const { root } = await team(NONE);
    writeConfig(root, { ...configOf(root), team: { ...(configOf(root).team as Raw), journeyMinCliVersion: "1.20.0" } });
    const a = run(root, "team", "config", "set", "claimStalenessHours", "5");
    expect(a.status, a.stderr + a.stdout).toBe(0);
    expect((configOf(root).team as Raw).journeyMinCliVersion).toBeUndefined();
  });
});

describe("journeys in storybloq conflicts and resolve", () => {
  it("a conflicted journey is listed, and resolve settles a scalar field so the journey loads again", async () => {
    const root = await plain();
    const j = await createJourney(root, { title: "Kappa", scope: "release", children: ["T-001"] });
    writeFileSync(journeyFile(root, j.id), JSON.stringify({ ...readJson(journeyFile(root, j.id)), _conflicts: [{ fieldPath: "/title", field: "title", kind: "field", base: "Kappa", ours: "Kappa", theirs: "Kappa two" }] }));
    expect(loadJourneys(root).journeys).toEqual([]);
    const list = JSON.parse((await handleConflictsList(root, "json")).output);
    expect(list.data.items).toEqual([{ type: "journey", id: j.id, conflictCount: 1 }]);
    const r = await handleResolve(j.id, root, { field: "title", use: "theirs", format: "json" } as never);
    expect(r.exitCode ?? 0, r.output).toBe(0);
    const after = readJson(journeyFile(root, j.id));
    expect(after._conflicts).toBeUndefined();
    expect(after.title).toBe("Kappa two");
    expect(loadJourneys(root).journeys.map((x) => x.id)).toEqual([j.id]);
  });

  it("the fence problem text names the fix command", () => {
    expect(journeyFenceProblem(undefined, "1.20.0")).toContain("storybloq team config set journeyMinCliVersion <version>");
  });
});
