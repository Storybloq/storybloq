/**
 * T-570 slice 3 (1b): the launcher (scripts/release-gate/launch.mjs) and the
 * gate inside the directory it makes. Every launch here runs in a directory
 * that stands in for the system's, never in the real one. The stand-ins are
 * made below the system's temporary directory, found the way the launcher
 * finds it: never below TMPDIR, which may itself sit under a .claude directory.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isInside } from "../../scripts/release-gate/evidence.js";
import { createScenario, scenarioEnv, writeShim } from "../../scripts/release-gate/isolate.js";
import { adoptGateRoot, clientAncestor, systemTempDir, type GateRoot, type SystemTemp } from "../../scripts/release-gate/launch.mjs";
import { tmpdirLimit } from "../../scripts/release-gate/socket-budget.mjs";
import type { GateReport } from "../../scripts/release-gate/contract.js";

const PKG = fileURLToPath(new URL("../..", import.meta.url));
const FIXTURES = join(PKG, "test", "fixtures", "release-gate-launch");
const [DRIVE, LOOK, GATE] = ["drive.mjs", "look.ts", "gate.ts"].map((f) => join(FIXTURES, f)) as [string, string, string];
const TSX_CACHE = `tsx-${process.geteuid!()}`;

let area = "";
beforeAll(() => {
  area = mkdtempSync(join(systemTempDir()!.real, "rgl-"));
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
function node(args: readonly string[], env: Record<string, string> = {}): Promise<Ran> {
  return new Promise((done, failed) => {
    const child = spawn(process.execPath, [...args], { cwd: PKG, env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", failed);
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
}
/** One launch in a process of its own. The stand-ins are longer than the real limit allows, so `limit` is out of the way. */
const launched = (o: { system: SystemTemp | null; entry?: string; args?: string[]; cwd?: string; limit?: number }, env?: Record<string, string>) =>
  node([DRIVE, JSON.stringify({ entry: LOOK, args: ["0"], limit: 1000, ...o })], env);
const NOT_STARTED = "release-gate: NOT STARTED: ";

