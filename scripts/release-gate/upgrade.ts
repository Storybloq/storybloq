/**
 * T-570 slice 2 (plan v3 part A): R16, the upgrade rows. Populated boards
 * are built with the PUBLISHED 1.16.0; then the INSTALLED candidate reads and
 * writes them, in S7's order, with an exact expectation per operation:
 * the permitted field changes and their values (source-cited), everything
 * else byte-equal, every create exactly one correctly populated record.
 * Refusals must COMPLETE with the expected journey-readiness text and leave
 * every byte unchanged. Fixture and prerequisite problems are INCOMPLETE;
 * only the candidate's own behaviour FAILs.
 *
 * This module is the engine (inventory, expectations, refusal integrity,
 * the 1.16.0 identity probe, the verdict). The steps are data, run through
 * injected seams so the unit tests drive every verdict.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, relative } from "node:path";
import type { RowResult } from "./contract.js";
import { didNotExit, type ExecResult } from "./rows.js";

// ---------------------------------------------------------------------------
// Inventory

export interface FileEntry {
  /** A regular file, or a symlink (recorded by its target, never followed or read; A8). */
  readonly type: "file" | "symlink";
  /** sha256 of the bytes for a file; `link:<target>` for a symlink. */
  readonly sha256: string;
  /** Parsed JSON for .json files (undefined when not JSON or unparseable). */
  readonly json?: unknown;
}
export interface Inventory {
  /** Every file under `.story/` (relative to the board), symlinks recorded by target. */
  readonly files: Readonly<Record<string, FileEntry>>;
  /** The clone's `merge.*` git config, key to value. */
  readonly gitConfig: Readonly<Record<string, string>>;
}

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/**
 * Walks `<board>/.story` and reads the merge config through `gitConfig`.
 * A8: entries are lstat'ed; a symlink is recorded by its target and NEVER
 * read; any other non-regular entry, or a symlinked `.story` root, throws.
 * A2: every path is inventoried except the EXACT relative paths in
 * `exclude` (enumerated derived caches, each cited by the caller); the ignore
 * rules (`.gitignore` at the board root and `.git/info/exclude`) are
 * inventoried too, so a write cannot move the ignore boundary unseen.
 */
export function takeInventory(board: string, gitConfig: () => Record<string, string>, exclude: ReadonlySet<string> = new Set()): Inventory {
  const files: Record<string, FileEntry> = {};
  const story = join(board, ".story");
  if (existsSync(story) && lstatSync(story).isSymbolicLink()) throw new Error("the .story root is a symlink");
  const entry = (p: string): FileEntry => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return { type: "symlink", sha256: `link:${readlinkSync(p)}` };
    if (!st.isFile()) throw new Error(`${relative(board, p)} is neither a regular file nor a symlink`);
    const bytes = readFileSync(p);
    let json: unknown;
    if (p.endsWith(".json")) {
      try {
        json = JSON.parse(bytes.toString("utf-8"));
      } catch {
        json = undefined;
      }
    }
    return json === undefined ? { type: "file", sha256: sha(bytes) } : { type: "file", sha256: sha(bytes), json };
  };
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const rel = relative(board, p);
      if (exclude.has(rel)) continue;
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else files[rel] = entry(p);
    }
  };
  if (existsSync(story)) walk(story);
  for (const rel of [".gitignore", join(".git", "info", "exclude")]) {
    const p = join(board, rel);
    if (existsSync(p) || (() => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } })()) files[rel] = entry(p);
  }
  return { files, gitConfig: gitConfig() };
}

/** `git config --get-regexp '^merge\.'` output as a map (a missing section is an empty map). */
export function parseGitMergeConfig(r: ExecResult): Record<string, string> | null {
  if (didNotExit(r)) return null;
  if (r.status === 1 && r.stdout.trim() === "") return {};
  if (r.status !== 0) return null;
  const out: Record<string, string> = {};
  for (const line of r.stdout.split("\n")) {
    const m = /^(\S+)\s(.*)$/.exec(line.trim());
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Expectations

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const eq = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon);
  if (isObj(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]));
  return v;
}

