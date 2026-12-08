// T-570: run.mjs's target. Kept apart from run.ts so the tests import run.ts without starting a gate.
import { fileURLToPath } from "node:url";
import { main } from "./run.js";

process.exitCode = await main(process.argv.slice(2), fileURLToPath(new URL("../..", import.meta.url)));
