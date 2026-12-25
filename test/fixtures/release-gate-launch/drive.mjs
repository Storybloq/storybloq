// T-570 slice 3 (1b): run.mjs for the tests. The launch options come as JSON, so a launch can use a stand-in directory.
// Each further argument names a function of node:fs that fails from then on.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { launch } from "../../../scripts/release-gate/launch.mjs";

for (const name of process.argv.slice(3)) {
  fs[name] = () => {
    throw new Error(`${name} was made to fail`);
  };
}
syncBuiltinESMExports();
process.exit(launch(JSON.parse(process.argv[2])));
