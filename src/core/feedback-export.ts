/**
 * T-569: `storybloq feedback export`. Notes tagged `storybloq-feedback` on this
 * board become one sanitized Markdown bundle under the gitignored
 * `.story/cache/feedback/`, for the owner to hand to the maintainers.
 *
 * NOTHING LEAVES THE MACHINE. The bundle is rendered and scanned in memory and
 * written only after every scan passed. Publication is a transaction: a file
 * this invocation created is removed if writing or closing it fails (a
 * pre-existing file is never touched, exclusive creation guarantees ownership);
 * a newly created, empty cache directory may remain.
 */
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { accessSync, constants as fsc, lstatSync, realpathSync, readdirSync, type Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, unlink, type FileHandle } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { DEFAULT_HYGIENE_PATTERNS } from "./command-hygiene.js";
import { readBoundedFileDetailed } from "./bounded-read.js";
import { ensureCacheDir } from "../cli/commands/projection.js";
import type { Note } from "../models/note.js";

export const FEEDBACK_TAG = "storybloq-feedback";
/** Every whitelisted field of one note, in UTF-8 bytes. */
export const NOTE_CAP_BYTES = 64 * 1024;
/** The complete rendered bundle. */
export const BUNDLE_CAP_BYTES = 1024 * 1024;
/** Status compares at most this much; past it the nudge shows rather than stay silent. */
export const STATUS_BUDGET = { notes: 500, bytes: 4 * 1024 * 1024 } as const;
export const GITLEAKS_TIMEOUT_MS = 30_000;
const LEGACY_NAME = /^storybloq-feedback-.*\.md$/;

export const FEEDBACK_TEXT = {
  notIncluded: (n: number) => `Not included: ${n} legacy Markdown feedback file(s) under .story/notes (pending the owner).`,
  nudge: (n: number) => `${n} storybloq-feedback note(s) not exported: storybloq feedback export`,
  nudgeOverBudget: "storybloq-feedback notes too many to check here; some may not be exported: storybloq feedback export",
  pendingJournal: "a transaction journal (.story/.txn.json) is pending and export never recovers it; any ordinary write command (for example storybloq note update) recovers it, then run export again.",
  secretsSkipped: "Secrets scan: SKIPPED (--skip-secrets-scan).",
  secretsPassed: "Secrets scan: gitleaks passed.",
};

// --- Redaction ---

const PATH_CHAR = "[A-Za-z0-9._-]";
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function spellings(path: string): string[] {
  const out = new Set([path.replace(/\/+$/, "")]);
  try { out.add(realpathSync(path).replace(/\/+$/, "")); } catch { /* the supplied spelling only */ }
  return [...out].filter((p) => p.length > 1);
}

/** Longest root first, at path boundaries, for the supplied and the canonical spelling of each root. */
export function makeRedactor(projectRoot: string, home: string = homedir()): (text: string) => string {
  const pairs = [
    ...spellings(projectRoot).map((p) => ({ p, as: "<board>" })),
    ...spellings(home).map((p) => ({ p, as: "~" })),
  ].sort((a, b) => b.p.length - a.p.length);
  const res = pairs.map(({ p, as }) => ({ re: new RegExp(`${escapeRe(p)}(?!${PATH_CHAR})`, "g"), as }));
  return (text) => res.reduce((t, { re, as }) => t.replace(re, as), text);
}

// --- Selection and rendering ---