describe("launch: one directory, made before tsx starts and removed after the gate returns", { timeout: 120_000 }, () => {
  it("the gate runs with that directory as TMPDIR, tsx keeps its cache there, and nothing else is added beside it", async () => {
    const system = standIn();
    const r = await launched({ system });
    expect(r).toMatchObject({ status: 0, stderr: "" });
    const saw = JSON.parse(r.stdout) as Record<string, string> & { inside: string[]; beside: string[] };
    const name = basename(saw.RELEASE_GATE_ROOT!);
    expect(name).toMatch(/^s[A-Za-z0-9]{6}$/);
    expect(saw).toMatchObject({ RELEASE_GATE_ROOT: join(system.real, name), TMPDIR: `${system.alias}/${name}`, inside: [TSX_CACHE], beside: [name] });
    expect(readdirSync(system.real)).toEqual([]);
  });

  /** What was there first: the folder an older tsx used, tsx's shared cache with an expired entry, an earlier run's root. */
  const EARLIER = ["s000000/keep.txt", "tsx/keep.txt", `${TSX_CACHE}/1-expired`];
  it.each([
    ["a run that completes", { args: ["0"] }, 0],
    ["a run the gate refuses", { args: ["3"] }, 3],
    ["a run whose entry does not load", { entry: join(FIXTURES, "none.ts") }, 1],
    ["a run refused before tsx starts", { limit: 10 }, 3],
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
    const r = await launched({ system, args: ["2", "stuck"] });
    const saw = JSON.parse(r.stdout) as { TMPDIR: string; RELEASE_GATE_ROOT: string };
    chmodSync(join(saw.TMPDIR, "stuck"), 0o700);
    expect(r).toMatchObject({ status: 2, stderr: expect.stringContaining(`release-gate: ${saw.RELEASE_GATE_ROOT} could not be removed: `) });
  });

  it("a gate that never started is 3, and nothing is left", async () => {
    const system = standIn();
    const r = await launched({ system, cwd: join(area, "nowhere") });
    expect(r).toMatchObject({ status: 3, stdout: "", stderr: expect.stringContaining(`${NOT_STARTED}node could not be started: `) });
    expect(readdirSync(system.real)).toEqual([]);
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

/** The gate root as `launch` leaves it for the gate. */
function rootIn(system: SystemTemp): { env: Record<string, string>; root: string } {
  const root = mkdtempSync(join(system.real, "s"));
  return { root, env: { RELEASE_GATE_ROOT: root, TMPDIR: `${system.alias}/${basename(root)}`, RELEASE_GATE_INHERITED_TMPDIR: "null" } };
}

describe("the gate runs only in the directory launch made for it", { timeout: 120_000 }, () => {
  it("adopts it, and refuses every start that has none", () => {
    const system = standIn();
    const { env, root } = rootIn(system);
    const tmpdir = `${system.alias}/${basename(root)}/t`;
    expect(adoptGateRoot(env, system)).toEqual({ root, tmpdir, bytes: Buffer.byteLength(tmpdir), limit: tmpdirLimit({ uid: process.geteuid!(), ...system }), inherited: null });
    const other = rootIn(standIn());
    mkdirSync(join(system.real, "long-name"));
    symlinkSync(other.root, join(system.real, basename(other.root)));
    for (const [why, bad] of Object.entries({
      "no root": { RELEASE_GATE_ROOT: undefined },
      "a root in another directory": other.env,
      "a link to a root in another directory": { RELEASE_GATE_ROOT: other.root, TMPDIR: `${system.alias}/${basename(other.root)}` },
      "a directory launch does not name": { RELEASE_GATE_ROOT: join(system.real, "long-name"), TMPDIR: `${system.alias}/long-name` },
      "a TMPDIR that is not the root": { TMPDIR: system.alias },
      "a root that is gone": { RELEASE_GATE_ROOT: join(system.real, "sAAAAAA"), TMPDIR: `${system.alias}/sAAAAAA` },
      "no word on the inherited TMPDIR": { RELEASE_GATE_INHERITED_TMPDIR: undefined },
    })) expect(adoptGateRoot({ ...env, ...bad }, system), why).toEqual({ refused: expect.stringContaining("scripts/release-gate/run.mjs") });
    expect(adoptGateRoot(env, null)).toEqual({ refused: expect.any(String) });
  });

  it("the gate started without launch, or in a root already used, is refused before any row", async () => {
    const system = standIn();
    const loader = pathToFileURL(join(PKG, "node_modules", "tsx", "dist", "loader.mjs")).href;
    const used = rootIn(system);
    mkdirSync(join(used.root, "t"));
    const direct = (env: Record<string, string>) => node(["--import", loader, GATE, JSON.stringify(system), "--phase", "pre-bump", "--report", join(area, "none")], env);
    expect(await direct({ TMPDIR: used.env.TMPDIR! })).toMatchObject({ status: 3, stdout: "", stderr: expect.stringContaining(`${NOT_STARTED}this process has no temporary directory of its own`) });
    expect(await direct(used.env)).toMatchObject({ status: 3, stdout: "", stderr: expect.stringContaining(`${NOT_STARTED}no scenario could be made in ${used.root}: EEXIST`) });
    expect(existsSync(join(area, "none"))).toBe(false);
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
    const gateRoot = adoptGateRoot(rootIn(system).env, system) as GateRoot;
    const s = createScenario("one", { ...process.env, TMPDIR: "/elsewhere" }, { gateRoot });
    expect(dirname(s.root)).toBe(gateRoot.root);
    expect(s.env.TMPDIR).toBe(gateRoot.tmpdir);
    expect(readdirSync(gateRoot.tmpdir)).toEqual([]);
    expect(() => createScenario("two", process.env, { gateRoot })).toThrow(/EEXIST/);
    expect(readdirSync(gateRoot.root).sort()).toEqual([basename(s.root), "t"].sort());
  });

  it("containment is by real path under either spelling: inside is inside, a link out and a longer name are not", () => {
    const system = standIn();
    const gateRoot = adoptGateRoot(rootIn(system).env, system) as GateRoot;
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
  it.each([
    ["absent", {}, "not set"],
    ["absent, with a stale record of an earlier one", { RELEASE_GATE_INHERITED_TMPDIR: '"/an/earlier/run"' }, "not set"],
    ["empty", { TMPDIR: "" }, "empty"],
    ["below a .claude directory", { TMPDIR: "POISONED" }, '"POISONED"'],
    ["a directory that is gone", { TMPDIR: "/no/such/directory" }, '"/no/such/directory"'],
  ])("an inherited TMPDIR that is %s", async (_name, given, says) => {
    const system = standIn();
    const poisoned = join(dirname(system.real), "work", "tmp");
    mkdirSync(poisoned, { recursive: true });
    mkdirSync(join(dirname(poisoned), ".claude"));
    const here = (v: string) => v.replace("POISONED", poisoned);
    const reports = join(dirname(system.real), "reports");
    const r = await launched({ system, entry: GATE, args: [JSON.stringify(system), "--phase", "pre-bump", "--report", reports] }, Object.fromEntries(Object.entries(given).map(([k, v]) => [k, here(v)])));
    expect(r).toMatchObject({ status: 0, stderr: "" });
    const [json, md] = readdirSync(reports).sort().map((f) => readFileSync(join(reports, f), "utf-8")) as [string, string];
    const t = (JSON.parse(json) as GateReport).tempRoot!;
    const tmpdir = `${system.alias}/${basename(t.root)}/t`;
    expect(t).toMatchObject({ root: join(system.real, basename(t.root)), tmpdir, bytes: Buffer.byteLength(tmpdir), inherited: (given as { TMPDIR?: string }).TMPDIR === undefined ? null : here((given as { TMPDIR: string }).TMPDIR) });
    const line = `TMPDIR for the suite: ${tmpdir} (${t.bytes} bytes, at most ${t.limit}); inherited TMPDIR, never used: ${here(says)}`;
    expect(r.stdout.split("\n").slice(0, 2)).toEqual([`release-gate: temporary root ${t.root} (removed when the gate returns; LEFT on a signal or kill: then remove it by hand once no child remains)`, `release-gate: ${line}`]);
    expect(md).toContain(`Temporary root ${t.root}, removed when the gate returned. ${line}.\n`);
    expect(readdirSync(poisoned)).toEqual([]);
    expect(readdirSync(system.real)).toEqual([]);
  });
});
