/**
 * T-570 gate change (2): the source-build rows (plan v5 II.2: R1 to R10, R12).
 *
 * Every row is a function of a `Deps` object (process runner, file reads,
 * machine facts), so its tests drive it with recorded outcomes and never touch
 * the machine; `liveDeps` is the real implementation. A row returns PASS, FAIL,
 * OWED or INCOMPLETE with detail lines; it never repairs, regenerates or
 * rewrites anything (the baselines and expected lists are read only).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { createHash } from "node:crypto";
import type { RowResult } from "./contract.js";

export interface ExecResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** The spawn error, when there was one (ETIMEDOUT, ENOENT, a signal kill): present means "did not exit cleanly", whatever status says. */
  readonly error?: string;
}

/**
 * H1: the single "did this process finish on its own" test. spawnSync reports
 * a timeout as `error` (ETIMEDOUT) and can STILL carry a numeric status: a
 * child that handles SIGTERM and exits gives status 143 with error set. So a
 * present error OR a null status means it did not exit, for every row.
 */
export function didNotExit(r: { readonly status: number | null; readonly error?: unknown }): boolean {
  return r.status === null || (r.error !== undefined && r.error !== null);
}

export interface Deps {
  /** Runs a command in the package directory with the scenario environment. */
  readonly exec: (cmd: string, args: readonly string[], opts?: { timeoutMs?: number; env?: Record<string, string> }) => ExecResult;
  readonly readText: (rel: string) => string | null;
  readonly mtimeMs: (rel: string) => number | null;
  readonly loadAverage1: () => number;
  readonly cpuCount: () => number;
}

export function liveDeps(pkgDir: string, env: Record<string, string>): Deps {
  const abs = (rel: string) => (rel.startsWith("/") ? rel : `${pkgDir}/${rel}`);
  return {
    exec: (cmd, args, opts = {}) => {
      const r = spawnSync(cmd, [...args], { cwd: pkgDir, env: { ...env, ...(opts.env ?? {}) }, encoding: "utf-8", timeout: opts.timeoutMs ?? 600_000, maxBuffer: 512 * 1024 * 1024 });
      return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(r.error ? { error: `${(r.error as NodeJS.ErrnoException).code ?? r.error.name}: ${r.error.message}` } : {}) };
    },
    readText: (rel) => (existsSync(abs(rel)) ? readFileSync(abs(rel), "utf-8") : null),
    mtimeMs: (rel) => (existsSync(abs(rel)) ? statSync(abs(rel)).mtimeMs : null),
    loadAverage1: () => loadavg()[0]!,
    cpuCount: () => cpus().length,
  };
}

const row = (id: string, status: RowResult["status"], ...detail: string[]): RowResult => ({ id, status, detail });

/**
 * F2: the one status rule for every subprocess whose output a row reads. A
 * null status (timeout, signal, spawn failure) is INCOMPLETE; a non-zero exit
 * is FAIL; only exit 0 lets the row read the output as a result.
 */
export function exitProblem(what: string, r: ExecResult): { status: "FAIL" | "INCOMPLETE"; reason: string } | null {
  if (didNotExit(r)) return { status: "INCOMPLETE", reason: `${what} did not exit (timeout, signal or spawn failure)${r.error ? `: ${r.error}` : ""}` };
  if (r.status !== 0) return { status: "FAIL", reason: `${what} exited ${r.status}` };
  return null;
}

/**
 * F1: npm, and npx inside a repository script, run with npm_config_offline so
 * a missing package cannot fetch registry metadata: npm 10.9.3's libnpmexec
 * resolves a missing package's manifest (pacote.manifest, preferOnline) BEFORE
 * it honours --no-install (`yes === false`), and npm-registry-fetch maps
 * offline to only-if-cached. A fixed variable of the row, not a row-allowlist
 * entry.
 */
export const NPM_OFFLINE: Readonly<Record<string, string>> = { npm_config_offline: "true" };
const tail = (s: string, n = 6) => s.trim().split("\n").slice(-n);

/**
 * R1 quiet. Plan v5 named scripts/quiet-check.sh, which does not exist; the
 * check is native: no foreign vitest or jest process (COUNTS only, never the
 * command lines, which can carry tokens) and a one-minute load average no
 * higher than the CPU count. Busy is INCOMPLETE unless forced, then disclosed.
 */
