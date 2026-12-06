/**
 * Self-check for copyBoard's isolation (ISS-1509 B2, Codex S2). Run:
 * npx tsx scripts/iss1509-b2/selfcheck-b2.mts. Exits non-zero on a failure.
 */
import { mkdir, writeFile, symlink, readdir, readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { throwawayDir, copyBoard, initProject } from "./stress-lib.mts";
async function treeHash(dir: string): Promise<string> {
  const h = createHash("sha256");
  const walk = async (p: string): Promise<void> => {
    for (const name of (await readdir(p)).sort()) {
      const q = join(p, name);
      if ((await stat(q)).isDirectory()) { h.update(`d:${q}\n`); await walk(q); } else h.update(`f:${q}:${await readFile(q, "base64")}\n`);
    }
  };
  await walk(dir);
  return h.digest("hex");
}
let failed = 0;
const check = (ok: boolean, what: string) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed++; };
// The original board, with a pending transaction journal that a load would recover.
const original = await throwawayDir("b2orig-");
await initProject(original, { name: "o" });
await writeFile(join(original, ".story", ".txn.json"), JSON.stringify({ pending: true }));
const before = await treeHash(join(original, ".story"));
// 1: the supplied board's .story is itself a symlink to the original.
const viaLink = await throwawayDir("b2link-");
await symlink(join(original, ".story"), join(viaLink, ".story"));
let refused = await copyBoard(viaLink).then(() => false, (e) => /is a symlink; nothing copied or loaded/.test(String(e)));
check(refused, "a symlinked .story is refused");
// 2: a symlink anywhere inside the tree.
const nested = await throwawayDir("b2nested-");
await mkdir(join(nested, ".story", "issues"), { recursive: true });
await symlink(join(original, ".story", ".txn.json"), join(nested, ".story", "issues", "x.json"));
refused = await copyBoard(nested).then(() => false, (e) => /x\.json is a symlink/.test(String(e)));
check(refused, "a symlink inside the tree is refused");
check((await treeHash(join(original, ".story"))) === before, "the original tree is byte-identical afterwards");
// 3: an ordinary board still copies.
const plain = await throwawayDir("b2plain-");
await initProject(plain, { name: "p" });
check((await copyBoard(plain)).length > 0, "an ordinary board copies");
process.exit(failed ? 1 : 0);
