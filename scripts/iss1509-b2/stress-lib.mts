import { writeFile, readFile, readdir, rm, mkdir, mkdtemp, cp, lstat } from "node:fs/promises";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Scripts never touch a board they are given: loadProject itself can write
 * (it recovers a pending transaction journal), so every supplied board is
 * copied into a fresh temporary directory, marked as a throwaway, and removed
 * on exit. Writers here refuse any directory without that mark.
 */
const MARK = ".iss1509-b2-throwaway";
export async function throwawayDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await writeFile(join(dir, MARK), "");
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
/** The first symlink at or under `path` (lstat, never followed), or null. */
export async function firstSymlink(path: string): Promise<string | null> {
  const st = await lstat(path);
  if (st.isSymbolicLink()) return path;
  if (!st.isDirectory()) return null;
  for (const name of await readdir(path)) {
    const hit = await firstSymlink(join(path, name));
    if (hit) return hit;
  }
  return null;
}
/**
 * A throwaway copy of a supplied board's .story. Refuses, copying and loading
 * nothing, when the source .story is a symlink or holds one anywhere: cp keeps
 * links, and a link back into the original would let loadProject lock it and
 * recover a pending journal there. The copy is checked again before use.
 */
export async function copyBoard(supplied: string): Promise<string> {
  const source = join(resolve(supplied), ".story");
  const linked = await firstSymlink(source);
  if (linked) throw new Error(`refusing to copy ${source}: ${linked} is a symlink; nothing copied or loaded`);
  const dir = await throwawayDir("b2copy-");
  await cp(source, join(dir, ".story"), { recursive: true });
  const copied = await firstSymlink(join(dir, ".story"));
  if (copied) throw new Error(`refusing to use the copy: ${copied} is a symlink`);
  return dir;
}
export function assertThrowaway(dir: string): void {
  if (!existsSync(join(dir, MARK))) throw new Error(`refusing to write ${dir}: not a throwaway board made by these scripts`);
}
const S = new URL("../../src", import.meta.url).pathname;
export const { initProject } = await import(`${S}/core/init.ts`);
export const { loadProject, withProjectLock } = await import(`${S}/core/project-loader.ts`);
export const { matchIssues, tokens, normalizeLocation, sameFile } = await import(`${S}/core/issue-match.ts`);
export const { handleIssueCreate, handleIssueUpdate } = await import(`${S}/cli/commands/issue.ts`);
const W = Array.from({ length: 3000 }, (_, i) => `w${i}x`);
export const text = (seed: number, n: number) => { let s = ""; let k = seed; while (s.length < n) { k = (k * 1103515245 + 12345) & 0x7fffffff; s += W[k % W.length] + " "; } return s.slice(0, n); };
export async function makeBoard(dir: string, sameTitles: boolean) {
  assertThrowaway(dir);
  await mkdir(dir, { recursive: true }); await initProject(dir, { name: "b" });
  await handleIssueCreate({ title: "seed", severity: "low", impact: "seed", components: ["core"], relatedTickets: [], location: [] }, "json", dir);
  const idir = join(dir, ".story", "issues"); const f = (await readdir(idir)).find((x) => x.endsWith(".json"))!;
  const seed = JSON.parse(await readFile(join(idir, f), "utf-8")); await rm(join(idir, f));
  const fp = "a".repeat(64);
  for (let i = 1; i <= 1500; i++) {
    const rec = { ...seed, id: `ISS-${i}`, title: sameTitles ? `[pre-existing] Ledger cache drops records after partial write ${i}` : text(i, 80), impact: text(i * 7, 4000), status: "open", components: ["core"],
      location: i <= 50 ? Array.from({ length: 1000 }, (_, k) => `src/f${k}.ts:${k}`).concat(["src/a.ts:1"]) : ["src/a.ts:1"],
      addenda: Array.from({ length: 50 }, (_, a) => ({ id: `k${a}`, fingerprint: fp, date: "2026-12-01", text: text(i * 31 + a, 4000) })) };
    delete rec.displayId; await writeFile(join(idir, `ISS-${i}.json`), JSON.stringify(rec, null, 2) + "\n");
  }
}
const strip = (s: string) => s.replace(/^(\s*\[[^\]]*\])+\s*/, "");
const jac = (a: Set<string>, b: Set<string>) => { let n = 0; for (const x of a) if (b.has(x)) n++; const u = a.size + b.size - n; return u === 0 ? 0 : n / u; };
/** v2's locked pre-check: anchor, stripped-title (c), then full scoring of the passing subset only. */
export function precheck(issues: any[], q: { title: string; finding: string; locations: string[]; components: string[] }, counts = { titleTok: 0, scored: 0 }) {
  const locs = q.locations.map(normalizeLocation); const comps = q.components.map((c) => c.trim().toLowerCase());
  const qt = tokens(strip(q.title)); const pass: any[] = [];
  for (const i of issues) {
    if (i.status !== "open" && i.status !== "inprogress") continue;
    const anchored = (i.components ?? []).some((c: string) => comps.includes(c.trim().toLowerCase())) || (i.location ?? []).some((l: string) => locs.some((x) => sameFile(x, normalizeLocation(l))));
    if (!anchored) continue;
    counts.titleTok++;
    if (jac(qt, tokens(strip(i.title))) >= 0.45) pass.push(i);
  }
  counts.scored = pass.length;
  return matchIssues(pass, q, "2026-12-06").filter((m: any) => m.score >= 3);
}