export function rowQuiet(deps: Deps, opts: { forceLoad?: boolean } = {}): RowResult {
  // E2: pgrep exits 1 for "no match" and 0 with one pid per line; anything else (missing,
  // denied, timed out, malformed) is not a count, and the row cannot say the machine is quiet.
  const count = (pattern: string): number | string => {
    const r = deps.exec("pgrep", ["-f", pattern], { timeoutMs: 10_000 });
    if (didNotExit(r)) return `pgrep -f ${pattern} did not exit${r.error ? `: ${r.error}` : ""}`;
    if (r.status === 1 && r.stdout.trim() === "") return 0;
    const lines = r.stdout.trim().split("\n").filter(Boolean);
    if (r.status === 0 && lines.length > 0 && lines.every((l) => /^\d+$/.test(l.trim()))) return lines.length;
    return `pgrep -f ${pattern} gave status ${String(r.status)}${r.stderr.trim() ? `: ${r.stderr.trim().split("\n")[0]}` : ""}`;
  };
  const vc = count("vitest");
  const jc = count("jest");
  if (typeof vc === "string" || typeof jc === "string") return row("R1", "INCOMPLETE", ...[vc, jc].filter((x): x is string => typeof x === "string"), "the process count could not be taken");
  const vitest = vc;
  const jest = jc;
  const load = deps.loadAverage1();
  const cpu = deps.cpuCount();
  const facts = `foreign vitest ${vitest}, jest ${jest}, load ${load.toFixed(2)} on ${cpu} CPUs`;
  const busy = vitest > 0 || jest > 0 || load > cpu;
  if (!busy) return row("R1", "PASS", facts);
  return opts.forceLoad ? row("R1", "PASS", "FORCED: busy machine, run forced with --force-load (disclosed; this PASS is an overridden INCOMPLETE)", facts) : row("R1", "INCOMPLETE", facts, "busy: rerun when quiet, or force with --force-load (disclosed)");
}

/** R2 candidate identity: a clean tree, HEAD equal to origin/main; in candidate and registry phases package.json reads the version. */
export function rowIdentity(deps: Deps, opts: { phase: "pre-bump" | "candidate" | "registry"; version?: string }): RowResult {
  const status = deps.exec("git", ["status", "--porcelain"]);
  if (exitProblem("git status", status) !== null) return row("R2", "INCOMPLETE", `git status gave status ${String(status.status)}`, ...tail(status.stderr));
  if (status.stdout.trim() !== "") return row("R2", "FAIL", "the tree is not clean", ...tail(status.stdout));
  const headR = deps.exec("git", ["rev-parse", "HEAD"]);
  const mainR = deps.exec("git", ["rev-parse", "origin/main"]);
  // F2: a failed rev-parse leaves the identity unknown, not wrong.
  for (const [what, res] of [["git rev-parse HEAD", headR], ["git rev-parse origin/main", mainR]] as const) {
    if (exitProblem(what, res) !== null) return row("R2", "INCOMPLETE", `${what} gave status ${String(res.status)}`, ...tail(res.stderr));
  }
  const head = headR.stdout.trim();
  const main = mainR.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(head) || !/^[0-9a-f]{40}$/.test(main)) return row("R2", "INCOMPLETE", "HEAD or origin/main unreadable");
  if (head !== main) return row("R2", "FAIL", `HEAD ${head.slice(0, 10)} is not origin/main ${main.slice(0, 10)}`);
  if (opts.phase !== "pre-bump") {
    if (!opts.version) return row("R2", "INCOMPLETE", "no --version given for a candidate or registry run");
    const pkg = deps.readText("package.json");
    const v = pkg === null ? null : (JSON.parse(pkg) as { version?: string }).version;
    if (v !== opts.version) return row("R2", "FAIL", `package.json reads ${String(v)}, not ${opts.version}`);
  }
  return row("R2", "PASS", `HEAD ${head.slice(0, 10)} = origin/main`);
}

/** Normalised tsc diagnostics: "<file>(<line>,<col>): error TSnnnn" with the message dropped (stable across wording changes). */
export function normaliseDiagnostics(out: string): string[] {
  const set = new Set<string>();
  for (const m of out.matchAll(/^(.+?)\((\d+),(\d+)\): error (TS\d+):/gm)) set.add(`${m[1]}(${m[2]},${m[3]}): ${m[4]}`);
  return [...set].sort();
}

export const LOCAL_TSC = "node_modules/typescript/bin/tsc";
export const LOCAL_TSX = "node_modules/tsx/dist/cli.mjs";

/**
 * E3: a compiler run is usable only when it exited (no timeout or signal),
 * wrote nothing to stderr, every stdout line is a file diagnostic or its
 * indented continuation, and a non-zero exit is explained by at least one
 * diagnostic. A compiler-level error (`error TSnnnn:` with no file, e.g. a bad
 * tsconfig) is a FAIL; anything else unexplained is INCOMPLETE.
 */
