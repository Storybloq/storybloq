// T-570 slice 3 (1b): run-main.ts for the tests. Prints what it was given, then ends with the status or signal named,
// after making a directory of the second name that cannot be emptied.
import { chmodSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

const { TMPDIR, RELEASE_GATE_ROOT, RELEASE_GATE_INHERITED_TMPDIR } = process.env;
process.stdout.write(JSON.stringify({ TMPDIR, RELEASE_GATE_ROOT, RELEASE_GATE_INHERITED_TMPDIR, inside: readdirSync(TMPDIR!), beside: readdirSync(dirname(RELEASE_GATE_ROOT!)) }));
// tsx expires its cache and deletes its old folder a moment after it starts. Give it that moment.
await new Promise((r) => setTimeout(r, 200));
const [, , end, stuck] = process.argv as [string, string, string, string?];
if (stuck !== undefined) {
  mkdirSync(join(TMPDIR!, stuck, "in"), { recursive: true });
  chmodSync(join(TMPDIR!, stuck), 0o500);
}
if (end.startsWith("SIG")) process.kill(process.pid, end as NodeJS.Signals);
else process.exit(Number(end));
