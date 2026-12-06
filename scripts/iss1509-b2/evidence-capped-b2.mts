import { copyBoard } from "./stress-lib.mts";
import { readFileSync } from "node:fs";
import { loadProject, precheckCapped } from "./stress-lib.mts";
const { state } = await loadProject(await copyBoard(process.argv[2]!));
const L = JSON.parse(readFileSync(process.argv[3]!, "utf-8"));
const num = (i: any) => Number(String(i.displayId ?? i.id).replace(/^ISS-/, "")) || 0;
const all = [...state.issues].sort((a: any, b: any) => num(a) - num(b));
const asOf = (i: any, d: string) => (i.resolvedDate && i.resolvedDate > d) ? { ...i, status: "open", resolvedDate: null } : i;
const refused: string[] = []; let scoredMax = 0; const last50: string[] = [];
for (const f of all) {
  const d = f.discoveredDate; const prior = all.filter((i: any) => num(i) < num(f)).map((i: any) => asOf(i, d));
  const c = { titleTok: 0, scored: 0 };
  const r = precheckCapped(prior, { title: f.title, finding: (f.impact ?? "").slice(0, 2000), locations: f.location ?? [], components: f.components ?? [] }, d, c);
  scoredMax = Math.max(scoredMax, c.scored);
  for (const m of r) refused.push(`${num(f)}>${num({ displayId: m.displayId })}`);
  if (r.length && num(f) >= num(all[all.length - 50])) last50.push(String(num(f)));
}
const has = (p: number[]) => refused.includes(`${p[0]}>${p[1]}`);
console.log(`capped algorithm over the whole board: ${refused.length} pair(s) refused: ${refused.join(" ")}; most full scorings for one filing: ${scoredMax}`);
console.log(`hard negatives refused: ${L.negatives.filter(has).length} of ${L.negatives.length}; positives refused: ${L.positives.filter(has).length} of ${L.positives.length}; last 50 filings refused: ${last50.length}`);
