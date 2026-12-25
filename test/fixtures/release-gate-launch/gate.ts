// T-570 slice 3 (1b): the gate itself with rows that do nothing, so a test can read its header and its report. Every row
// says where the gate looks for evidence and what it takes for the home directory. `used` makes the suite's directory
// first, as a scenario before this one would have. `pkg` is another package directory for the gate to read. `second` is
// what the second row does: it has that status, or it ends the process with that number. `leaves` is what that row puts
// first at the name of one of the files in the gate's own directory. `late` throws after the verdict.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rowsFor, type RowStatus } from "../../../scripts/release-gate/contract.js";
import type { SystemTemp } from "../../../scripts/release-gate/launch.mjs";
import { main } from "../../../scripts/release-gate/run.js";

const [given, ...args] = process.argv.slice(2);
/** What can be left there. The link leads to a file outside. */
const LEAVES = {
  nothing: () => {},
  directory: (at: string) => mkdirSync(at),
  link: (at: string) => symlinkSync(join(dirname(where.system.real), "outside"), at),
  fifo: (at: string) => {
    if (spawnSync("mkfifo", [at]).status !== 0) throw new Error("mkfifo failed");
  },
  "long text": (at: string) => writeFileSync(at, "0".repeat(100)),
};
type How = { used?: true; pkg?: string; second?: RowStatus | number; leaves?: [what: keyof typeof LEAVES, name: string]; late?: true; system: SystemTemp; limit: number };
const { used, pkg, second = "PASS", leaves, late, ...where } = JSON.parse(given!) as How;
if (used) mkdirSync(join(process.env.TMPDIR!, "t"));
process.exitCode = await main(args, pkg ?? fileURLToPath(new URL("../../..", import.meta.url)), {
  ...where,
  runners: (o) => Object.fromEntries(rowsFor("pre-bump").map((r, n) => [r.id, () => {
    const status = n === 1 ? second : "PASS";
    if (n === 1 && leaves) {
      const at = join(process.env.RELEASE_GATE_ROOT!, leaves[1]);
      rmSync(at, { force: true });
      LEAVES[leaves[0]](at);
    }
    if (typeof status === "number") process.exit(status);
    return { id: r.id, status, detail: [o.evidenceDir, homedir()] };
  }])),
});
if (late) throw new Error("an exception after the verdict");
