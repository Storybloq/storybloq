// T-570 slice 3 (1b): what adoptGateRoot takes, asked in a process that launch started. Every refusal changes ONE thing
// about the directory this process was given. The unchanged values come last, and then once more.
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { adoptGateRoot, recordStatus, type GateRoot, type SystemTemp } from "../../../scripts/release-gate/launch.mjs";

const { RELEASE_GATE_ROOT: root, TMPDIR: spelled } = process.env as { RELEASE_GATE_ROOT: string; TMPDIR: string };
const system = { real: dirname(root), alias: dirname(spelled) };
const bytes = Buffer.byteLength(`${spelled}/t`);
const pid = join(root, "launcher.pid");
const take = (env: NodeJS.ProcessEnv = {}, where: SystemTemp | null = system, limit = 1000) => adoptGateRoot({ ...process.env, ...env }, where, limit);
/** A directory like the one launch made, in another place or under another name. */
const like = (dir: string): string => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "launcher.pid"), readFileSync(pid));
  return dir;
};

const refusals: Record<string, unknown> = {};
const other = join(dirname(system.real), "other");
refusals["no root"] = take({ RELEASE_GATE_ROOT: undefined });
refusals["a root that is gone"] = take({ RELEASE_GATE_ROOT: join(system.real, "sAAAAAA"), TMPDIR: `${system.alias}/sAAAAAA` });
refusals["a root in another directory"] = take({ RELEASE_GATE_ROOT: like(join(other, "sBBBBBB")), TMPDIR: join(other, "sBBBBBB") });
symlinkSync(join(other, "sBBBBBB"), join(system.real, "sBBBBBB"));
refusals["a link to a root in another directory"] = take({ RELEASE_GATE_ROOT: join(other, "sBBBBBB"), TMPDIR: `${system.alias}/sBBBBBB` });
refusals["a name launch does not give"] = take({ RELEASE_GATE_ROOT: like(join(system.real, "long-name")), TMPDIR: `${system.alias}/long-name` });
refusals["the root in its other spelling"] = take({ TMPDIR: root });
like(join(other, basename(root)));
refusals["a spelling that leads to another directory"] = take({ TMPDIR: `${other}/${basename(root)}` }, { real: system.real, alias: other });
for (const v of [undefined, "", "{", "7", "{}"]) refusals[`the inherited TMPDIR recorded as ${v}`] = take({ RELEASE_GATE_INHERITED_TMPDIR: v });

refusals["no system directory"] = take({}, null);
refusals["one byte over the limit"] = take({}, system, bytes - 1);
refusals["no limit given"] = adoptGateRoot(process.env, system);
mkdirSync(join(system.real, ".claude"));
refusals["a system directory below .claude"] = take();
rmdirSync(join(system.real, ".claude"));

for (const mode of [0o740, 0o701]) {
  chmodSync(root, mode);
  refusals[`a root of mode ${mode.toString(8)}`] = take();
}
chmodSync(root, 0o700);
const uid = process.geteuid!;
process.geteuid = () => uid() + 1;
refusals["a root of another user"] = take();
process.geteuid = uid;
const mine = readFileSync(pid);
writeFileSync(pid, "1");
refusals["a root made for another process"] = take();
writeFileSync(pid, mine);
renameSync(pid, `${pid}.away`);
refusals["a root that does not say who it was made for"] = take();
symlinkSync(`${pid}.away`, pid);
refusals["a root that says it through a link"] = take();
renameSync(`${pid}.away`, pid);

const before = readdirSync(root).sort();
const taken = take({}, system, bytes);
const { dev, ino } = lstatSync(root);
process.stdout.write(JSON.stringify({ refusals, before, taken, made: { dev, ino }, after: readdirSync(root).sort(), again: take() }));
recordStatus(taken as GateRoot, 0);
