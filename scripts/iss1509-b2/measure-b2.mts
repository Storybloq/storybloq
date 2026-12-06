import { copyBoard } from "./stress-lib.mts";
import { loadProject } from "../../src/core/project-loader.ts";
import { matchIssues } from "../../src/core/issue-match.ts";
const { state } = await loadProject(await copyBoard(process.argv[2]!));
const num = (i: any) => Number(String(i.displayId ?? i.id).replace(/^ISS-/, "")) || 0;
const all = [...state.issues].sort((a: any, b: any) => num(a) - num(b));
const asOf = (i: any, d: string) => (i.resolvedDate && i.resolvedDate > d) ? { ...i, status: "open", resolvedDate: null } : i;
const open = (i: any) => i.status === "open" || i.status === "inprogress";
function run(f: any, refusal: boolean) {
  const d = f.discoveredDate; let prior = all.filter((i: any) => num(i) < num(f)).map((i: any) => asOf(i, d));
  if (refusal) prior = prior.filter(open); // S1: filter BEFORE the top-five cut
  return matchIssues(prior, { title: f.title, finding: f.impact, locations: f.location, components: f.components }, d);
}
const fmt = (m: any[]) => m.map((x) => `${x.displayId}[${x.status},${x.score},t${x.titleOverlap},b${x.bodyOverlap},loc${x.sharedLocations.length},comp${x.sharedComponents.length}]`).join(" ");
const last = all.slice(-50);
console.log(`LAST50 ISS-${num(last[0])}..ISS-${num(last[last.length - 1])}`);
const scores: number[] = [];
for (const f of last) {
  const adv = run(f, false), ref = run(f, true);
  if (ref.length) scores.push(ref[0].score);
  if (adv.length || ref.length) console.log(`  ${f.displayId ?? f.id} "${String(f.title).slice(0, 70)}" advisory: ${fmt(adv)} | REFUSAL-SET: ${fmt(ref)}`);
}
for (const th of [0, 3, 4, 5, 6]) console.log(`threshold ${th}: refused ${scores.filter((s) => s >= th).length} of 50`);
const pairs = [198, 707, 346, 969, 54, 384, 347, 387, 535, 427, 968];
for (const th of [0, 3, 4, 5, 6]) {
  let caught = 0;
  for (const p of pairs) { const f = all.find((i: any) => num(i) === p); const orig = Number(String(f?.resolution ?? "").match(/ISS-(\d+)/)?.[1]); if (f && run(f, true).some((x) => num({ displayId: x.displayId }) === orig && x.score >= th)) caught++; }
  console.log(`threshold ${th}: known pairs refused ${caught} of 11`);
}
for (const p of pairs) { const f = all.find((i: any) => num(i) === p); const orig = String(f?.resolution ?? "").match(/ISS-(\d+)/)?.[1]; console.log(`PAIR ${p} -> ISS-${orig}: ${fmt(f ? run(f, true) : [])}`); }