export function compilerProblem(r: ExecResult): { status: "FAIL" | "INCOMPLETE"; reason: string } | null {
  if (didNotExit(r)) return { status: "INCOMPLETE", reason: `the compiler did not exit (timeout or signal)${r.error ? `: ${r.error}` : ""}` };
  if (r.stderr.trim() !== "") return { status: "INCOMPLETE", reason: `unexpected stderr: ${r.stderr.trim().split("\n")[0]}` };
  const lines = r.stdout.split("\n").filter((l) => l.trim() !== "");
  const compilerLevel = lines.filter((l) => /^error TS\d+:/.test(l));
  if (compilerLevel.length > 0) return { status: "FAIL", reason: `compiler-level error: ${compilerLevel[0]}` };
  const unknown = lines.filter((l) => !/^.+\(\d+,\d+\): error TS\d+:/.test(l) && !/^\s/.test(l));
  if (unknown.length > 0) return { status: "INCOMPLETE", reason: `unrecognised compiler output: ${unknown[0]!.slice(0, 160)}` };
  const diagnostics = lines.length - lines.filter((l) => /^\s/.test(l)).length;
  if (r.status !== 0 && diagnostics === 0) return { status: "INCOMPLETE", reason: `exit ${r.status} with no diagnostic` };
  if (r.status !== 0 && r.status !== 1 && r.status !== 2) return { status: "INCOMPLETE", reason: `unexpected exit ${r.status}` };
  return null;
}

/**
 * R3: tsc-gate.sh (the count against its baseline) AND the normalised
 * diagnostics diffed against scripts/release-gate/tsc-baseline.json: an added
 * diagnostic FAILS until reviewed, a removed one is reported. Never rewritten.
 */
export function rowTypecheck(deps: Deps): RowResult {
  // F1: the prerequisite first, so a missing compiler never reaches the script's npx.
  if (deps.mtimeMs(LOCAL_TSC) === null) return row("R3", "INCOMPLETE", `missing prerequisite: ${LOCAL_TSC} (npm ci)`);
  const gate = deps.exec("bash", ["scripts/tsc-gate.sh"], { timeoutMs: 1_800_000, env: { ...NPM_OFFLINE } });
  const gateProblem = exitProblem("tsc-gate.sh", gate);
  if (gateProblem !== null) return row("R3", gateProblem.status, gateProblem.reason, ...tail(gate.stdout + gate.stderr));
  const baselineText = deps.readText("scripts/release-gate/tsc-baseline.json");
  if (baselineText === null) return row("R3", "INCOMPLETE", "scripts/release-gate/tsc-baseline.json is missing");
  let baseline: string[];
  try {
    baseline = (JSON.parse(baselineText) as { diagnostics: string[] }).diagnostics;
    if (!Array.isArray(baseline)) throw new Error();
  } catch {
    return row("R3", "INCOMPLETE", "tsc-baseline.json is malformed");
  }
  // E5: the installed compiler, run with this node; never npx (which can download).
  const results = ["tsconfig.json", "tsconfig.test.json"].map((cfg) => ({ cfg, r: deps.exec(process.execPath, [LOCAL_TSC, "--noEmit", "--pretty", "false", "-p", cfg], { timeoutMs: 900_000 }) }));
  // E3: each compiler result is validated on its own before any comparison.
  for (const { cfg, r } of results) {
    const problem = compilerProblem(r);
    if (problem !== null) return row("R3", problem.status, `tsc -p ${cfg}: ${problem.reason}`, ...tail(r.stdout + r.stderr, 4));
  }
  const now = normaliseDiagnostics(results.map(({ r }) => r.stdout).join("\n"));
  const added = now.filter((d) => !baseline.includes(d));
  const removed = baseline.filter((d) => !now.includes(d));
  const detail = [`${now.length} diagnostics, baseline ${baseline.length}`, ...removed.slice(0, 20).map((d) => `removed: ${d}`)];
  if (added.length > 0) return row("R3", "FAIL", ...detail, ...added.slice(0, 40).map((d) => `ADDED: ${d}`));
  return row("R3", "PASS", ...detail);
}

/** R4 build. */
export function rowBuild(deps: Deps): RowResult {
  const r = deps.exec("npm", ["run", "build"], { env: { ...NPM_OFFLINE } });
  const p = exitProblem("npm run build", r);
  return p === null ? row("R4", "PASS", "npm run build exited 0") : row("R4", p.status, p.reason, ...tail(r.stdout + r.stderr));
}