/** A permitted change to one existing JSON file: exactly these fields change, to these values (a function checks a value). */
export interface FieldChange {
  readonly file: string;
  /** Field name to its required new value, or a predicate on the new value. Every other field must be deep-equal. */
  readonly fields: Readonly<Record<string, unknown | ((v: unknown) => boolean)>>;
}
/** A permitted create: exactly `count` new files under `dir` (relative), each passing `check` (null = ok). */
export interface Creation {
  readonly dir: string;
  readonly count: number;
  readonly check: (json: unknown, file: string) => string | null;
}
export interface Expectation {
  readonly changes?: readonly FieldChange[];
  readonly creates?: readonly Creation[];
  /** Text files allowed to change, each with its own check on the new text (null = ok). */
  readonly text?: Readonly<Record<string, (before: string | null, after: string) => string | null>>;
  /** Git merge-config keys allowed to change, with their required values (undefined = removed). */
  readonly gitConfig?: Readonly<Record<string, string | undefined>>;
}

/**
 * Compares two inventories against an expectation; returns every problem.
 * `readText` reads a text file's current content (for `text` checks).
 */
export function checkExpectation(before: Inventory, after: Inventory, exp: Expectation, readText: (rel: string) => string | null, beforeText: (rel: string) => string | null = () => null): string[] {
  const problems: string[] = [];
  const allowedChanged = new Set([...(exp.changes ?? []).map((c) => c.file), ...Object.keys(exp.text ?? {})]);
  // Existing files: unchanged unless listed; listed JSON changes exactly as specified.
  // A7: every expected change file must exist as a JSON object before AND after.
  for (const c of exp.changes ?? []) {
    if (!isObj(before.files[c.file]?.json) || !isObj(after.files[c.file]?.json)) problems.push(`${c.file} is expected to change but is not a JSON object before and after`);
  }
  for (const [file, b] of Object.entries(before.files)) {
    const a = after.files[file];
    if (a === undefined) {
      problems.push(`${file} was removed`);
      continue;
    }
    if (a.type !== b.type) {
      problems.push(`${file} changed from a ${b.type} to a ${a.type}`);
      continue;
    }
    if (a.type === "symlink") {
      if (a.sha256 !== b.sha256) problems.push(`${file} is a symlink whose target changed`);
      continue;
    }
    if (!allowedChanged.has(file)) {
      if (a.sha256 !== b.sha256) problems.push(`${file} changed, and no change to it is expected`);
      continue;
    }
    const change = (exp.changes ?? []).find((c) => c.file === file);
    if (change) {
      if (!isObj(b.json) || !isObj(a.json)) {
        problems.push(`${file} is not a JSON object before and after`);
        continue;
      }
      const keys = new Set([...Object.keys(b.json), ...Object.keys(a.json), ...Object.keys(change.fields)]);
      for (const k of keys) {
        if (k in change.fields) {
          const want = change.fields[k];
          const got = a.json[k];
          const ok = typeof want === "function" ? (want as (v: unknown) => boolean)(got) : eq(got, want);
          if (!ok) problems.push(`${file}: ${k} is ${JSON.stringify(got)}, expected ${typeof want === "function" ? "a value passing its check" : JSON.stringify(want)}`);
        } else if (!eq(a.json[k], b.json[k])) {
          problems.push(`${file}: ${k} changed (${JSON.stringify(b.json[k])} -> ${JSON.stringify(a.json[k])}), and only ${Object.keys(change.fields).join(", ")} may`);
        }
      }
    }
    const textCheck = exp.text?.[file];
    if (textCheck) {
      const now = readText(file);
      const why = now === null ? `${file} is unreadable` : textCheck(beforeText(file), now);
      if (why !== null) problems.push(why);
    }
  }
  // New files: exactly the expected creates.
  const added = Object.keys(after.files).filter((f) => before.files[f] === undefined);
  const claimed = new Set<string>();
  for (const c of exp.creates ?? []) {
    const mine = added.filter((f) => f.startsWith(c.dir.endsWith("/") ? c.dir : `${c.dir}/`));
    if (mine.length !== c.count) problems.push(`${c.dir}: ${mine.length} new file(s), expected ${c.count}`);
    for (const f of mine) {
      claimed.add(f);
      const why = c.check(after.files[f]!.json, f);
      if (why !== null) problems.push(`${f}: ${why}`);
    }
  }
  for (const [file, check] of Object.entries(exp.text ?? {})) {
    if (before.files[file] === undefined && after.files[file] !== undefined) {
      claimed.add(file);
      // B3: only a regular file is ever read; a new symlink is refused before any read.
      if (after.files[file]!.type !== "file") {
        problems.push(`${file} is a new ${after.files[file]!.type}, and only a regular file is read`);
        continue;
      }
      const now = readText(file);
      const why = now === null ? `${file} is unreadable` : check(null, now);
      if (why !== null) problems.push(why);
    }
  }
  for (const f of added) {
    if (after.files[f]!.type === "symlink") {
      if (!(exp.text && f in exp.text)) problems.push(`${f} is a new symlink`);
    }
    else if (!claimed.has(f)) problems.push(`${f} was created, and no create there is expected`);
  }
  // Git merge config: unchanged except the listed keys.
  const keys = new Set([...Object.keys(before.gitConfig), ...Object.keys(after.gitConfig)]);
  for (const k of keys) {
    if (exp.gitConfig && k in exp.gitConfig) {
      if (after.gitConfig[k] !== exp.gitConfig[k]) problems.push(`git config ${k} is ${JSON.stringify(after.gitConfig[k])}, expected ${JSON.stringify(exp.gitConfig[k])}`);
    } else if (after.gitConfig[k] !== before.gitConfig[k]) problems.push(`git config ${k} changed (${JSON.stringify(before.gitConfig[k])} -> ${JSON.stringify(after.gitConfig[k])})`);
  }
  for (const [k, v] of Object.entries(exp.gitConfig ?? {})) if (!keys.has(k) && v !== undefined) problems.push(`git config ${k} is missing, expected ${JSON.stringify(v)}`);
  return problems;
}

