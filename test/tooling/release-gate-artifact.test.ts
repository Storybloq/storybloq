/**
 * T-570 gate change (3): R11 (the packed artifact) and R14 (the registry
 * phase). Real npm pack and offline installs run on fixture packages and on
 * this checkout's build, each in an isolated scenario; the registry is NEVER
 * contacted: R14 runs on injected fetchers only.
 */
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createScenario, disposeScenario, fileHashes, runInScenarioEnv, scenarioEnv, verifyDecoys, type Scenario } from "../../scripts/release-gate/isolate.js";
import {
  candidateEvidence, checkBins, checkPack, compareSkillPayload, forbiddenReason, installTarball, liveRegistryFetcher, npmEnv, packCandidate,
  REQUIRED_PACK_PATHS, rowPacked, rowRegistry, runBoardPackage, runNpm, sha512Integrity, smokeBins, type Packument, type RegistryFetcher,
} from "../../scripts/release-gate/artifact.js";
import { liveDeps } from "../../scripts/release-gate/rows.js";
import { codexStubSource, installerStep, systemCodex } from "../../scripts/release-gate/installer.js";
import { startGateChild, type ChildHandle } from "../helpers/release-gate-r11-child.js";
import { ROWS, rowsFor, type GateReport } from "../../scripts/release-gate/contract.js";

/** A complete-PASS candidate report: every required candidate row once, PASS. */
const fullReport = (digest: string, over: Partial<GateReport> = {}): GateReport => ({
  phase: "candidate", commit: "c", digest, longTimeout: [], exitCode: 0, summary: "", isolation: [],
  rows: rowsFor("candidate").filter((x) => x.required).map((x) => ({ ...x, status: "PASS" as const, detail: [] })),
  ...over,
});

const PKG = fileURLToPath(new URL("../..", import.meta.url));
const scenarios: Scenario[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of scenarios.splice(0)) disposeScenario(s);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const scenario = () => {
  const s = createScenario("artifact");
  scenarios.push(s);
  return s;
};
const tmp = (label: string) => {
  const d = mkdtempSync(join(tmpdir(), `release-gate-${label}-`));
  dirs.push(d);
  return d;
};
const write = (root: string, rel: string, body: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
};

/** A tiny package: package.json plus the given files, `files` naming them all. */
function fixturePackage(files: Record<string, string>, extra: Record<string, unknown> = {}): string {
  const root = tmp("fixture-pkg");
  for (const [rel, body] of Object.entries(files)) write(root, rel, body);
  write(root, "package.json", JSON.stringify({ name: "rg-fixture", version: "1.0.0", files: Object.keys(files), ...extra }));
  return root;
}

describe("the pack check", () => {
  it("forbidden paths: tests, the ledger, the eval bundle, scripts, src beyond the skill, environment and npm config files", () => {
    expect(forbiddenReason("dist/cli.js")).toBeNull();
    expect(forbiddenReason("src/skill/SKILL.md")).toBeNull();
    expect(forbiddenReason("plugins/storybloq/hooks/mod.ts")).toBeNull();
    for (const p of ["test/a.test.ts", ".story/config.json", [".eval", "-dist/eval", "-mcp.js"].join(""), "src/cli/index.ts", "scripts/x.mjs", "node_modules/a/index.js", "dist/.env", ".env.local", "a/.npmrc", "plugins/storybloq/hooks/mod.test.ts"]) {
      expect(forbiddenReason(p), p).not.toBeNull();
    }
  });

  it("checkPack: name, version, every required path, no forbidden path, and npm's sha512 equal to the bytes' own hash", () => {
    const bytes = Buffer.from("tarball");
    const entry = (over: Record<string, unknown> = {}) => [{ name: "n", version: "1.0.0", integrity: sha512Integrity(bytes), filename: "n.tgz", files: [{ path: "a" }, { path: "b" }], ...over }];
    const exp = { name: "n", version: "1.0.0", required: ["a", "b"] };
    expect(checkPack(entry(), bytes, exp)).toMatchObject({ failures: [], digest: sha512Integrity(bytes) });
    expect(checkPack(entry({ files: [{ path: "a" }] }), bytes, exp).failures).toEqual(["required path missing: b"]);
    expect(checkPack(entry({ files: [{ path: "a" }, { path: "b" }, { path: "test/x.ts" }] }), bytes, exp).failures).toEqual(["forbidden path packed: test/x.ts (under test/)"]);
    expect(checkPack(entry({ name: "m", version: "2.0.0" }), bytes, exp).failures).toEqual(["packed name m, not n", "packed version 2.0.0, not 1.0.0"]);
    expect(checkPack(entry(), Buffer.from("other"), exp)).toMatchObject({ failures: ["the tarball's sha512 differs from npm's integrity"], digest: null });
    expect(checkPack(entry({ integrity: "sha1-abc" }), bytes, exp).failures).toEqual(["npm's integrity is not sha512: sha1-abc"]);
    expect(checkPack(entry(), null, exp).failures).toEqual(["the tarball file is missing after pack"]);
    expect(checkPack([], bytes, exp).failures).toEqual(["npm pack --json gave 0 entries, not 1"]);
  });

  it("the required list names the three bins, the skill, the manifests, LICENSE and NOTICE", () => {
    for (const p of ["dist/cli.js", "dist/presence.js", "dist/codex-plugin.js", "src/skill/SKILL.md", ".codex-plugin/plugin.json", "plugins/storybloq/.claude-plugin/plugin.json", "LICENSE", "NOTICE"]) expect(REQUIRED_PACK_PATHS).toContain(p);
  });
});

