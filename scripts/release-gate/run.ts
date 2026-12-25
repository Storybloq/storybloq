/**
 * T-570 gate change (4): the one-command gate (plan v5 Part II), launched by
 * run.mjs:
 *
 *   node scripts/release-gate/run.mjs --phase pre-bump|candidate|registry
 *     [--version 1.20.0] [--report <dir>] [--evidence <dir>] [--force-load]
 *     [--sb1160 <published 1.16.0 cli.js>]
 *     [--allow-registry --candidate-report <final candidate report.json>]
 *
 * Run it in a clean standalone clone equal to origin/main. Exit status: 0
 * only when every required row of the phase is PASS; 1 if any FAIL; 2 if
 * none FAIL but any OWED; 3 if none FAIL or OWED but any INCOMPLETE (also
 * when the gate refuses to start, or ends without a verdict: launch.mjs).
 * PHASE SUCCESS IS NOT RELEASE APPROVAL: release approval is the owner's word
 * after the final candidate report and, for promotion, the registry report
 * for the same digest.
 *
 * The gate NEVER publishes, changes a dist-tag, registers a client, repairs a
 * board, or rewrites a baseline, the accepted-exceptions list or any owner
 * evidence. The registry phase refuses to start without --allow-registry AND a
 * complete passing candidate report (every required candidate row PASS).
 * Reports and owner evidence live OUTSIDE the candidate checkout.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { candidateEvidence, keepTarball, liveRegistryFetcher, probeInstalled, rowPacked, rowRegistry } from "./artifact.js";
import { buildReport, describeTmpdir, renderMarkdown, rowsFor, type GateReport, type Phase, type RowResult } from "./contract.js";
import { ACCEPTED_EXCEPTIONS_FILE, isInside, readAcceptedExceptions, rowOwnerEvidence } from "./evidence.js";
import { liveUpgrade } from "./upgrade-live.js";
import { rowUpgradeSteps } from "./upgrade.js";
import { createScenario, runInScenario, verifyDecoys, type Scenario } from "./isolate.js";
import { adoptGateRoot, recordStatus, systemTempDir, type GateRoot } from "./launch.mjs";
import { liveExceptionContext, liveWholePackage, rowT577 } from "./live.js";
import {
  liveDeps, liveJourneyFence, liveMcpProbe, liveSkillMarker, rowBuild, rowEvalBundle, rowIdentity, rowMcp, rowQuiet, rowReference,
  exitProblem, rowSkillMirror, rowTypecheck, rowValidate, rowVersions, rowWholePackage, type ExecResult, type McpProbe,
} from "./rows.js";

/** The previous release: its version and the commit that released it (there is no v1.16.0 tag). */
export const PREVIOUS_RELEASE = { version: "1.16.0", commit: "f306a191" } as const;
export const PACKAGE_NAME = "@storybloq/storybloq";
/** Files carrying *_MIN_CLI_VERSION constants (V3). */
export const MIN_SOURCES: readonly string[] = ["src/core/team-capabilities.ts", "src/core/journey-write.ts", "src/bus/admin.ts"];

export interface GateOptions {
  readonly phase: Phase;
  readonly version: string;
  readonly pkgDir: string;
  readonly reportDir: string;
  readonly evidenceDir: string;
  readonly forceLoad: boolean;
  readonly sb1160Cli: string | null;
  readonly allowRegistry: boolean;
  readonly candidateReport: GateReport | null;
}

