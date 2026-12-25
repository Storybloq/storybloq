/**
 * The duplicate-name detector behind scripts/check-duplicate-test-names.mjs. These rows pin its judgement, its
 * environment and, on small packages of their own that hold a copy of the script, what it collects and how it ends.
 * They do not collect this whole package, which takes minutes.
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findDuplicateTestNames, listingProblems, main, sealedListEnv, type CollectedTest } from "../../scripts/check-duplicate-test-names.mjs";
import { runInGroup, type GroupRun, type GroupRunOptions } from "../../src/core/process-group.js";
import { E2ECliFixture } from "../helpers/e2e-cli.js";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const NAME = "check-duplicate-test-names";
const collected = (file: string, ...titles: string[]): CollectedTest => ({ file, titles, skipped: false });

/** Variables of a caller that change what git, npm, node or a client does; npm takes its own in any of these spellings. */
const HOSTILE = {
  CLAUDE_CONFIG_DIR: "/real/.claude", STORYBLOQ_PROJECT_ROOT: "/real/board", NODE_OPTIONS: "--no-deprecation", NODE_COMPILE_CACHE: "/real/compile-cache", XDG_RUNTIME_DIR: "/real/run",
  GIT_DIR: "/real/.git", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/real/hooks", GIT_CONFIG_SYSTEM: "/real/gitconfig",
  NPM_CONFIG_CACHE: "/real/.npm", npm_config_prefix: "/real/prefix", "npm_config_user-agent": "x", Npm_Config_Offline: "false",
};
/** Variables that the collection has too, there with values of its own. */
const REPLACED = { TMP: "/real/tmp", TEMP: "/real/tmp", GIT_CONFIG_GLOBAL: "/real/.gitconfig", XDG_CACHE_HOME: "/real/.cache", XDG_DATA_HOME: "/real/share", XDG_STATE_HOME: "/real/state", NO_UPDATE_NOTIFIER: "", NODE_V8_COVERAGE: "/real/coverage" };

