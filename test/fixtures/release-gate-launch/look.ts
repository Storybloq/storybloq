// T-570 slice 3 (1b): run-main.ts for the tests. Prints what it was given, takes its directory over as the gate does,
// and ends with the signal named, or with the status named once it has recorded it as the gate does. A second name says
// what else it does: "stuck" makes a part of the directory that cannot be emptied; "moved" and "link" put another
// directory, or a link to one, in its place; "unrecorded" leaves the record out.
import { chmodSync, mkdirSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { adoptGateRoot, recordStatus } from "../../../scripts/release-gate/launch.mjs";

const { TMPDIR, RELEASE_GATE_ROOT, RELEASE_GATE_INHERITED_TMPDIR } = process.env as Record<string, string>;
const root = RELEASE_GATE_ROOT!;
const system = { real: dirname(root), alias: dirname(TMPDIR!) };
process.stdout.write(JSON.stringify({ TMPDIR, RELEASE_GATE_ROOT, RELEASE_GATE_INHERITED_TMPDIR, inside: readdirSync(TMPDIR!), beside: readdirSync(system.real) }));
const taken = adoptGateRoot(process.env, system, 1000);
if ("refused" in taken) throw new Error(taken.refused);
// tsx expires its cache and deletes its old folder a moment after it starts. Give it that moment.
await new Promise((r) => setTimeout(r, 200));
const [, , end, change] = process.argv as [string, string, string, string?];
if (change === "stuck") {
  mkdirSync(join(root, change, "in"), { recursive: true });
  chmodSync(join(root, change), 0o500);
} else if (change === "moved" || change === "link") {
  renameSync(root, join(system.real, "kept"));
  const other = change === "link" ? join(dirname(system.real), "other") : root;
  mkdirSync(other);
  writeFileSync(join(other, "keep.txt"), "keep");
  if (change === "link") symlinkSync(other, root);
}
if (end.startsWith("SIG")) process.kill(process.pid, end as NodeJS.Signals);
else process.exit(change === "unrecorded" ? Number(end) : recordStatus(root, Number(end)));
