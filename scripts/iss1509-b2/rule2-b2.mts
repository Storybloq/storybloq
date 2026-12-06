import { copyBoard } from "./stress-lib.mts";
import { readFileSync } from "node:fs";
import { loadProject } from "../../src/core/project-loader.ts";
import { tokens } from "../../src/core/issue-match.ts";
const { state } = await loadProject(await copyBoard(process.argv[2]!));
const num = (i: any) => Number(String(i.displayId ?? i.id).replace(/^ISS-/, "")) || 0;
const by = new Map(state.issues.map((i: any) => [num(i), i]));
const strip = (s: string) => s.replace(/^(\s*\[[^\]]*\])+\s*/, "");
const jac = (a: Set<string>, b: Set<string>) => { let n = 0; for (const x of a) if (b.has(x)) n++; const u = a.size + b.size - n; return u === 0 ? 0 : n / u; };
const rows = readFileSync(process.argv[3]!, "utf-8").split("\n").slice(1).filter(Boolean).map((l) => JSON.parse(l));
for (const th of [0.4, 0.45, 0.5]) {
  const pass = rows.filter((r) => r.score >= 3 && jac(tokens(strip((by.get(r.f) as any).title)), tokens(strip((by.get(r.c) as any).title))) >= th);
  console.log(`stripped-title >= ${th}: ${pass.length} of ${rows.length} historical open-candidate matches refused:`, pass.map((r) => `${r.f}>${r.c}`).join(" "));
}