describe("duplicate test names (check-duplicate-test-names)", () => {
  it("names each (file, full name) collected more than once, with its count, by file, then name; the same name in another file is not a duplicate", () => {
    const tests = [
      collected("test/b.test.ts", "other", "fails"),
      collected("test/b.test.ts", "other", "fails"),
      collected("test/a.test.ts", "block", "takes a good id"),
      collected("test/a.test.ts", "block", "takes a good id"),
      collected("test/a.test.ts", "block", "refuses a bad id"),
      collected("test/a.test.ts", "block", "refuses a bad id"),
      collected("test/a.test.ts", "block", "refuses a bad id"),
      collected("test/a.test.ts", "block", "refuses a bad label"),
      collected("test/b.test.ts", "block", "refuses a bad label"),
      collected("test/b.test.ts", "other", "passes"),
    ];
    expect(findDuplicateTestNames(tests)).toEqual([
      { file: "test/a.test.ts", name: "block refuses a bad id", count: 3 },
      { file: "test/a.test.ts", name: "block takes a good id", count: 2 },
      { file: "test/b.test.ts", name: "other fails", count: 2 },
    ]);
  });

  it("a listing whose full names are all distinct has no duplicate", () => {
    const tests = [
      collected("test/a.test.ts", "block", 'refuses a bad id: "Flip5"'),
      collected("test/a.test.ts", "block", 'refuses a bad id: "p35"'),
      collected("test/b.test.ts", "block", 'refuses a bad id: "Flip5"'),
    ];
    expect(findDuplicateTestNames(tests)).toEqual([]);
  });

  it("titles nested in another way are one name when the gate joins them to the same text", () => {
    const tests = [collected("test/a.test.ts", "a b"), collected("test/a.test.ts", "a", "b"), collected("test/a.test.ts", "a b", ""), collected("test/a.test.ts", "a > b")];
    expect(findDuplicateTestNames(tests)).toEqual([{ file: "test/a.test.ts", name: "a b", count: 3 }]);
  });

  it("the listing's environment is sealed: seven variables of the caller, every place below the temp root, npm offline and quiet, no coverage", () => {
    const own = { PATH: "/bin", LANG: "C", TERM: "dumb", TZ: "UTC", SHELL: "/bin/sh", USER: "u", LOGNAME: "u" };
    const env = sealedListEnv("/t", { ...own, HOME: "/real", USERPROFILE: "/real", TMPDIR: "/real/tmp", CODEX_HOME: "/real/.codex", STORYBLOQ_GLOBAL_DIR: "/real/global", XDG_CONFIG_HOME: "/real/.config", ...HOSTILE, ...REPLACED });
    expect(env).toEqual({
      ...own,
      HOME: "/t", USERPROFILE: "/t", TMPDIR: "/t/tmp", TMP: "/t/tmp", TEMP: "/t/tmp", CODEX_HOME: "/t/.codex", STORYBLOQ_GLOBAL_DIR: "/t/global",
      XDG_CONFIG_HOME: "/t/.config", XDG_CACHE_HOME: "/t/.cache", XDG_DATA_HOME: "/t/.local/share", XDG_STATE_HOME: "/t/.local/state",
      GIT_CONFIG_GLOBAL: "/t/.gitconfig", GIT_CONFIG_NOSYSTEM: "1",
      npm_config_cache: "/t/npm-cache", npm_config_userconfig: "/t/npmrc", npm_config_globalconfig: "/t/npmrc-global", npm_config_offline: "true", npm_config_update_notifier: "false",
      NO_UPDATE_NOTIFIER: "1", NODE_V8_COVERAGE: "", TEST: "true", VITEST: "true", NODE_ENV: "test",
    });
    expect(Object.keys(sealedListEnv("/t", {}))).not.toContain("PATH");
  });

  const A = "test/a.test.ts";
  const B = "test/b.test.ts";
  const [inA, inB] = [collected(A, "a"), collected(B, "b")];
  it.each<[string, string[], unknown, string[]]>([
    ["complete", [A, B], { files: [B, A], errors: [], tests: [inA, inB] }, []],
    ["no listing at all", [A], null, ["there is no listing, or it is malformed"]],
    ["no list of errors", [A], { files: [A], tests: [inA] }, ["there is no listing, or it is malformed"]],
    ["empty", [A, B], { files: [], errors: [], tests: [] }, [`not collected: ${A}`, `not collected: ${B}`]],
    ["empty, and nothing to expect", [], { files: [], errors: [], tests: [] }, ["the package has no test file"]],
    ["partial", [A, B], { files: [A], errors: [], tests: [inA] }, [`not collected: ${B}`]],
    ["a file more", [A], { files: [A, B], errors: [], tests: [inA] }, [`collected, but not expected: ${B}`, `no test in ${B}`]],
    ["a file twice", [A], { files: [A, A], errors: [], tests: [inA, inA] }, [`collected 2 times: ${A}`]],
    ["a file without a test", [A, B], { files: [A, B], errors: [], tests: [inA] }, [`no test in ${B}`]],
    ["an error beside complete lists", [A], { files: [A], errors: ["Error: x"], tests: [inA] }, ["Error: x"]],
    ["a test of another file", [A], { files: [A], errors: [], tests: [inA, inB] }, [`malformed entry: ${JSON.stringify(inB)}`]],
    ["a test without a name", [A], { files: [A], errors: [], tests: [inA, collected(A, "")] }, [`malformed entry: ${JSON.stringify(collected(A, ""))}`]],
    ["a title that is no text", [A], { files: [A], errors: [], tests: [inA, { ...inA, titles: [1] }] }, [`malformed entry: ${JSON.stringify({ ...inA, titles: [1] })}`]],
    ["titles that are no list", [A], { files: [A], errors: [], tests: [inA, { ...inA, titles: "a" }] }, [`malformed entry: ${JSON.stringify({ ...inA, titles: "a" })}`]],
    ["no word on skipped", [A], { files: [A], errors: [], tests: [inA, { file: A, titles: ["b"] }] }, [`malformed entry: ${JSON.stringify({ file: A, titles: ["b"] })}`]],
    ["an entry that is null", [A], { files: [A], errors: [], tests: [inA, null] }, ["malformed entry: null"]],
  ])("a listing gives a verdict only when it is whole: %s", (_what, expected, listing, reasons) => expect(listingProblems(expected, listing)).toEqual(reasons));

  it.each(["VITEST", "VITEST_WORKER_ID"])("refuses to list from inside a vitest process (exit 2), so it never runs beside the suite: without %s too", (name) => {
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.stubEnv(name, undefined);
    try {
      // Not a test file: a script that no longer refused would end here too, and not list the suite inside the suite.
      expect([main(["none"]), write.mock.calls]).toEqual([2, [[expect.stringMatching(/^check-duplicate-test-names: refused: /)]]]);
    } finally {
      vi.unstubAllEnvs();
      write.mockRestore();
    }
  });
});