/** R5: the evaluation bundle exists after the run and is newer than its sources (dist/ from R4). */
export function rowEvalBundle(deps: Deps): RowResult {
  const b = deps.exec(process.execPath, ["scripts/build-eval.mjs"]);
  const bp = exitProblem("build-eval", b);
  if (bp !== null) return row("R5", bp.status, bp.reason, ...tail(b.stdout + b.stderr));
  const bundle = deps.mtimeMs(".eval-dist/eval-mcp.js");
  const source = deps.mtimeMs("dist/mcp.js");
  if (bundle === null) return row("R5", "FAIL", ".eval-dist/eval-mcp.js is missing after build-eval");
  if (source === null) return row("R5", "INCOMPLETE", "dist/mcp.js is missing (R4 did not build)");
  return bundle >= source ? row("R5", "PASS", "the bundle is newer than dist/mcp.js") : row("R5", "FAIL", "the bundle is older than dist/mcp.js");
}

export const REFERENCE_CAP = 53_000;

/** R7: bytes of src/skill/reference.md against the cap. */
export function rowReference(deps: Deps): RowResult {
  const t = deps.readText("src/skill/reference.md");
  if (t === null) return row("R7", "INCOMPLETE", "src/skill/reference.md is missing");
  const bytes = Buffer.byteLength(t);
  return bytes <= REFERENCE_CAP ? row("R7", "PASS", `${bytes} of ${REFERENCE_CAP} bytes`) : row("R7", "FAIL", `${bytes} bytes, over ${REFERENCE_CAP}`);
}

/** R8: the plugin skill mirror is byte-identical to its source (compared, never repaired). */
export function rowSkillMirror(deps: Deps): RowResult {
  if (deps.mtimeMs(LOCAL_TSX) === null) return row("R8", "INCOMPLETE", `missing prerequisite: ${LOCAL_TSX} (npm ci)`);
  const r = deps.exec(process.execPath, [LOCAL_TSX, "scripts/sync-plugin-skill.ts", "--check"]);
  if (didNotExit(r)) return row("R8", "INCOMPLETE", `sync-plugin-skill --check did not exit (timeout, signal or spawn failure)${r.error ? `: ${r.error}` : ""}`);
  return r.status === 0 ? row("R8", "PASS", "sync-plugin-skill --check clean") : row("R8", "FAIL", `the plugin skill mirror differs, or the check failed (exit ${r.status}; not repaired)`, ...tail(r.stdout + r.stderr));
}

/** R10: `validate` on this board with the explicit binary, 0 errors. */
export function rowValidate(deps: Deps, bin: string): RowResult {
  const r = deps.exec(process.execPath, [bin, "validate", "--format", "json"], { timeoutMs: 120_000 });
  let errors: number | null = null;
  try {
    const d = (JSON.parse(r.stdout) as { data?: { errorCount?: number; errors?: unknown[] } }).data;
    errors = typeof d?.errorCount === "number" ? d.errorCount : Array.isArray(d?.errors) ? d!.errors!.length : null;
  } catch {
    errors = null;
  }
  if (errors === null) return row("R10", "INCOMPLETE", "validate output unreadable", ...tail(r.stdout + r.stderr));
  // E4: zero errors counts only from a run that exited 0.
  if (didNotExit(r)) return row("R10", "INCOMPLETE", `validate did not exit (timeout, signal or spawn failure)${r.error ? `: ${r.error}` : ""}`);
  if (r.status !== 0) return row("R10", "FAIL", `validate exited ${r.status}`, ...tail(r.stderr));
  return errors === 0 ? row("R10", "PASS", "validate: 0 errors") : row("R10", "FAIL", `validate: ${errors} error(s)`);
}

// ---------------------------------------------------------------------------
// R6: the whole package, classified (change 1), with the supplemental reporter
// ---------------------------------------------------------------------------

import { classifyAttempt, fileVerdict, nextStep, rerunArgs, type AttemptInput, type AttemptResult, type FileVerdict } from "./classify.js";
import { packageRow } from "./contract.js";
import type { ExceptionContext, ExceptionEntry } from "./exceptions.js";

export interface VitestRun {
  readonly report: unknown;
  readonly exitCode: number;
  /** The supplemental reporter's list, or null when its file was absent or malformed (absent evidence, which blocks). */
  readonly runnerErrors: readonly string[] | null;
  /** The supplemental reporter's failure evidence (true messages), or null when absent or malformed (which blocks). */
  readonly failureEvidence: AttemptInput["failureEvidence"] | null;
}

export interface WholePackageDeps {
  /** The collected test files (vitest list --filesOnly), as the report names them. */
  readonly listFiles: () => string[] | null;
  /** One run: all files when `files` is null, else exactly those, with extra arguments. */
  readonly runVitest: (files: readonly string[] | null, extraArgs: readonly string[]) => VitestRun;
}

const COMPAT_ROW = /1\.16\.0/;