/** Exactly equal inventories (bytes and merge config): the refusal rule. */
export function inventoryDiff(before: Inventory, after: Inventory): string[] {
  return checkExpectation(before, after, {}, () => null);
}

// ---------------------------------------------------------------------------
// Refusals (U2)

/** A completed MCP tools/call response, or a transport failure. */
export type McpOutcome = { readonly kind: "response"; readonly isError: boolean; readonly text: string } | { readonly kind: "transport"; readonly reason: string };

/**
 * A refusal through the CLI: it must have COMPLETED (exited, not 0) with
 * stderr or stdout matching `pattern`. Returns null when it is a proper
 * refusal, otherwise the verdict and reason (a no-exit is INCOMPLETE).
 */
export function cliRefusal(r: ExecResult, pattern: RegExp): { status: "FAIL" | "INCOMPLETE"; reason: string } | null {
  if (didNotExit(r)) return { status: "INCOMPLETE", reason: `the refusal did not complete (timeout, signal or spawn failure)${r.error ? `: ${r.error}` : ""}` };
  if (r.status === 0) return { status: "FAIL", reason: "the write SUCCEEDED where a refusal was expected" };
  if (!pattern.test(`${r.stderr}\n${r.stdout}`)) return { status: "FAIL", reason: `exited ${r.status} without the expected refusal (${pattern}): ${(r.stderr || r.stdout).trim().split("\n")[0] ?? ""}` };
  return null;
}

/** A refusal through MCP: a completed response with isError and the expected text; a transport failure is INCOMPLETE. */
export function mcpRefusal(o: McpOutcome, pattern: RegExp): { status: "FAIL" | "INCOMPLETE"; reason: string } | null {
  if (o.kind === "transport") return { status: "INCOMPLETE", reason: `the MCP call did not complete: ${o.reason}` };
  if (!o.isError) return { status: "FAIL", reason: "the MCP write SUCCEEDED where a refusal was expected" };
  if (!pattern.test(o.text)) return { status: "FAIL", reason: `the MCP error is not the expected refusal (${pattern}): ${o.text.split("\n")[0] ?? ""}` };
  return null;
}

// ---------------------------------------------------------------------------
// The 1.16.0 identity probe (U7)

export const SB1160_PROTOCOL6_REFUSAL = /merge-driver protocol 6 is not supported by this build/;

