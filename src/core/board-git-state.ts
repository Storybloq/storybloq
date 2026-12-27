import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isBoardPath, type BoardTargetKind, type BoardWriteContext } from "./board-write-recorder.js";
import { OutputEnd } from "./output-end.js";
import { readBoundedRegularFile as readWholeFile } from "./pin-utils.js";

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
  "Commit exactly the board file(s) this call wrote, with `git commit --only`: refused if any of those files already has a staged change, and verified to contain only those files. Nothing is staged for it; a new file is only marked (`git add -N`). After a refusal that the call saw to its end the mark is taken back, and the reply says where a mark stays or where that is not known. The branch's reflog names such a commit `commit (storybloq <id>): <subject>`. Two limits: without a usable reflog HEAD is asked, and less can be said after a commit that failed; what another writer stages at one of these files after the last look is replaced by the file on disk. Needs git 2.34 or newer. Default false. Leave it false in a worker seat: the pen commits ledger files (N-109), and with one pen per repo the pen decides when. A git hook in the repository can refuse the commit: the file stays written and uncommitted, and the reply gives the last lines of the hook's output. A writer in another process between this write and the commit is not serialized.";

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
  /** ISS-1560: what a refusal says about the way to it. Every command in a reply is for the repository named beside it. */
  gitTooOld: (version: string) => `git 2.34 or newer is needed for the commit option; this is ${version}`,
  gitVersionUnread: (line: string) => `the version of git could not be read (${line})`,
  pathIs: (path: string, what: string) => `${path} is ${what}`,
  changedMeanwhile: (path: string, row: string) => `${path} changed while the commit was prepared (git status shows "${row}")`,
  notRecorded: (detail: string) => `what is to be committed could not be recorded (${detail})`,
  outputCut: "its output was cut",
  notWhole: "its answer is not whole",
  /** ISS-1560: the index after a commit that did not happen. */
  nothingLeftStaged: "Git: this call left nothing staged",
  addNotEnded: "git add -N was not seen to end, a mark may still appear",
  takeBackNotEnded: "the take-back was not seen to end",
  commitNotEnded: "git commit was not seen to end",
  indexUnread: (detail: string) => `the index could not be read (${detail})`,
  indexNotCompared: (detail: string) => `the index could not be compared with HEAD (${detail})`,
  markedFileGone: "the file is gone, and a tracked empty file that was deleted reads the same",
  /** `marked`: entries under the path are marks. `gone`: entries under it without content whose files are gone. What the path itself is on the disk, nobody looked at. */
  entriesUnder: (marked: boolean, gone: readonly string[]) => [
    ...(marked ? ["the index holds entries under this path that are marked for adding, and whose they are is not known"] : []),
    ...(gone.length === 0 ? [] : [`the index holds ${gone[0]!}${gone.length === 1 ? "" : ` and ${gone.length - 1} more`} without content, and whether ${gone.length === 1 ? "that is a mark for adding or a tracked empty file" : "these are marks for adding or tracked empty files"} is not known`]),
  ].join("; "),
  takeBackFailed: (detail: string) => `taking the mark back failed (${detail})`,
  /** The end of a notice that has a command, or only a look. */
  lookFirst: (repo: string, look: string, command: string | undefined) => `Look first, in ${repo}: ${look}${command === undefined ? "" : `. Then: ${command}`}`,
  marksLeft: (files: string, why: string, look: string) =>
    `Git: still marked for adding (git add -N, no content staged): ${files}; ${why}. While a mark is there, git stash fails and git commit -a takes the file. ${look}`,
  marksUnknown: (files: string, why: string, repo: string, command: string) =>
    `Git: whether a mark for adding (git add -N) is still there is not known for ${files}: ${why}. To look, in ${repo} run: ${command}`,
  /** ISS-1560: seen as a mark, and at the closing comparison with content: that is another writer's staged change, so there is no command for it. */
  stagedOver: "another writer staged content where a mark for adding (git add -N) was, and it stays as it is",
  stagedOverLine: (files: string, why: string, repo: string, command: string) => `Git: ${files}: ${why}. To look, in ${repo} run: ${command}`,
  /** ISS-1560: HEAD holds a file of this call that the index holds no content for: another writer committed it by an index of their own. */
  deletionStaged: (sha: string, files: string, look: string) =>
    `HEAD is now ${sha} and holds ${files}. The index holds no content there, so a plain git commit would delete what HEAD holds. ${look}`,
  deletionUnknown: (files: string, why: string, repo: string, command: string) =>
    `Git: whether HEAD holds ${files} now and the index does not is not known: ${why}. To look, in ${repo} run: ${command}`,
  /** ISS-1560: the index after a commit that git made, or may have made. */
  notInStep: (sha: string, unread: string | null, files: string, repo: string, look: string, command: string) =>
    `git made commit ${sha} and then failed. ${unread === null ? "Its index does not match that commit" : `Whether the index matches that commit could not be read (${unread})`} for one or more of ${files}: `
    + `it may still hold the state from before the commit, and a plain git commit would then undo the commit for them. Look first, in ${repo}: ${look}. If nothing was staged there on purpose, this puts the entries in step with HEAD: ${command}`,
  /** The same when HEAD is not that commit any more: nothing is known of the index then, and there is no command for it. */
  stepUnknown: (sha: string, head: string, files: string, repo: string, look: string) =>
    `git made commit ${sha} and then failed. ${head}, so whether the index is in step for ${files} is not known. To look, in ${repo} run: ${look}`,
  headMovedOn: (sha: string | null) => `HEAD ${sha === null ? "names no commit now" : `is now ${sha} and no longer this call's commit`}`,
  commitMade: (sha: string) => `git made commit ${sha}`,
  commitUnknown: "whether git made a commit is not known",
  commitNotHeld: "the branch does not hold a commit of this call",
  commitHeldUnknown: "whether the branch holds this call's commit is not known",
  markBeside: (known: string, files: string, look: string) => `${known}, and the index still holds a mark for adding (git add -N, no content staged) at ${files}. ${look}`,
  lockLeft: (lock: string, repo: string) =>
    `Git: an index lock is there: ${lock}. Git commands that write the index fail until it is gone. Before you remove it, make sure that no git process still runs in ${repo} and that it is not another writer's`,
  lockInUse: (lock: string) => `Git: an index lock is there: ${lock}. A git command of this call may still run and hold it, so do not remove it now`,
  lockUnread: (detail: string) => `Git: whether an index lock was left behind could not be read (${detail})`,
  /** ISS-1560: git made the commit and failed after it. */
  failedAfterCommit: (detail: string) =>
    `the commit is there, but the git command failed (${detail}); a hook that runs after a commit may not have run to its end`,
  /** ISS-1560: git made the commit and was not seen to end, so nothing is known of how it ended. */
  commitThereNotEnded: "the commit is there, and git commit was not seen to end",
  hooksMoved: (times: number, all: boolean) => `hooks of this repository moved the branch ${all ? "" : "at least "}${times} more time${times === 1 ? "" : "s"} during the commit`,
  hooksUnknown: "whether hooks of this repository moved the branch during the commit is not known: its record was not read back to the entry from before",
  otherContent: (files: string) => `the commit holds other content than this call recorded at ${files}`,
  branchEndedAt: (sha: string, why: string) => `the branch ended at ${sha}${why}`,
  notOnBranch: (sha: string) => `git's record names commit ${sha} for this call, and the branch does not hold it`,
  onBranchUnread: (sha: string, detail: string) => `git's record names commit ${sha} for this call, and whether the branch holds it could not be read (${detail})`,
  holdsUnread: (sha: string, detail: string) => `what commit ${sha} holds could not be read (${detail})`,
  /** ISS-1560: no word of this call in the branch's record, or no record. */
  notInRecord: "git reported a commit, and the branch's record shows none of this call",
  mayYetCommit: "whether a commit comes is not known: git commit was not seen to end after its limit",
  headTaken: "the branch's record could not be used; HEAD was taken as this call's commit",
  headUnread: (failed: string, detail: string) =>
    `git commit failed (${failed}), and whether it made the commit is not known: HEAD could not be read (${detail})`,
  headMoved: (failed: string, head: string) =>
    `whether git made a commit is not known: git commit failed (${failed}), the branch's record could not be used, and HEAD is now ${head}`,
  commitNotSeen: (why: string) => `git reported a commit, and it was not seen: the branch's record could not be used, and ${why}`,
  headNotRead: (detail: string) => `HEAD could not be read (${detail})`,
  headIsOther: (sha: string, why: string) => `HEAD, now ${sha}, is not seen to be it (${why})`,
  commitOutputNote: (note: string) => `Git: ${note}`,
  commitOutputLine: (line: string) => `Git:   ${line}`,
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
  notCommitted: (files: string, repo: string, command: string, addsIgnored: string) =>
    `Git: not committed: ${files}. This call commits only what it wrote.${addsIgnored ? ` Left out by the ignore rules, and added by the command all the same (add -f): ${addsIgnored}.` : ""} To commit by hand, in ${repo} run: ${command}`,
  /** The same where a command would not be safe: what stands in the way, and a command that only reads. */
  notCommittedBlocked: (files: string, repo: string, blocked: string, inspect: string) =>
    `Git: not committed: ${files}. This call commits only what it wrote, and gives no command to commit by hand: ${blocked}. To look, in ${repo} run: ${inspect}`,
  stagedThere: (path: string) => `a change of ${path} is already staged, and such a command would commit the file on disk in its place`,
  statusUnread: (detail: string) => `git status could not be read (${detail})`,
  headNotChecked: (files: string, detail: string) => `could not check whether HEAD holds ${files}: ${detail}`,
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
const UNCOMMITTED_STATES: ReadonlySet<string> = new Set(["untracked", "marked for adding", "modified"]);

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
  /** ISS-1560: git was signalled at the limit and was not seen to end, so it may still write; else absent. */
  readonly mayStillRun?: true;
}

