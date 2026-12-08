// T-570 D1 proof: an afterEach that times out when GATE_FIXTURE_SLOW=1 (the error lands on the TEST); passes otherwise.
import { afterEach, describe, it } from "vitest";

describe("gate after each", () => {
  afterEach(async () => {
    if (process.env.GATE_FIXTURE_SLOW === "1") await new Promise((r) => setTimeout(r, 1_500));
  }, 300);
  it("runs", () => {});
});
