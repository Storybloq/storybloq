/**
 * T-570 gate change (2): the SUPPLEMENTAL reporter for runner-level errors.
 *
 * Vitest's built-in JSON reporter (3.2.x, `onFinished(files, _errors = [])`)
 * drops the unhandled errors it is handed, so a run can report every test
 * passed while Vitest itself exits non-zero for "Errors N errors" (worker RPC
 * timeouts under load, an error thrown outside any test). The classifier
 * REQUIRES that evidence (`runnerErrors`), so the gate runs this reporter beside
 * the JSON one and passes the file it writes.
 *
 * T-570 ruling (b): it ALSO records every failed test, suite and file with
 * the TRUE error messages Vitest holds on the task (`<name>: <message>`).
 * Vitest 3.2.7's JSON reporter writes error.stack, which for a timeout is a
 * placeholder ("Error: STACK_TRACE_ERROR"), so the classifier takes every
 * failure's kind and signature from THIS evidence, never from the JSON
 * report's failureMessages. A suite or file failure is a hook or collection
 * failure (beforeAll/afterAll timeouts land on the suite): never exceptable.
 *
 * Output: `{ "complete": true, "errors": [...], "failures": [{file, scope, test, messages}] }` at the
 * path in RELEASE_GATE_RUNNER_ERRORS. It is written on EVERY finish, an empty
 * list included, so a missing file means the reporter never finished: the gate
 * treats that as absent evidence, never as zero errors.
 */
import { writeFileSync } from "node:fs";

export const RUNNER_ERRORS_ENV = "RELEASE_GATE_RUNNER_ERRORS";

/** One line per error: its name and first message line, bounded. */
export function renderRunnerError(e: unknown): string {
  if (e !== null && typeof e === "object") {
    const o = e as { name?: unknown; message?: unknown };
    const name = typeof o.name === "string" && o.name !== "" ? o.name : "Error";
    const message = typeof o.message === "string" ? o.message.split("\n")[0]! : String(e);
    return `${name}: ${message}`.slice(0, 500);
  }
  return String(e).split("\n")[0]!.slice(0, 500);
}

/** One failed task: a test (scope "test", its full name), a suite (hook failure, its full name) or a file (collection or file-level hook). */
export interface FailureEvidence {
  readonly file: string;
  readonly scope: "test" | "suite" | "file";
  /** The full name (describe titles and the test title joined by single spaces), null for a file. */
  readonly test: string | null;
  /** Each error as `<name>: <message>`, the message whole (bounded). */
  readonly messages: readonly string[];
}

interface TaskLike {
  readonly type?: string;
  readonly name?: string;
  readonly filepath?: string;
  readonly tasks?: readonly TaskLike[];
  readonly result?: { readonly state?: string; readonly errors?: readonly unknown[] };
}

const renderTrue = (e: unknown): string => {
  if (e !== null && typeof e === "object") {
    const o = e as { name?: unknown; message?: unknown };
    const name = typeof o.name === "string" && o.name !== "" ? o.name : "Error";
    return `${name}: ${typeof o.message === "string" ? o.message : String(e)}`.slice(0, 2000);
  }
  return String(e).slice(0, 2000);
};

/** Every failed test, suite and file in Vitest's task tree, with the true messages. */
export function collectFailures(files: readonly unknown[]): FailureEvidence[] {
  const out: FailureEvidence[] = [];
  const failed = (t: TaskLike) => t.result?.state === "fail";
  const walk = (t: TaskLike, file: string, path: readonly string[]) => {
    const full = [...path, t.name ?? ""];
    if ((t.type === "test" || t.type === "suite") && failed(t) && (t.type === "test" || (t.result?.errors?.length ?? 0) > 0)) {
      out.push({ file, scope: t.type, test: full.join(" "), messages: (t.result?.errors ?? []).map(renderTrue) });
    }
    if (t.type === "suite") for (const c of t.tasks ?? []) walk(c, file, full);
  };
  for (const raw of files) {
    const f = raw as TaskLike;
    const file = String(f.filepath);
    if (failed(f) && (f.result?.errors?.length ?? 0) > 0) out.push({ file, scope: "file", test: null, messages: (f.result?.errors ?? []).map(renderTrue) });
    for (const c of f.tasks ?? []) walk(c, file, []);
  }
  return out;
}

export default class RunnerErrorsReporter {
  onFinished(files: readonly unknown[] = [], errors: readonly unknown[] = []): void {
    const out = process.env[RUNNER_ERRORS_ENV];
    if (!out) return;
    writeFileSync(out, JSON.stringify({ complete: true, errors: errors.map(renderRunnerError), failures: collectFailures(files) }, null, 2) + "\n");
  }
}

/** Reads the failure evidence: the list, or null when absent, incomplete or malformed (absent evidence, which blocks). */
export function readFailureEvidence(text: string | null): FailureEvidence[] | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as { complete?: unknown; failures?: unknown };
    if (v.complete !== true || !Array.isArray(v.failures)) return null;
    const seen = new Set<string>();
    for (const f of v.failures as unknown[]) {
      const o = f as Record<string, unknown> | null;
      if (o === null || typeof o !== "object" || typeof o.file !== "string" || !["test", "suite", "file"].includes(o.scope as string)) return null;
      if (o.scope === "file" ? o.test !== null : typeof o.test !== "string") return null;
      if (!Array.isArray(o.messages) || o.messages.some((m) => typeof m !== "string")) return null;
      // D2: one entry per test identity (file and full name); a duplicate is malformed, never last-wins.
      if (o.scope === "test") {
        const k = `${o.file as string}\u0000${o.test as string}`;
        if (seen.has(k)) return null;
        seen.add(k);
      }
    }
    return v.failures as FailureEvidence[];
  } catch {
    return null;
  }
}

/** Reads the reporter's file: the error list, or null when absent or malformed (absent evidence). */
export function readRunnerErrors(text: string | null): string[] | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as { complete?: unknown; errors?: unknown };
    if (v.complete !== true || !Array.isArray(v.errors) || v.errors.some((x) => typeof x !== "string")) return null;
    return v.errors as string[];
  } catch {
    return null;
  }
}