const attemptOf = (run: VitestRun, expected: readonly string[]): AttemptResult =>
  classifyAttempt({ report: run.report, exitCode: run.exitCode, expectedFiles: expected, runnerErrors: (run.runnerErrors ?? (undefined as unknown)) as readonly string[], failureEvidence: (run.failureEvidence ?? (undefined as unknown)) as AttemptInput["failureEvidence"] });

/**
 * R6. One whole run with both reporters, then for each file the reruns the
 * classifier asks for (alone, then alone with the long timeouts), then the
 * package row with the accepted exceptions. A runner-level error is an attempt
 * problem, so it blocks every file of that attempt (change 1's rule). A
 * skipped or pending test named for 1.16.0 is a FAIL: compatibility rows are
 * required (SB1160_CLI and STORYBLOQ_COMPAT_REQUIRED=1 are the caller's).
 */
export function rowWholePackage(w: WholePackageDeps, entries: readonly ExceptionEntry[], ctx: ExceptionContext): { row: RowResult; verdicts: FileVerdict[]; longTimeout: string[] } {
  const files = w.listFiles();
  if (files === null || files.length === 0) return { row: row("R6", "INCOMPLETE", "the collected file list is unreadable or empty"), verdicts: [], longTimeout: [] };
  const first = attemptOf(w.runVitest(null, []), files);
  const verdicts: FileVerdict[] = [];
  for (const file of files) {
    const attempts: AttemptResult[] = [first];
    for (let step = nextStep(file, attempts); step !== "done" && attempts.length < 3; step = nextStep(file, attempts)) {
      attempts.push(attemptOf(w.runVitest([file], rerunArgs(step)), [file]));
    }
    verdicts.push(fileVerdict(file, attempts));
  }
  const pkg = packageRow(verdicts, entries, ctx);
  const skippedCompat: string[] = [];
  for (const [file, tests] of Object.entries(first.statuses)) {
    for (const [name, status] of Object.entries(tests)) if ((status === "skipped" || status === "pending") && COMPAT_ROW.test(name)) skippedCompat.push(`${file} > ${name}`);
  }
  const detail = [...pkg.row.detail, ...pkg.longTimeout.map((t) => `long timeout needed: ${t}`)];
  if (first.problems.length > 0) detail.unshift(`attempt 1 problems: ${first.problems.join("; ")}`);
  if (skippedCompat.length > 0) {
    return { row: row("R6", "FAIL", ...detail, ...skippedCompat.slice(0, 20).map((s) => `SKIPPED required compatibility row: ${s}`)), verdicts, longTimeout: pkg.longTimeout };
  }
  return { row: { ...pkg.row, detail }, verdicts, longTimeout: pkg.longTimeout };
}

// ---------------------------------------------------------------------------
// R9: MCP inventory and payload
// ---------------------------------------------------------------------------

export const TOOLS_LIST_CAP = 99_000;

export interface McpProbe {
  /** Tool names and the tools/list result's JSON byte length, or an error text. */
  readonly toolsList: () => Promise<{ names: string[]; bytes: number } | { error: string }>;
}

/** R9: the full inventory equals scripts/release-gate/expected-tools.json (never the degraded three), then the payload bytes against the cap. */
export async function rowMcp(deps: Deps, probe: McpProbe): Promise<RowResult> {
  const expectedText = deps.readText("scripts/release-gate/expected-tools.json");
  if (expectedText === null) return row("R9", "INCOMPLETE", "scripts/release-gate/expected-tools.json is missing");
  let expected: string[];
  try {
    expected = (JSON.parse(expectedText) as { tools: string[] }).tools;
    if (!Array.isArray(expected)) throw new Error();
  } catch {
    return row("R9", "INCOMPLETE", "expected-tools.json is malformed");
  }
  const got = await probe.toolsList();
  if ("error" in got) return row("R9", "INCOMPLETE", `MCP probe failed: ${got.error}`);
  const missing = expected.filter((n) => !got.names.includes(n));
  const extra = got.names.filter((n) => !expected.includes(n));
  const detail = [`${got.names.length} tools (expected ${expected.length}), tools/list ${got.bytes} of ${TOOLS_LIST_CAP} bytes`];
  if (missing.length > 0 || extra.length > 0) return row("R9", "FAIL", ...detail, ...missing.map((n) => `missing: ${n}`), ...extra.map((n) => `unexpected: ${n}`));
  return got.bytes <= TOOLS_LIST_CAP ? row("R9", "PASS", ...detail) : row("R9", "FAIL", ...detail, "tools/list payload over the cap");
}