export interface GitRawOptions {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly input?: string | Buffer;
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
  return result.truncated ? BOARD_GIT_TEXT.outputCut : firstLine(result.stderr);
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
  // ISS-1560: `git add -N`: the index knows the path and holds no content for it.
  if (xy === " A") return "marked for adding";
  // The same where HEAD holds the file: a plain commit would delete it.
  if (xy === "DA") return "staged deletion, marked for adding";
  if (x === "U" || y === "U" || xy === "AA" || xy === "DD") return "conflict";
  if (x === "D" || y === "D") return "deleted";
  if (x === "T" || y === "T") return "modified";
  if (STAGED_CODES.includes(x) && y === "M") return "staged, modified";
  if (STAGED_CODES.includes(x) && y === " ") return "staged";
  if (x === " " && y === "M") return "modified";
  return `unknown (${xy})`;
}

/** The state of a file by all its porcelain rows. It has two when HEAD holds it, the index has no entry for it and a file is there: a plain commit would delete it. */
function stateOfRows(rows: readonly string[]): string {
  return rows.includes("D ") && rows.includes("??") ? "staged deletion, untracked" : stateOf(rows.at(-1)!);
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
  /** ISS-1544: git refused the commit with more than one line of output (a hook's report). ISS-1560: or what there is to say about a commit that was made. */
  readonly note?: string;
  readonly output?: CommitOutputExcerpt;
  /** ISS-1560: the files that the commit holds with other content than this call recorded right before it: a hook rewrote them, or somebody else did. */
  readonly differs?: string[];
  /** ISS-1560: set only when there is something to say about the index. */
  readonly index?: BoardIndexAfter;
}

/** ISS-1560: what a commit that failed, or was not seen, leaves in the index. The commands are for the folder `repo` and hold only the paths named here. */
export interface BoardIndexAfter {
  /** Marked for adding (`git add -N`) at a path of this call and still so; no content is staged. Git does not record who set a mark. */
  readonly marks?: string[];
  /** Nobody can say: a git command was not seen to end or did not answer, HEAD moved on, the file is gone or a folder now, or another writer staged content where the mark was. */
  readonly unknown?: string[];
  /** Entries that do not match the commit they were compared with, which the reason names: one or more of these. */
  readonly notInStep?: string[];
  /** Why, in words; with `notInStep` it is all there is to know before `fix` is run. */
  readonly reason?: string;
  /** Takes the marks away, or puts the entries in step with HEAD as it is then: it only unstages. Absent while a git command of this call may still run, and where only a look can tell. */
  readonly fix?: string;
  /** Shows what git sees at these paths; it only reads. */
  readonly look: string;
  /** An index lock that was there after a git command of this call was ended by force. */
  readonly lock?: string;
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
  const status = await runGitRaw(top, ["status", "--porcelain=v1", "-z", "-uall", "--no-renames", "--ignored=matching", "--", ...targets.map((t) => t.rel)]);
  const rows = new Map<string, string[]>();
  if (status.ok) {
    for (const { path, xy } of parseStatusZ(status.stdout, status.truncated).entries) rows.set(path, [...(rows.get(path) ?? []), xy]);
  }
  // An ignored directory is one `!!` row for the directory (even with -uall),
  // so a path with no row of its own takes its enclosing directory row.
  const dirRows = [...rows.entries()].filter(([path]) => path.endsWith("/"));
  for (const target of targets) {
    const own = rows.get(target.rel) ?? dirRows.find(([dir]) => target.rel.startsWith(dir))?.[1];
    if (!status.ok) {
      states.set(target.rel, `unknown (${failureDetail(status)})`);
    } else if (own !== undefined) {
      states.set(target.rel, stateOfRows(own));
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

/** A git command that only reads, run in the repository's top folder. */
type GitRead = (args: readonly string[]) => Promise<GitRawResult>;

/** What a read gets when its time is used up before it starts. */
const NO_ANSWER_IN_TIME: GitRawResult = { ok: false, code: null, stdout: "", stderr: "", timedOut: true, spawnError: null, truncated: false };

/** Reads that share one deadline: each gets what is left of it. */
function readsWithin(top: string, ms: number): GitRead {
  const budget = new Budget(ms);
  return (args) => (budget.expired() ? Promise.resolve(NO_ANSWER_IN_TIME) : runGitRaw(top, args, { timeoutMs: Math.min(DEFAULT_TIMEOUT_MS, budget.remaining()) }));
}

/** HEAD's commit, null in a repository without a first one, or why git could not say. */
type Head = { readonly sha: string | null } | { readonly unread: string };

async function readHead(read: GitRead): Promise<Head> {
  const ref = await read(["rev-parse", "--verify", "-q", "HEAD"]);
  if (ref.ok) return { sha: ref.stdout.trim() };
  // No first commit only on the quiet "no such ref" exit; any other failure is not one.
  return ref.code === 1 ? { sha: null } : { unread: failureDetail(ref) };
}

// --- ISS-1560: the commit option: nothing is staged for it, and git's own record says what became of it ---

/** The lowest git the commit option runs on is 2.34. */
const LOWEST_GIT_MINOR = 34;
/** All reads after the commit command together. */
const AFTER_COMMIT_MS = 10_000;
/** How many entries of the branch's record are read after the commit command. */
const RECORDS_READ = 512;
/** An object id in full, SHA-1 or SHA-256. */
const FULL_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Where an entry stands in a reflog, with `--date=raw`: `main@{<seconds> <zone>}`. */
const RAW_SELECTOR = /^[^]+@\{\d+ [+-]\d{4}\}$/;
/** The empty file, SHA-1 and SHA-256: what an entry without content names. */
const EMPTY_BLOBS: ReadonlySet<string> = new Set([
  "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
  "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813",
]);

/** Why the commit option cannot use this git, or null. Asked at every write, because the next one can find another git on its PATH. */
async function gitRefused(read: GitRead): Promise<string | null> {
  const answer = await read(["version"]);
  const version = /^git version ((\d+)\.(\d+)\S*)/.exec(answer.stdout);
  if (!answer.ok || !version) return BOARD_GIT_TEXT.gitVersionUnread(answer.ok ? firstLine(answer.stdout) : failureDetail(answer));
  const [major, minor] = [Number(version[2]), Number(version[3])];
  return major > 2 || (major === 2 && minor >= LOWEST_GIT_MINOR) ? null : BOARD_GIT_TEXT.gitTooOld(version[1]!);
}

/** One record of `--raw --no-abbrev -z`: an entry before and after, as modes and object ids. */
interface RawRow {
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldId: string;
  readonly newId: string;
  readonly status: string;
  readonly path: string;
}

/** Those records, or null when one of them is not whole: a cut answer must not read as "nothing there". */
function parseRawZ(stdout: string): RawRow[] | null {
  const fields = stdout.split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0) return null;
  const rows: RawRow[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const [, oldMode, newMode, oldId, newId, status] = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])$/.exec(fields[i]!) ?? [];
    const path = fields[i + 1]!;
    if (!oldMode || !newMode || !oldId || !newId || !status || !path || !FULL_ID.test(oldId) || !FULL_ID.test(newId)) return null;
    rows.push({ oldMode, newMode, oldId, newId, status, path });
  }
  return rows;
}

/** One entry of a branch's reflog. */
interface ReflogEntry {
  /** All of it, to find the same entry again. */
  readonly record: string;
  readonly id: string;
  readonly message: string;
}

/** The newest entries of the branch's reflog, newest first, or null when they were not read whole. */
async function branchRecord(read: GitRead, branch: string, count: number): Promise<ReflogEntry[] | null> {
  // `--no-show-signature`: with `log.showSignature` git prints other text between the records.
  const log = await read(["reflog", "show", "-n", String(count), "-z", "--no-show-signature", "--date=raw", "--format=%H%x1f%gd%x1f%gs", branch, "--"]);
  if (!log.ok) return null;
  const records = log.stdout.split("\0");
  if (records.pop() !== "") return null;
  const entries: ReflogEntry[] = [];
  for (const record of records) {
    const [id = "", at = "", ...message] = record.split("\x1f");
    if (!FULL_ID.test(id) || !RAW_SELECTOR.test(at) || message.length === 0) return null;
    entries.push({ record, id, message: message.join("\x1f") });
  }
  return entries;
}

