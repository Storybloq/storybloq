/**
 * ISS-1483: the compact pointer says whose handover it shows. Only the
 * caller's own selected continuation (its active line memo's tip) goes
 * unqualified, with the board's newest named beside it when that differs;
 * anything else carries a caveat naming what it is. Pen ruling on Codex
 * P1 to P4: a capped heading read, the caveat by what was shown, a neutral
 * "Board latest" label.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { E2ECliFixture } from "../../helpers/e2e-cli.js";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findLineHandover, pointerIo, POINTER_HEADING_CAP } from "../../../src/core/handover-selection.js";

vi.setConfig({ testTimeout: 60_000 });
const CLI = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
// T-577 B: every child of the built CLI runs under this file's isolated fixture (its own HOME, CODEX_HOME,
// STORYBLOQ_GLOBAL_DIR and XDG config, git escape variables removed), so the CLI's housekeeping can never reach a
// real user directory.
let fx: E2ECliFixture;
beforeAll(async () => { fx = await E2ECliFixture.create(); });
afterAll(async () => { await fx.cleanup(); });

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const BOARD = "This is the board's latest handover, not necessarily yours.";
const DEFAULT = "This is the default-line handover, not necessarily yours.";

async function board(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "iss1483-")));
  dirs.push(root);
  spawnSync("git", ["init", "-q"], { cwd: root });
  run(root, {}, "init", "--name", "h");
  return root;
}
function run(cwd: string, env: Record<string, string>, ...args: string[]): string {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf-8", env: fx.env({ CLAUDE_CODE_SESSION_ID: "", STORYBLOQ_CLIENT_TASK_ID: "", ...env }) });
  if (r.status !== 0) throw new Error(`${args.join(" ")}: ${r.stdout}${r.stderr}`);
  return r.stdout;
}
/** One handover per second-distinct slug, so the newest-first order is the creation order. */
function handover(root: string, slug: string, ...flags: string[]): string {
  const out = spawnSync(process.execPath, [CLI, "handover", "create", "--stdin", "--slug", slug, ...flags], {
    cwd: root, encoding: "utf-8", input: `# ${slug}\n\nSome body text for ${slug}.\n`, env: fx.env({ CLAUDE_CODE_SESSION_ID: "", STORYBLOQ_CLIENT_TASK_ID: "" }),
  });
  const m = /Created handover: (\S+\.md)/.exec(out.stdout);
  if (!m) throw new Error(out.stdout + out.stderr);
  return m[1]!;
}
/** The pointer lines a compact start prints for `task` (empty string: no identity). */
function pointer(root: string, task: string): string[] {
  const r = spawnSync(process.execPath, [CLI, "session", "resume-prompt"], {
    cwd: root, encoding: "utf-8", input: '{"source":"compact"}', env: fx.env({ CLAUDE_CODE_SESSION_ID: task, STORYBLOQ_CLIENT_TASK_ID: "" }),
  });
  return r.stdout.split("\n").filter((l) => l !== "" && !l.startsWith("Storybloq project context") && !l.startsWith("To reload"));
}

describe("ISS-1483: a board with no handover lines", () => {
  it("every caller, with or without identity, gets the newest file plus the board's-latest caveat", async () => {
    const root = await board();
    handover(root, "a-by-x");
    const b = handover(root, "b-by-y");
    for (const task of ["task-x", "task-y", ""]) {
      expect(pointer(root, task), task).toEqual([`Latest handover file: ${b} (${b.slice(0, 10)}) -- b-by-y`, BOARD]);
    }
  });
});

