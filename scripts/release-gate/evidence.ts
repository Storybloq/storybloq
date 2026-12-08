/**
 * T-570 gate change (4): owner evidence (R15), the accepted-exceptions file
 * reader, and the slice-2 placeholder (R16).
 *
 * OWNER EVIDENCE lives OUTSIDE the candidate checkout (plan I.2 step 4:
 * `~/Developer/cpm-work/release-evidence/<version>/`), one JSON file per item,
 * written by the owner. The gate only READS it. Each item binds the candidate
 * COMMIT and the tarball DIGEST; an item naming another commit or digest is
 * invalidated (any change to the candidate restarts the evidence). Items:
 * - the four real-client checks (plan I.5), each on Claude Code AND Codex:
 *   `client-check-<1..4>-claude-code`, `client-check-<1..4>-codex`;
 * - `real-board-upgrade`, the owner-authorised real-board upgrade result (I.6);
 * - `exception-acceptances`, only when the accepted-exceptions list is not
 *   empty: the owner's acceptance of exactly that list, bound by its sha256.
 *
 * Item shape: { "kind", "commit" (full sha), "digest" (sha512-...),
 * "outcome": "pass" | "fail", "recordedBy", "recordedAt", "detail"?,
 * "exceptionsSha256"? }. Missing or stale: OWED. Malformed: INCOMPLETE.
 * outcome "fail": FAIL.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, isAbsolute, sep } from "node:path";
import type { RowResult } from "./contract.js";
import { parseExceptions, type ExceptionEntry } from "./exceptions.js";

export const CLIENTS = ["claude-code", "codex"] as const;
export const CLIENT_CHECK_KINDS: readonly string[] = [1, 2, 3, 4].flatMap((n) => CLIENTS.map((c) => `client-check-${n}-${c}`));
export const REAL_BOARD_KIND = "real-board-upgrade";
export const EXCEPTIONS_KIND = "exception-acceptances";

export const ACCEPTED_EXCEPTIONS_FILE = "scripts/release-gate/accepted-exceptions.json";

/** The real path of `p`: symlinks resolved for the longest existing prefix, the rest appended. */
export function realish(p: string): string {
  let head = resolve(p);
  const rest: string[] = [];
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) break;
    rest.unshift(basename(head));
    head = parent;
  }
  return join(existsSync(head) ? realpathSync(head) : head, ...rest);
}

/**
 * True when `inner` is `outer` or inside it, by REAL path (N1): symlinks are
 * resolved on both sides, and only "..", or ".." followed by a separator, is
 * outside (a child named "..evidence" is inside).
 */
export function isInside(inner: string, outer: string): boolean {
  const rel = relative(realish(outer), realish(inner));
  if (rel === "") return true;
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return false;
  return true;
}

export const sha256 = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");

/**
 * The accepted-exceptions file: `{ "exceptions": [...] }`. An empty list is
 * valid; a missing file, unparseable JSON or any malformed entry is an error
 * (the caller blocks on it). Returns the file's sha256 for the acceptance binding.
 */
export function readAcceptedExceptions(text: string | null): { entries: ExceptionEntry[]; errors: string[]; sha256: string | null } {
  if (text === null) return { entries: [], errors: [`${ACCEPTED_EXCEPTIONS_FILE} is missing`], sha256: null };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { entries: [], errors: [`${ACCEPTED_EXCEPTIONS_FILE} is not JSON`], sha256: null };
  }
  const parsed = parseExceptions(raw);
  return { ...parsed, sha256: sha256(text) };
}

export interface EvidenceItem {
  readonly kind: string;
  readonly commit: string;
  readonly digest: string;
  readonly outcome: "pass" | "fail";
  readonly recordedBy: string;
  readonly recordedAt: string;
  readonly detail?: string;
  readonly exceptionsSha256?: string;
}

