// T-570 D1 proof: a beforeEach that times out when GATE_FIXTURE_SLOW=1 (the error lands on the TEST); passes otherwise.
import { beforeEach, describe, it } from "vitest";

describe("gate before each", () => {
  beforeEach(async () => {
    if (process.env.GATE_FIXTURE_SLOW === "1") await new Promise((r) => setTimeout(r, 1_500));
  }, 300);
  it("runs", () => {});
});
