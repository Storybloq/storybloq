import { throwawayDir } from "./stress-lib.mts";
import { spawn } from "node:child_process"; import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { makeBoard, loadProject, precheck, matchIssues, text } from "./stress-lib.mts";
const TSX = process.argv[2]!;
const run = (dir: string, role: string, startAt: number, n: number, env: Record<string, string>) => new Promise<any>((res) => {
  const p = spawn(TSX, [join(import.meta.dirname, "worker-b2.mts"), dir, role, String(startAt), String(n)], { env: { ...process.env, ...env } });
  let o = ""; p.stdout.on("data", (d) => (o += d)); p.stderr.on("data", () => {}); p.on("close", () => { try { res(JSON.parse(o.trim().split("\n").pop()!)); } catch { res({ role, n, out: "no output" }); } });
});
const pct = (xs: number[]) => { xs.sort((a, b) => a - b); return `p50 ${xs[Math.floor(xs.length / 2)]!.toFixed(1)} ms, p90 ${xs[Math.floor(xs.length * 0.9)]!.toFixed(1)} ms`; };
for (const same of [false, true]) {
  const dir = await throwawayDir("b2contend-"); await makeBoard(dir, same);
  const { state } = await loadProject(dir);
  const QT = same ? "[pre-existing] Ledger cache drops records after partial write" : text(5, 80);
  const q = { title: QT, finding: text(35, 2000), locations: ["src/a.ts:9"], components: ["core"] };
  const counts = { titleTok: 0, scored: 0 }; const hits = precheck(state.issues as any[], q, counts).length;
  const xs: number[] = []; for (let i = 0; i < 15; i++) { const t = performance.now(); precheck(state.issues as any[], q); xs.push(performance.now() - t); }
  console.log(`\n== board titles ${same ? "ALL AGREE (worst case)" : "distinct (typical)"}: precheck ${pct(xs)}; title tokenise ${counts.titleTok}, fully scored ${counts.scored}, refusal hits ${hits}`);
  for (const [label, role, k] of [["advise", "advise", 5], ["refuse", "refuse", 3], ["refuse", "refuse", 5]] as const) {
    for (const f of (await readdir(dir)).filter((x) => x.startsWith("written-"))) await rm(join(dir, f));
    const startAt = Date.now() + 12000;
    const jobs = [...Array.from({ length: k }, (_, n) => run(dir, role, startAt, n, { QT })), run(dir, "update", startAt + 50, 99, { QT })];
    const r = await Promise.all(jobs);
    const written = (await readdir(dir)).filter((x) => x.startsWith("written-")).length;
    console.log(`-- ${label}: ${k} creates + 1 unrelated update, simultaneous. written ${written}`);
    for (const x of r) console.log("   ", JSON.stringify(x));
  }
  await rm(dir, { recursive: true, force: true });
}
