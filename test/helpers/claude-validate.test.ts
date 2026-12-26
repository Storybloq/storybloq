/**
 * ISS-1408: the validate helper runs one named claude (STORYBLOQ_TEST_CLAUDE,
 * else the one beside node), never whichever PATH finds first, refuses a
 * client that is misconfigured or older than the proven version, and on
 * failure names the claude that ran, its version and what validate printed.
 * Shim scripts stand in for the real client, so no real client runs here.
 * A shim is trusted because the node path passed beside it says so: a client
 * may only be where this suite already runs code from, and where nobody else
 * can put another file in its place.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CLIENT_API_VERSION } from "../../plugins/storybloq/hooks/client-api.js";
import { runInGroup, type GroupRun, type GroupRunOptions } from "../../src/core/process-group.js";
import { CLAUDE_PATH_ENV, MIN_CLAUDE_VERSION, claudeValidate, locateClaude, resolveClaude } from "./claude-validate.js";
import { E2ECliFixture, PROTECTED_ENV_VARS } from "./e2e-cli.js";

const PKG_ROOT = resolve(fileURLToPath(import.meta.url), "../../..");
const HELPER = join(PKG_ROOT, "test", "helpers", "claude-validate.ts");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "claude-shim-")));
  dirs.push(dir);
  return dir;
}

/** A claude shim in a fresh dir; every run touches `marker` so a test can tell whether it ran at all. */
function shim(versionLine: string, validateExit = 0, mode = 0o755, dir = tempDir()): { dir: string; path: string; marker: string; node: string } {
  const path = join(dir, "claude");
  const marker = join(dir, "ran");
  writeFileSync(
    path,
    `#!/bin/sh\ntouch "${marker}"\nif [ "$1" = "--version" ]; then echo "${versionLine}"; exit 0; fi\necho "SHIM-STDOUT-LINE ${dir}"\necho "SHIM-STDERR-LINE" >&2\nexit ${validateExit}\n`,
    { mode },
  );
  return { dir, path, marker, node: join(dir, "node") };
}

const CURRENT = `${MIN_CLAUDE_VERSION} (Claude Code)`;

/** An env naming `claude` (or leaving the variable unset), with `pathFirst` ahead of the usual PATH. */
function envWith(claude: string | undefined, pathFirst?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[CLAUDE_PATH_ENV];
  if (claude !== undefined) env[CLAUDE_PATH_ENV] = claude;
  if (pathFirst !== undefined) env.PATH = `${pathFirst}:${process.env.PATH ?? ""}`;
  return env;
}

function thrown(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    return (err as Error).message;
  }
  return "";
}

