import { throwawayDir } from "./stress-lib.mts";
import { mkdtemp, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { initProject } from "../../src/core/init.ts";
import { loadProject } from "../../src/core/project-loader.ts";
import { matchIssues, type MatchProbe } from "../../src/core/issue-match.ts";
import { handleIssueCreate } from "../../src/cli/commands/issue.ts";
const W = Array.from({ length: 3000 }, (_, i) => `w${i}x`);
const text = (seed: number, n: number) => { let s = ""; let k = seed; while (s.length < n) { k = (k * 1103515245 + 12345) & 0x7fffffff; s += W[k % W.length] + " "; } return s.slice(0, n); };
const fp = "a".repeat(64);
const dir = await throwawayDir("b2bench-"); await initProject(dir, { name: "b" });
await handleIssueCreate({ title: "seed", severity: "low", impact: "seed", components: ["core"], relatedTickets: [], location: [] }, "json", dir);
const idir = join(dir, ".story", "issues"); const seedFile = (await readdir(idir)).find((f) => f.endsWith(".json"))!;
const seed = JSON.parse(await readFile(join(idir, seedFile), "utf-8")); await rm(join(idir, seedFile));
const N = 1500;
for (let i = 1; i <= N; i++) {
  const rec = { ...seed, id: `ISS-${i}`, title: text(i, 80), impact: text(i * 7, 4000), status: "open", components: ["core"],
    location: i <= 50 ? Array.from({ length: 1000 }, (_, k) => `src/f${k}.ts:${k}`).concat(["src/a.ts:1"]) : ["src/a.ts:1"],
    addenda: Array.from({ length: 50 }, (_, a) => ({ id: `k${a}`, fingerprint: fp, date: "2026-12-01", text: text(i * 31 + a, 4000) })) };
  delete rec.displayId; await writeFile(join(idir, `ISS-${i}.json`), JSON.stringify(rec, null, 2) + "\n");
}
const { state } = await loadProject(dir);
console.log("stress board:", state.issues.length, "issues,", state.issues.filter((i: any) => (i.location ?? []).length > 1000).length, "with 1,001 locations, 50 addenda each");
const q = { title: text(5, 80), finding: text(35, 2000), locations: ["src/a.ts:9"], components: ["core"] };
const probe: MatchProbe = { tokenised: 0 };
const ms = matchIssues(state.activeIssues, q, "2026-12-06", probe);
console.log("one match, operation counts:", JSON.stringify(probe), "matches", ms.length);
const pct = (xs: number[]) => { xs.sort((a, b) => a - b); return `p50 ${xs[Math.floor(xs.length * 0.5)]!.toFixed(0)} ms, p90 ${xs[Math.floor(xs.length * 0.9)]!.toFixed(0)} ms, max ${xs[xs.length - 1]!.toFixed(0)} ms (n=${xs.length})`; };
const time = async (f: () => unknown, n: number) => { await f(); const xs: number[] = []; for (let i = 0; i < n; i++) { const t = performance.now(); await f(); xs.push(performance.now() - t); } return pct(xs); };
console.log("match alone (the lock-held increment):", await time(() => matchIssues(state.activeIssues, q, "2026-12-06"), 15));
console.log("load alone (already under the lock today):", await time(() => loadProject(dir), 7));
let n = 0;
const create = () => handleIssueCreate({ title: q.title, severity: "low", impact: q.finding, components: ["core"], relatedTickets: [], location: ["src/a.ts:9"], }, "json", dir).then(() => n++);
console.log("whole create at c4316715 (lock + post-lock advisory match):", await time(create, 7));
const t = performance.now(); await Promise.all([create(), create()]); console.log("two concurrent creates, wall:", (performance.now() - t).toFixed(0), "ms");
await rm(dir, { recursive: true, force: true });