/** What is known when the commit command starts, and what became of it is judged by. */
interface Attempt {
  /** The branch HEAD names, in full. */
  readonly branch: string;
  /** HEAD before the command; null without a first commit. */
  readonly parent: string | null;
  /** What git writes in front of the subject in the branch's record, for this command and for what its hooks do to the branch. */
  readonly label: string;
  /** The newest entry of that record before the command. */
  readonly before: ReflogEntry | "none" | "unread";
  /** Each file of this call with its blob id right before the command, or null when the call deleted it. */
  readonly files: ReadonlyMap<string, string | null>;
  /** ISS-1561: files that are only right together, each with the blob ids of which the commit must hold one; empty when the call has no such files. */
  readonly together: ReadonlyMap<string, readonly string[]>;
}

/** The entries of the branch's record that carry this command's label. */
interface Recorded {
  /** The commit that the newest of them names. */
  readonly sha: string;
  /** How many of them were read. */
  readonly count: number;
  /** The record was read back to the entry from before the command, so these are all of them; otherwise there can be more. */
  readonly all: boolean;
}

/**
 * What the branch's record says about the command with this label: its entries,
 * that it made none, or nothing certain. "None" needs the entry from before
 * the command among those that were read, or a record that was empty then and
 * was read to its start.
 */
function evidenceIn(entries: readonly ReflogEntry[] | null, { label, before }: Attempt): Recorded | "none" | "unknown" {
  if (entries === null) return "unknown";
  const all = before === "none" ? entries.length < RECORDS_READ : before !== "unread" && entries.some((e) => e.record === before.record);
  // Without the colon: a rebase that a hook runs writes "<label> (finish): ...".
  const ours = entries.filter((e) => e.message.startsWith(label));
  if (ours.length > 0) return { sha: ours[0]!.id, count: ours.length, all };
  // A record that is still empty says nothing: the repository may keep none.
  return all && entries.length > 0 ? "none" : "unknown";
}

/** Whether HEAD names this branch. A detached HEAD and one that cannot be read do not. */
async function headIsOn(read: GitRead, branch: string): Promise<boolean> {
  const ref = await read(["symbolic-ref", "-q", "HEAD"]);
  return ref.ok && ref.stdout.trim() === branch;
}

/** What a commit holds of what the call recorded before it. */
interface Held {
  /** Its first parent; null for a root. */
  readonly parent: string | null;
  /** What is not so in it: another set of files, a file missing, a link. */
  readonly wrong: readonly string[];
  /** The written files that it holds with other content. */
  readonly other: readonly string[];
}

/**
 * Compares a commit with the files the call recorded. The execute bit is not
 * looked at (git decides it by `core.fileMode`); a link is never right,
 * because it has the blob id of a file with its target as text.
 */
async function heldBy(read: GitRead, sha: string, { files, together }: Attempt): Promise<Held | { readonly unread: string }> {
  const unread = (result: GitRawResult) => ({ unread: result.ok ? BOARD_GIT_TEXT.notWhole : failureDetail(result) });
  const line = await read(["rev-list", "--parents", "-n", "1", sha]);
  const ids = line.stdout.trim().split(" ");
  if (!line.ok || ids[0] !== sha || !ids.every((id) => FULL_ID.test(id))) return unread(line);
  const parent = ids[1] ?? null;
  if (ids.length > 2) return { parent, wrong: ["the commit is a merge"], other: [] };
  const tree = await read(["diff-tree", "--raw", "--no-abbrev", "-r", "-z", "--no-renames", ...(parent === null ? ["--root", "--no-commit-id", sha] : [parent, sha])]);
  const rows = tree.ok ? parseRawZ(tree.stdout) : null;
  if (rows === null) return unread(tree);
  const wrong: string[] = [];
  const other: string[] = [];
  const expected = [...files.keys()].sort();
  const actual = rows.map((row) => row.path).sort();
  if (expected.length !== actual.length || expected.some((path, i) => path !== actual[i])) wrong.push(`commit ${sha} changed ${actual.join(", ") || "no file"}`);
  for (const { path, status, newMode, newId } of rows) {
    const id = files.get(path);
    if (id === undefined) continue;
    if (id === null) {
      if (status !== "D") wrong.push(`${path} is still there`);
    } else if (status === "D") wrong.push(`${path} is deleted there`);
    else if (newMode !== "100644" && newMode !== "100755") wrong.push(`${path} is not a regular file there`);
    else if (newId !== id && !together.get(path)?.includes(newId)) other.push(path);
  }
  return { parent, wrong, other };
}

/** What this commit holds at these paths; or why that was not read. */
async function entriesIn(read: GitRead, sha: string, paths: readonly string[]): Promise<ReadonlyMap<string, { readonly mode: string; readonly id: string }> | string> {
  const tree = await read(["ls-tree", "-z", sha, "--", ...paths]);
  const records = tree.stdout.split("\0");
  if (!tree.ok || records.pop() !== "") return tree.ok ? BOARD_GIT_TEXT.notWhole : failureDetail(tree);
  return new Map(records.map((record) => {
    const [, mode = "", id = "", path = ""] = /^(\d{6}) \w+ ([0-9a-f]+)\t([^]*)$/.exec(record) ?? [];
    return [path, { mode, id }] as const;
  }));
}

/**
 * ISS-1561: what this commit does not hold of the files that are only right
 * together, or null. Read in the commit itself, also for a file that it does
 * not change: neither the files on disk nor HEAD say what it holds. When it
 * cannot be read, `known` is still said: the differences that were seen before.
 */
async function notTogetherIn(read: GitRead, sha: string, together: Attempt["together"], known = ""): Promise<string | null> {
  if (together.size === 0) return null;
  const held = await entriesIn(read, sha, [...together.keys()]);
  if (typeof held === "string") return `${known === "" ? "" : `${known}, and `}${BOARD_GIT_TEXT.holdsUnread(sha, held)}`;
  const out: string[] = [];
  const other: string[] = [];
  for (const [path, ids] of together) {
    const entry = held.get(path);
    if (entry === undefined) out.push(`${path} is missing there`);
    else if (entry.mode !== "100644" && entry.mode !== "100755") out.push(`${path} is not a regular file there`);
    else if (!ids.includes(entry.id)) other.push(path);
  }
  if (other.length > 0) out.push(BOARD_GIT_TEXT.otherContent(other.join(", ")));
  return out.length > 0 ? out.join(", ") : null;
}

/** Every difference in words; none when the commit holds exactly what the call recorded. */
function differencesOf(held: Held): string[] {
  return [...held.wrong, ...(held.other.length > 0 ? [BOARD_GIT_TEXT.otherContent(held.other.join(", "))] : [])];
}

/**
 * The git command that takes a mark away, or puts an entry in step with HEAD;
 * null when only a look can tell. `git rm --cached` would stage a deletion
 * where HEAD holds the path, or comes to hold it before somebody runs the
 * command, so it is only for a repository without a first commit, where
 * `git restore` fails. `git restore` without `--source` takes HEAD as it is
 * when it is run: it can only unstage.
 */
type Undo = "restore --staged" | "rm --cached -q" | null;

/** There is a first commit when there was one before the call, or when HEAD says so now. */
function undoAt(head: Head, parent: string | null): Undo {
  if ("unread" in head) return parent === null ? null : "restore --staged";
  return head.sha === null ? "rm --cached -q" : "restore --staged";
}

/** What is known of a commit while a mark may still stand in the index. */
interface Standing {
  /** In words. */
  readonly known: string;
  readonly undo: Undo;
  /** The commit that git's record names for this call and the branch holds: the index can be compared with it. */
  readonly commit?: string;
}

/** What became of the commit command. */
type Verdict =
  | { readonly outcome: "skipped" }
  | { readonly outcome: "committed"; readonly sha: string; readonly notes: readonly string[]; readonly differs?: readonly string[]; readonly standing?: Standing }
  | { readonly outcome: "verification_failed"; readonly reason: string; readonly sha?: string; readonly notes?: readonly string[]; readonly standing: Standing };

/**
 * The outcome after the commit command, whatever its end was. Git's record of
 * the branch decides: the command writes its label there together with the ref
 * update, so an entry with it says what this call did, and its absence that it
 * did nothing, as long as HEAD still names that branch: `git switch -c` needs
 * no lock, so another writer can take HEAD elsewhere while a hook of the
 * commit runs, and the commit goes with it. Only without that record is HEAD
 * asked, and then a HEAD that moved is never called this call's work, nor
 * "skipped", unless git reported the commit and it holds exactly what the call
 * recorded.
 */