describe("claudeValidate (ISS-1408)", () => {
  it("returns validate's stdout when it passes", () => {
    const named = shim(CURRENT);
    expect(claudeValidate("/nowhere", envWith(named.path), named.node)).toBe(`SHIM-STDOUT-LINE ${named.dir}\n`);
  });

  // ISS-1543: a whole run under STORYBLOQ_CLIENT_API_PIN_STRICT=1 has one client. It is this one: the pin row refuses every other.
  it("takes the client that the sidebar pin names", () => {
    const named = shim(`${CLIENT_API_VERSION} (Claude Code)`);
    expect(claudeValidate("/nowhere", envWith(named.path), named.node)).toBe(`SHIM-STDOUT-LINE ${named.dir}\n`);
  });

  it("on failure names the resolved claude, its version, the exit and both streams", () => {
    const named = shim(CURRENT, 1);
    const message = thrown(() => claudeValidate("/nowhere", envWith(named.path), named.node));
    expect(message).toContain("claude plugin validate /nowhere failed (exit 1)");
    expect(message).toContain(`claude: ${named.path}`);
    expect(message).toContain(`version: ${CURRENT}`);
    expect(message).toContain(`stdout:\nSHIM-STDOUT-LINE ${named.dir}`);
    expect(message).toContain("stderr:\nSHIM-STDERR-LINE");
  });

  it("runs the named claude even when another claude is first on PATH", () => {
    const named = shim(CURRENT);
    const onPath = shim(CURRENT);
    expect(claudeValidate("/nowhere", envWith(named.path, onPath.dir), named.node)).toBe(`SHIM-STDOUT-LINE ${named.dir}\n`);
    expect(existsSync(onPath.marker)).toBe(false);
  });

  it("with the variable unset, runs the claude beside node, not the one first on PATH", () => {
    const beside = shim(CURRENT);
    const onPath = shim(CURRENT);
    const nodePath = beside.node;
    expect(resolveClaude(envWith(undefined, onPath.dir), nodePath)).toEqual({ found: true, path: beside.path, version: CURRENT });
    expect(claudeValidate("/nowhere", envWith(undefined, onPath.dir), nodePath)).toBe(`SHIM-STDOUT-LINE ${beside.dir}\n`);
    expect(existsSync(onPath.marker)).toBe(false);
  });

  it("with the variable unset and no claude beside node, reports not found and never runs the one on PATH", () => {
    const onPath = shim(CURRENT);
    const nodeDir = tempDir();
    const env = envWith(undefined, onPath.dir);
    const result = resolveClaude(env, join(nodeDir, "node"));
    expect(result.found).toBe(false);
    const reason = result.found ? "" : result.reason;
    expect(reason).toContain(CLAUDE_PATH_ENV);
    expect(reason).toContain(join(nodeDir, "claude"));
    expect(reason).toContain("PATH is not searched");
    expect(thrown(() => claudeValidate("/nowhere", env, join(nodeDir, "node")))).toBe(reason);
    expect(existsSync(onPath.marker)).toBe(false);
  });

  it("refuses a variable that is relative, missing or not executable, without falling back", () => {
    const onPath = shim(CURRENT);
    const beside = shim(CURRENT);
    const nodePath = beside.node;
    const notExecutable = shim(CURRENT, 0, 0o644);
    expect(thrown(() => resolveClaude(envWith("claude", onPath.dir), nodePath))).toMatch(/must be an absolute path/);
    expect(thrown(() => resolveClaude(envWith(join(tempDir(), "claude"), onPath.dir), nodePath))).toMatch(/is not an executable file/);
    expect(thrown(() => resolveClaude(envWith(notExecutable.path, onPath.dir), notExecutable.node))).toMatch(/is not an executable file/);
    expect(existsSync(onPath.marker)).toBe(false);
    expect(existsSync(beside.marker)).toBe(false);
  });

  it("refuses a client that does not identify as Claude Code or is older than the proven version", () => {
    for (const line of ["9.9.9 (Shim Code)", "2.1.303", "Claude Code 2.1.303", "2.1.302 (Claude Code)", "2.0.999 (Claude Code)", "1.99.999 (Claude Code)"]) {
      const named = shim(line);
      expect(thrown(() => claudeValidate("/nowhere", envWith(named.path), named.node)), line).toMatch(/did not identify Claude Code|older than the 2\.1\.303/);
    }
  });

  it("accepts the proven version and anything newer, compared as numbers", () => {
    for (const line of [CURRENT, "2.1.1000 (Claude Code)", "2.10.0 (Claude Code)", "10.0.0 (Claude Code)"]) {
      const named = shim(line);
      expect(resolveClaude(envWith(named.path), named.node), line).toEqual({ found: true, path: named.path, version: line });
    }
  });
});

