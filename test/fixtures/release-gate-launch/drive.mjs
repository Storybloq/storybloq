// T-570 slice 3 (1b): run.mjs for the tests. The launch options come as JSON, so a launch can use a stand-in directory.
import { launch } from "../../../scripts/release-gate/launch.mjs";

process.exit(launch(JSON.parse(process.argv[2])));
