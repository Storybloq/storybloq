// T-570 slice 3 (1b): run-main.ts for the tests. Prints what it was given, does the acts named after the first argument,
// in that order, and ends with the signal or the status which that argument names, or with 3 when recording that status
// fails. With no act named it does what the gate does: it takes its directory over and, unless a signal is to end it,
// records the status there. The other acts are what else can happen to that directory, or to the path where it was.
import { readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { adoptGateRoot, recordStatus, type GateRoot } from "../../../scripts/release-gate/launch.mjs";

const { TMPDIR, RELEASE_GATE_ROOT, RELEASE_GATE_INHERITED_TMPDIR } = process.env as Record<string, string>;
const root = RELEASE_GATE_ROOT!;
const system = { real: dirname(root), alias: dirname(TMPDIR!) };
const record = `status.${process.ppid}`;
process.stdout.write(JSON.stringify({ TMPDIR, RELEASE_GATE_ROOT, RELEASE_GATE_INHERITED_TMPDIR, record, inside: readdirSync(TMPDIR!), beside: readdirSync(system.real) }));
// tsx expires its cache and deletes its old folder a moment after it starts. Give it that moment.
await new Promise((r) => setTimeout(r, 200));
const [, , end, ...acts] = process.argv as [string, string, string, ...string[]];
const [kept, other] = [join(system.real, "kept"), join(dirname(system.real), "other")];
let status = Number(end);
let taken: GateRoot;
const ACTS: Record<string, () => void> = {
  take: () => {
    const answer = adoptGateRoot(process.env, system, 1000);
    if ("refused" in answer) throw new Error(answer.refused);
    taken = answer;
  },
  record: () => (status = recordStatus(taken, status)),
  forge: () => writeFileSync(join(root, "launcher.pid"), "1"),
  again: () => writeFileSync(join(root, "launcher.pid"), String(process.ppid)),
  linked: () => {
    renameSync(join(root, "launcher.pid"), other);
    symlinkSync(other, join(root, "launcher.pid"));
  },
  recorded: () => writeFileSync(join(other, record), "keep"),
  away: () => renameSync(root, kept),
  back: () => symlinkSync(kept, root),
  other: () => renameSync(other, root),
  link: () => symlinkSync(other, root),
};
if (acts.length === 0) acts.push(...(end.startsWith("SIG") ? ["take"] : ["take", "record"]));
for (const act of acts) ACTS[act]!();
if (end.startsWith("SIG")) process.kill(process.pid, end as NodeJS.Signals);
else process.exit(status);
