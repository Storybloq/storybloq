/**
 * Command hygiene patterns (home path, private IPv4, socket path), shared by
 * land and receipt add (C-v4.1 3.1: moved from land.ts, unchanged).
 */

export interface HygienePattern {
  readonly name: string;
  readonly test: (line: string) => boolean;
}

const HOME_PATH = /\/(?:Users|home)\/[^/\r\n]+/;
/** The rest of a path: up to whitespace, a quote, a closing bracket, a comma, a semicolon or an angle bracket. */
const PATH_TAIL = String.raw`[^\s"'\x60)\]},;<>]*`;
/**
 * The path forms redacted, each anchored so a relative path or a URL is left
 * alone: the character before must not be a word character (a URL's host
 * path, `a/b`), a dot (`./x`, `../x`) or a slash (a URL's `//`).
 */
const PATH_FORMS: readonly RegExp[] = [
  // UNC: \\host\share...
  new RegExp(String.raw`(^|[^\w\\])\\\\[^\s\\"'\x60]+\\${PATH_TAIL}`, "g"),
  // Windows drive: C:\x or C:/x
  new RegExp(String.raw`(^|[^\w])[A-Za-z]:[\\/]${PATH_TAIL}`, "g"),
  // Home-relative: ~/x or ~\x
  new RegExp(String.raw`(^|[^\w./~\\-])~[\\/]${PATH_TAIL}`, "g"),
  // POSIX absolute: /x, not a URL's //
  new RegExp(String.raw`(^|[^\w./~\\-])\/(?!\/)${PATH_TAIL}`, "g"),
];

/**
 * ISS-1434 V1: `<root>/x` becomes `x` and `<root>` becomes `.`, then any other
 * path in a listed form becomes `<path>`. For text this code composes from a
 * loader message, and for every string on a watch Markdown line.
 *
 * BEST EFFORT, by ruling (ISS-1434 P1): the forms redacted are exactly the
 * tested list above (POSIX absolute, home-relative, Windows drive, UNC), with
 * URLs left alone. It is not a promise that no path-like text can ever appear.
 * What mdField GUARANTEES is single-line, capped, Markdown-escaped output for
 * every string; the control at the source is the write-time hygiene warning
 * (ISS-1481).
 */
export function redactAbsolutePaths(text: string, roots: readonly string[] = []): string {
  let t = text;
  for (const r of [...roots].sort((a, b) => b.length - a.length)) if (r.length > 1) t = t.split(`${r}/`).join("").split(r).join(".");
  for (const re of PATH_FORMS) t = t.replace(re, "$1<path>");
  return t;
}
const SOCKET_PATH = /\/[^/\s]*\.sock(?![A-Za-z0-9_.\-])/;
const IPV4_CANDIDATE = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\d|\.\d)/g;