/**
 * The live probe: `node <bin> --mcp` in an initialised board, fed initialize,
 * the initialized notification and tools/list; stdin stays open until the
 * tools/list answer arrives (the server shuts down when stdin closes), with a
 * 60 s bound. Run in the isolated scenario environment.
 */
export function liveMcpProbe(bin: string, boardDir: string, env: Record<string, string>): McpProbe {
  return {
    toolsList: () =>
      new Promise((resolveProbe) => {
        const child = spawn(process.execPath, [bin, "--mcp"], { cwd: boardDir, env, stdio: ["pipe", "pipe", "pipe"] });
        let out = "";
        let err = "";
        let done = false;
        const finish = (v: { names: string[]; bytes: number } | { error: string }) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          child.stdin.end();
          child.kill();
          resolveProbe(v);
        };
        const timer = setTimeout(() => finish({ error: `no tools/list answer within 60 s: ${err.trim().split("\n").slice(-2).join(" | ")}` }), 60_000);
        child.stderr.on("data", (d: Buffer) => (err += d.toString()));
        child.stdout.on("data", (d: Buffer) => {
          out += d.toString();
          let nl: number;
          while ((nl = out.indexOf("\n")) >= 0) {
            const line = out.slice(0, nl);
            out = out.slice(nl + 1);
            try {
              const m = JSON.parse(line) as { id?: number; result?: { tools?: { name: string }[] } };
              if (m.id === 2 && Array.isArray(m.result?.tools)) finish({ names: m.result!.tools!.map((t) => t.name).sort(), bytes: Buffer.byteLength(JSON.stringify(m.result)) });
            } catch {
              /* not a message line */
            }
          }
        });
        // F2: a spawn failure or a broken stdin is an error answer, never an unhandled event.
        child.on("error", (e) => finish({ error: `the server could not run: ${e.message}` }));
        child.stdin.on("error", (e) => finish({ error: `stdin failed: ${e.message}` }));
        child.on("exit", (code) => finish({ error: `the server exited (${String(code)}) before answering: ${err.trim().split("\n").slice(-2).join(" | ")}` }));
        for (const m of [
          { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "release-gate", version: "1" } } },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        ]) child.stdin.write(JSON.stringify(m) + "\n");
      }),
  };
}

// ---------------------------------------------------------------------------
// R12: version checks V1 to V6 (plan v5 II.3)
// ---------------------------------------------------------------------------

/** Version-bearing manifests besides package.json, and the Mod's constant. */
export const VERSION_MANIFESTS: readonly string[] = ["plugins/storybloq/.claude-plugin/plugin.json", "plugins/storybloq/.codex-plugin/plugin.json", ".codex-plugin/plugin.json"];
export const MOD_VERSION_FILE = "plugins/storybloq/hooks/dashboard-view.ts";
const MIN_CONST = /export const ([A-Z_]+_MIN_CLI_VERSION)\s*=\s*"([^"]+)"/g;

const cmpVersion = (a: string, b: string) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
};

export interface VersionInputs {
  readonly version: string;
  readonly bin: string;
  /** Source files carrying *_MIN_CLI_VERSION, as text now and at the previous release (null when absent then). */
  readonly minSources: readonly { file: string; now: string; previous: string | null }[];
  /** V4: the journey fence probe's lines, or the reason it could not run. */
  readonly journeyFence: () => { ok: boolean; detail: string[]; incomplete?: boolean };
  /** V5: the skill marker after a registration-free skill install in the scenario. */
  readonly skillMarker: () => { status: "PASS" | "FAIL" | "INCOMPLETE"; detail: string[] };
}

