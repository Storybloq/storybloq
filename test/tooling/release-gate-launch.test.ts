/**
 * T-570 slice 3 (1b): the launcher (scripts/release-gate/launch.mjs) and the
 * gate inside the directory it makes. Every launch here runs in a directory
 * that stands in for the system's, never in the real one. The stand-ins are
 * made below the system's temporary directory, found the way the launcher
 * finds it: never below TMPDIR, which may itself sit under a .claude directory.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isInside } from "../../scripts/release-gate/evidence.js";
import { createScenario, fileHashes, scenarioEnv, writeShim } from "../../scripts/release-gate/isolate.js";
import { clientAncestor, systemTempDir, type GateRoot, type SystemTemp } from "../../scripts/release-gate/launch.mjs";
import { tmpdirLimit } from "../../scripts/release-gate/socket-budget.mjs";
import type { GateReport } from "../../scripts/release-gate/contract.js";

const PKG = fileURLToPath(new URL("../..", import.meta.url));
const FIXTURES = join(PKG, "test", "fixtures", "release-gate-launch");
const [DRIVE, LOOK, GATE, TAKE] = ["drive.mjs", "look.ts", "gate.ts", "take.ts"].map((f) => join(FIXTURES, f)) as [string, string, string, string];
const TSX_CACHE = `tsx-${process.geteuid!()}`;

let area = "";
let home = "";
beforeAll(() => {
  area = mkdtempSync(join(systemTempDir()!.real, "rgl-"));
  home = join(area, "home");
  mkdirSync(home);
});
afterAll(() => rmSync(area, { recursive: true, force: true }));

/** An empty directory standing in for the system's, and a link to it for the system's own spelling. */
function standIn(name = "a"): SystemTemp {
  const dir = mkdtempSync(join(area, "x-"));
  const [real, alias] = [join(dir, "real"), join(dir, name)];
  mkdirSync(real);
  symlinkSync(real, alias);
  return { real, alias };
}

interface Ran { readonly status: number | null; readonly stdout: string; readonly stderr: string }
/**
 * A child whose home directory is a stand-in too: without one the gate finds the real one, and looks for evidence there.
 * It has this process's temporary directory unless a row gives another, or `undefined` for a start without one.
 */
