/**
 * T-570 release gate, change 1: accepted exceptions.
 *
 * An exception lets a RECLASSIFIED file (timeouts only, then a complete
 * successful rerun: see classify.ts fileVerdict) satisfy the gate. It never
 * applies to a blocking file: exhausting the reruns with timeouts stays
 * blocking whatever this list says. Matching is per failed TEST and signature,
 * never a whole file. An entry expires at the next release, and a changed test
 * file fingerprint or a closed issue makes it stale (OWED). Missing
 * prerequisites are never matched.
 *
 * Pure: the caller supplies the file fingerprints and the issue-status lookup.
 *
 * File identity: an entry's `file` is PACKAGE-RELATIVE with "/" separators
 * (e.g. "test/tooling/x.test.ts"), so one list holds in every clone. The
 * Vitest JSON report names each file by its ABSOLUTE path, and the gate keeps
 * that name everywhere else (the collected list, the expected-file check, the
 * reruns), so the report-to-entry mapping happens in exactly ONE place:
 * applyExceptions, through packageRelative and the context's packageDir. A
 * report file outside the package maps to nothing and matches no entry. The
 * fingerprint lookup takes the same package-relative path.
 */

import { isAbsolute, relative, sep } from "node:path";
import { isPrerequisiteSignature, type FileVerdict } from "./classify.js";

export interface ExceptionEntry {
  readonly file: string;
  readonly test: string;
  readonly signature: string;
  readonly issue: string;
  readonly rationale: string;
  readonly acceptedBy: string;
  /** The release this entry is scoped to, e.g. "1.20.0". */
  readonly release: string;
  /** sha256 (hex) of the test file when the entry was accepted. */
  readonly fingerprint: string;
}

export interface ExceptionContext {
  /** The release being gated. */
  readonly release: string;
  /** The package directory the report's absolute file paths are under (the candidate clone's storybloq/). */
  readonly packageDir: string;
  /** sha256 (hex) of each test file now, by its PACKAGE-RELATIVE path (an entry's `file`). */
  readonly fingerprintOf: (file: string) => string | undefined;
  /** The issue's status, or undefined when it cannot be read. */
  readonly issueStatus: (issue: string) => "open" | "inprogress" | "resolved" | "closed" | undefined;
}

export type ExceptionOutcome =
  | { readonly kind: "accepted"; readonly entries: readonly ExceptionEntry[] }
  | { readonly kind: "owed"; readonly reasons: readonly string[] }
  | { readonly kind: "not-applicable"; readonly reason: string };

/** A package-relative entry path: no leading "/", no backslash, no "." or ".." segment, no empty segment. */
export function isPackageRelative(file: string): boolean {
  if (file === "" || file.startsWith("/") || file.includes("\\") || isAbsolute(file)) return false;
  return file.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/** A report file's package-relative path with "/" separators, or undefined when it is not inside `packageDir`. */
export function packageRelative(packageDir: string, file: string): string | undefined {
  if (!isAbsolute(file)) return isPackageRelative(file) ? file : undefined;
  const rel = relative(packageDir, file);
  if (rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return undefined;
  const posix = rel.split(sep).join("/");
  return isPackageRelative(posix) ? posix : undefined;
}

const REQUIRED: readonly (keyof ExceptionEntry)[] = ["file", "test", "signature", "issue", "rationale", "acceptedBy", "release", "fingerprint"];

/** Validates the parsed exceptions file; a malformed list is an error, never an empty list. */
export function parseExceptions(raw: unknown): { entries: ExceptionEntry[]; errors: string[] } {
  const errors: string[] = [];
  const entries: ExceptionEntry[] = [];
  const list = (raw as { exceptions?: unknown } | null)?.exceptions;
  if (!Array.isArray(list)) return { entries, errors: ["exceptions file: no exceptions array"] };
  list.forEach((e, i) => {
    const o = e as Record<string, unknown> | null;
    const missing = REQUIRED.filter((k) => o === null || typeof o !== "object" || typeof o[k] !== "string" || (o[k] as string).trim() === "");
    if (missing.length > 0) errors.push(`exceptions[${i}]: missing ${missing.join(", ")}`);
    else if (!isPackageRelative(o!.file as string)) errors.push(`exceptions[${i}]: file must be package-relative (e.g. test/tooling/x.test.ts), not ${JSON.stringify(o!.file)}`);
    else if (isPrerequisiteSignature(o!.signature as string)) errors.push(`exceptions[${i}]: a missing prerequisite can never be an exception`);
    else entries.push(o as unknown as ExceptionEntry);
  });
  return { entries, errors };
}

function staleness(entry: ExceptionEntry, ctx: ExceptionContext): string | undefined {
  if (entry.release !== ctx.release) return `scoped to ${entry.release}, gating ${ctx.release}: re-review needed`;
  const now = ctx.fingerprintOf(entry.file);
  if (now === undefined) return `test file fingerprint unavailable`;
  if (now !== entry.fingerprint) return `test file changed since acceptance`;
  const status = ctx.issueStatus(entry.issue);
  if (status === undefined) return `issue ${entry.issue} unreadable`;
  if (status === "resolved" || status === "closed") return `issue ${entry.issue} is ${status}`;
  return undefined;
}

/**
 * Decides whether a file verdict is satisfied by the exception list. Only a
 * "reclassified" verdict can be accepted; every timeout failure it saw must
 * match a live entry by file, test and signature.
 */
export function applyExceptions(verdict: FileVerdict, entries: readonly ExceptionEntry[], ctx: ExceptionContext): ExceptionOutcome {
  if (verdict.outcome !== "reclassified") return { kind: "not-applicable", reason: `outcome is ${verdict.outcome}` };
  const reasons: string[] = [];
  const used: ExceptionEntry[] = [];
  for (const f of verdict.failures) {
    if (f.test === null || f.kind === "blocking" || isPrerequisiteSignature(f.signature)) {
      reasons.push(`${f.test ?? "file-level"}: not an exceptionable failure`);
      continue;
    }
    const file = packageRelative(ctx.packageDir, f.file);
    const entry = file === undefined ? undefined : entries.find((e) => e.file === file && e.test === f.test && e.signature === f.signature);
    if (entry === undefined) {
      reasons.push(`${f.test}: no accepted exception for "${f.signature}"`);
      continue;
    }
    const stale = staleness(entry, ctx);
    if (stale !== undefined) reasons.push(`${f.test}: ${stale}`);
    else if (!used.includes(entry)) used.push(entry);
  }
  return reasons.length > 0 ? { kind: "owed", reasons } : { kind: "accepted", entries: used };
}
