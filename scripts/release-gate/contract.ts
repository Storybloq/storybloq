/**
 * T-570 release gate, change 1: the row, report and exit contract.
 *
 * A row has an id, the phases it belongs to, whether it is required, and one
 * result: PASS, FAIL, OWED (needs a person: the pen or the owner) or
 * INCOMPLETE (evidence missing or not yet produced). The exit status is 0 only
 * when every required row of the phase is PASS; otherwise 1 when any required
 * row FAILs, 2 when none fails but any is OWED, 3 when the rest is INCOMPLETE.
 * A required row with no result at all is INCOMPLETE. Phase success is not
 * release approval, and the report says so.
 *
 * Pure: the runner (change 2) produces the results.
 */

import type { FileVerdict } from "./classify.js";
import { applyExceptions, type ExceptionContext, type ExceptionEntry } from "./exceptions.js";
import type { GateRoot } from "./launch.mjs";

export type Phase = "pre-bump" | "candidate" | "registry";
export type RowStatus = "PASS" | "FAIL" | "OWED" | "INCOMPLETE";

export interface RowSpec {
  readonly id: string;
  readonly title: string;
  readonly phases: readonly Phase[];
  readonly required: boolean;
}

export interface RowResult {
  readonly id: string;
  readonly status: RowStatus;
  readonly detail: readonly string[];
}

export interface GateReport {
  readonly phase: Phase;
  readonly commit: string;
  readonly digest: string | null;
  readonly rows: readonly (RowSpec & RowResult)[];
  /** Tests that needed the long timeouts, named every time. */
  readonly longTimeout: readonly string[];
  readonly exitCode: 0 | 1 | 2 | 3;
  readonly summary: string;
  /** N4: protected-decoy violations seen in the run's scenario; any makes the report a FAIL and unacceptable as evidence. */
  readonly isolation?: readonly string[];
  /** N3: the checked tarball kept outside the checkout, by path, with its digest. */
  readonly artifact?: { readonly path: string; readonly digest: string } | null;
  /** T-570 slice 3 (1b): the directory the run kept its files in, and the suite's TMPDIR there. */
  readonly tempRoot?: GateRoot;
}

/** One line on the suite's TMPDIR and the inherited one, for the run's header and the Markdown report. */
export function describeTmpdir(t: GateRoot): string {
  const inherited = t.inherited === null ? "not set" : t.inherited === "" ? "empty" : JSON.stringify(t.inherited);
  return `TMPDIR for the suite: ${t.tmpdir} (${t.bytes} bytes, at most ${t.limit}); inherited TMPDIR, never used: ${inherited}`;
}

/** The rows of plan v5 II.2; R16 stays INCOMPLETE until the upgrade rows (slice 2) land. */
export const ROWS: readonly RowSpec[] = [
  { id: "R1", title: "quiet machine", phases: ["pre-bump", "candidate", "registry"], required: true },
  { id: "R2", title: "candidate identity", phases: ["pre-bump", "candidate", "registry"], required: true },
  { id: "R3", title: "typecheck against baseline", phases: ["pre-bump", "candidate"], required: true },
  { id: "R4", title: "build", phases: ["pre-bump", "candidate"], required: true },
  { id: "R5", title: "evaluation bundle", phases: ["pre-bump", "candidate"], required: true },
  { id: "R6", title: "whole package", phases: ["pre-bump", "candidate"], required: true },
  { id: "R7", title: "reference page size", phases: ["pre-bump", "candidate"], required: true },
  { id: "R8", title: "skill mirror", phases: ["pre-bump", "candidate"], required: true },
  { id: "R9", title: "MCP inventory and payload", phases: ["pre-bump", "candidate", "registry"], required: true },
  { id: "R10", title: "validate", phases: ["pre-bump", "candidate"], required: true },
  { id: "R11", title: "pack and installed artifact", phases: ["candidate"], required: true },
  { id: "R12", title: "version checks", phases: ["candidate"], required: true },
  { id: "R13", title: "T-577 dependency", phases: ["pre-bump", "candidate"], required: true },
  { id: "R14", title: "registry artifact", phases: ["registry"], required: true },
  { id: "R15", title: "owner evidence", phases: ["candidate"], required: true },
  { id: "R16", title: "upgrade rows", phases: ["candidate"], required: true },
];

export function rowsFor(phase: Phase, rows: readonly RowSpec[] = ROWS): RowSpec[] {
  return rows.filter((r) => r.phases.includes(phase));
}

export function exitCodeOf(statuses: readonly RowStatus[]): 0 | 1 | 2 | 3 {
  if (statuses.includes("FAIL")) return 1;
  if (statuses.includes("OWED")) return 2;
  if (statuses.includes("INCOMPLETE")) return 3;
  return 0;
}

