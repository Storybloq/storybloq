/**
 * ISS-1408: the validate helper runs one named claude (STORYBLOQ_TEST_CLAUDE,
 * else the one beside node), never whichever PATH finds first, refuses a
 * client that is misconfigured or older than the proven version, and on
 * failure names the claude that ran, its version and what validate printed.
 * Shim scripts stand in for the real client, so no real client runs here.
 * A shim is trusted because the node path passed beside it says so: a client
 * may only be where this suite already runs code from.
 */

import { describe, it, expect, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLIENT_API_VERSION } from "../../plugins/storybloq/hooks/client-api.js";
import { CLAUDE_PATH_ENV, MIN_CLAUDE_VERSION, claudeValidate, locateClaude, resolveClaude } from "./claude-validate.js";

const PKG_ROOT = resolve(fileURLToPath(import.meta.url), "../../..");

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

  it("takes the packages npm installed for that node, and this package's own", () => {
    const prefix = tempDir();
    const pkg = join(prefix, "lib", "node_modules", "@anthropic-ai", "claude-code");
    mkdirSync(pkg, { recursive: true });
    mkdirSync(join(prefix, "bin"));
    const client = shim(CURRENT, 0, 0o755, pkg);
    symlinkSync(client.path, join(prefix, "bin", "claude"));
    expect(locateClaude(envWith(undefined), join(prefix, "bin", "node"))).toEqual({ found: true, path: client.path });
    // Any executable of this package's node_modules will do: nothing is started.
    const own = join(PKG_ROOT, "node_modules", ".bin", "tsc");
    expect(locateClaude(envWith(own), join(prefix, "bin", "node"))).toEqual({ found: true, path: realpathSync(own) });
  });
});

describe("the sidebar contract's rows, in a child run beside a stand-in client", () => {
  /** The rows that did not pass, with what they said, under STORYBLOQ_CLIENT_API_PIN_STRICT=1; `version` null is no client at all. */
  async function notPassed(version: string | null): Promise<{ dir: string; rows: { title: string; message: string }[]; ran: number }> {
    const dir = tempDir();
    const shape = join(PKG_ROOT, "test", "fixtures", "sidebar-validate", "pinned-shape.txt");
    if (version !== null) {
      writeFileSync(join(dir, "claude"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version} (Claude Code)"; exit 0; fi\ncat "${shape}"\necho "Validation passed"\n`, { mode: 0o755 });
    }
    writeFileSync(join(dir, "node-path.mjs"), `process.execPath = ${JSON.stringify(join(dir, "node"))};\n`);
    const test = { root: PKG_ROOT, include: ["test/plugin/sidebar-validate.test.ts"], setupFiles: [join(dir, "node-path.mjs")] };
    writeFileSync(join(dir, "vitest.config.mjs"), `export default ${JSON.stringify({ cacheDir: join(dir, "cache"), test })};\n`);
    const report = join(dir, "report.json");
    const args = [join(PKG_ROOT, "node_modules", "vitest", "vitest.mjs"), "run", "--maxWorkers=1", "--config", join(dir, "vitest.config.mjs"), "--reporter=json", `--outputFile=${report}`];
    const env = { ...envWith(undefined), STORYBLOQ_CLIENT_API_PIN_STRICT: "1" };
    const output = await new Promise<string>((done) => execFile(process.execPath, args, { cwd: PKG_ROOT, env }, (_err, stdout, stderr) => done(stdout + stderr)));
    if (!existsSync(report)) throw new Error(`the child run wrote no report: ${output}`);
    const { testResults } = JSON.parse(readFileSync(report, "utf-8")) as { testResults: { message: string; status: string; assertionResults: { title: string; status: string; failureMessages: string[] }[] }[] };
    const rows = testResults.flatMap((file) => [
      ...(file.assertionResults.every((row) => row.status !== "failed") && file.status === "failed" ? [{ title: "(the file)", message: file.message }] : []),
      ...file.assertionResults.filter((row) => row.status !== "passed").map((row) => ({ title: row.title, message: row.failureMessages.join("\n") })),
    ]);
    return { dir, rows, ran: testResults.flatMap((file) => file.assertionResults).length };
  }

  it("the strict pin row passes with the pinned client, older than the shared floor or not, and only it fails with a newer one; without a client the row says where one was looked for", async () => {
    const newer = CLIENT_API_VERSION.replace(/\d+$/, (patch) => String(Number(patch) + 1));
    const [pinned, ahead, none] = await Promise.all([notPassed(CLIENT_API_VERSION), notPassed(newer), notPassed(null)]);
    expect(pinned.rows).toEqual([]);
    expect(pinned.ran).toBeGreaterThan(9);
    // Failed, not skipped: a skipped row has no message.
    expect(ahead.rows).toEqual([{ title: "was read from the client version the pin names", message: expect.stringContaining(`pins ${CLIENT_API_VERSION} but this machine runs ${newer}`) }]);
    expect(none.rows).toHaveLength(1);
    expect(none.rows[0]!.message).toContain(`no claude: ${CLAUDE_PATH_ENV} is unset and ${join(none.dir, "claude")} does not exist`);
    // Three child vitest starts side by side; one takes 3 s idle and up to 9 s at load 28 (ISS-1497).
  }, 60_000);
});
