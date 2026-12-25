// T-570 slice 3 (1b): the gate itself with rows that do nothing, so a test can read its header and its report. Every row
// says where the gate looks for evidence and what it takes for the home directory. `used` makes the suite's directory
// first, as a scenario before this one would have. `pkg` is another package directory for the gate to read. `second` is
// what the second row does: it has that status, or it ends the process with that number. `late` throws after the verdict.
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rowsFor, type RowStatus } from "../../../scripts/release-gate/contract.js";
import type { SystemTemp } from "../../../scripts/release-gate/launch.mjs";
import { main } from "../../../scripts/release-gate/run.js";

const [given, ...args] = process.argv.slice(2);
const { used, pkg, second = "PASS", late, ...where } = JSON.parse(given!) as { used?: true; pkg?: string; second?: RowStatus | number; late?: true; system: SystemTemp; limit: number };
if (used) mkdirSync(join(process.env.TMPDIR!, "t"));
process.exitCode = await main(args, pkg ?? fileURLToPath(new URL("../../..", import.meta.url)), {
  ...where,
  runners: (o) => Object.fromEntries(rowsFor("pre-bump").map((r, n) => [r.id, () => {
    const status = n === 1 ? second : "PASS";
    if (typeof status === "number") process.exit(status);
    return { id: r.id, status, detail: [o.evidenceDir, homedir()] };
  }])),
});
if (late) throw new Error("an exception after the verdict");