describe("real npm pack and install, offline, on fixture packages", () => {
  it("every npm process runs offline with the scenario's own cache and empty configs", () => {
    const s = scenario();
    const env = npmEnv(s);
    expect(env).toMatchObject({ npm_config_offline: "true", npm_config_cache: join(s.root, "npm-cache") });
    const r = runNpm(s, ["config", "get", "offline"], s.root, 60_000);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("true");
  }, 60_000);

  it("a fixture missing a required path FAILs; one carrying a forbidden path FAILs; a good one passes with its digest", () => {
    const s = scenario();
    const required = ["index.js", "LICENSE"];
    const missing = packCandidate(s, fixturePackage({ "index.js": "1" }), { name: "rg-fixture", version: "1.0.0", required });
    expect(missing).toMatchObject({ ok: false, status: "FAIL" });
    expect(missing.detail).toContain("required path missing: LICENSE");
    const forbidden = packCandidate(s, fixturePackage({ "index.js": "1", LICENSE: "x", ".env": "SECRET=1" }), { name: "rg-fixture", version: "1.0.0", required });
    expect(forbidden).toMatchObject({ ok: false, status: "FAIL" });
    expect(forbidden.detail).toContain("forbidden path packed: .env (an environment file)");
    const good = packCandidate(s, fixturePackage({ "index.js": "1", LICENSE: "x" }), { name: "rg-fixture", version: "1.0.0", required });
    expect(good.ok).toBe(true);
    expect(good.digest).toBe(sha512Integrity(readFileSync(good.tarball!)));
  }, 120_000);

  it("install: a dependency the cache lacks is INCOMPLETE (offline refused, never fetched); a package with no dependencies installs", () => {
    const s = scenario();
    const required = ["index.js"];
    const withDep = packCandidate(s, fixturePackage({ "index.js": "1" }, { dependencies: { "rg-no-such-package-release-gate": "1.0.0" } }), { name: "rg-fixture", version: "1.0.0", required });
    const r = installTarball(s, withDep.tarball!, "rg-fixture", "1.0.0");
    expect(r).toMatchObject({ ok: false, status: "INCOMPLETE" });
    expect(r.detail[0]).toMatch(/not in the npm cache/);
    const s2 = scenario();
    const plain = packCandidate(s2, fixturePackage({ "index.js": "1" }), { name: "rg-fixture", version: "1.0.0", required });
    expect(installTarball(s2, plain.tarball!, "rg-fixture", "1.0.0")).toMatchObject({ ok: true, root: join(s2.root, "prefix", "node_modules", "rg-fixture") });
    expect(installTarball(s2, plain.tarball!, "rg-fixture", "9.9.9")).toMatchObject({ ok: false, status: "FAIL" });
  }, 180_000);
});