export function rowVersions(deps: Deps, v: VersionInputs): RowResult {
  const fails: string[] = [];
  const incomplete: string[] = [];
  const ok: string[] = [];
  // V1
  const ver = deps.exec(process.execPath, [v.bin, "--version"], { timeoutMs: 60_000 });
  const printed = ver.stdout.trim().split("\n").at(-1) ?? "";
  const verProblem = exitProblem("--version", ver);
  if (verProblem !== null) (verProblem.status === "FAIL" ? fails : incomplete).push(`V1 ${verProblem.reason} (printed ${JSON.stringify(printed)})`);
  else (printed === v.version ? ok : fails).push(`V1 --version prints ${JSON.stringify(printed)}`);
  // V2
  for (const m of VERSION_MANIFESTS) {
    const t = deps.readText(m);
    if (t === null) incomplete.push(`V2 ${m} missing`);
    else {
      const mv = (JSON.parse(t) as { version?: string }).version;
      (mv === v.version ? ok : fails).push(`V2 ${m} reads ${String(mv)}`);
    }
  }
  const mod = deps.readText(MOD_VERSION_FILE)?.match(/export const MOD_VERSION = "([^"]+)"/)?.[1];
  (mod === v.version ? ok : fails).push(`V2 MOD_VERSION ${String(mod)}`);
  // V3
  for (const src of v.minSources) {
    const prev = new Map<string, string>();
    for (const m of (src.previous ?? "").matchAll(MIN_CONST)) prev.set(m[1]!, m[2]!);
    for (const m of src.now.matchAll(MIN_CONST)) {
      const [, name, value] = m as unknown as [string, string, string];
      if (cmpVersion(value, v.version) > 0) fails.push(`V3 ${name} ${value} exceeds ${v.version}`);
      else if (prev.has(name)) (prev.get(name) === value ? ok : fails).push(`V3 ${name} ${value} (previous release ${prev.get(name)})`);
      else (value === v.version ? ok : fails).push(`V3 ${name} ${value} is new in this release (must equal ${v.version})`);
    }
  }
  // V4
  const fence = v.journeyFence();
  (fence.incomplete ? incomplete : fence.ok ? ok : fails).push(...fence.detail.map((d) => `V4 ${d}`));
  // V5: the skill installed into the scenario HOME with no client binary reachable, so nothing is registered.
  const marker = v.skillMarker();
  (marker.status === "PASS" ? ok : marker.status === "FAIL" ? fails : incomplete).push(...marker.detail.map((d) => `V5 ${d}`));
  // V6
  const val = rowValidate(deps, v.bin);
  (val.status === "PASS" ? ok : val.status === "FAIL" ? fails : incomplete).push(`V6 ${val.detail.join("; ")}`);
  const status = fails.length > 0 ? "FAIL" : incomplete.length > 0 ? "INCOMPLETE" : "PASS";
  return row("R12", status, ...fails.map((f) => `FAIL ${f}`), ...incomplete.map((f) => `INCOMPLETE ${f}`), ...ok);
}

import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInScenario, type Scenario } from "./isolate.js";

/** Each entry's name, type and (for a file) sha256 of its content, sorted. */
export function journeySnapshot(dir: string): string {
  if (!existsSync(dir)) return "";
  return readdirSync(dir, { withFileTypes: true })
    .map((e) => {
      const p = join(dir, e.name);
      const kind = e.isFile() ? "f" : e.isDirectory() ? "d" : e.isSymbolicLink() ? "l" : "o";
      return `${kind} ${e.name} ${kind === "f" ? createHash("sha256").update(readFileSync(p)).digest("hex") : ""}`;
    })
    .sort()
    .join("\n");
}

const nextPatch = (v: string) => {
  const [a, b, c] = v.split(".").map(Number);
  return `${a}.${b}.${(c ?? 0) + 1}`;
};

/**
 * V4 live (plan v5 II.3, M7): in the scenario, a git repository with a team
 * board; `journeyMinCliVersion` written DIRECTLY into the config. At the
 * release version `journey create` succeeds; at the next patch it refuses
 * naming the fix and no journey file changes; `team config set
 * journeyMinCliVersion 9.9.9` is rejected by the running CLI.
 */