export function feedbackNotes(notes: readonly Note[]): Note[] {
  return notes.filter((n) => n.tags.includes(FEEDBACK_TAG))
    .sort((a, b) => (a.createdDate < b.createdDate ? -1 : a.createdDate > b.createdDate ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function displayIdOf(note: Note): string | null {
  const d = (note as { displayId?: unknown }).displayId;
  return typeof d === "string" ? d : null;
}

/** The whitelisted fields only: id, display id, dates, status, tags, title, content. */
export function noteFieldBytes(note: Note): number {
  const parts = [note.id, displayIdOf(note) ?? "", note.createdDate, note.updatedDate, note.status, ...note.tags, note.title ?? "", note.content];
  return parts.reduce((n, p) => n + Buffer.byteLength(p, "utf-8"), 0);
}

export function renderNoteSection(note: Note, redact: (t: string) => string): string {
  const display = displayIdOf(note);
  return [
    `## ${redact(note.id)}${display && display !== note.id ? ` (${redact(display)})` : ""}`,
    `- Title: ${redact(note.title ?? "(none)")}`,
    `- Created: ${note.createdDate} | Updated: ${note.updatedDate} | Status: ${note.status}`,
    `- Tags: ${redact(note.tags.join(", "))}`,
    "",
    redact(note.content),
    "",
  ].join("\n");
}

export function sectionHash(section: string): string {
  return createHash("sha256").update(section, "utf-8").digest("hex");
}

// --- Scans ---

export interface ScanFinding { readonly line: number; readonly rule: string }

export function scanHygiene(text: string): ScanFinding[] {
  const out: ScanFinding[] = [];
  text.split("\n").forEach((line, i) => {
    for (const p of DEFAULT_HYGIENE_PATTERNS) if (p.test(line)) out.push({ line: i + 1, rule: p.name });
  });
  return out;
}

export type SecretsScan =
  | { readonly kind: "clean" }
  | { readonly kind: "findings"; readonly findings: ScanFinding[] }
  | { readonly kind: "incomplete"; readonly reason: string };

export interface ProcResult { readonly code: number | null; readonly stdout: string; readonly timedOut: boolean; readonly error: string | null }
export type ProcRunner = (bin: string, args: readonly string[], opts: { cwd: string; env: NodeJS.ProcessEnv; input: string; timeoutMs: number }) => Promise<ProcResult>;

export const runProc: ProcRunner = (bin, args, opts) => new Promise((resolve) => {
  let stdout = "";
  let timedOut = false;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(bin, [...args], { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "ignore"] });
  } catch (err) {
    resolve({ code: null, stdout: "", timedOut: false, error: String(err) });
    return;
  }
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, opts.timeoutMs);
  child.stdout!.on("data", (c: Buffer) => { stdout += c.toString("utf-8"); });
  child.on("error", (err) => { clearTimeout(timer); resolve({ code: null, stdout, timedOut, error: err.message }); });
  child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, timedOut, error: null }); });
  child.stdin!.on("error", () => undefined);
  child.stdin!.end(opts.input);
});

/** Only PATH survives: GITLEAKS_CONFIG, GITLEAKS_CONFIG_TOML and every other ambient setting are dropped. */
export function gitleaksEnv(emptyDir: string): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: emptyDir };
}

export const GITLEAKS_ARGS = (emptyDir: string): string[] => [
  "stdin", "--no-banner", "--redact", "--ignore-gitleaks-allow", "--exit-code", "1",
  "--report-format", "json", "--report-path", "-", "--gitleaks-ignore-path", emptyDir, "--log-level", "error",
];

/**
 * ONE input mode (stdin), probed first. The working directory is a fresh empty
 * directory, so no `.gitleaks.toml` or `.gitleaksignore` applies; inline
 * `gitleaks:allow` is ignored. Any other outcome is incomplete, never clean.
 */