describe("the installed-package probes", () => {
  /** A fake installed package: three bins whose behaviour each test chooses. */
  function fakeInstall(bins: { cli?: string; codex?: string; presence?: string } = {}) {
    const prefix = tmp("fake-prefix");
    const root = join(prefix, "node_modules", "@storybloq", "storybloq");
    write(root, "package.json", JSON.stringify({ name: "@storybloq/storybloq", version: "1.20.0", bin: { storybloq: "dist/cli.js", "storybloq-presence": "dist/presence.js", "storybloq-codex": "dist/codex-plugin.js" } }));
    write(root, "dist/cli.js", bins.cli ?? 'console.log("1.20.0");');
    write(root, "dist/codex-plugin.js", bins.codex ?? "process.exit(0);");
    write(root, "dist/presence.js", bins.presence ?? 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>process.exit(JSON.parse(d).hook_event_name==="PreToolUse"?0:5));');
    mkdirSync(join(prefix, "node_modules", ".bin"), { recursive: true });
    for (const [b, f] of [["storybloq", "dist/cli.js"], ["storybloq-presence", "dist/presence.js"], ["storybloq-codex", "dist/codex-plugin.js"]] as const) {
      symlinkSync(join("..", "@storybloq", "storybloq", f), join(prefix, "node_modules", ".bin", b));
      chmodSync(join(root, f), 0o755);
    }
    return { prefix, root };
  }

  it("bins: declared and linked to the right files; a wrong link or a missing bin FAILs", () => {
    const { prefix, root } = fakeInstall();
    expect(checkBins(root, prefix)).toEqual([]);
    rmSync(join(prefix, "node_modules", ".bin", "storybloq-codex"));
    symlinkSync(join("..", "@storybloq", "storybloq", "dist/cli.js"), join(prefix, "node_modules", ".bin", "storybloq-codex"));
    rmSync(join(prefix, "node_modules", ".bin", "storybloq-presence"));
    const f = checkBins(root, prefix);
    expect(f).toHaveLength(2);
    expect(f[0]).toMatch(/^bin storybloq-presence: no link/);
    expect(f[1]).toMatch(/^bin storybloq-codex: links to .*cli\.js, not dist\/codex-plugin\.js/);
  });

  it("smoke: all three bins answer; the presence hook reads the fixture payload with stdin closed", () => {
    const s = scenario();
    const { root } = fakeInstall();
    expect(smokeBins(s, root, "1.20.0")).toMatchObject({ failures: [], incomplete: [] });
  });

  it("smoke: the right version then a non-zero exit FAILs; a wrong version FAILs; codex --help failing FAILs; a presence hook that hangs past 10 s is INCOMPLETE", () => {
    const s = scenario();
    expect(smokeBins(s, fakeInstall({ cli: 'console.log("1.20.0");process.exit(1);' }).root, "1.20.0").failures).toEqual(['storybloq --version exited 1 (printed "1.20.0")']);
    expect(smokeBins(s, fakeInstall({ cli: 'console.log("1.19.0");' }).root, "1.20.0").failures).toEqual(['storybloq --version prints "1.19.0", not 1.20.0']);
    expect(smokeBins(s, fakeInstall({ codex: "process.exit(2);" }).root, "1.20.0").failures).toEqual(["storybloq-codex --help exited 2"]);
    const hang = smokeBins(s, fakeInstall({ presence: "setInterval(()=>{},1000);" }).root, "1.20.0");
    expect(hang.failures).toEqual([]);
    expect(hang.incomplete[0]).toMatch(/^storybloq-presence .* did not exit/);
  }, 60_000);

  it("the skill payload: identical passes; a changed byte, an extra file or a missing file FAILs", () => {
    const a = tmp("cand");
    const b = tmp("inst");
    for (const root of [a, b]) {
      write(root, "src/skill/SKILL.md", "skill");
      write(root, "skills/storybloq/SKILL.md", "codex skill");
    }
    expect(compareSkillPayload(a, b)).toEqual([]);
    write(b, "src/skill/SKILL.md", "skilL");
    write(b, "src/skill/extra.md", "x");
    write(a, "skills/storybloq/more.md", "y");
    expect(compareSkillPayload(a, b).sort()).toEqual([
      "skill payload skills/storybloq/more.md: not installed",
      "skill payload src/skill/SKILL.md: bytes differ",
      "skill payload src/skill/extra.md: installed but not in the candidate",
    ]);
  });

  it("L3 canary: the REAL test-local-board.mjs's descendants resolve the home directory inside the scenario", () => {
    const s = scenario();
    const fake = tmp("canary-install");
    // A stand-in install whose cli records the home directory its process resolves, then exits.
    write(fake, "dist/cli.js", 'require("fs").appendFileSync(require("path").join(__dirname, "..", "homes.log"), require("os").homedir() + "\\n");\n');
    for (const f of ["dist/board/server.js", "dist/board/board.html", "dist/presence.js"]) write(fake, f, "");
    runBoardPackage(s, PKG, fake);
    const homes = readFileSync(join(fake, "homes.log"), "utf-8").trim().split("\n");
    expect(homes.length).toBeGreaterThan(0);
    expect(homes.filter((h) => h !== s.home)).toEqual([]);
  }, 300_000);

  it("test:board-package: its own pass and fail counts decide, and it sees the install through STORYBLOQ_TEST_PACKAGE_ROOT", () => {
    const s = scenario();
    const pkg = tmp("bp");
    const inst = tmp("bp-inst");
    write(pkg, "scripts/test-local-board.mjs", 'import { test } from "node:test"; import assert from "node:assert"; test("root", () => assert.equal(process.env.STORYBLOQ_TEST_PACKAGE_ROOT, process.argv[2] ?? process.env.STORYBLOQ_TEST_PACKAGE_ROOT)); test("home is the scenario", () => assert.ok(process.env.HOME.includes("release-gate-")));\n');
    expect(runBoardPackage(s, pkg, inst)).toEqual({ ok: true, detail: ["test:board-package against the install: 2 passed, 0 failed"] });
    write(pkg, "scripts/test-local-board.mjs", 'import { test } from "node:test"; import assert from "node:assert"; test("fails", () => assert.fail("no"));\n');
    expect(runBoardPackage(s, pkg, inst)).toMatchObject({ ok: false, status: "FAIL" });
    expect(runBoardPackage(s, tmp("empty"), inst)).toMatchObject({ ok: false, status: "INCOMPLETE" });
  }, 60_000);
});

