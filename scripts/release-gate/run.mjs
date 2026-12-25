#!/usr/bin/env node
// T-570: the release gate's entry. Runs run-main.ts under the INSTALLED tsx's
// loader with this node (never npx) and passes the gate's exit status through;
// a gate that did not start or did not exit cleanly is 3 (INCOMPLETE). See
// run.ts for the contract and launch.mjs for the temporary directory.
import { fileURLToPath } from "node:url";
import { launch } from "./launch.mjs";

process.exit(launch({ entry: fileURLToPath(new URL("run-main.ts", import.meta.url)), args: process.argv.slice(2) }));
