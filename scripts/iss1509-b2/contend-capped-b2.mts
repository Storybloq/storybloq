import { spawn } from "node:child_process"; import { readdir, rm } from "node:fs/promises"; import { join } from "node:path";
const [TSX, dir] = [process.argv[2]!, process.argv[3]!];
const env = { QT: "[pre-existing] Ledger cache drops records after partial write", QF: Array.from({ length: 300 }, (_, k) => `qq${k}`).join(" ") };
const run = (role: string, startAt: number, n: number) => new Promise<any>((res) => {
  const p = spawn(TSX, [join(import.meta.dirname, "worker-b2.mts"), dir, role, String(startAt), String(n)], { env: { ...process.env, ...env } });
  let o = ""; p.stdout.on("data", (d) => (o += d)); p.on("close", () => { try { res(JSON.parse(o.trim().split("\n").pop()!)); } catch { res({ role, n, out: "no output" }); } });
});
for (const [role, k] of [["advise", 5], ["capped", 3], ["capped", 5]] as const) for (let rep = 1; rep <= 2; rep++) {
  for (const f of (await readdir(dir)).filter((x) => x.startsWith("written-"))) await rm(join(dir, f));
  const startAt = Date.now() + 12000;
  const r = await Promise.all([...Array.from({ length: k }, (_, n) => run(role, startAt, n)), run("update", startAt + 50, 99)]);
  const written = (await readdir(dir)).filter((x) => x.startsWith("written-")).length;
  const to = r.filter((x) => String(x.out).startsWith("Timed out"));
  console.log(`-- ${role} run ${rep}: ${k} creates + 1 update. written ${written}; timed out ${to.map((x) => x.role + x.n).join(",") || "none"}; held after load ${r.filter((x) => x.held != null).map((x) => x.held).join("/")} ms; waits ${r.filter((x) => x.wait != null).map((x) => x.wait).join("/")} ms; update ${r.find((x) => x.role === "update")?.out}`);
}
