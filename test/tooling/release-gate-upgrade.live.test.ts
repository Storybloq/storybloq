/**
 * T-570 slice 2 part A, the LIVE upgrade row: the published 1.16.0 builds
 * both boards and the BUMPED candidate, packed and installed offline exactly
 * as R11 does (from a copy-on-write clone of the npm cache), runs every step.
 * SB1160_CLI is mandatory: without it this file FAILS (a skip is a failure).
 * Everything happens in one gate scenario; nothing outside it is written.
 *
 * The candidate is HEAD of this checkout, cloned into the scenario, its
 * version set to 1.20.0 (R16 runs on the bumped candidate), built with this
 * checkout's node_modules, packed and installed.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createScenario, disposeScenario, verifyDecoys, type Scenario } from "../../scripts/release-gate/isolate.js";
import { bumpedCandidate, liveUpgrade } from "../../scripts/release-gate/upgrade-live.js";
import { rowUpgradeSteps } from "../../scripts/release-gate/upgrade.js";

const PKG = fileURLToPath(new URL("../..", import.meta.url));
const OLD = process.env.SB1160_CLI ?? "";
let s: Scenario | undefined;
let candidate = "";
let setup = "";

beforeAll(async () => {
  if (OLD === "") return;
  s = createScenario("upgrade-live");
  const c = await bumpedCandidate(s, join(PKG, ".."), join(PKG, "node_modules"), "1.20.0");
  if ("error" in c) setup = c.error;
  else candidate = c.cli;
}, 900_000);

afterAll(() => {
  if (s) disposeScenario(s);
});

describe("R16 live: the published 1.16.0 boards upgraded by the installed bumped candidate", () => {
  it("both boards PASS every step, and the scenario decoys are untouched", async () => {
    expect(OLD, "SB1160_CLI must name the published 1.16.0 dist/cli.js (a skip is a failure)").not.toBe("");
    expect(setup).toBe("");
    const t0 = Date.now();
    const u = liveUpgrade({ s: s!, old: OLD, candidate });
    const r = await rowUpgradeSteps(u.prereq(), [...u.steps("team"), ...u.steps("ordinary")]);
    expect(r, r.detail.join("\n")).toMatchObject({ id: "R16", status: "PASS" });
    expect(r.detail).toHaveLength(13);
    expect(verifyDecoys(s!).failures).toEqual([]);
    process.stdout.write(`R16 live steps: ${Math.round((Date.now() - t0) / 1000)} s\n`);
  }, 900_000);
});
