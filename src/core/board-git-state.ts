import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isBoardPath, type BoardTargetKind, type BoardWriteContext } from "./board-write-recorder.js";
import { OutputEnd } from "./output-end.js";

/**
 * ISS-1107: whether a board write is committed, and which board files are not.
 *
 * Two surfaces share this module. The write side reads the git state of each
 * file a write call recorded (and, on request, commits exactly those files).
 * The read side (`boardUncommitted`) lists the `.story/` files a status or
 * recap reader would otherwise assume were committed.
 *
 * Nothing here throws: a missing git binary, a non-repository, a timeout or a
 * failing command all degrade to a stated reason.
 */

/** The one wording of the commit option, shared by the MCP param, the CLI flag and the reference. */
export const COMMIT_PARAM_DESCRIPTION =
  "Commit exactly the board file(s) this call wrote: path-scoped add and `git commit --only`, refused if any of those files already has a staged change, and verified to contain only those files. Default false. Leave it false in a worker seat: the pen commits ledger files (N-109), and with one pen per repo the pen decides when. A git hook in the repository can refuse the commit: the file stays written and uncommitted, and the reply gives the last lines of the hook's output. A writer in another process between this write and the commit is not serialized.";

/**
 * The MCP schema's short form: it repeats on every board write tool, so it
 * carries only what a caller cannot infer from the name (scope, the refusal,
 * the seat rule). The long form above is the CLI --help wording.
 */
export const MCP_COMMIT_PARAM_DESCRIPTION =
  "Commit only the file(s) this call wrote; refused if one is already staged. Pen only.";

// --- The single source of every reply string ---

export const BOARD_GIT_TEXT = {
  stateLine: (path: string, state: string) => `Git: ${path} ${state}`,
  noGit: (path: string, reason: string) => `Git: ${path} no git (${reason})`,
  notARepository: "not a repository",
  gitUnavailable: "git unavailable",
  /** A repository lookup that failed for any reason other than "not a repository". */
  unavailableAt: (path: string, detail: string) => `Git: ${path} unavailable (${detail})`,
  unavailableState: (detail: string) => `unavailable (${detail})`,
  unavailableReason: (detail: string) => `unavailable: ${detail}`,
  timedOut: "timed out",
  commitSkipped: (reason: string) => `Git: commit skipped (${reason})`,
  nothingToCommit: "nothing to commit",
  detachedHead: "detached HEAD",
  alreadyStaged: (path: string) => `${path} already staged by another change`,
  commitFailed: (firstLine: string) => `commit failed: ${firstLine}`,
  /** ISS-1544: under a refusal of more than one line; the excerpt lines follow it. `omitted` is null when it was not counted. */
  writtenNotCommitted: (files: string, shown: number, omitted: number | null, blankEnd: boolean) => {
    const last = `last ${shown === 1 ? "line" : `${shown} lines`}`;
    const which = shown === 0 ? " was too long to keep, and its start and its end are blank"
      : blankEnd ? `, ${last} of its start (its end is blank; what is between them is not shown):`
      : omitted === 0 ? ":"
      : `, ${last} (${omitted === null ? "earlier output" : `${omitted} earlier`} left out):`;
    return `${files} written and NOT committed; git's output${which}`;
  },
  /** ISS-1560: the index after an add or a commit that failed. Paths are relative to the repository named. */
  nothingLeftStaged: "Git: this call left nothing staged",
  leftStaged: (detail: string, repo: string, command: string) =>
    `Git: could not unstage what this call staged (${detail}); nothing was forced. In ${repo} run: ${command}`,
  /** No failure: what is staged may be another writer's, so it stays. */
  leftAlone: (why: string, repo: string, command: string) => `Git: nothing was unstaged: ${why}. To unstage by hand, in ${repo} run: ${command}`,
  stagedByWhom: (command: string, files: string) => `${command} failed, so this call cannot tell who staged ${files}`,
  stillRunning: (command: string) => `${command} did not end after it was killed, so what is staged is uncertain`,
  /** ISS-1560: git made the commit and failed after it. */
  failedAfterCommit: (detail: string) =>
    `the commit is there, but the git command failed (${detail}); a hook that runs after a commit may not have run to its end`,
  headUnread: (failed: string, detail: string) =>
    `git commit failed (${failed}), and whether it made the commit is not known: HEAD could not be read (${detail})`,
  headHoldsOther: (files: string) => `HEAD moved, and was not seen to hold what this call staged in ${files}`,
  commitOutputNote: (note: string) => `Git: ${note}`,
  commitOutputLine: (line: string) => `Git:   ${line}`,
  verificationFailed: (list: string) => `Git: commit verification failed (HEAD changed ${list})`,
  shaLookupFailed: (detail: string) => `commit created; SHA lookup failed: ${detail}`,
  verificationFailedReason: (reason: string) => `Git: commit verification failed (${reason})`,
  committed: (sha: string) => `Git: committed ${sha}`,
  /** ISS-1427 C1: named when a write left its file uncommitted and the caller did not ask for a commit. */
  commitHint: "Git: not committed; commit: true (CLI --commit) commits exactly this call's file(s) locally and never pushes (pen seat).",
  /** ISS-1427 C4: named after a commit when the branch is ahead of its upstream. */
  landHint: (ahead: number) => `Git: ${ahead} local commit${ahead === 1 ? "" : "s"} not on the upstream; storybloq land publishes through the land gate.`,
  /** T-538: a file the write needs in the same commit (copied evidence) did not make it. */
  incomplete: (list: string) => `Git: commit incomplete (${list} not committed)`,
  /** T-538: copied evidence in another repository than its ticket; nothing is committed. */
  splitRepositories: (ledger: string, evidence: string) =>
    `the ticket is in ${ledger} and its evidence in ${evidence}; they must be committed together in one repository`,
  splitIncomplete: (reason: string) => `Git: commit incomplete (${reason}; nothing committed)`,
  /** ISS-1561: files that are only right together. */
  apart: (places: string) => `${places}, but one commit must hold them all`,
  unseenChange: (why: string) => `${why}, though git reports no change (a file marked assume-unchanged or skip-worktree reads so)`,
  /** ISS-1561: files of an earlier call, which the commit option of this one does not cover. */
  notCommitted: (files: string, repo: string, command: string) =>
    `Git: not committed: ${files}. This call commits only what it wrote. To commit by hand, in ${repo} run: ${command}`,
  sectionHeading: "## Board not committed",
  untrackedLine: (count: string, ids: string) => `Untracked (${count}): ${ids}`,
  modifiedLine: (count: string, ids: string) => `Modified (${count}): ${ids}`,
  differsLine: (head: string, base: string, count: string, ids: string) =>
    `On ${head}, differs from origin/${base} (${count})${ids ? `: ${ids}` : ""}`,
  branchSkipped: (reason: string) => `Branch comparison skipped: ${reason}`,
  partialScan: (names: string) => `Partial scan: ${names}`,
  unavailable: (reason: string) => `Board git state unavailable: ${reason}`,
} as const;

/**
 * The commit verb for each tool or command suffix. `snapshot` is absent on
 * purpose: it writes only ignored paths, so it can never commit.
 */
export const COMMIT_VERBS: Readonly<Record<string, string>> = {
  create: "created",
  update: "updated",
  append: "appended",
  add: "added",
  set: "set",
  unset: "unset",
  reinforce: "reinforced",
  accept: "accepted",
  propose: "proposed",
  supersede: "superseded",
  withdraw: "withdrawn",
  // T-567: the two ending verbs.
  complete: "completed",
  expire: "expired",
  reserve: "reserved",
  assign: "assigned",
  release: "released",
  attach: "attached",
  change: "changed",
  reopen: "reopened",
  resolve: "resolved",
  retire: "retired",
  coordinate: "coordinated",
  rebind: "rebound",
  // T-577: node register, unregister and unlink (--commit commits only the root's own file).
  register: "registered",
  unregister: "unregistered",
  unlink: "unlinked",
  contest: "contested",
  write: "written",
  init: "initialized",
  delete: "deleted",
  move: "moved",
  rename: "renamed",
  clear: "cleared",
  start: "started",
  unclaim: "unclaimed",
  link: "linked",
  remove: "removed",
  defer: "deferred",
  restore: "restored",
  enable: "enabled",
  rotate: "rotated",
  compact: "compacted",
  rebase: "rebased",
  // T-538: `checkpoint evidence` commits the ticket and the one file it copied
  // under docs/checkpoints, so a fresh clone has what the ref names.
  evidence: "evidence added",
  // CLI command leaves whose last token is not a verb.
  meta: "updated",
  brief: "rebased",
};