/** True when the line holds an RFC 1918 IPv4 address with valid octets. */
export function hasPrivateIpv4(line: string): boolean {
  for (const m of line.matchAll(IPV4_CANDIDATE)) {
    const o = m.slice(1, 5).map(Number);
    if (o.some((n) => n > 255)) continue;
    const [a, b] = o as [number, number, number, number];
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

export const DEFAULT_HYGIENE_PATTERNS: readonly HygienePattern[] = [
  { name: "home path", test: (line) => HOME_PATH.test(line) },
  { name: "private IPv4", test: hasPrivateIpv4 },
  { name: "socket path", test: (line) => SOCKET_PATH.test(line) },
];

// ---------------------------------------------------------------------------
// ISS-1481: the write-time warning on prose writes. It reuses the boolean
// patterns above (one copy of every regex), never refuses or alters a write,
// and reports no matched text: only which field, which line, and what kind.
// ---------------------------------------------------------------------------

export type ProseHygieneKind = "home-path" | "private-ip" | "socket-path";

export interface ProseHygieneEntry {
  readonly field: string;
  readonly line: number;
  readonly kind: ProseHygieneKind;
}

export interface ProseHygieneReport {
  readonly entries: readonly ProseHygieneEntry[];
  /** False when a budget stopped the scan: later text may hold more. */
  readonly complete: boolean;
}

/** Characters one write's fields are scanned for, in total. */
export const PROSE_HYGIENE_SCAN_CHARS = 262_144;
/** Entries one write's report keeps. */
export const PROSE_HYGIENE_MAX_ENTRIES = 10;

const KIND_BY_PATTERN: Readonly<Record<string, ProseHygieneKind>> = {
  "home path": "home-path",
  "private IPv4": "private-ip",
  "socket path": "socket-path",
};

/** Test seam: characters the scan has examined, in total (a counted proxy for its cost). */
export const proseHygieneIo = { examined: 0 };

/** Test seam: runs at the start of every scan (an injected throw must not reach the write). */
export const proseHygieneSeams: { beforeScan: (() => void) | null } = { beforeScan: null };

/**
 * Scans the given fields, in order, line by line, within the character and
 * entry budgets, and returns null when nothing was found and the scan was
 * complete. Never throws: any failure gives null.
 */
export function scanProseHygiene(fields: Readonly<Record<string, string | null | undefined>>): ProseHygieneReport | null {
  try {
    proseHygieneSeams.beforeScan?.();
    const entries: ProseHygieneEntry[] = [];
    let budget = PROSE_HYGIENE_SCAN_CHARS;
    let complete = true;
    outer: for (const [field, value] of Object.entries(fields)) {
      if (typeof value !== "string" || value === "") continue;
      let start = 0;
      let line = 1;
      while (start <= value.length) {
        if (budget <= 0) { complete = false; break outer; }
        // Codex J1: the line end is looked for only inside the budget, never
        // across the rest of the field.
        const limit = Math.min(value.length, start + budget);
        let nl = -1;
        for (let i = start; i < limit; i++) {
          if (value.charCodeAt(i) === 10) { nl = i; break; }
        }
        const end = nl === -1 ? limit : nl;
        proseHygieneIo.examined += end - start + (nl === -1 ? 0 : 1);
        if (nl === -1 && limit < value.length) complete = false;
        const text = value.slice(start, end);
        budget -= end - start + 1;
        for (const p of DEFAULT_HYGIENE_PATTERNS) {
          if (!p.test(text)) continue;
          if (entries.length >= PROSE_HYGIENE_MAX_ENTRIES) { complete = false; break outer; }
          entries.push({ field, line, kind: KIND_BY_PATTERN[p.name]! });
        }
        if (!complete) break outer;
        if (nl === -1) break;
        start = nl + 1;
        line++;
      }
    }
    return entries.length === 0 && complete ? null : { entries, complete };
  } catch {
    return null;
  }
}

const KIND_TEXT: Readonly<Record<ProseHygieneKind, string>> = {
  "home-path": "a home path",
  "private-ip": "a private IPv4 address",
  "socket-path": "a socket path",
};

/** Test seam: runs before the reply is decorated (an injected throw must leave the reply intact). */
export const proseHygieneFormatSeams: { beforeFormat: (() => void) | null } = { beforeFormat: null };

/**
 * Adds the report to a successful write reply: a top-level `hygiene` key in
 * the JSON envelope, beside `version` and `data` and never inside `data`, or
 * one Markdown line. Any failure returns the reply unchanged.
 */
export function decorateProseHygiene(output: string, format: string, report: ProseHygieneReport | null | undefined): string {
  if (!report) return output;
  try {
    proseHygieneFormatSeams.beforeFormat?.();
    if (format === "json") {
      const parsed: unknown = JSON.parse(output);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return output;
      const env = parsed as Record<string, unknown>;
      if (!("version" in env) || !("data" in env)) return output;
      return JSON.stringify({ ...env, hygiene: { entries: report.entries, complete: report.complete } }, null, 2);
    }
    const parts = report.entries.map((e) => `${e.field} line ${e.line} holds ${KIND_TEXT[e.kind]}`);
    const tail = report.complete ? "" : " The scan stopped early, so later text may hold more.";
    const body = parts.length > 0 ? `${parts.join("; ")}. ` : "";
    return `${output}\n\nHygiene: ${body}The write succeeded; a relative path or ~ keeps these out of a shared ledger.${tail}`;
  } catch {
    return output;
  }
}

/** ISS-1481: the named string fields of a write input, in the order given; anything else is skipped. */
export function proseFields(input: object | null | undefined, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  for (const k of keys) {
    const v = (input as Record<string, unknown>)[k];
    if (typeof v === "string") out[k] = v;
  }
  return out;
}
