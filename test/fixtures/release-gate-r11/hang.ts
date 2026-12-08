/** T-570 F1 stand-in: writes a marker in TMPDIR, starts a grandchild in its own group, prints both pids, never finishes. */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

writeFileSync(join(tmpdir(), "marker"), "child was here");
const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
process.stdout.write(`HANG ${process.pid} ${g.pid}\n`);
setInterval(() => {}, 1000);