/** Arguments to options, or the reason the gate refuses to start. Reads package.json and the candidate report only. */
export function parseGateArgs(argv: readonly string[], pkgDir: string, home = homedir()): GateOptions | { refused: string } {
  let v: ReturnType<typeof parse>;
  const parse = () => parseArgs({ args: [...argv], options: {
    phase: { type: "string" }, version: { type: "string" }, report: { type: "string" }, evidence: { type: "string" }, "force-load": { type: "boolean" },
    sb1160: { type: "string" }, "allow-registry": { type: "boolean" }, "candidate-report": { type: "string" },
  }, strict: true });
  try {
    v = parse();
  } catch (e) {
    return { refused: (e as Error).message };
  }
  const phase = v.values.phase;
  if (phase !== "pre-bump" && phase !== "candidate" && phase !== "registry") return { refused: "--phase must be pre-bump, candidate or registry" };
  const pkgVersion = (JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf-8")) as { version: string }).version;
  if (phase !== "pre-bump" && !v.values.version) return { refused: `--version is required for the ${phase} phase` };
  const version = v.values.version ?? pkgVersion;
  const evidenceDir = resolve(v.values.evidence ?? join(home, "Developer", "cpm-work", "release-evidence", version));
  const reportDir = resolve(v.values.report ?? join(evidenceDir, "reports"));
  const checkout = resolve(pkgDir, "..");
  if (isInside(evidenceDir, checkout)) return { refused: `the evidence directory ${evidenceDir} is inside the candidate checkout; owner evidence lives outside it` };
  if (isInside(reportDir, checkout)) return { refused: `the report directory ${reportDir} is inside the candidate checkout; reports live outside it` };
  let candidateReport: GateReport | null = null;
  if (phase === "registry") {
    if (v.values["allow-registry"] !== true) return { refused: "the registry phase contacts the npm registry: it needs --allow-registry (the owner's word)" };
    const path = v.values["candidate-report"];
    if (!path || !existsSync(path)) return { refused: "the registry phase needs --candidate-report <the complete passing final candidate report>" };
    try {
      candidateReport = JSON.parse(readFileSync(path, "utf-8")) as GateReport;
    } catch {
      return { refused: `${path} is not a JSON report` };
    }
    const why = candidateEvidence(candidateReport, String(candidateReport?.digest));
    if (why !== null) return { refused: `the candidate report is not a complete pass: ${why}` };
  }
  return { phase, version, pkgDir, reportDir, evidenceDir, forceLoad: v.values["force-load"] === true, sb1160Cli: v.values.sb1160 ?? null, allowRegistry: v.values["allow-registry"] === true, candidateReport };
}

/** Rows that read the build: when R4 did not PASS they are INCOMPLETE, never run against a stale dist. */
export const NEEDS_BUILD = new Set(["R5", "R9", "R10", "R11", "R12"]);
/** Rows that test the INSTALLED artifact: when R11 did not PASS they are INCOMPLETE and never run (slice 2, Q3). */
export const NEEDS_PACKED = new Set(["R16"]);

/**
 * Runs the phase's rows in contract order through `runners`, applying the
 * build dependency, and builds the report. Any runner that throws is
 * INCOMPLETE with its message (never a crash that loses the report).
 */
export async function runGate(phase: Phase, runners: Readonly<Record<string, () => Promise<RowResult> | RowResult>>, meta: { commit: string; digest: () => string | null; isolation: () => readonly string[] }): Promise<GateReport> {
  const results: RowResult[] = [];
  let built = phase === "registry";
  let packed = false;
  for (const spec of rowsFor(phase)) {
    if (NEEDS_PACKED.has(spec.id) && !packed) {
      results.push({ id: spec.id, status: "INCOMPLETE", detail: ["not run: R11 (the packed and installed artifact) did not pass"] });
      continue;
    }
    if (NEEDS_BUILD.has(spec.id) && !built) {
      results.push({ id: spec.id, status: "INCOMPLETE", detail: ["not run: R4 (build) did not pass"] });
      continue;
    }
    const run = runners[spec.id];
    let r: RowResult;
    try {
      r = run ? await run() : { id: spec.id, status: "INCOMPLETE", detail: ["no runner for this row"] };
    } catch (e) {
      r = { id: spec.id, status: "INCOMPLETE", detail: [`the row threw: ${(e as Error).message}`] };
    }
    if (r.id !== spec.id) r = { id: spec.id, status: "INCOMPLETE", detail: [`the runner answered for ${r.id}`] };
    if (spec.id === "R4") built = r.status === "PASS";
    if (spec.id === "R11") packed = r.status === "PASS";
    results.push(r);
  }
  // N4: the protected decoys are checked AFTER every row; a violation is a required FAIL.
  return buildReport({ phase, commit: meta.commit, digest: meta.digest(), results, isolation: meta.isolation() });
}

/** The previous release's copy of a file (null when it did not exist then). */
function previousText(git: (args: readonly string[]) => ExecResult, file: string): string | null {
  const r = git(["show", `${PREVIOUS_RELEASE.commit}:storybloq/${file}`]);
  return r.status === 0 && !r.error ? r.stdout : null;
}

type ProbeResult = Awaited<ReturnType<typeof probeInstalled>>;
const MCP_PREFIX = "MCP on the install: ";

/** The MCP part of a probe of the REGISTRY install, as R9 (null: the probe never ran). */
export function mcpFromProbe(p: ProbeResult | null): RowResult {
  if (p === null) return { id: "R9", status: "INCOMPLETE", detail: ["the registry install was never probed (R14 stopped before the probe)"] };
  const pick = (xs: readonly string[]) => xs.filter((d) => d.startsWith(MCP_PREFIX));
  const [failures, incomplete, detail] = [pick(p.failures), pick(p.incomplete), pick(p.detail)];
  if (failures.length > 0) return { id: "R9", status: "FAIL", detail: failures };
  if (incomplete.length > 0) return { id: "R9", status: "INCOMPLETE", detail: incomplete };
  if (detail.length === 0) return { id: "R9", status: "INCOMPLETE", detail: ["the registry probe reported nothing about MCP"] };
  return { id: "R9", status: "PASS", detail };
}

/**
 * N2: the registry phase's R9 and R14 from ONE registry run. Whichever row
 * runs first starts it; the probe of the registry install is captured
 * structurally and R9 is derived from it, R14 is the run's own row.
 */
export function registryRows(runRegistry: (probe: typeof probeInstalled) => Promise<RowResult>, probe: typeof probeInstalled = probeInstalled): { R9: () => Promise<RowResult>; R14: () => Promise<RowResult> } {
  let once: Promise<{ r14: RowResult; r9: RowResult }> | null = null;
  const go = () =>
    (once ??= (async () => {
      let captured: ProbeResult | null = null;
      const r14 = await runRegistry(async (...a: Parameters<typeof probeInstalled>) => (captured = await probe(...a)));
      return { r14, r9: mcpFromProbe(captured) };
    })());
  return { R9: async () => (await go()).r9, R14: async () => (await go()).r14 };
}

/**
 * N5: R9 on a fresh board only when `init` exited 0 (the shared exit rule);
 * otherwise R9 is FAIL or INCOMPLETE and the probe never starts.
 */
export async function rowMcpOnBoard(init: () => ExecResult, probe: () => Promise<RowResult> | RowResult): Promise<RowResult> {
  const bad = exitProblem("storybloq init on the probe board", init());
  if (bad !== null) return { id: "R9", status: bad.status, detail: [`${bad.reason}; the MCP probe did not start`] };
  return probe();
}

/** The live runners for a phase, all inside scenario `s`. */
export function liveRunners(o: GateOptions, s: Scenario, state: { digest: string | null; longTimeout: string[]; artifact: { path: string; digest: string } | null; install?: { root: string; prefix: string } | null }): Record<string, () => Promise<RowResult> | RowResult> {
  const deps = liveDeps(o.pkgDir, { ...s.env });
  const cli = join(o.pkgDir, "dist", "cli.js");
  const git = (args: readonly string[]) => deps.exec("git", args, { timeoutMs: 60_000 });
  const exceptions = readAcceptedExceptions(deps.readText(ACCEPTED_EXCEPTIONS_FILE));
  const boardDir = join(s.root, `board-${Math.random().toString(36).slice(2, 8)}`);
  const initBoard = (): ExecResult => {
    mkdirSync(boardDir, { recursive: true });
    const r = runInScenario(s, cli, ["init", "--name", "release-gate"], { cwd: boardDir, timeoutMs: 120_000 });
    return { status: r.status, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? ""), ...(r.error ? { error: `${(r.error as NodeJS.ErrnoException).code ?? r.error.name}: ${r.error.message}` } : {}) };
  };
  const registry = registryRows((probe) => {
    // parseGateArgs already refused unless --allow-registry and a complete passing candidate report.
    const report = o.candidateReport!;
    state.digest = report.digest;
    return rowRegistry(s, { fetcher: liveRegistryFetcher({ allowNetwork: "registry" }), name: PACKAGE_NAME, version: o.version, digest: report.digest!, report, latestBeforePromotion: PREVIOUS_RELEASE.version, pkgDir: o.pkgDir, checkout: deps, probe });
  });
  return {
    R1: () => rowQuiet(deps, { forceLoad: o.forceLoad }),
    R2: () => rowIdentity(deps, { phase: o.phase, version: o.phase === "pre-bump" ? undefined : o.version }),
    R3: () => rowTypecheck(deps),
    R4: () => rowBuild(deps),
    R5: () => rowEvalBundle(deps),
    R6: () => {
      if (exceptions.errors.length > 0) return { id: "R6", status: "INCOMPLETE", detail: exceptions.errors };
      if (o.sb1160Cli === null || !existsSync(o.sb1160Cli)) return { id: "R6", status: "INCOMPLETE", detail: ["--sb1160 <the verified published 1.16.0 dist/cli.js> is required (the compatibility rows are required)"] };
      const r = rowWholePackage(liveWholePackage(s, o.pkgDir, { sb1160Cli: o.sb1160Cli }), exceptions.entries, liveExceptionContext(o.pkgDir, o.version));
      state.longTimeout.push(...r.longTimeout);
      return r.row;
    },
    R7: () => rowReference(deps),
    R8: () => rowSkillMirror(deps),
    // Registry phase: R9 is the MCP probe of the REGISTRY install, from the one registry run (N2).
    R9: () => (o.phase === "registry" ? registry.R9() : rowMcpOnBoard(initBoard, () => rowMcp(deps, liveMcpProbe(cli, boardDir, { ...s.env }) as McpProbe))),
    R10: () => rowValidate(deps, cli),
    R11: async () => {
      const r = await rowPacked(s, { pkgDir: o.pkgDir, name: PACKAGE_NAME, version: o.version, checkout: deps });
      state.digest = r.digest;
      state.install = r.install ?? null;
      if (r.row.status !== "PASS" || !r.digest || !r.tarball) return r.row;
      // N3: the checked tarball outlives the scenario: kept in the report directory, its COPY verified against the digest.
      const kept = keepTarball(r.tarball, o.reportDir, r.digest, git(["rev-parse", "HEAD"]).stdout.trim());
      if ("error" in kept) return { id: "R11", status: "FAIL", detail: [...r.row.detail, kept.error] };
      state.artifact = { path: kept.path, digest: r.digest };
      return { ...r.row, detail: [...r.row.detail, `the checked tarball is kept at ${kept.path} (its bytes match ${r.digest.slice(0, 20)}...); upload exactly this file`] };
    },
    R12: () => rowVersions(deps, {
      version: o.version,
      bin: cli,
      minSources: MIN_SOURCES.map((file) => ({ file, now: deps.readText(file) ?? "", previous: previousText(git, file) })),
      journeyFence: liveJourneyFence(s, cli, o.version),
      skillMarker: liveSkillMarker(s, cli, o.version),
    }),
    R13: () => rowT577(git, (file) => liveWholePackage(s, o.pkgDir, { sb1160Cli: o.sb1160Cli ?? "" }).runVitest([file], [])),
    R14: () => registry.R14(),
    R15: () => rowOwnerEvidence(o.evidenceDir, { checkout: resolve(o.pkgDir, ".."), commit: git(["rev-parse", "HEAD"]).stdout.trim(), digest: state.digest, exceptions }),
    R16: async () => {
      if (!state.install) return { id: "R16", status: "INCOMPLETE", detail: ["R11 left no installed candidate"] };
      if (o.sb1160Cli === null) return { id: "R16", status: "INCOMPLETE", detail: ["prerequisite: --sb1160 <the published 1.16.0 dist/cli.js> is required"] };
      const u = liveUpgrade({ s, old: o.sb1160Cli, candidate: join(state.install.root, "dist", "cli.js") });
      return rowUpgradeSteps(u.prereq(), [...u.steps("team"), ...u.steps("ordinary")]);
    },
  };
}