/** Null when `version` and `protocol6` prove the published 1.16.0; otherwise why not (R16 INCOMPLETE). */
export function sb1160Identity(version: ExecResult, protocol6: ExecResult): string | null {
  if (didNotExit(version) || version.status !== 0) return "the 1.16.0 binary's --version did not complete with exit 0";
  const v = version.stdout.trim().split("\n").at(-1);
  if (v !== "1.16.0") return `the binary reports ${JSON.stringify(v)}, not 1.16.0`;
  if (didNotExit(protocol6)) return "merge-driver --protocol 6 --capabilities did not complete";
  if (protocol6.status !== 2) return `merge-driver --protocol 6 --capabilities exited ${protocol6.status}, not 2 (the published 1.16.0 refuses protocol 6 with exit 2)`;
  if (!SB1160_PROTOCOL6_REFUSAL.test(protocol6.stderr)) return "merge-driver --protocol 6 exited 2 without the 'protocol 6 is not supported' message";
  return null;
}

// ---------------------------------------------------------------------------
// Steps and the verdict

export type StepOutcome = { readonly ok: true; readonly detail: string } | { readonly ok: false; readonly status: "FAIL" | "INCOMPLETE"; readonly detail: string };
export interface Step {
  readonly name: string;
  /** "fixture" steps (1.16.0 building the boards) can only be INCOMPLETE; "candidate" steps FAIL on behaviour. */
  readonly kind: "fixture" | "candidate";
  readonly run: () => StepOutcome | Promise<StepOutcome>;
}

/**
 * R16: runs the steps in order and stops at the first that does not pass. A
 * fixture step's failure is INCOMPLETE whatever it reports (the candidate
 * never ran); a candidate step's is its own status. A throw is INCOMPLETE.
 */
export async function rowUpgradeSteps(prereq: string | null, steps: readonly Step[]): Promise<RowResult> {
  if (prereq !== null) return { id: "R16", status: "INCOMPLETE", detail: [`prerequisite: ${prereq}`] };
  const detail: string[] = [];
  for (const step of steps) {
    let o: StepOutcome;
    try {
      o = await step.run();
    } catch (e) {
      return { id: "R16", status: "INCOMPLETE", detail: [...detail, `${step.name}: threw: ${(e as Error).message}`] };
    }
    if (!o.ok) {
      const status = step.kind === "fixture" ? "INCOMPLETE" : o.status;
      return { id: "R16", status, detail: [...detail, `${status} ${step.name}: ${step.kind === "fixture" ? "the fixture could not be built: " : ""}${o.detail}`] };
    }
    detail.push(`${step.name}: ${o.detail}`);
  }
  return { id: "R16", status: "PASS", detail };
}

/** A step outcome from a problem list. */
export const outcomeOf = (problems: readonly string[], okDetail: string): StepOutcome =>
  problems.length === 0 ? { ok: true, detail: okDetail } : { ok: false, status: "FAIL", detail: problems.join("; ") };

// ---------------------------------------------------------------------------
// A3: the exact team config the candidate's team setup writes

/** team.mergeDriverVersion after setup (src/core/team-setup.ts:19, :398). */
export const MERGE_DRIVER_VERSION = 1;
/** The capability minimums the fence loop walks (src/core/team-capabilities.ts:46, :55, :58). */
export const TEAM_FENCE_MINIMUMS: readonly string[] = ["1.16.0", "1.16.0"];

const SEMVER3 = /^(\d+)\.(\d+)\.(\d+)$/;
/** "at least" on plain x.y.z; anything malformed meets nothing. */
export function meetsAtLeast(value: string, minimum: string): boolean {
  const a = SEMVER3.exec(value.trim());
  const b = SEMVER3.exec(minimum);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  return true;
}

/**
 * The fence team setup leaves (team-setup.ts:400-416): for each distinct
 * minimum, a fence that meets it stays; otherwise, when the running CLI meets
 * it, an absent fence becomes the running version and a present one becomes
 * the minimum; otherwise the rest are deferred. Undefined: no fence written.
 */
export function expectedFence(baseline: unknown, current: string, minimums: readonly string[] = TEAM_FENCE_MINIMUMS): string | undefined {
  let fence = typeof baseline === "string" ? baseline : null;
  let blocked = false;
  for (const minimum of new Set(minimums)) {
    if (fence !== null && meetsAtLeast(fence, minimum)) continue;
    if (!blocked && meetsAtLeast(current, minimum)) fence = fence === null ? current : minimum;
    else blocked = true;
  }
  return fence ?? undefined;
}

