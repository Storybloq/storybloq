// T-570 slice 3 (1b): the gate itself with rows that do nothing, so a test can read its header and its report. Every row
// says where the gate looks for evidence and what it takes for the home directory. `used` makes the suite's directory
// first, as a scenario before this one would have. `pkg` is another package directory for the gate to read. `second` is
// what the second row does: it has that status, or it ends the process with that number. `spoils` is what that row does
// to the gate's own directory first. `late` throws after the verdict.
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rowsFor, type RowStatus } from "../../../scripts/release-gate/contract.js";
import type { SystemTemp } from "../../../scripts/release-gate/launch.mjs";
import { main } from "../../../scripts/release-gate/run.js";

const [given, ...args] = process.argv.slice(2);
const root = process.env.RELEASE_GATE_ROOT!;
/** The sign that the gate has its directory goes; a directory, or a link to a file outside, is where the status belongs. */
const SPOILS = {
  sign: () => rmSync(join(root, "taken.pid")),
  directory: () => mkdirSync(join(root, "status")),
  link: () => symlinkSync(join(dirname(where.system.real), "outside"), join(root, "status")),
};
type How = { used?: true; pkg?: string; second?: RowStatus | number; spoils?: keyof typeof SPOILS; late?: true; system: SystemTemp; limit: number };
const { used, pkg, second = "PASS", spoils, late, ...where } = JSON.parse(given!) as How;
if (used) mkdirSync(join(process.env.TMPDIR!, "t"));
process.exitCode = await main(args, pkg ?? fileURLToPath(new URL("../../..", import.meta.url)), {
  ...where,
  runners: (o) => Object.fromEntries(rowsFor("pre-bump").map((r, n) => [r.id, () => {
    const status = n === 1 ? second : "PASS";
    if (n === 1 && spoils) SPOILS[spoils]();
    if (typeof status === "number") process.exit(status);
    return { id: r.id, status, detail: [o.evidenceDir, homedir()] };
  }])),
});
if (late) throw new Error("an exception after the verdict");
