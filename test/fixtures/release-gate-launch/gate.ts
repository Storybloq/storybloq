// T-570 slice 3 (1b): the gate itself with rows that do nothing, so a test can read its header and its report.
import { fileURLToPath } from "node:url";
import { rowsFor } from "../../../scripts/release-gate/contract.js";
import { main } from "../../../scripts/release-gate/run.js";

const [system, ...args] = process.argv.slice(2);
process.exitCode = await main(args, fileURLToPath(new URL("../../..", import.meta.url)), {
  system: JSON.parse(system!),
  runners: () => Object.fromEntries(rowsFor("pre-bump").map((r) => [r.id, () => ({ id: r.id, status: "PASS" as const, detail: [] })])),
});
