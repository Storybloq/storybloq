import { copyBoard } from "./stress-lib.mts";
import { readFileSync } from "node:fs";
import { loadProject } from "../../src/core/project-loader.ts";
import { matchIssues } from "../../src/core/issue-match.ts";
const { state } = await loadProject(await copyBoard(process.argv[2]!));
const L = JSON.parse(readFileSync(process.argv[3]!, "utf-8"));
const num = (i: any) => Number(String(i.displayId ?? i.id).replace(/^ISS-/, "")) || 0;
const by = new Map(state.issues.map((i: any) => [num(i), i]));
const strip = (s: string) => s.replace(/^(\s*\[[^\]]*\])+\s*/, "");
const score = (f: number, c: number, s: boolean) => {
  const a: any = by.get(f), b: any = by.get(c);
  const cand = s ? { ...b, title: strip(b.title), status: "open" } : { ...b, status: "open" };
  const m = matchIssues([cand], { title: s ? strip(a.title) : a.title, finding: a.impact, locations: a.location, components: a.components }, a.discoveredDate);
  return m[0] ? { s: m[0].score, t: m[0].titleOverlap, b: m[0].bodyOverlap, loc: m[0].sharedLocations.length } : { s: 0, t: 0, b: 0, loc: 0 };
};
for (const kind of ["negatives", "positives"]) for (const [f, c] of L[kind]) {
  const r = score(f, c, false), s = score(f, c, true);
  console.log(kind.slice(0, 3), `${f}>${c}`, "now", r.s, `t${r.t} b${r.b} L${r.loc}`, "| tags-stripped", s.s, `t${s.t} b${s.b}`);
}
