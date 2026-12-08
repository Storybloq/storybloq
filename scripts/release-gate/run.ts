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
 * when the gate refuses to start). PHASE SUCCESS IS NOT RELEASE APPROVAL:
 * release approval is the owner's word after the final candidate report and,
 * for promotion, the registry report for the same digest.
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
import { candidateEvidence, liveRegistryFetcher, rowPacked, rowRegistry } from "./artifact.js";
import { buildReport, renderMarkdown, rowsFor, type GateReport, type Phase, type RowResult } from "./contract.js";
import { ACCEPTED_EXCEPTIONS_FILE, isInside, readAcceptedExceptions, rowOwnerEvidence, rowUpgrade } from "./evidence.js";
import { createScenario, disposeScenario, runInScenario, verifyDecoys, type Scenario } from "./isolate.js";
import { liveExceptionContext, liveWholePackage, rowT577 } from "./live.js";
import {
  liveDeps, liveJourneyFence, liveMcpProbe, liveSkillMarker, rowBuild, rowEvalBundle, rowIdentity, rowMcp, rowQuiet, rowReference,
  rowSkillMirror, rowTypecheck, rowValidate, rowVersions, rowWholePackage, type ExecResult,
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

/**
 * Runs the phase's rows in contract order through `runners`, applying the
 * build dependency, and builds the report. Any runner that throws is
 * INCOMPLETE with its message (never a crash that loses the report).
 */
export async function runGate(phase: Phase, runners: Readonly<Record<string, () => Promise<RowResult> | RowResult>>, meta: { commit: string; digest: () => string | null }): Promise<GateReport> {
  const results: RowResult[] = [];
  let built = phase === "registry";
  for (const spec of rowsFor(phase)) {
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
    results.push(r);
  }
  return buildReport({ phase, commit: meta.commit, digest: meta.digest(), results });
}

/** The previous release's copy of a file (null when it did not exist then). */
function previousText(git: (args: readonly string[]) => ExecResult, file: string): string | null {
  const r = git(["show", `${PREVIOUS_RELEASE.commit}:storybloq/${file}`]);
  return r.status === 0 && !r.error ? r.stdout : null;
}

/** The live runners for a phase, all inside scenario `s`. */
export function liveRunners(o: GateOptions, s: Scenario, state: { digest: string | null; longTimeout: string[] }): Record<string, () => Promise<RowResult> | RowResult> {
  const deps = liveDeps(o.pkgDir, { ...s.env });
  const cli = join(o.pkgDir, "dist", "cli.js");
  const git = (args: readonly string[]) => deps.exec("git", args, { timeoutMs: 60_000 });
  const exceptions = readAcceptedExceptions(deps.readText(ACCEPTED_EXCEPTIONS_FILE));
  const board = () => {
    const dir = join(s.root, `board-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(dir, { recursive: true });
    runInScenario(s, cli, ["init", "--name", "release-gate"], { cwd: dir, timeoutMs: 120_000 });
    return dir;
  };
  let r14: RowResult | null = null;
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
    R9: async () => {
      if (o.phase === "registry") {
        // In the registry phase R9 is the MCP probe R14 runs on the REGISTRY install.
        const line = r14?.detail.find((d) => d.includes("MCP on the install"));
        if (!r14 || !line) return { id: "R9", status: "INCOMPLETE", detail: ["R14 did not reach the MCP probe on the registry install"] };
        return { id: "R9", status: line.startsWith("FAIL") ? "FAIL" : line.startsWith("INCOMPLETE") ? "INCOMPLETE" : "PASS", detail: [line] };
      }
      return rowMcp(deps, liveMcpProbe(cli, board(), { ...s.env }));
    },
    R10: () => rowValidate(deps, cli),
    R11: async () => {
      const r = await rowPacked(s, { pkgDir: o.pkgDir, name: PACKAGE_NAME, version: o.version, checkout: deps });
      state.digest = r.digest;
      return r.row;
    },
    R12: () => rowVersions(deps, {
      version: o.version,
      bin: cli,
      minSources: MIN_SOURCES.map((file) => ({ file, now: deps.readText(file) ?? "", previous: previousText(git, file) })),
      journeyFence: liveJourneyFence(s, cli, o.version),
      skillMarker: liveSkillMarker(s, cli, o.version),
    }),
    R13: () => rowT577(git, (file) => liveWholePackage(s, o.pkgDir, { sb1160Cli: o.sb1160Cli ?? "" }).runVitest([file], [])),
    R14: async () => {
      // parseGateArgs already refused unless --allow-registry and a complete passing candidate report.
      const report = o.candidateReport!;
      r14 = await rowRegistry(s, { fetcher: liveRegistryFetcher({ allowNetwork: "registry" }), name: PACKAGE_NAME, version: o.version, digest: report.digest!, report, latestBeforePromotion: PREVIOUS_RELEASE.version, pkgDir: o.pkgDir, checkout: deps });
      state.digest = report.digest;
      return r14;
    },
    R15: () => rowOwnerEvidence(o.evidenceDir, { checkout: resolve(o.pkgDir, ".."), commit: git(["rev-parse", "HEAD"]).stdout.trim(), digest: state.digest, exceptions }),
    R16: () => rowUpgrade(),
  };
}

/** Writes the report (JSON and Markdown) into the report directory; returns the JSON path. */
export function writeReport(dir: string, report: GateReport, extra: { decoys: ReturnType<typeof verifyDecoys>; npmVersion: string | null }): string {
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = join(dir, `${report.phase}-${report.commit.slice(0, 10)}-${stamp}`);
  writeFileSync(`${base}.json`, JSON.stringify({ ...report, isolation: extra.decoys, npmVersion: extra.npmVersion }, null, 2) + "\n");
  writeFileSync(`${base}.md`, renderMarkdown(report));
  return `${base}.json`;
}

export async function main(argv: readonly string[], pkgDir: string): Promise<number> {
  const o = parseGateArgs(argv, pkgDir);
  if ("refused" in o) {
    process.stderr.write(`release-gate: NOT STARTED: ${o.refused}\n`);
    return 3;
  }
  const s = createScenario(`gate-${o.phase}`);
  try {
    const state = { digest: null as string | null, longTimeout: [] as string[] };
    const deps = liveDeps(pkgDir, { ...s.env });
    const commit = deps.exec("git", ["rev-parse", "HEAD"]).stdout.trim();
    const report = await runGate(o.phase, liveRunners(o, s, state), { commit, digest: () => state.digest });
    const full: GateReport = { ...report, longTimeout: [...state.longTimeout] };
    const npm = deps.exec(process.execPath, [join(process.execPath, "..", "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"), "--version"]);
    const path = writeReport(o.reportDir, full, { decoys: verifyDecoys(s), npmVersion: npm.status === 0 ? npm.stdout.trim() : null });
    process.stdout.write(renderMarkdown(full) + `\nreport: ${path}\n${full.summary}\n`);
    return full.exitCode;
  } finally {
    disposeScenario(s);
  }
}