// F1: every gate child is registered BEFORE it is awaited and cancelled in teardown (its group terminated, its root removed).
const children: ChildHandle[] = [];
afterEach(async () => {
  for (const h of children.splice(0)) await h.cancel();
});

describe("the gate child lifecycle (stand-in scripts, never the real rows)", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("a child that never finishes is terminated with its whole process group, and the parent-owned root is removed", async () => {
    const h = startGateChild(join(PKG, "test", "fixtures", "release-gate-r11", "hang.ts"), [], PKG);
    children.push(h);
    expect(h.root.startsWith(tmpdir())).toBe(true);
    let line: RegExpExecArray | null = null;
    for (let i = 0; i < 200 && line === null; i++) {
      await new Promise((r) => setTimeout(r, 100));
      line = /HANG (\d+) (\d+)/.exec(h.output());
    }
    expect(line, "the stand-in never started").not.toBeNull();
    const [childPid, grandPid] = [Number(line![1]), Number(line![2])];
    expect(readFileSync(join(h.root, "marker"), "utf-8")).toBe("child was here");
    expect(alive(childPid) && alive(grandPid)).toBe(true);
    await h.cancel(2_000);
    expect(existsSync(h.root)).toBe(false);
    for (let i = 0; i < 50 && (alive(childPid) || alive(grandPid)); i++) await new Promise((r) => setTimeout(r, 100));
    expect([alive(childPid), alive(grandPid)]).toEqual([false, false]);
    expect((await h.result).signal).toBe("SIGTERM");
  }, 60_000);

  it("a failed spawn rejects, and cancel still removes the root", async () => {
    const h = startGateChild(join(PKG, "test", "fixtures", "release-gate-r11", "hang.ts"), [], join(tmpdir(), "release-gate-no-such-dir-", String(process.pid)));
    children.push(h);
    await expect(h.result).rejects.toThrow(/ENOENT/);
    await h.cancel();
    expect(existsSync(h.root)).toBe(false);
  });
});