/** The report fields the registry phase reads back; the written file must carry each exactly as in memory. */
export const REPORT_FIELDS = ["phase", "commit", "digest", "rows", "longTimeout", "exitCode", "summary", "isolation", "artifact", "tempRoot"] as const;

/**
 * Writes the report (JSON and Markdown) into the report directory; returns
 * the JSON path. The extras go under their OWN names and can never shadow a
 * report field (P1); the written JSON is read back and every report field
 * compared, so the file is exactly what candidateEvidence was shown.
 */
export function writeReport(dir: string, report: GateReport, extra: { decoys: ReturnType<typeof verifyDecoys> | null; npmVersion: string | null }): string {
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = join(dir, `${report.phase}-${report.commit.slice(0, 10)}-${stamp}`);
  writeFileSync(`${base}.json`, JSON.stringify({ decoyDetails: extra.decoys, npmVersion: extra.npmVersion, ...report }, null, 2) + "\n");
  const back = JSON.parse(readFileSync(`${base}.json`, "utf-8")) as Record<string, unknown>;
  for (const k of REPORT_FIELDS) {
    if (JSON.stringify(back[k]) !== JSON.stringify((report as unknown as Record<string, unknown>)[k])) throw new Error(`the written report's ${k} differs from the report in memory`);
  }
  writeFileSync(`${base}.md`, renderMarkdown(report));
  return `${base}.json`;
}