function parseItem(text: string, kind: string): EvidenceItem | string {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return "not JSON";
  }
  if (o === null || typeof o !== "object") return "not an object";
  for (const k of ["kind", "commit", "digest", "outcome", "recordedBy", "recordedAt"]) if (typeof o[k] !== "string" || (o[k] as string).trim() === "") return `missing ${k}`;
  if (o.kind !== kind) return `kind ${String(o.kind)} in the file for ${kind}`;
  if (o.outcome !== "pass" && o.outcome !== "fail") return `outcome ${String(o.outcome)} is not pass or fail`;
  if (!/^[0-9a-f]{40}$/.test(o.commit as string)) return "commit is not a full sha";
  if (!(o.digest as string).startsWith("sha512-")) return "digest is not sha512";
  return o as unknown as EvidenceItem;
}

/**
 * R15. `dir` must be outside `checkout`. Reads `<dir>/<kind>.json` for every
 * required kind; never writes.
 */
export function rowOwnerEvidence(dir: string, ctx: { checkout: string; commit: string; digest: string | null; exceptions: { entries: readonly ExceptionEntry[]; sha256: string | null } }): RowResult {
  if (isInside(dir, ctx.checkout)) return { id: "R15", status: "FAIL", detail: [`the evidence directory ${dir} is inside the candidate checkout; owner evidence must live outside it`] };
  if (ctx.digest === null) return { id: "R15", status: "INCOMPLETE", detail: ["no tarball digest (R11 did not produce one), so no evidence can be bound"] };
  const kinds = [...CLIENT_CHECK_KINDS, REAL_BOARD_KIND, ...(ctx.exceptions.entries.length > 0 ? [EXCEPTIONS_KIND] : [])];
  const owed: string[] = [];
  const malformed: string[] = [];
  const failed: string[] = [];
  const ok: string[] = [];
  const present = existsSync(dir) ? new Set(readdirSync(dir)) : new Set<string>();
  for (const kind of kinds) {
    if (!present.has(`${kind}.json`)) {
      owed.push(`${kind}: no evidence`);
      continue;
    }
    // N1: each evidence FILE is checked by its real path too; a link into the checkout is refused.
    if (isInside(join(dir, `${kind}.json`), ctx.checkout)) return { id: "R15", status: "FAIL", detail: [`the evidence file ${kind}.json resolves inside the candidate checkout; owner evidence must live outside it`] };
    const item = parseItem(readFileSync(join(dir, `${kind}.json`), "utf-8"), kind);
    if (typeof item === "string") malformed.push(`${kind}: malformed (${item})`);
    else if (item.commit !== ctx.commit || item.digest !== ctx.digest) owed.push(`${kind}: invalidated (recorded for ${item.commit.slice(0, 10)} / ${item.digest.slice(0, 20)}..., the candidate is ${ctx.commit.slice(0, 10)} / ${ctx.digest.slice(0, 20)}...)`);
    else if (kind === EXCEPTIONS_KIND && item.exceptionsSha256 !== ctx.exceptions.sha256) owed.push(`${kind}: invalidated (the accepted-exceptions file changed since the acceptance)`);
    else if (item.outcome === "fail") failed.push(`${kind}: the owner recorded a failure${item.detail ? `: ${item.detail}` : ""}`);
    else ok.push(`${kind}: pass (${item.recordedBy}, ${item.recordedAt})`);
  }
  if (ctx.exceptions.entries.length === 0) ok.push(`${EXCEPTIONS_KIND}: not required (the accepted-exceptions list is empty)`);
  const status = failed.length > 0 ? "FAIL" : malformed.length > 0 ? "INCOMPLETE" : owed.length > 0 ? "OWED" : "PASS";
  return { id: "R15", status, detail: [...failed.map((d) => `FAIL ${d}`), ...malformed.map((d) => `INCOMPLETE ${d}`), ...owed.map((d) => `OWED ${d}`), ...ok] };
}

/** R16 until plan Part III (slice 2) lands. */
export const rowUpgrade = (): RowResult => ({ id: "R16", status: "INCOMPLETE", detail: ["the slice-2 upgrade rows (plan Part III) are not built; this row stays INCOMPLETE until they land"] });