/** Null when `after` is exactly what team setup makes of `before` for a CLI at `current`; otherwise why not. */
export function teamConfigProblem(before: Record<string, unknown>, after: Record<string, unknown>, current: string): string | null {
  const rest = (t: Record<string, unknown>) => JSON.stringify(canon(Object.fromEntries(Object.entries(t).filter(([k]) => k !== "mergeDriverVersion" && k !== "minCliVersion"))));
  if (rest(after) !== rest(before)) return "team setup changed a team key other than mergeDriverVersion and minCliVersion";
  if (after.mergeDriverVersion !== MERGE_DRIVER_VERSION) return `team.mergeDriverVersion is ${JSON.stringify(after.mergeDriverVersion)}, expected ${MERGE_DRIVER_VERSION}`;
  const want = expectedFence(before.minCliVersion, current);
  if (after.minCliVersion !== want) return `team.minCliVersion is ${JSON.stringify(after.minCliVersion)}, expected ${JSON.stringify(want)}`;
  return null;
}

// ---------------------------------------------------------------------------
// B1: a created ruling, compared by value

export interface RulingWant {
  readonly text: string;
  readonly attribution: string;
  readonly date: string;
  /** The `--context` given, or undefined when none was (then no narrative key). */
  readonly context?: string;
  /** recordedBy: the client (STORYBLOQ_CLIENT is dropped by the scenario, so "claude": client-profile.ts:41-42) and the --client-task-id. */
  readonly recordedBy: { readonly client: string; readonly id: string };
  /** The accepted window for acceptance.createdAt (ms since epoch). */
  readonly createdFrom: number;
  readonly createdTo: number;
}

