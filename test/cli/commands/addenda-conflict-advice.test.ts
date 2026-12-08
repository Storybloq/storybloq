/**
 * ISS-1509 (B1, commit 2 part B): the advice `conflicts show` prints for an
 * addenda conflict, run verbatim through the built CLI in a shell, and the
 * resolve --value-file route. Needs `npm run build` (dist/cli.js).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { E2ECliFixture } from "../../helpers/e2e-cli.js";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { threeWayMerge } from "../../../src/core/merge-driver.js";
import { addendaAdviceLines, addendaUnion, INLINE_VALUE_LIMIT } from "../../../src/core/addenda-union.js";

const CLI = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
// T-577 B: every child of the built CLI runs under this file's isolated fixture (its own HOME, CODEX_HOME,
// STORYBLOQ_GLOBAL_DIR and XDG config, git escape variables removed), so the CLI's housekeeping can never reach a
// real user directory.
let fx: E2ECliFixture;
beforeAll(async () => { fx = await E2ECliFixture.create(); });
afterAll(async () => { await fx.cleanup(); });

const FP = "c".repeat(64);
const entry = (id: string, date: string, text: string) => ({ id, fingerprint: FP, date, text });

const dirs: string[] = [];
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs.length = 0; });
beforeAll(() => { if (!existsSync(CLI)) throw new Error("run npm run build first: dist/cli.js is missing"); });

const run = (dir: string, args: string[], input?: string) =>
  spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf-8", input, env: fx.env({ NO_COLOR: "1" }) });

/** A board whose one issue carries the conflict the real merge records for two-sided appends. */
function conflicted(base: unknown[], ours: unknown[], theirs: unknown[]): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "iss1509b-"));
  dirs.push(dir);
  execFileSync(process.execPath, [CLI, "init", "--name", "t"], { cwd: dir, stdio: "ignore", env: fx.env() });
  execFileSync(process.execPath, [CLI, "issue", "create", "--title", "Cache bug", "--severity", "high", "--impact", "broken"], { cwd: dir, stdio: "ignore", env: fx.env() });
  const issues = join(dir, ".story", "issues");
  const file = join(issues, readdirSync(issues).find((f) => f.endsWith(".json"))!);
  const rec = JSON.parse(readFileSync(file, "utf-8"));
  const m = threeWayMerge({ ...rec, addenda: base }, { ...rec, addenda: ours }, { ...rec, addenda: theirs }, "issue");
  expect(m.conflicts.filter((c) => c.fieldPath === "/addenda")).toHaveLength(1);
  writeFileSync(file, JSON.stringify({ ...m.merged, _conflicts: m.conflicts }, null, 2) + "\n");
  return { dir, file };
}

/** Run printed command lines verbatim in sh, with `storybloq` meaning this build. */
function runPrinted(dir: string, lines: string[]): void {
  const script = `storybloq() { "${process.execPath}" "${CLI}" "$@"; }\n${lines.join("\n")}\n`;
  const r = spawnSync("/bin/sh", ["-c", script], { cwd: dir, encoding: "utf-8", env: fx.env() });
  expect(r.status, r.stderr + r.stdout).toBe(0);
}

const stored = (file: string) => JSON.parse(readFileSync(file, "utf-8"));
const ODD = "café \u{1F600} it's $(touch PWNED) `id` ; | & > x \\ \" \n tab\t";

