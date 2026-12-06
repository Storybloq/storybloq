import { writeFile } from "node:fs/promises"; import { join } from "node:path";
import { withProjectLock, matchIssues, precheck, precheckCapped, handleIssueUpdate, text } from "./stress-lib.mts";
const [dir, role, startAt, n] = [process.argv[2]!, process.argv[3]!, Number(process.argv[4]), process.argv[5]!];
const q = { title: process.env.QT ?? text(5, 80), finding: process.env.QF ?? text(35, 2000), locations: ["src/a.ts:9"], components: ["core"] };
import { assertThrowaway } from "./stress-lib.mts";
assertThrowaway(dir);
while (Date.now() < startAt) await new Promise((r) => setTimeout(r, 5));
const t0 = Date.now(); let acquired = 0, released = 0, out = "ok", refused = 0;
try {
  if (role === "update") {
    await handleIssueUpdate("ISS-1", { severity: "high" }, "json", dir); released = Date.now();
  } else {
    await withProjectLock(dir, { strict: true }, async ({ state }) => {
      acquired = Date.now();
      if (role === "refuse") refused = precheck(state.issues as any[], q).length;
      if (role === "capped") refused = precheckCapped(state.issues as any[], q).length;
      if (!refused) await writeFile(join(dir, `written-${n}.txt`), "x"); // stand-in for the create write, outside .story
      released = Date.now();
    });
    if (role === "advise") { /* plan A: advisory after the lock */ }
  }
} catch (e) { out = String((e as Error).message).slice(0, 80); }
console.log(JSON.stringify({ role, n, wait: acquired ? acquired - t0 : null, held: acquired && released ? released - acquired : null, total: Date.now() - t0, out, refused }));