/** ISS-1427 C4: the cue's one git call is best effort and short; the write is already done. */
const LAND_HINT_TIMEOUT_MS = 1000;

/** ISS-1427 C1: a written file in one of these states is one `commit: true` would have committed. */
const UNCOMMITTED_STATES: ReadonlySet<string> = new Set(["untracked", "modified"]);

/** Tools that never commit, whatever `commit` says. */
export const COMMIT_INELIGIBLE_TOOLS: readonly string[] = ["storybloq_snapshot", "snapshot"];

/** The verb key of a tool (`storybloq_ticket_meta_set`) or CLI command (`set-overrides`). */
export function commitVerbKey(tool: string): string {
  const last = tool.split(/[_ ]/).pop() ?? tool;
  return last.split("-")[0] ?? last;
}

// --- Git runner ---

export interface GitRawResult {
  readonly ok: boolean;
  readonly code: number | null;
  /** Untrimmed: porcelain's leading space is data. */
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnError: string | null;
  /** stdout reached `maxBytes` and was cut there. */
  readonly truncated: boolean;
  /** ISS-1544: the end of a failed command's stderr and some of what came before it, for a caller that asked (`keepStderrEnd`), when it outgrew what is kept; else absent. */
  readonly stderrEnd?: Buffer;
  /** ISS-1560: git was killed at the limit and was not seen to end, so it may still write; else absent. */
  readonly mayStillRun?: true;
}

export interface GitRawOptions {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly input?: string;
  /** ISS-1544: also keep the end of stderr, for a command whose last lines matter. */
  readonly keepStderrEnd?: boolean;
  /**
   * ISS-1560: for a command that holds `index.lock`. On a timeout git is asked
   * to end first, so that it removes its locks; killed at once it leaves them,
   * and every later git command in the repository fails on them. The result
   * comes when git has ended, so that the next command does not run beside it.
   */
  readonly releaseLocks?: boolean;
  /**
   * ISS-1432: the base environment. Absent means the environment the active
   * report runs under (`BoardWriteContext.gitEnv`), else the process env.
   */
  readonly env?: NodeJS.ProcessEnv;
}

/** ISS-1432: the git environment of the report in progress, if its context set one. */
const reportGitEnv = new AsyncLocalStorage<NodeJS.ProcessEnv>();

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
/** How long a git that was asked to end may take before it is killed, and then again before it counts as still running. */
const END_WAIT_MS = 2000;
/** What is kept of stderr: its start in `stderr`, its end in `stderrEnd`. */
const STDERR_KEPT_BYTES = 64 * 1024;
/**
 * How much `stderrEnd` holds in front of that end, to read the end by: whether
 * it starts a line, and whether it starts inside a terminal sequence.
 */
const STDERR_BEFORE_END_BYTES = 1024;

/**
 * Runs git with raw output. Every call uses literal pathspecs, so a path is
 * never read as a glob or magic signature. Optional index locks are off, so a
 * read never contends with a concurrent writer for `index.lock`.
 */
export function runGitRaw(cwd: string, args: readonly string[], opts: GitRawOptions = {}): Promise<GitRawResult> {
  const timeoutMs = Math.max(1, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  return new Promise((resolvePromise) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let stderr = "";
    const stderrDecoder = new StringDecoder("utf8");
    let stderrRoom = STDERR_KEPT_BYTES;
    let stderrEnd: OutputEnd | null = null;
    let timedOut = false;
    let endTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: Omit<GitRawResult, "stdout" | "stderr" | "truncated" | "timedOut" | "stderrEnd">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(endTimer);
      const end = result.ok ? null : stderrEnd?.end();
      resolvePromise({
        ...result, stdout: Buffer.concat(chunks).toString("utf-8"), stderr: stderr + (stderrRoom > 0 ? stderrDecoder.end() : ""), truncated, timedOut,
        ...(end ? { stderrEnd: end } : {}),
      });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", ["--literal-pathspecs", ...args], {
        cwd,
        env: { ...(opts.env ?? reportGitEnv.getStore() ?? process.env), GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolvePromise({ ok: false, code: null, stdout: "", stderr: "", timedOut: false, truncated: false, spawnError: (err as NodeJS.ErrnoException).code ?? String(err) });
      return;
    }
    const ended = (code: number | null) => finish({ ok: !truncated && !timedOut && code === 0, code: truncated || timedOut ? null : code, spawnError: null });
    /** Ends the wait at the limit. What outlives it must not keep this process alive: a hook that still holds git's pipes, or git itself. */
    const giveUp = (code: number | null, mayStillRun = false) => {
      if (mayStillRun) finish({ ok: false, code: null, spawnError: null, mayStillRun });
      else ended(code);
      child.stdin!.destroy();
      child.stdout!.destroy();
      child.stderr!.destroy();
      child.unref();
    };
    const timer = setTimeout(() => {
      const gone = child.exitCode !== null || child.signalCode !== null;
      // Git has ended and its output is whole; only a hook that outlives it holds a pipe. Git's own status stands.
      if (gone && child.stdout!.readableEnded) { giveUp(child.exitCode); return; }
      timedOut = true;
      if (gone || !opts.releaseLocks) {
        child.kill("SIGKILL");
        giveUp(null);
        return;
      }
      child.once("exit", () => giveUp(null));
      endTimer = setTimeout(() => {
        child.kill("SIGKILL");
        endTimer = setTimeout(() => giveUp(null, true), END_WAIT_MS);
      }, END_WAIT_MS);
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout!.on("data", (chunk: Buffer) => {
      if (truncated) return;
      if (size + chunk.length > maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - size));
        size = maxBytes;
        truncated = true;
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      if (stderrRoom > 0) stderr += stderrDecoder.write(chunk.subarray(0, stderrRoom));
      stderrRoom = Math.max(0, stderrRoom - chunk.length);
      if (opts.keepStderrEnd) (stderrEnd ??= new OutputEnd(STDERR_KEPT_BYTES, STDERR_BEFORE_END_BYTES)).push(chunk);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      // At the limit it says that git could not be signalled; its end is waited for all the same.
      if (!timedOut) finish({ ok: false, code: null, spawnError: err.code ?? err.message });
    });
    child.on("close", ended);
    child.stdin!.on("error", () => { /* git exited before reading its input */ });
    child.stdin!.end(opts.input ?? "");
  });
}

function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? "unknown error";
}

/** ISS-1544: the bounds of the excerpt a refused commit carries. */
const EXCERPT_MAX_LINES = 20;
const EXCERPT_LINE_CHARS = 200;
const EXCERPT_MAX_BYTES = 2048;

/** Terminal sequences: CSI (colour, cursor), OSC (titles, links), and any other two-byte escape. */
const TERMINAL_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -~]/g;
/** What is left that acts on a terminal, breaks a line or draws nothing (the class display-text.ts replaces). */
const UNPRINTABLE = /[\p{Cc}\u2028\u2029\p{Default_Ignorable_Code_Point}\p{Surrogate}]/gu;

/** The non-blank lines of a command's output, with nothing left that acts on a terminal or forges a line. */
function plainLines(text: string): string[] {
  return text.split("\n")
    .map((line) => line.replace(TERMINAL_SEQUENCE, "").replace(/\r+$/, "").replace(/[\t\r]/g, " ").replace(UNPRINTABLE, "").trimEnd())
    .filter((line) => line.trim().length > 0);
}

export interface CommitOutputExcerpt {
  /** The last lines, oldest first, each capped; the last ones of its start when its end was blank. */
  readonly lines: string[];
  /** How many earlier non-blank lines are not in `lines`; null when earlier output was dropped uncounted. */
  readonly omittedLines: number | null;
}

/** One line within the excerpt's length bound: its start, or its end when only that is known. */
function capLine(line: string, keep: "start" | "end" = "start"): string {
  const chars = [...line];
  if (keep === "end") return `...${chars.slice(-(EXCERPT_LINE_CHARS - 3)).join("")}`;
  return chars.length > EXCERPT_LINE_CHARS ? `${chars.slice(0, EXCERPT_LINE_CHARS - 3).join("")}...` : line;
}

