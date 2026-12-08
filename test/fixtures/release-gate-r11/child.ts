/**
 * T-570: the R11 end-to-end row, run in its OWN process by
 * test/tooling/release-gate-artifact.test.ts. The gate's npm and copy helpers
 * are synchronous (right for a one-shot CLI), so in a test worker they held
 * the event loop for ~29 s; here they block only this child. Prints one JSON
 * line with everything the test asserts. Gate code is unchanged.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createScenario, disposeScenario, verifyDecoys } from "../../../scripts/release-gate/isolate.js";
import { rowPacked, rowRegistry, sha512Integrity, type RegistryFetcher } from "../../../scripts/release-gate/artifact.js";
import { liveDeps } from "../../../scripts/release-gate/rows.js";
import { rowsFor, type GateReport } from "../../../scripts/release-gate/contract.js";

const PKG = process.argv[2]!;
const version = (JSON.parse(readFileSync(join(PKG, "package.json"), "utf-8")) as { version: string }).version;
const s = createScenario("r11-child");
const s2 = createScenario("r14-child");
try {
  const r11 = await rowPacked(s, { pkgDir: PKG, name: "@storybloq/storybloq", version, checkout: liveDeps(PKG, { ...s.env }) });
  const decoys = verifyDecoys(s).failures;
  let tarballDigest: string | null = null;
  let r14: { status: string; detail: readonly string[] } | null = null;
  if (r11.row.status === "PASS" && r11.digest) {
    const tarball = readFileSync(join(s.root, "pack", `storybloq-storybloq-${version}.tgz`));
    tarballDigest = sha512Integrity(tarball);
    const report: GateReport = {
      phase: "candidate", commit: "c", digest: r11.digest, longTimeout: [], exitCode: 0, summary: "", isolation: [],
      rows: rowsFor("candidate").filter((x) => x.required).map((x) => ({ ...x, status: "PASS" as const, detail: [] })),
    };
    const fetcher: RegistryFetcher = {
      packument: async () => ({ "dist-tags": { latest: "1.16.0" }, versions: { [version]: { dist: { integrity: r11.digest!, tarball: "https://registry.npmjs.org/x.tgz" } } } }),
      tarball: async () => tarball,
    };
    r14 = await rowRegistry(s2, { fetcher, name: "@storybloq/storybloq", version, digest: r11.digest, report, latestBeforePromotion: "1.16.0", pkgDir: PKG, checkout: liveDeps(PKG, { ...s2.env }) });
  }
  process.stdout.write(`R11CHILD ${JSON.stringify({ r11: r11.row, digest: r11.digest ?? null, decoys, tarballDigest, r14 })}\n`);
} finally {
  disposeScenario(s);
  disposeScenario(s2);
}