function node(args: readonly string[], env: NodeJS.ProcessEnv = {}, timeout = 60_000): Promise<Ran> {
  return new Promise((done, failed) => {
    const child = spawn(process.execPath, [...args], { cwd: PKG, env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmpdir(), ...env }, stdio: ["ignore", "pipe", "pipe"], timeout });
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", failed);
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
}
/** The stand-ins are longer than the real limit allows, so the limit is out of the way. */
const limit = 1000;
/** One launch in a process of its own, in which the functions of node:fs named in `failing` fail (drive.mjs). An environment given for the gate gets the stand-in home as well. */
const launched = (o: { system?: SystemTemp | null; entry?: string; args?: string[]; cwd?: string; limit?: number; env?: Record<string, string> }, env?: NodeJS.ProcessEnv, failing: string[] = [], timeout?: number) =>
  node([DRIVE, JSON.stringify({ entry: LOOK, args: ["0"], limit, ...o, ...(o.env && { env: { HOME: home, ...o.env } }) }), ...failing], env, timeout);
const NOT_STARTED = "release-gate: NOT STARTED: ";
/** The gate fixture's arguments: where it runs, what else it does (gate.ts), and reports and evidence beside the stand-in directory. */
const gateArgs = (system: SystemTemp, how: object = {}) => {
  const beside = dirname(system.real);
  return { reports: join(beside, "reports"), evidence: join(beside, "evidence"), args: [JSON.stringify({ system, limit, ...how }), "--phase", "pre-bump", "--report", join(beside, "reports"), "--evidence", join(beside, "evidence")] };
};

describe("launch: one directory, made before tsx starts and removed after the gate returns", { timeout: 120_000 }, () => {
  it("the gate runs with that directory as TMPDIR, tsx keeps its cache there, and nothing else is added beside it", async () => {
    const system = standIn();
    const r = await launched({ system });
    expect(r).toMatchObject({ status: 0, stderr: "" });
    const saw = JSON.parse(r.stdout) as Record<string, string> & { inside: string[]; beside: string[] };
    const name = basename(saw.RELEASE_GATE_ROOT!);
    expect(name).toMatch(/^s[A-Za-z0-9]{6}$/);
    expect(saw).toMatchObject({ RELEASE_GATE_ROOT: join(system.real, name), TMPDIR: `${system.alias}/${name}`, inside: ["launcher.pid", TSX_CACHE], beside: [name] });
    expect(readdirSync(system.real)).toEqual([]);
  });

  /** What was there first: the folder an older tsx used, tsx's shared cache with an expired entry, an earlier run's root. */
  const EARLIER = ["s000000/keep.txt", "tsx/keep.txt", `${TSX_CACHE}/1-expired`];
  it.each([
    ["a run that completes", { args: ["0"] }, 0],
    ["a run the gate refuses", { args: ["3"] }, 3],
    ["a run whose entry does not load", { entry: join(FIXTURES, "none.ts") }, 3],
    ["a run refused before the gate starts", { limit: 10 }, 3],
  ])("%s leaves everything that was beside its directory", async (_name, o, status) => {
    const system = standIn();
    for (const f of EARLIER) {
      mkdirSync(dirname(join(system.real, f)));
      writeFileSync(join(system.real, f), f);
    }
    expect((await launched({ system, ...o })).status).toBe(status);
    expect(readdirSync(system.real).sort()).toEqual(EARLIER.map((f) => dirname(f)).sort());
    for (const f of EARLIER) expect(readFileSync(join(system.real, f), "utf-8")).toBe(f);
  });

  it("passes the gate's exit status through", async () => {
    const system = standIn();
    expect(await Promise.all([0, 1, 2, 3].map(async (n) => (await launched({ system, args: [String(n)] })).status))).toEqual([0, 1, 2, 3]);
    expect(readdirSync(system.real)).toEqual([]);
  });

  it("a gate ended by a signal is 3; its directory is left and named", async () => {
    const system = standIn();
    const r = await launched({ system, args: ["SIGKILL"] });
    const root = (JSON.parse(r.stdout) as { RELEASE_GATE_ROOT: string }).RELEASE_GATE_ROOT;
    expect(r).toMatchObject({ status: 3, stderr: `release-gate: ended by SIGKILL: ${root} is LEFT; remove it by hand once no child of the run remains\n` });
    expect(readdirSync(system.real)).toEqual([basename(root)]);
  });

  it("a directory that cannot be removed is named, and the gate's status is kept", async () => {
    const system = standIn();
    const r = await launched({ system, args: ["2"] }, {}, ["rmSync"]);
    const root = (JSON.parse(r.stdout) as { RELEASE_GATE_ROOT: string }).RELEASE_GATE_ROOT;
    expect(r).toMatchObject({ status: 2, stderr: `release-gate: ${root} could not be removed: rmSync was made to fail\n` });
    expect(readdirSync(system.real)).toEqual([basename(root)]);
  });

  /** The gate's directory is moved away. What is at its path then is not the gate's, and what can be read there is no verdict. */
  it.each<[string, string[], Record<string, string>?]>([
    ["nothing", ["take", "away", "record"]],
    ["another directory", ["take", "away", "other", "record"], { "keep.txt": "keep" }],
    ["another directory with a record in it", ["take", "away", "recorded", "other", "record"]],
    ["a link to another directory", ["take", "away", "link", "record"], { "keep.txt": "keep" }],
    ["a link to another directory with a record in it", ["take", "away", "recorded", "link", "record"]],
    ["a link back to it, once the status is recorded", ["take", "record", "away", "back"]],
    ["a link back to it, before the gate took it over", ["away", "back"]],
  ])("%s in its place: the run is 3 and says so, and nothing there is changed or removed", async (_name, acts, files = {}) => {
    const system = standIn();
    const other = join(dirname(system.real), "other");
    mkdirSync(other);
    for (const [f, content] of Object.entries(files)) writeFileSync(join(other, f), content);
    const r = await launched({ system, args: ["0", ...acts] });
    const { RELEASE_GATE_ROOT: root, record } = JSON.parse(r.stdout) as { RELEASE_GATE_ROOT: string; record: string };
    const lost = `${root} is no longer the directory this run made`;
    const unrecorded = acts.at(-1) === "record";
    expect({ status: r.status, stderr: r.stderr.split("\n") }).toEqual({ status: 3, stderr: [
      ...(unrecorded ? [`release-gate: the status 0 could not be recorded: ${root} is no longer the directory the gate took over`] : []),
      `release-gate: INCOMPLETE: the gate ended with status ${unrecorded ? 3 : 0} and without a verdict (${lost}); rows may have run`,
      `release-gate: ${lost}: nothing is removed`,
      "",
    ] });
    const there = acts.includes("other") ? root : other;
    expect(Object.fromEntries(readdirSync(there).map((f) => [f, readFileSync(join(there, f), "utf-8")]))).toEqual({ ...files, ...(acts.includes("recorded") && { [record]: "keep" }) });
    const linked = acts.includes("link") || acts.includes("back");
    expect(readdirSync(system.real).sort()).toEqual(["kept", ...(linked || acts.includes("other") ? [basename(root)] : [])]);
    expect(lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink() ?? false).toBe(linked);
  });

  /** The gate takes its directory over as its first step. Whatever ends before that has run no row, whatever its status. */
  it.each<[string, Parameters<typeof launched>[0], string, string[]?]>([
    ["node cannot be started", { cwd: "/no/such/directory" }, "node could not be started: "],
    ["node refuses the arguments", { args: ["a\0b"] }, "the launch failed: "],
    ["the process id cannot be written", {}, "the launch failed: writeFileSync was made to fail", ["writeFileSync"]],
    ["something loaded before the entry fails", { env: { PATH: process.env.PATH!, NODE_OPTIONS: "--import=file:///no/such/module.mjs" } }, "it ended with status 1 "],
    ["the entry does not load", { entry: join(FIXTURES, "none.ts") }, "it ended with status 1 "],
    ["the entry does nothing and ends well", { entry: join(PKG, "scripts", "release-gate", "socket-budget.mjs") }, "it ended with status 0 "],
  ])("a gate that never started is 3, and nothing is left: %s", async (_name, o, why, failing) => {
    const system = standIn();
    expect(await launched({ system, ...o }, {}, failing)).toMatchObject({ status: 3, stdout: "", stderr: expect.stringContaining(`${NOT_STARTED}${why}`) });
    expect(readdirSync(system.real)).toEqual([]);
  });

  it("an environment given for the gate names the stand-in home, never this user's", async () => {
    const said = `data:text/javascript,${encodeURIComponent("throw new Error(process.env.HOME)")}`;
    const r = await launched({ system: standIn(), env: { PATH: process.env.PATH!, NODE_OPTIONS: `--import=${said}` } });
    expect(r.stderr).toContain(`Error: ${home}\n`);
  });

  /**
   * Unless its directory shows that the gate never had it, rows may have run. Its status is a verdict only when it
   * recorded the same one there, as its last act. The link that a row leaves leads to a file with the status 0 in it.
   * A launcher that waits for a FIFO never ends, so the rows that leave one have a short deadline.
   */
  const gate = (how: object) => (system: SystemTemp) => ({ entry: GATE, args: gateArgs(system, how).args });
  it.each<[string, (system: SystemTemp) => Parameters<typeof launched>[0], number, string, string[]?, number?]>([
    ["it runs nothing and ends well", () => ({ args: ["0", "take"] }), 0, "the status it recorded: none"],
    ["an exception before the first row", gate({ pkg: "/no/such/package" }), 1, "the status it recorded: none"],
    ["a row ends the process with 1", gate({ second: 1 }), 1, "the status it recorded: none"],
    ["a row ends the process with 0", gate({ second: 0 }), 0, "the status it recorded: none"],
    ["an exception after the verdict", gate({ late: true }), 1, "the status it recorded: 0"],
    ["nothing in its directory can be read", () => ({ args: ["0"] }), 0, "nothing in its directory says whether it started", ["readSync"]],
    ["a row leaves a file with that status, and its name is not the record's", gate({ leaves: ["0", "status"], second: 0 }), 0, "the status it recorded: none"],
    ["a directory is where the record belongs", gate({ leaves: ["directory", "record"] }), 3, "the status it recorded: none"],
    ["a link is where the record belongs", gate({ leaves: ["link", "record"], second: 0 }), 0, "the status it recorded: none"],
    ["a FIFO is where the record belongs", gate({ leaves: ["fifo", "record"], second: 0 }), 0, "the status it recorded: none", [], 20_000],
    ["a text that only begins with that status is where the record belongs, and a read gives one byte", gate({ leaves: ["01", "record"], second: 0 }), 0, "the status it recorded: 01", ["one byte"]],
    ["a long text is where the record belongs, and 16 bytes of it are read", gate({ leaves: ["0".repeat(100), "record"], second: 0 }), 0, "the status it recorded: 0000000000000000"],
    ["a text that is also the name of an inherited member is where the record belongs", gate({ leaves: ["constructor", "record"], second: 0 }), 0, "the status it recorded: constructor"],
    ["a row removes the sign that the gate has its directory", gate({ leaves: ["nothing", "taken.pid"] }), 0, "nothing in its directory says whether it started"],
    ["a link is where that sign was", gate({ leaves: ["link", "taken.pid"] }), 0, "nothing in its directory says whether it started"],
    ["a FIFO is where that sign was", gate({ leaves: ["fifo", "taken.pid"] }), 0, "nothing in its directory says whether it started", [], 20_000],
    ["the directory names another launcher, and no gate took it over", () => ({ args: ["0", "forge"] }), 0, "nothing in its directory says whether it started"],
    ["the directory names this launcher through a link, and no gate took it over", () => ({ args: ["0", "linked"] }), 0, "nothing in its directory says whether it started"],
    ["the gate took it over, and the launcher's process id is there again", () => ({ args: ["0", "take", "again"] }), 0, "the status it recorded: none"],
  ])("a gate that ended without a verdict is 3, and says that rows may have run: %s", async (_name, o, ended, why, failing, deadline) => {
    const system = standIn();
    const outside = join(dirname(system.real), "outside");
    writeFileSync(outside, "0");
    const { status, stderr } = await launched({ system, ...o(system) }, {}, failing, deadline);
    expect({ status, last: stderr.split("\n").at(-2) }).toEqual({ status: 3, last: `release-gate: INCOMPLETE: the gate ended with status ${ended} and without a verdict (${why}); rows may have run` });
    expect(stderr).not.toContain("NOT STARTED");
    expect(readdirSync(system.real)).toEqual([]);
    expect(readFileSync(outside, "utf-8")).toBe("0");
  });

  it("a link where the record belongs is not written through, and what it leads to is no record", async () => {
    const system = standIn();
    const outside = join(dirname(system.real), "outside");
    writeFileSync(outside, "keep");
    const { status, stderr } = await launched({ system, ...gate({ leaves: ["link", "record"] })(system) });
    expect({ status, last: stderr.split("\n").at(-2) }).toEqual({ status: 3, last: "release-gate: INCOMPLETE: the gate ended with status 3 and without a verdict (the status it recorded: none); rows may have run" });
    expect(stderr).toContain("release-gate: the status 0 could not be recorded: EEXIST");
    expect(readFileSync(outside, "utf-8")).toBe("keep");
    expect(readdirSync(system.real)).toEqual([]);
  });

  it.each([["PASS", 0], ["FAIL", 1], ["OWED", 2], ["INCOMPLETE", 3]])("the gate's own verdict is passed on and nothing is added to it: one row is %s", async (second, status) => {
    const system = standIn();
    const { reports, args } = gateArgs(system, { second });
    expect(await launched({ system, entry: GATE, args })).toMatchObject({ status, stderr: "" });
    const report = readdirSync(reports).find((f) => f.endsWith(".json"))!;
    expect((JSON.parse(readFileSync(join(reports, report), "utf-8")) as GateReport).exitCode).toBe(status);
  });
});

describe("launch refuses, and makes nothing", { timeout: 120_000 }, () => {
  const refused = async (system: SystemTemp | null, limit?: number) => {
    const r = await launched({ system, ...(limit === undefined ? {} : { limit }) });
    expect(r).toMatchObject({ status: 3, stdout: "", stderr: expect.stringContaining(NOT_STARTED) });
    if (system !== null) expect(readdirSync(system.real)).toEqual([]);
    return r.stderr.slice(NOT_STARTED.length);
  };

  it("a system directory that cannot be resolved", async () => {
    expect(await refused(null)).toMatch(/^the system temporary directory could not be resolved/);
  });

  it.each([".claude", ".story"])("a system directory below one that holds %s, whichever spelling shows it", async (name) => {
    const { real } = standIn();
    const [clean, deep] = [dirname(real), join(dirname(real), "deep")];
    mkdirSync(join(deep, "real"), { recursive: true });
    mkdirSync(join(deep, name));
    symlinkSync(join(deep, "real"), join(clean, "link"));
    symlinkSync(real, join(deep, "link"));
    expect(await refused({ real: join(deep, "real"), alias: join(clean, "link") })).toContain(` sits under ${join(deep, name)};`);
    expect(await refused({ real, alias: join(deep, "link") })).toContain(` sits under ${join(deep, name)};`);
    expect(clientAncestor(real)).toBeNull();
  });

  it("a system directory it cannot write in", async () => {
    const gone = join(area, "gone");
    const r = await launched({ system: { real: gone, alias: gone } });
    expect(r).toMatchObject({ status: 3, stdout: "", stderr: expect.stringContaining(`${NOT_STARTED}no directory could be made in ${gone}: ENOENT`) });
  });

  it("a system directory that is gone when it is looked at", async () => {
    // The real system directory, so the limit is one nothing can meet.
    const r = await launched({ limit: 1 }, {}, ["statSync"]);
    expect(r).toMatchObject({ status: 3, stdout: "", stderr: expect.stringContaining(`${NOT_STARTED}the system temporary directory could not be resolved`) });
  });

  it("a checkout without tsx", async () => {
    const bare = join(dirname(standIn().real), "scripts", "release-gate");
    mkdirSync(bare, { recursive: true });
    for (const f of ["run.mjs", "launch.mjs", "socket-budget.mjs"]) copyFileSync(join(PKG, "scripts", "release-gate", f), join(bare, f));
    const r = await node([join(bare, "run.mjs"), "--phase", "pre-bump"]);
    expect(r).toEqual({ status: 3, stdout: "", stderr: `${NOT_STARTED}missing prerequisite ${join(bare, "..", "..", "node_modules", "tsx", "dist", "loader.mjs")} (npm ci)\n` });
  });

  it("a TMPDIR one byte over the limit, naming both numbers; the limit itself starts", async () => {
    const system = standIn("caf\u00e9");
    const bytes = Buffer.byteLength(`${system.alias}/sXXXXXX/t`);
    expect((await launched({ system, limit: bytes })).status).toBe(0);
    expect(await refused(system, bytes - 1)).toContain(` would be ${bytes} bytes and the limit is ${bytes - 1}: `);
  });

  it("without a limit of its own it takes the socket budget's", async () => {
    const system = standIn("a".repeat(100));
    const limit = tmpdirLimit({ uid: process.geteuid!(), ...system });
    const r = await node([DRIVE, JSON.stringify({ entry: LOOK, args: ["0"], system })]);
    expect(r).toMatchObject({ status: 3, stderr: expect.stringContaining(` and the limit is ${limit}: `) });
  });

  it("an alias that does not lead to the directory just made", async () => {
    const [system, other] = [standIn(), standIn()];
    expect(await refused({ real: system.real, alias: other.alias })).toMatch(/ does not lead to .*, the directory just made\n$/);
    expect(readdirSync(other.real)).toEqual([]);
  });

  it("such an alias when the directory cannot be removed either: both are said, and the directory is named", async () => {
    const [system, other] = [standIn(), standIn()];
    const r = await launched({ system: { real: system.real, alias: other.alias } }, {}, ["rmSync", "rmdirSync"]);
    const root = join(system.real, readdirSync(system.real)[0]!);
    expect(r).toMatchObject({ status: 3, stdout: "" });
    expect(r.stderr.split("\n")).toEqual([
      `${NOT_STARTED}${other.alias}/${basename(root)} does not lead to ${root}, the directory just made`,
      `release-gate: ${root} could not be removed: rmSync was made to fail`,
      "",
    ]);
  });
});

describe("the system's directory is found without TMPDIR", () => {
  it("absent, empty, or below a .claude directory: the same answer, in the system's spelling and as a real path", () => {
    const poisoned = join(standIn().real, "work");
    mkdirSync(join(poisoned, ".claude"), { recursive: true });
    const saved = process.env.TMPDIR;
    try {
      const answers = [undefined, "", poisoned].map((v) => {
        if (v === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = v;
        return systemTempDir();
      });
      expect(answers[1]).toEqual(answers[0]);
      expect(answers[2]).toEqual(answers[0]);
      expect(answers[0]!.real).toBe(realpathSync(answers[0]!.alias));
      expect(answers[0]!.alias).not.toMatch(/\/$/);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });
});

/** A directory of the kind launch makes, and an environment that names it. No launch made it. */
function rootIn(system: SystemTemp, files: Record<string, string> = {}): { env: Record<string, string>; root: string } {
  const root = mkdtempSync(join(system.real, "s"));
  for (const [f, content] of Object.entries(files)) writeFileSync(join(root, f), content);
  return { root, env: { RELEASE_GATE_ROOT: root, TMPDIR: `${system.alias}/${basename(root)}`, RELEASE_GATE_INHERITED_TMPDIR: "null" } };
}
/** What createScenario needs of a gate root. Only a launch gives a real one. */
function gateRootIn(system: SystemTemp): GateRoot {
  const { root, env } = rootIn(system);
  const { dev, ino } = lstatSync(root);
  return { root, dev, ino, tmpdir: `${env.TMPDIR}/t`, bytes: 0, limit: 0, inherited: null };
}

describe("the gate runs only in the directory launch made for it", { timeout: 120_000 }, () => {
  /** Why adoptGateRoot refuses each thing take.ts changes. Everything else about the directory is as launch made it. */
  const [NONE, INHERITED, PRIVATE] = ["this process has no temporary directory of its own;", "the inherited TMPDIR was not recorded;", " is not private to this user;"];
  const REFUSED: Record<string, string> = {
    "no root": NONE,
    "a root that is gone": NONE,
    "a root in another directory": NONE,
    "a link to a root in another directory": NONE,
    "a name launch does not give": NONE,
    "the root in its other spelling": NONE,
    "a spelling that leads to another directory": NONE,
    "the inherited TMPDIR recorded as undefined": INHERITED,
    "the inherited TMPDIR recorded as ": INHERITED,
    "the inherited TMPDIR recorded as {": INHERITED,
    "the inherited TMPDIR recorded as 7": INHERITED,
    "the inherited TMPDIR recorded as {}": INHERITED,
    "no system directory": "the system temporary directory could not be resolved ",
    "one byte over the limit": " bytes and the limit is ",
    "no limit given": " bytes and the limit is LIMIT: ",
    "a system directory below .claude": "/.claude; the gate will not run its suite below a client or ledger directory",
    "a root of mode 740": PRIVATE,
    "a root of mode 701": PRIVATE,
    "a root of another user": PRIVATE,
    "a root made for another process": " was made by process 1, not by this one's parent;",
    "a root that does not say who it was made for": " was not made for this process: ENOENT",
    "a root that says it through a link": " was not made for this process: ELOOP",
  };

  it("takes it once, and nothing that differs from it in one thing; a refusal uses nothing up", async () => {
    // Long enough for "no limit given" to be a refusal wherever the system keeps its temporary files.
    const system = standIn("a".repeat(100));
    const budget = tmpdirLimit({ uid: process.geteuid!(), ...system });
    expect(Buffer.byteLength(`${system.alias}/sXXXXXX/t`)).toBeGreaterThan(budget);
    const r = await launched({ system, entry: TAKE, args: [] });
    expect(r).toMatchObject({ status: 0, stderr: "" });
    const saw = JSON.parse(r.stdout) as { refusals: object; before: string[]; taken: GateRoot; made: Pick<GateRoot, "dev" | "ino">; after: string[]; again: object };
    expect(saw.refusals).toEqual(Object.fromEntries(Object.entries(REFUSED).map(([what, why]) => [what, { refused: expect.stringContaining(why.replace("LIMIT", String(budget))) }])));
    for (const { refused } of Object.values(saw.refusals) as { refused: string }[]) expect(refused).toMatch(/; start the gate with scripts\/release-gate\/run\.mjs$/);
    const name = basename(saw.taken.root);
    const own = `${system.alias}/${name}/t`;
    expect(saw.taken).toEqual({ root: join(system.real, name), ...saw.made, tmpdir: own, bytes: Buffer.byteLength(own), limit: Buffer.byteLength(own), inherited: tmpdir() });
    expect(saw).toMatchObject({ before: ["launcher.pid", TSX_CACHE], after: ["taken.pid", TSX_CACHE], again: { refused: expect.stringContaining(" was not made for this process: ENOENT") } });
  });

  it.each<[string, string, (system: SystemTemp) => Promise<{ env: Record<string, string>; root: string }>]>([
    ["with nothing that says where", NONE, async (system) => ({ ...rootIn(system), env: {} })],
    ["in a directory that was there before, every value matching", " was not made for this process: ENOENT", async (system) => rootIn(system, { "keep.txt": "keep" })],
    ["in one made for another process", " was made by process 1, not by this one's parent;", async (system) => rootIn(system, { "launcher.pid": "1" })],
    ["in the one an interrupted run left, which has no directory for the suite", " was not made for this process: ENOENT", async (system) => {
      const { RELEASE_GATE_ROOT: root, TMPDIR } = JSON.parse((await launched({ system, args: ["SIGKILL"] })).stdout) as Record<string, string>;
      return { root: root!, env: { RELEASE_GATE_ROOT: root!, TMPDIR: TMPDIR!, RELEASE_GATE_INHERITED_TMPDIR: "null" } };
    }],
  ])("started without launch %s, the gate is refused before any row and changes nothing there", async (_name, why, make) => {
    const system = standIn();
    const { env, root } = await make(system);
    const loader = pathToFileURL(join(PKG, "node_modules", "tsx", "dist", "loader.mjs")).href;
    const contents = () => [readdirSync(root, { recursive: true }).sort(), fileHashes(root)];
    const before = contents();
    const { args, reports, evidence } = gateArgs(system);
    // tsx keeps no cache here, so whatever is new in that directory is the gate's doing.
    expect(await node(["--import", loader, GATE, ...args], { TSX_DISABLE_CACHE: "1", ...env })).toMatchObject({ status: 3, stdout: "", stderr: expect.stringContaining(why) });
    expect(contents()).toEqual(before);
    expect([reports, evidence].map((d) => existsSync(d))).toEqual([false, false]);
  });

  it("a gate that refuses its arguments has started: its own reason is the only one given", async () => {
    const system = standIn();
    const r = await launched({ system, entry: GATE, args: [...gateArgs(system).args, "--phase", "nope"] });
    expect(r).toEqual({ status: 3, stdout: "", stderr: `${NOT_STARTED}--phase must be pre-bump, candidate or registry\n` });
    expect(readdirSync(system.real)).toEqual([]);
  });

  it("a scenario that cannot be made is refused before any row, and nothing is left", async () => {
    const system = standIn();
    const { args, reports } = gateArgs(system, { used: true });
    const r = await launched({ system, entry: GATE, args });
    expect(r).toMatchObject({ status: 3, stdout: "", stderr: expect.stringMatching(/^release-gate: NOT STARTED: no scenario could be made in .*: EEXIST.*\n$/) });
    expect(existsSync(reports)).toBe(false);
    expect(readdirSync(system.real)).toEqual([]);
  });

  it("launch replaces a root left in the environment, and leaves that directory alone", async () => {
    const system = standIn();
    const stale = rootIn(system);
    const r = await launched({ system }, stale.env);
    expect((JSON.parse(r.stdout) as { RELEASE_GATE_ROOT: string }).RELEASE_GATE_ROOT).not.toBe(stale.root);
    expect(readdirSync(system.real)).toEqual([basename(stale.root)]);
  });

  it("one root serves one scenario: it lives inside, hands every child the short TMPDIR, and a second is refused", () => {
    const system = standIn();
    const gateRoot = gateRootIn(system);
    const s = createScenario("one", { ...process.env, TMPDIR: "/elsewhere" }, { gateRoot });
    expect(dirname(s.root)).toBe(gateRoot.root);
    expect(s.env.TMPDIR).toBe(gateRoot.tmpdir);
    expect(readdirSync(gateRoot.tmpdir)).toEqual([]);
    expect(() => createScenario("two", process.env, { gateRoot })).toThrow(/EEXIST/);
    expect(readdirSync(gateRoot.root).sort()).toEqual([basename(s.root), "t"].sort());
  });

  it("containment is by real path under either spelling: inside is inside, a link out and a longer name are not", () => {
    const system = standIn();
    const gateRoot = gateRootIn(system);
    const s = createScenario("both", process.env, { gateRoot });
    const aliased = (p: string) => p.replace(system.real, system.alias);
    mkdirSync(join(s.root, "bin"));
    symlinkSync(gateRoot.root, join(s.root, "out"));
    mkdirSync(`${s.root}-longer`);
    for (const spelled of [(p: string) => p, aliased]) {
      expect(scenarioEnv(s, { shimDir: spelled(join(s.root, "bin")) }).PATH).toBe(`${join(s.root, "bin")}:/usr/bin:/bin`);
      expect(existsSync(writeShim(s, spelled(join(s.root, "bin")), "shim", "/bin/true", spelled(join(s.root, "log"))))).toBe(true);
      for (const p of [join(s.root, "out"), `${s.root}-longer`]) {
        expect(() => scenarioEnv(s, { shimDir: spelled(p) }), spelled(p)).toThrow(/is not inside the scenario/);
        expect(() => writeShim(s, spelled(p), "shim", "/bin/true", join(s.root, "log")), spelled(p)).toThrow(/is not inside the scenario/);
        expect(isInside(spelled(p), s.root), spelled(p)).toBe(false);
      }
      expect(isInside(spelled(join(s.root, "bin")), s.root)).toBe(true);
      expect(isInside(join(s.root, "bin"), spelled(s.root))).toBe(true);
    }
  });
});

describe("the run says where its temporary files are", { timeout: 120_000 }, () => {
  // What TMPDIR the launcher itself starts with is what these rows are about, also none or an empty one. It is plain
  // JavaScript that keeps no temporary file, and the gate it starts gets a directory of its own.
  it.each<[string, NodeJS.ProcessEnv, string]>([
    ["absent", { TMPDIR: undefined }, "not set"],
    ["absent, with a stale record of an earlier one", { TMPDIR: undefined, RELEASE_GATE_INHERITED_TMPDIR: '"/an/earlier/run"' }, "not set"],
    ["empty", { TMPDIR: "" }, "empty"],
    ["below a .claude directory", { TMPDIR: "POISONED" }, '"POISONED"'],
    ["a directory that is gone", { TMPDIR: "/no/such/directory" }, '"/no/such/directory"'],
  ])("an inherited TMPDIR that is %s", async (_name, given, says) => {
    const system = standIn();
    const poisoned = join(dirname(system.real), "work", "tmp");
    mkdirSync(poisoned, { recursive: true });
    mkdirSync(join(dirname(poisoned), ".claude"));
    const here = (v?: string) => v?.replace("POISONED", poisoned);
    const { reports, evidence, args } = gateArgs(system);
    const r = await launched({ system, entry: GATE, args }, { ...given, TMPDIR: here(given.TMPDIR) });
    expect(r).toMatchObject({ status: 0, stderr: "" });
    const [json, md] = readdirSync(reports).sort().map((f) => readFileSync(join(reports, f), "utf-8")) as [string, string];
    const report = JSON.parse(json) as GateReport;
    for (const row of report.rows) expect(row.detail).toEqual([evidence, home]);
    expect([evidence, home].map((p) => isInside(p, area))).toEqual([true, true]);
    const t = report.tempRoot!;
    const own = `${system.alias}/${basename(t.root)}/t`;
    expect(t).toMatchObject({ root: join(system.real, basename(t.root)), tmpdir: own, bytes: Buffer.byteLength(own), inherited: here(given.TMPDIR) ?? null });
    const line = `TMPDIR for the suite: ${own} (${t.bytes} bytes, at most ${t.limit}); inherited TMPDIR, never used: ${here(says)}`;
    expect(r.stdout.split("\n").slice(0, 2)).toEqual([`release-gate: temporary root ${t.root} (removed when the gate returns; LEFT on a signal or kill: then remove it by hand once no child remains)`, `release-gate: ${line}`]);
    // The report is written while the directory still exists, so it says what will be done with it, never that it was.
    expect(md).toContain(`Temporary root ${t.root}: removed after the gate returns, or a line on stderr says why not; left when a signal ends the run. ${line}.\n`);
    expect(readdirSync(poisoned)).toEqual([]);
    expect(readdirSync(system.real)).toEqual([]);
  });
});