describe("ISS-1509: conflicts show advice, run verbatim", () => {
  it("a small union prints one inline command that resolves to every entry, Unicode and shell metacharacters intact", () => {
    const base = [entry("k0", "2026-11-30", "base")];
    const ours = [...base, entry("k1", "2026-12-01", ODD)];
    const theirs = [...base, entry("k2", "2026-12-02", "theirs '' \"q\"")];
    const { dir, file } = conflicted(base, ours, theirs);
    const out = run(dir, ["conflicts", "show", "ISS-001"]).stdout;
    const line = out.split("\n").find((l) => l.includes("Resolve with: storybloq resolve"))!;
    expect(line).toBeDefined();
    runPrinted(dir, [line.slice(line.indexOf("storybloq resolve"))]);
    const after = stored(file);
    expect(after.addenda).toEqual([base[0], ours[1], theirs[1]]);
    expect(after._conflicts ?? []).toEqual([]);
    expect(existsSync(join(dir, "PWNED"))).toBe(false);
  });

  it("a full-size union (50 entries of 4,000 characters) prints one piped line, no file, never truncated", () => {
    const big = (i: number) => entry(`k${i}`, "2026-12-01", `${ODD} ${"w".repeat(4000 - ODD.length - 1)}`);
    const base = [big(0)];
    const ours = [...base, ...Array.from({ length: 24 }, (_, i) => big(1 + i))];
    const theirs = [...base, ...Array.from({ length: 25 }, (_, i) => big(25 + i))];
    const { dir, file } = conflicted(base, ours, theirs);
    const out = run(dir, ["conflicts", "show", "ISS-001"]).stdout;
    const lines = out.split("\n").filter((l) => l.startsWith("storybloq "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("--addenda-union | storybloq resolve");
    expect(lines[0]).toContain("--value-file=-");
    expect(out).not.toContain(".json");
    expect(lines[0]!.length).toBeLessThan(INLINE_VALUE_LIMIT);
    runPrinted(dir, lines);
    expect(stored(file).addenda).toHaveLength(50);
    expect(stored(file).addenda[49].text).toBe(big(49).text);
  });

  it("differing bodies under one id, including two in ONE side, print every body and no command; nothing is written", () => {
    const base = [entry("k0", "2026-11-30", "base")];
    const ours = [...base, entry("k1", "2026-12-01", "first body"), entry("k1", "2026-12-01", "second body")];
    const theirs = [...base, entry("k2", "2026-12-02", "theirs")];
    const { dir, file } = conflicted(base, ours, theirs);
    const before = readFileSync(file, "utf-8");
    const out = run(dir, ["conflicts", "show", "ISS-001"]).stdout;
    expect(out).toContain("Nothing is picked automatically");
    expect(out).toContain("first body");
    expect(out).toContain("second body");
    expect(out).not.toContain("storybloq resolve ISS");
    expect(out).not.toMatch(/Resolve with: storybloq resolve '?ISS-001'? --field addenda --value/);
    const u = run(dir, ["conflicts", "show", "ISS-001", "--addenda-union"]);
    expect(u.status).toBe(1);
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  it("a body holding a lone surrogate never throws: same id with another body counts as differing", () => {
    const odd = entry("k1", "2026-12-01", "lone \ud800");
    expect(addendaUnion([], [odd], [entry("k1", "2026-12-01", "plain")]).kind).toBe("differing");
    expect(addendaUnion([], [odd], [odd])).toEqual({ kind: "union", value: [odd] });
  });

  it("a side that is not an array names --use only", () => {
    const b0 = entry("k0", "2026-11-30", "b");
    const { dir } = conflicted([b0], [b0, entry("k1", "2026-12-01", "o")], [b0, entry("k2", "2026-12-02", "t")]);
    const file = join(dir, ".story", "issues", readdirSync(join(dir, ".story", "issues")).find((f) => f.endsWith(".json"))!);
    const rec = stored(file);
    rec._conflicts[0].theirs = "broken";
    writeFileSync(file, JSON.stringify(rec, null, 2) + "\n");
    const out = run(dir, ["conflicts", "show", "ISS-001"]).stdout;
    expect(out).toContain("theirs string");
    expect(out).toContain("--use ours|theirs");
    expect(out).not.toContain("--value");
  });
});

function plainBoard(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "iss1509c-"));
  dirs.push(dir);
  execFileSync(process.execPath, [CLI, "init", "--name", "t"], { cwd: dir, stdio: "ignore", env: fx.env() });
  execFileSync(process.execPath, [CLI, "issue", "create", "--title", "Cache bug", "--severity", "high", "--impact", "broken"], { cwd: dir, stdio: "ignore", env: fx.env() });
  const issues = join(dir, ".story", "issues");
  return { dir, file: join(issues, readdirSync(issues).find((f) => f.endsWith(".json"))!) };
}

describe("ISS-1509: --addenda-union is a strict export", () => {
  const pipe = (dir: string) => spawnSync("/bin/sh", ["-c",
    `storybloq() { "${process.execPath}" "${CLI}" "$@"; }\nstorybloq conflicts show 'ISS-001' --addenda-union | storybloq resolve 'ISS-001' --field addenda --value-file=-`], { cwd: dir, encoding: "utf-8", env: fx.env() });

  it("a failed export (no conflict) piped into resolve writes nothing", () => {
    const { dir, file } = plainBoard();
    const before = readFileSync(file, "utf-8");
    expect(pipe(dir).status).not.toBe(0);
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  it("differing bodies piped into resolve write nothing", () => {
    const base = [entry("k0", "2026-11-30", "b")];
    const { dir, file } = conflicted(base, [...base, entry("k1", "2026-12-01", "x")], [...base, entry("k1", "2026-12-01", "y")]);
    const before = readFileSync(file, "utf-8");
    expect(pipe(dir).status).not.toBe(0);
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  it("every case without an applicable union exits non-zero with nothing on stdout; --format json is refused", () => {
    const base = [entry("k0", "2026-11-30", "b")];
    const { dir } = conflicted(base, [...base, entry("k1", "2026-12-01", "o")], [...base, entry("k2", "2026-12-02", "t")]);
    const json = run(dir, ["conflicts", "show", "ISS-001", "--addenda-union", "--format", "json"]);
    expect(json.status).not.toBe(0);
    expect(json.stdout).toBe("");
    const ok = run(dir, ["conflicts", "show", "ISS-001", "--addenda-union"]);
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toHaveLength(3);
    for (const args of [["ISS-404"], ["config"], ["capabilities"], ["roadmap"]]) {
      const r = run(dir, ["conflicts", "show", ...args, "--addenda-union"]);
      expect(r.status, args.join(" ")).not.toBe(0);
      expect(r.stdout, args.join(" ")).toBe("");
    }
    const plain = plainBoard();
    const none = run(plain.dir, ["conflicts", "show", "ISS-001", "--addenda-union"]);
    expect(none.status).not.toBe(0);
    expect(none.stdout).toBe("");
  });

  it("resolve --field addenda refuses a value that is not an array, by --value and --value-file, writing nothing", () => {
    const base = [entry("k0", "2026-11-30", "b")];
    const { dir, file } = conflicted(base, [...base, entry("k1", "2026-12-01", "o")], [...base, entry("k2", "2026-12-02", "t")]);
    const before = readFileSync(file, "utf-8");
    for (const r of [
      run(dir, ["resolve", "ISS-001", "--field", "addenda", "--value", '{"a":1}']),
      run(dir, ["resolve", "ISS-001", "--field", "addenda", "--value", "plain text"]),
      run(dir, ["resolve", "ISS-001", "--field", "addenda", "--value-file=-"], "null"),
      run(dir, ["resolve", "ISS-001", "--field", "addenda", "--value-file=-"], ""),
    ]) {
      expect(r.status).not.toBe(0);
      expect(readFileSync(file, "utf-8")).toBe(before);
    }
  });
});

describe("ISS-1509: resolve --value-file", () => {
  it("reads strict JSON from stdin with --value-file=-, refuses invalid JSON and refuses beside --value", () => {
    const base = [entry("k0", "2026-11-30", "b")];
    const { dir, file } = conflicted(base, [...base, entry("k1", "2026-12-01", "o")], [...base, entry("k2", "2026-12-02", "t")]);
    const bad = run(dir, ["resolve", "ISS-001", "--field", "addenda", "--value-file=-"], "not json");
    expect(bad.status).not.toBe(0);
    const both = run(dir, ["resolve", "ISS-001", "--field", "addenda", "--value", "[]", "--value-file=-"], "[]");
    expect(both.status).not.toBe(0);
    expect(stored(file)._conflicts).toHaveLength(1);
    const ok = run(dir, ["resolve", "ISS-001", "--field", "addenda", "--value-file=-"], JSON.stringify([...base, entry("k9", "2026-12-03", ODD)]));
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(stored(file).addenda[1].text).toBe(ODD);
  });
});

describe("ISS-1509: the advice, directly (judged by mutants without a rebuild)", () => {
  const b = entry("k0", "2026-11-30", "base");
  it("the union keeps base, ours and theirs in first-seen order", () => {
    expect(addendaUnion([b], [b, entry("k1", "2026-12-01", "o")], [b, entry("k2", "2026-12-02", "t")]))
      .toEqual({ kind: "union", value: [b, entry("k1", "2026-12-01", "o"), entry("k2", "2026-12-02", "t")] });
  });
  it("an entry only base still holds is kept: the union loses nothing", () => {
    const u = addendaUnion([b], [entry("k1", "2026-12-01", "o")], [entry("k2", "2026-12-02", "t")]);
    expect(u).toEqual({ kind: "union", value: [b, entry("k1", "2026-12-01", "o"), entry("k2", "2026-12-02", "t")] });
  });
  it("two bodies under one id within a single side differ, even when the other sides are silent", () => {
    const u = addendaUnion([], [entry("k1", "2026-12-01", "a"), entry("k1", "2026-12-01", "b")], []);
    expect(u.kind).toBe("differing");
    expect(addendaAdviceLines("ISS-1", { base: [], ours: [entry("k1", "2026-12-01", "a"), entry("k1", "2026-12-01", "b")], theirs: [] }).join("\n")).not.toContain("--value '");
  });
  it("the inline command is quoted and under the limit; a long union is the two-step", () => {
    const small = addendaAdviceLines("ISS-1", { base: [b], ours: [b, entry("k1", "2026-12-01", "it's")], theirs: [b] });
    expect(small).toHaveLength(1);
    expect(small[0]).toContain("--value '[");
    expect(small[0]).toContain("it'\\''s");
    const long = addendaAdviceLines("ISS-1", { base: [b], ours: [b, entry("k1", "2026-12-01", "x".repeat(INLINE_VALUE_LIMIT))], theirs: [b] });
    expect(long).toHaveLength(2);
    expect(long[1]).toContain("--value-file=-");
    expect(long.join("\n")).not.toContain(".json");
  });
});