describe("check-duplicate-test-names on a small package", () => {
  let e2e: E2ECliFixture;
  /** This row's fixture, none when it could not be made, and what was started in it. It is removed when all of that has ended and was seen gone, also after a row that failed early. */
  let made: E2ECliFixture | undefined;
  let runs: Promise<GroupRun>[];
  beforeEach(async () => {
    [made, runs] = [undefined, []];
    e2e = made = await E2ECliFixture.create();
  });
  afterEach(async () => {
    const [mine, ended] = [made, await Promise.allSettled(runs)];
    if (ended.every((r) => r.status === "fulfilled" && r.value.cleanup === "confirmed")) await mine?.cleanup();
  }, 60_000);

  interface Ended { readonly status: number | null; readonly stdout: string; readonly stderr: string }

  /** The script's own lines on stderr, without their prefix, sorted. */
  const said = (r: Ended): string[] => r.stderr.split("\n").filter((line) => line.startsWith(`${NAME}: `)).map((line) => line.slice(NAME.length + 2)).sort();

  /** A package with these files below test/ and a copy of the script; `run` starts one node program in it. */
  function pkg(files: Record<string, string>, config: object = {}, name = "pkg") {
    const [root, tmp] = [join(e2e.root, name), join(e2e.root, `${name}-tmp`)];
    const test = { include: ["test/**/*.test.ts"], exclude: ["**/node_modules/**", "test/fixtures/**"], ...config };
    const all = { "package.json": '{ "type": "module" }', "vitest.config.js": `export default ${JSON.stringify({ test })};`, ...Object.fromEntries(Object.entries(files).map(([f, text]) => [`test/${f}`, `import { describe, it } from "vitest";\n${text}`])) };
    for (const [f, text] of Object.entries(all)) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), text);
    }
    for (const dir of [tmp, join(root, "scripts"), join(root, "node_modules")]) mkdirSync(dir);
    const script = join(root, "scripts", `${NAME}.mjs`);
    copyFileSync(join(PKG, "scripts", `${NAME}.mjs`), script);
    symlinkSync(join(PKG, "node_modules", "vitest"), join(root, "node_modules", "vitest"));
    /** In a POSIX process group of its own: at the deadline, or when the program ends, all that is left of the group is stopped and waited for. On Windows only the program itself is stopped, at the deadline. */
    const run = async (program: string, args: string[], extra: Record<string, string> = {}, cwd = root): Promise<Ended> => {
      const [out, err]: [Buffer[], Buffer[]] = [[], []];
      const options: GroupRunOptions = {
        command: process.execPath, args: [program, ...args], cwd, env: e2e.minimalEnv({ PATH: process.env.PATH!, ...extra, TMPDIR: tmp }), timeoutMs: 45_000,
        onStdout: (c) => { out.push(c); }, onStderr: (c) => { err.push(c); },
      };
      const kept = `a process of this run could still be in ${e2e.root}`;
      const started = runInGroup(options);
      runs.push(started);
      const r = await started.catch((cause: unknown) => { throw new Error(kept, { cause }); });
      if (r.cleanup !== "confirmed") throw new Error(`${kept}: ${r.cleanupDetail}`);
      return { status: r.timedOut ? null : r.exitCode, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() };
    };
    return { root, tmp, script, run, check: (args: string[] = []) => run(script, args) };
  }

  /** Node's option that replaces one function of a core module before the script loads, in the script's own process only. */
  const replacing = (module: string, name: string, body: string): string =>
    `--import=data:text/javascript,${encodeURIComponent(`import m from "node:${module}"; import { syncBuiltinESMExports } from "node:module"; m.${name} = () => { ${body} }; syncBuiltinESMExports();`)}`;

  const NAMES = `
it("at the top", () => {});
describe("outer", () => {
  describe("inner", () => { it("deep", () => {}); });
  it.skip("left out", () => {});
  it.todo("to do");
  it.each([1, 2])("case %i", () => {});
  it("", () => {});
});
describe.skip("all of it", () => { it("inside", () => {}); });
`;

  it("collects every test, the skipped ones too, under the names that Vitest's JSON reporter writes", async () => {
    const other = 'throw new Error("not a test file of the package");';
    const p = pkg({ "a.test.ts": NAMES, "deep/b.test.ts": 'it("at the top", () => {});', "deep/helper.ts": other, "fixtures/c.test.ts": other, "node_modules/d.test.ts": other }, {}, "test/pkg");
    const [inventory, report] = [join(e2e.root, "inventory.json"), join(e2e.root, "report.json")];
    const [checked, ran] = await Promise.all([p.check(["--inventory", inventory]), p.run(join(p.root, "node_modules", "vitest", "vitest.mjs"), ["run", "--reporter=json", `--outputFile=${report}`])]);
    expect(checked, checked.stderr).toMatchObject({ status: 0, stdout: `${NAME}: 2 files, 9 tests, 0 duplicated names\n` });
    expect(ran.status, ran.stderr).toBe(0);
    const { files, tests } = JSON.parse(readFileSync(inventory, "utf-8")) as { files: string[]; tests: CollectedTest[] };
    expect([...files].sort()).toEqual(["test/a.test.ts", "test/deep/b.test.ts"]);
    expect(tests).toContainEqual({ file: "test/a.test.ts", titles: ["outer", "inner", "deep"], skipped: false });
    const { testResults } = JSON.parse(readFileSync(report, "utf-8")) as { testResults: { name: string; assertionResults: { fullName: string; status: string }[] }[] };
    const reported = testResults.flatMap((f) => f.assertionResults.map((t) => `${relative(realpathSync(p.root), f.name)}: ${t.fullName}, ${t.status === "passed" ? "ran" : "skipped"}`));
    // The empty title: the reporter leaves it out of the name, and so does the script.
    expect(tests.map((t) => `${t.file}: ${t.titles.filter((title) => title !== "").join(" ")}, ${t.skipped ? "skipped" : "ran"}`).sort()).toEqual(reported.sort());
    expect(readdirSync(p.tmp)).toEqual([]);
  }, 60_000);

  it("names each duplicate on one line, a skipped test's too, whatever the nesting; it collects the files asked for and no other", async () => {
    const p = pkg({
      "a.test.ts": 'it("a b", () => {});\ndescribe("a", () => { it.skip("b", () => {}); });\nfor (const _ of [1, 2, 3]) it("two\\nlines", () => {});',
      // 1.5 MB of names, more than a child may write by default.
      "b.test.ts": 'it("a b", () => {});\nfor (let i = 0; i < 300; i += 1) it(`${i} ${"long ".repeat(1000)}`, () => {});', "deep/test/b.test.ts": 'throw new Error("not asked for");',
    });
    const inventory = join(e2e.root, "inventory.json");
    const [both, one] = await Promise.all([p.check(["--inventory", inventory, "test/a.test.ts", "test/b.test.ts"]), p.check(["test/b.test.ts"])]);
    expect(both, both.stderr).toMatchObject({ status: 1, stdout: `DUPLICATE 2 test/a.test.ts > a b\nDUPLICATE 3 test/a.test.ts > two\\nlines\n${NAME}: 2 files, 306 tests, 2 duplicated names\n` });
    expect((JSON.parse(readFileSync(inventory, "utf-8")) as { tests: CollectedTest[] }).tests).toHaveLength(306);
    expect(one, one.stderr).toMatchObject({ status: 0, stdout: `${NAME}: 1 files, 301 tests, 0 duplicated names\n` });
  }, 60_000);

  it("gives no verdict when a module fails, a file is left out or empty, or the inventory is there already", async () => {
    const files = {
      "a.test.ts": 'it("a", () => {});\nit("a", () => {});', "empty.test.ts": "", "left-out.test.ts": 'it("a", () => {});', "rejects.test.ts": 'it("a", () => {});\nvoid Promise.reject(new Error("nobody waits"));',
      "suite.test.ts": 'it("a", () => {});\ndescribe("s", () => { throw new Error("in a describe"); });', "throws.test.ts": 'throw new Error("at the top\\nsecond line");',
    };
    const p = pkg(files, { exclude: ["test/left-out.test.ts"] });
    const [inventory, there] = [join(e2e.root, "inventory.json"), join(p.root, "test", "a.test.ts")];
    const before = readFileSync(there, "utf-8");
    const results = await Promise.all([
      p.check(["--inventory", inventory]), p.check(["test/rejects.test.ts"]), p.check(["--inventory", there, "test/a.test.ts"]), p.check(["test/a.test.ts", "a.test.ts", "--inventory", "two\nlines"]), p.check(["--inventory"]),
    ]);
    expect(results.map((r) => [r.status, r.stdout])).toEqual(results.map(() => [2, ""]));
    const [all, rejects, unwritten, unknown, unnamed] = results.map(said);
    expect(all, results[0]!.stderr).toEqual([
      "Error: nobody waits", "no test in test/empty.test.ts", "no test in test/suite.test.ts", "no test in test/throws.test.ts", "not collected: test/left-out.test.ts",
      "test/suite.test.ts: Error: in a describe", "test/throws.test.ts: Error: at the top", "the collection ended with exit 1",
    ]);
    // A complete listing of a process that ended well: the rejection is all there is.
    expect(rejects).toEqual(["Error: nobody waits"]);
    expect(unwritten).toEqual([expect.stringMatching(/^Error: EEXIST: /)]);
    expect(readFileSync(there, "utf-8")).toBe(before);
    expect(unknown).toEqual(["--inventory", "a.test.ts", "two\\nlines"].map((arg) => `not a test file of this package: ${arg}`));
    expect(unnamed).toEqual(["not a test file of this package: --inventory"]);
    expect([existsSync(inventory), readdirSync(p.tmp)]).toEqual([false, []]);
  }, 60_000);

  it("gives no verdict when Vitest fails a test while it collects it, and the reason has the test's full name", async () => {
    const p = pkg({ "only.test.ts": 'it("a", () => {});\ndescribe("outer", () => { it.only("inner", () => {}); it.only("", () => {}); });' }, { allowOnly: false });
    const r = await p.check();
    const reason = (name: string) => expect.stringMatching(new RegExp(`^test/only\\.test\\.ts > ${name}: Error: .*\\.only`));
    expect([r.status, r.stdout, said(r)]).toEqual([2, "", [reason("outer inner"), reason("outer"), "the collection ended with exit 1"]]);
  }, 60_000);

  it("gives no verdict when the collection cannot be started, cannot load its configuration, is killed, or fails after its listing", async () => {
    const [unstarted, unconfigured, killed, after] = ["unstarted", "unconfigured", "killed", "after"].map((name) => pkg({ "a.test.ts": 'it("a", () => {});' }, { globalSetup: ["./global.mjs"] }, name));
    writeFileSync(join(unconfigured!.root, "vitest.config.js"), 'throw new Error("in the configuration");');
    writeFileSync(join(killed!.root, "global.mjs"), 'process.kill(process.pid, "SIGKILL");');
    writeFileSync(join(after!.root, "global.mjs"), 'export default () => () => { throw null; };');
    const results = await Promise.all([unstarted!.run(replacing("child_process", "spawnSync", 'return { error: new Error("no process left") };'), [unstarted!.script]), unconfigured!.check(), killed!.check(), after!.check()]);
    const none = "there is no listing, or it is malformed";
    expect(results.map((r) => [r.status, r.stdout, said(r)])).toEqual([
      [2, "", ["the collection ended with no process left", none]],
      [2, "", ["Error: in the configuration", "the collection ended with exit 2", none]],
      [2, "", ["the collection ended with SIGKILL", none]],
      [2, "", ["Error: null", "the collection ended with exit 2"]],
    ]);
    expect([unstarted, unconfigured, killed, after].flatMap((p) => readdirSync(p!.tmp))).toEqual([]);
  }, 60_000);

  it("keeps its verdict when the temp directory cannot be removed, and names the directory", async () => {
    const p = pkg({ "a.test.ts": 'it("a", () => {});' });
    const r = await p.run(replacing("fs", "rmSync", 'throw new Error("in use");'), [p.script]);
    expect(r, r.stderr).toMatchObject({ status: 0, stdout: `${NAME}: 1 files, 1 tests, 0 duplicated names\n` });
    expect(said(r)).toEqual(readdirSync(p.tmp).map((left) => `the temp directory ${join(p.tmp, left)} was left in place: Error: in use`));
    expect(readdirSync(p.tmp)).toHaveLength(1);
  }, 60_000);

  it("refuses --collect from anyone but itself, before it loads Vitest", async () => {
    const p = pkg({});
    // Whoever looks for Vitest here ends with another reason.
    unlinkSync(join(p.root, "node_modules", "vitest"));
    const start = 'const [script, options] = process.argv.slice(1); const r = require("node:child_process").spawnSync(process.execPath, [script, "--collect"], JSON.parse(options)); process.stdout.write(r.output[3] ?? ""); process.exitCode = r.status;';
    const from = (third: "pipe" | "ignore", env?: NodeJS.ProcessEnv) => p.run("-e", [start, p.script, JSON.stringify({ stdio: ["ignore", 1, 2, third], env })]);
    const PATH = process.env.PATH!;
    const results = await Promise.all([p.check(["--collect"]), p.check(["--collect", "test/a.test.ts"]), from("pipe"), from("pipe", { PATH, TMPDIR: p.tmp }), from("ignore", sealedListEnv(p.tmp, { PATH }))]);
    expect(results).toEqual(results.map(() => ({ status: 2, stdout: "", stderr: `${NAME}: refused: --collect is for the process that this script starts itself\n` })));
  }, 60_000);

  it("a caller's coverage directory gets nothing of the collection, and one of this suite's own run nothing of what a row starts", async () => {
    const p = pkg({ "a.test.ts": 'it("a", () => {});' });
    const [callers, suites] = [join(e2e.root, "coverage"), join(e2e.root, "suite-coverage")];
    vi.stubEnv("NODE_V8_COVERAGE", suites);
    try {
      const [checked, plain] = await Promise.all([p.run(p.script, [], { NODE_V8_COVERAGE: callers }), p.check()]);
      expect([checked.status, plain.status], checked.stderr + plain.stderr).toEqual([0, 0]);
    } finally {
      vi.unstubAllEnvs();
    }
    // One file for each process: the one that the caller started writes its own, as every node program does.
    const loaded = readdirSync(callers).map((f) => (JSON.parse(readFileSync(join(callers, f), "utf-8")) as { result: { url: string }[] }).result.map((s) => s.url));
    expect(loaded).toEqual([expect.arrayContaining([pathToFileURL(realpathSync(p.script)).href])]);
    expect(existsSync(suites)).toBe(false);
  }, 60_000);

  it("the modules see the package, the sealed environment and nothing of the caller's, and what they print is on stderr; no test runs", async () => {
    const seen = `
import { homedir, tmpdir } from "node:os";
const inHome = (path) => path.startsWith(homedir() + "/");
it(JSON.stringify(${JSON.stringify(Object.keys(HOSTILE))}.filter((name) => name in process.env)), () => {});
it(JSON.stringify([tmpdir(), ...${JSON.stringify(Object.keys(REPLACED).filter((name) => !["NO_UPDATE_NOTIFIER", "NODE_V8_COVERAGE"].includes(name)))}.map((name) => process.env[name])].map(inHome)), () => {});
it(JSON.stringify([process.env.NO_UPDATE_NOTIFIER, process.env.NODE_V8_COVERAGE]), () => {});
it(homedir(), () => {});
it(process.cwd(), () => { console.log("printed by a test"); });
console.log("printed while loading");
process.stderr.write("written while loading\\n");
`;
    const p = pkg({ "seen.test.ts": seen }, { globalSetup: ["./global.mjs"] });
    writeFileSync(join(p.root, "global.mjs"), 'export default (project) => console.log(`at most ${project.vitest.config.maxWorkers} workers`);');
    // Loaded before Vitest makes a directory of its own there; and what is left there goes with the rest.
    appendFileSync(join(p.root, "vitest.config.js"), '\nimport { mkdtempSync } from "node:fs";\nimport { tmpdir } from "node:os";\nmkdtempSync(tmpdir() + "/left-");');
    const inventory = join(e2e.root, "inventory.json");
    const link = join(e2e.root, "link.mjs");
    symlinkSync(p.script, link);
    // Started through a link and from another directory. The paths of the caller are in the fixture: node itself may write to one of them.
    const caller = Object.fromEntries(Object.entries({ ...HOSTILE, ...REPLACED }).map(([name, value]) => [name, value.replace("/real", join(e2e.root, "real"))]));
    const r = await p.run(link, ["--inventory", inventory], caller, e2e.root);
    expect(r, r.stderr).toMatchObject({ status: 0, stdout: `${NAME}: 1 files, 5 tests, 0 duplicated names\n` });
    const [inherited, below, off, home, cwd] = (JSON.parse(readFileSync(inventory, "utf-8")) as { tests: CollectedTest[] }).tests.map((t) => t.titles[0]!);
    expect([inherited, below, off]).toEqual(["[]", JSON.stringify(Array(7).fill(true)), '["1",""]']);
    expect([dirname(home!), cwd]).toEqual([p.tmp, realpathSync(p.root)]);
    expect(readdirSync(p.tmp)).toEqual([]);
    const printed = ["at most 4 workers", "printed while loading", "written while loading", "printed by a test"];
    expect(printed.filter((text) => r.stderr.includes(text)), r.stderr).toEqual(printed.slice(0, 3));
  }, 60_000);
});
