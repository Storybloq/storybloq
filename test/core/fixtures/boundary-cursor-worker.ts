/**
 * ISS-1565: one real caller of the boundary ledger in a process of its own.
 * argv: root, transcript, session id, now (ms), kill point, ready file, barrier file.
 * A kill point ends the process with SIGKILL around a rename: "before-first"
 * and "after-first" the write that counts an attempt, "after-ledger" the ledger's.
 * "before-ready" is an error before the barrier.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";

const [root, transcript, sessionId, now, kill, ready, barrier] = process.argv.slice(2) as [string, string, string, string, string, string, string];
const rename = fs.renameSync;
const die = () => { process.kill(process.pid, "SIGKILL"); };
fs.renameSync = ((from: string, to: string) => {
  const first = /[\\/]presence[\\/]/.test(to) && /"tries":\s*[1-9]/.test(fs.readFileSync(from, "utf-8"));
  if (kill === "before-first" && first) die();
  rename(from, to);
  if ((kill === "after-first" && first) || (kill === "after-ledger" && to.endsWith("boundaries.json"))) die();
}) as typeof fs.renameSync;
syncBuiltinESMExports();

const { handleSessionIntelPrompt } = await import("../../../src/cli/commands/session-intel.js");
if (kill === "before-ready") throw new Error("not ready");
fs.writeFileSync(ready, "ready");
while (barrier && !fs.existsSync(barrier)) await new Promise((r) => setTimeout(r, 2));
const home = join(dirname(root), "home", ".claude");
const r = handleSessionIntelPrompt({ sessionId, cwd: root, transcriptPath: transcript, now: Number(now), softBudgetMs: 60_000, projectsDir: join(home, "projects"), userSettingsPath: join(home, "settings.json") });
fs.writeFileSync(`${ready}.out`, JSON.stringify(r.boundaries));