/** The last of these lines that fit the excerpt's bounds, oldest first. */
function lastLines(all: readonly string[]): string[] {
  const lines: string[] = [];
  let bytes = 0;
  for (let i = all.length - 1; i >= 0 && lines.length < EXCERPT_MAX_LINES; i--) {
    const line = capLine(all[i]!);
    bytes += Buffer.byteLength(line);
    if (bytes > EXCERPT_MAX_BYTES) break;
    lines.unshift(line);
  }
  return lines;
}

/** A terminal sequence that output breaks off in, on its last line: a title that an earlier line never finished takes nothing after it. */
const SEQUENCE_BROKEN_OFF = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b\n]*)?$/;

/**
 * The lines of the kept end of stderr. What is shown starts one byte before
 * it: that byte is a newline, or it is on a line whose start is gone. When
 * only such a line has anything to see, its end is what there is to show,
 * from the first whole character. The rest of a terminal sequence is left out
 * when `end` holds the start of that sequence; without its start it cannot be
 * told from text, so it is shown.
 */
function endLines(end: Buffer): string[] {
  const first = end.length - STDERR_KEPT_BYTES - 1;
  const newline = end.indexOf(0x0a, first);
  const whole = newline < 0 ? [] : plainLines(end.subarray(newline + 1).toString("utf-8"));
  if (whole.length > 0) return whole;
  const line = end.lastIndexOf(0x0a, first) + 1;
  let from = first;
  for (const sequence of end.toString("latin1", line, newline < 0 ? end.length : newline).matchAll(TERMINAL_SEQUENCE)) {
    if (line + sequence.index >= first) break;
    from = Math.max(from, line + sequence.index + sequence[0].length);
  }
  for (let skipped = 0; skipped < 3 && (end[from]! & 0xc0) === 0x80; skipped++) from++;
  return plainLines(end.subarray(from).toString("utf-8")).map((text) => capLine(text, "end"));
}

/** The lines of the kept start of stderr, for output that went on after it. */
function startLines(kept: string): string[] {
  const start = kept.replace(SEQUENCE_BROKEN_OFF, "");
  const all = plainLines(start);
  const brokenOff = plainLines(start.slice(start.lastIndexOf("\n") + 1)).length > 0;
  return brokenOff ? [...all.slice(0, -1), `${all.at(-1)!}...`] : all;
}

/**
 * What a refused commit's output says: the reason (its first line) and, when
 * that is not all of it, the end of the output within a line, a length and a
 * byte bound. The end, because a scanner prints its banner first and its
 * finding last. Two cases, and nothing is guessed from the text:
 * - the output was kept whole: one line is the reason, whole, as it always
 *   was; more lines give an excerpt and an exact count;
 * - it was longer than is kept: always an excerpt, a capped reason and no
 *   count, also when it was one single line (a reason of 64 KiB before). When
 *   its end is blank, the last lines of its start are shown.
 */
function refusedCommitOutput(result: GitRawResult): { reason: string; output: CommitOutputExcerpt | null; blankEnd: boolean } {
  if (!result.stderrEnd) {
    const all = plainLines(result.stderr || result.stdout);
    const reason = all[0]?.trim() ?? firstLine("");
    if (all.length <= 1) return { reason, output: null, blankEnd: false };
    const lines = lastLines(all);
    return { reason: capLine(reason), output: { lines, omittedLines: all.length - lines.length }, blankEnd: false };
  }
  const start = startLines(result.stderr);
  const end = endLines(result.stderrEnd);
  const lines = lastLines(end.length > 0 ? end : start);
  const reason = start[0]?.trim() ?? lines[0] ?? firstLine("");
  return { reason: capLine(reason), output: { lines, omittedLines: null }, blankEnd: end.length === 0 };
}

/** A failed command's first stderr line, or why it produced none. */
function failureDetail(result: GitRawResult): string {
  if (result.timedOut) return BOARD_GIT_TEXT.timedOut;
  if (result.spawnError) return BOARD_GIT_TEXT.gitUnavailable;
  return firstLine(result.stderr);
}

// --- Porcelain parsing and the state table ---

export interface StatusEntry {
  readonly xy: string;
  readonly path: string;
  readonly origPath?: string;
}

/**
 * Parses `status --porcelain=v1 -z` into complete logical entries. A rename or
 * copy needs both of its NUL-terminated fields; when output was cut at the cap,
 * an entry missing a field (or an unterminated trailing record) is discarded
 * whole and `incomplete` is set.
 */
export function parseStatusZ(stdout: string, truncated: boolean): { entries: StatusEntry[]; incomplete: boolean } {
  const fields = stdout.split("\0");
  // A complete output ends with NUL, leaving one empty trailing field. When cut,
  // the trailing field is unterminated (or the empty one after a cut at a NUL).
  const trailing = fields.pop() ?? "";
  let incomplete = truncated && trailing.length > 0;
  const entries: StatusEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    if (field.length < 4) {
      incomplete = true;
      continue;
    }
    const xy = field.slice(0, 2);
    const path = field.slice(3);
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      if (i + 1 >= fields.length) {
        incomplete = true;
        break;
      }
      entries.push({ xy, path, origPath: fields[++i]! });
      continue;
    }
    entries.push({ xy, path });
  }
  return { entries, incomplete };
}

/** Parses NUL-separated names (`diff --name-only -z`), dropping an unterminated tail when cut. */
export function parseNamesZ(stdout: string, truncated: boolean): { names: string[]; incomplete: boolean } {
  const fields = stdout.split("\0");
  const trailing = fields.pop() ?? "";
  return { names: fields.filter((name) => name.length > 0), incomplete: truncated && trailing.length > 0 };
}

const STAGED_CODES = "MARC";

/** The state of one porcelain row (the "XY" pair). */
export function stateOf(xy: string): string {
  const x = xy[0] ?? " ";
  const y = xy[1] ?? " ";
  if (xy === "??") return "untracked";
  if (xy === "!!") return "ignored";
  if (x === "U" || y === "U" || xy === "AA" || xy === "DD") return "conflict";
  if (x === "D" || y === "D") return "deleted";
  if (x === "T" || y === "T") return "modified";
  if (STAGED_CODES.includes(x) && y === "M") return "staged, modified";
  if (STAGED_CODES.includes(x) && y === " ") return "staged";
  if (x === " " && y === "M") return "modified";
  return `unknown (${xy})`;
}

// --- Write side ---

export interface BoardGitEntry {
  readonly path: string;
  readonly state: string;
}

export interface BoardGitCommitOutcome {
  readonly repo: string;
  readonly outcome: "committed" | "skipped" | "verification_failed" | "incomplete";
  readonly sha?: string;
  readonly reason?: string;
  readonly paths: string[];
  /** ISS-1544: git refused the commit with more than one line of output (a hook's report). ISS-1560: or it made the commit and failed after it. */
  readonly note?: string;
  readonly output?: CommitOutputExcerpt;
  /** ISS-1560: set only when paths of this call are, or may be, still staged after a git command that failed: why, and what unstages them. */
  readonly leftStaged?: LeftStaged;
}

interface LeftStaged {
  readonly reason: string;
  readonly command: string;
}

interface CommitResult {
  readonly outcome: BoardGitCommitOutcome;
  readonly lines: string[];
}

export interface BoardWriteReport {
  /** Markdown lines, in order. */
  readonly lines: string[];
  readonly git: BoardGitEntry[];
  readonly gitCommit?: BoardGitCommitOutcome[];
  readonly gitUnavailable?: { reason: string };
}

interface Target {
  readonly abs: string;
  readonly kind: BoardTargetKind;
  /** Repo-relative path, set once the repository is known. */
  rel: string;
  /** Project-relative fallback for a path outside any repository. */
  readonly display: string;
  /** T-538: must be in the commit for the write to be whole. */
  readonly required: boolean;
  /** ISS-1538: the record the command acted on. */
  readonly primary: boolean;
}

interface RepoGroup {
  readonly top: string;
  readonly targets: Target[];
}

/** `.story/...` relative to the project, for a path git cannot place. */
function projectRelative(abs: string): string {
  const marker = `${sep}.story${sep}`;
  const at = abs.lastIndexOf(marker);
  return at >= 0 ? abs.slice(at + 1).split(sep).join("/") : abs;
}

function realPathOf(abs: string): string {
  try {
    return join(realpathSync(dirname(abs)), basename(abs));
  } catch {
    return abs;
  }
}