async function judge(read: GitRead, attempt: Attempt, commit: GitRawResult, failed: string): Promise<Verdict> {
  const evidence = evidenceIn(await branchRecord(read, attempt.branch, RECORDS_READ), attempt);
  if (typeof evidence === "object") return judgeRecorded(read, attempt, commit, failed, evidence);
  const unclear = (reason: string, undo: Undo = "restore --staged", known: string = BOARD_GIT_TEXT.commitUnknown): Verdict =>
    ({ outcome: "verification_failed", reason, standing: { known, undo } });
  if (commit.mayStillRun) return unclear(BOARD_GIT_TEXT.mayYetCommit, null);
  if (evidence === "none" && (await headIsOn(read, attempt.branch))) {
    return commit.ok ? unclear(BOARD_GIT_TEXT.notInRecord, "restore --staged", BOARD_GIT_TEXT.commitNotHeld) : { outcome: "skipped" };
  }

  const head = await readHead(read);
  const undo = undoAt(head, attempt.parent);
  if (!commit.ok) {
    if ("unread" in head) return unclear(BOARD_GIT_TEXT.headUnread(failed, head.unread), undo);
    return head.sha === attempt.parent ? { outcome: "skipped" } : unclear(BOARD_GIT_TEXT.headMoved(failed, head.sha ?? "gone"), undo);
  }
  if ("unread" in head) return unclear(BOARD_GIT_TEXT.commitNotSeen(BOARD_GIT_TEXT.headNotRead(head.unread)), undo);
  if (head.sha === null) return unclear(BOARD_GIT_TEXT.commitNotSeen("HEAD names no commit"), undo);
  const held = await heldBy(read, head.sha, attempt);
  if ("unread" in held) return unclear(BOARD_GIT_TEXT.commitNotSeen(BOARD_GIT_TEXT.holdsUnread(head.sha, held.unread)));
  const why = [...(held.parent === attempt.parent ? [] : ["its first parent is not the commit that was there before"]), ...differencesOf(held)];
  if (why.length > 0) return unclear(BOARD_GIT_TEXT.commitNotSeen(BOARD_GIT_TEXT.headIsOther(head.sha, why.join(", "))));
  const apart = await notTogetherIn(read, head.sha, attempt.together);
  if (apart !== null) return unclear(BOARD_GIT_TEXT.commitNotSeen(BOARD_GIT_TEXT.headIsOther(head.sha, apart)));
  return { outcome: "committed", sha: head.sha, notes: [BOARD_GIT_TEXT.headTaken] };
}

/** The outcome when the branch's record names a commit of this call's command, or of a hook that it ran. */
async function judgeRecorded(read: GitRead, attempt: Attempt, commit: GitRawResult, failed: string, { sha, count, all }: Recorded): Promise<Verdict> {
  const hooks = count > 1 ? [BOARD_GIT_TEXT.hooksMoved(count - 1, all)] : all ? [] : [BOARD_GIT_TEXT.hooksUnknown];
  // How git ended is not known when it was not seen to end, and it is not called a failure then.
  const still = [...(commit.mayStillRun ? [BOARD_GIT_TEXT.commitNotEnded] : []), ...(all ? [] : hooks)];
  if (!commit.ok) {
    const onBranch = await read(["merge-base", "--is-ancestor", sha, attempt.branch]);
    if (!onBranch.ok) {
      const [reason, known] = onBranch.code === 1
        ? [BOARD_GIT_TEXT.notOnBranch(sha), BOARD_GIT_TEXT.commitNotHeld]
        : [BOARD_GIT_TEXT.onBranchUnread(sha, failureDetail(onBranch)), BOARD_GIT_TEXT.commitHeldUnknown];
      return { outcome: "verification_failed", reason, notes: still, standing: { known, undo: "restore --staged" } };
    }
  }
  /** A hook moved the branch after the commit, or that is not known. */
  const moved = count > 1 || !all;
  // A hook moved the branch back: what the commit from before this call holds says nothing about the call.
  if (moved && sha === attempt.parent) {
    const reason = BOARD_GIT_TEXT.branchEndedAt(sha, ", where it was before this call");
    return { outcome: "verification_failed", sha, reason, notes: still, standing: { known: BOARD_GIT_TEXT.commitNotHeld, undo: "restore --staged" } };
  }
  const standing: Standing = { known: BOARD_GIT_TEXT.commitMade(sha), undo: "restore --staged", commit: sha };
  const held = await heldBy(read, sha, attempt);
  if ("unread" in held) return { outcome: "verification_failed", sha, reason: BOARD_GIT_TEXT.holdsUnread(sha, held.unread), notes: still, standing };
  const why = differencesOf(held).join(", ");
  // One commit with other content is still this call's: a formatting hook makes it so at every write. After a hook that moved the branch on, nothing but the exact files is.
  if (moved && why !== "") return { outcome: "verification_failed", sha, reason: BOARD_GIT_TEXT.branchEndedAt(sha, `: ${why}`), notes: still, standing };
  const apart = held.wrong.length > 0 ? why : await notTogetherIn(read, sha, attempt.together, why);
  if (apart !== null) return { outcome: "verification_failed", sha, reason: apart, notes: still, standing };
  const end = commit.ok ? [] : [commit.mayStillRun ? BOARD_GIT_TEXT.commitThereNotEnded : BOARD_GIT_TEXT.failedAfterCommit(failed)];
  return { outcome: "committed", sha, notes: [...end, ...hooks], standing, ...(held.other.length > 0 ? { differs: held.other } : {}) };
}

/** The index-writing commands of one call in one repository, and how they ended. */
class IndexWrites {
  /** One was ended by force, so it can have left a lock. */
  forced = false;
  /** One was not seen to end, in words. Then nothing more is written, and no command that writes is offered. */
  unended: string | null = null;
  constructor(private readonly top: string) {}

  async run(args: readonly string[], notEnded: string, opts: GitRawOptions = {}): Promise<GitRawResult> {
    const result = await runGitRaw(this.top, args, { ...opts, releaseLocks: true });
    if (result.code === null && result.spawnError === null) this.forced = true;
    if (result.mayStillRun) this.unended = notEnded;
    return result;
  }
}

/** What a reply says about the index: the field, when there is something to say, and its lines. */
interface IndexPart {
  readonly index?: BoardIndexAfter;
  readonly lines: readonly string[];
}

const NOTHING_LEFT: IndexPart = { lines: [BOARD_GIT_TEXT.nothingLeftStaged] };
const NOTHING_TO_SAY: IndexPart = { lines: [] };

/** One thing to say about the index. */
interface Notice {
  /** The list in the field that the paths go to. */
  readonly under: "marks" | "unknown" | "notInStep";
  readonly paths: readonly string[];
  readonly reason: string;
  readonly line: string;
  /** What to run for these paths, if anything. */
  readonly undo: Undo;
}

/** A git command for these paths, to be typed in the repository's folder. */
function byHand(verb: string, paths: readonly string[]): string {
  const { git, words } = forShell(paths);
  return `${git} ${verb} -- ${words}`;
}

/** The command that shows what git sees at these paths. It only reads. */
function lookAt(paths: readonly string[]): string {
  return byHand("status --short", paths);
}

/** The end of a notice: the look, and then the command for these paths, if there is one. */
function lookThen(top: string, paths: readonly string[], undo: Undo): string {
  return BOARD_GIT_TEXT.lookFirst(top, lookAt(paths), undo === null ? undefined : byHand(undo, paths));
}

/** The field and the lines for these notices: every reason, one look at all their paths, and one command for the paths that have one. It is the same for all of them, because HEAD decides it. */
function indexPart(notices: readonly Notice[], nothing: IndexPart): IndexPart {
  if (notices.length === 0) return nothing;
  const pathsOf = (some: readonly Notice[]) => some.flatMap((notice) => notice.paths);
  const listed = (under: Notice["under"]) => pathsOf(notices.filter((notice) => notice.under === under));
  const [marks, unknown, notInStep] = [listed("marks"), listed("unknown"), listed("notInStep")];
  const undone = notices.filter((notice) => notice.undo !== null);
  return {
    index: {
      ...(marks.length > 0 ? { marks } : {}), ...(unknown.length > 0 ? { unknown } : {}), ...(notInStep.length > 0 ? { notInStep } : {}),
      reason: notices.map((notice) => notice.reason).join("; "),
      ...(undone.length > 0 ? { fix: byHand(undone[0]!.undo!, pathsOf(undone)) } : {}),
      look: lookAt(pathsOf(notices)),
    },
    lines: notices.map((notice) => notice.line),
  };
}

/** Paths where nobody can say whether they are still marked, and why. */
interface Unsure {
  readonly paths: readonly string[];
  readonly reason: string;
}

/** What stands in the index at the paths this call marked for adding. */
interface MarksSeen {
  /** Entries without content, for files that are there. */
  readonly marks: readonly string[];
  readonly unsure: readonly Unsure[];
}

/**
 * Looks for marks (`git add -N`) by the index and the files alone, not by
 * HEAD. An entry for an empty file that is gone from the disk can be a mark,
 * or a tracked empty file that somebody deleted, so nobody can say. Marks
 * under one of these paths are there when a folder came to it: `git add -N`
 * takes what is in the folder, and so can another writer. That such a file is
 * gone again does not take its entry out of the index.
 */
async function marksAt(read: GitRead, paths: readonly string[]): Promise<MarksSeen> {
  if (paths.length === 0) return { marks: [], unsure: [] };
  const seen = await read(["diff-files", "--raw", "--no-abbrev", "-z", "--no-renames", "--", ...paths]);
  const rows = seen.ok ? parseRawZ(seen.stdout) : null;
  if (rows === null) return { marks: [], unsure: [{ paths, reason: BOARD_GIT_TEXT.indexUnread(seen.ok ? BOARD_GIT_TEXT.notWhole : failureDetail(seen)) }] };
  const marked = rows.filter((row) => row.status === "A" && row.oldMode === "000000").map((row) => row.path);
  const gone = rows.filter((row) => row.status === "D" && EMPTY_BLOBS.has(row.oldId)).map((row) => row.path);
  const under = (entries: readonly string[], path: string) => entries.filter((entry) => entry.startsWith(`${path}/`));
  const folders = paths.map((path) => ({ path, marked: under(marked, path).length > 0, gone: under(gone, path) }));
  return {
    marks: paths.filter((path) => marked.includes(path)),
    unsure: [
      { paths: paths.filter((path) => gone.includes(path)), reason: BOARD_GIT_TEXT.markedFileGone },
      { paths: folders.filter((folder) => folder.marked && folder.gone.length === 0).map(({ path }) => path), reason: BOARD_GIT_TEXT.entriesUnder(true, []) },
      ...folders.filter((folder) => folder.gone.length > 0).map((folder) => ({ paths: [folder.path], reason: BOARD_GIT_TEXT.entriesUnder(folder.marked, folder.gone) })),
    ].filter((some) => some.paths.length > 0),
  };
}

