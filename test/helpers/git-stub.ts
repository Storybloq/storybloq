/**
 * ISS-1107, ISS-1560: what real repositories rarely do on demand. A stub stands
 * where the code under test starts git: a command can be answered by the row
 * (a status, an output, a hang), and another writer can act right before a real
 * one or right after it has ended. Every other git call runs for real against a
 * real repository. A test file takes it with
 *
 *   vi.mock("node:child_process", async (actual) => (await import("../helpers/git-stub.js")).withGitStubs(await actual()));
 *
 * and calls `resetGitStubs()` before each row and `expectStubsUsed()` after it.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, vi } from "vitest";
import type * as ChildProcess from "node:child_process";

export interface GitStub {
  /** How the commands begin that this answers; without `--literal-pathspecs`, which every one has. */
  readonly command: string;
  readonly code?: number;
  /** What it prints; a function gets what the real command printed, which then runs first. */
  readonly stdout?: string | ((real: string) => string);
  readonly stderr?: string;
  /** Prints, then runs on: until it is asked to end, until it is killed (and a while longer), or for good, because it cannot be signalled. */
  readonly hang?: "until asked" | "until killed" | "for good";
  /** Does the real work before it answers or hangs. */
  readonly really?: boolean;
  /** The status, not 0, that the real command beneath ends with, because the row wants it so. Every other end fails the row, and so do a signal and a git that did not start. */
  readonly reallyFails?: number;
  /** How many of these commands run for real first. */
  readonly skip?: number;
  /** How many are answered; the ones after that run for real. */
  readonly times?: number;
}

/** What another writer does right before a real git command that begins like this, or right after it has ended. */
export interface Meanwhile {
  readonly command: string;
  readonly before?: () => void;
  readonly after?: () => void;
}

/** A git command as the code under test started it, to run it once more. */
export interface GitCall {
  readonly command: string;
  readonly env: NodeJS.ProcessEnv;
  /** Runs it for real, now: what a git does that nobody could end. */
  readonly late: () => void;
}

export const stubs = {
  list: [] as GitStub[],
  meanwhile: [] as Meanwhile[],
  /** Every git command in order, and "end of ..." where a hanging one was killed. */
  log: [] as string[],
  /** The commands that a stub answered. */
  hits: [] as string[],
  calls: [] as GitCall[],
  /** What git said where a real command beneath a stub failed: the row then builds on something that did not happen. */
  failed: [] as string[],
};
const used = new Set<GitStub | Meanwhile>();

export function resetGitStubs(): void {
  stubs.list = [];
  stubs.meanwhile = [];
  stubs.log = [];
  stubs.hits = [];
  stubs.calls = [];
  stubs.failed = [];
  used.clear();
}

/** A stub that answered nothing, a step that never came, or a real command that failed beneath a stub proves nothing about the row. */
export function expectStubsUsed(): void {
  expect(stubs.failed, "real commands that failed beneath a stub").toEqual([]);
  expect([...stubs.list, ...stubs.meanwhile].filter((s) => !used.has(s)).map((s) => s.command), "stubs and steps that no git command met").toEqual([]);
}

/** The verbs, of those the code under test uses, that write nothing. */
const READING: ReadonlySet<string> = new Set([
  "cat-file", "diff", "diff-files", "diff-index", "diff-tree", "hash-object", "ls-files", "ls-tree", "merge-base", "reflog", "rev-list", "rev-parse",
  "show", "status", "symbolic-ref", "version",
]);

/** The commands that write, in order. */
export function writingCommands(): string[] {
  return stubs.log.filter((command) => !command.startsWith("end of ") && !READING.has(command.split(" ")[0]!));
}

/**
 * Shortens the waits for git's end, and the limit of the commands that begin
 * like this one, which is set right after such a command was started. Nothing else.
 */
export function shortLimits(endWait: number, command: string): void {
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
    real(fn, ms === 2000 ? endWait : ms !== undefined && ms >= 5000 && stubs.log.at(-1)?.startsWith(command) ? 50 : ms)) as typeof setTimeout);
}

/** The child process of a command that the row answers. `given` collects what the code under test writes to it. */
function answer(stub: GitStub, command: string, given: Buffer[], run: (wanted?: number) => string): EventEmitter {
  const { hang } = stub;
  const stdin = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin,
    exitCode: null as number | null, signalCode: null as string | null,
    unref: () => {},
    kill: (signal: string): boolean => {
      if (hang === "for good") {
        child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
        return false;
      }
      if (hang === "until killed" && signal !== "SIGKILL") return true;
      setTimeout(() => {
        stubs.log.push(`end of ${command}`);
        child.signalCode = signal;
        child.emit("exit", null, signal);
        child.emit("close", null, signal);
      }, hang === "until killed" ? 100 : 0);
      return true;
    },
  });
  stdin.on("data", (chunk: Buffer) => given.push(chunk));
  stdin.on("end", () => {
    let real = "";
    try {
      if (stub.really || typeof stub.stdout === "function") real = run(stub.reallyFails);
    } catch (error) {
      stubs.failed.push((error as Error).message);
      child.emit("error", error);
      return;
    }
    const text = typeof stub.stdout === "function" ? stub.stdout(real) : stub.stdout ?? "";
    if (hang) {
      child.stdout.write(text);
      child.stderr.write(stub.stderr ?? "");
      return;
    }
    child.stdout.end(text);
    child.stderr.end(stub.stderr ?? "");
    setTimeout(() => child.emit("close", stub.code ?? 0), 5);
  });
  return child;
}

export function withGitStubs(actual: typeof ChildProcess): typeof ChildProcess {
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      if (args[0] !== "git") return actual.spawn(...args);
      const [, words, options] = args as unknown as [string, string[], ChildProcess.SpawnOptions];
      const command = words.filter((a) => a !== "--literal-pathspecs").join(" ");
      const given: Buffer[] = [];
      const run = (wanted = 0): string => {
        const { error, status, signal, stdout, stderr } = actual.spawnSync("git", words, { cwd: options.cwd, env: options.env, input: Buffer.concat(given), encoding: "utf-8" });
        if (error !== undefined || status !== wanted) throw new Error(`git ${command}: ${error?.message ?? (stderr.trim() || `ended with ${status ?? signal}`)}`);
        return stdout;
      };
      stubs.calls.push({ command, env: options.env ?? {}, late: () => void run() });
      // The most exact one: "rev-parse --show-toplevel --show-prefix" before "rev-parse --show-toplevel".
      const stub = [...stubs.list].sort((a, b) => b.command.length - a.command.length).find((s) => {
        if (!command.startsWith(s.command)) return false;
        const nth = stubs.log.filter((c) => c.startsWith(s.command)).length;
        return nth >= (s.skip ?? 0) && nth < (s.skip ?? 0) + (s.times ?? Infinity);
      });
      stubs.log.push(command);
      if (stub) {
        used.add(stub);
        stubs.hits.push(command);
        return answer(stub, command, given, run) as unknown as ReturnType<typeof actual.spawn>;
      }
      const theirs = stubs.meanwhile.find((m) => command.startsWith(m.command));
      if (theirs) used.add(theirs);
      theirs?.before?.();
      const child = actual.spawn(...args);
      // The first listener, so the code under test hears of the end after this.
      if (theirs?.after) child.once("exit", theirs.after);
      return child;
    }) as typeof actual.spawn,
  };
}