describe("part C: the Codex installer row (stand-in installers; the real codex is never run)", () => {
  /** A fake installed package whose dist/codex-plugin.js runs `codex` with the given argument lists, then prints the success line. */
  const fakeInstall = (s: Scenario, calls: string[][], success = true) => {
    const root = join(s.root, "fake-install");
    mkdirSync(join(root, "dist"), { recursive: true });
    mkdirSync(join(root, "skills", "storybloq"), { recursive: true });
    writeFileSync(join(root, "skills", "storybloq", "SKILL.md"), "skill");
    writeFileSync(join(root, "dist", "codex-plugin.js"), readFileSync(join(PKG, "test", "fixtures", "release-gate-installer", "fake-codex-plugin.cjs")));
    writeFileSync(join(root, "dist", "calls.json"), JSON.stringify({ calls, success }));
    return root;
  };

  /**
   * H1: the stub driven directly through its three calls against a crafted (hostile) plugin root. An external
   * sentinel directory, under the test's own temp area, must stay untouched and receive nothing.
   */
  const hostile = (shape: "source-traversal" | "version-traversal" | "source-symlink" | "source-symlink-inside" | "destination-symlink" | "inner-symlink" | "root-symlink" | "home-symlink" | "root-symlink-inside") => {
    const s = scenario();
    const sentinel = mkdtempSync(join(tmpdir(), "release-gate-sentinel-"));
    dirs.push(sentinel);
    writeFileSync(join(sentinel, "keep.txt"), "untouched");
    mkdirSync(join(sentinel, ".codex-plugin"));
    writeFileSync(join(sentinel, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "storybloq", version: "9.9.9" }));
    const before = fileHashes(sentinel);
    const home = realpathSync(s.home);
    const root = join(home, ".storybloq", "codex-plugin");
    const codexHome = join(s.root, "codex-home");
    mkdirSync(join(root, ".agents", "plugins"), { recursive: true });
    mkdirSync(codexHome);
    const plugin = join(root, "plugins", "storybloq");
    mkdirSync(join(plugin, ".codex-plugin"), { recursive: true });
    writeFileSync(join(plugin, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "storybloq", version: shape === "version-traversal" ? "../../../../escape" : "1.20.0" }));
    let source = "./plugins/storybloq";
    if (shape === "source-traversal") source = relative(root, sentinel);
    if (shape === "source-symlink" || shape === "source-symlink-inside") {
      symlinkSync(shape === "source-symlink" ? sentinel : plugin, join(root, "plugins", "linked"));
      source = "./plugins/linked";
    }
    // An existing ancestor of the destination that leads outside CODEX_HOME.
    if (shape === "destination-symlink") symlinkSync(sentinel, join(codexHome, "plugins"));
    // A link inside the plugin directory that leads outside: a copy would carry it, and a later read would follow it.
    if (shape === "inner-symlink") symlinkSync(sentinel, join(plugin, "escape"));
    writeFileSync(join(root, ".agents", "plugins", "marketplace.json"), JSON.stringify({ name: "storybloq-local", plugins: [{ name: "storybloq", source: { source: "local", path: source } }] }));
    const stub = join(s.root, "codex-stub.mjs");
    const log = join(s.root, "stub.jsonl");
    writeFileSync(stub, codexStubSource(log, root, realpathSync(codexHome), realpathSync(s.root)));
    // H2: after calls 1 and 2 the candidate swaps a root the stub trusts for a link to the outside copy.
    let afterSwap: Record<string, string> | null = null;
    const swap = () => {
      if (shape === "root-symlink") {
        cpSync(root, join(sentinel, "market"), { recursive: true });
        rmSync(root, { recursive: true });
        symlinkSync(join(sentinel, "market"), root);
        afterSwap = fileHashes(sentinel);
      }
      // A link that stays inside the scenario is still refused: a root must be canonical, never a link.
      if (shape === "root-symlink-inside") {
        cpSync(root, join(s.root, "market-moved"), { recursive: true });
        rmSync(root, { recursive: true });
        symlinkSync(join(s.root, "market-moved"), root);
      }
      if (shape === "home-symlink") {
        rmSync(codexHome, { recursive: true });
        symlinkSync(sentinel, codexHome);
      }
    };
    mkdirSync(join(s.root, "empty-shim"));
    const env = scenarioEnv(s, { shimDir: join(s.root, "empty-shim"), clientHome: codexHome });
    const results = [["plugin", "marketplace", "list", "--json"], ["plugin", "marketplace", "add", root, "--json"], ["plugin", "add", "storybloq@storybloq-local", "--json"]]
      .map((args, i) => {
        if (i === 2) swap();
        return runInScenarioEnv(s, env, stub, args, { cwd: s.root });
      });
    return { s, sentinel, before: afterSwap ?? before, results, log, codexHome };
  };

  for (const shape of ["source-traversal", "version-traversal", "source-symlink", "source-symlink-inside", "destination-symlink", "inner-symlink", "root-symlink", "home-symlink", "root-symlink-inside"] as const) {
    it(`H1 ${shape}: the stub refuses before any read or copy outside the scenario; the external sentinel is untouched`, () => {
      const h = hostile(shape);
      expect(h.results.slice(0, 2).map((r) => r.status)).toEqual([0, 0]);
      expect(h.results[2]!.status, h.results[2]!.stderr).toBe(64);
      expect(fileHashes(h.sentinel)).toEqual(h.before);
      expect(readFileSync(h.log, "utf-8")).toContain('"refused"');
      // H2: a swapped root is refused by the anchor check itself, before the marketplace file is opened.
      if (shape === "root-symlink" || shape === "root-symlink-inside") expect(h.results[2]!.stderr).toContain("the plugin root is not a canonical directory inside the scenario");
      if (shape === "home-symlink") expect(h.results[2]!.stderr).toContain("CODEX_HOME is not a canonical directory inside the scenario");
      if (shape !== "destination-symlink" && shape !== "home-symlink") expect(existsSync(join(h.codexHome, "plugins"))).toBe(false);
      if (shape === "home-symlink") expect(existsSync(join(h.sentinel, "plugins"))).toBe(false);
      expect(verifyDecoys(h.s).failures).toEqual([]);
    });
  }

  it("/usr/bin and /bin carry no codex (a missing stub cannot fall through)", () => {
    expect(systemCodex()).toEqual([]);
  });

  it("a wrong order, a missing --json or an extra call is refused by the stub, and the row FAILs", () => {
    for (const calls of [
      [["plugin", "add", "storybloq@storybloq-local", "--json"]],
      [["plugin", "marketplace", "list"]],
      [["plugin", "marketplace", "list", "--json"], ["plugin", "marketplace", "add", "/elsewhere", "--json"]],
    ]) {
      const s = scenario();
      const o = installerStep(s, fakeInstall(s, calls), "1.20.0");
      // The STUB refuses (exit 64), so the installer stops with exit 1: never reaching the call-count check.
      expect(o.failures, JSON.stringify(calls)).toEqual([expect.stringMatching(/^installer: exit 1: Storybloq plugin: /)]);
      expect(verifyDecoys(s).failures).toEqual([]);
    }
  });

  it("a success line with fewer than three calls FAILs on the call log", () => {
    const s = scenario();
    const o = installerStep(s, fakeInstall(s, [["plugin", "marketplace", "list", "--json"]]), "1.20.0");
    expect(o.failures).toEqual([expect.stringMatching(/^installer: the codex calls were not exactly the three expected/)]);
  });

  it("the fall-through row: with no stub the install must fail with the could-not-finish error; a success there FAILs", () => {
    const s = scenario();
    expect(installerStep(s, fakeInstall(s, [["plugin", "marketplace", "list", "--json"]]), "1.20.0", { stub: false })).toMatchObject({ failures: [], detail: [expect.stringMatching(/^installer fall-through/)] });
    const s2 = scenario();
    expect(installerStep(s2, fakeInstall(s2, [], true), "1.20.0", { stub: false }).failures).toEqual(["installer fall-through: install succeeded with no codex on the PATH"]);
  });
});