describe("ISS-1483: a board with handover lines", () => {
  async function lined() {
    const root = await board();
    const a = handover(root, "a-by-x", "--new-line", "--role", "pen", "--as", "task-x");
    const b = handover(root, "b-by-y", "--new-line", "--role", "pen", "--as", "task-y");
    return { root, a, b };
  }

  it("the caller's own continuation is unqualified, with the board's newest named neutrally beside it", async () => {
    const { root, a, b } = await lined();
    expect(pointer(root, "task-x")).toEqual([`Latest handover file: ${a} (${a.slice(0, 10)}) -- a-by-x`, `Board latest: ${b} (${b.slice(0, 10)}) -- b-by-y`]);
    expect(pointer(root, "task-y")).toEqual([`Latest handover file: ${b} (${b.slice(0, 10)}) -- b-by-y`]);
  });

  it("another task extending the caller's continuation: still the caller's tip, and the newer file only as Board latest", async () => {
    const { root, a } = await lined();
    const c = handover(root, "c-by-z", "--continues", a, "--as", "task-z");
    const lines = pointer(root, "task-x");
    expect(lines).toEqual([`Latest handover file: ${a} (${a.slice(0, 10)}) -- a-by-x`, `Board latest: ${c} (${c.slice(0, 10)}) -- c-by-z`]);
    expect(lines.join("\n")).not.toContain("another line");
  });

  it("a resumed task with a different identity and no memo gets a caveat, never an unqualified pointer", async () => {
    const { root } = await lined();
    const lines = pointer(root, "task-w");
    expect(lines.some((l) => l === BOARD || l === DEFAULT || l.startsWith("None of the newest"))).toBe(true);
    expect(lines.some((l) => l.startsWith("Board latest:"))).toBe(false);
  });

  it("a newer linked file and an older default-line fallback: the default-line caveat, not the board's-latest one", async () => {
    const root = await board();
    const a0 = handover(root, "a0");
    handover(root, "b-by-y", "--new-line", "--role", "pen", "--as", "task-y");
    for (const task of ["task-w", ""]) {
      expect(pointer(root, task), task).toEqual([`Latest handover file: ${a0} (${a0.slice(0, 10)}) -- a0`, DEFAULT]);
    }
  });

  it("a stale memo (its tip deleted) keeps the stale notice and adds a caveat", async () => {
    const { root, a } = await lined();
    await unlink(join(root, ".story", "handovers", a));
    const lines = pointer(root, "task-x");
    expect(lines.join("\n")).toContain(a);
    expect(lines.some((l) => l === BOARD || l === DEFAULT || l.startsWith("None of the newest"))).toBe(true);
    expect(lines.some((l) => l.startsWith("Board latest:"))).toBe(false);
  });
});

describe("ISS-1483 (P1): the pointer's reads are bounded", () => {
  it("an oversized newest handover: one listing, heading reads capped, and the pointer still printed", async () => {
    const root = await board();
    const a = handover(root, "a-by-x", "--new-line", "--role", "pen", "--as", "task-x");
    handover(root, "b-by-y", "--new-line", "--role", "pen", "--as", "task-y");
    const names = (await readdir(join(root, ".story", "handovers"))).sort();
    const newest = names[names.length - 1]!;
    // 4 MB, heading at the top: the cap still finds it.
    await writeFile(join(root, ".story", "handovers", newest), `# big\n\n${"x".repeat(4 * 1024 * 1024)}\n`);
    pointerIo.listings = 0;
    pointerIo.bodyBytes = 0;
    const info = await findLineHandover(root, "task-x");
    expect(info?.filename).toBe(a);
    expect(info?.boardLatest?.heading).toBe("big");
    expect(pointerIo.listings).toBe(1);
    expect(pointerIo.bodyBytes).toBeLessThanOrEqual(2 * POINTER_HEADING_CAP);
    expect(pointer(root, "task-x")[1]).toBe(`Board latest: ${newest} (${newest.slice(0, 10)}) -- big`);
  });

  it("a heading crossing the cap is omitted, ASCII or multibyte, never shown cut", async () => {
    const root = await board();
    handover(root, "a-by-x");
    const names = (await readdir(join(root, ".story", "handovers"))).sort();
    const only = names[names.length - 1]!;
    for (const title of ["A".repeat(200), "\u00e9".repeat(200)]) {
      // The heading line starts 20 bytes before the cap and runs past it.
      await writeFile(join(root, ".story", "handovers", only), `${"x".repeat(POINTER_HEADING_CAP - 21)}\n# ${title}\nbody\n`);
      const info = await findLineHandover(root, null);
      expect(info?.heading, title.slice(0, 1)).toBeNull();
      expect(pointer(root, "")).toEqual([`Latest handover file: ${only} (${only.slice(0, 10)})`, BOARD]);
    }
  });

  it("a heading past the cap is omitted, never read for, and the line still prints", async () => {
    const root = await board();
    handover(root, "a-by-x");
    const names = (await readdir(join(root, ".story", "handovers"))).sort();
    const only = names[names.length - 1]!;
    await writeFile(join(root, ".story", "handovers", only), `${"x".repeat(POINTER_HEADING_CAP + 10)}\n# late\n`);
    pointerIo.bodyBytes = 0;
    const info = await findLineHandover(root, null);
    expect(info?.heading).toBeNull();
    expect(pointerIo.bodyBytes).toBeLessThanOrEqual(POINTER_HEADING_CAP);
    expect(pointer(root, "")).toEqual([`Latest handover file: ${only} (${only.slice(0, 10)})`, BOARD]);
  });
});
