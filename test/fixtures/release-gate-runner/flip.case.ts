// T-570 ruling (b) proof: times out when GATE_FIXTURE_SLOW=1 (the first run), fails an assertion otherwise.
import { describe, expect, it } from "vitest";

describe("gate flip", () => {
  it("changes", async () => {
    if (process.env.GATE_FIXTURE_SLOW === "1") await new Promise((r) => setTimeout(r, 1_500));
    expect(1).toBe(2);
  }, 300);
});