describe("R11 and R14 on this checkout's build", () => {
  // The row runs in a child process (test/fixtures/release-gate-r11/child.ts): the gate's synchronous
  // npm and copy helpers then block that child, not this test worker's event loop.
  it("R11 end to end: pack, install offline, bins, MCP inventory, skill payload, test:board-package; then R14 with an injected registry serving the same tarball", async () => {
    const h = startGateChild(join(PKG, "test", "fixtures", "release-gate-r11", "child.ts"), [PKG], PKG);
    children.push(h);
    const out = await h.result;
    const line = out.stdout.split("\n").find((l) => l.startsWith("R11CHILD "));
    expect(line, out.stderr.slice(-2000)).toBeDefined();
    expect(out.code).toBe(0);
    const r = JSON.parse(line!.slice("R11CHILD ".length)) as { r11: { status: string; detail: string[] }; digest: string | null; decoys: string[]; tarballDigest: string | null; r14: { status: string; detail: string[] } | null };
    expect(r.r11.status, r.r11.detail.join("\n")).toBe("PASS");
    expect(r.r11.detail.some((d) => /^test:board-package against the install: \d+ passed, 0 failed$/.test(d))).toBe(true);
    expect(r.r11.detail.some((d) => /^MCP on the install: \d+ tools/.test(d))).toBe(true);
    expect(r.r11.detail.some((d) => /^installer: storybloq-codex install through the scenario's codex stub, exactly 3 calls/.test(d)), r.r11.detail.join("\n")).toBe(true);
    expect(r.r11.detail.some((d) => /^installer fall-through: no codex on/.test(d))).toBe(true);
    expect(r.decoys).toEqual([]);
    expect(r.tarballDigest).toBe(r.digest);
    expect(r.r14?.status, r.r14?.detail.join("\n")).toBe("PASS");
    expect(r.r14?.detail).toContain("the fetched tarball's sha512 equals the candidate digest");
  }, 600_000);
});

describe("R14 decisions (injected fetcher; the registry is never contacted)", () => {
  const D = sha512Integrity(Buffer.from("candidate"));
  const okReport = fullReport(D);
  const pack = (over: { integrity?: string; latest?: string; version?: string } = {}): Packument => ({
    "dist-tags": { latest: over.latest ?? "1.16.0" },
    versions: { [over.version ?? "1.20.0"]: { dist: { integrity: over.integrity ?? D, tarball: "https://registry.npmjs.org/t.tgz" } } },
  });
  const fetcher = (p: Packument | Error, bytes: Buffer = Buffer.from("candidate")): RegistryFetcher => ({
    packument: async () => {
      if (p instanceof Error) throw p;
      return p;
    },
    tarball: async () => bytes,
  });
  let probed: unknown[] = [];
  const probe = async (...args: unknown[]) => {
    probed = args;
    return { failures: [], incomplete: [], detail: ["probed"] };
  };
  const run = (f: RegistryFetcher, report: GateReport | null = okReport) =>
    rowRegistry(scenario(), { fetcher: f, name: "@storybloq/storybloq", version: "1.20.0", digest: D, report, latestBeforePromotion: "1.16.0", pkgDir: PKG, checkout: liveDeps(PKG, {}), cacheSource: tmp("cache"), probe: probe as never });

  it("no complete-PASS candidate report for the same digest is OWED, before any registry read", async () => {
    expect(candidateEvidence(null, D)).toBe("no final candidate report");
    expect(candidateEvidence({ ...okReport, exitCode: 2 }, D)).toMatch(/not a complete PASS/);
    expect(candidateEvidence({ ...okReport, phase: "pre-bump" }, D)).toMatch(/phase pre-bump/);
    expect(candidateEvidence({ ...okReport, digest: "sha512-other" }, D)).toMatch(/names digest/);
    expect(candidateEvidence(okReport, D)).toBeNull();
    // L1: exit 0 and the right digest are a summary, not evidence.
    expect(candidateEvidence({ ...okReport, rows: [] }, D)).toBe("the candidate report has 0 R1 rows, not exactly one");
    expect(candidateEvidence({ ...okReport, rows: okReport.rows.filter((x) => x.id !== "R11") }, D)).toBe("the candidate report has 0 R11 rows, not exactly one");
    expect(candidateEvidence({ ...okReport, rows: okReport.rows.map((x) => (x.id === "R15" ? { ...x, status: "OWED" as const } : x)) }, D)).toBe("the candidate report's R15 is OWED, not PASS");
    expect(candidateEvidence({ ...okReport, rows: [...okReport.rows, okReport.rows[0]!] }, D)).toBe("the candidate report has 2 R1 rows, not exactly one");
    expect(rowsFor("candidate").filter((x) => x.required).map((x) => x.id)).toEqual(ROWS.filter((x) => x.phases.includes("candidate") && x.required).map((x) => x.id));
    let read = false;
    const r = await run({ packument: async () => ((read = true), pack()), tarball: async () => Buffer.from("") }, null);
    expect(r.status).toBe("OWED");
    const hollow = await run({ packument: async () => ((read = true), pack()), tarball: async () => Buffer.from("") }, { ...okReport, rows: [] });
    expect(hollow.status).toBe("OWED");
    expect(read).toBe(false);
  });

  it("a registry read failure is INCOMPLETE; a missing version, another integrity, a moved latest or other tarball bytes FAIL", async () => {
    expect((await run(fetcher(new Error("offline")))).status).toBe("INCOMPLETE");
    expect((await run(fetcher(pack({ version: "1.19.0" })))).detail).toEqual(["@storybloq/storybloq@1.20.0 is not on the registry"]);
    expect((await run(fetcher(pack({ integrity: "sha512-x" })))).detail[0]).toMatch(/^FAIL registry integrity/);
    expect((await run(fetcher(pack({ latest: "1.20.0" })))).detail[0]).toMatch(/^FAIL dist-tags\.latest reads 1\.20\.0, not 1\.16\.0/);
    expect((await run(fetcher(pack(), Buffer.from("tampered")))).detail[0]).toBe("FAIL the fetched tarball's sha512 is not the candidate digest");
  });

  it("all checks right: the installed probes run on the registry tarball (no board-package run), and their verdict decides", async () => {
    const cache = tmp("cache");
    mkdirSync(join(cache, "x"));
    const r = await rowRegistry(scenario(), { fetcher: fetcher(pack()), name: "@storybloq/storybloq", version: "1.20.0", digest: D, report: okReport, latestBeforePromotion: "1.16.0", pkgDir: PKG, checkout: liveDeps(PKG, {}), cacheSource: cache, probe: probe as never });
    expect(r.status).toBe("PASS");
    expect(readFileSync(probed[1] as string).toString()).toBe("candidate");
    expect(probed[2]).toMatchObject({ boardPackage: false, version: "1.20.0" });
  });

  it("the live fetcher does not exist without explicit permission, and never reads outside the registry", async () => {
    expect(() => liveRegistryFetcher()).toThrow(/allowNetwork "registry"/);
    await expect(liveRegistryFetcher({ allowNetwork: "registry" }).tarball("https://example.invalid/x.tgz")).rejects.toThrow(/non-registry URL/);
  });

  it("L2: every request refuses redirects, and a response that came from elsewhere is refused (injected fetch; no network)", async () => {
    const seen: (RequestInit | undefined)[] = [];
    const redirecting = (async (_url: string, init?: RequestInit) => {
      seen.push(init);
      return { ok: true, status: 200, redirected: true, url: "https://elsewhere.example.invalid/x.tgz", arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) };
    }) as unknown as typeof fetch;
    const f = liveRegistryFetcher({ allowNetwork: "registry", fetchImpl: redirecting });
    await expect(f.tarball("https://registry.npmjs.org/@storybloq/storybloq/-/storybloq-1.20.0.tgz")).rejects.toThrow(/was redirected to https:\/\/elsewhere/);
    await expect(f.packument("@storybloq/storybloq")).rejects.toThrow(/was redirected/);
    expect(seen.map((i) => i?.redirect)).toEqual(["error", "error"]);
    const fine = (async () => ({ ok: true, status: 200, redirected: false, url: "https://registry.npmjs.org/@storybloq%2Fstorybloq", json: async () => ({ versions: {} }) })) as unknown as typeof fetch;
    await expect(liveRegistryFetcher({ allowNetwork: "registry", fetchImpl: fine }).packument("@storybloq/storybloq")).resolves.toEqual({ versions: {} });
  });
});