export async function scanSecrets(bytes: string, bin: string, run: ProcRunner = runProc): Promise<SecretsScan> {
  let emptyDir: string | null = null;
  try {
    emptyDir = await mkdtemp(join(tmpdir(), "sb-feedback-scan-"));
    const env = gitleaksEnv(emptyDir);
    const probe = await run(bin, ["stdin", "--help"], { cwd: emptyDir, env, input: "", timeoutMs: GITLEAKS_TIMEOUT_MS });
    if (probe.code !== 0) return { kind: "incomplete", reason: "gitleaks stdin mode unavailable" };
    const r = await run(bin, GITLEAKS_ARGS(emptyDir), { cwd: emptyDir, env, input: bytes, timeoutMs: GITLEAKS_TIMEOUT_MS });
    if (r.timedOut) return { kind: "incomplete", reason: "gitleaks timed out" };
    if (r.error !== null) return { kind: "incomplete", reason: "gitleaks could not run" };
    let report: unknown;
    try { report = JSON.parse(r.stdout); } catch { return { kind: "incomplete", reason: "gitleaks report unreadable" }; }
    if (!Array.isArray(report)) return { kind: "incomplete", reason: "gitleaks report unreadable" };
    if (r.code === 0 && report.length === 0) return { kind: "clean" };
    if (r.code === 1 && report.length > 0) {
      return {
        kind: "findings",
        findings: report.map((f: { StartLine?: unknown; RuleID?: unknown }) => ({
          line: typeof f.StartLine === "number" ? f.StartLine : 0,
          rule: typeof f.RuleID === "string" ? f.RuleID : "secret",
        })),
      };
    }
    return { kind: "incomplete", reason: `gitleaks exited ${r.code}` };
  } catch {
    return { kind: "incomplete", reason: "gitleaks could not run" };
  } finally {
    if (emptyDir) await rm(emptyDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The gitleaks binary on PATH, or null. */
export function resolveGitleaksOnPath(pathVar: string | undefined = process.env.PATH): string | null {
  for (const dir of (pathVar ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "gitleaks");
    try { accessSync(candidate, fsc.X_OK); return candidate; } catch { /* next */ }
  }
  return null;
}

// --- Marker ---

export const MARKER_NAME = "exported.json";
const MARKER_SCHEMA = "storybloq-feedback-export/v1";
/** The marker holds one id and one hash per exported note. */
export const MARKER_CAP_BYTES = 1024 * 1024;

/**
 * Lenient: missing, corrupt, oversized, not a regular file (a FIFO is opened
 * non-blocking and rejected on the descriptor), or reached through a symbolic
 * link reads as empty. Bounded by readBoundedFileDetailed.
 */
export function readMarkerSync(root: string): Record<string, string> {
  try {
    // Only the project root is canonicalised. Every component below it must be a
    // real directory, so a symlinked .story, cache or feedback never leads to an
    // outside marker; the reader resolves the path first, so its target must be
    // exactly the marker under the canonical root.
    const canonicalRoot = realpathSync(root);
    let dir = canonicalRoot;
    for (const part of [".story", "cache", "feedback"]) {
      dir = join(dir, part);
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return {};
    }
    const read = readBoundedFileDetailed(join(dir, MARKER_NAME), MARKER_CAP_BYTES);
    if (read.kind !== "ok") return {};
    if (read.target !== join(canonicalRoot, ".story", "cache", "feedback", MARKER_NAME)) return {};
    const parsed = JSON.parse(read.text) as { schema?: unknown; entries?: unknown };
    if (parsed.schema !== MARKER_SCHEMA || typeof parsed.entries !== "object" || parsed.entries === null) return {};
    return Object.fromEntries(Object.entries(parsed.entries as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  } catch {
    return {};
  }
}

// --- Write transaction ---
//
// A concurrent local writer swapping `.story/cache`, `.story/cache/feedback` or
// a file we created is DETECTED BY IDENTITY, NOT PREVENTED: no descriptor-relative
// operations. Both directories' dev and ino are kept from validation and checked
// again immediately before and after each exclusive create and around the marker
// rename; any change of kind or identity refuses. A file is unlinked only while
// the path still names the very file this call created (dev and ino from fstat on
// our own descriptor); otherwise it is left and reported as residual.

export interface WriteFs {
  readonly open: (path: string, flags: number, mode: number) => Promise<FileHandle>;
  readonly unlink: (path: string) => Promise<void>;
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly lstat: (path: string) => Promise<Stats>;
}
const REAL_FS: WriteFs = { open: (p, f, m) => open(p, f, m), unlink, rename, lstat: (p) => lstat(p) };
const CREATE_FLAGS = fsc.O_CREAT | fsc.O_EXCL | fsc.O_WRONLY | fsc.O_NOFOLLOW;

interface Identity { readonly dev: number; readonly ino: number }
interface DirId { readonly path: string; readonly id: Identity }

/** A directory created without following links; a symlink or non-directory there refuses. */
async function ensureRealDir(path: string, fs: WriteFs): Promise<string | null> {
  try {
    const st = await fs.lstat(path);
    if (st.isSymbolicLink()) return `${path} is a symbolic link`;
    if (!st.isDirectory()) return `${path} is not a directory`;
    return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return `${path} unreadable`;
    try { await mkdir(path, { mode: 0o700 }); return null; } catch { return `${path} could not be created`; }
  }
}

/** null when every directory is still a real directory with the identity it had at validation. */
async function dirsChanged(dirs: readonly DirId[], fs: WriteFs): Promise<string | null> {
  for (const d of dirs) {
    let st: Stats;
    try { st = await fs.lstat(d.path); } catch { return `${d.path} disappeared`; }
    if (st.isSymbolicLink() || !st.isDirectory() || st.dev !== d.id.dev || st.ino !== d.id.ino) return `${d.path} was replaced during the export`;
  }
  return null;
}

export type PublishResult =
  | { readonly kind: "ok"; readonly id: Identity }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "residual"; readonly reason: string; readonly path: string };

/** Unlink `path` only while it is still the file this call created. */
async function removeOwn(path: string, own: Identity, reason: string, fs: WriteFs): Promise<Exclude<PublishResult, { kind: "ok" }>> {
  try {
    const st = await fs.lstat(path);
    if (!st.isFile() || st.dev !== own.dev || st.ino !== own.ino) return { kind: "residual", reason: `${reason}; the path no longer names the file this export created, so nothing was removed`, path };
    await fs.unlink(path);
    return { kind: "refused", reason: `${reason}; the file this export created was removed` };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "refused", reason: `${reason}; the file is already gone` };
    return { kind: "residual", reason: `${reason}; removing the file failed`, path };
  }
}

/** Exclusive create, write, close, with the directory identities checked before and after the create. */
async function publish(path: string, data: string, dirs: readonly DirId[], fs: WriteFs): Promise<PublishResult> {
  const before = await dirsChanged(dirs, fs);
  if (before) return { kind: "refused", reason: before };
  let handle: FileHandle;
  try { handle = await fs.open(path, CREATE_FLAGS, 0o600); } catch (err) {
    return { kind: "refused", reason: (err as NodeJS.ErrnoException).code === "EEXIST" ? `${path} already exists` : `${path} could not be created` };
  }
  let own: Identity;
  try {
    const st = await handle.stat();
    own = { dev: st.dev, ino: st.ino };
  } catch {
    await handle.close().catch(() => undefined);
    return { kind: "residual", reason: "the created file could not be identified, so it was not removed", path };
  }
  const after = await dirsChanged(dirs, fs);
  if (after) {
    await handle.close().catch(() => undefined);
    return removeOwn(path, own, after, fs);
  }
  try {
    await handle.writeFile(data, "utf-8");
  } catch {
    await handle.close().catch(() => undefined);
    return removeOwn(path, own, "writing the file failed", fs);
  }
  try {
    await handle.close();
  } catch {
    return removeOwn(path, own, "closing the file failed", fs);
  }
  return { kind: "ok", id: own };
}

// --- Export ---

export interface ExportInput {
  readonly root: string;
  readonly notes: readonly Note[];
  /** Loader warnings; any under .story/notes makes the export incomplete. */
  readonly warnings: readonly { readonly file: string; readonly message: string }[];
  readonly cliVersion: string;
  readonly skipSecretsScan: boolean;
}
export interface ExportDeps {
  readonly gitleaksBin: string | null;
  readonly run?: ProcRunner;
  readonly fs?: Partial<WriteFs>;
  readonly now?: () => Date;
  readonly home?: string;
}
export type ExportResult =
  | { readonly ok: true; readonly path: string; readonly count: number; readonly legacy: number; readonly secretsSkipped: boolean; readonly markerWarning: string | null }
  | { readonly ok: false; readonly reason: string; readonly findings: readonly ScanFinding[]; readonly residual?: string };

const refuse = (reason: string, findings: ScanFinding[] = []): ExportResult => ({ ok: false, reason, findings });

/** Local wall time with its UTC offset, e.g. 2026-12-07T05:12:48-08:00. */
export function localIsoWithOffset(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export async function exportFeedback(input: ExportInput, deps: ExportDeps): Promise<ExportResult> {
  const fs: WriteFs = { ...REAL_FS, ...deps.fs };
  const noteWarnings = input.warnings.filter((w) => /(^|\/)notes\//.test(w.file));
  if (noteWarnings.length > 0) return refuse(`incomplete: ${noteWarnings.length} note file(s) could not be loaded (${noteWarnings.map((w) => w.file.split("/").pop()).join(", ")})`);
  const notes = feedbackNotes(input.notes);
  for (const n of notes) {
    if (noteFieldBytes(n) > NOTE_CAP_BYTES) return refuse(`note ${n.id} is over ${NOTE_CAP_BYTES} bytes`);
  }
  let legacy = 0;
  try { legacy = (await readdir(join(input.root, ".story", "notes"))).filter((f) => LEGACY_NAME.test(f)).length; } catch { legacy = 0; }

  const redact = makeRedactor(input.root, deps.home);
  const sections = notes.map((n) => renderNoteSection(n, redact));
  const now = (deps.now ?? (() => new Date()))();
  const header = [
    "# storybloq feedback export",
    "",
    `- Generated: ${localIsoWithOffset(now)} | CLI ${input.cliVersion} | Notes: ${notes.length}`,
    `- ${input.skipSecretsScan ? FEEDBACK_TEXT.secretsSkipped : FEEDBACK_TEXT.secretsPassed}`,
    `- ${FEEDBACK_TEXT.notIncluded(legacy)}`,
    "",
  ].join("\n");
  const bundle = header + "\n" + sections.join("\n");
  if (Buffer.byteLength(bundle, "utf-8") > BUNDLE_CAP_BYTES) return refuse(`the bundle is over ${BUNDLE_CAP_BYTES} bytes`);

  const hygiene = scanHygiene(bundle);
  if (hygiene.length > 0) return refuse("hygiene scan found sensitive text", hygiene);
  if (!input.skipSecretsScan) {
    if (!deps.gitleaksBin) return refuse("secrets scan incomplete: gitleaks not found (install it, or pass --skip-secrets-scan)");
    const secrets = await scanSecrets(bundle, deps.gitleaksBin, deps.run);
    if (secrets.kind === "findings") return refuse("secrets scan found a secret", secrets.findings);
    if (secrets.kind === "incomplete") return refuse(`secrets scan incomplete: ${secrets.reason}`);
  }

  // `.story/cache` through the projection's helper: no symlinks followed, and its own `*` ignore file,
  // so a board whose .story/.gitignore predates `cache/` never commits a bundle.
  let cacheDir;
  try { cacheDir = ensureCacheDir(input.root); } catch (err) { return refuse(err instanceof Error ? err.message : String(err)); }
  const dir = join(input.root, ".story", "cache", "feedback");
  const problem = await ensureRealDir(dir, fs);
  if (problem) return refuse(problem);
  let feedbackStat: Stats;
  try { feedbackStat = await fs.lstat(dir); } catch { return refuse(`${dir} disappeared`); }
  const dirs: DirId[] = [
    { path: cacheDir.cacheDir, id: cacheDir.cacheIdentity },
    { path: dir, id: { dev: feedbackStat.dev, ino: feedbackStat.ino } },
  ];
  const name = `feedback-${stamp(now)}-${sectionHash(bundle).slice(0, 12)}.md`;
  const path = join(dir, name);
  const published = await publish(path, bundle, dirs, fs);
  if (published.kind === "refused") return refuse(published.reason);
  if (published.kind === "residual") return { ok: false, reason: published.reason, findings: [], residual: relative(input.root, published.path) };

  const markerWarning = await writeMarker(input.root, dir, dirs, notes, sections, fs);
  return { ok: true, path: relative(input.root, path), count: notes.length, legacy, secretsSkipped: input.skipSecretsScan, markerWarning };
}

async function writeMarker(root: string, dir: string, dirs: readonly DirId[], notes: readonly Note[], sections: readonly string[], fs: WriteFs): Promise<string | null> {
  const target = join(dir, MARKER_NAME);
  try {
    const st = await fs.lstat(target);
    if (st.isSymbolicLink() || !st.isFile()) return "the export marker is not a regular file; it was left alone";
  } catch { /* absent */ }
  const entries = { ...readMarkerSync(root) };
  notes.forEach((n, i) => { entries[n.id] = sectionHash(sections[i]!); });
  return replaceInDir(root, dir, dirs, MARKER_NAME, JSON.stringify({ schema: MARKER_SCHEMA, entries }, null, 2) + "\n", fs, "export marker", "the bundle stands");
}

/**
 * Temp file through `publish`, then rename onto `name`, with the directory
 * identities checked before and after the rename. Returns null, or a warning
 * that says what was not updated and what still stands.
 */
async function replaceInDir(root: string, dir: string, dirs: readonly DirId[], name: string, data: string, fs: WriteFs, label: string, stands: string): Promise<string | null> {
  const target = join(dir, name);
  const temp = join(dir, `.${name}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const published = await publish(temp, data, dirs, fs);
  if (published.kind === "refused") return `the ${label} was not updated (${published.reason})`;
  if (published.kind === "residual") return `the ${label} was not updated (${published.reason}); a temporary file may remain at ${relative(root, published.path)}`;
  const leftover = async (reason: string): Promise<string> => {
    const r = await removeOwn(temp, published.id, reason, fs);
    return r.kind === "residual"
      ? `the ${label} was not updated (${r.reason}); a temporary file may remain at ${relative(root, r.path)}`
      : `the ${label} was not updated (${r.reason}); ${stands}`;
  };
  const before = await dirsChanged(dirs, fs);
  if (before) return leftover(before);
  try {
    await fs.rename(temp, target);
  } catch {
    return leftover("rename failed");
  }
  const after = await dirsChanged(dirs, fs);
  if (after) return `the ${label} may not have been updated (${after}); ${stands}`;
  return null;
}

/**
 * T-568: replace `.story/cache/<subdir>/<name>` with `data` through the same
 * identity-checked publish (ensureCacheDir, no symlinks, 0600, temp plus
 * rename). Never reads the file. Returns null, or a warning naming what was
 * not updated; a symlink or non-directory on the way refuses.
 */
export async function replaceCacheFile(root: string, subdir: string, name: string, data: string, label: string, stands: string, fsPartial?: Partial<WriteFs>): Promise<string | null> {
  const fs: WriteFs = { ...REAL_FS, ...fsPartial };
  let cacheDir;
  try { cacheDir = ensureCacheDir(root); } catch (err) { return `the ${label} was not updated (${err instanceof Error ? err.message : String(err)})`; }
  const dir = join(root, ".story", "cache", subdir);
  const problem = await ensureRealDir(dir, fs);
  if (problem) return `the ${label} was not updated (${problem})`;
  let st: Stats;
  try { st = await fs.lstat(dir); } catch { return `the ${label} was not updated (${dir} disappeared)`; }
  const dirs: DirId[] = [{ path: cacheDir.cacheDir, id: cacheDir.cacheIdentity }, { path: dir, id: { dev: st.dev, ino: st.ino } }];
  return replaceInDir(root, dir, dirs, name, data, fs, label, stands);
}

// --- Status nudge ---

/** One Markdown line, or null. Never throws, never scans. Past the budget it shows the nudge. */
export function feedbackNudge(root: string, notes: readonly Note[], home?: string): string | null {
  try {
    const tagged = notes.filter((n) => n.tags.includes(FEEDBACK_TAG));
    if (tagged.length === 0) return null;
    if (tagged.length > STATUS_BUDGET.notes) return FEEDBACK_TEXT.nudgeOverBudget;
    let bytes = 0;
    for (const n of tagged) bytes += noteFieldBytes(n);
    if (bytes > STATUS_BUDGET.bytes) return FEEDBACK_TEXT.nudgeOverBudget;
    const marker = readMarkerSync(root);
    const redact = makeRedactor(root, home);
    const missing = tagged.filter((n) => marker[n.id] !== sectionHash(renderNoteSection(n, redact))).length;
    return missing > 0 ? FEEDBACK_TEXT.nudge(missing) : null;
  } catch {
    return FEEDBACK_TEXT.nudgeOverBudget;
  }
}

/** For tests: names in a directory (no follow). */
export function listNames(dir: string): string[] {
  try { return readdirSync(dir).sort(); } catch { return []; }
}