/** v3 (D2): the bounded best-effort search. Passing (c) in order of stripped overlap desc, display number asc, canonical id asc; full scoring until 5 qualify or CAP are scored. */
const dnum = (i: any) => { const m = /^ISS-(\d+)/.exec(i.displayId ?? i.id); return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER; };
export const CAP = Number(process.env.B2_CAP ?? 10); // B2_CAP only for comparing caps
export function precheckCapped(issues: any[], q: { title: string; finding: string; locations: string[]; components: string[] }, opDate = "2026-12-06", counts = { titleTok: 0, scored: 0 }) {
  const locs = q.locations.map(normalizeLocation); const comps = q.components.map((c) => c.trim().toLowerCase());
  const qt = tokens(strip(q.title)); const pass: Array<{ i: any; o: number }> = [];
  for (const i of issues) {
    if (i.status !== "open" && i.status !== "inprogress") continue;
    const anchored = (i.components ?? []).some((c: string) => comps.includes(c.trim().toLowerCase())) || (i.location ?? []).some((l: string) => locs.some((x) => sameFile(x, normalizeLocation(l))));
    if (!anchored) continue;
    counts.titleTok++;
    const o = jac(qt, tokens(strip(i.title)));
    if (o >= 0.45) pass.push({ i, o });
  }
  pass.sort((a, b) => b.o - a.o || dnum(a.i) - dnum(b.i) || (a.i.id < b.i.id ? -1 : a.i.id > b.i.id ? 1 : 0));
  const out: any[] = [];
  for (const { i } of pass) {
    if (counts.scored >= CAP || out.length >= 5) break;
    counts.scored++;
    const m = matchIssues([i], q, opDate)[0];
    if (m && m.score >= 3) out.push(m);
  }
  return out.sort((a, b) => b.score - a.score);
}
/** D3 worst case: the first 25 in search order (more than CAP) are the most expensive candidates (1,001 locations, 50 addenda tied on date and id) and fail qualification; the rest qualify. */
export async function makeAdversarialBoard(dir: string) {
  assertThrowaway(dir);
  await makeBoard(dir, true);
  const idir = join(dir, ".story", "issues"); const fp = "a".repeat(64);
  const tags = Array.from({ length: 20 }, (_, k) => `[tag${k}]`).join(" ");
  for (let i = 1; i <= 25; i++) {
    const p = join(idir, `ISS-${i}.json`); const rec = JSON.parse(await readFile(p, "utf-8"));
    rec.title = `${tags} Ledger cache drops records after partial write ${i}`;
    rec.location = Array.from({ length: 1000 }, (_, k) => `src/f${k}.ts:${k}`).concat(["src/a.ts:1"]);
    const own = (tag: string, n: number) => Array.from({ length: n }, (_, k) => `${tag}${i}y${k}`).join(" ");
    rec.impact = own("hv", 400).slice(0, 4000);
    rec.addenda = Array.from({ length: 50 }, (_, a) => ({ id: "same", fingerprint: fp, date: "2026-12-01", text: own(`ad${a}x`, 400).slice(0, 4000) }));
    await writeFile(p, JSON.stringify(rec, null, 2) + "\n");
  }
}