export function buildReport(input: {
  phase: Phase;
  commit: string;
  digest?: string | null;
  results: readonly RowResult[];
  longTimeout?: readonly string[];
  rows?: readonly RowSpec[];
  isolation?: readonly string[];
}): GateReport {
  const specs = rowsFor(input.phase, input.rows);
  const byId = new Map<string, RowResult>();
  for (const r of input.results) {
    if (byId.has(r.id)) throw new Error(`duplicate result for row ${r.id}`);
    if (!specs.some((s) => s.id === r.id)) throw new Error(`row ${r.id} is not part of phase ${input.phase}`);
    byId.set(r.id, r);
  }
  const rows = specs.map((s) => ({ ...s, ...(byId.get(s.id) ?? { id: s.id, status: "INCOMPLETE" as const, detail: ["no result recorded"] }) }));
  const isolation = [...(input.isolation ?? [])];
  // N4: an isolation violation is a required FAIL whatever the rows say.
  const exitCode = isolation.length > 0 ? 1 : exitCodeOf(rows.filter((r) => r.required).map((r) => r.status));
  const count = (st: RowStatus) => rows.filter((r) => r.required && r.status === st).length;
  const summary =
    isolation.length > 0
      ? `phase ${input.phase}: FAILED isolation (${isolation.length} protected decoy(s) changed): ${isolation.join("; ")}`
      : exitCode === 0
      ? `phase ${input.phase}: every required row passed (phase success, not release approval)`
      : `phase ${input.phase}: NOT PASSED (${count("FAIL")} fail, ${count("OWED")} owed, ${count("INCOMPLETE")} incomplete)`;
  return { phase: input.phase, commit: input.commit, digest: input.digest ?? null, rows, longTimeout: [...(input.longTimeout ?? [])], exitCode, summary, isolation };
}

/**
 * The whole-package row (R6) from every file's verdict: any blocking file
 * FAILs; any reclassified file without live exceptions for all its failures
 * is OWED; otherwise PASS. Tests that needed the long timeouts are returned
 * for the report.
 */
export function packageRow(verdicts: readonly FileVerdict[], entries: readonly ExceptionEntry[], ctx: ExceptionContext): { row: RowResult; longTimeout: string[] } {
  const detail: string[] = [];
  const longTimeout: string[] = [];
  let fail = false;
  let owed = false;
  if (verdicts.length === 0) return { row: { id: "R6", status: "INCOMPLETE", detail: ["no file verdicts"] }, longTimeout };
  for (const v of verdicts) {
    if (v.outcome === "pass") continue;
    if (v.outcome === "blocking") {
      fail = true;
      detail.push(`BLOCKING ${v.file}: ${v.reason}`);
      continue;
    }
    if (v.longTimeout) for (const f of v.failures) if (f.test !== null) longTimeout.push(`${v.file} > ${f.test}`);
    const ex = applyExceptions(v, entries, ctx);
    if (ex.kind === "accepted") detail.push(`accepted ${v.file}: ${ex.entries.map((e) => `${e.test} (${e.issue})`).join("; ")}`);
    else {
      owed = true;
      detail.push(`OWED ${v.file}: ${ex.kind === "owed" ? ex.reasons.join("; ") : ex.reason}`);
    }
  }
  const status: RowStatus = fail ? "FAIL" : owed ? "OWED" : "PASS";
  return { row: { id: "R6", status, detail }, longTimeout: [...new Set(longTimeout)] };
}

export function renderMarkdown(report: GateReport): string {
  const lines = [
    `# Release gate: ${report.phase}`,
    "",
    `Commit ${report.commit}${report.digest ? `, tarball sha512 ${report.digest}` : ""}.`,
    "",
    "| Row | Check | Required | Result |",
    "|---|---|---|---|",
    ...report.rows.map((r) => `| ${r.id} | ${r.title} | ${r.required ? "yes" : "no"} | ${r.status} |`),
    "",
  ];
  for (const r of report.rows) if (r.detail.length > 0) lines.push(`- ${r.id}: ${r.detail.join("; ")}`);
  if (report.tempRoot) lines.push("", `Temporary root ${report.tempRoot.root}: removed after the gate returns, or a line on stderr says why not; left when a signal ends the run. ${describeTmpdir(report.tempRoot)}.`);
  lines.push("", `Long timeouts needed: ${report.longTimeout.length === 0 ? "none" : report.longTimeout.join(", ")}`, "", report.summary, "");
  return lines.join("\n");
}