/** Exit 128 naming a non-repository; any other failure (ownership, permissions) is not "no repository". */
function isNotARepository(result: GitRawResult): boolean {
  return result.code === 128 && /not a git repository/i.test(result.stderr);
}

/** The no-git reason, or null when the lookup failed for another reason (reported as unavailable). */
function noGitReason(result: GitRawResult): string | null {
  if (result.timedOut) return BOARD_GIT_TEXT.timedOut;
  if (result.spawnError) return BOARD_GIT_TEXT.gitUnavailable;
  return isNotARepository(result) ? BOARD_GIT_TEXT.notARepository : null;
}

async function readStates(top: string, targets: Target[]): Promise<Map<string, string>> {
  const states = new Map<string, string>();
  const status = await runGitRaw(top, ["status", "--porcelain=v1", "-z", "-uall", "--ignored=matching", "--", ...targets.map((t) => t.rel)]);
  const rows = new Map<string, string>();
  if (status.ok) {
    for (const entry of parseStatusZ(status.stdout, status.truncated).entries) rows.set(entry.path, entry.xy);
  }
  // An ignored directory is one `!!` row for the directory (even with -uall),
  // so a path with no row of its own takes its enclosing directory row.
  const dirRows = [...rows.entries()].filter(([path]) => path.endsWith("/"));
  for (const target of targets) {
    const xy = rows.get(target.rel) ?? dirRows.find(([dir]) => target.rel.startsWith(dir))?.[1];
    if (!status.ok) {
      states.set(target.rel, `unknown (${firstLine(status.stderr)})`);
    } else if (xy !== undefined) {
      states.set(target.rel, stateOf(xy));
    } else if ((await runGitRaw(top, ["cat-file", "-e", `HEAD:${target.rel}`])).ok) {
      states.set(target.rel, "committed");
    } else {
      states.set(target.rel, target.kind === "delete" ? "removed (was untracked)" : "unknown (no status row)");
    }
  }
  return states;
}

function idFromJsonText(text: string, rel: string): string {
  const stem = basename(rel, extname(rel));
  if (extname(rel) !== ".json") return stem;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const id = typeof parsed.displayId === "string" && parsed.displayId ? parsed.displayId
      : typeof parsed.id === "string" && parsed.id ? parsed.id : null;
    return id ?? stem;
  } catch {
    return stem;
  }
}

async function commitMessageId(top: string, target: Target): Promise<string> {
  if (target.kind === "delete") {
    const shown = await runGitRaw(top, ["show", `HEAD:${target.rel}`], { maxBytes: 256 * 1024 });
    return idFromJsonText(shown.ok ? shown.stdout : "", target.rel);
  }
  try {
    return idFromJsonText(readFileSync(target.abs, "utf-8"), target.rel);
  } catch {
    return basename(target.rel, extname(target.rel));
  }
}

/**
 * ISS-1538: one line that says what happened. The command's verb goes to the
 * record it acted on, or to the only kind of record it wrote; the files
 * written with it are counted, never named with that verb. When the command
 * named its record and this commit does not hold it (another repository,
 * ignored, unchanged, not written), the files it does hold changed.
 */
async function commitSubject(top: string, tool: string, changed: readonly Target[], primaryDeclared: boolean): Promise<string> {
  const primary = changed.find((t) => t.primary);
  const named = primary ?? changed[0]!;
  const verb = primaryDeclared && !primary ? COMMIT_VERBS.change! : COMMIT_VERBS[commitVerbKey(tool)] ?? "updated";
  const others = changed.filter((t) => t !== named).length;
  const rest = others === 0 ? "" : `; ${others} other file${others === 1 ? "" : "s"} changed`;
  return `docs(story): ${await commitMessageId(top, named)} ${verb}${rest}`;
}

/** A path as one shell word. */
function shellWord(path: string): string {
  return /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;
}