export function liveJourneyFence(s: Scenario, bin: string, version: string, stepTimeoutMs = 120_000): () => { ok: boolean; detail: string[]; incomplete?: boolean } {
  return () => {
    const detail: string[] = [];
    // F2: a step that did not exit proves nothing either way (neither success nor refusal).
    const noExit = (what: string, r: { status: number | null; error?: unknown }) => (didNotExit(r) ? { ok: false, incomplete: true, detail: [...detail, `${what} did not exit (timeout, signal or spawn failure)`] } : null);
    const board = mkdtempSync(join(s.root, "fence-board-"));
    const git = (...args: string[]) => spawnSync("git", args, { cwd: board, env: { ...s.env }, encoding: "utf-8" });
    const cli = (...args: string[]) => runInScenario(s, bin, args, { cwd: board, timeoutMs: stepTimeoutMs });
    const gi = git("init", "-q");
    if (didNotExit(gi)) return { ok: false, incomplete: true, detail: [`git init did not run: ${String(gi.error?.message ?? "no exit")}`] };
    if (gi.status !== 0) return { ok: false, detail: [`git init exited ${gi.status}: ${tail((gi.stdout ?? "") + (gi.stderr ?? ""), 2).join(" | ")}`] };
    for (const step of [["init", "--name", "fence"], ["team", "init"]]) {
      const r = cli(...step);
      const ne = noExit(`setup ${step.join(" ")}`, r);
      if (ne) return ne;
      if (r.status !== 0) return { ok: false, detail: [`setup ${step.join(" ")} exited ${String(r.status)}: ${tail(r.stdout + r.stderr, 2).join(" | ")}`] };
    }
    const cfgPath = join(board, ".story", "config.json");
    const setFence = (v: string) => {
      const c = JSON.parse(readFileSync(cfgPath, "utf-8")) as Record<string, unknown>;
      writeFileSync(cfgPath, JSON.stringify({ ...c, journeyMinCliVersion: v }, null, 2) + "\n");
    };
    // E6: names, entry types AND contents, so a refusal that truncates or rewrites a journey is seen.
    const journeys = () => journeySnapshot(join(board, ".story", "journeys"));
    let ok = true;
    setFence(version);
    const a = cli("journey", "create", "--title", "Fence at the release", "--scope", "release");
    const aNe = noExit(`create at ${version}`, a);
    if (aNe) return aNe;
    if (a.status === 0) detail.push(`create at ${version}: succeeded`);
    else {
      ok = false;
      detail.push(`create at ${version}: exited ${String(a.status)}: ${tail(a.stdout + a.stderr, 2).join(" | ")}`);
    }
    const before = journeys();
    const higher = nextPatch(version);
    setFence(higher);
    const b = cli("journey", "create", "--title", "Fence above the release", "--scope", "release");
    const bNe = noExit(`create at ${higher}`, b);
    if (bNe) return bNe;
    // "Naming the fix": the refusal names the fence it read, which is how the CLI tells the reader what to change.
    const refusedNamingFix = b.status !== 0 && (b.stdout + b.stderr).includes(higher);
    if (refusedNamingFix && journeys() === before) detail.push(`create at ${higher}: refused naming the fix, no journey file changed`);
    else {
      ok = false;
      detail.push(`create at ${higher}: exit ${String(b.status)}, journeys ${journeys() === before ? "unchanged" : "CHANGED"}: ${tail(b.stdout + b.stderr, 2).join(" | ")}`);
    }
    const c = cli("team", "config", "set", "journeyMinCliVersion", "9.9.9");
    const cNe = noExit("team config set journeyMinCliVersion 9.9.9", c);
    if (cNe) return cNe;
    if (c.status !== 0) detail.push("team config set journeyMinCliVersion 9.9.9: rejected");
    else {
      ok = false;
      detail.push("team config set journeyMinCliVersion 9.9.9: ACCEPTED");
    }
    return { ok, detail };
  };
}

/** A PATH with only system directories, checked to hold no client binary (so setup cannot register one). */
export const NO_CLIENT_PATH = "/usr/bin:/bin";

/**
 * V5 live: `setup --client claude --skip-hooks` in the scenario with PATH
 * limited to NO_CLIENT_PATH after checking that no `claude` or `codex` is on
 * it. setup then installs the skill files and the marker into the scenario
 * HOME and only prints the manual registration command (measured at 74ee05df:
 * exit 0, no ~/.claude.json). The marker must read the version; any
 * registration trace (~/.claude.json) is a FAIL.
 */
export function liveSkillMarker(s: Scenario, bin: string, version: string, timeoutMs = 120_000): () => { status: "PASS" | "FAIL" | "INCOMPLETE"; detail: string[] } {
  return () => {
    for (const dir of NO_CLIENT_PATH.split(":")) for (const client of ["claude", "codex"]) {
      if (existsSync(join(dir, client))) return { status: "INCOMPLETE", detail: [`${join(dir, client)} exists, so setup could register a client; not run`] };
    }
    const board = mkdtempSync(join(s.root, "skill-board-"));
    const r = spawnSync(process.execPath, [bin, "setup", "--client", "claude", "--skip-hooks"], { cwd: board, env: { ...s.env, PATH: NO_CLIENT_PATH }, encoding: "utf-8", timeout: timeoutMs });
    if (didNotExit(r)) return { status: "INCOMPLETE", detail: [`setup did not exit (timeout, signal or spawn failure): ${String(r.error?.message ?? "")}`] };
    if (r.status !== 0) return { status: "FAIL", detail: [`setup exited ${String(r.status)}: ${tail((r.stdout ?? "") + (r.stderr ?? ""), 2).join(" | ")}`] };
    if (existsSync(join(s.home, ".claude.json"))) return { status: "FAIL", detail: ["setup left a client registration (~/.claude.json) in the scenario"] };
    const markerPath = join(s.home, ".claude", "skills", "story", ".storybloq-version");
    const marker = existsSync(markerPath) ? readFileSync(markerPath, "utf-8").trim() : null;
    if (marker === null) return { status: "FAIL", detail: ["no skill marker after setup"] };
    return marker === version ? { status: "PASS", detail: [`marker reads ${marker}, no registration`] } : { status: "FAIL", detail: [`marker reads ${marker}, not ${version}`] };
  };
}