/** ruling-lifecycle.ts:73-82: sha256 of [text, attribution, sorted unique scopeTags, proposesToSupersede ?? null, sorted unique proposedFor]. */
export function rulingPayloadDigest(r: { text: string; attribution: string; scopeTags?: readonly string[]; proposesToSupersede?: string | null; proposedFor?: readonly string[] }): string {
  const su = (v: readonly string[] | undefined) => [...new Set(v ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify([r.text, r.attribution, su(r.scopeTags), r.proposesToSupersede ?? null, su(r.proposedFor)])).digest("hex");
}

/**
 * Null when `j` at `file` is exactly the accepted ruling both releases write
 * for a plain create (ruling.ts:585-617, makeAcceptance ruling-lifecycle.ts:217-228):
 * every key and every value, nested objects included, except the fresh id
 * (r- plus 16, equal to the filename) and acceptance.createdAt (within the window).
 */
export function rulingProblem(j: unknown, file: string, want: RulingWant): string | null {
  if (!isObj(j)) return "not a JSON object";
  const id = j.id;
  if (typeof id !== "string" || !/^r-[0-9a-z]{16}$/.test(id) || file !== join(".story", "rulings", `${id}.json`)) return `id ${String(id)} does not match ${file}`;
  const acc = j.acceptance;
  if (!isObj(acc)) return "acceptance is not an object";
  const at = Date.parse(String(acc.createdAt));
  if (typeof acc.createdAt !== "string" || !Number.isFinite(at) || at < want.createdFrom || at > want.createdTo) return `acceptance.createdAt ${String(acc.createdAt)} is outside the write`;
  const expected: Record<string, unknown> = {
    acceptance: {
      attribution: want.attribution,
      createdAt: acc.createdAt,
      date: want.date,
      payloadDigest: rulingPayloadDigest({ text: want.text, attribution: want.attribution, scopeTags: [], proposesToSupersede: null }),
      recordedBy: { client: want.recordedBy.client, id: want.recordedBy.id },
    },
    attribution: want.attribution,
    date: want.date,
    id,
    ...(want.context !== undefined ? { narrative: { context: want.context } } : {}),
    proposesToSupersede: null,
    recordedBy: { client: want.recordedBy.client, id: want.recordedBy.id },
    scopeTags: [],
    status: "accepted",
    supersedes: null,
    text: want.text,
  };
  const got = JSON.stringify(canon(j));
  const exp = JSON.stringify(canon(expected));
  if (got === exp) return null;
  const diff = [...new Set([...Object.keys(j), ...Object.keys(expected)])].sort().filter((k) => JSON.stringify(canon(j[k])) !== JSON.stringify(canon(expected[k])));
  return `differs from the expected ruling at ${diff.join(", ")}`;
}

/**
 * B2: null when the merged journey is the shared-base record with exactly
 * `notes` and `children` replaced by the expected values, every other field
 * equal by value.
 */
export function journeyMergeProblem(base: unknown, merged: unknown, want: { notes: string; children: readonly string[] }): string | null {
  if (!isObj(base) || !isObj(merged)) return "the base or merged journey is not a JSON object";
  const expected: Record<string, unknown> = { ...base, notes: want.notes, children: [...want.children] };
  const keys = [...new Set([...Object.keys(expected), ...Object.keys(merged)])].sort();
  const bad = keys.filter((k) => JSON.stringify(canon(expected[k])) !== JSON.stringify(canon(merged[k])));
  return bad.length === 0 ? null : `the merged journey differs from the base plus both edits at ${bad.join(", ")}`;
}

// ---------------------------------------------------------------------------
// The exact tracked .story/.gitattributes the candidate's team setup leaves
// (src/core/team-setup.ts:474-479): the managed block rewritten (:350-380),
// then the journey block last (:151-156), then, when the file mentions a
// checkpoint marker (:192-197), the checkpoint block last (:173-177). Each
// block moves with withBlockLast (:123-131).

const MANAGED_BEGIN = "# storybloq-merge-begin";
const MANAGED_END = "# storybloq-merge-end";
/** team-setup.ts:98-110. */
const MANAGED_PATTERNS = [
  "tickets/*.json merge=storybloq-json",
  "issues/*.json merge=storybloq-json",
  "notes/*.json merge=storybloq-json",
  "lessons/*.json merge=storybloq-json",
  "arrangements/*.json merge=storybloq-json",
  "rulings/*.json merge=storybloq-json",
  "config.json merge=storybloq-json",
  "roadmap.json merge=storybloq-json",
  "capabilities.json merge=storybloq-json",
  "glossary.json merge=storybloq-json",
];
const escapeRe = (m: string) => m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function withBlockLast(existing: string, begin: string, end: string, lines: readonly string[]): string {
  const marker = (m: string) => `^[^\\S\\n]*${escapeRe(m)}[^\\S\\n]*(?:\\n|$)`;
  let cleaned = existing
    .replace(new RegExp(`${marker(begin)}[\\s\\S]*?${marker(end)}`, "gm"), "")
    .replace(new RegExp(marker(begin), "gm"), "")
    .replace(new RegExp(marker(end), "gm"), "");
  if (cleaned.length > 0 && !cleaned.endsWith("\n")) cleaned += "\n";
  return cleaned + [begin, ...lines, end].join("\n") + "\n";
}

function withManagedBlock(existing: string): string {
  const block = [MANAGED_BEGIN, ...MANAGED_PATTERNS, MANAGED_END].join("\n");
  const b = existing.indexOf(MANAGED_BEGIN);
  const e = existing.indexOf(MANAGED_END);
  if (b !== -1 && e !== -1 && b < e) return existing.substring(0, b) + block + existing.substring(e + MANAGED_END.length);
  let cleaned = existing;
  if (b !== -1 || e !== -1) {
    cleaned = cleaned.replace(new RegExp(`^[^\\S\\n]*${escapeRe(MANAGED_BEGIN)}[^\\S\\n]*\\n?`, "gm"), "");
    cleaned = cleaned.replace(new RegExp(`^[^\\S\\n]*${escapeRe(MANAGED_END)}[^\\S\\n]*\\n?`, "gm"), "");
  }
  if (cleaned.length > 0 && !cleaned.endsWith("\n")) cleaned += "\n";
  return cleaned + block + "\n";
}

/** The tracked .gitattributes after the candidate's team setup, from the text before it (null: no file). */
export function expectedTeamSetupGitattributes(before: string | null): string {
  let t = withManagedBlock(before ?? "");
  t = withBlockLast(t, "# storybloq-journey-begin", "# storybloq-journey-end", ["journeys/*.json merge=binary"]);
  if (t.includes("# storybloq-checkpoint-begin") || t.includes("# storybloq-checkpoint-end")) {
    t = withBlockLast(t, "# storybloq-checkpoint-begin", "# storybloq-checkpoint-end", MANAGED_PATTERNS.map((l) => `${l.slice(0, l.indexOf(" "))} -merge`));
  }
  return t;
}