/** `git` and these paths for a command typed by hand. Every call here passes paths literally; typed, a name with one of these characters is a pattern. */
function forShell(paths: readonly string[]): { readonly git: string; readonly words: string } {
  return { git: paths.some((path) => /[*?[\\]|^:/.test(path)) ? "git --literal-pathspecs" : "git", words: paths.map(shellWord).join(" ") };
}

/** HEAD's commit, null in a repository without a first one, or why git could not say. */
async function readHead(top: string): Promise<{ readonly sha: string | null } | { readonly unread: string }> {
  const ref = await runGitRaw(top, ["rev-parse", "--verify", "-q", "HEAD"]);
  if (ref.ok) return { sha: ref.stdout.trim() };
  // No first commit only on the quiet "no such ref" exit; any other failure is not one.
  return ref.code === 1 ? { sha: null } : { unread: failureDetail(ref) };
}

/**
 * ISS-1560: those of these paths that are staged. When git cannot answer for
 * all of them it is asked one by one, and a path it cannot answer for counts:
 * nothing is called unstaged that was not seen to be.
 */
async function stagedOf(top: string, paths: readonly string[]): Promise<string[]> {
  const all = await runGitRaw(top, ["diff", "--cached", "--name-only", "-z", "--no-renames", "--", ...paths]);
  if (all.ok) return parseNamesZ(all.stdout, false).names;
  const staged: string[] = [];
  for (const path of paths) {
    if ((await runGitRaw(top, ["diff", "--cached", "--quiet", "--", path])).code !== 0) staged.push(path);
  }
  return staged;
}

/**
 * The command that unstages these paths by hand. `restore`, because agents are
 * told not to run `reset` in a checkout they share; it needs a first commit.
 */
async function unstageCommand(top: string, paths: readonly string[]): Promise<string> {
  const head = await readHead(top);
  const verb = "sha" in head && head.sha === null ? "reset -q" : "restore --staged";
  const { git, words } = forShell(paths);
  return `${git} ${verb} -- ${words}`;
}

/** What the reply says about the index after an add or a commit that failed. */
interface IndexAfter {
  readonly line: string;
  readonly leftStaged?: LeftStaged;
}

const NOTHING_LEFT: IndexAfter = { line: BOARD_GIT_TEXT.nothingLeftStaged };

function withIndex(result: CommitResult, index: IndexAfter): CommitResult {
  return { outcome: { ...result.outcome, ...(index.leftStaged ? { leftStaged: index.leftStaged } : {}) }, lines: [...result.lines, index.line] };
}

/**
 * ISS-1560: `failed` may have left paths of this call staged, and nothing more
 * is tried: the reply names them, why they stay, and the command that unstages
 * them. After a failed `git reset` they are this call's own. After an add or a
 * commit that is not certain: they may be another writer's change, so this is
 * no failure of ours.
 */
async function leaveIndex(top: string, paths: readonly string[], command: "git add" | "git commit" | "git reset", failed: GitRawResult): Promise<IndexAfter> {
  const staged = await stagedOf(top, paths);
  if (staged.length === 0 && !failed.mayStillRun) return NOTHING_LEFT;
  const own = command === "git reset";
  const reason = failed.mayStillRun ? BOARD_GIT_TEXT.stillRunning(command)
    : own ? failureDetail(failed) : BOARD_GIT_TEXT.stagedByWhom(command, staged.join(", "));
  const byHand = await unstageCommand(top, staged.length > 0 ? staged : paths);
  return { line: (own ? BOARD_GIT_TEXT.leftStaged : BOARD_GIT_TEXT.leftAlone)(reason, top, byHand), leftStaged: { reason, command: byHand } };
}

/**
 * ISS-1560: after a commit that did not happen, takes this call's paths out of
 * the index again. They were seen to be unstaged before the add, so "not
 * staged" is the state they had; the files on disk and every other staged
 * change are left alone.
 */
async function unstage(top: string, paths: readonly string[]): Promise<IndexAfter> {
  // `reset` reads HEAD itself, so it is right with and without a first commit, and it passes over a path that is out already.
  const undone = await runGitRaw(top, ["reset", "-q", "--", ...paths], { releaseLocks: true });
  return undone.ok ? NOTHING_LEFT : leaveIndex(top, paths, "git reset", undone);
}

/**
 * ISS-1560: a commit command that failed can have made the commit: a hook that
 * runs after it hangs, or the index cannot be written back. Null when it did
 * not: status 1 is git's refusal, which comes before the commit; else HEAD
 * tells. With another status git gave up by itself, so a HEAD that moved is
 * this call's commit when it holds the files, as they were staged or as a hook
 * rewrote them on disk; else it is another writer's. Without a status it is
 * this call's only when it changed exactly these files and nothing of them is
 * staged against it, because nobody else writes the index while git commits.
 */
async function commitAfterAll(top: string, paths: string[], parent: string | null, failed: GitRawResult): Promise<CommitResult | null> {
  if (failed.code === 1) return null;
  const exited = failed.code !== null;
  const head = await readHead(top);
  if ("unread" in head) return unverified(top, paths, BOARD_GIT_TEXT.headUnread(failureDetail(failed), head.unread));
  if (head.sha === parent) return null;
  const staged = await stagedOf(top, paths);
  if (exited && staged.length > 0 && !(await runGitRaw(top, ["diff", "--quiet", "HEAD", "--", ...paths])).ok) return null;
  const found = await verifyCommit(top, paths, parent);
  if (exited || staged.length === 0 || found.outcome.outcome !== "committed") return found;
  return unverified(top, paths, BOARD_GIT_TEXT.headHoldsOther(staged.join(", ")));
}

/** The outcome when a commit exists, or may, and is not seen to be exactly this call's: never "skipped". */
function unverified(repo: string, paths: string[], reason: string): CommitResult {
  return { outcome: { repo, outcome: "verification_failed", reason, paths }, lines: [BOARD_GIT_TEXT.verificationFailedReason(reason)] };
}

/** Whether what came after `parent` (null: there was no commit) changed exactly these files. */
async function verifyCommit(top: string, paths: string[], parent: string | null): Promise<CommitResult> {
  const repo = top;
  const verify = parent === null
    ? await runGitRaw(top, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-z", "--no-renames", "-r", "HEAD"])
    : await runGitRaw(top, ["diff", "--name-only", "-z", "--no-renames", parent, "HEAD"]);
  // C-v4.1 commit 7: the full sha, in the outcome and in the "Git: committed" line (CLI and MCP).
  const shortRef = await runGitRaw(top, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const sha = shortRef.stdout.trim();
  // A commit exists by now, so a failed lookup is never "skipped"; without a
  // sha there is no committed outcome either.
  const shaKnown = shortRef.ok && sha.length > 0;
  const inHead = parseNamesZ(verify.stdout, verify.truncated).names;
  const expected = [...paths].sort();
  const actual = [...inHead].sort();
  if (!verify.ok || expected.length !== actual.length || expected.some((p, i) => p !== actual[i])) {
    return {
      outcome: { repo, outcome: "verification_failed", ...(shaKnown ? { sha } : {}), reason: `HEAD changed ${actual.join(", ")}`, paths },
      lines: [BOARD_GIT_TEXT.verificationFailed(actual.join(", "))],
    };
  }
  if (!shaKnown) return unverified(repo, paths, BOARD_GIT_TEXT.shaLookupFailed(shortRef.ok ? "empty output" : failureDetail(shortRef)));
  return { outcome: { repo, outcome: "committed", sha, paths }, lines: [BOARD_GIT_TEXT.committed(sha)] };
}

async function commitGroup(group: RepoGroup, tool: string, states: Map<string, string>, primaryDeclared: boolean): Promise<CommitResult> {
  const { top } = group;
  const repo = top;
  const skip = (reason: string, paths: string[]): CommitResult => ({
    outcome: { repo, outcome: "skipped", reason, paths },
    lines: [BOARD_GIT_TEXT.commitSkipped(reason)],
  });
  const eligible = COMMIT_INELIGIBLE_TOOLS.includes(tool)
    ? []
    : group.targets.filter((t) => {
      const state = states.get(t.rel);
      return state !== "ignored" && state !== "removed (was untracked)";
    });
  if (eligible.length === 0) return skip(BOARD_GIT_TEXT.nothingToCommit, []);

  const symbolic = await runGitRaw(top, ["symbolic-ref", "-q", "HEAD"]);
  if (!symbolic.ok) {
    return skip(symbolic.code === 1 ? BOARD_GIT_TEXT.detachedHead : BOARD_GIT_TEXT.commitFailed(firstLine(symbolic.stderr)), eligible.map((t) => t.rel));
  }
  // A HEAD that cannot be read is not a reason to commit as a root commit.
  const head = await readHead(top);
  if ("unread" in head) return skip(BOARD_GIT_TEXT.commitFailed(head.unread), eligible.map((t) => t.rel));
  const unborn = head.sha === null;

  // Step 0: only files that differ from HEAD commit; a byte-identical rewrite is already committed.
  const changed: Target[] = [];
  for (const target of eligible) {
    if (unborn) { changed.push(target); continue; }
    const state = states.get(target.rel);
    if (state === "untracked") { changed.push(target); continue; }
    const diff = await runGitRaw(top, ["diff", "--quiet", "HEAD", "--", target.rel]);
    if (diff.code === 1) changed.push(target);
    else if (diff.code !== 0) return skip(BOARD_GIT_TEXT.commitFailed(firstLine(diff.stderr)), eligible.map((t) => t.rel));
  }
  if (changed.length === 0) return skip(BOARD_GIT_TEXT.nothingToCommit, []);
  const paths = changed.map((t) => t.rel);

  // Step 2: never ship or clobber a staged change that is not ours.
  for (const path of paths) {
    const cached = await runGitRaw(top, ["diff", "--cached", "--quiet", "--", path]);
    if (cached.code === 1) return skip(BOARD_GIT_TEXT.alreadyStaged(path), paths);
    if (cached.code !== 0) return skip(BOARD_GIT_TEXT.commitFailed(firstLine(cached.stderr)), paths);
  }

  let parent: string | null = null;
  if (!unborn) {
    const parentRef = await runGitRaw(top, ["rev-parse", "HEAD"]);
    if (!parentRef.ok || !parentRef.stdout.trim()) return skip(BOARD_GIT_TEXT.commitFailed(failureDetail(parentRef)), paths);
    parent = parentRef.stdout.trim();
  }
  const message = await commitSubject(top, tool, changed, primaryDeclared);
  const add = await runGitRaw(top, ["add", "--", ...paths], { releaseLocks: true });
  if (!add.ok) {
    // ISS-1560: git writes a new index whole or not at all, but it can write one and then fail, so its failure does not say whose the staged files are.
    return withIndex(skip(BOARD_GIT_TEXT.commitFailed(failureDetail(add)), paths), await leaveIndex(top, paths, "git add", add));
  }
  const commit = await runGitRaw(top, ["commit", "--only", "-m", message, "--", ...paths], { timeoutMs: 120_000, keepStderrEnd: true, releaseLocks: true });
  if (commit.ok) return verifyCommit(top, paths, parent);

  // ISS-1544: only the caller sees the excerpt (a scanner may print what it matched); it is never stored.
  const { reason, output, blankEnd } = commit.timedOut ? { reason: BOARD_GIT_TEXT.timedOut, output: null, blankEnd: false } : refusedCommitOutput(commit);
  const found = await commitAfterAll(top, paths, parent, commit);
  // While git commits nobody else writes the index, so what is staged at these paths is this call's: as long as git
  // ended by itself, or was ended and left HEAD where it was. Else nobody knows, and nothing is unstaged.
  const ours = commit.code !== null || (!found && !commit.mayStillRun);
  const index = ours ? await unstage(top, paths) : await leaveIndex(top, paths, "git commit", commit);
  if (found) {
    if (found.outcome.outcome !== "committed") return withIndex(found, index);
    const note = BOARD_GIT_TEXT.failedAfterCommit(reason);
    return withIndex({ outcome: { ...found.outcome, note }, lines: [...found.lines, BOARD_GIT_TEXT.commitOutputNote(note)] }, index);
  }
  const refused = withIndex(skip(BOARD_GIT_TEXT.commitFailed(reason), paths), index);
  if (!output) return refused;
  const files = paths.length === 1 ? paths[0]! : `${paths[0]!} and ${paths.length - 1} more`;
  const note = BOARD_GIT_TEXT.writtenNotCommitted(files, output.lines.length, output.omittedLines, blankEnd);
  return {
    outcome: { ...refused.outcome, note, output },
    lines: [...refused.lines, BOARD_GIT_TEXT.commitOutputNote(note), ...output.lines.map(BOARD_GIT_TEXT.commitOutputLine)],
  };
}

/**
 * T-538: a ledger file that names copied evidence must land in the same
 * commit as that evidence. Both sides need a repository lookup that worked,
 * and it must be one repository; otherwise (a nested repository or submodule
 * under docs/, an unversioned project, a lookup that failed for either side)
 * no commit can carry both, so none is made. Null when no evidence is
 * required or both share one repository.
 */
function repositorySplit(groups: readonly RepoGroup[], unplaced: readonly Target[]): string | null {
  const isEvidence = (t: Target) => t.required && !isBoardPath(t.abs);
  if (!groups.some((g) => g.targets.some(isEvidence)) && !unplaced.some(isEvidence)) return null;
  const noRepo = (t: Target) => `${t.display} (no repository)`;
  const ledger = [
    ...groups.filter((g) => g.targets.some((t) => isBoardPath(t.abs))).map((g) => g.top),
    ...unplaced.filter((t) => isBoardPath(t.abs)).map(noRepo),
  ];
  const evidence = [
    ...groups.filter((g) => g.targets.some(isEvidence)).map((g) => g.top),
    ...unplaced.filter(isEvidence).map(noRepo),
  ];
  const placed = (name: string) => groups.some((g) => g.top === name);
  if (ledger.length === 1 && evidence.length === 1 && ledger[0] === evidence[0] && placed(ledger[0]!)) return null;
  return BOARD_GIT_TEXT.splitRepositories(ledger.length > 0 ? ledger.join(", ") : "no repository", evidence.join(", "));
}

/** ISS-1561: the same for files that are only right together: one repository holds all of them, or nothing is committed in any. */
function togetherSplit(groups: readonly RepoGroup[], unplaced: readonly Target[]): string | null {
  const placed = groups.filter((g) => g.targets.some((t) => t.required));
  const nowhere = unplaced.filter((t) => t.required);
  if (placed.length <= 1 && nowhere.length === 0) return null;
  return BOARD_GIT_TEXT.apart([
    ...placed.flatMap((g) => g.targets.filter((t) => t.required).map((t) => `${t.display} is in ${g.top}`)),
    ...nowhere.map((t) => `no repository was found for ${t.display}`),
  ].join(", "));
}

/** What is at this path when it is not a regular file, else null. A link is not followed, because git tracks the link and not what it points to. */
export function notRegularFile(path: string): "missing" | "a link" | "not a regular file" | "not readable" | null {
  try {
    const stat = lstatSync(path);
    if (stat.isFile()) return null;
    return stat.isSymbolicLink() ? "a link" : "not a regular file";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "not readable";
  }
}

/**
 * ISS-1561: why HEAD does not hold this file as it is on disk, or null when it
 * does. By content: git's own report passes over a file that the index marks
 * assume-unchanged or skip-worktree.
 */
async function notInHead(top: string, rel: string): Promise<string | null> {
  const other = notRegularFile(join(top, rel));
  if (other !== null) return `is ${other}`;
  const held = await runGitRaw(top, ["rev-parse", "--verify", "-q", `HEAD:${rel}`]);
  if (!held.ok) return held.code === 1 ? "is not in HEAD" : `could not be compared with HEAD (${failureDetail(held)})`;
  // Byte for byte, or as git would store it (line endings, filters): a file is in HEAD either way.
  for (const how of [["--no-filters"], []]) {
    const disk = await runGitRaw(top, ["hash-object", ...how, "--", rel]);
    if (!disk.ok) return `could not be compared with HEAD (${failureDetail(disk)})`;
    if (disk.stdout === held.stdout) return null;
  }
  return "differs from HEAD";
}

/**
 * ISS-1561: what keeps files that are only right together out of one commit,
 * read before anything is staged. A missing file would be committed as
 * deleted, and an ignored one, or one that only reads as committed, would be
 * left out silently.
 */
async function togetherBlocked(group: RepoGroup, states: ReadonlyMap<string, string>): Promise<string | null> {
  const out: string[] = [];
  for (const { rel } of group.targets.filter((t) => t.required)) {
    const state = states.get(rel) ?? "unknown";
    const other = notRegularFile(join(group.top, rel));
    if (other !== null) out.push(`${rel} is ${other}`);
    else if (state === "ignored" || state.startsWith("unknown")) out.push(`${rel} is ${state}`);
    else if (state === "committed") {
      const why = await notInHead(group.top, rel);
      if (why !== null) out.push(`${rel} ${BOARD_GIT_TEXT.unseenChange(why)}`);
    }
  }
  return out.length > 0 ? out.join(", ") : null;
}

/** ISS-1561: the same after the commit, as a check of its result: HEAD holds every file of the set as it is on disk. */
async function verifyTogether(group: RepoGroup, result: CommitResult): Promise<CommitResult> {
  const out: string[] = [];
  for (const { rel } of group.targets.filter((t) => t.required)) {
    const why = await notInHead(group.top, rel);
    if (why !== null) out.push(`${rel} ${why}`);
  }
  if (out.length === 0) return result;
  const reason = out.join(", ");
  return {
    outcome: { ...result.outcome, outcome: "verification_failed", reason },
    lines: [BOARD_GIT_TEXT.verificationFailedReason(reason), ...result.lines.slice(1)],
  };
}

/** ISS-1561: files that HEAD does not hold as they are on disk, and the command that commits the whole set they belong to. */
export interface FilesNotInHead {
  readonly repo: string;
  readonly files: readonly { readonly path: string; readonly reason: string }[];
  readonly command: string;
}

/**
 * ISS-1561: for a set of files in one folder. Null when HEAD holds all of
 * them, or when there is no repository. `written` are the files of the current
 * call: its own report tells about those.
 */
export async function filesNotInHead(dir: string, names: readonly string[], message: string, written: ReadonlySet<string>): Promise<FilesNotInHead | null> {
  const found = await runGitRaw(dir, ["rev-parse", "--show-toplevel"]);
  if (!found.ok) return null;
  const repo = found.stdout.replace(/\n$/, "");
  const rel = (name: string) => relative(repo, realPathOf(join(dir, name))).split(sep).join("/");
  const files: { path: string; reason: string }[] = [];
  for (const name of names) {
    if (written.has(join(dir, name))) continue;
    const reason = await notInHead(repo, rel(name));
    if (reason !== null) files.push({ path: rel(name), reason });
  }
  if (files.length === 0) return null;
  // `add` too, because a commit by path does not take a file that git does not know yet, and `-f`, because an ignored one is wanted here.
  const { git, words } = forShell(names.map(rel));
  return { repo, files, command: `${git} add -f -- ${words} && ${git} commit -m ${shellWord(message)} -- ${words}` };
}

/** The line for it, in a reply that is not JSON. */
export function filesNotInHeadLine({ repo, files, command }: FilesNotInHead): string {
  return BOARD_GIT_TEXT.notCommitted(files.map((f) => `${f.path} ${f.reason}`).join(", "), repo, command);
}

/**
 * The git report for one write call: a state line per recorded board file and,
 * when the caller asked, a path-scoped commit per repository. Called only after
 * an explicitly successful result. Never throws.
 */
export async function reportBoardWrite(context: BoardWriteContext): Promise<BoardWriteReport> {
  // ISS-1432: every git call the report makes runs under the context's env.
  if (context.gitEnv) return reportGitEnv.run(context.gitEnv, () => reportBoardWriteInner(context));
  return reportBoardWriteInner(context);
}

async function reportBoardWriteInner(context: BoardWriteContext): Promise<BoardWriteReport> {
  const primary = context.primary === undefined ? undefined : realPathOf(context.primary);
  const targets: Target[] = [...context.targets.entries()].map(([abs, kind]) => ({ abs: realPathOf(abs), kind, rel: "", display: projectRelative(abs), required: context.required?.has(abs) === true, primary: realPathOf(abs) === primary }));
  const lines: string[] = [];
  const git: BoardGitEntry[] = [];
  const gitCommit: BoardGitCommitOutcome[] = [];
  let gitUnavailable: { reason: string } | undefined;
  if (targets.length === 0) return { lines, git };

  const groups: RepoGroup[] = [];
  const unplaced: Target[] = [];
  const topByDir = new Map<string, GitRawResult>();
  for (const target of targets) {
    let dir = dirname(target.abs);
    while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
    let top = topByDir.get(dir);
    if (!top) {
      top = await runGitRaw(dir, ["rev-parse", "--show-toplevel"]);
      topByDir.set(dir, top);
    }
    if (!top.ok) {
      unplaced.push(target);
      const reason = noGitReason(top);
      if (reason !== null) {
        gitUnavailable ??= { reason };
        lines.push(BOARD_GIT_TEXT.noGit(target.display, reason));
        git.push({ path: target.display, state: `no git (${reason})` });
      } else {
        const detail = firstLine(top.stderr);
        gitUnavailable ??= { reason: BOARD_GIT_TEXT.unavailableReason(detail) };
        lines.push(BOARD_GIT_TEXT.unavailableAt(target.display, detail));
        git.push({ path: target.display, state: BOARD_GIT_TEXT.unavailableState(detail) });
      }
      continue;
    }
    const topPath = top.stdout.replace(/\n$/, "");
    target.rel = relative(topPath, target.abs).split(sep).join("/");
    let group = groups.find((g) => g.top === topPath);
    if (!group) {
      group = { top: topPath, targets: [] };
      groups.push(group);
    }
    group.targets.push(target);
  }

  const split = !context.commit ? null
    : repositorySplit(groups, unplaced) ?? (context.requiredTogether === true ? togetherSplit(groups, unplaced) : null);
  for (const group of groups) {
    let states = await readStates(group.top, group.targets);
    let commitLines: string[] = [];
    const blocked = context.commit && split === null && context.requiredTogether === true ? await togetherBlocked(group, states) : null;
    if (context.commit && split !== null) {
      gitCommit.push({ repo: group.top, outcome: "incomplete", reason: split, paths: group.targets.map((t) => t.rel) });
      if (group === groups[0]) commitLines = [BOARD_GIT_TEXT.splitIncomplete(split)];
    } else if (context.commit && blocked !== null) {
      gitCommit.push({ repo: group.top, outcome: "incomplete", reason: blocked, paths: group.targets.map((t) => t.rel) });
      commitLines = [BOARD_GIT_TEXT.splitIncomplete(blocked)];
    } else if (context.commit) {
      let result = await commitGroup(group, context.tool, states, context.primary !== undefined);
      states = await readStates(group.top, group.targets);
      // A required file that is ignored, or otherwise not in HEAD now, leaves
      // the ledger naming something a fresh clone does not have.
      const missing = group.targets.filter((t) => t.required && states.get(t.rel) !== "committed").map((t) => `${t.rel} (${states.get(t.rel) ?? "unknown"})`);
      const whole = result.outcome.outcome === "committed" || (result.outcome.outcome === "skipped" && result.outcome.reason === BOARD_GIT_TEXT.nothingToCommit);
      if (context.requiredTogether === true && result.outcome.outcome === "committed") {
        result = await verifyTogether(group, result);
      } else if (missing.length > 0 && whole) {
        const list = missing.join(", ");
        result = {
          outcome: { repo: result.outcome.repo, outcome: "incomplete", ...(result.outcome.sha ? { sha: result.outcome.sha } : {}), reason: `${list} not committed`, paths: result.outcome.paths },
          lines: [...(result.outcome.outcome === "committed" ? result.lines : []), BOARD_GIT_TEXT.incomplete(list)],
        };
      }
      gitCommit.push(result.outcome);
      commitLines = result.lines;
      // A deletion the commit just took is in neither the worktree nor HEAD,
      // which reads like a file that was never tracked; it is committed.
      if (result.outcome.outcome !== "skipped") {
        for (const path of result.outcome.paths) {
          if (states.get(path) === "removed (was untracked)") states.set(path, "committed");
        }
      }
    }
    for (const target of group.targets) {
      const state = states.get(target.rel) ?? "unknown (no status row)";
      lines.push(BOARD_GIT_TEXT.stateLine(target.rel, state));
      git.push({ path: target.rel, state });
    }
    lines.push(...commitLines);
    // ISS-1427 C1: from the states already read, no git call of its own.
    if (!context.commit && context.commitHint && !COMMIT_INELIGIBLE_TOOLS.includes(context.tool)
      && group.targets.some((t) => UNCOMMITTED_STATES.has(states.get(t.rel) ?? ""))) {
      const once = context.commitHint.once;
      if (!once || !once.has(group.top)) {
        once?.add(group.top);
        lines.push(BOARD_GIT_TEXT.commitHint);
      }
    }
    // ISS-1427 C4: one git call, only after a commit this call made; any failure (no upstream, timeout) adds nothing.
    if (context.commit && context.commitHint && gitCommit.some((c) => c.repo === group.top && c.outcome === "committed")) {
      const once = context.commitHint.once;
      const key = `land:${group.top}`;
      if (!once || !once.has(key)) {
        const ahead = await runGitRaw(group.top, ["rev-list", "--count", "@{u}..HEAD"], { timeoutMs: LAND_HINT_TIMEOUT_MS });
        const n = ahead.ok ? Number.parseInt(ahead.stdout.trim(), 10) : 0;
        if (n > 0) {
          once?.add(key);
          lines.push(BOARD_GIT_TEXT.landHint(n));
        }
      }
    }
  }
  return {
    lines,
    git,
    ...(context.commit ? { gitCommit } : {}),
    ...(gitUnavailable ? { gitUnavailable } : {}),
  };
}

// --- Read side ---

export interface BoardIdList {
  readonly count: number;
  readonly ids: string[];
  readonly truncated: boolean;
}

export type BoardBranchState =
  | { readonly head: string; readonly base: string; readonly differing: BoardIdList }
  | { readonly skipped: string };

export type BoardUncommitted =
  | { readonly available: false; readonly reason: string }
  | {
    readonly available: true;
    readonly untracked: BoardIdList;
    readonly modified: BoardIdList;
    readonly branch: BoardBranchState;
    readonly partial?: string[];
  };

export const BOARD_ID_JSON_CAP = 200;
export const BOARD_ID_MARKDOWN_CAP = 20;
const WORKTREE_READ_BYTES = 64 * 1024;

interface BoardUncommittedOptions {
  readonly deadlineMs?: number;
  readonly maxBytes?: number;
}

class Budget {
  private readonly end: number;
  constructor(ms: number) { this.end = Date.now() + ms; }
  remaining(): number { return this.end - Date.now(); }
  expired(): boolean { return this.remaining() <= 0; }
}

function lexists(abs: string): boolean {
  try {
    lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads a worktree board file for its id, at most WORKTREE_READ_BYTES and only
 * while the deadline lasts. A symlink or anything but a regular file is never
 * opened (a FIFO would block the read), and the descriptor is opened without
 * following links and re-checked, so a swap between the check and the open
 * cannot redirect it. `rejected` marks a file the scan could not read; an
 * oversized file just falls back to its stem.
 */
function readBoundedRegularFile(abs: string, budget: Budget): { text: string | null; rejected: boolean } {
  let fd: number | undefined;
  try {
    if (!lstatSync(abs).isFile()) return { text: null, rejected: true };
    fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { text: null, rejected: true };
    if (stat.size > WORKTREE_READ_BYTES) return { text: null, rejected: false };
    const buffer = Buffer.alloc(WORKTREE_READ_BYTES);
    let length = 0;
    while (length < buffer.length) {
      if (budget.expired()) return { text: null, rejected: true };
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      length += n;
    }
    return { text: buffer.subarray(0, length).toString("utf-8"), rejected: false };
  } catch {
    return { text: null, rejected: true };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/** Parses `cat-file --batch` output for the given specs, in order. */
function parseCatFileBatch(stdout: string, specs: readonly string[]): Map<string, string> {
  const found = new Map<string, string>();
  const buffer = Buffer.from(stdout, "utf-8");
  let offset = 0;
  for (const spec of specs) {
    const newline = buffer.indexOf(0x0a, offset);
    if (newline < 0) break;
    const header = buffer.subarray(offset, newline).toString("utf-8");
    offset = newline + 1;
    if (header.endsWith(" missing") || header.endsWith(" ambiguous")) continue;
    const size = Number(header.split(" ")[2]);
    if (!Number.isFinite(size)) break;
    found.set(spec, buffer.subarray(offset, offset + size).toString("utf-8"));
    offset += size + 1;
  }
  return found;
}

/**
 * The `.story/` files that are not committed, and on a non-default branch the
 * board files that differ from `origin/<default>`. Async, bounded by one
 * aggregate deadline, never throws.
 */
export async function boardUncommitted(root: string, opts: BoardUncommittedOptions = {}): Promise<BoardUncommitted> {
  const budget = new Budget(opts.deadlineMs ?? 2000);
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const git = (cwd: string, args: readonly string[], input?: string) =>
    budget.expired()
      ? Promise.resolve<GitRawResult>({ ok: false, code: null, stdout: "", stderr: "", timedOut: true, spawnError: null, truncated: false })
      : runGitRaw(cwd, args, { timeoutMs: budget.remaining(), maxBytes, input });

  const where = await git(root, ["rev-parse", "--show-toplevel", "--show-prefix"]);
  if (!where.ok) {
    if (where.timedOut) return { available: false, reason: "timed out" };
    if (where.spawnError) return { available: false, reason: "no git" };
    if (isNotARepository(where)) return { available: false, reason: "not a repository" };
    return { available: false, reason: BOARD_GIT_TEXT.unavailableReason(firstLine(where.stderr)) };
  }
  const [topLine = "", prefixLine = ""] = where.stdout.split("\n");
  const top = topLine;
  const storySpec = `${prefixLine}.story/`;
  const partial: string[] = [];

  const status = await git(top, ["status", "--porcelain=v1", "-z", "-uall", "--", storySpec]);
  if (!status.ok && !status.truncated) {
    if (status.timedOut) return { available: false, reason: "timed out" };
    return { available: false, reason: `status failed: ${firstLine(status.stderr)}` };
  }
  const parsed = parseStatusZ(status.stdout, status.truncated);
  if (parsed.incomplete || status.truncated) partial.push("local");
  const untrackedPaths = parsed.entries.filter((e) => e.xy === "??").map((e) => e.path).sort();
  const modifiedEntries = parsed.entries.filter((e) => e.xy !== "??" && e.xy !== "!!");
  const modifiedPaths = modifiedEntries.map((e) => e.path).sort();

  let branch: BoardBranchState;
  let base: string | null = null;
  let differingPaths: string[] = [];
  let branchIncomplete = false;
  const symbolic = await git(top, ["symbolic-ref", "-q", "HEAD"]);
  if (!symbolic.ok) {
    branch = { skipped: symbolic.timedOut ? "timed out" : symbolic.code === 1 ? "detached HEAD" : "symbolic-ref failed" };
  } else {
    const head = symbolic.stdout.trim().replace(/^refs\/heads\//, "");
    const verified = await git(top, ["rev-parse", "--verify", "-q", "HEAD"]);
    if (!verified.ok) {
      branch = { skipped: verified.timedOut ? "timed out" : "unborn HEAD" };
    } else {
      const remoteHead = await git(top, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
      const remoteName = remoteHead.ok ? remoteHead.stdout.trim() : "";
      if (remoteName) {
        base = remoteName.startsWith("origin/") ? remoteName.slice("origin/".length) : remoteName;
      } else {
        const configured = await git(top, ["config", "init.defaultBranch"]);
        base = configured.ok && configured.stdout.trim() ? configured.stdout.trim() : null;
      }
      if (budget.expired()) {
        branch = { skipped: "timed out" };
      } else if (base === null) {
        branch = { skipped: "no default branch" };
      } else if (head === base) {
        branch = { skipped: "default branch" };
      } else if (!(await git(top, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${base}`])).ok) {
        branch = budget.expired() ? { skipped: "timed out" } : { skipped: `no origin/${base}` };
      } else {
        const diff = await git(top, ["diff", "--name-only", "-z", "--no-renames", `refs/remotes/origin/${base}`, "HEAD", "--", storySpec]);
        if (diff.timedOut) {
          branch = { skipped: "timed out" };
        } else {
          const names = parseNamesZ(diff.stdout, diff.truncated);
          differingPaths = names.names.sort();
          branchIncomplete = !diff.ok || names.incomplete || diff.truncated;
          if (branchIncomplete) partial.push("branch");
          branch = { head, base, differing: { count: 0, ids: [], truncated: false } };
        }
      }
    }
  }

  // Ids: the worktree file first; for a local deletion the index then HEAD; for a
  // branch difference HEAD then the compared tree. One batched object read.
  const idByPath = new Map<string, string>();
  const stem = (path: string) => basename(path, extname(path));
  const needsObject: Array<{ path: string; specs: string[] }> = [];
  let reads = 0;
  const wanted = [...new Set([...untrackedPaths, ...modifiedPaths].slice(0, BOARD_ID_JSON_CAP * 2))];
  for (const path of wanted) {
    if (path.includes("\n") || extname(path) !== ".json") { idByPath.set(path, stem(path)); continue; }
    const abs = join(top, path);
    if (lexists(abs)) {
      if (reads >= BOARD_ID_JSON_CAP || budget.expired()) { idByPath.set(path, stem(path)); continue; }
      reads++;
      const read = readBoundedRegularFile(abs, budget);
      if (read.rejected && !partial.includes("ids")) partial.push("ids");
      idByPath.set(path, read.text !== null ? idFromJsonText(read.text, path) : stem(path));
    } else {
      needsObject.push({ path, specs: [`:${path}`, `HEAD:${path}`] });
    }
  }
  if ("head" in branch) {
    for (const path of differingPaths.slice(0, BOARD_ID_JSON_CAP)) {
      if (idByPath.has(path)) continue;
      if (path.includes("\n") || extname(path) !== ".json") { idByPath.set(path, stem(path)); continue; }
      needsObject.push({ path, specs: [`HEAD:${path}`, `refs/remotes/origin/${branch.base}:${path}`] });
    }
  }
  if (needsObject.length > 0) {
    const specs = needsObject.flatMap((n) => n.specs);
    const batch = await git(top, ["cat-file", "--batch"], specs.map((s) => `${s}\n`).join(""));
    if (!batch.ok) partial.push("ids");
    const objects = parseCatFileBatch(batch.stdout, specs);
    for (const { path, specs: own } of needsObject) {
      const text = own.map((spec) => objects.get(spec)).find((value) => value !== undefined);
      idByPath.set(path, text !== undefined ? idFromJsonText(text, path) : stem(path));
    }
  }

  const list = (paths: string[], incomplete: boolean): BoardIdList => ({
    count: paths.length,
    ids: paths.slice(0, BOARD_ID_JSON_CAP).map((path) => idByPath.get(path) ?? stem(path)),
    truncated: incomplete || paths.length > BOARD_ID_JSON_CAP,
  });
  const localIncomplete = partial.includes("local");
  if ("head" in branch) branch = { head: branch.head, base: branch.base, differing: list(differingPaths, branchIncomplete) };
  return {
    available: true,
    untracked: list(untrackedPaths, localIncomplete),
    modified: list(modifiedPaths, localIncomplete),
    branch,
    ...(partial.length > 0 ? { partial } : {}),
  };
}

function markdownIds(list: BoardIdList): string {
  const shown = list.ids.slice(0, BOARD_ID_MARKDOWN_CAP);
  const more = list.count - shown.length;
  return more > 0 ? `${shown.join(", ")}, +${more} more` : shown.join(", ");
}

/** The Markdown section, or "" when there is nothing to say. */
export function renderBoardUncommitted(state: BoardUncommitted): string {
  if (!state.available) {
    if (state.reason === "not a repository") return "";
    const detail = state.reason.startsWith(BOARD_GIT_TEXT.unavailableReason("")) ? state.reason.slice(BOARD_GIT_TEXT.unavailableReason("").length) : state.reason;
    return `${BOARD_GIT_TEXT.sectionHeading}\n\n${BOARD_GIT_TEXT.unavailable(detail)}`;
  }
  const partial = state.partial ?? [];
  const count = (list: BoardIdList, scan: string) => (partial.includes(scan) ? `at least ${list.count}` : String(list.count));
  const showBranch = !("skipped" in state.branch && state.branch.skipped === "default branch");
  if (state.untracked.count === 0 && state.modified.count === 0 && partial.length === 0 && !showBranch) return "";
  const lines: string[] = [BOARD_GIT_TEXT.sectionHeading, ""];
  if (state.untracked.count > 0) lines.push(BOARD_GIT_TEXT.untrackedLine(count(state.untracked, "local"), markdownIds(state.untracked)));
  if (state.modified.count > 0) lines.push(BOARD_GIT_TEXT.modifiedLine(count(state.modified, "local"), markdownIds(state.modified)));
  if (showBranch) {
    lines.push("skipped" in state.branch
      ? BOARD_GIT_TEXT.branchSkipped(state.branch.skipped)
      : BOARD_GIT_TEXT.differsLine(state.branch.head, state.branch.base, count(state.branch.differing, "branch"), markdownIds(state.branch.differing)));
  }
  if (partial.length > 0) lines.push(BOARD_GIT_TEXT.partialScan(partial.join(", ")));
  return lines.join("\n");
}
