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
 * Output: `{ "complete": true, "errors": ["<name>: <message>", ...] }` at the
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

export default class RunnerErrorsReporter {
  onFinished(_files: unknown, errors: readonly unknown[] = []): void {
    const out = process.env[RUNNER_ERRORS_ENV];
    if (!out) return;
    writeFileSync(out, JSON.stringify({ complete: true, errors: errors.map(renderRunnerError) }, null, 2) + "\n");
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