const notStarted = (why: string): number => {
  process.stderr.write(`release-gate: NOT STARTED: ${why}\n`);
  return 3;
};

/**
 * The gate, inside the temporary directory launch.mjs made for this process (T-570 slice 3, 1b). Taking it over comes
 * first and recording the status in it comes last: that is how launch.mjs knows that the gate started, and that the
 * status this process ends with is its verdict. What becomes of the directory afterwards is launch.mjs's part.
 * `system`, `limit` and `runners` are for the tests.
 */
export async function main(argv: readonly string[], pkgDir: string, opts: { system?: ReturnType<typeof systemTempDir>; limit?: number; runners?: typeof liveRunners } = {}): Promise<number> {
  const gateRoot = adoptGateRoot(process.env, opts.system, opts.limit);
  // Not this gate's directory, so nothing is recorded in it.
  if ("refused" in gateRoot) return notStarted(gateRoot.refused);
  return recordStatus(gateRoot, await runInRoot(argv, pkgDir, gateRoot, opts.runners ?? liveRunners));
}

/** The gate's own refusals, or the phase. */
async function runInRoot(argv: readonly string[], pkgDir: string, gateRoot: GateRoot, runners: typeof liveRunners): Promise<number> {
  const o = parseGateArgs(argv, pkgDir);
  if ("refused" in o) return notStarted(o.refused);
  let s: Scenario;
  try {
    s = createScenario(`gate-${o.phase}`, process.env, { gateRoot });
  } catch (e) {
    return notStarted(`no scenario could be made in ${gateRoot.root}: ${(e as Error).message}`);
  }
  process.stdout.write(`release-gate: temporary root ${gateRoot.root} (removed when the gate returns; LEFT on a signal or kill: then remove it by hand once no child remains)\n`);
  process.stdout.write(`release-gate: ${describeTmpdir(gateRoot)}\n`);
  return runPhase(o, pkgDir, s, gateRoot, runners);
}

async function runPhase(o: GateOptions, pkgDir: string, s: Scenario, tempRoot: GateRoot, runners: typeof liveRunners): Promise<number> {
  const state = { digest: null as string | null, longTimeout: [] as string[], artifact: null as { path: string; digest: string } | null };
  const deps = liveDeps(pkgDir, { ...s.env });
  const commit = deps.exec("git", ["rev-parse", "HEAD"]).stdout.trim();
  let decoys: ReturnType<typeof verifyDecoys> | null = null;
  const report = await runGate(o.phase, runners(o, s, state), { commit, digest: () => state.digest, isolation: () => (decoys = verifyDecoys(s)).failures });
  const full: GateReport = { ...report, longTimeout: [...state.longTimeout], artifact: state.artifact, tempRoot };
  const npm = deps.exec(process.execPath, [join(process.execPath, "..", "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"), "--version"]);
  const path = writeReport(o.reportDir, full, { decoys, npmVersion: npm.status === 0 ? npm.stdout.trim() : null });
  process.stdout.write(renderMarkdown(full) + `\nreport: ${path}\n${full.summary}\n`);
  return full.exitCode;
}
