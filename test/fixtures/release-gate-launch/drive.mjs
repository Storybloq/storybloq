// T-570 slice 3 (1b): run.mjs for the tests. The launch options come as JSON, so a launch can use a stand-in directory.
// Each further argument names a function of node:fs that fails from then on. "one byte" is the most a read gives.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { launch } from "../../../scripts/release-gate/launch.mjs";

const { readSync } = fs;
for (const name of process.argv.slice(3)) {
  if (name === "one byte") fs.readSync = (fd, bytes, at = 0, length = bytes.length - at, from = null) => readSync(fd, bytes, at, Math.min(length, 1), from);
  else fs[name] = () => {
    throw new Error(`${name} was made to fail`);
  };
}
syncBuiltinESMExports();
process.exit(launch(JSON.parse(process.argv[2])));