/** The notices for paths where nobody can say whether they are still marked. */
function marksUnseen(top: string, unsure: readonly Unsure[]): Notice[] {
  return unsure.filter(({ paths }) => paths.length > 0).map(({ paths, reason }) =>
    ({ under: "unknown", paths, reason, line: BOARD_GIT_TEXT.marksUnknown(paths.join(", "), reason, top, lookAt(paths)), undo: null }));
}

/** A name in a patch, always quoted, in the C style that git reads back. */
function patchName(path: string): string {
  let quoted = "";
  for (const byte of Buffer.from(path, "utf-8")) {
    if (byte === 0x22 || byte === 0x5c) quoted += `\\${String.fromCharCode(byte)}`;
    else if (byte < 0x20 || byte > 0x7e) quoted += `\\${byte.toString(8).padStart(3, "0")}`;
    else quoted += String.fromCharCode(byte);
  }
  return quoted;
}

/** What the closing comparison of a take-back says. */
interface AgainstHead {
  /** HEAD holds these and the index holds no content for them, no entry or only a mark: git calls that a staged deletion. */
  readonly deleted: readonly string[];
  /** Marks beside no file of HEAD, and those of which only the look before knows. */
  readonly marks: readonly string[];
  /** Marks at the look before, and content now, which another writer staged in between. */
  readonly staged: readonly string[];
  /** Why there was no comparison. */
  readonly unread?: string;
}

/**
 * Compares the index with HEAD at these paths. `seen` are the ones that were
 * marks at the look before it. Another writer can have staged content there
 * since, so each is taken for a mark only while the comparison itself shows no
 * content. It shows no row where both sides are the same: then the mark still
 * stands only if HEAD's file is empty, because a mark reads as an empty file.
 * When HEAD's file cannot be read then, the look before decides for these paths
 * alone: what the comparison has shown for the others stays.
 */
