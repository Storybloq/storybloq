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
import ts from "typescript";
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
/** Every file-write primitive the structural row recognises. */
const WRITE_PRIMITIVE_SRC = String.raw`\b(atomicWrite|atomicCreate|writeFileSync|writeFile|appendFileSync|appendFile|renameSync|rename|copyFileSync|copyFile|createWriteStream)\(`;
const WRITE_PRIMITIVE = new RegExp(WRITE_PRIMITIVE_SRC);
const WRITE_PRIMITIVE_G = new RegExp(WRITE_PRIMITIVE_SRC, "g");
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
      [{ title: "  checkout ", scope: "release" }, new RegExp(`already has or may get this title \\(${first.id}\\)`)],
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
    await expect(updateJourney(root, b.id, { title: "ALPHA" })).rejects.toThrow(/already has or may get this title/);
    await updateJourney(root, a.id, { lifecycle: "archived" });
    await updateJourney(root, b.id, { title: "Alpha" });
    await expect(updateJourney(root, a.id, { lifecycle: "active" })).rejects.toThrow(/already has or may get this title/);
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
    await expect(createJourney(root, { title: "Iota", scope: "release" }, RUN)).rejects.toThrow(/git merges \.story\/journeys\/j-[0-9a-z]{16}\.json with binary/);
    expect(loadJourneys(root).journeys).toEqual([]);
  });

  it("the guard reads nothing off team mode", () => {
    expect(() => assertJourneyWrite("/nonexistent", { version: 2, project: "p", type: "x", language: "ts", features: {} } as never, { running: "0.0.1" }, "j-0000000000000001")).not.toThrow();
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

describe("T-572 B review: one gate for every journey writer", () => {
  const titleConflict = (ours: string, theirs: string) => [{ fieldPath: "/title", field: "title", kind: "field", base: ours, ours, theirs }];
  const notesConflict = [{ fieldPath: "/notes", field: "notes", kind: "field", base: "a", ours: "b", theirs: "c" }];
  const holdConflict = (root: string, id: string, conflicts: unknown[]) => writeFileSync(journeyFile(root, id), JSON.stringify({ ...readJson(journeyFile(root, id)), _conflicts: conflicts }, null, 2));

  it("F1: resolve on a team board passes the same guard; each refusal leaves the file bytes unchanged", async () => {
    const { root, top } = await team();
    const j = await createJourney(root, { title: "Omicron", scope: "release" }, RUN);
    holdConflict(root, j.id, titleConflict("Omicron", "Omicron two"));
    const bytes = () => readFileSync(journeyFile(root, j.id), "utf-8");
    const before = bytes();
    const resolveTheirs = (deps = RUN as { running?: string }) => handleResolve(j.id, root, { field: "title", use: "theirs", format: "json", journeyDeps: deps } as never);
    // The running version below the fence.
    await expect(resolveTheirs({ running: "1.16.0" })).rejects.toThrow(/older than journeyMinCliVersion/);
    // A missing fence.
    const cfg = configOf(root);
    writeConfig(root, { ...cfg, journeyMinCliVersion: undefined });
    await expect(resolveTheirs()).rejects.toThrow(/journeyMinCliVersion is not set/);
    writeConfig(root, cfg);
    // A wrong driver command.
    fixtureGit(top, ["config", "--local", `merge.${MERGE_DRIVER_V6_NAME}.driver`, "x %O %A %B %P"]);
    await expect(resolveTheirs()).rejects.toThrow(/merge\.storybloq-json-v6\.driver/);
    await teamSetup(root);
    // A missing tracked block.
    const attrs = join(root, ".story", ".gitattributes");
    const text = readFileSync(attrs, "utf-8");
    writeFileSync(attrs, text.slice(0, text.indexOf(JOURNEY_BLOCK_BEGIN)) + text.slice(text.indexOf(JOURNEY_BLOCK_END) + JOURNEY_BLOCK_END.length));
    await expect(resolveTheirs()).rejects.toThrow(/no journey block/);
    await teamSetup(root);
    // An incomplete scan (an unreadable journey file beside it).
    writeFileSync(join(root, ".story", "journeys", "j-zzzzzzzzzzzzzzzz.json"), "{not json");
    await expect(resolveTheirs()).rejects.toThrow(/journey file\(s\) are unreadable/);
    expect(bytes()).toBe(before);
  });

  it("F1: resolve validates the title like update: an empty or duplicate resolved title is refused, bytes unchanged", async () => {
    const root = await plain();
    await createJourney(root, { title: "Pi", scope: "release" });
    const j = await createJourney(root, { title: "Rho", scope: "release" });
    for (const theirs of ["", "PI", "Uses T-001"]) {
      holdConflict(root, j.id, titleConflict("Rho", theirs));
      const before = readFileSync(journeyFile(root, j.id), "utf-8");
      await expect(handleResolve(j.id, root, { field: "title", use: "theirs", format: "json" } as never)).rejects.toThrow(/title is not usable|already has or may get this title/);
      expect(readFileSync(journeyFile(root, j.id), "utf-8")).toBe(before);
    }
  });

  it("F1: resolve to a value the schema rejects is refused by name, bytes unchanged", async () => {
    const root = await plain();
    const j = await createJourney(root, { title: "Chi", scope: "release" });
    holdConflict(root, j.id, [{ fieldPath: "/scope", field: "scope", kind: "field", base: "release", ours: "release", theirs: "never" }]);
    const before = readFileSync(journeyFile(root, j.id), "utf-8");
    await expect(handleResolve(j.id, root, { field: "scope", use: "theirs", format: "json" } as never)).rejects.toThrow(/the journey would be invalid \(scope\)/);
    expect(readFileSync(journeyFile(root, j.id), "utf-8")).toBe(before);
  });

  it("G1: a resolve that would change the id (onto another journey) is refused; --field id is refused; both files byte-identical", async () => {
    const root = await plain();
    const a = await createJourney(root, { title: "Alef", scope: "release" });
    const b = await createJourney(root, { title: "Bet", scope: "release" });
    holdConflict(root, a.id, [{ fieldPath: "/id", field: "id", kind: "field", base: a.id, ours: a.id, theirs: b.id }]);
    const fa = readFileSync(journeyFile(root, a.id), "utf-8");
    const fb = readFileSync(journeyFile(root, b.id), "utf-8");
    await expect(handleResolve(a.id, root, { use: "theirs", format: "json" } as never)).rejects.toThrow(/would change its id/);
    await expect(handleResolve(a.id, root, { field: "id", use: "theirs", format: "json" } as never)).rejects.toThrow(/id cannot be resolved/);
    expect(readFileSync(journeyFile(root, a.id), "utf-8")).toBe(fa);
    expect(readFileSync(journeyFile(root, b.id), "utf-8")).toBe(fb);
  });

  it("G1: the shared writer refuses an id change itself, before any path is computed", async () => {
    const root = await plain();
    const a = await createJourney(root, { title: "Gimel", scope: "release" });
    const b = await createJourney(root, { title: "Dalet", scope: "release" });
    const { writeJourneyChecked, journeyWriteScan } = await import("../../src/core/journey-write.js");
    const { state } = await loadProject(root);
    const fb = readFileSync(journeyFile(root, b.id), "utf-8");
    await expect(writeJourneyChecked({ root, config: state.config, deps: {}, scan: journeyWriteScan(root) }, { ...a, id: b.id, title: "Gimel" }, a)).rejects.toThrow(/id cannot change/);
    expect(readFileSync(journeyFile(root, b.id), "utf-8")).toBe(fb);
  });

  it("G2: the guard asks git about the real journey path: an override that text-merges one journey refuses its write, bytes unchanged", async () => {
    const { root, top } = await team();
    const j = await createJourney(root, { title: "He", scope: "release" }, RUN);
    const info = join(top, fixtureGit(top, ["rev-parse", "--git-path", "info/attributes"]));
    writeFileSync(info, readFileSync(info, "utf-8") + `.story/journeys/${j.id}.json merge=text\n`);
    const before = readFileSync(journeyFile(root, j.id), "utf-8");
    await expect(updateJourney(root, j.id, { scope: "after" }, RUN)).rejects.toThrow(new RegExp(`git merges \\.story/journeys/${j.id}\\.json with text`));
    expect(readFileSync(journeyFile(root, j.id), "utf-8")).toBe(before);
    // Another journey (and so a probe path) is unaffected.
    await expect(createJourney(root, { title: "Vav", scope: "release" }, RUN)).resolves.toMatchObject({ title: "Vav" });
  });

  it("F2: conflicts list under an unreadable journeys directory is not a clean result (md and json); show is indeterminate", async () => {
    const root = await plain();
    const { rmSync, symlinkSync, mkdirSync } = await import("node:fs");
    rmSync(join(root, ".story", "journeys"), { recursive: true, force: true });
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(root, ".story", "journeys"));
    const md = (await handleConflictsList(root, "md")).output;
    expect(md).not.toMatch(/^No conflicts found\.$/m);
    expect(md).toMatch(/Journey scan incomplete/);
    const json = JSON.parse((await handleConflictsList(root, "json")).output);
    expect(json.journeyScanComplete).toBe(false);
    const { handleConflictsShow } = await import("../../src/cli/commands/conflicts.js");
    const show = await handleConflictsShow("j-0000000000000001", root, "md");
    expect(show.output).toMatch(/cannot be found or ruled out/);
    expect(show.output).not.toMatch(/not found\./);
  });

  it("F2: a scan budget reached before a conflicted journey is reported, never 'No conflicts found'", async () => {
    const root = await plain();
    const dir = join(root, ".story", "journeys");
    (await import("node:fs")).mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 5005; i++) writeFileSync(join(dir, `pad-${String(i).padStart(5, "0")}.txt`), "");
    const md = (await handleConflictsList(root, "md")).output;
    expect(md).toMatch(/the journey scan stopped early \(entries\)/);
    expect(md).not.toMatch(/^No conflicts found\.$/m);
    const r = await handleResolve("j-0000000000000001", root, { use: "ours", format: "json" } as never);
    expect(JSON.parse(r.output).error).toMatch(/cannot be found or ruled out/);
  }, 60_000);

  it("F3: a conflicted journey reserves its title (unrelated conflict) and both candidates (title conflict)", async () => {
    const root = await plain();
    const a = await createJourney(root, { title: "Lambda", scope: "release" });
    holdConflict(root, a.id, notesConflict);
    await expect(createJourney(root, { title: "lambda", scope: "release" })).rejects.toThrow(new RegExp(`may get this title \\(${a.id}\\)`));
    const b = await createJourney(root, { title: "Mu", scope: "release" });
    holdConflict(root, b.id, titleConflict("Mu", "Nu"));
    await expect(createJourney(root, { title: "Nu", scope: "release" })).rejects.toThrow(new RegExp(b.id));
    const c = await createJourney(root, { title: "Xi", scope: "release" });
    await expect(updateJourney(root, c.id, { title: "MU" })).rejects.toThrow(new RegExp(b.id));
  });

  it("F4: no direct read of a ref: a FIFO, a symlink and a path-like ref are handled by the bounded scan, without hanging", async () => {
    const root = await plain();
    const j = await createJourney(root, { title: "Sigma", scope: "release" });
    const { symlinkSync } = await import("node:fs");
    const fifo = join(root, ".story", "journeys", "j-0000000000000099.json");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    await expect(updateJourney(root, "j-0000000000000099", { scope: "after" })).rejects.toThrow(/unreadable/);
    const { rmSync } = await import("node:fs");
    rmSync(fifo);
    writeFileSync(join(root, "outside.json"), JSON.stringify({ id: "j-0000000000000098", title: "X", scope: "release", children: [], createdDate: "2026-12-07", _conflicts: notesConflict }));
    symlinkSync(join(root, "outside.json"), join(root, ".story", "journeys", "j-0000000000000098.json"));
    await expect(updateJourney(root, "j-0000000000000098", { scope: "after" })).rejects.toThrow(/unreadable/);
    rmSync(join(root, ".story", "journeys", "j-0000000000000098.json"));
    for (const ref of ["../outside", `${j.id}/../${j.id}`, "a/b"]) await expect(updateJourney(root, ref, { scope: "after" })).rejects.toThrow(/not found/);
    expect(readJson(journeyFile(root, j.id)).scope).toBe("release");
  }, 10_000);

  it("F5: a write the loader would reject as oversized is refused, file unchanged; children have a count cap", async () => {
    const root = await plain();
    const j = await createJourney(root, { title: "Tau", scope: "release" });
    const near = { ...readJson(journeyFile(root, j.id)), extra: "x".repeat(256 * 1024 - 400) };
    writeFileSync(journeyFile(root, j.id), JSON.stringify(near, null, 2));
    const before = readFileSync(journeyFile(root, j.id), "utf-8");
    await expect(updateJourney(root, j.id, { notes: "y".repeat(1000) })).rejects.toThrow(/over the 262144-byte file limit/);
    expect(readFileSync(journeyFile(root, j.id), "utf-8")).toBe(before);
    const k = await createJourney(root, { title: "Upsilon", scope: "release" });
    const full = { ...readJson(journeyFile(root, k.id)), children: Array.from({ length: 1000 }, (_, i) => `T-${String(i + 100).padStart(4, "0")}`) };
    writeFileSync(journeyFile(root, k.id), JSON.stringify(full, null, 2));
    const kb = readFileSync(journeyFile(root, k.id), "utf-8");
    await expect(updateJourney(root, k.id, { addChildren: ["T-001"] })).rejects.toThrow(/at most 1000 children/);
    expect(readFileSync(journeyFile(root, k.id), "utf-8")).toBe(kb);
  });

  it("structural: only the journey writer (and two named non-board writers) write anything that names the journeys directory", async () => {
    const { readdirSync, statSync } = await import("node:fs");
    const src = join(__dirname, "..", "..", "src");
    const files: string[] = [];
    const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith(".ts")) files.push(p); } };
    walk(src);
    const ALLOWED: Record<string, string> = {
      "core/journey-write.ts": "THE journey writer (writeJourneyChecked)",
      "core/team-setup.ts": "writes .gitattributes text naming journeys/*.json, never a journey file",
      "cli/commands/merge-driver.ts": "writes git's %A temp file for a journey merge (protocol 6), never a ledger path",
    };
    const writers = files.filter((f) => /["'`/]journeys["'`/]/.test(readFileSync(f, "utf-8")) && WRITE_PRIMITIVE.test(readFileSync(f, "utf-8")));
    expect(writers.map((f) => f.slice(src.length + 1)).sort()).toEqual(Object.keys(ALLOWED).sort());
    // Inside the journey writer, EVERY write primitive the outer scan recognises appears only in writeJourneyChecked.
    // The gate's real extent comes from the TypeScript parser (its closing brace), never from "the next export".
    const outOfGate = (source: string): string[] => {
      const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
      const gates = sf.statements.filter((n): n is ts.FunctionDeclaration => ts.isFunctionDeclaration(n) && n.name?.text === "writeJourneyChecked" && n.body !== undefined);
      if (gates.length !== 1) return [`writeJourneyChecked found ${gates.length} times`];
      const g = gates[0]!;
      const outside = source.slice(0, g.getStart(sf)) + source.slice(g.end);
      return [...outside.matchAll(WRITE_PRIMITIVE_G)].map((m) => m[0]);
    };
    expect(outOfGate(readFileSync(join(src, "core", "journey-write.ts"), "utf-8"))).toEqual([]);
    // Negative fixtures: a helper writing outside the gate is caught, for each primitive, BEFORE the gate
    // and BETWEEN the gate's closing brace and the next export.
    const gate = "export async function writeJourneyChecked() {\n  if (x) { await atomicWrite(t, c); }\n}\n";
    for (const call of ["writeFileSync(p, c)", "atomicCreate(p, c)", "appendFile(p, c)", "renameSync(a, b)", "writeFile(p, c)"]) {
      expect(outOfGate(`function sneak() { ${call}; }\n${gate}export const after = 1;\n`), call).not.toEqual([]);
      expect(outOfGate(`${gate}function sneak() { ${call}; }\nexport const after = 1;\n`), `${call} after the gate`).not.toEqual([]);
    }
    expect(outOfGate(`${gate}export const after = 1;\n`)).toEqual([]);
    expect(outOfGate("export const nothing = 1;\n")).toEqual(["writeJourneyChecked found 0 times"]);
  });
});
