// T-570 slice 3 (1b): the gate itself with rows that do nothing, so a test can read its header and its report. Every row
// says where the gate looks for evidence and what it takes for the home directory. `used` makes the suite's directory
// first, as a scenario before this one would have.
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rowsFor } from "../../../scripts/release-gate/contract.js";
import type { SystemTemp } from "../../../scripts/release-gate/launch.mjs";
import { main } from "../../../scripts/release-gate/run.js";

const [given, ...args] = process.argv.slice(2);
const { used, ...where } = JSON.parse(given!) as { used?: true; system: SystemTemp; limit: number };
if (used) mkdirSync(join(process.env.TMPDIR!, "t"));
process.exitCode = await main(args, fileURLToPath(new URL("../../..", import.meta.url)), {
  ...where,
  runners: (o) => Object.fromEntries(rowsFor("pre-bump").map((r) => [r.id, () => ({ id: r.id, status: "PASS" as const, detail: [o.evidenceDir, homedir()] })])),
});