async function againstHead(read: GitRead, head: Head, paths: readonly string[], seen: readonly string[]): Promise<AgainstHead> {
  const unread = (why: string): AgainstHead => ({ deleted: [], marks: seen, staged: [], unread: why });
  if ("unread" in head) return unread(BOARD_GIT_TEXT.headNotRead(head.unread));
  if (head.sha === null) return { deleted: [], marks: seen, staged: [] };
  const compared = await read(["diff-index", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames", head.sha, "--", ...paths]);
  const rows = compared.ok ? parseRawZ(compared.stdout) : null;
  if (rows === null) return unread(BOARD_GIT_TEXT.indexNotCompared(compared.ok ? BOARD_GIT_TEXT.notWhole : failureDetail(compared)));
  const at = new Map(rows.map((row) => [row.path, row]));
  const same = seen.filter((path) => !at.has(path));
  const held = same.length === 0 ? new Map<string, never>() : await entriesIn(read, head.sha, same);
  const unsure = typeof held === "string" ? same : [];
  const empty = (id: string | undefined) => id !== undefined && EMPTY_BLOBS.has(id);
  const marks = seen.filter((path) => empty(at.has(path) ? at.get(path)!.newId : typeof held === "string" ? undefined : held.get(path)?.id));
  return {
    deleted: paths.filter((path) => at.get(path)?.status === "D" || (marks.includes(path) && at.get(path)?.status !== "A")),
    marks: seen.filter((path) => unsure.includes(path) || (marks.includes(path) && at.get(path)?.status === "A")),
    staged: seen.filter((path) => at.has(path) && at.get(path)!.status !== "D" && !marks.includes(path)),
  };
}

/**
 * After a commit that did not happen: takes the marks at this call's paths out
 * of the index again, in one command. It is a patch that deletes files without
 * content, so git refuses it, under its own lock, for every entry that holds
 * content, whoever staged it; then nothing is taken out, and what is still a
 * mark is named with the command for it. An entry without content has no owner
 * that git records: a mark that another writer set at the same path goes too.
 *
 * The index is then what it was before the call, and HEAD may not be: another
 * writer can have committed one of these files by an index of their own. So
 * the last step asks HEAD, and says where a plain commit would delete a file.
 */
async function takeBack(top: string, read: GitRead, writes: IndexWrites, marked: readonly string[], parent: string | null): Promise<IndexPart> {
  if (writes.unended !== null) return indexPart(marksUnseen(top, [{ paths: marked, reason: writes.unended }]), NOTHING_TO_SAY);
  if (marked.length === 0) return NOTHING_LEFT;
  const seen = await marksAt(read, marked);
  let left = seen;
  let failed = "";
  if (seen.marks.length > 0) {
    const patch = seen.marks.map((path) => `diff --git "a/${patchName(path)}" "b/${patchName(path)}"\ndeleted file mode 100644\n`).join("");
    const applied = await writes.run(["apply", "--cached", "-p1", "-"], BOARD_GIT_TEXT.takeBackNotEnded, { input: patch });
    if (applied.mayStillRun) return indexPart(marksUnseen(top, [{ paths: seen.marks, reason: BOARD_GIT_TEXT.takeBackNotEnded }, ...seen.unsure]), NOTHING_TO_SAY);
    if (applied.ok) left = { ...seen, marks: [] };
    else {
      failed = failureDetail(applied);
      // Only the marks are looked at again, so a look that fails takes nothing from what the first one said of the others.
      const again = await marksAt(read, seen.marks);
      left = { marks: again.marks, unsure: [...again.unsure, ...seen.unsure] };
    }
  }
  const notices = marksUnseen(top, left.unsure);
  const sure = marked.filter((path) => !left.unsure.some(({ paths }) => paths.includes(path)));
  if (sure.length === 0) return indexPart(notices, NOTHING_LEFT);
  const head = await readHead(read);
  const { deleted, marks, staged, unread } = await againstHead(read, head, sure, left.marks);
  const rest = sure.filter((path) => !marks.includes(path));
  if (unread !== undefined && rest.length > 0) {
    notices.unshift({ under: "unknown", paths: rest, reason: unread, line: BOARD_GIT_TEXT.deletionUnknown(rest.join(", "), unread, top, lookAt(rest)), undo: null });
  }
  if (staged.length > 0) {
    const reason = BOARD_GIT_TEXT.stagedOver;
    notices.unshift({ under: "unknown", paths: staged, reason, line: BOARD_GIT_TEXT.stagedOverLine(staged.join(", "), reason, top, lookAt(staged)), undo: null });
  }
  if (marks.length > 0) {
    const [undo, reason] = [undoAt(head, parent), BOARD_GIT_TEXT.takeBackFailed(failed)];
    notices.unshift({ under: "marks", paths: marks, reason, line: BOARD_GIT_TEXT.marksLeft(marks.join(", "), reason, lookThen(top, marks, undo)), undo });
  }
  if ("sha" in head && head.sha !== null && deleted.length > 0) {
    const reason = BOARD_GIT_TEXT.deletionStaged(head.sha, deleted.join(", "), lookThen(top, deleted, "restore --staged"));
    notices.unshift({ under: "notInStep", paths: deleted, reason, line: BOARD_GIT_TEXT.commitOutputNote(reason), undo: "restore --staged" });
  }
  return indexPart(notices, NOTHING_LEFT);
}

/** Marks after a commit command whose commit is there, or may be: they are told, and nothing is written. */
async function marksBeside(top: string, read: GitRead, marked: readonly string[], { known, undo }: Standing): Promise<IndexPart> {
  const { marks, unsure } = await marksAt(read, marked);
  const notices = marksUnseen(top, unsure);
  if (marks.length > 0) {
    const reason = BOARD_GIT_TEXT.markBeside(known, marks.join(", "), lookThen(top, marks, undo));
    notices.unshift({ under: "marks", paths: marks, reason, line: BOARD_GIT_TEXT.commitOutputNote(reason), undo });
  }
  return indexPart(notices, NOTHING_TO_SAY);
}

/**
 * After a commit that git made and then failed: its index can still be the one
 * from before the commit. One comparison, one notice, and nothing is written:
 * an entry that holds the earlier state cannot be told from one that somebody
 * staged on purpose. HEAD is read after the comparison: once it names another
 * commit, the comparison says nothing about what a plain commit would do.
 */
async function indexAgainst(top: string, read: GitRead, sha: string, paths: readonly string[], marked: readonly string[]): Promise<IndexPart> {
  const compared = await read(["diff-index", "--cached", "--quiet", sha, "--", ...paths]);
  // The comparison does not see a mark at a path whose committed file is empty.
  const seen = compared.ok ? await marksAt(read, marked) : null;
  const apart = seen === null ? paths : seen.marks;
  const notices = marksUnseen(top, seen?.unsure ?? []);
  if (apart.length > 0) {
    const head = await readHead(read);
    const [files, look] = [apart.join(", "), lookAt(apart)];
    if ("sha" in head && head.sha === sha) {
      const unread = compared.ok || compared.code === 1 ? null : failureDetail(compared);
      const undo = "restore --staged";
      const reason = BOARD_GIT_TEXT.notInStep(sha, unread, files, top, look, byHand(undo, apart));
      notices.unshift({ under: unread === null ? "notInStep" : "unknown", paths: apart, reason, line: BOARD_GIT_TEXT.commitOutputNote(reason), undo });
    } else {
      const now = "unread" in head ? BOARD_GIT_TEXT.headNotRead(head.unread) : BOARD_GIT_TEXT.headMovedOn(head.sha);
      const reason = BOARD_GIT_TEXT.stepUnknown(sha, now, files, top, look);
      notices.unshift({ under: "unknown", paths: apart, reason, line: BOARD_GIT_TEXT.commitOutputNote(reason), undo: null });
    }
  }
  return indexPart(notices, NOTHING_LEFT);
}

/** Adds the index part to a result, and a lock that is there after a git of this call was ended by force. The call never removes one. */
async function withIndex(top: string, read: GitRead, writes: IndexWrites, result: CommitResult, part: IndexPart): Promise<CommitResult> {
  let index = part.index;
  const lines = [...result.lines, ...part.lines];
  if (writes.forced) {
    const at = await read(["rev-parse", "--git-path", "index"]);
    const lock = at.ok ? `${resolve(top, at.stdout.replace(/\n$/, ""))}.lock` : null;
    if (lock === null) lines.push(BOARD_GIT_TEXT.lockUnread(failureDetail(at)));
    else if (lexists(lock)) {
      index = { look: lookAt(result.outcome.paths), ...index, lock };
      lines.push(writes.unended === null ? BOARD_GIT_TEXT.lockLeft(lock, top) : BOARD_GIT_TEXT.lockInUse(lock));
    }
  }
  return { outcome: { ...result.outcome, ...(index ? { index } : {}) }, lines };
}

/** Why one of these is not what the call left: a written path that is no regular file, or a deleted one that is there; else null. */
function wrongKind(top: string, changed: readonly Target[]): string | null {
  for (const { rel, kind } of changed) {
    const other = notRegularFile(join(top, rel));
    if (kind === "delete" ? other !== "missing" : other !== null) return BOARD_GIT_TEXT.pathIs(rel, kind === "delete" ? "still there" : other!);
  }
  return null;
}

/** The last look before the commit: why one of these files is not as the call left it, or null. `isNew` are the ones git did not know. */
async function changedMeanwhile(top: string, read: GitRead, changed: readonly Target[], isNew: (target: Target) => boolean): Promise<string | null> {
  const status = await read(["status", "--porcelain=v1", "-z", "-uall", "--no-renames", "--", ...changed.map((t) => t.rel)]);
  if (!status.ok) return BOARD_GIT_TEXT.commitFailed(failureDetail(status));
  const { entries, incomplete } = parseStatusZ(status.stdout, true);
  if (incomplete) return BOARD_GIT_TEXT.commitFailed(`git status: ${BOARD_GIT_TEXT.notWhole}`);
  for (const target of changed) {
    const { rel, kind } = target;
    const rows = entries.filter((entry) => entry.path === rel).map((entry) => entry.xy);
    const wanted = kind === "delete" ? [" D"] : isNew(target) ? [" A"] : [" M", " T"];
    if (rows.length === 1 && wanted.includes(rows[0]!)) continue;
    if (rows.some((xy) => xy !== "??" && xy[0] !== " ")) return BOARD_GIT_TEXT.alreadyStaged(rel);
    if (rows.length === 0) {
      const what = notRegularFile(join(top, rel));
      return what === "not a regular file" ? BOARD_GIT_TEXT.pathIs(rel, what) : `${rel} no longer differs from HEAD`;
    }
    if (rows.includes("??")) return `${rel} could not be marked`;
    if (kind !== "delete" && rows.includes(" D")) return BOARD_GIT_TEXT.pathIs(rel, "gone");
    return BOARD_GIT_TEXT.changedMeanwhile(rel, rows.join(", "));
  }
  return null;
}

/** The blob ids in git's answer to `hash-object` for this many files; or why they cannot be said. */
function blobIds(hashed: GitRawResult, count: number): string[] | string {
  const ids = hashed.stdout.split("\n");
  const whole = hashed.ok && ids.pop() === "" && ids.length === count && ids.every((id) => FULL_ID.test(id));
  return whole ? ids : BOARD_GIT_TEXT.notRecorded(hashed.ok ? BOARD_GIT_TEXT.notWhole : failureDetail(hashed));
}

/** The largest file of a set that is read here; git reads no larger attributes file. */
const SET_FILE_MAX_BYTES = 100 * 1024 * 1024;

/**
 * What the commit is to hold: the blob id of each written file, null for a deleted one; or why that cannot be said.
 *
 * ISS-1561: a file of `set` has two ids that are right, in `together`: as git's filters and line endings make it, and
 * as it is on disk, because git stores it so where HEAD's version holds carriage returns, although its settings convert
 * line endings. Both are of the same bytes, which are read once: hashed from the disk one after the other, the second
 * would be the id of what another writer put there in between, and a commit that holds that would pass for this call's.
 */
async function recordFiles(top: string, read: GitRead, changed: readonly Target[], set: ReadonlySet<string>): Promise<{ readonly files: ReadonlyMap<string, string | null>; readonly together: ReadonlyMap<string, readonly string[]> } | string> {
  const wrong = wrongKind(top, changed);
  if (wrong !== null) return wrong;
  const files = new Map<string, string | null>(changed.map((t) => [t.rel, null]));
  const together = new Map<string, readonly string[]>();
  const written = changed.filter((t) => t.kind !== "delete").map((t) => t.rel);
  const bytes = new Map<string, Buffer>();
  for (const rel of written.filter((path) => set.has(path))) {
    let held: ReturnType<typeof readWholeFile>;
    try {
      held = readWholeFile(join(top, rel), SET_FILE_MAX_BYTES);
    } catch (err) {
      // It throws what fails once the file is open. The marks are set by now, so this must end as a refusal, which takes them back.
      return BOARD_GIT_TEXT.notRecorded(`${rel}: ${(err as Error).message}`);
    }
    if (held.status !== "ok" && held.status !== "empty") return BOARD_GIT_TEXT.notRecorded(`${rel}: ${held.reason}`);
    bytes.set(rel, held.status === "ok" ? held.bytes : Buffer.alloc(0));
  }
  for (const [rel, input] of bytes) {
    const both: string[] = [];
    for (const how of [["--path", rel], ["--no-filters"]]) {
      const ids = blobIds(await runGitRaw(top, ["hash-object", ...how, "--stdin"], { input }), 1);
      if (typeof ids === "string") return ids;
      both.push(...ids);
    }
    files.set(rel, both[0]!);
    together.set(rel, both);
  }
  const others = written.filter((rel) => !bytes.has(rel));
  if (others.length > 0) {
    const ids = blobIds(await read(["hash-object", "--", ...others]), others.length);
    if (typeof ids === "string") return ids;
    others.forEach((rel, i) => files.set(rel, ids[i]!));
  }
  return { files, together };
}

/**
 * Commits the files of this call in one repository.
 *
 * ISS-1560: no content is staged for it. `git commit --only` takes the files
 * from the disk, and a refused commit leaves the index as it was; a file that
 * git does not know yet gets a mark (`git add -N`), which holds no content,
 * and the mark is taken back when there is no commit. What became of the
 * command is read in the branch's reflog, where git writes this call's label
 * together with the ref update.
 *
 * What this cannot do:
 * - content that another writer stages at one of these paths after the last
 *   look is replaced by what the commit takes from the disk; git has no commit
 *   that depends on the index;
 * - where a repository keeps no reflog (`core.logAllRefUpdates=false`) HEAD is
 *   asked instead, and after a commit command that failed this call's commit
 *   cannot be told from another writer's;
 * - a file can be named under `differs` though it is right: a clean filter
 *   that does not give the same result twice, and line-ending conversion of a
 *   file whose committed version holds carriage returns;
 * - what a hook started can outlive a git that was killed;
 * - git 2.34 is the lowest version by git's release notes; 2.45.1 and 2.54.0
 *   were run.
 */
async function commitGroup(group: RepoGroup, tool: string, states: Map<string, string>, primaryDeclared: boolean, held: ReadonlyMap<string, string> | null): Promise<CommitResult> {
  const { top } = group;
  const repo = top;
  const read: GitRead = (args) => runGitRaw(top, args);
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
  const all = eligible.map((t) => t.rel);
  // A state that was not read says nothing: a new file would be left out of the commit without a word.
  const unread = eligible.find((t) => (states.get(t.rel) ?? "unknown").startsWith("unknown"));
  if (unread) return skip(BOARD_GIT_TEXT.pathIs(unread.rel, states.get(unread.rel) ?? "unknown"), all);
  const unusable = await gitRefused(read);
  if (unusable !== null) return skip(unusable, all);

  const symbolic = await runGitRaw(top, ["symbolic-ref", "-q", "HEAD"]);
  if (!symbolic.ok) {
    return skip(symbolic.code === 1 ? BOARD_GIT_TEXT.detachedHead : BOARD_GIT_TEXT.commitFailed(firstLine(symbolic.stderr)), all);
  }
  // A HEAD that cannot be read is not a reason to commit as a root commit.
  const head = await readHead(read);
  if ("unread" in head) return skip(BOARD_GIT_TEXT.commitFailed(head.unread), all);
  const unborn = head.sha === null;

  // Step 0: only files that differ from HEAD commit; a byte-identical rewrite is already committed.
  const changed: Target[] = [];
  for (const target of eligible) {
    if (unborn) { changed.push(target); continue; }
    const state = states.get(target.rel);
    if (state === "untracked") { changed.push(target); continue; }
    const diff = await runGitRaw(top, ["diff", "--quiet", "HEAD", "--", target.rel]);
    if (diff.code === 1) changed.push(target);
    else if (diff.code !== 0) return skip(BOARD_GIT_TEXT.commitFailed(firstLine(diff.stderr)), all);
  }
  if (changed.length === 0) return skip(BOARD_GIT_TEXT.nothingToCommit, []);
  const paths = changed.map((t) => t.rel);
  // ISS-1561: of files that are only right together, one that this commit does not change must be as HEAD holds it.
  const together = new Map<string, readonly string[]>([...(held ?? [])].map(([rel, id]) => [rel, [id]]));
  for (const { rel } of held === null ? [] : group.targets.filter((t) => t.required && !held.has(t.rel) && !paths.includes(t.rel))) {
    const seen = await heldInHead(top, rel);
    if (!("id" in seen)) return skip(`${rel} ${BOARD_GIT_TEXT.unseenChange(seen.reason)}`, paths);
    together.set(rel, [seen.id]);
  }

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
  const subject = await commitSubject(top, tool, changed, primaryDeclared);
  const wrong = wrongKind(top, changed);
  if (wrong !== null) return skip(wrong, paths);

  // From the mark on, a refusal takes the marks back and says what is left.
  const writes = new IndexWrites(top);
  const fresh = changed.filter((t) => states.get(t.rel) === "untracked").map((t) => t.rel);
  const refuse = async (reason: string, marked = fresh): Promise<CommitResult> =>
    withIndex(top, read, writes, skip(reason, paths), await takeBack(top, read, writes, marked, parent));
  if (fresh.length > 0) {
    const mark = await writes.run(["add", "-N", "--", ...fresh], BOARD_GIT_TEXT.addNotEnded);
    // A git that did not start has marked nothing.
    if (!mark.ok) return refuse(BOARD_GIT_TEXT.commitFailed(failureDetail(mark)), mark.spawnError === null ? fresh : []);
  }
  const moved = await changedMeanwhile(top, read, changed, (t) => ["untracked", "marked for adding"].includes(states.get(t.rel) ?? ""));
  if (moved !== null) return refuse(moved);
  const branch = symbolic.stdout.trim();
  const newest = unborn ? [] : await branchRecord(read, branch, 1);
  // The last step before the commit, so that what it holds can be compared.
  const recorded = await recordFiles(top, read, changed, new Set(held === null ? [] : changed.filter((t) => t.required).map((t) => t.rel)));
  if (typeof recorded === "string") return refuse(recorded);
  const { files } = recorded;
  for (const [rel, ids] of recorded.together) together.set(rel, ids);

  const label = `commit (storybloq ${randomBytes(8).toString("hex")})`;
  const commit = await writes.run(["commit", "--only", "-m", subject, "--", ...paths], BOARD_GIT_TEXT.commitNotEnded, {
    timeoutMs: 120_000, keepStderrEnd: true, env: { ...(reportGitEnv.getStore() ?? process.env), GIT_REFLOG_ACTION: label },
  });
  if (commit.spawnError !== null) return refuse(BOARD_GIT_TEXT.commitFailed(BOARD_GIT_TEXT.gitUnavailable));

  // ISS-1544: only the caller sees the excerpt (a scanner may print what it matched); it is never stored.
  const { reason, output, blankEnd } = commit.timedOut ? { reason: BOARD_GIT_TEXT.timedOut, output: null, blankEnd: false } : refusedCommitOutput(commit);
  const after = readsWithin(top, AFTER_COMMIT_MS);
  const verdict = await judge(after, { branch, parent, label, before: newest === null ? "unread" : newest[0] ?? "none", files, together }, commit, reason);
  if (verdict.outcome !== "skipped") {
    const { sha, standing, notes = [] } = verdict;
    const differs = verdict.outcome === "committed" ? verdict.differs : undefined;
    const part = writes.unended !== null ? indexPart(marksUnseen(top, [{ paths: fresh, reason: writes.unended }]), NOTHING_TO_SAY)
      : !commit.ok && standing?.commit !== undefined ? await indexAgainst(top, after, standing.commit, paths, fresh)
      : verdict.outcome === "committed" ? NOTHING_TO_SAY
      : await marksBeside(top, after, fresh, verdict.standing);
    return withIndex(top, after, writes, {
      outcome: {
        repo, outcome: verdict.outcome, ...(sha === undefined ? {} : { sha }), ...(verdict.outcome === "committed" ? {} : { reason: verdict.reason }), paths,
        ...(notes.length > 0 ? { note: notes.join("; ") } : {}), ...(differs ? { differs: [...differs] } : {}),
      },
      lines: [
        verdict.outcome === "committed" ? BOARD_GIT_TEXT.committed(verdict.sha) : BOARD_GIT_TEXT.verificationFailedReason(verdict.reason),
        ...notes.map(BOARD_GIT_TEXT.commitOutputNote),
        ...(differs ? [BOARD_GIT_TEXT.commitOutputNote(BOARD_GIT_TEXT.otherContent(differs.join(", ")))] : []),
      ],
    }, part);
  }
  const refused = await withIndex(top, after, writes, skip(BOARD_GIT_TEXT.commitFailed(reason), paths), await takeBack(top, after, writes, fresh, parent));
  if (!output) return refused;
  const named = paths.length === 1 ? paths[0]! : `${paths[0]!} and ${paths.length - 1} more`;
  const note = BOARD_GIT_TEXT.writtenNotCommitted(named, output.lines.length, output.omittedLines, blankEnd);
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

interface NotInHead {
  /** What is at the path is no regular file, HEAD has other content or none, or git could not compare the two. */
  readonly because: "file" | "content" | "unknown";
  readonly reason: string;
}

/**
 * ISS-1561: the blob id under which HEAD holds this file as it is on disk, or
 * why it does not. By content: git's own report passes over a file that the
 * index marks assume-unchanged or skip-worktree.
 */
async function heldInHead(top: string, rel: string): Promise<{ readonly id: string } | NotInHead> {
  const other = notRegularFile(join(top, rel));
  if (other !== null) return { because: "file", reason: `is ${other}` };
  const unknown = (result: GitRawResult): NotInHead => ({ because: "unknown", reason: `could not be compared with HEAD (${failureDetail(result)})` });
  const held = await runGitRaw(top, ["rev-parse", "--verify", "-q", `HEAD:${rel}`]);
  if (!held.ok) return held.code === 1 ? { because: "content", reason: "is not in HEAD" } : unknown(held);
  // Byte for byte, or as git would store it (line endings, filters): a file is in HEAD either way.
  for (const how of [["--no-filters"], []]) {
    const disk = await runGitRaw(top, ["hash-object", ...how, "--", rel]);
    if (!disk.ok) return unknown(disk);
    if (disk.stdout === held.stdout) return { id: held.stdout.trim() };
  }
  return { because: "content", reason: "differs from HEAD" };
}

/**
 * ISS-1561: what keeps files that are only right together out of one commit,
 * read before the commit is prepared. A missing file would be committed as
 * deleted, and an ignored one, or one that only reads as committed, would be
 * left out silently. When nothing does: the files of the set that HEAD holds
 * as they are, with the blob ids that the commit must then hold for them too.
 */
async function togetherBefore(group: RepoGroup, states: ReadonlyMap<string, string>): Promise<{ readonly blocked: string } | { readonly held: ReadonlyMap<string, string> }> {
  const held = new Map<string, string>();
  const out: string[] = [];
  for (const { rel } of group.targets.filter((t) => t.required)) {
    const state = states.get(rel) ?? "unknown";
    const other = notRegularFile(join(group.top, rel));
    if (other !== null) out.push(`${rel} is ${other}`);
    else if (state === "ignored" || state.startsWith("unknown")) out.push(`${rel} is ${state}`);
    else if (state === "committed") {
      const seen = await heldInHead(group.top, rel);
      if ("id" in seen) held.set(rel, seen.id);
      else out.push(`${rel} ${BOARD_GIT_TEXT.unseenChange(seen.reason)}`);
    }
  }
  return out.length > 0 ? { blocked: out.join(", ") } : { held };
}

/** ISS-1561: a command that commits a set of files by hand, or what stands in its way. */
type CommitByHand =
  /** `addsIgnored`: files of the set that the ignore rules leave out and the command adds all the same. */
  | { readonly command: string; readonly addsIgnored?: readonly string[] }
  /** No command. `inspect` only reads. */
  | { readonly blocked: string; readonly inspect: string };

/** ISS-1561: files that HEAD does not hold as they are on disk, and how to commit the whole set they belong to. */
export type FilesNotInHead = {
  readonly repo: string;
  readonly files: readonly { readonly path: string; readonly reason: string }[];
} & CommitByHand;

/** ISS-1561: whether HEAD holds the files could not be seen: a sentence that says so and why. */
export interface HeadNotChecked {
  readonly notChecked: string;
}

/** The environment variables that point git somewhere other than discovery from the cwd. */
export const GIT_LOCATION_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"] as const;

/** The nearest `.git` entry in this folder or one above it, of any kind and not followed. */
export function nearestDotGit(start: string): { kind: "found"; path: string } | { kind: "none" } | { kind: "error"; detail: string } {
  let dir = resolve(start);
  for (;;) {
    const candidate = join(dir, ".git");
    try {
      lstatSync(candidate);
      return { kind: "found", path: candidate };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return { kind: "error", detail: `could not inspect ${candidate}: ${code ?? String(err)}` };
    }
    const parent = dirname(dir);
    if (parent === dir) return { kind: "none" };
    dir = parent;
  }
}

/**
 * ISS-1561: whether this folder is in no repository, after git found none
 * there. Git ends with 128 for that, and for a repository that it cannot use,
 * in its own words, which depend on its version and language. So the disk
 * decides: there is none where nothing names one, no `.git` entry on the way up
 * from where the folder really is, and no variable in git's environment. An
 * entry that cannot be looked at counts as one.
 */
function inNoRepository(dir: string, found: GitRawResult): boolean {
  const env = reportGitEnv.getStore() ?? process.env;
  if (found.code !== 128 || GIT_LOCATION_ENV.some((name) => env[name] !== undefined)) return false;
  return nearestDotGit(dirname(realPathOf(join(dir, ".git")))).kind === "none";
}

/**
 * ISS-1561: for a set of files in one folder. Null when HEAD holds all of
 * them, or when there is no repository; a git that could not say is not that.
 * `written` are the files of the current call: its own report tells about
 * those, but a command for the whole set names them too.
 */
export async function filesNotInHead(dir: string, names: readonly string[], message: string, written: ReadonlySet<string>): Promise<FilesNotInHead | HeadNotChecked | null> {
  const found = await runGitRaw(dir, ["rev-parse", "--show-toplevel"]);
  if (!found.ok) {
    if (inNoRepository(dir, found)) return null;
    return { notChecked: BOARD_GIT_TEXT.headNotChecked(names.map((name) => projectRelative(join(dir, name))).join(", "), failureDetail(found)) };
  }
  const repo = found.stdout.replace(/\n$/, "");
  const set: { path: string; why: NotInHead | null }[] = [];
  const left: { path: string; why: NotInHead }[] = [];
  for (const name of names) {
    const path = relative(repo, realPathOf(join(dir, name))).split(sep).join("/");
    const seen = await heldInHead(repo, path);
    const why = "id" in seen ? null : seen;
    set.push({ path, why });
    if (why !== null && !written.has(join(dir, name))) left.push({ path, why });
  }
  if (left.length === 0) return null;
  const files = left.map(({ path, why }) => ({ path, reason: why.reason }));
  if (left.every(({ why }) => why.because === "unknown")) return { notChecked: files.map((f) => `${f.path} ${f.reason}`).join(", ") };
  return { repo, files, ...(await commitByHand(repo, set, message)) };
}

/**
 * ISS-1561: such a command takes every file as it is on disk. So there is none
 * while the index holds another change of one of them, which would be gone, or
 * git's answer about that is not whole, while one is no regular file or could
 * not be compared, or while git was told to pass over one and would not take it.
 */
async function commitByHand(repo: string, set: readonly { readonly path: string; readonly why: NotInHead | null }[], message: string): Promise<CommitByHand> {
  const all = forShell(set.map((f) => f.path));
  const status = await runGitRaw(repo, ["status", "--porcelain=v1", "-z", "--no-renames", "-uall", "--ignored=matching", "--", ...set.map((f) => f.path)]);
  const { entries, incomplete } = parseStatusZ(status.stdout, true);
  const whole = status.ok && !incomplete;
  const blocked = whole ? [] : [BOARD_GIT_TEXT.statusUnread(status.ok ? BOARD_GIT_TEXT.notWhole : failureDetail(status))];
  let passedOver = 0;
  const untracked: string[] = [];
  const ignored: string[] = [];
  for (const { path, why } of set) {
    // More than one row can tell about a file: a staged deletion and the file that is there again; and an ignored folder is one row for all in it.
    const rows = entries.filter((e) => e.path === path || (e.path.endsWith("/") && path.startsWith(e.path))).map((e) => e.xy);
    if (why !== null && why.because !== "content") blocked.push(`${path} ${why.reason}`);
    else if (rows.some((xy) => !" ?!".includes(xy[0]!))) blocked.push(BOARD_GIT_TEXT.stagedThere(path));
    else if (rows.includes("!!")) ignored.push(path);
    else if (rows.includes("??")) untracked.push(path);
    else if (why !== null && whole && rows.length === 0) {
      blocked.push(`${path} ${BOARD_GIT_TEXT.unseenChange(why.reason)}`);
      passedOver += 1;
    }
  }
  if (blocked.length > 0) {
    // `git status` is silent about a file that git passes over; the list of the index shows the mark.
    const look = passedOver === blocked.length ? "ls-files -v" : "status --short";
    return { blocked: blocked.join("; "), inspect: `${all.git} ${look} -- ${all.words}` };
  }
  // A commit by path takes a tracked file as it is, and does not know a file that was never added.
  const add = (option: string, paths: readonly string[]) => {
    const { git, words } = forShell(paths);
    return paths.length === 0 ? "" : `${git} add ${option}-- ${words} && `;
  };
  return {
    command: `${add("", untracked)}${add("-f ", ignored)}${all.git} commit -m ${shellWord(message)} -- ${all.words}`,
    ...(ignored.length > 0 ? { addsIgnored: ignored } : {}),
  };
}

/** The line for it, in a reply that is not JSON. */
export function filesNotInHeadLine(look: FilesNotInHead | HeadNotChecked): string {
  if ("notChecked" in look) return `Git: ${look.notChecked}`;
  const files = look.files.map((f) => `${f.path} ${f.reason}`).join(", ");
  return "command" in look
    ? BOARD_GIT_TEXT.notCommitted(files, look.repo, look.command, look.addsIgnored?.join(", ") ?? "")
    : BOARD_GIT_TEXT.notCommittedBlocked(files, look.repo, look.blocked, look.inspect);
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
    const together = context.commit && split === null && context.requiredTogether === true ? await togetherBefore(group, states) : null;
    if (context.commit && split !== null) {
      gitCommit.push({ repo: group.top, outcome: "incomplete", reason: split, paths: group.targets.map((t) => t.rel) });
      if (group === groups[0]) commitLines = [BOARD_GIT_TEXT.splitIncomplete(split)];
    } else if (together !== null && "blocked" in together) {
      gitCommit.push({ repo: group.top, outcome: "incomplete", reason: together.blocked, paths: group.targets.map((t) => t.rel) });
      commitLines = [BOARD_GIT_TEXT.splitIncomplete(together.blocked)];
    } else if (context.commit) {
      let result = await commitGroup(group, context.tool, states, context.primary !== undefined, together?.held ?? null);
      states = await readStates(group.top, group.targets);
      // A required file that is ignored, or otherwise not in HEAD now, leaves
      // the ledger naming something a fresh clone does not have. Files that are
      // only right together were looked for in the commit itself.
      const missing = group.targets.filter((t) => t.required && states.get(t.rel) !== "committed").map((t) => `${t.rel} (${states.get(t.rel) ?? "unknown"})`);
      const whole = (result.outcome.outcome === "committed" && together === null) || (result.outcome.outcome === "skipped" && result.outcome.reason === BOARD_GIT_TEXT.nothingToCommit);
      if (missing.length > 0 && whole) {
        const list = missing.join(", ");
        result = {
          outcome: { ...result.outcome, outcome: "incomplete", reason: `${list} not committed` },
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
      ? Promise.resolve(NO_ANSWER_IN_TIME)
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

  const status = await git(top, ["status", "--porcelain=v1", "-z", "-uall", "--no-renames", "--", storySpec]);
  if (!status.ok && !status.truncated) {
    if (status.timedOut) return { available: false, reason: "timed out" };
    return { available: false, reason: `status failed: ${firstLine(status.stderr)}` };
  }
  const parsed = parseStatusZ(status.stdout, status.truncated);
  if (parsed.incomplete || status.truncated) partial.push("local");
  // A file that is only marked for adding (ISS-1560) has no version in git yet, like an untracked one.
  const isNew = (xy: string) => xy === "??" || xy === " A";
  const untrackedPaths = parsed.entries.filter((e) => isNew(e.xy)).map((e) => e.path).sort();
  const modifiedEntries = parsed.entries.filter((e) => !isNew(e.xy) && e.xy !== "!!");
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
