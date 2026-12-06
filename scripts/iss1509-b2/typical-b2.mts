import { throwawayDir } from "./stress-lib.mts";
import { mkdtemp, rm } from "node:fs/promises"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { makeBoard, loadProject, precheck, text } from "./stress-lib.mts";
const dir = await throwawayDir("b2typ-"); await makeBoard(dir, false); const { state } = await loadProject(dir);
for (const QT of [text(5, 80), text(99999, 80)]) {
  const q = { title: QT, finding: text(35, 2000), locations: ["src/a.ts:9"], components: ["core"] };
  const c = { titleTok: 0, scored: 0 }; const h = precheck(state.issues as any[], q, c).length;
  const xs: number[] = []; for (let i = 0; i < 15; i++) { const t = performance.now(); precheck(state.issues as any[], q); xs.push(performance.now() - t); } xs.sort((a, b) => a - b);
  console.log(`query ${QT === text(5, 80) ? "= ISS-5 title" : "unrelated title"}: p50 ${xs[7]!.toFixed(1)} ms p90 ${xs[13]!.toFixed(1)} ms; title tokenise ${c.titleTok}, fully scored ${c.scored}, hits ${h}`);
}
const ys: number[] = []; for (let i = 0; i < 7; i++) { const t = performance.now(); await loadProject(dir); ys.push(performance.now() - t); } ys.sort((a, b) => a - b); console.log(`load p50 ${ys[3]!.toFixed(0)} ms max ${ys[6]!.toFixed(0)} ms`);
await rm(dir, { recursive: true, force: true });