describe("where the client may be", () => {
  it("refuses a named client outside the installations the suite runs code from, and starts nothing", () => {
    const outside = shim(CURRENT);
    const notExecutable = shim(CURRENT, 0, 0o644);
    const node = tempDir();
    // This one only shares the beginning of its name with node's directory.
    mkdirSync(`${node}-other`);
    dirs.push(`${node}-other`);
    const beginning = shim(CURRENT, 0, 0o755, `${node}-other`);
    for (const { path, marker } of [outside, notExecutable, beginning]) {
      const message = thrown(() => locateClaude(envWith(path), join(node, "node")));
      expect(message).toContain(`${CLAUDE_PATH_ENV}=${path} leads to ${path}, outside`);
      expect(message).toContain(node);
      expect(existsSync(marker)).toBe(false);
    }
  });

  it("judges the file a link leads to, for the named client and for the one beside node", () => {
    const outside = shim(CURRENT);
    const inside = shim(CURRENT);
    const node = tempDir();
    symlinkSync(outside.path, join(node, "claude"));
    for (const env of [envWith(join(node, "claude")), envWith(undefined)]) {
      expect(thrown(() => locateClaude(env, join(node, "node")))).toContain(`leads to ${outside.path}, outside`);
    }
    const link = join(tempDir(), "claude");
    symlinkSync(inside.path, link);
    expect(locateClaude(envWith(link), inside.node)).toEqual({ found: true, path: inside.path });
    expect([outside.marker, inside.marker].filter((marker) => existsSync(marker))).toEqual([]);
  });

  it("takes the packages npm installed for that node, and this package's own", async () => {
    const prefix = tempDir();
    const pkg = join(prefix, "lib", "node_modules", "@anthropic-ai", "claude-code");
    mkdirSync(pkg, { recursive: true, mode: 0o755 });
    mkdirSync(join(prefix, "bin"));
    const client = shim(CURRENT, 0, 0o755, pkg);
    symlinkSync(client.path, join(prefix, "bin", "claude"));
    expect(locateClaude(envWith(undefined), join(prefix, "bin", "node"))).toEqual({ found: true, path: client.path });
    // The helper finds "this package" from where it lies itself, so a copy of it in a package made here takes that one's
    // node_modules. An install with a umask of 002 leaves directories of the real node_modules open to the group, at any
    // place on the way to a command; this one is open only where the row opens it.
    const own = tempDir();
    const copy = join(own, relative(PKG_ROOT, HELPER));
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(HELPER, copy);
    const modules = join(own, "node_modules");
    mkdirSync(join(modules, "client", "bin"), { recursive: true, mode: 0o755 });
    const ours = shim(CURRENT, 0, 0o755, join(modules, "client", "bin"));
    mkdirSync(join(modules, ".bin"), { mode: 0o755 });
    const link = join(modules, ".bin", "claude");
    symlinkSync(ours.path, link);
    const helper = (await import(copy)) as typeof import("./claude-validate.js");
    const located = () => helper.locateClaude(envWith(link), join(prefix, "bin", "node"));
    expect(located()).toEqual({ found: true, path: ours.path });
    // Open to the group at its top, and not where the client is.
    chmodSync(modules, 0o775);
    expect(thrown(located)).toContain(`leads to ${ours.path}, but ${modules} is writable by other users (mode 775)`);
    expect(existsSync(ours.marker)).toBe(false);
  });

  it("takes the client beside node when node's directory is given through a link", () => {
    const named = shim(CURRENT);
    const link = join(tempDir(), "bin");
    symlinkSync(named.dir, link);
    expect(locateClaude(envWith(undefined), join(link, "node"))).toEqual({ found: true, path: named.path });
  });

  it.each<[string, string, number]>([
    ["node's directory", "", 0o777],
    ["a directory below it", "a", 0o777],
    ["the client's directory", "a/b", 0o777],
    ["the client", "a/b/claude", 0o777],
    ["a directory below it, by its group only,", "a", 0o775],
    ["the client, by all but its group,", "a/b/claude", 0o757],
  ])("refuses a client when others can write to %s and starts nothing", (_what, part, mode) => {
    const node = tempDir();
    mkdirSync(join(node, "a", "b"), { recursive: true, mode: 0o755 });
    const client = shim(CURRENT, 0, 0o755, join(node, "a", "b"));
    chmodSync(join(node, part), mode);
    expect(thrown(() => claudeValidate("/nowhere", envWith(client.path), join(node, "node")))).toBe(
      `${CLAUDE_PATH_ENV}=${client.path} leads to ${client.path}, but ${join(node, part)} is writable by other users (mode ${mode.toString(8)})`,
    );
    expect(existsSync(client.marker)).toBe(false);
  });

  // For root, everything it made is its own and root's at once.
  it.skipIf(process.getuid?.() === 0)("refuses a client that belongs to another user; root's is taken", () => {
    const named = shim(CURRENT);
    const uid = process.getuid!();
    const spy = vi.spyOn(process, "getuid" as never).mockReturnValue((uid + 1) as never);
    onTestFinished(() => spy.mockRestore());
    expect(thrown(() => claudeValidate("/nowhere", envWith(named.path), named.node))).toBe(
      `${CLAUDE_PATH_ENV}=${named.path} leads to ${named.path}, but ${named.dir} belongs to another user (uid ${uid})`,
    );
    expect(existsSync(named.marker)).toBe(false);
    expect(locateClaude(envWith("/bin/sh"), "/bin/node")).toEqual({ found: true, path: realpathSync("/bin/sh") });
  });
});

