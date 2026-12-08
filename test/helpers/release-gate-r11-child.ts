/**
 * T-570: runs the R11 end-to-end row (test/fixtures/release-gate-r11/child.ts)
 * in its own process, ASYNCHRONOUSLY, so the gate's synchronous npm and copy
 * helpers block that child and never the test worker's event loop. The child
 * builds its own isolated scenarios; this helper starts node, nothing else.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";

export function runR11Child(pkgDir: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", join(pkgDir, "test", "fixtures", "release-gate-r11", "child.ts"), pkgDir], { cwd: pkgDir, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
