import { copyBoard } from "./stress-lib.mts";
import { loadProject } from "../../src/core/project-loader.ts";
import { matchIssues, type MatchProbe } from "../../src/core/issue-match.ts";
const { state } = await loadProject(await copyBoard(process.argv[2]!));
const pct = (xs: number[]) => { xs.sort((a, b) => a - b); return `p50 ${xs[Math.floor(xs.length * 0.5)]!.toFixed(1)} ms, p90 ${xs[Math.floor(xs.length * 0.9)]!.toFixed(1)} ms (n=${xs.length})`; };
for (const id of ["ISS-1465", "ISS-1509", "ISS-1512"]) {
  const f: any = state.issues.find((i: any) => (i.displayId ?? i.id) === id); if (!f) continue;
  const q = { title: f.title, finding: f.impact.slice(0, 2000), locations: f.location, components: f.components, selfId: f.id };
  const p: MatchProbe = { tokenised: 0 }; matchIssues(state.activeIssues, q, "2026-12-06", p);
  const xs: number[] = []; for (let i = 0; i < 21; i++) { const t = performance.now(); matchIssues(state.activeIssues, q, "2026-12-06"); xs.push(performance.now() - t); }
  console.log(`${id} on the board copy (${state.activeIssues.length} active):`, pct(xs), JSON.stringify(p));
}
