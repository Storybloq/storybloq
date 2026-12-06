import { copyBoard } from "./stress-lib.mts";
import { loadProject } from "../../src/core/project-loader.ts";
import { matchIssues } from "../../src/core/issue-match.ts";
const { state } = await loadProject(await copyBoard(process.argv[2]!));
const num = (i: any) => Number(String(i.displayId ?? i.id).replace(/^ISS-/, "")) || 0;
const all = [...state.issues].sort((a: any, b: any) => num(a) - num(b));
const asOf = (i: any, d: string) => (i.resolvedDate && i.resolvedDate > d) ? { ...i, status: "open", resolvedDate: null } : i;
const open = (i: any) => i.status === "open" || i.status === "inprogress";
const rows: any[] = [];
for (const f of all) {
  const d = f.discoveredDate; const prior = all.filter((i: any) => num(i) < num(f)).map((i: any) => asOf(i, d)).filter(open);
  for (const m of matchIssues(prior, { title: f.title, finding: f.impact, locations: f.location, components: f.components }, d)) {
    const cites = new RegExp(`\\b${m.displayId}\\b`).test(`${f.resolution ?? ""} ${f.impact ?? ""}`);
    rows.push({ f: num(f), c: num({ displayId: m.displayId }), score: m.score, loc: m.sharedLocations.length, comp: m.sharedComponents.length, t: m.titleOverlap, b: m.bodyOverlap, cites, ft: String(f.title).slice(0, 90), ct: String(m.title).slice(0, 90), kind: f.resolutionKind ?? "" });
  }
}
rows.sort((a, b) => b.score - a.score);
console.log("open-candidate matched pairs:", rows.length, "at >=3.0:", rows.filter((r) => r.score >= 3).length);
for (const r of rows) console.log(JSON.stringify(r));
