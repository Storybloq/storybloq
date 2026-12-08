/**
 * T-570: runs a gate row script (the R11 end-to-end row,
 * test/fixtures/release-gate-r11/child.ts) in its own process,
 * ASYNCHRONOUSLY, so the gate's synchronous npm and copy helpers block that
 * child and never the test worker's event loop.
 *
 * Lifecycle (F1): the PARENT owns a temporary root under the test's own temp
 * area and hands it to the child as TMPDIR, so every scenario the child
 * creates lives inside it. The child runs in its OWN process group
 * (detached), and the returned handle can be cancelled: cancel() terminates
 * that group only (SIGTERM, then SIGKILL after a grace period), awaits the
 * child's exit, then removes the root whatever the child did. A failed spawn
 * rejects. Register the handle for teardown BEFORE awaiting it.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ChildResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ChildHandle {
  /** The parent-owned temporary root (the child's TMPDIR). */
  readonly root: string;
  /** The child's pid, which is also its process group id. */
  readonly pid: number | undefined;
  readonly result: Promise<ChildResult>;
  /** Live output so far. */
  output(): string;
  /** Terminates the child's process group if still running, awaits its exit, removes the root. Idempotent. */
  cancel(graceMs?: number): Promise<void>;
}

export function startGateChild(script: string, args: readonly string[], cwd: string): ChildHandle {
  const root = mkdtempSync(join(tmpdir(), "release-gate-child-"));
  let stdout = "";
  let stderr = "";
  let exited = false;
  const child = spawn(process.execPath, ["--import", "tsx", script, ...args], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TMPDIR: root } });
  const result = new Promise<ChildResult>((resolve, reject) => {
    child.once("error", (e) => {
      exited = true;
      reject(e);
    });
    child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
    child.once("close", (code, signal) => {
      exited = true;
      resolve({ code, signal, stdout, stderr });
    });
  });
  const killGroup = (sig: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      /* the group is gone */
    }
  };
  let cancelled: Promise<void> | null = null;
  return {
    root,
    pid: child.pid,
    result,
    output: () => stdout,
    cancel(graceMs = 5_000) {
      cancelled ??= (async () => {
        if (!exited) {
          killGroup("SIGTERM");
          const done = result.then(() => true, () => true);
          const timedOut = await Promise.race([done, new Promise<boolean>((r) => setTimeout(() => r(false), graceMs))]);
          if (!timedOut) {
            killGroup("SIGKILL");
            await done;
          }
        }
        // The group may hold descendants after the leader exited: they share its group id.
        killGroup("SIGKILL");
        rmSync(root, { recursive: true, force: true });
      })();
      return cancelled;
    },
  };
}