describe("the sidebar contract's rows, in a child run beside a stand-in client", () => {
  const newer = CLIENT_API_VERSION.replace(/\d+$/, (patch) => String(Number(patch) + 1));
  /** Where a run, and the client in it, have to be told to keep their files. */
  const HOMES = [...PROTECTED_ENV_VARS, "CLAUDE_CONFIG_DIR", "TMPDIR"];
  /** Set in this process while the runs are started, and for none of them. */
  const PLANTED: Record<string, string> = { NODE_OPTIONS: "--no-warnings", NODE_COMPILE_CACHE: "", NODE_V8_COVERAGE: "", STORYBLOQ_TEST_PLANTED: "planted" };

  interface SidebarRun {
    readonly root: string;
    readonly ended: Pick<GroupRun, "exitCode" | "signal" | "timedOut">;
    /** The rows that did not pass, with what they said. */
    readonly rows: { title: string; message: string }[];
    readonly ran: number;
    /** The environment of the run, and that of the client when it was asked for its version and when it validated; null when it was not started for that. */
    readonly seen: { run: Record<string, string>; version: Record<string, string> | null; validate: Record<string, string> | null };
    readonly otherNodeRan: boolean;
  }

  /** The directory that NODE_COMPILE_CACHE and NODE_V8_COVERAGE name in PLANTED. It goes in afterAll, when every run has ended and was seen gone; it is no tempDir(), because no afterEach runs when beforeAll fails. */
  let planted = "";
  /** The fixture of each run, and the run once it was started. A fixture is removed when its run has ended and was seen gone. */
  const made: { readonly e2e: E2ECliFixture; group?: Promise<GroupRun> }[] = [];
  let [pinned, ahead, none]: SidebarRun[] = [];

  /** The rows under STORYBLOQ_CLIENT_API_PIN_STRICT=1, with a client of this version; `version` null is no client at all. */
  async function sidebarRun(version: string | null): Promise<SidebarRun> {
    const child: (typeof made)[number] = { e2e: await E2ECliFixture.create() };
    made.push(child);
    const at = (...names: string[]): string => join(child.e2e.root, ...names);
    for (const dir of ["bin", "first", "run-tmp", "run-claude"]) mkdirSync(at(dir), { mode: 0o755 });
    symlinkSync(process.execPath, at("bin", "node"));
    // The node that "env node" finds first on the PATH of the run.
    writeFileSync(at("first", "node"), `#!/bin/sh\ntouch "${at("other-node-ran")}"\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    if (version !== null) {
      const shape = join(PKG_ROOT, "test", "fixtures", "sidebar-validate", "pinned-shape.txt");
      writeFileSync(
        at("bin", "claude"),
        `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(at("client-env."))} + process.argv[2] + ".json", JSON.stringify(process.env));
console.log(process.argv[2] === "--version" ? ${JSON.stringify(`${version} (Claude Code)`)} : readFileSync(${JSON.stringify(shape)}, "utf8") + "\\nValidation passed");
`,
        { mode: 0o755 },
      );
    }
    writeFileSync(at("setup.mjs"), `import { writeFileSync } from "node:fs";\nprocess.execPath = ${JSON.stringify(at("bin", "node"))};\nwriteFileSync(${JSON.stringify(at("run-env.json"))}, JSON.stringify(process.env));\n`);
    const test = { root: PKG_ROOT, include: ["test/plugin/sidebar-validate.test.ts"], setupFiles: [at("setup.mjs")] };
    writeFileSync(at("vitest.config.mjs"), `export default ${JSON.stringify({ cacheDir: at("cache"), test })};\n`);
    const said: Buffer[] = [];
    // In a POSIX process group of its own: at the deadline, or when vitest ends, all that is left of the group is stopped and waited for. On Windows only vitest itself is stopped, at the deadline.
    const options: GroupRunOptions = {
      command: process.execPath,
      args: [join(PKG_ROOT, "node_modules", "vitest", "vitest.mjs"), "run", "--maxWorkers=1", "--config", at("vitest.config.mjs"), "--reporter=json", `--outputFile=${at("report.json")}`],
      cwd: PKG_ROOT,
      env: child.e2e.minimalEnv({ PATH: [at("first"), "/usr/bin", "/bin"].join(delimiter), TMPDIR: at("run-tmp"), CLAUDE_CONFIG_DIR: at("run-claude"), STORYBLOQ_CLIENT_API_PIN_STRICT: "1" }),
      timeoutMs: 45_000,
      onData: (chunk) => { said.push(chunk); },
    };
    const kept = `a process of this run could still be in ${child.e2e.root}`;
    child.group = runInGroup(options);
    const { exitCode, signal, timedOut, cleanup, cleanupDetail } = await child.group.catch((cause: unknown) => { throw new Error(kept, { cause }); });
    if (cleanup !== "confirmed") throw new Error(`${kept}: ${cleanupDetail}`);
    if (!existsSync(at("report.json"))) throw new Error(`the child run wrote no report (exit ${exitCode}, signal ${signal}): ${Buffer.concat(said).toString()}`);
    const read = (name: string) => JSON.parse(readFileSync(at(name), "utf-8"));
    const { testResults } = read("report.json") as { testResults: { message: string; status: string; assertionResults: { title: string; status: string; failureMessages: string[] }[] }[] };
    const rows = testResults.flatMap((file) => [
      ...(file.assertionResults.every((row) => row.status !== "failed") && file.status === "failed" ? [{ title: "(the file)", message: file.message }] : []),
      ...file.assertionResults.filter((row) => row.status !== "passed").map((row) => ({ title: row.title, message: row.failureMessages.join("\n") })),
    ]);
    const client = (first: string) => (existsSync(at(`client-env.${first}.json`)) ? read(`client-env.${first}.json`) : null);
    const seen = { run: read("run-env.json"), version: client("--version"), validate: client("plugin") };
    return { root: child.e2e.root, ended: { exitCode, signal, timedOut }, rows, ran: testResults.flatMap((file) => file.assertionResults).length, seen, otherNodeRan: existsSync(at("other-node-ran")) };
  }

  // Three child vitest starts side by side; one takes 3 s idle and up to 9 s at load 28 (ISS-1497).
  beforeAll(async () => {
    PLANTED.NODE_COMPILE_CACHE = PLANTED.NODE_V8_COVERAGE = planted = mkdtempSync(join(tmpdir(), "claude-planted-"));
    for (const [name, value] of Object.entries(PLANTED)) vi.stubEnv(name, value);
    try {
      const runs = [sidebarRun(CLIENT_API_VERSION), sidebarRun(newer), sidebarRun(null)];
      // All three have ended before the first error of one is raised.
      await Promise.allSettled(runs);
      [pinned, ahead, none] = await Promise.all(runs);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);
  afterAll(async () => {
    let gone = true;
    for (const { e2e, group } of made) {
      const [ended] = await Promise.allSettled([group]);
      if (ended!.status === "fulfilled" && (group === undefined || ended!.value!.cleanup === "confirmed")) await e2e.cleanup();
      else gone = false;
    }
    if (gone && planted !== "") rmSync(planted, { recursive: true, force: true });
  }, 60_000);

  it("the strict pin row passes with the pinned client, older than the shared floor or not, and only it fails with a newer one; without a client the row says where one was looked for", () => {
    expect(pinned!.rows).toEqual([]);
    expect(pinned!.ran).toBeGreaterThan(9);
    // Failed, not skipped: a skipped row has no message.
    expect(ahead!.rows).toEqual([{ title: "was read from the client version the pin names", message: expect.stringContaining(`pins ${CLIENT_API_VERSION} but this machine runs ${newer}`) }]);
    expect(none!.rows).toHaveLength(1);
    expect(none!.rows[0]!.message).toContain(`no claude: ${CLAUDE_PATH_ENV} is unset and ${join(none!.root, "bin", "claude")} does not exist`);
  });

  it("the run with the pinned client ends with 0, the other two with vitest's status for a failed row", () => {
    expect([pinned, ahead, none].map((run) => run!.ended)).toEqual([0, 1, 1].map((exitCode) => ({ exitCode, signal: null, timedOut: false })));
  });

  it("a run, and the client in it, keep their files in the run's own directory and see no setting of this process, nor the client one of the run", () => {
    expect([pinned, ahead, none].map((run) => [run!.seen.version !== null, run!.seen.validate !== null])).toEqual([[true, true], [true, true], [false, false]]);
    for (const { root, seen } of [pinned!, ahead!, none!]) {
      for (const env of [seen.run, seen.version ?? seen.run, seen.validate ?? seen.run]) {
        expect(HOMES.filter((name) => !env[name]?.startsWith(root + sep))).toEqual([]);
        expect(Object.keys(PLANTED).filter((name) => env[name] === PLANTED[name])).toEqual([]);
      }
      expect([seen.run, seen.version ?? {}, seen.validate ?? {}].map((env) => env.STORYBLOQ_CLIENT_API_PIN_STRICT)).toEqual(["1", undefined, undefined]);
    }
  });

  it("the client's first line starts the node beside it, not the one that is first on the PATH of the run", () => {
    expect([pinned, ahead].map((run) => run!.otherNodeRan)).toEqual([false, false]);
  });
});
